// Loads the committed bundle the way omp does (one import, default export called with `pi`).
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { OmpExtensionAPI } from "../harness/omp/omp.ts";
import { refOf } from "../server/proc.ts";
import { readSignals, writeSignal } from "../server/registry.ts";
import { fakeOmp } from "./fixtures/omp-fake.ts";

const AGENT = "agent-bundle-1";
const PEER = "agent-peer-22";

let scratch: string;
let repo: string;
let previousStateDir: string | undefined;
let previousAgentId: string | undefined;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-peers-omp-bundle-")));
  repo = path.join(scratch, "repo");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  previousStateDir = process.env.PASEO_PEERS_STATE_DIR;
  previousAgentId = process.env.PASEO_AGENT_ID;
  process.env.PASEO_PEERS_STATE_DIR = path.join(scratch, "state");
  process.env.PASEO_AGENT_ID = AGENT;
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PASEO_PEERS_STATE_DIR;
  else process.env.PASEO_PEERS_STATE_DIR = previousStateDir;
  if (previousAgentId === undefined) delete process.env.PASEO_AGENT_ID;
  else process.env.PASEO_AGENT_ID = previousAgentId;
  rmSync(scratch, { recursive: true, force: true });
});

it("the bundle records signals and returns the note", async () => {
  // A computed specifier keeps the generated file out of type checking.
  const bundleUrl = new URL("../dist/omp-extension.mjs", import.meta.url).href;
  const bundle = (await import(bundleUrl)) as { default: (pi: OmpExtensionAPI) => void };
  const omp = fakeOmp();
  bundle.default(omp.pi);
  expect(omp.registered()).toEqual(["before_agent_start", "tool_result"]);

  omp.toolResult({ toolName: "write", input: { path: "a.txt" } }, { cwd: repo });
  const mine = readSignals()
    .filter((signal) => signal.agentId === AGENT)
    .sort((a, b) => a.kind.localeCompare(b.kind));
  expect(mine.map((signal) => [signal.instance, signal.kind, signal.checkout])).toEqual([
    ["main", "cwd", repo],
    ["main", "target", repo],
  ]);
  expect(mine[0]?.process?.pid).toBe(process.pid);

  writeSignal({
    agentId: PEER,
    instance: "main",
    harness: "codex",
    checkout: repo,
    kind: "cwd",
    at: Date.now(),
    process: refOf(process.pid) ?? null,
    sessionId: null,
  });
  const note = omp.prompt({}, { cwd: repo });
  expect(note?.message).toMatchObject({ customType: "paseo-peers", display: false });
  expect(note?.message.content).toContain(PEER.slice(0, 7));
  expect(omp.prompt({}, { cwd: repo })).toBeUndefined();
});
