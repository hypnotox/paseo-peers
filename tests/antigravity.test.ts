import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handle } from "../harness/antigravity/antigravity.ts";
import { refOf } from "../server/proc.ts";
import { readAnnounced, readSignals, writeSignal } from "../server/registry.ts";
import { AGENT_MESSAGE } from "./fixtures/paseo.ts";

const FIXTURES = new URL("fixtures/antigravity/", import.meta.url);
const BUNDLE = fileURLToPath(new URL("../dist/antigravity-hook.mjs", import.meta.url));
const PAYLOADS = JSON.parse(readFileSync(new URL("payloads.json", FIXTURES), "utf8")) as Record<
  "PreInvocation" | "PostToolUse",
  Record<string, unknown>
>;

const ME = "agy-agent-1";
const PEER = "peer-agent-2";
const MAIN = "conv-main";
const SUB = "conv-sub";

let dir: string;
let repo: string;
let worktree: string;
let previousStateDir: string | undefined;

function stateDir(): string {
  return path.join(dir, "state");
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pp-agy-"));
  repo = path.join(dir, "repo");
  worktree = path.join(dir, "repo-wt");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  mkdirSync(path.join(repo, "src"));
  mkdirSync(worktree);
  writeFileSync(path.join(worktree, ".git"), "gitdir: ../repo/.git/worktrees/wt\n");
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
      agents: [agent(ME, "Agy work", "antigravity"), agent(PEER, "Peer work", "claude")],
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

/** A copy of a fixture transcript that a test may append to. */
function transcript(name: string): string {
  const file = path.join(dir, `${name}`);
  copyFileSync(new URL(name, FIXTURES), file);
  return file;
}

function payload(
  event: "PreInvocation" | "PostToolUse",
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...PAYLOADS[event],
    conversationId: MAIN,
    rootConversationId: MAIN,
    cwd: repo,
    workspacePaths: [repo],
    transcriptPath: path.join(dir, "missing.jsonl"),
    ...extra,
  };
}

function toolCall(
  name: string,
  args: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return payload("PostToolUse", { toolCall: { id: "call_1", name, args }, ...extra });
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
    }));
}

describe("PostToolUse", () => {
  it("records the main conversation's cwd", () => {
    expect(handle(toolCall("run_command", { CommandLine: "ls" }), ME, Date.now())).toEqual({});
    expect(signalsOf(ME)).toEqual([
      { instance: "main", kind: "cwd", checkout: repo, harness: "antigravity", sessionId: MAIN },
    ]);
  });

  it("records the checkout a file tool wrote, relative paths against the cwd", () => {
    const write = toolCall("write_file", { Path: path.join(worktree, "a.txt"), Content: "x" });
    handle(write, ME, Date.now());
    handle(
      toolCall("edit_file", { Path: "src/b.ts", Target: "a", Replacement: "b" }),
      ME,
      Date.now(),
    );
    expect(signalsOf(ME)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "target", checkout: worktree }),
        expect.objectContaining({ kind: "target", checkout: repo }),
      ]),
    );
  });

  it("records where a command changes directory to", () => {
    handle(toolCall("run_command", { CommandLine: "cd ../repo-wt && make" }), ME, Date.now());
    expect(signalsOf(ME)).toEqual([
      expect.objectContaining({ kind: "target", checkout: worktree }),
    ]);
  });

  it("records a subagent's call under its own conversation id", () => {
    const call = toolCall("run_command", { CommandLine: "ls" }, { conversationId: SUB });
    handle(call, ME, Date.now());
    expect(signalsOf(ME)).toEqual([
      { instance: SUB, kind: "cwd", checkout: repo, harness: "antigravity", sessionId: MAIN },
    ]);
  });

  it("records no target for a read, and no cwd signal when the read is in another checkout", () => {
    handle(toolCall("read_file", { Path: path.join(repo, "a.txt") }), ME, Date.now());
    expect(signalsOf(ME)).toEqual([expect.objectContaining({ kind: "cwd", checkout: repo })]);
    handle(toolCall("read_file", { Path: path.join(worktree, "a.txt") }), OTHER_READER, Date.now());
    expect(signalsOf(OTHER_READER)).toEqual([]);
  });

  it("handles prototype-key tool names safely and treats same-checkout run_workflow Cwd as cwd only", () => {
    expect(handle(toolCall("toString", {}), ME, Date.now())).toEqual({});
    expect(
      handle(toolCall("run_workflow", { Cwd: path.join(repo, "src") }), ME, Date.now()),
    ).toEqual({});
    expect(signalsOf(ME)).toEqual([expect.objectContaining({ kind: "cwd", checkout: repo })]);
  });
});

