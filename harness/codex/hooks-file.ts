import { type HookSpec, hookCommand } from "paseo-plugin-core/codex";
import { singleCommandWords } from "../command.ts";

export const peersHooks = {
  events: ["PostToolUse", "UserPromptSubmit"],
  runsScript: runsPeersHook,
} as const satisfies HookSpec;

/** Whether a shell command runs the installed hook script, whatever the quoting. */
export function runsPeersHook(command: string | undefined, scriptPath: string): boolean {
  if (command === undefined) return false;
  if (command === hookCommand(scriptPath)) return true;
  const words = singleCommandWords(command);
  if (words === undefined || words.length !== 2) return false;
  const [binary, target] = words;
  return (binary === "node" || binary?.endsWith("/node") === true) && target === scriptPath;
}
