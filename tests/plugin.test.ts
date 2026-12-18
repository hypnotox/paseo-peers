import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server.ts";
import { refOf } from "../server/proc.ts";
import { readSignals, readSnapshot, writeSignal } from "../server/registry.ts";
import { SYSTEM_GUIDANCE } from "../shared/guidance.ts";

let dir: string;
let repo: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pp-plugin-")));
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

describe("Paseo plugin entry (index.server.ts)", () => {
  it("wires open, turn, archive, permission hooks and cleans up on stop", async () => {
    const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    const server = {
      addHook: (name: string, handler: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        hooks.set(name, handler);
        return () => hooks.delete(name);
      },
    } as unknown as PluginServerContext;

    const permissions: Array<{ agentId: string; requestId: string; response: unknown }> = [];
    const paseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag-1",
                provider: "claude",
                cwd: repo,
                status: "idle",
                title: "One",
                labels: {},
                metadata: {},
                persistence: null,
                backgroundWork: { count: 0 },
                archivedAt: null,
              },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
          subscription: {
            subscribe: (obs: { snapshot(s: unknown): void }) => {
              obs.snapshot({
                entries: [
                  {
                    agent: {
                      id: "ag-1",
                      provider: "claude",
                      cwd: repo,
                      status: "idle",
                      title: "One",
                      labels: {},
                      metadata: {},
                      persistence: null,
                      backgroundWork: { count: 0 },
                      archivedAt: null,
                    },
                  },
                ],
                pageInfo: { hasMore: false },
              });
              return () => {};
            },
            release: async () => {},
          },
        }),
        ref: (agentId: string) => ({
          respondToPermission: async (opts: { requestId: string; response: unknown }) => {
            permissions.push({ agentId, ...opts });
          },
        }),
      },
    };

    const cleanup = contribute(server);
    const open = hooks.get("agent.open.before");
    const archive = hooks.get("agent.archive.after");
    const perm = hooks.get("agent.permission.before");
    expect(open && archive && perm).toBeTruthy();

    // Non-interactive opens get neither tools nor system guidance.
    const historyResult = await open?.(
      { request: { purpose: "history", tools: [], appendSystemPrompt: [] } },
      { paseo },
    );
    expect(historyResult).toBeUndefined();

    // Interactive opens get both tools and SYSTEM_GUIDANCE.
    const interactive = (await open?.(
      { request: { purpose: "interactive", tools: [], appendSystemPrompt: ["existing"] } },
      { paseo },
    )) as { tools: Array<{ name: string }>; appendSystemPrompt: string[] };
    expect(interactive.tools.map((t) => t.name)).toEqual(["checkout_peers", "set_checkout"]);
    expect(interactive.appendSystemPrompt).toEqual(["existing", SYSTEM_GUIDANCE]);

    // Wait a tick for publisher.start() to flush agents.json.
    await new Promise((r) => setTimeout(r, 10));
    expect(readSnapshot()?.agents.map((a) => a.id)).toEqual(["ag-1"]);

    // Own MCP tool is auto-approved; unrelated tool is ignored.
    await perm?.(
      {
        agent: { id: "ag-1" },
        request: {
          id: "p1",
          provider: "claude",
          name: "x",
          kind: "tool",
          mcp: { server: "paseo", tool: "checkout_peers" },
        },
      },
      { paseo },
    );
    await perm?.(
      {
        agent: { id: "ag-1" },
        request: {
          id: "p2",
          provider: "claude",
          name: "x",
          kind: "tool",
          mcp: { server: "paseo", tool: "other" },
        },
      },
      { paseo },
    );
    expect(permissions).toEqual([
      { agentId: "ag-1", requestId: "p1", response: { behavior: "allow" } },
    ]);

    // Archiving removes the agent's signal files and drops it from agents.json.
    writeSignal({
      agentId: "ag-1",
      instance: "main",
      checkout: repo,
      kind: "cwd",
      at: Date.now(),
      harness: "claude",
      process: refOf(process.pid) ?? null,
      sessionId: null,
    });
    await archive?.({ agent: { id: "ag-1" } }, { paseo });
    expect(readSignals()).toEqual([]);

    cleanup();
    expect(readSnapshot()).toBeUndefined();
  });
});
