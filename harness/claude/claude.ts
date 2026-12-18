// Claude Code hook logic: records tool-call signals and adds the peer note to user prompts.
// Events: PostToolUse / PostToolUseFailure (signals), UserPromptSubmit (note),
// SessionStart with source compact or clear (the agent forgets earlier notes).

import { harnessProcess } from "../../server/proc.ts";
import { forgetAnnounced } from "../../server/registry.ts";
import { MAIN_INSTANCE } from "../../shared/model.ts";
import { shellTargets } from "../command.ts";
import { isUserText, noteForPrompt, pathArgs, recordToolCall } from "../core.ts";
import { isRecord, str } from "../stdin.ts";

/** Tool inputs that name a file the tool writes. */
const TARGET_KEYS = ["file_path", "notebook_path"] as const;
const WRITING_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

function toolPathsOf(
  toolName: string | undefined,
  input: unknown,
): { targets: string[]; shellTargets: string[] } {
  if (!toolName || !isRecord(input)) return { targets: [], shellTargets: [] };
  if (toolName === "Bash") {
    return { targets: [], shellTargets: shellTargets(str(input.command) ?? "") };
  }
  if (!WRITING_TOOLS.has(toolName)) return { targets: [], shellTargets: [] };
  return {
    targets: TARGET_KEYS.map((key) => str(input[key])).filter((value) => value !== undefined),
    shellTargets: [],
  };
}

export function handle(
  input: unknown,
  agentId: string,
  now: number,
): Record<string, unknown> | undefined {
  if (!isRecord(input)) return undefined;
  const event = str(input.hook_event_name);
  const cwd = str(input.cwd);
  const sessionId = str(input.session_id) ?? null;
  const subagent = str(input.agent_id);

  if (event === "PostToolUse" || event === "PostToolUseFailure") {
    const paths = toolPathsOf(str(input.tool_name), input.tool_input);
    recordToolCall({
      agentId,
      instance: subagent ?? MAIN_INSTANCE,
      harness: "claude",
      cwd,
      targets: paths.targets,
      shellTargets: paths.shellTargets,
      reads: pathArgs(input.tool_input),
      sessionId,
      process: harnessProcess(agentId) ?? null,
      now,
    });
    return undefined;
  }

  if (event === "SessionStart" && !subagent) {
    const source = str(input.source);
    // After compaction or /clear the agent no longer holds the earlier note.
    if (source === "compact" || source === "clear") {
      if (sessionId) forgetAnnounced(agentId, sessionId);
    }
    return undefined;
  }

  if (event === "UserPromptSubmit" && !subagent && sessionId) {
    if (!isUserText(str(input.prompt) ?? "")) return undefined;
    const note = noteForPrompt({ agentId, cwd, session: sessionId, epoch: "0", now });
    if (!note) return undefined;
    return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: note } };
  }
  return undefined;
}
