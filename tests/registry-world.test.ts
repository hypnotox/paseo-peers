import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { noteForPrompt } from "../harness/core.ts";
import { CheckoutCache, checkoutOf } from "../server/checkout.ts";
import { harnessProcess, isAlive, type ProcessRef, refOf } from "../server/proc.ts";
import {
  forgetAgent,
  forgetAnnounced,
  pruneSignals,
  readAnnounced,
  readOverrides,
  readSignals,
  readSnapshot,
  writeAnnounced,
  writeOverride,
  writeSignal,
  writeSnapshot,
} from "../server/registry.ts";
import { loadWorld } from "../server/world.ts";
import { activeCheckouts, peerView } from "../shared/model.ts";

let dir: string;
let repo: string;
let worktree: string;
let previousStateDir: string | undefined;

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  if (!child.pid) throw new Error("failed to spawn a short-lived child");
  return child.pid;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pp-world-")));
  repo = path.join(dir, "repo");
  worktree = path.join(dir, "wt");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(path.join(worktree, ".git"), "gitdir: ../repo/.git/worktrees/wt\n");
  previousStateDir = process.env.PASEO_PEERS_STATE_DIR;
  process.env.PASEO_PEERS_STATE_DIR = path.join(dir, "state");
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PASEO_PEERS_STATE_DIR;
  else process.env.PASEO_PEERS_STATE_DIR = previousStateDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("process liveness without /proc", () => {
  const missingProc = "/nonexistent-proc-paseo-peers";

  it("falls back to PID liveness when /proc is unavailable", () => {
    const gone = deadPid();
    const liveRef = refOf(process.pid, missingProc);
    expect(liveRef).toEqual({ pid: process.pid, start: null });
    expect(refOf(gone, missingProc)).toBeUndefined();
    expect(liveRef !== undefined && isAlive(liveRef, missingProc)).toBe(true);
    expect(isAlive({ pid: gone, start: null }, missingProc)).toBe(false);

    // With /proc readable, start-time comparison guards against PID reuse.
    const fakeProc = path.join(dir, "proc");
    mkdirSync(path.join(fakeProc, String(process.pid)), { recursive: true });
    const fields = ["S", ...Array.from({ length: 18 }, () => "0"), "12345", "0"];
    writeFileSync(
      path.join(fakeProc, String(process.pid), "stat"),
      `${process.pid} (node) ${fields.join(" ")}\n`,
    );
    expect(refOf(process.pid, fakeProc)).toEqual({ pid: process.pid, start: "12345" });
    expect(isAlive({ pid: process.pid, start: "12345" }, fakeProc)).toBe(true);
    expect(isAlive({ pid: process.pid, start: "0" }, fakeProc)).toBe(false);
  });

  it("loads a live snapshot and live signals recorded with start: null", () => {
    const now = Date.now();
    const liveRef: ProcessRef = { pid: process.pid, start: null };
    const goneRef: ProcessRef = { pid: deadPid(), start: null };

    writeSignal({
      agentId: "agent-live",
      instance: "main",
      checkout: repo,
      kind: "cwd",
      at: now,
      harness: "claude",
      process: liveRef,
      sessionId: "s1",
    });
    writeSignal({
      agentId: "agent-dead",
      instance: "main",
      checkout: repo,
      kind: "cwd",
      at: now,
      harness: "claude",
      process: goneRef,
      sessionId: "s2",
    });

    // Without a snapshot: live signal counts, dead signal is dropped.
    const withoutSnapshot = loadWorld(now);
    expect(withoutSnapshot.agents).toBeUndefined();
    expect(withoutSnapshot.signals.map((signal) => signal.agentId)).toEqual(["agent-live"]);

    // With a snapshot whose daemon has start: null: snapshot is fresh and read back cleanly.
    writeSnapshot({
      daemon: liveRef,
      updatedAt: now,
      agents: [
        {
          id: "agent-live",
          title: "Live",
          provider: "claude",
          status: "idle",
          backgroundCount: 0,
          parentAgentId: null,
          cwd: repo,
          sessionId: "s1",
          predecessor: null,
        },
      ],
    });
    expect(readSnapshot()?.daemon).toEqual(liveRef);
    const withSnapshot = loadWorld(now);
    expect(withSnapshot.agents?.has("agent-live")).toBe(true);
  });
});

