import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refOf } from "../server/proc.ts";
import { readOverride, writeSignal, writeSnapshot } from "../server/registry.ts";
import { checkoutPeersTool, setCheckoutTool } from "../server/tools.ts";

let dir: string;
let repo: string;
let worktree: string;
let outside: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pp-tools-")));
  repo = path.join(dir, "repo");
  worktree = path.join(dir, "wt");
  outside = path.join(dir, "outside");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(path.join(worktree, ".git"), "gitdir: ../repo/.git/worktrees/wt\n");
  mkdirSync(outside, { recursive: true });
  previousStateDir = process.env.PASEO_PEERS_STATE_DIR;
  process.env.PASEO_PEERS_STATE_DIR = path.join(dir, "state");
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PASEO_PEERS_STATE_DIR;
  else process.env.PASEO_PEERS_STATE_DIR = previousStateDir;
  rmSync(dir, { recursive: true, force: true });
});

function ctx(cwd: string, id = "agent-a") {
  return {
    agent: {
      id,
      workspaceId: null,
      parentAgentId: null,
      provider: "claude",
      cwd,
      title: "Mine",
      background: false,
      metadata: {},
    },
    paseo: {} as never,
    notifications: {} as never,
    signal: new AbortController().signal,
  };
}

describe("setCheckoutTool & checkoutPeersTool", () => {
  it("declares, reports, and clears a checkout override", async () => {
    const setResult = await setCheckoutTool.execute({ path: "../wt" }, ctx(repo));
    expect(setResult.isError).toBeUndefined();
    expect(setResult.text).toContain(worktree);
    expect(readOverride("agent-a")?.checkout).toBe(worktree);

    const now = Date.now();
    writeSnapshot({
      daemon: refOf(process.pid) ?? null,
      updatedAt: now,
      agents: [
        {
          id: "agent-a",
          title: "Mine",
          provider: "claude",
          status: "running",
          backgroundCount: 0,
          parentAgentId: null,
          cwd: repo,
          sessionId: null,
          predecessor: null,
        },
        {
          id: "agent-b",
          title: "Peer",
          provider: "codex",
          status: "running",
          backgroundCount: 0,
          parentAgentId: null,
          cwd: worktree,
          sessionId: null,
          predecessor: null,
        },
      ],
    });
    writeSignal({
      agentId: "agent-b",
      instance: "main",
      checkout: worktree,
      kind: "cwd",
      at: now,
      harness: "codex",
      process: refOf(process.pid) ?? null,
      sessionId: null,
    });

    const peersResult = await checkoutPeersTool.execute({}, ctx(repo));
    expect(peersResult.text).toContain('"Peer"');
    expect(peersResult.text).toContain(`You declared ${worktree} with set_checkout.`);
    expect(peersResult.text).not.toContain("`checkout_peers`");

    const cleared = await setCheckoutTool.execute({ clear: true }, ctx(repo));
    expect(cleared.text).toContain(`Cleared your declaration of ${worktree}`);
    expect(readOverride("agent-a")).toBeUndefined();
  });

  it("rejects contradictory, missing, nonexistent, non-git, or cwd-less relative paths", async () => {
    expect((await setCheckoutTool.execute({}, ctx(repo))).isError).toBe(true);
    expect(
      (await setCheckoutTool.execute({ path: worktree, clear: true }, ctx(repo))).isError,
    ).toBe(true);
    expect((await setCheckoutTool.execute({ path: "../wt" }, ctx(""))).isError).toBe(true);
    expect(
      (await setCheckoutTool.execute({ path: path.join(dir, "missing") }, ctx(repo))).isError,
    ).toBe(true);
    expect((await setCheckoutTool.execute({ path: outside }, ctx(repo))).isError).toBe(true);
  });

  it("reports when the agent is in no git checkout yet", async () => {
    const res = await checkoutPeersTool.execute({}, ctx(outside));
    expect(res.text).toContain("no git checkout yet");
  });
});
