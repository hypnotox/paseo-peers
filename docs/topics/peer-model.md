---
type: Project Topic
title: Peer model and registry
description: How signals, the Paseo snapshot, overrides and announcements live in the file registry, and how the shared model decides which agents are peers and when a note is due; read before changing shared/, server/ registry code, or harness/core.ts.
paths:
  - "shared/**"
  - "server/checkout.ts"
  - "server/proc.ts"
  - "server/registry.ts"
  - "server/world.ts"
  - "harness/core.ts"
  - "harness/command.ts"
  - "harness/jsonl.ts"
  - "harness/stdin.ts"
---

# Peer model and registry

The architecture is in [the plugin/hooks decision](../decisions/plugin-snapshot-harness-hooks.md).

## Registry

`~/.local/state/paseo-peers/` (a fixed path so the daemon and harness processes agree whatever their environment; `PASEO_PEERS_STATE_DIR` moves it for tests). Every write goes through a temporary file and a rename.

| File | Writer | Content |
|---|---|---|
| `signals/<agent>/<instance>/<hash>.json` | hooks | One instance (`main` or a subagent id) seen in one checkout: `kind` (`cwd` or `target`), `at`, harness, harness process `{ pid, start }` (`start` is `null` without `/proc`), session id. One file per agent, instance, kind and checkout, so parallel hooks never lose each other's writes. Rewrites within 10 s are skipped unless the harness process changed, the clock stepped backward, or a `target` signal crosses an active override's `setAt`. |
| `agents.json` | plugin | Non-archived agents including `closed` (title, provider, status, running background count, parent, cwd, harness session id, handoff predecessor) and the plugin process `{ pid, start }`. |
| `overrides/<agent>.json` | `set_checkout` | `{ agentId, checkout, setAt }`. |
| `notified/<agent>/<hash>.json` | hooks | `{ session, epoch, key }`: what the agent was last told, one file per harness session, so a nested session that inherits `PASEO_AGENT_ID` (a `claude -p` run from the agent's shell) keeps its own. |

The plugin deletes an agent's files on archive—never on close or `remove`—and prunes signals older than a day (see `paseo-plugin.md`). A declaration whose checkout no longer exists is deleted by the next reader, so a recreated path does not revive it. Files of agents archived while the plugin was not running stay behind (a few small files each).

## Signals

- `harness/core.ts` `recordToolCall` turns one tool call into signals: the checkout of the call's cwd (`cwd`), every path the call wrote (`targets`), and directories entered in another checkout (`shellTargets` or a `toolCwd` in another checkout, both recorded as `target`). Shell directory targets must exist on disk and only record `target` when they point outside `cwd`'s checkout, so `cd sub` or a same-checkout `workdir` does not defeat `set_checkout`. Other path-like arguments (`pathArgs`: a file read, a search directory) are `reads`: they put the instance nowhere. When `toolCwd` or any target or read lies in another checkout than the cwd, the call records no `cwd` signal: `cd ../wt && make`, or a subagent reading a worktree by absolute path, did not work where it started.
- `harness/command.ts` `shellTargets` finds explicit directories in shell commands: `cd`/`pushd` or `git -C` in command position of a segment, chaining sequential relative directory changes while isolating subshells, honoring shell quoting (including `$(...)` inside double quotes), redirections, and heredoc bodies; `patchTargets` reads column-0 `apply_patch`-style file headers (Codex, OpenCode). Claude Code resets the shell directory outside the project between calls, so this is the only trace of such work there (verified with Claude Code 2.1.340).
- A checkout is the real path of the nearest directory holding `.git` (directory or file), found without running `git`.
- Prompt and turn-end hooks record nothing, so a parent waiting on a subagent in a worktree is not marked active in its root.

## Model (`shared/model.ts`)

- **Liveness:** with a snapshot whose plugin process still runs, Paseo decides which agents exist (`shared/model.ts` excludes `closed` agents from peer candidacy while keeping them in `world.agents` for descendant chains and parent titles). Without one, a signal counts only while its harness process runs (`/proc/<pid>/stat` start time and non-zombie state guard against PID reuse; without `/proc`, process refs record `start: null` and fall back to `kill -0`).
- **Active checkouts:** checkouts with a signal in the last 5 minutes; if the agent is running or has running background work, also every checkout tied at its newest signal; if it has none yet, its home (checkout of Paseo's cwd).
- **Override:** while set, `cwd` signals elsewhere are ignored, `target` signals elsewhere count only after `setAt`, and the declared checkout counts as signalled at `setAt` or the newest later signal. An override whose checkout no longer exists is ignored (`server/world.ts`).
- **Peers of A:** active agents in A's checkouts (plus its current one) except A, its Paseo descendants, and the agent it replaced through a paseo-continuity handoff. Parents and siblings are peers; a child of another agent shows its parent; harness subagents roll up into a count, or "via N subagents" when only they put the agent there.
- **Harness process of a command hook:** the topmost ancestor whose environment holds `PASEO_AGENT_ID=<id>`, because the hook's parent may be a shell that did not exec (fish under Codex's `$SHELL -lc`).

## Announcements (`shared/note.ts`)

- The compared key is the sorted peer ids per checkout with peers. A first prompt of a session (new session id or new compaction epoch) gets a note only if the key is non-empty; later prompts get one whenever the key changed, including the all-clear.
- Notes are wrapped in `<inserted-context source="paseo-peers">`.

### Recognizing user prompts

Each harness calls `isUserText` in `harness/core.ts` before computing or saving a note for the main session. An automatic prompt leaves the announcement state untouched so the next user prompt can report a change or an all-clear.

Paseo 0.21.6's `agent-messages/envelope.js` and `delivery.js` append a `<paseo-message …/>` marker to each message in a batch, to individual automated deliveries and to human messages containing reserved marker syntax. Read from the end using each marker's `length` in UTF-16 code units. This keeps quoted markers inside the body they belong to. A batch can include a `user-message` anywhere. Agent messages, agent notifications, schedules and change request updates alone do not count.

Plain text and `user-message` bodies use the same checks. Slash commands such as `/compact`, `<task-notification>` texts and prompts made only of `<inserted-context>` blocks are skipped. A leading absolute path, text after a handoff block and a textless prompt still count. Without a recognizable marker, ordinary prose sent by another plugin is indistinguishable from user input.
