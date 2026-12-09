---
type: Project Topic
title: Paseo plugin
description: How the Paseo plugin publishes agents.json, cleans the registry, and gives agents checkout_peers and set_checkout; read before changing index.server.ts, paseo-plugin.json, or server/ plugin code.
paths:
  - "index.server.ts"
  - "paseo-plugin.json"
  - "server/publisher.ts"
  - "server/tools.ts"
  - "server/permissions.ts"
  - "server/paseo-types.ts"
---

# Paseo plugin

The repository root is a Paseo plugin (`paseo-plugin.json`, `index.server.ts`), compiled by Paseo itself.

## Bundler constraints

Paseo accepts only `index.server.ts` and modules under `server/`, `client/` and `shared/`; `shared/` may not import Node built-ins. From a clean Git install it resolves only `@getpaseo/plugin/*` and `zod`, so Paseo types are derived from `@getpaseo/plugin/server` in `server/paseo-types.ts` (Biome enforces both boundaries). Harness bundles import the Node registry code from `server/` for the same reason.

## Snapshot (`server/publisher.ts`)

- Only hooks receive the Paseo API, so `agent.open.before` and `agent.turn.before` start the publisher; until a hook fires after a plugin start, harness hooks fall back to process liveness. A failed start is retried by the next hook call.
- Subscribes with `paseo.agents.list({ subscribe: {}, includeBackground: true })` (background agents are hidden otherwise) and writes `agents.json` 100 ms after a change, or at once when an agent's harness session id changes, so an OpenCode agent's first prompt finds its mapping.
- Parent: label `paseo.parent-agent-id` (set by `create_agent`; detached handoff agents lack it). Predecessor: metadata `paseo-continuity.predecessor`. Session id: `persistence.sessionId`.
- A `remove` update or an archived snapshot drops the agent from `agents.json`; its registry files are deleted only on archive (an archived snapshot or `agent.archive.after`), because Paseo sends `remove` also for agents that stop matching the subscription. Closed agents stay listed as `closed`. At start, signals older than a day are pruned. On stop, `agents.json` is removed.

## Tools (`server/tools.ts`)

- `checkout_peers()`: the calling agent's peers per checkout, from the same model as the note, plus its declaration.
- `set_checkout({ path })` resolves the path against the agent's cwd, requires an existing path inside git, and stores its checkout; `set_checkout({ clear: true })` removes it.
- Both are auto-approved through `agent.permission.before` with paseo-continuity's request matching (`server/permissions.ts`).
- `appendSystemPrompt` adds `shared/guidance.ts` on interactive opens. No env keys are added: any key outside `PASEO_*` gives each OpenCode agent a dedicated server.
