import type { AgentInfo, AgentStatus } from "../shared/model.ts";
import type { PaseoAgent, PaseoAgentUpdate, PaseoApi } from "./paseo-types.ts";
import { refOf } from "./proc.ts";
import {
  forgetAgent,
  pruneSignals,
  removeSnapshot,
  type Snapshot,
  writeSnapshot,
} from "./registry.ts";

/** The label Paseo puts on agents created by another agent's `create_agent` tool. */
const PARENT_LABEL = "paseo.parent-agent-id";
/** The metadata paseo-continuity puts on a handoff successor. */
const PREDECESSOR_KEY = "paseo-continuity.predecessor";

const WRITE_DELAY_MS = 100;
const DAY_MS = 24 * 60 * 60_000;

/** Where the snapshot goes; the registry in production, a recorder in tests. */
export interface SnapshotSink {
  write(snapshot: Snapshot): void;
  remove(): void;
  forget(agentId: string): void;
  prune(before: number): void;
}

export const registrySink: SnapshotSink = {
  write: writeSnapshot,
  remove: removeSnapshot,
  forget: forgetAgent,
  prune: pruneSignals,
};

function infoOf(agent: PaseoAgent): AgentInfo {
  const predecessor = agent.metadata?.[PREDECESSOR_KEY];
  return {
    id: agent.id,
    title: agent.title,
    provider: agent.provider,
    status: agent.status as AgentStatus,
    backgroundCount: agent.backgroundWork?.count ?? 0,
    parentAgentId: agent.labels?.[PARENT_LABEL] ?? null,
    cwd: agent.cwd,
    sessionId: agent.persistence?.sessionId ?? null,
    predecessor: typeof predecessor === "string" ? predecessor : null,
  };
}

/**
 * Mirrors Paseo's open agents into `agents.json`, which every harness hook
 * reads. Closed agents stay listed as closed: Paseo closes idle runtimes, and
 * their declared checkouts must survive until they resume. Registry records
 * are forgotten through `forget` on archive (Paseo's `agent.archive.after`),
 * not on a `remove` update, which Paseo also sends for agents that merely
 * stopped matching the subscription.
 */
export class Publisher {
  readonly #sink: SnapshotSink;
  readonly #report: (error: unknown) => void;
  readonly #now: () => number;
  readonly #agents = new Map<string, AgentInfo>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #release: (() => void) | undefined;
  #started = false;
  #stopped = false;

  constructor(sink: SnapshotSink, report: (error: unknown) => void, now: () => number = Date.now) {
    this.#sink = sink;
    this.#report = report;
    this.#now = now;
  }

  /** Subscribes once; later calls do nothing. Only hooks and tools receive the Paseo API. */
  async start(paseo: PaseoApi): Promise<void> {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    let listed: Awaited<ReturnType<typeof paseo.agents.list>> & {
      subscription: { release(): Promise<void> };
    };
    try {
      listed = await paseo.agents.list({ subscribe: {}, includeBackground: true });
    } catch (error) {
      // The next hook call tries again.
      this.#started = false;
      throw error;
    }
    const unsubscribe = paseo.agents.subscribe((update) => this.apply(update));
    this.#release = () => {
      unsubscribe();
      void listed.subscription.release();
    };
    if (this.#stopped) {
      this.#release();
      return;
    }
    for (const { agent } of listed.entries) this.apply({ kind: "upsert", agent });
    this.#prune();
    this.#flush();
  }

  stop(): void {
    this.#stopped = true;
    this.#release?.();
    if (this.#timer) clearTimeout(this.#timer);
    try {
      this.#sink.remove();
    } catch (error) {
      this.#report(error);
    }
  }

  apply(update: PaseoAgentUpdate): void {
    if (this.#stopped) return;
    if (update.kind === "remove") {
      this.#drop(update.agentId);
      return;
    }
    const agent = update.agent;
    if (agent.archivedAt) {
      this.#drop(agent.id);
      this.forget(agent.id);
      return;
    }
    const info = infoOf(agent);
    const previous = this.#agents.get(agent.id);
    this.#agents.set(agent.id, info);
    if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(info)) return;
    // A new session id is written at once: an OpenCode agent's first prompt needs it.
    if (previous?.sessionId !== info.sessionId) this.#flush();
    else this.#schedule();
  }

  /** Forgets an archived agent's signals, declaration and announcements. */
  forget(agentId: string): void {
    try {
      this.#sink.forget(agentId);
    } catch (error) {
      this.#report(error);
    }
  }

  #drop(agentId: string): void {
    if (this.#agents.delete(agentId)) this.#schedule();
  }

  /** Removes signals older than a day; they can no longer make anyone active. */
  #prune(): void {
    try {
      this.#sink.prune(this.#now() - DAY_MS);
    } catch (error) {
      this.#report(error);
    }
  }

  #schedule(): void {
    if (this.#timer || !this.#started) return;
    this.#timer = setTimeout(() => this.#flush(), WRITE_DELAY_MS);
  }

  #flush(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#stopped || !this.#started) return;
    try {
      this.#sink.write({
        daemon: refOf(process.pid) ?? null,
        updatedAt: this.#now(),
        agents: [...this.#agents.values()],
      });
    } catch (error) {
      this.#report(error);
    }
  }
}
