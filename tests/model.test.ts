import { describe, expect, it } from "vitest";
import { SYSTEM_GUIDANCE } from "../shared/guidance.ts";
import {
  ACTIVE_WINDOW_MS,
  type AgentInfo,
  activeCheckouts,
  type Override,
  peerView,
  type Signal,
  type World,
} from "../shared/model.ts";
import { announce, noteBody, PEER_ADVICE, viewKey } from "../shared/note.ts";

const NOW = 1_000_000_000;
const ROOT = "/p/repo";
const WT = "/p/repo-wt";

function agent(id: string, extra: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id,
    title: `Agent ${id}`,
    provider: "claude",
    status: "idle",
    backgroundCount: 0,
    parentAgentId: null,
    cwd: ROOT,
    sessionId: null,
    predecessor: null,
    ...extra,
  };
}

function signal(
  agentId: string,
  checkout: string,
  ago: number,
  extra: Partial<Signal> = {},
): Signal {
  return {
    agentId,
    instance: "main",
    checkout,
    kind: "cwd",
    at: NOW - ago,
    harness: "claude",
    ...extra,
  };
}

function world(
  agents: AgentInfo[] | undefined,
  signals: Signal[],
  overrides: [string, Override][] = [],
): World {
  return {
    now: NOW,
    agents: agents && new Map(agents.map((a) => [a.id, a])),
    signals,
    overrides: new Map(overrides),
    homes: new Map((agents ?? []).map((a) => [a.id, a.cwd])),
  };
}

function peerIds(w: World, self: string, current: string | undefined = ROOT) {
  const view = peerView(w, self, current);
  return Object.fromEntries(
    view.checkouts.map((c) => [c, (view.peers.get(c) ?? []).map((p) => p.agentId)]),
  );
}

