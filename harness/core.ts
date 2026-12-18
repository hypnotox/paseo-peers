import { checkoutOf, type PathCheckoutCache, resolveAgainst } from "../server/checkout.ts";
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
  /**
   * Other paths the call named, such as a file it read. They do not put the
   * instance anywhere, but one in another checkout means the call did not work
   * where it started (a subagent reading a worktree by absolute path).
   */
  readonly reads?: readonly string[];
  readonly sessionId: string | null;
  readonly process: ProcessRef | null;
  readonly now: number;
  /** Memoizes path lookups in long-lived integrations. */
  readonly cache?: PathCheckoutCache;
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
    const checkouts = (paths: readonly string[]) => {
      const found = new Set<string>();
      for (const target of paths) {
        if (!target) continue;
        if (!call.cwd && !target.startsWith("/")) continue;
        const resolved = call.cwd ? resolveAgainst(call.cwd, target) : target;
        const checkout = checkoutOf(resolved, call.cache);
        if (checkout) found.add(checkout);
      }
      return found;
    };
    const targets = checkouts(call.targets);
    // A call aimed at another checkout (`cd ../wt && make`, an edit or read there) did not
    // work where it started.
    const elsewhere = [...targets, ...checkouts(call.reads ?? [])].some((c) => c !== here);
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

/** A peer note computed for a prompt, with delivery recorded only once `commit` runs. */
export interface PromptNote {
  readonly note: string | undefined;
  /** Saves what the agent was told (or that no note was due). Never throws. */
  commit(): void;
}

/**
 * Computes the peer note for a user prompt without saving delivery yet, for
 * integrations whose delivery step can fail (such as OpenCode's async synthetic
 * message). Call `commit()` once delivery succeeds, or right away when `note`
 * is undefined. Never throws.
 */
export function prepareNoteForPrompt(prompt: Prompt): PromptNote {
  try {
    const world = loadWorld(prompt.now);
    const current = prompt.cwd ? checkoutOf(prompt.cwd) : undefined;
    const view = peerView(world, prompt.agentId, current);
    const previous = readAnnounced(prompt.agentId, prompt.session);
    const { note, next } = announce(
      view,
      previous,
      prompt.session,
      prompt.epoch,
      prompt.now,
      world.agents !== undefined ? "full" : "without-tools",
    );
    const unchanged =
      previous !== undefined &&
      previous.session === next.session &&
      previous.epoch === next.epoch &&
      previous.key === next.key;
    return {
      note,
      commit: () => {
        if (unchanged) return;
        try {
          writeAnnounced(prompt.agentId, next);
        } catch (error) {
          console.error("paseo-peers: saving the peer announcement failed:", error);
        }
      },
    };
  } catch (error) {
    console.error("paseo-peers: building the peer note failed:", error);
    return { note: undefined, commit: () => {} };
  }
}

/** The peer note to attach to a user prompt, if any, saving what the agent was told. Never throws. */
export function noteForPrompt(prompt: Prompt): string | undefined {
  const prepared = prepareNoteForPrompt(prompt);
  prepared.commit();
  return prepared.note;
}

/**
 * Whether a prompt is a person's message. Not: slash commands (paseo-continuity's
 * `/compact`; a leading absolute path is still a message), harness task
 * notifications, and prompts made only of inserted-context blocks, such as
 * paseo-continuity's continue message after compaction.
 */
export function isUserText(text: string): boolean {
  const trimmed = text.trim();
  if (/^\/[^\s/]+(\s|$)/.test(trimmed)) return false;
  if (trimmed.startsWith("<task-notification>")) return false;
  const rest = trimmed.replace(/<inserted-context\b[^>]*>[\s\S]*?<\/inserted-context>/g, "").trim();
  return rest !== "" || trimmed === "";
}

const PATH_KEY =
  /^(file_?path|paths?|absolute_?path|search_?path|directory_?path|dir_?path|notebook_?path|target_?file|directory|dir|cwd|workdir)$/i;

/** String values (and string arrays) of a tool input's path-like keys, for `ToolCall.reads`. */
export function pathArgs(input: unknown): string[] {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return [];
  const paths: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (!PATH_KEY.test(key)) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === "string" && item !== "" && !/^[a-z][a-z0-9+.-]*:\/\//i.test(item)) {
        paths.push(item);
      }
    }
  }
  return paths;
}
