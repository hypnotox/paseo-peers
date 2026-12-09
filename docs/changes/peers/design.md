---
type: Specification
title: paseo-peers design
description: Revised design for paseo-peers after the design challenge and the user's answers; the brief for building the Paseo plugin and the five harness integrations.
---

# paseo-peers design

## Goal

Several Paseo agents often share one git checkout. Each agent learns which other Paseo agents are active in its checkout, so it avoids conflicting commits, merges, stashes or branch switches. Paseo agents only. Harnesses: Claude Code, Codex, omp, OpenCode, Antigravity (`agy`).

## Behavior

- **When a note arrives:** only with a user-sent prompt to an agent's main session, never mid-turn and never with automatic prompts (background-task completions, subagent wake-ups, slash commands such as `/compact`). It arrives on the first user message of a session if peers exist, and on any later user message when the peer set has changed since the agent last heard (including the change to "none"). After compaction or `/clear`, the next user message counts as a session's first again.
- **Active:** an agent is active if it is open (not archived; not closed) and either running now (incl. background work and subagents) or had a signal in the last 5 minutes.
- **Peers of agent A:** every active agent in A's checkouts except A itself, A's descendants (Paseo child agents, transitively), A's harness subagents, and the agent A replaced by a paseo-continuity handoff (`metadata["paseo-continuity.predecessor"]`). A's parent and siblings are peers.
- **Attribution:** a Paseo child agent of another agent is listed on its own line and attributed to its parent ("child of …"). Harness subagents (no Paseo identity) roll up into their agent's line ("2 subagents active here"); if only a harness subagent of X is active in the checkout, X is listed with "via 1 subagent".
- **Non-Paseo sessions** (no `PASEO_AGENT_ID`; OpenCode sessions not mapped to an agent) neither report nor receive notes.

## Checkouts and signals

- **Checkout** = realpath of the git top-level (walk up for `.git`, file or directory; no `git` process).
- **Signals** come from tool calls only (post-tool hooks), main session and subagents alike: the hook's cwd (`cwd` kind) and the paths an edit tool wrote or a command's explicit working directory (`edit` kind). Prompt-submit and turn-end hooks record no signal, so a parent waiting on a subagent in a worktree is not marked active in the root.
- **Active checkouts of agent A** = checkouts with a valid signal of A within 5 minutes; plus, if A is running or has background work, the checkouts of A's newest valid signal; plus, if A has no valid signals at all and is running, its home checkout (override, else checkout of Paseo's `cwd`).
- **Override (`set_checkout`):** the agent declares the checkout it works in. While set: `cwd` signals in other checkouts are ignored (any instance), `edit` signals in other checkouts older than `setAt` are ignored, and the declared checkout counts as signalled at `setAt` and on every later signal of the agent. `set_checkout({ clear: true })` removes it; an override whose path no longer exists is ignored and later removed. Claude's `EnterWorktree` is detected through the cwd change and needs no override.

## Registry (`~/.local/state/paseo-peers/`, fixed path; `PASEO_PEERS_STATE_DIR` overrides for tests)

Hooks only write their own files; only the Paseo plugin deletes (except a hook replacing its own `notified` file).

- `signals/<agentId>/<instanceKey>/<checkoutHash>.json`: `{ checkout, kind, at, harness, instance, pid, pidStart, sessionId }`. Instance key is `main` or a sanitized subagent id. One file per checkout makes parallel hooks race-free (atomic temp-file rename; last writer wins on the same checkout, which is fine).
- `agents.json` (plugin): `{ daemon: { pid, pidStart }, updatedAt, agents: { <id>: { title, provider, status, backgroundCount, parentAgentId, cwd, sessionId, archived, predecessor } } }` from `paseo.agents.list({ includeBackground: true, subscribe })`. Rewritten on every relevant change; new session ids written without debounce (OpenCode's first prompt). Removed on plugin stop. Ignored by hooks when the daemon process is gone.
- `overrides/<agentId>.json`: `{ checkout, setAt }` (plugin tool).
- `notified/<agentId>.json`: `{ session, epoch, key }` where `session` is the harness session id, `epoch` is the harness's compaction marker, and `key` is the announced peer set. A different session or epoch means "first message" again.
- **Cleanup (plugin):** on archive or removal of an agent, delete its signals, override and notified files. Never on close (Paseo closes idle runtimes after 60 minutes; the agent stays resumable). Prune signals older than a day.

## Liveness

- With a fresh `agents.json`: Paseo decides whether an agent is open; PIDs are not consulted (Paseo restarts the Claude process at times, which would otherwise drop a live agent).
- Without it (plugin absent or daemon dead): a signal counts only if its `pid` is alive with matching start time (`/proc/<pid>/stat` field 22).
- **Harness PID:** in-process integrations (OpenCode, omp) use `process.pid`. Command hooks (Claude, Codex, agy) walk up from `process.ppid` to the topmost ancestor whose `/proc/<pid>/environ` holds `PASEO_AGENT_ID=<id>`, because hooks may run under a non-exec'ing shell (`fish -c` under Codex's `$SHELL -lc`).

