import { PREDECESSOR_KEY } from "paseo-plugin-core/contracts/continuity";
import type { PaseoAgent, PaseoApi } from "paseo-plugin-core/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  const pruned: number[] = [];
  const sink: SnapshotSink = {
    write: (snapshot) => writes.push(snapshot),
    remove: () => writes.push({ daemon: null, updatedAt: -1, agents: [] }),
    forget: (id) => forgotten.push(id),
    prune: (before) => pruned.push(before),
  };
  return { sink, writes, forgotten, pruned };
}

interface FakeObserver {
  snapshot(snap: { entries: Array<{ agent: PaseoAgent }>; pageInfo?: { hasMore: boolean } }): void;
  update(message: { type: string; payload: unknown }): void;
  error?(error: unknown): void;
}

function fakePaseo(
  pages: PaseoAgent[][],
  options: {
    release?: () => Promise<void>;
    bufferedDuringBootstrap?: unknown[];
  } = {},
) {
  let observer: FakeObserver | undefined;
  let released = 0;
  const firstPage = pages[0] ?? [];
  const pageResult = (index: number) => ({
    entries: (pages[index] ?? []).map((a) => ({ agent: a })),
    pageInfo: {
      hasMore: index + 1 < pages.length,
      nextCursor: index + 1 < pages.length ? `cursor-${index + 1}` : null,
    },
  });

  const subscription = {
    subscribe: (next: FakeObserver) => {
      observer = next;
      next.snapshot(pageResult(0));
      for (const payload of options.bufferedDuringBootstrap ?? []) {
        next.update({ type: "agent_update", payload });
      }
      return () => {
        observer = undefined;
      };
    },
    release: async () => {
      released++;
      if (options.release) await options.release();
    },
  };

  const paseo = {
    agents: {
      list: async (req?: { page?: { cursor?: string }; subscribe?: unknown }) => {
        const cursor = req?.page?.cursor;
        if (cursor) {
          const index = Number(cursor.replace("cursor-", ""));
          return pageResult(index);
        }
        return { ...pageResult(0), subscription };
      },
      subscribe: () => {
        throw new Error(
          "should subscribe directly on listed.subscription, not paseo.agents.subscribe",
        );
      },
    },
  } as unknown as PaseoApi;

  return {
    paseo,
    emit: (payload: unknown) => observer?.update({ type: "agent_update", payload }),
    resync: (nextAgents: PaseoAgent[]) =>
      observer?.snapshot({
        entries: nextAgents.map((a) => ({ agent: a })),
        pageInfo: { hasMore: false },
      }),
    releasedCount: () => released,
    firstEntries: firstPage,
  };
}

afterEach(() => vi.useRealTimers());

