---
type: Architecture Decision
title: A Paseo plugin publishes agent state; per-harness hooks record work and add the note
description: Why paseo-peers splits into a Paseo plugin that publishes a snapshot and owns the agent tools, and small hooks in each harness that write signal files and inject the peer note, sharing one file registry instead of a server.
decision_status: active
status: stable
---

# Decision: a Paseo plugin publishes agent state; per-harness hooks record work and add the note

## Context

Several Paseo agents often share one git checkout. Each should learn which other Paseo agents are active there, with a user message only. Established with Paseo 0.20.3 and its plugin SDK:

- Paseo can add tools and system-prompt text at session open, but `agent.turn.before` only observes: no Paseo hook can add text to a user message. The note has to come from inside each harness.
- Paseo sees agent status, background work, parents, titles and archive state, which hooks cannot see. Hooks see where each instance works (cwd, edited paths, subagent identity), which Paseo cannot: it folds Claude subagent tool calls into one card on the parent.
- A hook runs on every tool call and must be cheap; calling `paseo agent ls` from it is too slow.

## Decision

The user agreed this split in the task design and its challenge round:

- **Paseo plugin:** publishes non-archived agents (including `closed` ones) to `~/.local/state/paseo-peers/agents.json`, forgets archived agents, and gives agents `checkout_peers` and `set_checkout` (auto-approved) plus short system-prompt guidance.
- **Harness integrations:** record one signal file per agent, instance, kind and checkout on every tool call, and at a user prompt compute the peer view and inject the note when it is new or changed.
- **One registry of small files, no server:** hooks write signals and announcements (Claude's `SessionStart` hook also clears its own announcement on compaction/clear); readers delete lapsed overrides whose checkout no longer exists; the plugin prunes old signals and deletes an agent's records on archive. A pure model in `shared/model.ts` decides peers for both the hooks and the tools.

## Consequences

- Every harness needs its own integration, sharing the TypeScript core through esbuild bundles.
- Without the plugin, hooks still work from signals and process liveness, but lose titles, run state and parent links.
- OpenCode agents share one server process and cannot read `PASEO_AGENT_ID`; they map sessions to agents through the snapshot.

## Material alternatives

- **Plugin computes every agent's peer view ahead of time:** rejected; the view must be fresh at the prompt, and hooks have the newest signals.
- **A local server instead of files:** rejected by the user; files survive daemon restarts and need no process.
- **Steering a note into the turn from the plugin:** rejected; it arrives as its own message, and the user wants no mid-turn injection.
