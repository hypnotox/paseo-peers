---
type: Project Topic
title: Antigravity integration
description: How the Antigravity (agy) command hooks record signals and add the peer note, how they tell a person's prompt from automatic turns, the payload facts verified on agy 1.5.27, and the gaps; read before changing harness/antigravity/ or the agy plugin manifests.
paths: ["harness/antigravity/**", "plugin.json", "hooks.json"]
---

# Antigravity integration

The repository root is the agy plugin (`plugin.json`, root `hooks.json`). Both events run `node ./dist/antigravity-hook.mjs` (`harness/antigravity/hook.ts` → `antigravity.ts`, transcript reading in `transcript.ts`). agy runs plugin hooks in the plugin directory, so the command is relative. The hook always prints a JSON object (`{}` when it has nothing to add) and does nothing without `PASEO_AGENT_ID`.

| Event | Effect |
|---|---|
| `PostToolUse` (matcher `*`) | Signal for instance `main`, or the subagent's `conversationId`; write targets: `Path` of `write_file` and `edit_file`, `toolCwd`: `Cwd` of `run_workflow`, `shellTargets`: `run_command`'s `CommandLine`. Session = `rootConversationId`. |
| `PreInvocation` | On a person's prompt to the main conversation: the note as `{"injectSteps":[{"systemMessage":{"systemMessage": note}}]}`; session = `conversationId`, epoch = number of `CHECKPOINT` steps in the transcript. |

Packaging rules:

- **Never register `PreToolUse`:** it must return a permission `decision`, and `{}` denies every tool call.
- **Exact output shape:** agy parses hook output strictly; an unknown key anywhere drops the whole output.
- **No root `.agents/hooks.json`:** agy would load it as workspace configuration for anyone who opens this repository.
- `agy plugin validate .` warns that `AGENTS.md` and `hooks/hooks.json` are never loaded; both belong to other harnesses and the warnings are expected.

## Telling a person's prompt from automatic turns

`PreInvocation` fires before every model call. The hook reads the transcript only when `invocationNum` is `0` (a turn's first call) and `conversationId` equals `rootConversationId` (not a subagent). It then scans at most the newest 50 steps from the end of the transcript:

- It skips steps that are not the model's (`source` other than `MODEL`), such as steps other hooks injected into the same call (`SYSTEM_SDK`).
- It stops at the first `MODEL` step: background-task and subagent wake-ups write their `SYSTEM` step only after the call's hooks ran, so the model spoke last.
- A `USER_INPUT` step with source `USER_EXPLICIT` is a person's prompt. agy wraps its text in `<USER_REQUEST>`. Text starting with `/` is a slash command and gets no note (`isUserText`).

The compaction epoch needs the whole file. `checkpointCount` streams it in 64 KiB blocks (`harness/jsonl.ts`) and JSON-parses only lines containing `"CHECKPOINT"`, counting top-level `type === "CHECKPOINT"` steps so quoted strings and nested objects never match. agy has no compaction hook.

## Payload facts (agy 1.5.27)

Established on 2026-12-09 with a logging hook under Paseo 0.20.3 (ACP, probe agent) and in headless runs (`agy -p`, `--input-format stream-json`) in a throwaway project whose `.agents/hooks.json` ran the hooks.

- **Common fields:** every payload has `conversationId`, `rootConversationId`, `cwd`, `transcriptPath` (`…/logs/transcript_full.jsonl`), `workspacePaths` and `hookEventName`. `PostToolUse` adds `toolCall` (`{ id, name, args }`), `stepIdx` and `error`; `PreInvocation` adds `invocationNum` and `initialNumSteps`.
- **Subagents:** hooks fire for subagent tool calls and model calls. A subagent's `conversationId` is its own and `rootConversationId` is the main conversation's; there is no parent field. Its turns start at `invocationNum: 0` too.
- **Process:** hooks inherit `PASEO_AGENT_ID`, including in subagents, and their parent is the `agy` process (`agy acp` under Paseo), which `harnessProcess` finds.
- **Tools that write or move:** `write_file` (`Path`, `Content`, `Overwrite`, `Append`) and `edit_file` (`Path` with `Target`/`Replacement`, or `Edits: [{ Target, Replacement }]`) take absolute paths in practice. `run_command` (`CommandLine`, `WaitMsBeforeAsync`, `IsDaemon`, `NotificationTimeoutSeconds`) has no working-directory argument. `run_workflow` has `Cwd`; this comes from the model's own tool list and was not exercised.
- **Not CLI tools:** `replace_file_content`, `multi_replace_file_content` and `write_to_file` appear in the agy binary's prompts but are not offered to the CLI's model, so the hook ignores them.
- **`/compact`:** sent over ACP (paseo-continuity) or as a stream-json message, it becomes a `USER_EXPLICIT` `USER_INPUT` step reading `<USER_REQUEST>\n/compact …`, visible at that turn's `invocationNum: 0`; the `CHECKPOINT` step follows after the hooks ran.
- **Overhead:** about 21 ms per hook run against 13 ms for bare `node`; counting `CHECKPOINT` steps in a 4 MB transcript took 2 ms.

## Verified

Verified on 2026-12-09 with agy 1.5.27 headless in a throwaway git project with `.agents/hooks.json` pointing at the bundle. Paseo was simulated with a fake `PASEO_AGENT_ID`, a throwaway `PASEO_PEERS_STATE_DIR`, and a hand-written `agents.json` whose `daemon` was a live process. A fake peer had a fresh signal in the same checkout.

- The first prompt got the note, and the model quoted it. A second prompt in the resumed conversation, with an unchanged peer set, got none.
- `run_command` wrote a `cwd` signal for `main`, `write_file` a `target` signal, and a subagent's `run_command` a `cwd` signal under its conversation id.
- A peer joined while a subagent and a background command ran. The subagent's wake-up and the background completion got no note, and the next prompt announced the new peer.
- `/compact` sent as a stream-json message got no note and added a `CHECKPOINT` step. The next prompt got the note again with epoch `1`.

## Gaps

- **Not run inside Paseo:** the bundle was not run under a real Paseo daemon (ACP) with the Paseo plugin publishing `agents.json`. The payload shapes and the `/compact` transcript shape under ACP come from probes and from paseo-continuity transcripts.
- **Background completions with a changed peer set:** a background completion that arrives while the model is still busy continues the running turn (`invocationNum` above 0), as it did in the run where a peer joined. A completion that started its own turn (`invocationNum: 0`) got no note, but only in a run with an unchanged peer set.
- **Untried automatic sources:** `schedule` timer wake-ups and `USER_IMPLICIT` prompts were not tried. A turn whose previous model call wrote no `MODEL` step would expose an older prompt; the stored announcement keeps that from repeating an unchanged note.
- **Messages Paseo sends as the user:** a prompt another plugin sends through Paseo is a `USER_EXPLICIT` step and gets the note like a person's prompt, unless it consists only of `<inserted-context>` blocks (paseo-continuity's continue message after compaction), which `isUserText` treats as automatic.
- **Antigravity IDE:** hooks are reported not to fire there; only the CLI is covered.
