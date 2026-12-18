---
type: Project Topic
title: omp integration
description: How the omp (oh-my-pi) extension records signals and adds the peer note, how omp stores the note and Paseo shows it, what was verified on omp 19.4.9, and the gaps; read before changing harness/omp/.
paths:
  - "harness/omp/**"
---

# omp integration

`dist/omp-extension.mjs` (`harness/omp/extension.ts`, declared in `package.json` `omp.extensions`) is an in-process omp extension: a default export that receives omp's `ExtensionAPI`. It registers nothing without `PASEO_AGENT_ID`, which Paseo 0.20.3 sets in the environment of the omp process it runs per agent. `harness/omp/omp.ts` declares the slice of omp's API it uses, so the bundle has no omp dependency.

omp imports the module once and rebinds it to every subagent session. The extension keeps no per-session state: each event's `ctx` names its session and agent. Checkout lookups use a bounded, short-TTL (30 s) cache, and both event handlers catch errors so malformed events never fail omp.

| Event | Effect |
|---|---|
| `tool_result` | Signal for instance `main` when `ctx.agent.kind` is `main`, else the subagent's `ctx.agent.id`; cwd = `ctx.cwd`; session = `ctx.sessionManager.getSessionId()`; process = omp's own (`process.pid`). Nested calls (`parentToolCallId`) are recorded too, because their paths are not in the outer call's arguments. |
| `before_agent_start` | For `reason: "prompt"` in the main session, unless `isUserText` rejects the text: the note as `{ message: { customType: "paseo-peers", content, display: false } }`. Epoch = id of the newest `compaction` or `reset_boundary` entry on `getBranch()`, else `"0"`. |

Targets:

- `edit` and `write`: `input.path`; a hashline `edit` of several files has `input.paths` instead (omp derives both from the patch headers before emitting the event). Paths with a URL scheme (`local://`, `skill://`) are skipped.
- `bash`: omp's bash has no directory argument. It hoists a leading `cd <dir> &&` (or `cd <dir>;` onto an existing directory) into the directory it runs in and reports that as `details.cwd` while leaving `input.command` intact. The integration passes `details.cwd` as `toolCwd` and resolves `shellTargets` of `input.command` against `ctx.cwd`, so a hoisted `cd` staying inside the session's checkout records only `cwd`.

## How omp delivers the note (omp 19.4.9 source)

- `before_agent_start` with `reason: "prompt"` fires only for user-authored input: a direct prompt (typed, RPC, SDK, `-p`), a user-authored wake, and queued user batches (steer and follow-up) when they are delivered. Agent-attributed messages (such as background-job completions) start turns without it; `reason: "revive"` restarts a parked subagent and its result is discarded.
- `event.prompt` is already expanded: prompt templates and `/skill:` invocations arrive as their expansion, so only text still starting with `/` is skipped. Paseo runs `/compact` as an RPC `compact` call, with no prompt.
- omp stores the returned message as a top-level `custom_message` entry right after the user message (`display: false`, `attribution: "user"`) and sends it to the model with the prompt.

## Paseo timeline (Paseo 0.20.3 source, `providers/omp/agent.js`, `history.js`, `message-history.js`)

A `custom` message with `display: false` maps to nothing, live (`message_end`) or on history replay. It never becomes a `user_message`. Paseo's `lastUserMessageAt`, which paseo-continuity's after-turn compaction and handoff use to detect steered input, is therefore unchanged by the note. Paseo's own omp integration extension also handles `before_agent_start`, returning only `systemPrompt`; omp combines both results.

## Verified (omp 19.4.9, 2026-12-09)

Method: `omp -p --no-extensions -e dist/omp-extension.mjs --session-dir <tmp> --resume <id>`, model `venice/claude-haiku-5-5`, `PASEO_AGENT_ID` and `PASEO_PEERS_STATE_DIR` set by hand, throwaway git repos, and a hand-written `agents.json` whose `daemon` was a live process. No Paseo agent was involved.

- `bash ls` recorded a `cwd` signal for `main`. `write` into the repo recorded a `target` signal there; `edit` of `../other/x.txt` recorded a `target` signal for the other repo. All carried omp's PID and the session id.
- With a fake peer's fresh signal in the repo, the first prompt got the note, which the model quoted. Resumed prompts in the same session got none.
- A `task` subagent's bash call recorded a signal under its own id (a generated name such as `RulingButterfly`) and its own session id; the subagent's session file had no note.
- `/compact` in print mode wrote a `compaction` entry and no note; the next prompt got the note again with the compaction id as epoch.
- Replaying the session file through Paseo 0.20.3's `streamOmpHistory` gave one `user_message` per prompt and no row for the stored notes.

## Gaps

- **Steered messages:** a user message steered into a running turn fires `before_agent_start` and can carry the note mid-run. Not run live.
- **Paseo live:** the timeline mapping and coexistence with paseo-continuity's compaction and handoff come from Paseo source and a history replay, not a run under Paseo.
- **Advisors:** an advisor's tool calls arrive with `kind: "sub"` and id `advisor`, so they record under instance `advisor`.
- **Extension prompts:** ordinary text another extension sends with `sendUserMessage` counts as user input if it passes the [shared prompt filter](peer-model.md#recognizing-user-prompts).
- **Unrecorded writes:** `ast_edit`, files written from eval cells without a tool call, and bash commands that write elsewhere without `cd` or `git -C` leave no `target` signal.
- **Checkout cache:** checkout lookups are cached for 30 s (`CheckoutCache`), so a newly initialized checkout (`git init`) takes up to 30 s to be noticed.
- The interactive TUI and RPC mode were not run.
