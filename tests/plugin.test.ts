import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { connectRuntime, type Daemon } from "paseo-plugin-core/runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.ts";
import { refOf } from "../server/proc.ts";
import { readSignals, readSnapshot, writeSignal } from "../server/registry.ts";
import { SYSTEM_GUIDANCE } from "../shared/guidance.ts";

let dir: string;
let repo: string;
const stops: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pp-plugin-")));
  repo = path.join(dir, "repo");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  vi.stubEnv("HOME", dir);
  vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("PASEO_PEERS_STATE_DIR", path.join(dir, "state"));
});

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

type Hook = (payload: unknown, ctx: unknown) => Promise<unknown>;

function startPlugin() {
  const hooks = new Map<string, Set<Hook>>();
  const server = {
    addHook(name: string, handler: Hook) {
      const callbacks = hooks.get(name) ?? new Set<Hook>();
      callbacks.add(handler);
      hooks.set(name, callbacks);
      return () => callbacks.delete(handler);
    },
  } as unknown as PluginServerContext;
  const plugins = {
    "hypnotox-peers": { path: process.cwd() },
    "hypnotox-probe": { path: path.join(dir, "probe") },
  };

  const permissions: Array<{ agentId: string; requestId: string; response: unknown }> = [];
  const snapshot = {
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
  };
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "peers-test" } }) },
    config: { get: async () => ({ config: { plugins } }) },
    agents: {
      list: async () => ({
        ...snapshot,
        subscription: {
          subscribe: (obs: { snapshot(s: unknown): void }) => {
            obs.snapshot(snapshot);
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
  stops.push(cleanup);
  const hook = (name: string) => async (payload: unknown) => {
    const callbacks = hooks.get(name);
    if (!callbacks?.size) throw new Error(`Missing hook ${name}`);
    let result: unknown;
    for (const callback of callbacks) {
      const next = await callback(payload, { paseo });
      if (next !== undefined) result = next;
    }
    return result;
  };
  return {
    cleanup,
    paseo,
    permissions,
    open: hook("agent.open.before"),
    archive: hook("agent.archive.after"),
    perm: hook("agent.permission.before"),
  };
}

describe("Paseo plugin entry (index.server.ts)", () => {
  it("keeps local tools and snapshots when runtime startup fails, then hosts a peer on retry", async () => {
    const { open, paseo, cleanup } = startPlugin();
    const failure = new Error("daemon identity unavailable");
    vi.spyOn(paseo.hosts, "list").mockRejectedValueOnce(failure);
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    const interactive = { request: { purpose: "interactive", tools: [] } };
    expect(await open(interactive)).toMatchObject({
      tools: [{ name: "checkout_peers" }, { name: "set_checkout" }],
    });
    expect(reported).toHaveBeenCalledWith("paseo-peers:", failure);
    await vi.waitFor(() => expect(readSnapshot()?.agents[0]?.id).toBe("ag-1"));

    const probe = path.join(dir, "probe");
    mkdirSync(path.join(probe, "server"), { recursive: true });
    writeFileSync(
      path.join(probe, "server/core.mjs"),
      `
      export default { operations: { "probe.ping": { validate() {}, execute() { return "pong"; } } } };
    `,
    );
    symlinkSync(
      path.join(process.cwd(), "node_modules"),
      path.join(probe, "node_modules"),
      "junction",
    );
    expect(await open(interactive)).toMatchObject({
      tools: [{ name: "checkout_peers" }, { name: "set_checkout" }],
    });
    const observer = await connectRuntime({
      id: "hypnotox-probe",
      paseo: paseo as unknown as Daemon,
    });
    stops.push(() => observer.close());
    expect(observer.status().leader).toBe("hypnotox-peers");
    expect(await observer.invoke("probe.ping", null)).toBe("pong");
    await cleanup();
    expect(observer.status().participants).toEqual(["hypnotox-probe"]);
    expect(readSnapshot()).toBeUndefined();
  });

  it("wires open, turn, archive, permission hooks and cleans up on stop", async () => {
    const { open, archive, perm, permissions, cleanup } = startPlugin();

    // Non-interactive opens get neither tools nor system guidance.
    const historyResult = await open({
      request: { purpose: "history", tools: [], appendSystemPrompt: [] },
    });
    expect(historyResult).toBeUndefined();

    // Interactive opens get both tools and SYSTEM_GUIDANCE.
    const interactive = await open({
      request: { purpose: "interactive", tools: [], appendSystemPrompt: ["existing"] },
    });
    expect(interactive).toMatchObject({
      tools: [{ name: "checkout_peers" }, { name: "set_checkout" }],
      appendSystemPrompt: ["existing", SYSTEM_GUIDANCE],
    });
    await vi.waitFor(() => expect(readSnapshot()?.agents.map((a) => a.id)).toEqual(["ag-1"]));

    // Own MCP tool is auto-approved; unrelated tool is ignored.
    await perm({
      agent: { id: "ag-1" },
      request: {
        id: "p1",
        provider: "claude",
        name: "x",
        kind: "tool",
        mcp: { server: "paseo", tool: "checkout_peers" },
      },
    });
    await perm({
      agent: { id: "ag-1" },
      request: {
        id: "p2",
        provider: "claude",
        name: "x",
        kind: "tool",
        mcp: { server: "paseo", tool: "other" },
      },
    });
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
    await archive({ agent: { id: "ag-1" } });
    expect(readSignals()).toEqual([]);

    await cleanup();
    expect(readSnapshot()).toBeUndefined();
  });
});
