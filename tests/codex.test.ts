import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handle } from "../harness/codex/codex.ts";
import { compactionEpoch } from "../harness/codex/rollout.ts";
import { patchTargets } from "../harness/command.ts";
import { refOf } from "../server/proc.ts";
import { readAnnounced, readSignals, writeOverride, writeSignal } from "../server/registry.ts";
import { ACTIVE_WINDOW_MS } from "../shared/model.ts";
import { AGENT_MESSAGE, AGENT_NOTIFICATION } from "./fixtures/paseo.ts";

const FIXTURES = new URL("fixtures/codex/", import.meta.url);
const PAYLOAD_TEXT = readFileSync(new URL("payloads.json", FIXTURES), "utf8");
type PayloadName = "UserPromptSubmit" | "Bash" | "BashWorkdir" | "apply_patch" | "subagentBash";

const ME = "codex-agent-1";
const PEER = "peer-agent-2";

let dir: string;
let repo: string;
let other: string;
let rollout: string;
let previousStateDir: string | undefined;

function stateDir(): string {
  return path.join(dir, "state");
}

/** A recorded payload with its placeholders pointing into this test's directory. */
function payload(name: PayloadName, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const text = PAYLOAD_TEXT.replaceAll("{repo}", repo)
    .replaceAll("{other}", other)
    .replaceAll("{rollout}", rollout);
  return { ...(JSON.parse(text) as Record<PayloadName, Record<string, unknown>>)[name], ...extra };
}

function run(input: unknown, now = Date.now()) {
  return handle(input, { agentId: ME, now, sessionCwd: repo });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pp-codex-"));
  repo = path.join(dir, "repo");
  other = path.join(dir, "other");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  mkdirSync(path.join(repo, "sub"));
  mkdirSync(other);
  writeFileSync(path.join(other, ".git"), "gitdir: ../repo/.git/worktrees/other\n");
  rollout = path.join(dir, "rollout.jsonl");
  writeFileSync(rollout, "");
  previousStateDir = process.env.PASEO_PEERS_STATE_DIR;
  process.env.PASEO_PEERS_STATE_DIR = stateDir();
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PASEO_PEERS_STATE_DIR;
  else process.env.PASEO_PEERS_STATE_DIR = previousStateDir;
  rmSync(dir, { recursive: true, force: true });
});

/** A Paseo snapshot from a live "daemon" (this process) with this agent and an idle peer. */
function paseoWithPeer(): void {
  const agent = (id: string, title: string, provider: string) => ({
    id,
    title,
    provider,
    status: "idle",
    backgroundCount: 0,
    parentAgentId: null,
    cwd: repo,
    sessionId: null,
    predecessor: null,
  });
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(
    path.join(stateDir(), "agents.json"),
    JSON.stringify({
      daemon: refOf(process.pid),
      updatedAt: Date.now(),
      agents: [agent(ME, "Codex work", "codex"), agent(PEER, "Peer work", "claude")],
    }),
  );
  writeSignal({
    agentId: PEER,
    instance: "main",
    checkout: repo,
    kind: "cwd",
    at: Date.now(),
    harness: "claude",
    process: null,
    sessionId: null,
  });
}

function signalsOf(agentId: string) {
  return readSignals()
    .filter((signal) => signal.agentId === agentId)
    .map(({ instance, checkout, kind, harness }) => ({ instance, checkout, kind, harness }));
}

describe("patchTargets", () => {
  it("reads every header that names a written file", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: a/new.txt",
      "+x",
      "*** Update File: /abs/b.txt",
      "*** Move to: c.txt",
      "@@",
      "-old",
      "+*** Add File: not-a-header.txt",
      "*** Delete File: d.txt",
      "*** End Patch",
    ].join("\n");
    expect(patchTargets(patch)).toEqual(["a/new.txt", "/abs/b.txt", "c.txt", "d.txt"]);
  });
});

describe("compactionEpoch", () => {
  it("counts compacted records, not text that mentions them", () => {
    const fixture = path.join(dir, "fixture.jsonl");
    copyFileSync(new URL("rollout-compacted.jsonl", FIXTURES), fixture);
    expect(compactionEpoch(fixture)).toBe("1");
    appendFileSync(fixture, `${JSON.stringify({ type: "compacted", payload: {} })}\n`);
    expect(compactionEpoch(fixture)).toBe("2");
  });

  it("reads a missing rollout as no compaction", () => {
    expect(compactionEpoch(path.join(dir, "missing.jsonl"))).toBe("0");
    expect(compactionEpoch(undefined)).toBe("0");
  });
});