const OTHER_READER = "agent-reader";

describe("PreInvocation", () => {
  const prompt = (file: string, extra: Record<string, unknown> = {}) =>
    payload("PreInvocation", { transcriptPath: file, ...extra });

  it("injects the note as a system message on a person's first prompt, then not again", () => {
    paseoWithPeer();
    const file = transcript("user-prompt.jsonl");
    const output = handle(prompt(file), ME, Date.now());
    expect(Object.keys(output)).toEqual(["injectSteps"]);
    const steps = (output as { injectSteps: unknown[] }).injectSteps;
    expect(steps).toEqual([{ systemMessage: { systemMessage: expect.any(String) } }]);
    expect(JSON.stringify(steps)).toContain("Peer work");
    expect(handle(prompt(file), ME, Date.now())).toEqual({});
  });

  it("tells the agent again after a compaction", () => {
    paseoWithPeer();
    expect(handle(prompt(transcript("user-prompt.jsonl")), ME, Date.now())).not.toEqual({});
    const compacted = handle(prompt(transcript("after-compaction.jsonl")), ME, Date.now());
    expect(compacted).not.toEqual({});
    expect(readAnnounced(ME, MAIN)).toMatchObject({ session: MAIN, epoch: "1" });
  });

  it("injects after steps other hooks added to the same call", () => {
    paseoWithPeer();
    const output = handle(prompt(transcript("prompt-after-injected-step.jsonl")), ME, Date.now());
    expect(output).not.toEqual({});
  });

  it("stays silent on automatic turns, slash commands, later calls and subagents", () => {
    paseoWithPeer();
    const agentPrompt = path.join(dir, "agent.jsonl");
    writeFileSync(
      agentPrompt,
      JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: `<USER_REQUEST>\n${AGENT_MESSAGE}\n</USER_REQUEST>`,
      }),
    );
    const quiet = [
      prompt(agentPrompt),
      prompt(transcript("wake-up.jsonl")),
      prompt(transcript("compact-command.jsonl")),
      prompt(transcript("user-prompt.jsonl"), { invocationNum: 1 }),
      prompt(transcript("user-prompt.jsonl"), { conversationId: SUB }),
      prompt(path.join(dir, "missing.jsonl")),
    ];
    for (const input of quiet) expect(handle(input, ME, Date.now())).toEqual({});
    // None of them counts as having told the agent.
    expect(readAnnounced(ME, MAIN)).toBeUndefined();
  });

  it("injects nothing without peers", () => {
    expect(handle(prompt(transcript("user-prompt.jsonl")), ME, Date.now())).toEqual({});
  });
});

describe("bundled hook", () => {
  function run(input: unknown, env: Record<string, string | undefined>): string {
    return execFileSync("node", [BUNDLE], {
      input: JSON.stringify(input),
      encoding: "utf8",
      env: { PATH: process.env.PATH, PASEO_PEERS_STATE_DIR: stateDir(), ...env },
    });
  }

  it("prints the injected note, exactly the documented shape", () => {
    paseoWithPeer();
    const input = payload("PreInvocation", { transcriptPath: transcript("user-prompt.jsonl") });
    const output = JSON.parse(run(input, { PASEO_AGENT_ID: ME }));
    expect(output).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: expect.any(String) } }],
    });
    expect(output.injectSteps[0].systemMessage.systemMessage).toContain('source="paseo-peers"');
  });

  it("records a tool call and prints an empty object", () => {
    const output = run(toolCall("write_file", { Path: path.join(worktree, "a.txt") }), {
      PASEO_AGENT_ID: ME,
    });
    expect(output).toBe("{}");
    expect(signalsOf(ME)).toEqual([
      expect.objectContaining({ kind: "target", checkout: worktree }),
    ]);
  });

  it("does nothing outside Paseo", () => {
    paseoWithPeer();
    const input = payload("PreInvocation", { transcriptPath: transcript("user-prompt.jsonl") });
    expect(run(input, { PASEO_AGENT_ID: undefined })).toBe("{}");
    expect(run(toolCall("run_command", { CommandLine: "ls" }), {})).toBe("{}");
    expect(signalsOf(ME)).toEqual([]);
  });
});
