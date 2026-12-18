// OpenCode logic: maps sessions to Paseo agents, records tool-call signals and adds the peer note to user prompts.
// All OpenCode agents of a Paseo daemon share one `opencode serve`, so the plugin cannot read `PASEO_AGENT_ID`;
// it finds the agent whose snapshot `sessionId` is the calling session's root session, as Paseo's own bridge does.

import { CheckoutCache } from "../../server/checkout.ts";
import { isAlive, type ProcessRef } from "../../server/proc.ts";
import { readSnapshot } from "../../server/registry.ts";
import { MAIN_INSTANCE } from "../../shared/model.ts";
import { patchTargets, shellTargets } from "../command.ts";
import { isUserText, pathArgs, prepareNoteForPrompt, recordToolCall } from "../core.ts";
import { isRecord, str } from "../stdin.ts";
import type { ExecuteAfter, PluginContext, SessionInfo, SessionPrompt } from "./opencode.ts";

/** Tools whose `path` (`filePath` in OpenCode 1.x) names the file they write. */
const FILE_TOOLS = new Set(["edit", "write"]);
/** Subagents nest; a deeper chain is malformed. */
const MAX_DEPTH = 16;
/** Cap parent-chain cache size in a long-running shared OpenCode server. */
const MAX_PARENTS_CACHED = 1024;
/** Keys already promoted into `toolCwd` for `shell` calls, so `reads` never double-resolves them. */
const SHELL_READ_EXCLUDE = new Set(["workdir"]);

export interface OpenCodeToolPaths {
  readonly targets: string[];
  readonly shellTargets: string[];
  readonly toolCwd: string | undefined;
}

/** Paths a tool call wrote, or directories a shell command explicitly ran in; relative ones resolve against `toolCwd ?? session.location.directory`. */
export function toolPathsOf(tool: string, input: unknown): OpenCodeToolPaths {
  if (tool === "patch") {
    // Freeform tool calls (custom tools of OpenAI models) carry the patch as the whole input.
    const patch =
      typeof input === "string" ? input : isRecord(input) ? str(input.patchText) : undefined;
    return { targets: patch ? patchTargets(patch) : [], shellTargets: [], toolCwd: undefined };
  }
  if (!isRecord(input)) return { targets: [], shellTargets: [], toolCwd: undefined };
  if (FILE_TOOLS.has(tool)) {
    const file = str(input.path) ?? str(input.filePath);
    return { targets: file ? [file] : [], shellTargets: [], toolCwd: undefined };
  }
  if (tool !== "shell") return { targets: [], shellTargets: [], toolCwd: undefined };
  const workdir = str(input.workdir);
  const command = str(input.command);
  return {
    targets: [],
    shellTargets: command ? shellTargets(command) : [],
    toolCwd: workdir,
  };
}

/** The session's compaction marker: the id of the last completed compaction, which leads its context. */
export function compactionEpoch(messages: readonly unknown[]): string {
  let epoch = "0";
  for (const message of messages) {
    const completed =
      isRecord(message) && message.type === "compaction" && message.status === "completed";
    if (completed) epoch = str(message.id) ?? epoch;
  }
  return epoch;
}

function isRunning(session: SessionInfo): boolean {
  const { busy, idle } = session.time;
  return busy !== undefined && (idle === undefined || busy > idle);
}

/** The Paseo agent whose session is `sessionId`, from a snapshot whose daemon still runs. */
function agentOf(sessionId: string): string | undefined {
  const snapshot = readSnapshot();
  if (!snapshot?.daemon || !isAlive(snapshot.daemon)) return undefined;
  return snapshot.agents.find((agent) => agent.sessionId === sessionId)?.id;
}

export class OpenCodePeers {
  readonly #session: PluginContext["session"];
  readonly #process: ProcessRef | null;
  /** A session's parent never changes; bounded LRU for a long-running shared OpenCode server. */
  readonly #parents = new Map<string, string | null>();
  /** Short-TTL, bounded checkout lookups for the shared OpenCode server. */
  readonly #checkouts = new CheckoutCache();

  constructor(session: PluginContext["session"], process: ProcessRef | null) {
    this.#session = session;
    this.#process = process;
  }

  /** Records the checkouts a tool call touched, for the main session or a subagent's child session. */
  async afterTool(event: ExecuteAfter): Promise<void> {
    const session = await this.#session.get({ sessionID: event.sessionID });
    const root = await this.#rootOf(session);
    const agentId = agentOf(root);
    if (!agentId) return;
    const paths = toolPathsOf(event.tool, event.input);
    recordToolCall({
      agentId,
      instance: root === session.id ? MAIN_INSTANCE : session.id,
      harness: "opencode",
      cwd: session.location.directory,
      toolCwd: paths.toolCwd,
      targets: paths.targets,
      shellTargets: paths.shellTargets,
      reads: pathArgs(event.input, event.tool === "shell" ? SHELL_READ_EXCLUDE : undefined),
      sessionId: root,
      process: this.#process,
      now: Date.now(),
      cache: this.#checkouts,
    });
  }

  /**
   * Stores the peer note as a synthetic message right before a user prompt to an agent's idle main session; it
   * goes to the model in the same step as the prompt.
   */
  async onPrompt(event: SessionPrompt): Promise<void> {
    // A queued prompt waits behind running work; a steered note stored before it would be delivered alone.
    if (event.delivery === "queue" || event.metadata?.automation) return;
    if (!isUserText(str(event.prompt?.text) ?? "")) return;
    const session = await this.#session.get({ sessionID: event.sessionID });
    // Child sessions are subagents; a prompt into a running session is steered mid-turn.
    if (session.parentID !== undefined || isRunning(session)) return;
    // An unmapped session is no Paseo agent, or one the snapshot does not list yet: nothing is saved, so its next
    // prompt counts as its first.
    const agentId = agentOf(session.id);
    if (!agentId) return;
    const epoch = compactionEpoch(await this.#session.context({ sessionID: session.id }));
    const prepared = prepareNoteForPrompt({
      agentId,
      cwd: session.location.directory,
      session: session.id,
      epoch,
      now: Date.now(),
    });
    if (prepared.note) {
      await this.#session.synthetic({
        sessionID: session.id,
        text: prepared.note,
        metadata: { source: "paseo-peers" },
        delivery: "steer",
        resume: false,
      });
    }
    prepared.commit();
  }

  #rememberParent(sessionId: string, parentId: string | null): void {
    this.#parents.delete(sessionId);
    if (this.#parents.size >= MAX_PARENTS_CACHED) {
      const oldest = this.#parents.keys().next().value;
      if (oldest !== undefined) this.#parents.delete(oldest);
    }
    this.#parents.set(sessionId, parentId);
  }

  async #rootOf(session: SessionInfo): Promise<string> {
    this.#rememberParent(session.id, session.parentID ?? null);
    let current = session.id;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      let parent = this.#parents.get(current);
      if (parent === undefined) {
        parent = (await this.#session.get({ sessionID: current })).parentID ?? null;
        this.#rememberParent(current, parent);
      } else {
        this.#rememberParent(current, parent);
      }
      if (parent === null) return current;
      current = parent;
    }
    return current;
  }
}