## Note format

```
<inserted-context source="paseo-peers">Other Paseo agents active in this checkout (/home/u/Projects/x):
- "Fix flaky tests" (codex, agent 1a2b3c4, running; 2 subagents active here)
- "Docs pass" (antigravity, agent 9f8e7d6, child of "Release prep" 5e6f7a8, last active 3m ago)
Coordinate with them before committing, merging, stashing, rebasing or switching branches. checkout_peers shows the current list; set_checkout declares a checkout hooks cannot see.</inserted-context>
```

- Grouped by checkout when the agent is active in several.
- Change note when everyone left: "No other Paseo agents are active in this checkout anymore."
- Compared key: sorted `checkout → peer agent ids`. Status, subagent counts and titles do not re-announce.

## Paseo plugin

- Publishes `agents.json`; runs cleanup.
- Tools, auto-approved through `agent.permission.before` (same request shapes as paseo-continuity's `ownToolApproval`): `checkout_peers()` returns the calling agent's current peers per checkout (same model as the note); `set_checkout({ path })` / `set_checkout({ clear: true })`.
- Short `appendSystemPrompt` guidance on interactive opens: what the notes mean, when to call `set_checkout`.
- Never adds env keys in `agent.open.before` (any non-`PASEO_*` key forces a dedicated OpenCode server per agent).

## Harness integrations

| Harness | Signals | Note | Subagent | Compaction epoch |
|---|---|---|---|---|
| Claude Code | command hook (`node dist/claude-hook.mjs`) on `PostToolUse`/`PostToolUseFailure` | `UserPromptSubmit` → `additionalContext`; skip `<task-notification>` and slash-command prompts | `agent_id` | `SessionStart` source `compact`/`clear` bumps epoch |
| Codex | user-level `PostToolUse` | `UserPromptSubmit` → `additionalContext` | `agent_id` | rollout `compacted` count |
| agy | `PostToolUse` (`*`) | `PreInvocation`, `invocationNum: 0`, newest step a `USER_EXPLICIT` `USER_INPUT` → `injectSteps` `systemMessage` | `conversationId != rootConversationId` | transcript `CHECKPOINT` count |
| OpenCode | in-process `tool execute.after` | `session.prompt` → synthetic steer (agent-wallclock pattern) | `parentID`; agent via `agents.json` sessionId of the root session | compaction messages |
| omp | in-process `tool_result` | `before_agent_start` → `{ message }` | `ctx.agent.kind === "sub"` | compaction entries |

Edit paths: Claude `Edit`/`Write`/`MultiEdit`/`NotebookEdit`; Codex `apply_patch` headers and `exec_command` `workdir`; agy `write_file`, `replace_file_content`, `multi_replace_file_content` and `run_command` `Cwd`; OpenCode `edit`/`write`/`patch` and shell `workdir`; omp `edit`/`write` and bash `cwd`. Only absolute paths, or paths relative to the hook cwd.

**Coexistence with paseo-continuity:** never inject on slash commands; verify live that compaction and handoff still complete with both plugins installed (OpenCode synthetic messages and omp stored messages must not count as steered user messages in a compaction turn).

## Layout

The root is the Paseo plugin (`paseo-plugin.json`, `index.server.ts`, `server/`, `shared/`), the Claude Code plugin (`.claude-plugin/`, `hooks/hooks.json`), the agy plugin (`plugin.json`, root `hooks.json`), the OpenCode server plugin (`package.json` `exports["./server"]`) and the omp extension (`package.json` `omp.extensions`); Codex installs as a user-level hook via `dist/codex-install.mjs`. Harness code lives in `harness/` and bundles with esbuild into committed `dist/`. `shared/` holds pure logic (no Node built-ins) used by plugin and hooks.
