import type { AgentInfo, AgentStatus } from "../shared/model.ts";
import type { PaseoAgent, PaseoAgentUpdate, PaseoApi } from "./paseo-types.ts";
import { refOf } from "./proc.ts";
import {
  forgetAgent,
  pruneSignals,
  removeSnapshot,
  type Snapshot,
  signalAgents,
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
  /** Agent ids that have registry records. */
  known(): string[];
  prune(before: number): void;
}

export const registrySink: SnapshotSink = {
  write: writeSnapshot,
  remove: removeSnapshot,
  forget: forgetAgent,
  known: signalAgents,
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
 * reads, and forgets the registry records of archived or removed agents.
 * Closed agents stay listed as closed: Paseo closes idle runtimes, and their
 * declared checkouts must survive until they resume.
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
    if (this.#started) return;
    this.#started = true;
    const { subscription, entries } = await paseo.agents.list({
      subscribe: {},
      includeBackground: true,
    });
    const unsubscribe = paseo.agents.subscribe((update) => this.apply(update));
    this.#release = () => {
      unsubscribe();
      void subscription.release();
    };
    for (const { agent } of entries) this.apply({ kind: "upsert", agent });
    this.#cleanUp();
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

  #drop(agentId: string): void {
    this.#agents.delete(agentId);
    try {
      this.#sink.forget(agentId);
    } catch (error) {
      this.#report(error);
    }
    this.#schedule();
  }

  /** Forgets records of agents Paseo no longer lists, and old signals. */
  #cleanUp(): void {
    try {
      for (const agentId of this.#sink.known()) {
        if (!this.#agents.has(agentId)) this.#sink.forget(agentId);
      }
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