describe("peers", () => {
  it("names two agents active in one checkout to each other", () => {
    const w = world([agent("a"), agent("b")], [signal("a", ROOT, 1000), signal("b", ROOT, 2000)]);
    expect(peerIds(w, "a")).toEqual({ [ROOT]: ["b"] });
    expect(peerIds(w, "b")).toEqual({ [ROOT]: ["a"] });
  });

  it("drops an idle agent after five minutes but keeps one with background work", () => {
    const old = ACTIVE_WINDOW_MS + 1000;
    const w = world(
      [agent("a"), agent("idle"), agent("bg", { backgroundCount: 1 })],
      [signal("a", ROOT, 0), signal("idle", ROOT, old), signal("bg", ROOT, old)],
    );
    expect(peerIds(w, "a")).toEqual({ [ROOT]: ["bg"] });
  });

  it("keeps a running agent where it last worked, even after a long call", () => {
    const w = world(
      [agent("a"), agent("run", { status: "running" })],
      [signal("a", ROOT, 0), signal("run", ROOT, ACTIVE_WINDOW_MS * 3)],
    );
    expect(peerIds(w, "a")).toEqual({ [ROOT]: ["run"] });
  });

  it("puts a running agent with no signals in its home checkout", () => {
    const w = world([agent("a"), agent("new", { status: "running" })], [signal("a", ROOT, 0)]);
    expect(peerIds(w, "a")).toEqual({ [ROOT]: ["new"] });
  });

  it("marks a parent active where its subagent works, not in its root", () => {
    const parent = agent("p", { status: "running" });
    const w = world(
      [agent("a"), parent],
      [
        signal("a", ROOT, 0),
        signal("p", ROOT, ACTIVE_WINDOW_MS + 5000),
        signal("p", WT, 1000, { instance: "sub-1" }),
      ],
    );
    expect(activeCheckouts(w, "p")).toEqual([WT]);
    expect(peerIds(w, "a")).toEqual({ [ROOT]: [] });
    const other = world(
      [agent("a", { cwd: WT }), parent],
      [signal("a", WT, 0), ...w.signals.filter((s) => s.agentId === "p")],
    );
    const view = peerView(other, "a", WT);
    expect(view.peers.get(WT)?.[0]).toMatchObject({
      agentId: "p",
      subagents: 1,
      viaSubagentsOnly: true,
    });
  });

  it("never lists an agent's own subagents or Paseo children, but lists parent and siblings", () => {
    const w = world(
      [
        agent("parent"),
        agent("child1", { parentAgentId: "parent" }),
        agent("child2", { parentAgentId: "parent" }),
        agent("grandchild", { parentAgentId: "child1" }),
      ],
      [
        signal("parent", ROOT, 0),
        signal("parent", ROOT, 0, { instance: "sub-x" }),
        signal("child1", ROOT, 0),
        signal("child2", ROOT, 0),
        signal("grandchild", ROOT, 0),
      ],
    );
    expect(peerIds(w, "parent")).toEqual({ [ROOT]: [] });
    expect(peerIds(w, "child1")).toEqual({ [ROOT]: ["child2", "parent"] });
    const view = peerView(w, "child2", ROOT);
    expect(view.peers.get(ROOT)?.find((p) => p.agentId === "child1")?.parent).toEqual({
      id: "parent",
      title: "Agent parent",
    });
  });

  it("hides the agent a handoff replaced", () => {
    const w = world(
      [agent("old"), agent("new", { predecessor: "old" })],
      [signal("old", ROOT, 0), signal("new", ROOT, 0)],
    );
    expect(peerIds(w, "new")).toEqual({ [ROOT]: [] });
  });

  it("moves an agent that declares a worktree out of the root, and back when it lapses", () => {
    const signals = [
      signal("a", ROOT, 0),
      signal("b", ROOT, 0),
      signal("b", ROOT, 60_000, { kind: "target" }),
    ];
    const declared = world([agent("a"), agent("b")], signals, [
      ["b", { checkout: WT, setAt: NOW - 30_000 }],
    ]);
    expect(peerIds(declared, "a")).toEqual({ [ROOT]: [] });
    expect(activeCheckouts(declared, "b")).toEqual([WT]);
    // The worktree was removed: loadWorld drops the override, so the root signals count again.
    const lapsed = world([agent("a"), agent("b")], signals);
    expect(peerIds(lapsed, "a")).toEqual({ [ROOT]: ["b"] });
  });

  it("keeps a declared checkout fresh while the agent keeps working", () => {
    const w = world(
      [agent("a", { cwd: WT }), agent("b")],
      [signal("a", WT, 0), signal("b", ROOT, 60_000)],
      [["b", { checkout: WT, setAt: NOW - ACTIVE_WINDOW_MS * 2 }]],
    );
    expect(activeCheckouts(w, "b")).toEqual([WT]);
    expect(peerIds(w, "a", WT)).toEqual({ [WT]: ["b"] });
  });

  it("still counts edits an agent makes in the root after declaring a worktree", () => {
    const w = world(
      [agent("a"), agent("b")],
      [signal("a", ROOT, 0), signal("b", ROOT, 1000, { kind: "target" })],
      [["b", { checkout: WT, setAt: NOW - 30_000 }]],
    );
    expect(peerIds(w, "a")).toEqual({ [ROOT]: ["b"] });
  });

  it("excludes closed agents, keeps closed intermediate parents and parent titles, and keeps busy overrides on ties", () => {
    const w = world(
      [
        agent("a"),
        agent("closed-peer", { status: "closed" }),
        agent("parent"),
        agent("closed-child", { parentAgentId: "parent", status: "closed", title: "Middle" }),
        agent("grandchild", { parentAgentId: "closed-child", status: "running" }),
      ],
      [
        signal("a", ROOT, 0),
        signal("closed-peer", ROOT, 0),
        signal("parent", ROOT, 0),
        signal("closed-child", ROOT, 0),
        signal("grandchild", ROOT, 0),
      ],
    );
    expect(activeCheckouts(w, "closed-peer")).toEqual([]);
    expect(peerIds(w, "a")).toEqual({ [ROOT]: ["grandchild", "parent"] });
    // Closed intermediate child still links grandchild to parent for family exclusions and parent titles.
    expect(peerIds(w, "parent")).toEqual({ [ROOT]: ["a"] });
    expect(
      peerView(w, "a", ROOT)
        .peers.get(ROOT)
        ?.find((p) => p.agentId === "grandchild")?.parent,
    ).toEqual({ id: "closed-child", title: "Middle" });

    // Without a snapshot, whatever live signals are passed count.
    const bare = world(undefined, [signal("a", ROOT, 0), signal("b", ROOT, 0)]);
    expect(peerIds(bare, "a")).toEqual({ [ROOT]: ["b"] });

    // Busy agent past 5 minutes with a post-override target keeps BOTH the target and declared override.
    const old = ACTIVE_WINDOW_MS + 10_000;
    const busyTie = world(
      [agent("a", { cwd: WT }), agent("b", { status: "running" })],
      [signal("a", WT, 0), signal("b", ROOT, old, { kind: "target" })],
      [["b", { checkout: WT, setAt: NOW - old - 5000 }]],
    );
    expect(activeCheckouts(busyTie, "b").sort()).toEqual([ROOT, WT].sort());
    expect(peerIds(busyTie, "a", WT)).toEqual({ [WT]: ["b"] });

    // Busy agent past 5 minutes with simultaneous targets in two checkouts keeps both.
    const multiTarget = world(
      [agent("a"), agent("b", { status: "running" })],
      [
        signal("a", ROOT, 0),
        signal("b", ROOT, old, { kind: "target" }),
        signal("b", WT, old, { kind: "target" }),
      ],
    );
    expect(activeCheckouts(multiTarget, "b").sort()).toEqual([ROOT, WT].sort());
  });
});

