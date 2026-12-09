// Antigravity (agy) hook logic: records tool-call signals and adds the peer note to user prompts.
// Events: PostToolUse (signals, main conversation and subagents), PreInvocation (note).
// agy parses hook output strictly: anything but the documented keys drops the whole output.

import { harnessProcess } from "../../server/proc.ts";
import { MAIN_INSTANCE } from "../../shared/model.ts";
import { shellTargets } from "../command.ts";
import { isUserText, noteForPrompt, pathArgs, recordToolCall } from "../core.ts";
import { isRecord, str } from "../stdin.ts";
import { checkpointCount, newestSteps, personPrompt, requestText } from "./transcript.ts";

/** What the hook prints; `{}` changes nothing. */
export type HookOutput =
  | Record<string, never>
  | { injectSteps: [{ systemMessage: { systemMessage: string } }] };

const NOTHING: HookOutput = {};

/** Tool arguments that name a file the tool writes or a directory it runs in (agy 1.5.27). */
const TARGET_KEYS: Readonly<Record<string, readonly string[]>> = {
  write_file: ["Path"],
  edit_file: ["Path"],
  run_workflow: ["Cwd"],
};

function targetsOf(toolCall: unknown): string[] {
  if (!isRecord(toolCall) || !isRecord(toolCall.args)) return [];
  const name = str(toolCall.name);
  const args = toolCall.args;
  if (name === "run_command") {
    // run_command has no working-directory argument; a `cd X && …` is the only trace of elsewhere.
    const command = str(args.CommandLine);
    return command ? shellTargets(command) : [];
  }
  const keys = name ? TARGET_KEYS[name] : undefined;
  return (keys ?? []).map((key) => str(args[key])).filter((value) => value !== undefined);
}

/** The note for a turn's first model call when a person sent its prompt; undefined otherwise. */
function promptNote(
  agentId: string,
  conversationId: string,
  cwd: string | undefined,
  transcript: string,
  now: number,
): string | undefined {
  let epoch: number;
  try {
    const content = personPrompt(newestSteps(transcript));
    if (content === undefined || !isUserText(requestText(content))) return undefined;
    epoch = checkpointCount(transcript);
  } catch {
    // An unreadable transcript cannot show a person's prompt.
    return undefined;
  }
  return noteForPrompt({ agentId, cwd, session: conversationId, epoch: String(epoch), now });
}

export function handle(input: unknown, agentId: string, now: number): HookOutput {
  if (!isRecord(input)) return NOTHING;
  const event = str(input.hookEventName);
  const conversationId = str(input.conversationId);
  const root = str(input.rootConversationId) ?? conversationId;
  // A subagent has its own conversation; rootConversationId names the main one.
  const subagent =
    conversationId !== undefined && conversationId !== root ? conversationId : undefined;
  const cwd = str(input.cwd);

  if (event === "PostToolUse") {
    recordToolCall({
      agentId,
      instance: subagent ?? MAIN_INSTANCE,
      harness: "antigravity",
      cwd,
      targets: targetsOf(input.toolCall),
      reads: isRecord(input.toolCall) ? pathArgs(input.toolCall.args) : [],
      sessionId: root ?? null,
      process: harnessProcess(agentId) ?? null,
      now,
    });
    return NOTHING;
  }

  // PreInvocation fires before every model call; only a turn's first call (0) can carry a prompt.
  if (event !== "PreInvocation" || subagent || input.invocationNum !== 0) return NOTHING;
  const transcript = str(input.transcriptPath);
  if (!conversationId || !transcript) return NOTHING;
  const note = promptNote(agentId, conversationId, cwd, transcript, now);
  if (!note) return NOTHING;
  return { injectSteps: [{ systemMessage: { systemMessage: note } }] };
}
