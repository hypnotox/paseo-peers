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
const PRUNE_INTERVAL_MS = 6 * 60 * 60_000;
const PAGE_LIMIT = 200;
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
    parentAgentId: nonEmpty(agent.labels?.[PARENT_LABEL]),
    cwd: agent.cwd,
    sessionId: nonEmpty(agent.persistence?.sessionId),
    predecessor: nonEmpty(agent.metadata?.[PREDECESSOR_KEY]),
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
  #release: (() => void) | undefined;
  #started = false;
  #stopped = false;
  #syncDepth = 0;
  #syncGen = 0;
  readonly #removedDuringSync = new Set<string>();

  constructor(sink: SnapshotSink, report: (error: unknown) => void, now: () => number = Date.now) {
    this.#sink = sink;
    this.#report = report;
    this.#now = now;
  }

  /** Subscribes once; later calls do nothing. Only hooks and tools receive the Paseo API. */
  async start(paseo: PaseoApi): Promise<void> {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    let listed: Awaited<ReturnType<typeof paseo.agents.list>>;
    try {
      listed = await paseo.agents.list({
        subscribe: {},
        includeBackground: true,
        page: { limit: PAGE_LIMIT },
      });
    } catch (error) {
      // The next hook call tries again.
      this.#started = false;
      throw error;
    }
    const subscription = listed.subscription;
    if (this.#stopped) {
      if (subscription) void subscription.release().catch(this.#report);
      return;
    }

    const initialGen = ++this.#syncGen;
    this.#syncDepth++;
    this.#removedDuringSync.clear();
    let seededBySnapshot = false;
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = subscription?.subscribe({
        snapshot: (snap) => {
          if (this.#stopped) return;
          seededBySnapshot = true;
          const gen = this.#syncDepth > 0 ? initialGen : ++this.#syncGen;
          if (this.#syncDepth === 0) this.#removedDuringSync.clear();
          this.#seed(snap.entries, true);
          if (this.#syncDepth > 0) return;
          const cursor = snap.pageInfo?.hasMore ? snap.pageInfo.nextCursor : null;
          if (cursor) {
            this.#syncDepth++;
            void this.#loadRemainingPages(paseo, cursor, gen).finally(() => {
              this.#syncDepth = Math.max(0, this.#syncDepth - 1);
              if (this.#syncDepth === 0) this.#removedDuringSync.clear();
              if (gen === this.#syncGen) this.#flush();
            });
          } else {
            this.#flush();
          }
        },
        update: (message) => {
          if (message.type === "agent_update") this.apply(message.payload);
        },
        error: (error) => this.#report(error),
      });
    } catch (error) {
      this.#syncDepth = Math.max(0, this.#syncDepth - 1);
      this.#removedDuringSync.clear();
      this.#started = false;
      if (subscription) void subscription.release().catch(this.#report);
      throw error;
    }
    this.#release = () => {
      unsubscribe?.();
      if (subscription) void subscription.release().catch(this.#report);
    };
    // If `subscription` was omitted or hit bootstrap overflow (>128 buffered updates),
    // `snapshot` did not run synchronously; seed from `listed.entries` so agents.json is never empty.
    if (!seededBySnapshot) this.#seed(listed.entries, true);
    if (listed.pageInfo?.hasMore && listed.pageInfo.nextCursor) {
      await this.#loadRemainingPages(paseo, listed.pageInfo.nextCursor, initialGen);
    }
    this.#syncDepth = Math.max(0, this.#syncDepth - 1);
    if (this.#syncDepth === 0) this.#removedDuringSync.clear();
    if (this.#stopped) return;

    this.#prune();
    this.#pruneTimer = setInterval(() => this.#prune(), PRUNE_INTERVAL_MS);
    this.#pruneTimer.unref?.();
    this.#flush();
  }

  stop(): void {
    this.#stopped = true;
    this.#syncGen++;
    this.#release?.();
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

  apply(update: PaseoAgentUpdate): void {
    if (this.#stopped) return;
    if (update.kind === "remove") {
      if (this.#syncDepth > 0) this.#removedDuringSync.add(update.agentId);
      this.#drop(update.agentId);
      return;
    }
    const agent = update.agent;
    if (agent.archivedAt) {
      if (this.#syncDepth > 0) this.#removedDuringSync.add(agent.id);
      this.forget(agent.id);
      return;
    }
    if (this.#syncDepth > 0) this.#removedDuringSync.delete(agent.id);
    const info = infoOf(agent);
    const previous = this.#agents.get(agent.id);
    this.#agents.set(agent.id, info);
    if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(info)) return;
    if (this.#syncDepth > 0) return;
    // A new or changed session id is written at once: an OpenCode agent's first prompt needs it.
    if ((previous?.sessionId ?? null) !== info.sessionId) this.#flush();
    else this.#schedule();
  }

  /** Forgets an archived agent from memory and deletes its signals, declaration and announcements. */
  forget(agentId: string): void {
    if (this.#syncDepth > 0) this.#removedDuringSync.add(agentId);
    this.#drop(agentId);
    try {
      this.#sink.forget(agentId);
    } catch (error) {
      this.#report(error);
    }
  }

  #seed(entries: readonly { readonly agent: PaseoAgent }[], replace: boolean): void {
    if (replace) this.#agents.clear();
    for (const { agent } of entries) {
      if (agent.archivedAt) {
        this.forget(agent.id);
        continue;
      }
      if (!replace && (this.#agents.has(agent.id) || this.#removedDuringSync.has(agent.id))) {
        continue;
      }
      this.#agents.set(agent.id, infoOf(agent));
    }
  }

  async #loadRemainingPages(
    paseo: PaseoApi,
    initialCursor: string,
    generation: number,
  ): Promise<void> {
    let cursor: string | null | undefined = initialCursor;
    for (
      let page = 0;
      page < MAX_EXTRA_PAGES && cursor && !this.#stopped && generation === this.#syncGen;
      page++
    ) {
      try {
        const next: Awaited<ReturnType<PaseoApi["agents"]["list"]>> = await paseo.agents.list({
          includeBackground: true,
          page: { limit: PAGE_LIMIT, cursor },
        });
        if (this.#stopped || generation !== this.#syncGen) return;
        this.#seed(next.entries, false);
        cursor = next.pageInfo?.hasMore ? next.pageInfo.nextCursor : null;
      } catch (error) {
        this.#report(error);
        return;
      }
    }
  }

  #drop(agentId: string): void {
    if (this.#agents.delete(agentId) && this.#syncDepth === 0) this.#schedule();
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
    if (this.#timer || !this.#started || this.#stopped) return;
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
