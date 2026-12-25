import { AgentFeed, parentOf } from "paseo-plugin-core/agents";
import { predecessorOf } from "paseo-plugin-core/contracts/continuity";
import type { PaseoAgent, PaseoAgentUpdate, PaseoApi } from "paseo-plugin-core/sdk";
import type { AgentInfo, AgentStatus } from "../shared/model.ts";
import { refOf } from "./proc.ts";
import {
  forgetAgent,
  pruneSignals,
  removeSnapshot,
  type Snapshot,
  writeSnapshot,
} from "./registry.ts";

const WRITE_DELAY_MS = 100;
const DAY_MS = 24 * 60 * 60_000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60_000;
const MAX_EXTRA_PAGES = 50;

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

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function infoOf(agent: PaseoAgent): AgentInfo {
  return {
    id: agent.id,
    title: agent.title,
    provider: agent.provider,
    status: agent.status as AgentStatus,
    backgroundCount: agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0,
    parentAgentId: parentOf(agent),
    cwd: agent.cwd,
    sessionId: nonEmpty(agent.persistence?.sessionId),
    predecessor: nonEmpty(predecessorOf(agent)),
  };
}

/**
 * Mirrors Paseo's non-archived agents into `agents.json`, which every harness
 * hook reads. Closed agents stay listed as closed: Paseo closes idle runtimes,
 * their declared checkouts must survive until they resume, and `shared/model.ts`
 * needs closed parents for descendant exclusions and titles. Registry records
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
  #pruneTimer: ReturnType<typeof setInterval> | undefined;
  readonly #feed: AgentFeed;

  constructor(sink: SnapshotSink, report: (error: unknown) => void, now: () => number = Date.now) {
    this.#sink = sink;
    this.#report = report;
    this.#now = now;
    this.#feed = new AgentFeed([(update) => this.#apply(update)], {
      reset: () => this.#agents.clear(),
      publish: () => {
        if (!this.#pruneTimer) {
          this.#prune();
          this.#pruneTimer = setInterval(() => this.#prune(), PRUNE_INTERVAL_MS);
          this.#pruneTimer.unref?.();
        }
        this.#flush();
      },
      report,
      maxExtraPages: MAX_EXTRA_PAGES,
    });
  }

  /** Subscribes once; later calls do nothing. Only hooks and tools receive the Paseo API. */
  start(paseo: PaseoApi): Promise<void> {
    return this.#feed.start(paseo);
  }

  stop(): void {
    this.#feed.stop();
    this.#agents.clear();
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#pruneTimer) clearInterval(this.#pruneTimer);
    this.#timer = undefined;
    this.#pruneTimer = undefined;
    try {
      this.#sink.remove();
    } catch (error) {
      this.#report(error);
    }
  }

  #apply(update: PaseoAgentUpdate): void {
    if (update.kind === "remove") {
      this.#drop(update.agentId);
      return;
    }
    const agent = update.agent;
    if (agent.archivedAt) {
      this.forget(agent.id);
      return;
    }
    const info = infoOf(agent);
    const previous = this.#agents.get(agent.id);
    this.#agents.set(agent.id, info);
    if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(info)) return;
    if (this.#feed.seeding) return;
    // A new or changed session id is written at once: an OpenCode agent's first prompt needs it.
    if ((previous?.sessionId ?? null) !== info.sessionId) this.#flush();
    else this.#schedule();
  }

  /** Forgets an archived agent from memory and deletes its signals, declaration and announcements. */
  forget(agentId: string): void {
    this.#feed.invalidate(agentId);
    this.#drop(agentId);
    try {
      this.#sink.forget(agentId);
    } catch (error) {
      this.#report(error);
    }
  }

  #drop(agentId: string): void {
    if (this.#agents.delete(agentId) && !this.#feed.seeding) this.#schedule();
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
    if (this.#timer) return;
    this.#timer = setTimeout(() => this.#flush(), WRITE_DELAY_MS);
  }

  #flush(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#feed.seeding) return;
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
