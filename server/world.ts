import { existsSync } from "node:fs";
import type { AgentInfo, Override, World } from "../shared/model.ts";
import { checkoutOf } from "./checkout.ts";
import { isAlive } from "./proc.ts";
import { clearOverride, readOverrides, readSignals, readSnapshot } from "./registry.ts";

/**
 * Reads the registry into the facts the peer model needs. The Paseo snapshot
 * counts only while the daemon that wrote it runs; without it, a signal counts
 * only while the harness process that wrote it runs.
 */
export function loadWorld(now: number): World {
  const snapshot = readSnapshot();
  const fresh = snapshot?.daemon != null && isAlive(snapshot.daemon);
  // Keep closed agents in `world.agents` so `shared/model.ts` can traverse closed parents
  // for descendant exclusion and titles while excluding closed agents from peer candidacy.
  const agents = fresh
    ? new Map<string, AgentInfo>(snapshot.agents.map((agent) => [agent.id, agent] as const))
    : undefined;

  const signals = readSignals().filter((signal) =>
    agents ? agents.has(signal.agentId) : signal.process !== null && isAlive(signal.process),
  );

  const overrides = new Map<string, Override>();
  for (const [agentId, override] of readOverrides()) {
    if (existsSync(override.checkout)) overrides.set(agentId, override);
    // A removed checkout ends the declaration for good, even if the path is created again.
    else clearOverride(agentId);
  }

  const homes = new Map<string, string>();
  const cache = new Map<string, string | undefined>();
  for (const agent of agents?.values() ?? []) {
    if (agent.status === "closed") continue;
    const home = agent.cwd ? checkoutOf(agent.cwd, cache) : undefined;
    if (home) homes.set(agent.id, home);
  }
  return { now, agents, signals, overrides, homes };
}
