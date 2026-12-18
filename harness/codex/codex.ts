// Codex hook logic: records tool-call signals and adds the peer note to user prompts.
// Events: PostToolUse (signals), UserPromptSubmit (note). See docs/topics/harness-codex.md
// for the payload facts this relies on.

import { harnessProcess } from "../../server/proc.ts";
import { MAIN_INSTANCE } from "../../shared/model.ts";
import { patchTargets, shellTargets } from "../command.ts";
import { isUserText, noteForPrompt, pathArgs, recordToolCall } from "../core.ts";
import { isRecord, str } from "../stdin.ts";
import { compactionEpoch } from "./rollout.ts";

/** Codex reports shell calls (`exec_command`, also from code-mode cells) under this name. */
const SHELL_TOOL = "Bash";
const PATCH_TOOL = "apply_patch";

function toolPathsOf(
  toolName: string | undefined,
  toolInput: unknown,
): { targets: string[]; shellTargets: string[] } {
  const command = isRecord(toolInput) ? str(toolInput.command) : undefined;
  if (!command) return { targets: [], shellTargets: [] };
  if (toolName === PATCH_TOOL) return { targets: patchTargets(command), shellTargets: [] };
  if (toolName === SHELL_TOOL) return { targets: [], shellTargets: shellTargets(command) };
  return { targets: [], shellTargets: [] };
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
    const paths = toolPathsOf(str(input.tool_name), input.tool_input);
    recordToolCall({
      agentId,
      instance: subagent ?? MAIN_INSTANCE,
      harness: "codex",
      cwd: sessionCwd,
      toolCwd: str(input.cwd),
      targets: paths.targets,
      shellTargets: paths.shellTargets,
      reads: pathArgs(input.tool_input),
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
