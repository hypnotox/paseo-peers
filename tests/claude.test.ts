import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handle } from "../harness/claude/claude.ts";
import { refOf } from "../server/proc.ts";
import { readAnnounced, readSignals, writeOverride, writeSignal } from "../server/registry.ts";
import { AGENT_MESSAGE } from "./fixtures/paseo.ts";

const BUNDLE = fileURLToPath(new URL("../dist/claude-hook.mjs", import.meta.url));
const ME = "claude-agent-1";
const PEER = "peer-agent-2";
const SESSION = "ses-claude-1";

let dir: string;
let repo: string;
let worktree: string;
let previousStateDir: string | undefined;

function stateDir(): string {
  return path.join(dir, "state");
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pp-claude-")));
  repo = path.join(dir, "repo");
  worktree = path.join(dir, "repo-wt");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  mkdirSync(path.join(repo, "sub"));
  mkdirSync(worktree, { recursive: true });
  writeFileSync(path.join(worktree, ".git"), "gitdir: ../repo/.git/worktrees/wt\n");
  previousStateDir = process.env.PASEO_PEERS_STATE_DIR;
  process.env.PASEO_PEERS_STATE_DIR = stateDir();
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PASEO_PEERS_STATE_DIR;
  else process.env.PASEO_PEERS_STATE_DIR = previousStateDir;
  rmSync(dir, { recursive: true, force: true });
});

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
      agents: [agent(ME, "Claude work", "claude"), agent(PEER, "Peer work", "codex")],
    }),
  );
  writeSignal({
    agentId: PEER,
    instance: "main",
    checkout: repo,
    kind: "cwd",
    at: Date.now(),
    harness: "codex",
    process: null,
    sessionId: null,
  });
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
    .sort((a, b) => `${a.kind}:${a.checkout}`.localeCompare(`${b.kind}:${b.checkout}`));
}

