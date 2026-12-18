import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import paseoPeers, { epochOf, register, targetsOf } from "../harness/omp/extension.ts";
import type { ToolResultEvent } from "../harness/omp/omp.ts";
import { refOf } from "../server/proc.ts";
import { readSignals, writeOverride, writeSignal } from "../server/registry.ts";
import { fakeOmp } from "./fixtures/omp-fake.ts";
import { AGENT_MESSAGE } from "./fixtures/paseo.ts";

const AGENT = "agent-a-0001";
const PEER = "agent-b-0002";

let scratch: string;
let repo: string;
let other: string;
let previousStateDir: string | undefined;

function checkout(name: string): string {
  const directory = path.join(scratch, name);
  mkdirSync(path.join(directory, ".git"), { recursive: true });
  mkdirSync(path.join(directory, "src"), { recursive: true });
  return realpathSync(directory);
}

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-peers-omp-")));
  previousStateDir = process.env.PASEO_PEERS_STATE_DIR;
  process.env.PASEO_PEERS_STATE_DIR = path.join(scratch, "state");
  repo = checkout("repo");
  other = checkout("other");
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PASEO_PEERS_STATE_DIR;
  else process.env.PASEO_PEERS_STATE_DIR = previousStateDir;
  rmSync(scratch, { recursive: true, force: true });
});

function setup() {
  const omp = fakeOmp();
  register(omp.pi, AGENT, Date.now);
  return omp;
}

function signalsOf(agentId: string) {
  return readSignals()
    .filter((signal) => signal.agentId === agentId)
    .map(({ instance, kind, checkout, harness, sessionId }) => ({
      instance,
      kind,
      checkout,
      harness,
      sessionId,
    }))
    .sort((a, b) => `${a.kind}${a.checkout}`.localeCompare(`${b.kind}${b.checkout}`));
}

/** A live peer in `where`: without agents.json a signal counts while its process runs. */
function peerIn(where: string): void {
  writeSignal({
    agentId: PEER,
    instance: "main",
    harness: "claude",
    checkout: where,
    kind: "cwd",
    at: Date.now(),
    process: refOf(process.pid) ?? null,
    sessionId: null,
  });
}

function result(toolName: string, extra: Partial<ToolResultEvent> = {}) {
  return { toolName, ...extra };
}

describe("omp tool signals", () => {
  it("records the session cwd for the main session", () => {
    const omp = setup();
    omp.toolResult(result("read", { input: { path: "src/a.ts" } }), {
      cwd: path.join(repo, "src"),
    });
    expect(signalsOf(AGENT)).toEqual([
      { instance: "main", kind: "cwd", checkout: repo, harness: "omp", sessionId: "session-1" },
    ]);
  });

  it("records the checkout an edit wrote, relative to the session cwd", () => {
    const omp = setup();
    omp.toolResult(result("edit", { input: { path: "../other/src/x.ts" } }), { cwd: repo });
    expect(signalsOf(AGENT)).toEqual([
      { instance: "main", kind: "target", checkout: other, harness: "omp", sessionId: "session-1" },
    ]);
  });

  it("records a write and a hashline edit of several files", () => {
    const omp = setup();
    omp.toolResult(result("write", { input: { path: path.join(repo, "new.txt") } }), { cwd: repo });
    omp.toolResult(
      result("edit", { input: { paths: [path.join(other, "a"), path.join(repo, "b")] } }),
      { cwd: repo },
    );
    expect(signalsOf(AGENT).map((s) => [s.kind, s.checkout])).toEqual([
      ["cwd", repo],
      ["target", other],
      ["target", repo],
    ]);
  });

  it("records the directory bash ran in and a cd in its command without defeating set_checkout in the same checkout", () => {
    const omp = setup();
    omp.toolResult(result("bash", { input: { command: "make" }, details: { cwd: other } }), {
      cwd: repo,
    });
    expect(signalsOf(AGENT).map((s) => [s.kind, s.checkout])).toEqual([["target", other]]);

    // A hoisted `cd src` staying inside `repo` must record only `cwd`, preserving set_checkout.
    const otherAgent = "agent-override";
    const omp2 = fakeOmp();
    register(omp2.pi, otherAgent, Date.now);
    writeOverride(otherAgent, { checkout: other, setAt: Date.now() - 5000 });
    omp2.toolResult(
      result("bash", {
        input: { command: "cd src && make" },
        details: { cwd: path.join(repo, "src") },
      }),
      { cwd: repo },
    );
    expect(signalsOf(otherAgent).map((s) => [s.kind, s.checkout])).toEqual([["cwd", repo]]);

    expect(
      targetsOf({
        toolName: "bash",
        toolCallId: "c",
        input: { command: "cd ../other && git -C /x status" },
        details: undefined,
        isError: false,
      }),
    ).toEqual({ targets: [], shellTargets: ["../other", "/x"], toolCwd: undefined });
  });

  it("never throws on malformed omp events", () => {
    const omp = setup();
    expect(() =>
      omp.toolResult(
        { toolName: "edit", input: null as unknown as Record<string, unknown> },
        { cwd: repo },
      ),
    ).not.toThrow();
    expect(() => omp.prompt({ prompt: null as unknown as string }, { cwd: repo })).not.toThrow();
  });

  it("records a subagent's call under its own id", () => {
    const omp = setup();
    omp.toolResult(result("read"), { cwd: repo, kind: "sub", agentId: "0-Explore", id: "sub-s" });
    expect(signalsOf(AGENT)).toEqual([
      { instance: "0-Explore", kind: "cwd", checkout: repo, harness: "omp", sessionId: "sub-s" },
    ]);
  });

  it("ignores omp URLs and tools that write nothing", () => {
    const call = (toolName: string, input: Record<string, unknown>): ToolResultEvent => ({
      toolName,
      toolCallId: "c",
      input,
      details: undefined,
      isError: false,
    });
    expect(targetsOf(call("write", { path: "local://notes.md" }))).toEqual({
      targets: [],
      shellTargets: [],
      toolCwd: undefined,
    });
    expect(targetsOf(call("read", { path: "/etc/hosts" }))).toEqual({
      targets: [],
      shellTargets: [],
      toolCwd: undefined,
    });
    expect(targetsOf(call("bash", { command: "ls" }))).toEqual({
      targets: [],
      shellTargets: [],
      toolCwd: undefined,
    });
  });
});

