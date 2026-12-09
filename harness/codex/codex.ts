// Codex hook logic: records tool-call signals and adds the peer note to user prompts.
// Events: PostToolUse (signals), UserPromptSubmit (note). See docs/topics/harness-codex.md
// for the payload facts this relies on.

import path from "node:path";
import { harnessProcess } from "../../server/proc.ts";
import { MAIN_INSTANCE } from "../../shared/model.ts";
import { shellTargets } from "../command.ts";
import { isUserText, noteForPrompt, recordToolCall } from "../core.ts";
import { isRecord, str } from "../stdin.ts";
import { compactionEpoch } from "./rollout.ts";

/** Codex reports shell calls (`exec_command`, also from code-mode cells) under this name. */
const SHELL_TOOL = "Bash";
const PATCH_TOOL = "apply_patch";

/** The `apply_patch` headers that name a file the patch writes. */
const PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/;

/** The files an `apply_patch` patch adds, updates, deletes or moves to. */
export function patchTargets(patch: string): string[] {
  return patch.split(/\r?\n/).flatMap((line) => {
    const file = PATCH_HEADER.exec(line)?.[1]?.trim();
    return file ? [file] : [];
  });
}

/** Paths a tool call wrote or ran a command in, relative ones still relative to `toolCwd`. */
function toolTargets(toolName: string | undefined, toolInput: unknown): string[] {
  const command = isRecord(toolInput) ? str(toolInput.command) : undefined;
  if (!command) return [];
  if (toolName === PATCH_TOOL) return patchTargets(command);
  if (toolName === SHELL_TOOL) return shellTargets(command);
  return [];
}

export interface HookContext {
  readonly agentId: string;
  readonly now: number;
  /**
   * The hook process's own directory. Codex starts hooks in the session's
   * directory, while the input's `cwd` of a shell call is the command's `workdir`.
   */
  readonly sessionCwd: string;
}

export function handle(input: unknown, context: HookContext): Record<string, unknown> | undefined {
  if (!isRecord(input)) return undefined;
  const { agentId, now, sessionCwd } = context;
  const event = str(input.hook_event_name);
  const sessionId = str(input.session_id) ?? null;
  const subagent = str(input.agent_id);

  if (event === "PostToolUse") {
    const toolCwd = str(input.cwd) ?? sessionCwd;
    const targets = toolTargets(str(input.tool_name), input.tool_input).map((target) =>
      path.resolve(toolCwd, target),
    );
    // A tool cwd other than the session's is a command's explicit `workdir`.
    if (path.resolve(toolCwd) !== path.resolve(sessionCwd)) targets.push(toolCwd);
    recordToolCall({
      agentId,
      instance: subagent ?? MAIN_INSTANCE,
      harness: "codex",
      cwd: sessionCwd,
      targets,
      sessionId,
      process: harnessProcess(agentId) ?? null,
      now,
    });
    return undefined;
  }

  if (event === "UserPromptSubmit" && !subagent && sessionId) {
    if (!isUserText(str(input.prompt) ?? "")) return undefined;
    const note = noteForPrompt({
      agentId,
      cwd: str(input.cwd) ?? sessionCwd,
      session: sessionId,
      epoch: compactionEpoch(str(input.transcript_path)),
      now,
    });
    if (!note) return undefined;
    return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: note } };
  }
  return undefined;
}