describe("Claude Code hook", () => {
  it("records cwd, write targets, shell targets, failure events, reads elsewhere, and subagents", () => {
    const now = Date.now();
    expect(
      handle(
        {
          hook_event_name: "PostToolUse",
          cwd: repo,
          session_id: SESSION,
          tool_name: "Bash",
          tool_input: { command: "ls" },
        },
        ME,
        now,
      ),
    ).toBeUndefined();
    expect(signalsOf(ME)).toEqual([
      { instance: "main", kind: "cwd", checkout: repo, harness: "claude", sessionId: SESSION },
    ]);

    // Edit into worktree writes a target signal there without a root cwd signal.
    handle(
      {
        hook_event_name: "PostToolUse",
        cwd: repo,
        session_id: SESSION,
        agent_id: "sub-1",
        tool_name: "Edit",
        tool_input: { file_path: path.join(worktree, "a.ts") },
      },
      ME,
      now,
    );
    // Failed Bash command in another checkout still records a target signal.
    handle(
      {
        hook_event_name: "PostToolUseFailure",
        cwd: repo,
        session_id: SESSION,
        agent_id: "sub-2",
        tool_name: "Bash",
        tool_input: { command: `cd ${worktree} && npm test` },
      },
      ME,
      now,
    );
    // Reading another checkout records neither cwd nor target.
    handle(
      {
        hook_event_name: "PostToolUse",
        cwd: repo,
        session_id: SESSION,
        agent_id: "sub-read",
        tool_name: "Read",
        tool_input: { file_path: path.join(worktree, "README.md") },
      },
      ME,
      now,
    );

    expect(signalsOf(ME)).toEqual([
      { instance: "main", kind: "cwd", checkout: repo, harness: "claude", sessionId: SESSION },
      {
        instance: "sub-1",
        kind: "target",
        checkout: worktree,
        harness: "claude",
        sessionId: SESSION,
      },
      {
        instance: "sub-2",
        kind: "target",
        checkout: worktree,
        harness: "claude",
        sessionId: SESSION,
      },
    ]);
  });

  it("does not emit a root target for same-checkout cd, preserving set_checkout", () => {
    const now = Date.now();
    writeOverride(ME, { checkout: worktree, setAt: now - 5000 });
    handle(
      {
        hook_event_name: "PostToolUse",
        cwd: repo,
        session_id: SESSION,
        tool_name: "Bash",
        tool_input: { command: "cd sub && make" },
      },
      ME,
      now,
    );
    expect(signalsOf(ME)).toEqual([
      { instance: "main", kind: "cwd", checkout: repo, harness: "claude", sessionId: SESSION },
    ]);
  });

  it("injects the note on the first user prompt, stays quiet on repeats, and resets on compact/clear", () => {
    paseoWithPeer();
    const now = Date.now();
    const prompt = (text: string, extra: Record<string, unknown> = {}) =>
      handle(
        {
          hook_event_name: "UserPromptSubmit",
          cwd: repo,
          session_id: SESSION,
          prompt: text,
          ...extra,
        },
        ME,
        now,
      );

    // Automatic/subagent prompts are skipped without saving announcement state.
    expect(prompt("/compact")).toBeUndefined();
    expect(prompt(AGENT_MESSAGE)).toBeUndefined();
    expect(prompt("<task-notification>done</task-notification>")).toBeUndefined();
    expect(prompt("hi", { agent_id: "sub-1" })).toBeUndefined();
    expect(readAnnounced(ME, SESSION)).toBeUndefined();

    const first = prompt("please commit");
    expect(first).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: expect.stringContaining('"Peer work"'),
      },
    });
    expect(prompt("next message")).toBeUndefined();

    // Unrelated SessionStart source or subagent SessionStart keeps the announcement.
    handle(
      { hook_event_name: "SessionStart", cwd: repo, session_id: SESSION, source: "resume" },
      ME,
      now,
    );
    handle(
      {
        hook_event_name: "SessionStart",
        cwd: repo,
        session_id: SESSION,
        agent_id: "sub-1",
        source: "compact",
      },
      ME,
      now,
    );
    expect(prompt("still quiet")).toBeUndefined();

    // Main-session compact resets the announcement so the next prompt carries the note again.
    handle(
      { hook_event_name: "SessionStart", cwd: repo, session_id: SESSION, source: "compact" },
      ME,
      now,
    );
    expect(readAnnounced(ME, SESSION)).toBeUndefined();
    expect(prompt("after compact")).toBeDefined();

    // /clear also resets.
    handle(
      { hook_event_name: "SessionStart", cwd: repo, session_id: SESSION, source: "clear" },
      ME,
      now,
    );
    expect(prompt("after clear")).toBeDefined();
  });
});

describe("bundled Claude Code hook", () => {
  function run(input: unknown, agentId: string | undefined): string {
    const env: NodeJS.ProcessEnv = { ...process.env, PASEO_PEERS_STATE_DIR: stateDir() };
    if (agentId === undefined) delete env.PASEO_AGENT_ID;
    else env.PASEO_AGENT_ID = agentId;
    return execFileSync(process.execPath, [BUNDLE], {
      input: JSON.stringify(input),
      encoding: "utf8",
      env,
    });
  }

  it("records a tool call, prints additionalContext on prompt, and does nothing outside Paseo", () => {
    expect(
      run(
        {
          hook_event_name: "PostToolUse",
          cwd: repo,
          session_id: SESSION,
          tool_name: "Write",
          tool_input: { file_path: path.join(worktree, "new.ts") },
        },
        ME,
      ),
    ).toBe("");
    expect(signalsOf(ME)).toEqual([
      expect.objectContaining({ kind: "target", checkout: worktree }),
    ]);

    paseoWithPeer();
    const out = JSON.parse(
      run(
        {
          hook_event_name: "UserPromptSubmit",
          cwd: repo,
          session_id: SESSION,
          prompt: "ship it",
        },
        ME,
      ),
    );
    expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput.additionalContext).toContain('"Peer work"');

    // Outside Paseo: no output, no signals.
    expect(
      run(
        {
          hook_event_name: "UserPromptSubmit",
          cwd: repo,
          session_id: "ses-outside",
          prompt: "hello",
        },
        undefined,
      ),
    ).toBe("");
  });
});
