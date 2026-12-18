// omp in-process extension: records tool-call signals and adds the peer note to user prompts.
// docs/topics/harness-omp.md records the event choices and their evidence.

import { CheckoutCache, resolveAgainst } from "../../server/checkout.ts";
import { refOf } from "../../server/proc.ts";
import { MAIN_INSTANCE } from "../../shared/model.ts";
import { shellTargets } from "../command.ts";
import { isUserText, noteForPrompt, pathArgs, recordToolCall } from "../core.ts";
import { isRecord, str } from "../stdin.ts";
import type { OmpContext, OmpExtensionAPI, SessionEntry, ToolResultEvent } from "./omp.ts";

const MESSAGE_TYPE = "paseo-peers";

/** `local://`, `skill://` and other omp URLs name no file in a checkout. */
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;

function pathsOf(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values
    .map(str)
    .filter((path): path is string => path !== undefined && !URL_LIKE.test(path));
}

export interface OmpToolPaths {
  readonly targets: string[];
  readonly shellTargets: string[];
  readonly toolCwd: string | undefined;
}

/**
 * The paths a call wrote and the directories a command ran in: `edit` and `write`
 * name theirs in `path` (`paths` for a hashline edit of several files); omp's bash
 * takes no directory argument but records the directory of a hoisted leading
 * `cd <dir> &&` as `details.cwd`, and the command text may `cd` or `git -C` further.
 */
export function targetsOf(event: ToolResultEvent): OmpToolPaths {
  if (!isRecord(event) || !isRecord(event.input)) {
    return { targets: [], shellTargets: [], toolCwd: undefined };
  }
  const { toolName, input } = event;
  if (toolName === "edit" || toolName === "write") {
    return {
      targets: [...pathsOf(input.path), ...pathsOf(input.paths)],
      shellTargets: [],
      toolCwd: undefined,
    };
  }
  if (toolName !== "bash") return { targets: [], shellTargets: [], toolCwd: undefined };
  const ranIn = isRecord(event.details) ? pathsOf(event.details.cwd)[0] : undefined;
  const command = str(input.command);
  return {
    targets: [],
    shellTargets: command ? shellTargets(command) : [],
    toolCwd: ranIn,
  };
}

/**
 * The session's compaction marker: the newest compaction or `/clear` boundary on
 * the current branch. Either replaces what the model saw, earlier notes included.
 */
export function epochOf(branch: readonly SessionEntry[]): string {
  return (
    branch.findLast((entry) => entry.type === "compaction" || entry.type === "reset_boundary")
      ?.id ?? "0"
  );
}

/** Wires the integration for one Paseo agent; `now` is injectable for tests. */
export function register(pi: OmpExtensionAPI, agentId: string, now: () => number): void {
  // omp imports this module once and rebinds it to every subagent session, so nothing here
  // is per session: each event carries its session in `ctx`. Path lookups use a short-TTL cache.
  const cache = new CheckoutCache();
  // In-process: omp's own process is the harness process.
  const ompProcess = refOf(process.pid) ?? null;

  pi.on("tool_result", (event, ctx) => {
    try {
      if (!isRecord(ctx) || !isRecord(ctx.agent)) return undefined;
      const cwd = str(ctx.cwd);
      const paths = targetsOf(event);
      // omp hoists a leading `cd` into `details.cwd` while keeping the original `input.command`,
      // so relative `shellTargets` in `command` are relative to `ctx.cwd`, not `details.cwd`.
      const resolvedShell = cwd
        ? paths.shellTargets.map((target) => resolveAgainst(cwd, target))
        : paths.shellTargets;
      // Nested calls (tool commands inside bash, tools an eval cell calls) are recorded too:
      // their own paths are not in the outer call's arguments.
      recordToolCall({
        agentId,
        instance: ctx.agent.kind === "main" ? MAIN_INSTANCE : (str(ctx.agent.id) ?? MAIN_INSTANCE),
        harness: "omp",
        cwd,
        toolCwd: paths.toolCwd,
        targets: paths.targets,
        shellTargets: resolvedShell,
        reads: isRecord(event) ? pathArgs(event.input) : [],
        sessionId: sessionIdOf(ctx),
        process: ompProcess,
        now: now(),
        cache,
      });
    } catch (error) {
      console.error("paseo-peers: handling an omp tool result failed:", error);
    }
    return undefined;
  });

  pi.on("before_agent_start", (event, ctx) => {
    try {
      // omp fires `prompt` only for user-authored input (typed, RPC, SDK, and steered or
      // queued user messages); `revive` restarts a parked subagent. Subagent prompts come
      // from their parent agent.
      if (!isRecord(event) || !isRecord(ctx) || !isRecord(ctx.agent)) return undefined;
      if (event.reason !== "prompt" || ctx.agent.kind !== "main") return undefined;
      if (!isUserText(str(event.prompt) ?? "")) return undefined;
      const session = sessionIdOf(ctx);
      if (!session) return undefined;
      let epoch: string;
      try {
        epoch = epochOf(ctx.sessionManager.getBranch());
      } catch (error) {
        console.error("paseo-peers: reading the omp session failed:", error);
        return undefined;
      }
      const note = noteForPrompt({ agentId, cwd: str(ctx.cwd), session, epoch, now: now() });
      // Hidden (`display: false`): Paseo shows no row for it and never maps it to a user message.
      return note
        ? { message: { customType: MESSAGE_TYPE, content: note, display: false } }
        : undefined;
    } catch (error) {
      console.error("paseo-peers: handling an omp prompt failed:", error);
      return undefined;
    }
  });
}

function sessionIdOf(ctx: OmpContext): string | null {
  try {
    return ctx.sessionManager.getSessionId() || null;
  } catch {
    return null;
  }
}

export default function paseoPeers(pi: OmpExtensionAPI): void {
  const agentId = process.env.PASEO_AGENT_ID;
  if (!agentId) return;
  register(pi, agentId, Date.now);
}
