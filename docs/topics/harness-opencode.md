---
type: Project Topic
title: OpenCode integration
description: How the OpenCode server plugin maps sessions to Paseo agents, records signals and adds the peer note, what was verified on OpenCode 2.5.0, and the gaps; read before changing harness/opencode/.
paths: ["harness/opencode/**"]
---

# OpenCode integration

The package's `exports["./server"]` points OpenCode at `dist/opencode-plugin.mjs` (`harness/opencode/plugin.ts` → `peers.ts`), an OpenCode 2.x server plugin (default export `{ id, setup(ctx) }`). `opencode.ts` types the few plugin API parts it uses, so the package needs no `@opencode/*` dependency and no install script.

## Mechanism

**Session to agent.** Under Paseo 0.20.3 all OpenCode agents of a daemon share one `opencode serve` (a dedicated server only when an agent gets extra non-`PASEO_*` env or MCP servers), so the plugin cannot read `PASEO_AGENT_ID`. It walks the calling session's `parentID` chain to the root session and takes the agent in `agents.json` whose `sessionId` is that root session's id, as Paseo's bridge does. A snapshot whose daemon is gone maps nothing. An unmapped session records no signal, gets no note, and saves no announcement, so a prompt that arrives before the snapshot lists its session is treated as the first again next time.

| Hook | Effect |
|---|---|
| `ctx.tool.hook("execute.after")` | Signal for instance `main` (root session) or the child session's id (subagent); cwd = the calling session's `location.directory`, read on every call; session id = the root session. |
| `ctx.session.hook("prompt")` | Note for a user prompt to an idle root session, stored by `ctx.session.synthetic({ delivery: "steer", resume: false })` right before the prompt (announcement state is saved only after `synthetic` succeeds); session = root session id, epoch = id of the last completed `compaction` message in `ctx.session.context()`, else `"0"`. |

Targets: `path` of `edit` and `write` (`filePath` accepted too), the `*** Add File:`, `Update File:`, `Delete File:` and `Move to:` column-0 headers of `patch` (`patchText`, or the whole input when it is a string), and `shell`'s `workdir` (as `toolCwd`) plus `shellTargets` of its `command`, resolved from `workdir`. A `workdir` in the session's own checkout counts only as `cwd`, not `target`. Relative paths resolve against `workdir ?? location.directory`, as the tools do.

Prompts are skipped when they are `delivery: "queue"`, carry a truthy `metadata.automation`, start with `/`, go to a child session (`parentID`), or arrive while the session runs (`time.busy` after `time.idle`, a prompt steered mid-turn). The process recorded with signals is the OpenCode server (`process.pid`), shared by every session it serves. Each `setup` (one per location) keeps a bounded parent-chain cache and a bounded, short-TTL (30 s) checkout cache; hooks catch and log every error.

## Facts (OpenCode 2.5.0, `@opencode/plugin` 2.5.0 types and isolated trials)

- `execute.after` carries `tool`, `sessionID` and the call's `input`. Inputs seen: `shell` `{ command, workdir }`, `edit` `{ path, oldString, newString }`, `write` `{ path, content }`, `read` `{ path }`, `subagent` `{ agent, description, prompt }`; `patch` takes `patchText`. A model with id `gpt-5.1` got `patch` instead of `edit` and `write`; other models get `edit` and `write`.
- `ctx.session.get` returns `location.directory`, the session's directory (`subpath` is the same place relative to the project), `parentID` for subagent sessions (which inherit the parent's location), and `time.busy`/`time.idle`. The prompt event's text is `prompt.text`.
- `ctx.session.context()` returns the messages since the last compaction; a completed compaction leads it as `{ type: "compaction", status: "completed", id }`, whose id is the compaction request's message id. A failed compaction stays in the list with `status: "failed"`.
- `session.compact` (Paseo sends `/compact` and `/summarize` this way) runs no `prompt` hook. `session.command` runs the `prompt` hook with the command's expanded template and no marker. A subagent's first prompt runs the hook in the child session.
- Notes are stored as `type: "synthetic"` messages. Paseo 0.20.3's OpenCode timeline turns only `type: "user"` messages into `user_message` items, so a note never counts as a steered user message for paseo-continuity (from Paseo's source).

## Verified (2026-12-09)

Isolated `opencode serve` with throwaway `HOME` and `XDG_{CONFIG,DATA,STATE,CACHE}_HOME`, the repository root listed in the throwaway `opencode.json` `plugins`, `PASEO_PEERS_STATE_DIR` set for the server, and a hand-written `agents.json` mapping one session to a fake agent (daemon: a stand-in live process). The model was a scripted OpenAI-compatible endpoint that called the tools a prompt named and quoted the paseo-peers notes it received in the current turn.

- A mapped session's `shell` call (`workdir: "sub"`) wrote a `cwd` signal for `main` (and a `workdir` in another repository writes a `target` signal there); a `write` into a second repository wrote a `target` signal there.
- A subagent's `shell` call wrote a `cwd` signal under the child session id, with the root session as session id.
- An unmapped session's `shell` and `write` calls wrote nothing.
- With a second fake agent's fresh signal in the repository, the first prompt's request carried the note (quoted back by the model); the next prompt got none.
- `session.compact` added no note to the compaction turn; the next prompt got the note again with the compaction's id as epoch.
- With a new peer signalled mid-turn, a prompt steered into the running turn got no note and the next idle prompt got the changed note.

Unit tests (`tests/opencode.test.ts`) run the same scenarios against the source and the bundle with a fake plugin context.

## Gaps

- Custom commands (`session.command`) cannot be told from typed prompts and get a due note. `/compact` and `/summarize` never do.
- Prompts Paseo or other plugins send without `metadata.automation` count as user prompts, unless they consist only of `<inserted-context>` blocks (paseo-continuity's continue message after compaction), which `isUserText` treats as automatic.
- Queued prompts (`delivery: "queue"`) get no note, because a steered note stored before them would be delivered alone; the next idle prompt carries it.
- Not run: paseo-continuity's compaction and handoff with both plugins under a live Paseo daemon, the freeform `patch` input (OpenAI custom tools), a `patch` call, a session moved to another directory, a prompt OpenCode rejects after the hook (its note would carry over, per agent-wallclock's reading of the source), and the hook overhead per tool call (one `session.get`, plus one per uncached ancestor, and an `agents.json` read).