describe("signal throttle with set_checkout", () => {
  it("does not skip a post-override target signal whose previous write predates the override", () => {
    const t0 = Date.now();
    const proc = refOf(process.pid) ?? null;
    const target = (at: number) => ({
      agentId: "agent-a",
      instance: "main",
      checkout: repo,
      kind: "target" as const,
      at,
      harness: "claude",
      process: proc,
      sessionId: "s1",
    });

    writeSignal(target(t0));
    writeOverride("agent-a", { checkout: worktree, setAt: t0 + 500 });
    // Within 10 s of the initial write, but after set_checkout: must not be dropped.
    writeSignal(target(t0 + 1000));

    const world = loadWorld(t0 + 1000);
    expect([...activeCheckouts(world, "agent-a")].sort()).toEqual([repo, worktree].sort());
    expect(readSignals().find((signal) => signal.checkout === repo)?.at).toBe(t0 + 1000);

    // A follow-up write after the override boundary is still throttled normally.
    writeSignal(target(t0 + 2000));
    expect(readSignals().find((signal) => signal.checkout === repo)?.at).toBe(t0 + 1000);
  });

  it("still throttles repeated writes within 10 seconds when no override boundary is crossed", () => {
    const t0 = Date.now();
    const proc = refOf(process.pid) ?? null;
    const record = (at: number) => ({
      agentId: "agent-a",
      instance: "main",
      checkout: repo,
      kind: "target" as const,
      at,
      harness: "claude",
      process: proc,
      sessionId: "s1",
    });

    writeSignal(record(t0));
    writeSignal(record(t0 + 1000));
    expect(readSignals()[0]?.at).toBe(t0);
  });

  it("does not skip rewrites when the harness process changes or the clock steps backward", () => {
    const t0 = Date.now();
    writeSignal({
      agentId: "agent-a",
      instance: "main",
      checkout: repo,
      kind: "cwd",
      at: t0,
      harness: "claude",
      process: { pid: 111, start: "1" },
      sessionId: "s1",
    });
    // A fast restart within 10 s updates the process ref immediately.
    writeSignal({
      agentId: "agent-a",
      instance: "main",
      checkout: repo,
      kind: "cwd",
      at: t0 + 1000,
      harness: "claude",
      process: { pid: 222, start: "2" },
      sessionId: "s1",
    });
    expect(readSignals()[0]?.process).toEqual({ pid: 222, start: "2" });

    // A backward clock jump (`at < mtimeMs`) is not suppressed.
    writeSignal({
      agentId: "agent-a",
      instance: "main",
      checkout: repo,
      kind: "cwd",
      at: t0 - 5000,
      harness: "claude",
      process: { pid: 222, start: "2" },
      sessionId: "s1",
    });
    expect(readSignals()[0]?.at).toBe(t0 - 5000);
  });
});

