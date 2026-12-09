import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaseoAgent, PaseoApi } from "../server/paseo-types.ts";
import { Publisher, type SnapshotSink } from "../server/publisher.ts";
import type { Snapshot } from "../server/registry.ts";

function agent(id: string, extra: Record<string, unknown> = {}): PaseoAgent {
  return {
    id,
    provider: "claude",
    cwd: "/p/repo",
    status: "idle",
    title: `Agent ${id}`,
    labels: {},
    metadata: {},
    persistence: null,
    backgroundWork: { count: 0 },
    archivedAt: null,
    ...extra,
  } as unknown as PaseoAgent;
}

function recorder() {
  const writes: Snapshot[] = [];
  const forgotten: string[] = [];
  const sink: SnapshotSink = {
    write: (snapshot) => writes.push(snapshot),
    remove: () => writes.push({ daemon: null, updatedAt: -1, agents: [] }),
    forget: (id) => forgotten.push(id),
    prune: () => {},
  };
  return { sink, writes, forgotten };
}

function fakePaseo(initial: PaseoAgent[]) {
  let listener: ((update: unknown) => void) | undefined;
  const paseo = {
    agents: {
      list: async () => ({
        entries: initial.map((a) => ({ agent: a })),
        subscription: { release: async () => {} },
      }),
      subscribe: (handler: (update: unknown) => void) => {
        listener = handler;
        return () => {};
      },
    },
  } as unknown as PaseoApi;
  return { paseo, emit: (update: unknown) => listener?.(update) };
}

afterEach(() => vi.useRealTimers());

it("retries a start whose agent listing failed", async () => {
  const { sink, writes } = recorder();
  const { paseo } = fakePaseo([agent("a")]);
  const failing = {
    agents: { ...paseo.agents, list: async () => Promise.reject(new Error("not yet")) },
  } as unknown as PaseoApi;
  const publisher = new Publisher(sink, () => {});
  await expect(publisher.start(failing)).rejects.toThrow("not yet");
  await publisher.start(paseo);
  expect(writes.at(-1)?.agents.map((a) => a.id)).toEqual(["a"]);
});

describe("Publisher", () => {
  it("publishes open agents with parents, predecessors and session ids", async () => {
    const { sink, writes, forgotten } = recorder();
    const { paseo } = fakePaseo([
      agent("a", { persistence: { provider: "opencode", sessionId: "ses_1" } }),
      agent("b", {
        labels: { "paseo.parent-agent-id": "a" },
        metadata: { "paseo-continuity.predecessor": "old" },
        backgroundWork: { count: 2 },
      }),
    ]);
    await new Publisher(sink, (e) => {
      throw e;
    }).start(paseo);
    expect(forgotten).toEqual([]);
    const last = writes.at(-1);
    expect(last?.agents).toEqual([
      expect.objectContaining({ id: "a", sessionId: "ses_1", parentAgentId: null }),
      expect.objectContaining({
        id: "b",
        parentAgentId: "a",
        predecessor: "old",
        backgroundCount: 2,
      }),
    ]);
    expect(last?.daemon?.pid).toBe(process.pid);
  });

  it("forgets archived agents only, keeps closed ones, and writes new session ids at once", async () => {
    vi.useFakeTimers();
    const { sink, writes, forgotten } = recorder();
    const { paseo, emit } = fakePaseo([agent("a"), agent("b")]);
    const publisher = new Publisher(sink, (e) => {
      throw e;
    });
    await publisher.start(paseo);
    const before = writes.length;

    emit({ kind: "upsert", agent: agent("c", { persistence: { provider: "x", sessionId: "s" } }) });
    expect(writes.length).toBe(before + 1);

    emit({ kind: "upsert", agent: agent("a", { status: "closed" }) });
    emit({ kind: "upsert", agent: agent("b", { archivedAt: "2026-12-09T00:00:00Z" }) });
    emit({ kind: "remove", agentId: "c" });
    expect(forgotten).toEqual(["b"]);
    vi.advanceTimersByTime(150);
    const ids = writes.at(-1)?.agents.map((a) => `${a.id}:${a.status}`);
    expect(ids).toEqual(["a:closed"]);

    publisher.stop();
    expect(writes.at(-1)?.updatedAt).toBe(-1);
  });
});