describe("Publisher", () => {
  it("retries a start whose agent listing failed", async () => {
    const { sink, writes } = recorder();
    const { paseo } = fakePaseo([[agent("a")]]);
    const failing = {
      agents: { ...paseo.agents, list: async () => Promise.reject(new Error("not yet")) },
    } as unknown as PaseoApi;
    const publisher = new Publisher(sink, () => {});
    await expect(publisher.start(failing)).rejects.toThrow("not yet");
    await publisher.start(paseo);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.agents.map((a) => a.id)).toEqual(["a"]);
    publisher.stop();
  });

  it("writes exactly one complete snapshot at startup, paginates, replays bootstrap updates, and uses runningCount", async () => {
    const { sink, writes, forgotten } = recorder();
    const { paseo } = fakePaseo(
      [
        [
          agent("a", {
            persistence: { provider: "opencode", sessionId: "ses_1" },
            labels: { "paseo.parent-agent-id": "" },
            backgroundWork: { count: 3, runningCount: 0 },
          }),
          agent("b", {
            labels: { "paseo.parent-agent-id": "a" },
            metadata: { [PREDECESSOR_KEY]: "old" },
            backgroundWork: { count: 2, runningCount: 1 },
          }),
        ],
        [agent("c", { status: "running" })],
      ],
      {
        bufferedDuringBootstrap: [
          { kind: "upsert", agent: agent("d", { title: "Arrived mid-start" }) },
        ],
      },
    );
    const publisher = new Publisher(sink, (e) => {
      throw e;
    });
    await publisher.start(paseo);
    expect(forgotten).toEqual([]);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.agents).toEqual([
      expect.objectContaining({
        id: "a",
        sessionId: "ses_1",
        parentAgentId: null,
        backgroundCount: 0,
      }),
      expect.objectContaining({
        id: "b",
        parentAgentId: "a",
        predecessor: "old",
        backgroundCount: 1,
      }),
      expect.objectContaining({ id: "d", title: "Arrived mid-start" }),
      expect.objectContaining({ id: "c", status: "running" }),
    ]);
    expect(writes[0]?.daemon?.pid).toBe(process.pid);
    publisher.stop();
  });

  it("debounces new agents without session ids, flushes session id changes at once, forgets archived agents from #agents, and resyncs on reconnect", async () => {
    vi.useFakeTimers();
    const { sink, writes, forgotten, pruned } = recorder();
    const { paseo, emit, resync } = fakePaseo([[agent("a"), agent("b")]]);
    const publisher = new Publisher(sink, (e) => {
      throw e;
    });
    await publisher.start(paseo);
    expect(writes).toHaveLength(1);
    expect(pruned).toHaveLength(1);

    // A new agent with sessionId: null must be debounced, not flushed immediately.
    emit({ kind: "upsert", agent: agent("d") });
    expect(writes).toHaveLength(1);
    vi.advanceTimersByTime(120);
    expect(writes).toHaveLength(2);

    // Assigning a sessionId flushes immediately.
    emit({ kind: "upsert", agent: agent("c", { persistence: { provider: "x", sessionId: "s" } }) });
    expect(writes).toHaveLength(3);

    // forget() drops from #agents right away (scheduled flush) and deletes disk files.
    publisher.forget("d");
    expect(forgotten).toEqual(["d"]);

    emit({ kind: "upsert", agent: agent("a", { status: "closed" }) });
    emit({ kind: "upsert", agent: agent("b", { archivedAt: "2026-12-09T00:00:00Z" }) });
    emit({ kind: "remove", agentId: "c" });
    expect(forgotten).toEqual(["d", "b"]);
    vi.advanceTimersByTime(150);
    const ids = writes.at(-1)?.agents.map((a) => `${a.id}:${a.status}`);
    expect(ids).toEqual(["a:closed"]);

    // Reconnect snapshot replaces #agents cleanly.
    resync([agent("fresh", { status: "running" })]);
    expect(writes.at(-1)?.agents.map((a) => a.id)).toEqual(["fresh"]);

    // Periodic pruning runs while the daemon stays up.
    vi.advanceTimersByTime(6 * 60 * 60_000 + 100);
    expect(pruned.length).toBeGreaterThanOrEqual(2);

    publisher.stop();
    expect(writes.at(-1)?.updatedAt).toBe(-1);
  });

  it("releases safely if stopped during start() and reports release rejections", async () => {
    const errors: unknown[] = [];
    const { sink, writes } = recorder();
    let resolveList!: (value: unknown) => void;
    const { paseo, releasedCount } = fakePaseo([[agent("a")]], {
      release: async () => Promise.reject(new Error("release boom")),
    });
    const slowPaseo = {
      agents: {
        ...paseo.agents,
        list: () =>
          new Promise((resolve) => {
            resolveList = resolve;
          }),
      },
    } as unknown as PaseoApi;

    const publisher = new Publisher(sink, (error) => errors.push(error));
    const starting = publisher.start(slowPaseo);
    publisher.stop();
    const realResult = await paseo.agents.list({ subscribe: {}, includeBackground: true });
    resolveList(realResult);
    await starting;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(releasedCount()).toBe(1);
    expect(writes.every((w) => w.updatedAt === -1)).toBe(true);
    expect(errors.map((e) => (e as Error).message)).toContain("release boom");
  });

  it("retries if subscription.subscribe() throws and avoids empty flush on bootstrap overflow", async () => {
    const { sink, writes } = recorder();
    let released = 0;
    const throwingPaseo = {
      agents: {
        list: async () => ({
          entries: [{ agent: agent("a") }],
          pageInfo: { hasMore: false, nextCursor: null },
          subscription: {
            subscribe: () => {
              throw new Error("Subscription released");
            },
            release: async () => {
              released++;
            },
          },
        }),
      },
    } as unknown as PaseoApi;

    const publisher = new Publisher(sink, () => {});
    await expect(publisher.start(throwingPaseo)).rejects.toThrow("Subscription released");
    expect(released).toBe(1);

    // Bootstrap overflow: subscribe() does not call snapshot() synchronously; Publisher still seeds listed.entries.
    const overflowPaseo = {
      agents: {
        list: async () => ({
          entries: [{ agent: agent("a") }],
          pageInfo: { hasMore: false, nextCursor: null },
          subscription: {
            subscribe: () => () => {},
            release: async () => {},
          },
        }),
      },
    } as unknown as PaseoApi;
    await publisher.start(overflowPaseo);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.agents.map((a) => a.id)).toEqual(["a"]);
    publisher.stop();
  });

  it("does not resurrect an agent removed during multi-page bootstrap", async () => {
    const { sink, writes } = recorder();
    const { paseo } = fakePaseo([[agent("a")], [agent("b")]], {
      bufferedDuringBootstrap: [{ kind: "remove", agentId: "b" }],
    });
    const publisher = new Publisher(sink, (e) => {
      throw e;
    });
    await publisher.start(paseo);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.agents.map((a) => a.id)).toEqual(["a"]);
    publisher.stop();
  });
});