describe("PostToolUse", () => {
  it("records the session's checkout for the main instance", () => {
    expect(run(payload("Bash"))).toBeUndefined();
    expect(signalsOf(ME)).toEqual([
      { instance: "main", checkout: repo, kind: "cwd", harness: "codex" },
    ]);
  });

  it("records a shell call's workdir, which Codex reports as the input's cwd, as a target", () => {
    run(payload("BashWorkdir"));
    expect(signalsOf(ME)).toEqual([
      { instance: "main", checkout: other, kind: "target", harness: "codex" },
    ]);
  });

  it("records the checkouts a shell command changes into", () => {
    run(payload("Bash", { tool_input: { command: `cd ${other} && git status` } }));
    expect(signalsOf(ME)).toEqual([
      { instance: "main", checkout: other, kind: "target", harness: "codex" },
    ]);
  });

  it("records every checkout an apply_patch writes", () => {
    run(payload("apply_patch"));
    const signals = signalsOf(ME);
    expect(signals).toHaveLength(2);
    expect(signals).toEqual(
      expect.arrayContaining([
        { instance: "main", checkout: repo, kind: "target", harness: "codex" },
        { instance: "main", checkout: other, kind: "target", harness: "codex" },
      ]),
    );
  });

  it("resolves relative patch paths against the call's cwd", () => {
    const patch = "*** Begin Patch\n*** Add File: ../other/x.txt\n+x\n*** End Patch";
    run(payload("apply_patch", { tool_input: { command: patch } }));
    expect(signalsOf(ME)).toEqual([
      { instance: "main", checkout: other, kind: "target", harness: "codex" },
    ]);
  });

  it("treats a same-checkout workdir subdirectory as cwd only, preserving set_checkout", () => {
    const now = Date.now();
    writeOverride(ME, { checkout: other, setAt: now - 5000 });
    run(payload("Bash", { cwd: path.join(repo, "sub") }), now);
    expect(signalsOf(ME)).toEqual([
      { instance: "main", checkout: repo, kind: "cwd", harness: "codex" },
    ]);
  });

  it("records a subagent's call under its agent_id", () => {
    run(payload("subagentBash"));
    expect(signalsOf(ME)).toEqual([
      {
        instance: "01a25ce5-c5a4-7eb2-a42a-918b1f84e0d6",
        checkout: repo,
        kind: "cwd",
        harness: "codex",
      },
    ]);
  });
});

describe("UserPromptSubmit", () => {
  it("leaves a peer announcement and the later all-clear for the next human prompt", () => {
    paseoWithPeer();
    const human = payload("UserPromptSubmit");
    const session = String(human.session_id);
    expect(run({ ...human, prompt: AGENT_MESSAGE })).toBeUndefined();
    expect(readAnnounced(ME, session)).toBeUndefined();
    expect(run(human)).toMatchObject({
      hookSpecificOutput: { additionalContext: expect.stringContaining('"Peer work"') },
    });

    const announced = readAnnounced(ME, session);
    expect(announced?.key).toContain(PEER);
    const later = Date.now() + ACTIVE_WINDOW_MS + 1;
    expect(run({ ...human, prompt: AGENT_NOTIFICATION }, later)).toBeUndefined();
    expect(readAnnounced(ME, session)).toEqual(announced);
    expect(run(human, later)).toMatchObject({
      hookSpecificOutput: { additionalContext: expect.stringContaining("No other Paseo agents") },
    });
    expect(run(human, later)).toBeUndefined();
  });

  it("adds the note to the first prompt and not to the next one", () => {
    paseoWithPeer();
    const output = run(payload("UserPromptSubmit"));
    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: expect.stringContaining('"Peer work"'),
      },
    });
    expect(readAnnounced(ME, "01a25ce5-1e84-74c0-a598-c0e8f5b657aa")).toMatchObject({
      session: "01a25ce5-1e84-74c0-a598-c0e8f5b657aa",
      epoch: "0",
    });
    expect(run(payload("UserPromptSubmit"))).toBeUndefined();
  });

  it("announces again after a compaction", () => {
    paseoWithPeer();
    expect(run(payload("UserPromptSubmit"))).toBeDefined();
    appendFileSync(rollout, `${JSON.stringify({ type: "compacted", payload: {} })}\n`);
    expect(run(payload("UserPromptSubmit"))).toBeDefined();
    expect(readAnnounced(ME, "01a25ce5-1e84-74c0-a598-c0e8f5b657aa")?.epoch).toBe("1");
  });

  it("skips slash commands and subagent prompts", () => {
    paseoWithPeer();
    expect(run(payload("UserPromptSubmit", { prompt: "/compact" }))).toBeUndefined();
    expect(run(payload("UserPromptSubmit", { agent_id: "sub-1" }))).toBeUndefined();
    expect(readAnnounced(ME, "01a25ce5-1e84-74c0-a598-c0e8f5b657aa")).toBeUndefined();
  });

  it("records no signal", () => {
    paseoWithPeer();
    run(payload("UserPromptSubmit"));
    expect(signalsOf(ME)).toEqual([]);
  });
});