describe("proc, registry, world, and checkout cache edge cases", () => {
  it("rejects zombies, avoids kill -0 fallback when /proc exists, and walks harness ancestors", () => {
    const fakeProc = path.join(dir, "proc");
    const writeProc = (pid: number, state: string, ppid: number, start: string, env = "") => {
      const pdir = path.join(fakeProc, String(pid));
      mkdirSync(pdir, { recursive: true });
      const fields = [state, String(ppid), ...Array.from({ length: 17 }, () => "0"), start, "0"];
      writeFileSync(path.join(pdir, "stat"), `${pid} (node) ${fields.join(" ")}\n`);
      writeFileSync(path.join(pdir, "environ"), env);
    };

    writeProc(process.pid, "Z", 1, "555");
    expect(refOf(process.pid, fakeProc)).toBeUndefined();
    expect(isAlive({ pid: process.pid, start: "555" }, fakeProc)).toBe(false);

    // Missing PID in existing /proc must NOT fall back to host kill -0.
    const fakeProcEmpty = path.join(dir, "proc-empty");
    mkdirSync(fakeProcEmpty, { recursive: true });
    expect(isAlive({ pid: process.pid, start: "555" }, fakeProcEmpty)).toBe(false);

    // Ancestor walk picks the topmost ancestor carrying PASEO_AGENT_ID=<id>.
    const ancestorProc = path.join(dir, "proc-tree");
    const writeTree = (pid: number, ppid: number, start: string, env: string) => {
      const pdir = path.join(ancestorProc, String(pid));
      mkdirSync(pdir, { recursive: true });
      const fields = ["S", String(ppid), ...Array.from({ length: 17 }, () => "0"), start, "0"];
      writeFileSync(path.join(pdir, "stat"), `${pid} (sh) ${fields.join(" ")}\n`);
      writeFileSync(path.join(pdir, "environ"), env);
    };
    const topHarnessPid = 9001;
    const daemonPid = 9000;
    writeTree(process.ppid, topHarnessPid, "100", "FOO=1\0PASEO_AGENT_ID=ag-1\0");
    writeTree(topHarnessPid, daemonPid, "90", "PASEO_AGENT_ID=ag-1\0");
    writeTree(daemonPid, 1, "10", "OTHER=1\0");
    expect(harnessProcess("ag-1", ancestorProc)).toEqual({ pid: topHarnessPid, start: "90" });
  });

  it("round-trips sanitized override agentIds, deletes lapsed overrides, prunes old signals, and forgets agents", () => {
    const now = Date.now();
    const specialId = "team/agent:1";
    writeOverride(specialId, { checkout: worktree, setAt: now });
    expect(readOverrides().get(specialId)).toEqual({ checkout: worktree, setAt: now });

    // Removing the declared checkout causes loadWorld to clear the override permanently.
    rmSync(worktree, { recursive: true, force: true });
    const worldAfterDelete = loadWorld(now);
    expect(worldAfterDelete.overrides.has(specialId)).toBe(false);
    expect(readOverrides().has(specialId)).toBe(false);

    // Prune drops old signals while keeping recent ones, and forgetAgent removes signals/overrides/notified.
    writeSignal({
      agentId: "a1",
      instance: "main",
      checkout: repo,
      kind: "cwd",
      at: now,
      harness: "claude",
      process: refOf(process.pid) ?? null,
      sessionId: "s1",
    });
    writeSignal({
      agentId: "a1",
      instance: "sub-old",
      checkout: repo,
      kind: "cwd",
      at: now,
      harness: "claude",
      process: refOf(process.pid) ?? null,
      sessionId: "s1",
    });
    writeAnnounced("a1", { session: "s1", epoch: "0", key: `${repo}=b` });
    expect(readAnnounced("a1", "s1")?.key).toBe(`${repo}=b`);

    // Backdate sub-old signal file mtime.
    const oldDir = path.join(dir, "state", "signals", "a1", "sub-old");
    const [oldFile] = readdirSync(oldDir);
    if (!oldFile) throw new Error("expected signal file");
    const oldTime = new Date(now - 2 * 24 * 60 * 60_000);
    utimesSync(path.join(oldDir, oldFile), oldTime, oldTime);
    pruneSignals(now - 24 * 60 * 60_000);
    expect(readSignals().map((s) => s.instance)).toEqual(["main"]);

    forgetAnnounced("a1", "s1");
    expect(readAnnounced("a1", "s1")).toBeUndefined();

    writeOverride("a1", { checkout: repo, setAt: now });
    writeAnnounced("a1", { session: "s1", epoch: "0", key: `${repo}=b` });
    forgetAgent("a1");
    expect(readSignals()).toEqual([]);
    expect(readOverrides().has("a1")).toBe(false);
    expect(readAnnounced("a1", "s1")).toBeUndefined();
  });

  it("keeps closed agents in world.agents for descendant exclusion and normalizes empty snapshot IDs", () => {
    const now = Date.now();
    const self = refOf(process.pid) ?? null;
    writeSnapshot({
      daemon: self,
      updatedAt: now,
      agents: [
        {
          id: "parent",
          title: "Parent",
          provider: "claude",
          status: "idle",
          backgroundCount: 0,
          parentAgentId: "",
          cwd: repo,
          sessionId: "",
          predecessor: "",
        },
        {
          id: "mid",
          title: "Mid",
          provider: "claude",
          status: "closed",
          backgroundCount: 0,
          parentAgentId: "parent",
          cwd: repo,
          sessionId: null,
          predecessor: null,
        },
        {
          id: "leaf",
          title: "Leaf",
          provider: "claude",
          status: "running",
          backgroundCount: 0,
          parentAgentId: "mid",
          cwd: repo,
          sessionId: null,
          predecessor: null,
        },
      ],
    });
    const world = loadWorld(now);
    expect(world.agents?.get("parent")).toMatchObject({
      parentAgentId: null,
      sessionId: null,
      predecessor: null,
    });
    expect(world.agents?.has("mid")).toBe(true);
    expect(peerView(world, "parent", repo).peers.get(repo)).toEqual([]);
  });

  it("expires and bounds CheckoutCache entries", () => {
    let clock = 1000;
    const cache = new CheckoutCache({ ttlMs: 500, maxEntries: 2, now: () => clock });
    const fresh = path.join(dir, "fresh-repo");
    const extraA = path.join(dir, "extra-a");
    const extraB = path.join(dir, "extra-b");
    mkdirSync(fresh, { recursive: true });
    mkdirSync(extraA, { recursive: true });
    mkdirSync(extraB, { recursive: true });
    expect(checkoutOf(fresh, cache)).toBeUndefined();

    // Initializing .git is seen once the TTL expires.
    mkdirSync(path.join(fresh, ".git"));
    expect(checkoutOf(fresh, cache)).toBeUndefined();
    clock += 600;
    expect(checkoutOf(fresh, cache)).toBe(fresh);

    // LRU bound (maxEntries: 2): caching extraA then touching fresh makes extraA the oldest,
    // so adding extraB evicts extraA while keeping fresh cached.
    expect(checkoutOf(extraA, cache)).toBeUndefined();
    expect(checkoutOf(fresh, cache)).toBe(fresh);
    expect(checkoutOf(extraB, cache)).toBeUndefined();

    mkdirSync(path.join(extraA, ".git"));
    // extraA was evicted so its newly added .git is discovered immediately (without waiting for TTL).
    expect(checkoutOf(extraA, cache)).toBe(extraA);

    // Nonexistent path climbs to nearest existing checkout.
    expect(checkoutOf(path.join(repo, "not-yet", "file.ts"), cache)).toBe(repo);
  });

  it("skips rewriting notified/ on steady-state prompts with unchanged peers", () => {
    const now = Date.now();
    const self = refOf(process.pid) ?? null;
    writeSignal({
      agentId: "peer-1",
      instance: "main",
      checkout: repo,
      kind: "cwd",
      at: now,
      harness: "claude",
      process: self,
      sessionId: "s-peer",
    });
    expect(noteForPrompt({ agentId: "me", cwd: repo, session: "s1", epoch: "0", now })).toContain(
      "peer-1",
    );
    const notifiedDir = path.join(dir, "state", "notified", "me");
    const [file] = readdirSync(notifiedDir);
    if (!file) throw new Error("expected notified file");
    const full = path.join(notifiedDir, file);
    const oldTime = new Date(now - 60_000);
    utimesSync(full, oldTime, oldTime);
    // Node 22 can round the requested timestamp down by a microsecond.
    const before = statSync(full).mtimeMs;

    expect(
      noteForPrompt({ agentId: "me", cwd: repo, session: "s1", epoch: "0", now: now + 1000 }),
    ).toBeUndefined();
    expect(statSync(full).mtimeMs).toBe(before);
    expect(readAnnounced("me", "s1")).toEqual({ session: "s1", epoch: "0", key: `${repo}=peer-1` });
  });
});
