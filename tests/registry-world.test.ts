import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAlive, type ProcessRef, refOf } from "../server/proc.ts";
import {
  readSignals,
  readSnapshot,
  writeOverride,
  writeSignal,
  writeSnapshot,
} from "../server/registry.ts";
import { loadWorld } from "../server/world.ts";
import { activeCheckouts } from "../shared/model.ts";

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
});
