---
type: Project Topic
title: Paseo plugin
description: How the Paseo plugin publishes agents.json, cleans the registry, and gives agents checkout_peers and set_checkout; read before changing index.server.ts, paseo-plugin.json, shared/guidance.ts, or server/ plugin code.
paths:
  - "index.server.ts"
  - "server/core.mjs"
  - "paseo-plugin.json"
  - "shared/guidance.ts"
  - "server/publisher.ts"
  - "server/tools.ts"
  - "server/permissions.ts"
---

# Paseo plugin

The repository root is a Paseo plugin (`paseo-plugin.json`, `index.server.ts`), compiled by Paseo itself. The architecture is in [the plugin/hooks decision](../decisions/plugin-snapshot-harness-hooks.md).

Core registers a separate `agent.open.before` handler to join the shared runtime. Peers can host other plugins with an empty `server/core.mjs`. Keep peer lookup, checkout declarations and snapshots local so the tools and the five harnesses use the same model even when the runtime is unavailable.

## Bundler constraints

Paseo accepts only `index.server.ts` and modules under `server/`, `client/` and `shared/`; `shared/` may not import Node built-ins. Git installs and updates run `npm ci --omit=dev --ignore-scripts` before compilation. Use types from `paseo-plugin-core/sdk`, derived from `@getpaseo/plugin/server`. Biome keeps direct client and protocol imports out of the plugin. Harness bundles import the Node registry code from `server/` for the same reason.

## Snapshot (`server/publisher.ts`)

- Only hooks receive the Paseo API, so `agent.open.before` and `agent.turn.before` start the publisher; until a hook fires after a plugin start, harness hooks fall back to process liveness. A failed start is retried by the next hook call.
- `AgentFeed` from `paseo-plugin-core/agents` subscribes with `paseo.agents.list({ subscribe: {}, includeBackground: true, page: { limit: 200 } })` (background agents are hidden otherwise), attaches directly to `listed.subscription.subscribe({ snapshot, update, error })` so bootstrap updates replay and reconnect snapshots replace state cleanly, follows `nextCursor` while `pageInfo.hasMore`, and writes one complete `agents.json` once seeded. After 50 extra pages or a reported later-page failure, it publishes available entries. A failed reconnection allows the next hook to start a new subscription.
- Updates write `agents.json` 100 ms after a change, or at once when an agent's harness session id changes (including when first assigned; new agents without one still debounce), so an OpenCode agent's first prompt finds its mapping.
- Parent: label `paseo.parent-agent-id` (set by `create_agent`; detached handoff agents lack it). The publisher uses `predecessorOf` from `paseo-plugin-core/contracts/continuity` to read `paseo-continuity.predecessor` from agent metadata. Session id: `persistence.sessionId`. Running background work: `backgroundWork.runningCount ?? backgroundWork.count ?? 0`. Empty string IDs normalize to `null`.
- A `remove` update or an archived snapshot drops the agent from `agents.json`; its registry files are deleted only on archive (an archived snapshot or `agent.archive.after`, which also drops the agent from memory), because Paseo sends `remove` also for agents that stop matching the subscription. Closed agents stay listed as `closed`. Signals older than a day are pruned at start and every 6 hours (`unref()`'d timer). On stop, timers clear and `agents.json` is removed.

## Tools (`server/tools.ts`)

- `checkout_peers()`: the calling agent's peers per checkout, from the same model as the note, plus its declaration.
- `set_checkout({ path })` resolves the path against the agent's cwd (requiring an absolute path if `cwd` is empty), requires an existing path inside git, and stores its checkout; `set_checkout({ clear: true })` removes it; passing both `path` and `clear: true` errors.
- Both are auto-approved through `agent.permission.before` via `request.mcp` (`server === "paseo"`, Paseo >= 0.21) and `omp`'s `OMP select` question (`server/permissions.ts` selects the strict `ownToolApproval` from `paseo-plugin-core/permissions`).
- On interactive opens, `appendSystemPrompt` adds `shared/guidance.ts`. The system prompt, notes and `checkout_peers` replies share `PEER_ADVICE` in `shared/note.ts` so they agree on when coordination is needed.
- The plugin adds no environment keys. Any key outside `PASEO_*` gives each OpenCode agent a dedicated server.
