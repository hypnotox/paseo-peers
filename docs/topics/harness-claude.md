---
type: Project Topic
title: Claude Code integration
description: How the Claude Code command hooks record signals and add the peer note, what was verified on Claude Code 2.1.340, and the gaps; read before changing harness/claude/ or the Claude plugin manifests.
paths:
  - "harness/claude/**"
  - "hooks/**"
  - ".claude-plugin/**"
---

# Claude Code integration

The repository root is the Claude Code plugin (`.claude-plugin/`, `hooks/hooks.json`). All events run `node dist/claude-hook.mjs` (`harness/claude/hook.ts` → `claude.ts`), which does nothing without `PASEO_AGENT_ID`.

| Event | Mode | Effect |
|---|---|---|
| `PostToolUse`, `PostToolUseFailure` | `async: true` (never delays a call) | Signal for instance `main`, or `agent_id` in a subagent; targets: `file_path`/`notebook_path` of `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, and `shellTargets` of `Bash` commands. |
| `UserPromptSubmit` | sync | Note as `additionalContext` for main-session prompts that pass the [shared prompt filter](peer-model.md#recognizing-user-prompts). Session = `session_id`, epoch fixed. |
| `SessionStart` (`compact`, `clear`) | sync | Deletes the announcement, so the next prompt counts as the first. |

Command hooks rather than an in-process mod: mods reach files only through `$.fs`, and under managed settings or a Team/Enterprise login `classic.*` mod hooks are skipped.

## Verified (Claude Code 2.1.340, `claude -p --plugin-dir`, throwaway state dir and repos, 2026-12-09)

- First prompt with a fake peer's fresh signal in the repo got the note (quoted by the model); the next prompt in the resumed session got none.
- A subagent's `Write` into a second repo and its `cd <repo> && git status` recorded `target` signals under its `agent_id`, and no `cwd` signal for the root; the parent's `Agent` call recorded a root `cwd` signal when it returned.
- `cd` outside the project does not persist between Bash calls, and hook `cwd` stays at the project.
- After `/compact`, the announcement was gone and the next prompt carried the note again.
- The harness process found by the ancestor walk is the `claude` process.

## Gaps

- Background-task notifications reach `UserPromptSubmit` only as texts starting with `<task-notification>` (filtered); other automatic prompt kinds were not checked.
- A subagent running a plain command in the root (no `cd`) records a root `cwd` signal, as does its parent's `Agent` call when it returns.