describe("omp peer note", () => {
  it("tells the first user prompt, not a repeat, and again after compaction", () => {
    peerIn(repo);
    const omp = setup();
    const first = omp.prompt({}, { cwd: repo });
    expect(first?.message.customType).toBe("paseo-peers");
    expect(first?.message.display).toBe(false);
    expect(first?.message.content).toContain(`Other Paseo agents active in ${repo}:`);
    expect(first?.message.content).toContain(PEER.slice(0, 7));

    expect(omp.prompt({}, { cwd: repo })).toBeUndefined();
    const compacted = [
      { type: "message", id: "m1" },
      { type: "compaction", id: "c1" },
    ];
    expect(omp.prompt({}, { cwd: repo, branch: compacted })?.message.content).toContain(repo);
    expect(omp.prompt({}, { cwd: repo, branch: compacted })).toBeUndefined();
    expect(omp.prompt({}, { cwd: repo, id: "session-2", branch: compacted })).toBeDefined();
  });

  it("skips subagents, revives, peer messages and slash commands without using up the first note", () => {
    peerIn(repo);
    const omp = setup();
    expect(omp.prompt({}, { cwd: repo, kind: "sub", agentId: "0-Task" })).toBeUndefined();
    expect(omp.prompt({ reason: "revive", prompt: "" }, { cwd: repo })).toBeUndefined();
    expect(omp.prompt({ prompt: "/compact" }, { cwd: repo })).toBeUndefined();
    expect(omp.prompt({ prompt: AGENT_MESSAGE }, { cwd: repo })).toBeUndefined();
    expect(omp.prompt({}, { cwd: repo })).toBeDefined();
  });

  it("says nothing without peers", () => {
    const omp = setup();
    expect(omp.prompt({}, { cwd: repo })).toBeUndefined();
  });
});

describe("omp compaction marker", () => {
  it("is the newest compaction or /clear boundary on the branch", () => {
    expect(epochOf([])).toBe("0");
    expect(
      epochOf([
        { type: "compaction", id: "c1" },
        { type: "message", id: "m" },
        { type: "reset_boundary", id: "r1" },
        { type: "message", id: "m2" },
      ]),
    ).toBe("r1");
  });
});

describe("omp extension entry", () => {
  it("registers nothing outside Paseo", () => {
    const saved = process.env.PASEO_AGENT_ID;
    delete process.env.PASEO_AGENT_ID;
    try {
      const omp = fakeOmp();
      paseoPeers(omp.pi);
      expect(omp.registered()).toEqual([]);
    } finally {
      if (saved !== undefined) process.env.PASEO_AGENT_ID = saved;
    }
  });
});
