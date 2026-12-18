/**
 * The peer model shared by the Paseo plugin and every harness integration.
 * Pure: callers read the registry and resolve paths, then hand the facts in.
 */

/** How long a signal keeps an otherwise idle agent active in a checkout. */
export const ACTIVE_WINDOW_MS = 5 * 60_000;

/** The instance key of an agent's main session; subagents use their own id. */
export const MAIN_INSTANCE = "main";

export type SignalKind = "cwd" | "target";

/** One harness instance (main session or subagent) seen working in a checkout. */
export interface Signal {
  readonly agentId: string;
  readonly instance: string;
  readonly checkout: string;
  readonly kind: SignalKind;
  /** Milliseconds since the epoch. */
  readonly at: number;
  readonly harness: string;
}

export type AgentStatus = "initializing" | "idle" | "running" | "error" | "closed";

/** What the Paseo plugin publishes about one agent. */
export interface AgentInfo {
  readonly id: string;
  readonly title: string | null;
  readonly provider: string;
  readonly status: AgentStatus;
  readonly backgroundCount: number;
  readonly parentAgentId: string | null;
  readonly cwd: string;
  /** The harness session id (OpenCode maps its sessions to agents through it). */
  readonly sessionId: string | null;
  /** The agent this one replaced through a paseo-continuity handoff. */
  readonly predecessor: string | null;
}

/** A checkout an agent declared because hooks cannot see it work there. */
export interface Override {
  readonly checkout: string;
  readonly setAt: number;
}

export interface World {
  readonly now: number;
  /** Non-archived agents by id (including closed), or undefined when no fresh Paseo snapshot exists. */
  readonly agents: ReadonlyMap<string, AgentInfo> | undefined;
  /** Signals that may count: without a snapshot, only those of live harness processes. */
  readonly signals: readonly Signal[];
  /** Overrides whose checkout still exists. */
  readonly overrides: ReadonlyMap<string, Override>;
  /** The checkout of each agent's Paseo cwd, where it has one. */
  readonly homes: ReadonlyMap<string, string>;
}

export interface Peer {
  readonly agentId: string;
  readonly title: string | null;
  readonly provider: string | null;
  readonly status: AgentStatus | null;
  /** Running background work count from Paseo (0 without a snapshot). */
  readonly backgroundCount: number;
  /** The Paseo parent, when the peer is a child agent of another agent. */
  readonly parent: { readonly id: string; readonly title: string | null } | null;
  /** Harness subagents of the peer seen in this checkout within the window. */
  readonly subagents: number;
  /** True when only the peer's harness subagents, not its main session, put it here. */
  readonly viaSubagentsOnly: boolean;
  /** The newest signal in this checkout, or null when only its run state put it here. */
  readonly lastActiveAt: number | null;
}

/** Peers per checkout of one agent, in the order of `checkouts`. */
export interface PeerView {
  readonly checkouts: readonly string[];
  readonly peers: ReadonlyMap<string, readonly Peer[]>;
}

interface Presence {
  main: boolean;
  subagents: Set<string>;
  lastActiveAt: number | null;
}

function isBusy(agent: AgentInfo | undefined): boolean {
  return agent !== undefined && (agent.status === "running" || agent.backgroundCount > 0);
}

/**
 * The signals that count for an agent once its override applies: while it has
 * declared a checkout, cwd signals elsewhere say nothing, and targets elsewhere
 * count only when they came after the declaration.
 */
function effectiveSignals(world: World, agentId: string, own: readonly Signal[]): Signal[] {
  const override = world.overrides.get(agentId);
  if (override === undefined) return [...own];
  const kept = own.filter(
    (signal) =>
      signal.checkout === override.checkout ||
      (signal.kind === "target" && signal.at >= override.setAt),
  );
  // Every later signal of the agent keeps the declared checkout fresh, above all the cwd
  // signals it no longer counts elsewhere: those are what it declared because of.
  const newest = Math.max(override.setAt, ...own.map((signal) => signal.at));
  return [
    ...kept,
    {
      agentId,
      instance: MAIN_INSTANCE,
      checkout: override.checkout,
      kind: "cwd",
      at: newest,
      harness: "override",
    },
  ];
}