describe("announce", () => {
  const two = peerView(
    world([agent("a"), agent("b")], [signal("a", ROOT, 0), signal("b", ROOT, 0)]),
    "a",
    ROOT,
  );
  const alone = peerView(world([agent("a")], [signal("a", ROOT, 0)]), "a", ROOT);

  it("tells on the first prompt and stays quiet while nothing changes", () => {
    const first = announce(two, undefined, "s1", "0", NOW);
    expect(first.note).toContain('"Agent b" (claude, agent b, last active just now)');
    expect(announce(two, first.next, "s1", "0", NOW).note).toBeUndefined();
  });

  it("says nothing on a first prompt without peers, and announces when everyone left", () => {
    expect(announce(alone, undefined, "s1", "0", NOW).note).toBeUndefined();
    const told = announce(two, undefined, "s1", "0", NOW).next;
    expect(announce(alone, told, "s1", "0", NOW).note).toContain(
      "No other Paseo agents are active",
    );
  });

  it("tells again in a new session or after compaction", () => {
    const told = announce(two, undefined, "s1", "0", NOW).next;
    expect(announce(two, told, "s2", "0", NOW).note).toBeDefined();
    expect(announce(two, told, "s1", "1", NOW).note).toBeDefined();
  });

  it("keys only on peer ids per checkout", () => {
    expect(viewKey(two)).toBe(`${ROOT}=b`);
    expect(viewKey(alone)).toBe("");
    expect(noteBody(alone, NOW, { asChange: false })).toBe(
      `No other Paseo agents are active in your checkout (${ROOT}).`,
    );
  });

  it("shares the same coordination rule across session guidance, notes and tool replies", () => {
    expect(SYSTEM_GUIDANCE).toContain(PEER_ADVICE);
    for (const advice of ["full", "without-tools", "set-checkout-only"] as const) {
      expect(noteBody(two, NOW, { advice })).toContain(PEER_ADVICE);
    }
  });

  it("omits tool names in plugin-less notes and reports background work", () => {
    const bgView = peerView(
      world([agent("a"), agent("bg", { backgroundCount: 1 })], [signal("a", ROOT, 0)]),
      "a",
      ROOT,
    );
    const withoutTools = announce(bgView, undefined, "s1", "0", NOW, "without-tools");
    expect(withoutTools.note).toContain("background work");
    expect(withoutTools.note).toContain("resetting");
    expect(withoutTools.note).not.toContain("checkout_peers");
    expect(withoutTools.note).not.toContain("set_checkout");

    const selfTool = noteBody(two, NOW, { asChange: false, advice: "set-checkout-only" });
    expect(selfTool).not.toContain("`checkout_peers`");
    expect(selfTool).toContain("`set_checkout`");
  });
});
