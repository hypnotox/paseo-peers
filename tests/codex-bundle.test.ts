import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refOf } from "../server/proc.ts";
import { readSignals, writeSignal } from "../server/registry.ts";
import { AGENT_MESSAGE } from "./fixtures/paseo.ts";

const BUNDLE = fileURLToPath(new URL("../dist/codex-hook.mjs", import.meta.url));
const PAYLOADS = JSON.parse(
  readFileSync(new URL("fixtures/codex/payloads.json", import.meta.url), "utf8"),
) as Record<string, Record<string, unknown>>;

const ME = "codex-agent-1";
const PEER = "peer-agent-2";

let dir: string;
let repo: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pp-codex-bundle-"));
  repo = path.join(dir, "repo");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  previousStateDir = process.env.PASEO_PEERS_STATE_DIR;
  process.env.PASEO_PEERS_STATE_DIR = path.join(dir, "state");
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PASEO_PEERS_STATE_DIR;
  else process.env.PASEO_PEERS_STATE_DIR = previousStateDir;
  rmSync(dir, { recursive: true, force: true });
});

/** Runs the bundled hook as Codex does: input on stdin, started in the session's directory. */
function runHook(input: Record<string, unknown>, agentId: string | undefined): string {
  const env: NodeJS.ProcessEnv = { ...process.env, PASEO_PEERS_STATE_DIR: path.join(dir, "state") };
  if (agentId === undefined) delete env.PASEO_AGENT_ID;
  else env.PASEO_AGENT_ID = agentId;
  return execFileSync(process.execPath, [BUNDLE], {
    cwd: repo,
    env,
    input: JSON.stringify({ ...input, cwd: repo, transcript_path: path.join(dir, "none.jsonl") }),
    encoding: "utf8",
  });
}

describe("bundled Codex hook", () => {
  it("records a tool call of a Paseo agent", () => {
    expect(runHook(PAYLOADS.Bash ?? {}, ME)).toBe("");
    const signals = readSignals().filter((signal) => signal.agentId === ME);
    expect(signals).toMatchObject([{ instance: "main", checkout: repo, kind: "cwd" }]);
    expect(signals[0]?.process).not.toBeNull();
  });

  it("does nothing outside Paseo", () => {
    runHook(PAYLOADS.Bash ?? {}, undefined);
    expect(readSignals()).toEqual([]);
  });

  it("prints additionalContext on the human prompt following a peer message", () => {
    const agent = (id: string, title: string) => ({
      id,
      title,
      provider: "codex",
      status: "idle",
      cwd: repo,
    });
    mkdirSync(path.join(dir, "state"), { recursive: true });
    writeFileSync(
      path.join(dir, "state", "agents.json"),
      JSON.stringify({
        daemon: refOf(process.pid),
        updatedAt: Date.now(),
        agents: [agent(ME, "Mine"), agent(PEER, "Peer work")],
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
    const human = PAYLOADS.UserPromptSubmit ?? {};
    expect(runHook({ ...human, prompt: AGENT_MESSAGE }, ME)).toBe("");
    const output = JSON.parse(runHook(human, ME));
    expect(output.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(output.hookSpecificOutput.additionalContext).toContain('"Peer work"');
  });
});