/** Where one agent is active, with which of its instances, at `world.now`. */
function presenceOf(world: World, agentId: string, own: readonly Signal[]): Map<string, Presence> {
  const presence = new Map<string, Presence>();
  const info = world.agents?.get(agentId);
  if (info?.status === "closed") return presence;
  const mark = (checkout: string, instance: string, at: number | null) => {
    let entry = presence.get(checkout);
    if (entry === undefined) {
      entry = { main: false, subagents: new Set(), lastActiveAt: null };
      presence.set(checkout, entry);
    }
    if (instance === MAIN_INSTANCE) entry.main = true;
    else entry.subagents.add(instance);
    if (at !== null && (entry.lastActiveAt === null || at > entry.lastActiveAt)) {
      entry.lastActiveAt = at;
    }
  };

  const signals = effectiveSignals(world, agentId, own);
  for (const signal of signals) {
    if (signal.at >= world.now - ACTIVE_WINDOW_MS)
      mark(signal.checkout, signal.instance, signal.at);
  }
  if (!isBusy(info)) return presence;

  // A running agent stays where it last worked, however long its current call takes.
  // Mark every signal tied at the newest timestamp so an override or simultaneous targets stay intact.
  let maxAt = -Infinity;
  for (const signal of signals) {
    if (signal.at > maxAt) maxAt = signal.at;
  }
  if (maxAt !== -Infinity) {
    for (const signal of signals) {
      if (signal.at === maxAt) mark(signal.checkout, signal.instance, signal.at);
    }
    return presence;
  }
  const home = world.homes.get(agentId);
  if (home !== undefined) mark(home, MAIN_INSTANCE, null);
  return presence;
}

/** The agents an agent never counts as peers: itself, its descendants, and the agent it replaced. */
function familyExclusions(world: World, self: string): Set<string> {
  const excluded = new Set([self]);
  const agents = world.agents;
  if (agents === undefined) return excluded;
  const predecessor = agents.get(self)?.predecessor;
  if (predecessor) excluded.add(predecessor);
  // Descendants: repeat until no agent joins, since parents may come after children.
  let grew = true;
  while (grew) {
    grew = false;
    for (const agent of agents.values()) {
      if (excluded.has(agent.id) || agent.parentAgentId === null) continue;
      if (excluded.has(agent.parentAgentId) && agent.parentAgentId !== predecessor) {
        excluded.add(agent.id);
        grew = true;
      }
    }
  }
  return excluded;
}

/** The agent ids that may be peers: open (non-closed) agents, or without a snapshot, agents with signals. */
function candidates(world: World): Set<string> {
  if (world.agents !== undefined) {
    const ids = new Set<string>();
    for (const agent of world.agents.values()) {
      if (agent.status !== "closed") ids.add(agent.id);
    }
    return ids;
  }
  return new Set(world.signals.map((signal) => signal.agentId));
}

function signalsByAgent(world: World): Map<string, Signal[]> {
  const byAgent = new Map<string, Signal[]>();
  for (const signal of world.signals) {
    const list = byAgent.get(signal.agentId);
    if (list === undefined) byAgent.set(signal.agentId, [signal]);
    else list.push(signal);
  }
  return byAgent;
}

/** The checkouts an agent is active in at `world.now`. */
export function activeCheckouts(world: World, agentId: string): string[] {
  const own = world.signals.filter((signal) => signal.agentId === agentId);
  return [...presenceOf(world, agentId, own).keys()];
}

/**
 * The peers of `self` in each checkout it is active in, plus `current` (the
 * checkout it is in right now, unless an override says otherwise).
 */
export function peerView(world: World, self: string, current: string | undefined): PeerView {
  const override = world.overrides.get(self);
  const here = override?.checkout ?? current;
  const checkouts = [...new Set([...(here ? [here] : []), ...activeCheckouts(world, self)])];
  const excluded = familyExclusions(world, self);
  const byAgent = signalsByAgent(world);
  const peers = new Map<string, Peer[]>(checkouts.map((checkout) => [checkout, []]));

  for (const agentId of candidates(world)) {
    if (excluded.has(agentId)) continue;
    const presence = presenceOf(world, agentId, byAgent.get(agentId) ?? []);
    for (const checkout of checkouts) {
      const entry = presence.get(checkout);
      if (entry === undefined) continue;
      const info = world.agents?.get(agentId);
      const parent =
        info?.parentAgentId != null
          ? { id: info.parentAgentId, title: world.agents?.get(info.parentAgentId)?.title ?? null }
          : null;
      peers.get(checkout)?.push({
        agentId,
        title: info?.title ?? null,
        provider: info?.provider ?? null,
        status: info?.status ?? null,
        backgroundCount: info?.backgroundCount ?? 0,
        parent,
        subagents: entry.subagents.size,
        viaSubagentsOnly: !entry.main,
        lastActiveAt: entry.lastActiveAt,
      });
    }
  }
  for (const list of peers.values()) list.sort((a, b) => a.agentId.localeCompare(b.agentId));
  return { checkouts, peers };
}
