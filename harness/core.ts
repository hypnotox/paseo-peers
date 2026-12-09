import { checkoutOf, resolveAgainst } from "../server/checkout.ts";
import type { ProcessRef } from "../server/proc.ts";
import { readAnnounced, writeAnnounced, writeSignal } from "../server/registry.ts";
import { loadWorld } from "../server/world.ts";
import { peerView } from "../shared/model.ts";
import { announce } from "../shared/note.ts";

/** What one tool call shows about where an instance works. */
export interface ToolCall {
  readonly agentId: string;
  /** `main`, or the subagent's own id. */
  readonly instance: string;
  readonly harness: string;
  /** The directory the instance runs in, if the harness reports one. */
  readonly cwd: string | undefined;
  /** Paths the call wrote, or a directory a command explicitly ran in; relative ones resolve against `cwd`. */
  readonly targets: readonly string[];
  readonly sessionId: string | null;
  readonly process: ProcessRef | null;
  readonly now: number;
  /** Memoizes path lookups in long-lived integrations. */
  readonly cache?: Map<string, string | undefined>;
}

/** Records the checkouts a tool call touched. Never throws. */
export function recordToolCall(call: ToolCall): void {
  try {
    const base = {
      agentId: call.agentId,
      instance: call.instance,
      harness: call.harness,
      at: call.now,
      process: call.process,
      sessionId: call.sessionId,
    };
    const here = call.cwd ? checkoutOf(call.cwd, call.cache) : undefined;
    const targets = new Set<string>();
    for (const target of call.targets) {
      if (!target) continue;
      if (!call.cwd && !target.startsWith("/")) continue;
      const checkout = checkoutOf(call.cwd ? resolveAgainst(call.cwd, target) : target, call.cache);
      if (checkout) targets.add(checkout);
    }
    // A call aimed at another checkout (`cd ../wt && make`, an edit there) did not work where it started.
    const elsewhere = [...targets].some((checkout) => checkout !== here);
    if (here && !elsewhere) writeSignal({ ...base, checkout: here, kind: "cwd" });
    for (const checkout of targets) writeSignal({ ...base, checkout, kind: "target" });
  } catch (error) {
    console.error("paseo-peers: recording a tool call failed:", error);
  }
}

/** A user-sent prompt to an agent's main session. */
export interface Prompt {
  readonly agentId: string;
  /** Where the main session is right now. */
  readonly cwd: string | undefined;
  /** The harness session; a new one is told again from scratch. */
  readonly session: string;
  /** The session's compaction marker; a change means the agent forgot earlier notes. */
  readonly epoch: string;
  readonly now: number;
}

/** The peer note to attach to a user prompt, if any, saving what the agent was told. Never throws. */
export function noteForPrompt(prompt: Prompt): string | undefined {
  try {
    const world = loadWorld(prompt.now);
    const current = prompt.cwd ? checkoutOf(prompt.cwd) : undefined;
    const view = peerView(world, prompt.agentId, current);
    const { note, next } = announce(
      view,
      readAnnounced(prompt.agentId),
      prompt.session,
      prompt.epoch,
      prompt.now,
    );
    writeAnnounced(prompt.agentId, next);
    return note;
  } catch (error) {
    console.error("paseo-peers: building the peer note failed:", error);
    return undefined;
  }
}

/** Slash commands (such as paseo-continuity's `/compact`) and harness notifications are not user messages. */
export function isUserText(text: string): boolean {
  const trimmed = text.trimStart();
  return !trimmed.startsWith("/") && !trimmed.startsWith("<task-notification>");
}
