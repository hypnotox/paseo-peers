---
type: Project Topic
title: Codex integration
description: How the user-level Codex hook records signals and adds the peer note, how its installer edits hooks.json and trust, the payload facts verified on Codex 0.175.0, and the gaps; read before changing harness/codex/.
paths: ["harness/codex/**"]
---

# Codex integration

Codex runs `$CODEX_HOME/hooks/paseo-peers.mjs`, a copy of `dist/codex-hook.mjs` (`harness/codex/hook.ts` → `codex.ts`), as a user-level hook. It does nothing without `PASEO_AGENT_ID`.

| Event | Effect |
|---|---|
| `PostToolUse` (all tools) | Signal for instance `main`, or `agent_id` in a subagent. `cwd` is the hook process's own directory (the thread's) and `toolCwd` is the input's `cwd` (a command's `workdir`; only becomes a `target` when its checkout differs from the thread's). Targets: the column-0 file headers of an `apply_patch` patch (`*** Add File:`, `*** Update File:`, `*** Delete File:`, `*** Move to:`) and `shellTargets` of a `Bash` command, resolved against `toolCwd`. |
| `UserPromptSubmit` | Note as `additionalContext` for main-session prompts that pass `isUserText`; session = `session_id`, epoch = the number of `compacted` records streamed from the rollout at `transcript_path`. |

A user-level hook rather than a plugin hook, because Codex ties a plugin hook's trust to a hash of the whole plugin directory, so every update would need review again.

## Installer

`node dist/codex-install.mjs [--yes] [--remove]` works on `$CODEX_HOME` (default `~/.codex`). The bundle embeds the installer from `paseo-plugin-core/codex`. Peers supplies its events and recognizes its own commands in `harness/codex/hooks-file.ts`. The installer previews changes and asks for confirmation. Without a terminal, pass `--yes` to approve them.

- **Install / update:** copies the bundled hook to `hooks/paseo-peers.mjs` and adds one matcher-less group per event (`node '<path>'`, 10 s timeout) after the existing groups of `PostToolUse` and `UserPromptSubmit` in `hooks.json`. Codex keys trust as `<hooks.json path>:<snake_case event>:<group>:<handler>`, so appending keeps other tools' hooks (paseo-continuity's `PostToolUse` group, for one) and their trust in place. A rerun finds the handlers by script path, keeps their positions, updates any outdated definition in place (leaving `hooks.json` untouched when unchanged), and replaces the script, so unchanged definitions keep their trust. It then starts `codex app-server`, verifies both events appear in `hooks/list` by exact command, and records any untrusted hashes through `config/batchWrite`.
- **Remove** deletes this hook’s trust entries through `config/value/write` before removing the handlers and script. It leaves a group empty when deleting it would shift a later group’s trust key. If you manually combine handlers into one group, removing a handler still shifts later handlers within that group, which need review again.

Empty groups carry no ownership marker, so the installer leaves existing ones untouched. Removing and reinstalling both plugins repeatedly can leave unused groups in `hooks.json`. You can delete trailing empty groups without changing any active trust key.

With Codex 0.180.0 and disposable homes, installing Peers and Continuity in either order, reinstalling the first and then removing it kept the other hook’s two events trusted in `hooks/list`. The installers preserved a symlink to an initially missing `hooks.json` target.

## Payload facts (Codex 0.175.0, 2026-12-09)

Established with `codex exec` and `codex app-server` over stdio (as Paseo drives it) under a throwaway `CODEX_HOME`, with a hook that logged its stdin, its own directory and its parent; model `gpt-6.1-sol`, which ran in code mode. Scrubbed payloads are in `tests/fixtures/codex/payloads.json`.

- **Common fields:** `session_id`, `turn_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`. `PostToolUse` adds `tool_name`, `tool_input`, `tool_response`, `tool_use_id`.
- **Shell calls:** `exec_command` arrives as `tool_name: "Bash"` with `tool_input: { command }` and no `workdir` field. The input's `cwd` is the command's working directory: a call with `workdir` set to another repository reported that repository.
- **Hook directory:** the hook process starts in the thread's `cwd`, also when the app-server process runs elsewhere. This is what tells the thread's directory apart from a command's `workdir`.
- **`apply_patch`:** `tool_name: "apply_patch"`, the patch text in `tool_input.command`, input `cwd` the thread's. The model wrote absolute header paths even when asked for relative ones.
- **Subagents:** tool calls carry `agent_id` and `agent_type`; `session_id` is the parent thread's, `transcript_path` the subagent's own rollout. The parent's `collaborationspawn_agent` and `collaborationwait_agent` calls fire `PostToolUse` like other tools.
- **Compaction:** `thread/compact/start` appended one `compacted` record (and an `item_completed` `ContextCompaction` event) to the rollout and fired no `UserPromptSubmit`.

## Verified live (same setup, Paseo simulated)

Paseo was simulated by setting `PASEO_AGENT_ID` and `PASEO_PEERS_STATE_DIR` and writing `agents.json` by hand with a live stand-in daemon process; `SHELL` was fish. The installer ran with `--yes` next to pre-trusted `PostToolUse` and `UserPromptSubmit` hooks of another tool.

- Both hooks were listed as trusted at group 1, and the other tool's hooks stayed trusted at group 0. A rerun left `hooks.json` unchanged; `--remove` restored the original `hooks.json` and trust entries and deleted the script.
- A `pwd` call wrote a `cwd` signal for `main`; an `apply_patch` into a second repository wrote a `target` signal for it; a subagent's `ls` wrote a `cwd` signal under its `agent_id`.
- With a second agent's fresh signal in the repository, the first prompt of a thread carried the note (the model quoted it verbatim) and the second prompt did not. After `thread/compact/start`, the next prompt carried it again (epoch `1`).

## Paseo messages (Codex 0.178.0)

In an isolated `codex app-server` with a scripted local model and simulated Paseo 0.21.6 messages, `UserPromptSubmit` preserved a single string and joined separate text inputs without a separator. The [shared prompt filter](peer-model.md#recognizing-user-prompts) handles both forms. With the bundled hook, agent-only batches left the peer list or all-clear for the next human prompt. A mixed batch received the note even when the agent spoke last.

## Gaps

- Not run inside a real Paseo daemon, so which process the ancestor walk (`harnessProcess`) settles on there is not established; in the simulation the stand-in launcher also held `PASEO_AGENT_ID`.
- Relies on the hook starting in the thread's directory. If Codex ever starts it in the input's `cwd`, `workdir` calls would record `cwd` signals in the other checkout instead of `target` signals.
- `write_stdin` polls also arrive as `Bash` (agent-wallclock, Codex 0.174.0); what their `tool_input.command` holds was not checked, so text sent to a running shell may be read as a command.
- Not trialed: direct (non-code-mode) tool calls, the legacy shell tool, MCP tools (they record only `cwd`), `/clear` in the terminal UI, and Windows.
- The epoch streams the rollout file in 64 KiB blocks on every user prompt, JSON-parsing only lines containing `"compacted"`.
- Per agent-wallclock's trials on 0.174.0, steered and queued prompts fire `UserPromptSubmit` and get the note like any user prompt; goal continuations and parent–subagent messages fire none.
