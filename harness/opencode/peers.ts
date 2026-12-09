// OpenCode logic: maps sessions to Paseo agents, records tool-call signals and adds the peer note to user prompts.
// All OpenCode agents of a Paseo daemon share one `opencode serve`, so the plugin cannot read `PASEO_AGENT_ID`;
// it finds the agent whose snapshot `sessionId` is the calling session's root session, as Paseo's own bridge does.

import path from "node:path";
import { isAlive, type ProcessRef } from "../../server/proc.ts";
import { readSnapshot } from "../../server/registry.ts";
import { MAIN_INSTANCE } from "../../shared/model.ts";
import { shellTargets } from "../command.ts";
import { isUserText, noteForPrompt, recordToolCall } from "../core.ts";
import { isRecord, str } from "../stdin.ts";
import type { ExecuteAfter, PluginContext, SessionInfo, SessionPrompt } from "./opencode.ts";

/** Tools whose `path` (`filePath` in OpenCode 1.x) names the file they write. */
const FILE_TOOLS = new Set(["edit", "write"]);
/** The `patch` tool's file headers, as in Codex's `apply_patch`. */
const PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/;
/** Subagents nest; a deeper chain is malformed. */
const MAX_DEPTH = 16;

function patchPaths(patch: string): string[] {
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const file = PATCH_HEADER.exec(line.trim())?.[1]?.trim();
    if (file) paths.push(file);
  }
  return paths;
}

/** Paths a tool call wrote, or directories a shell command explicitly ran in; relative ones are relative to the session's directory. */
export function targetsOf(tool: string, input: unknown): string[] {
  if (tool === "patch") {
    // Freeform tool calls (custom tools of OpenAI models) carry the patch as the whole input.
    const patch =
      typeof input === "string" ? input : isRecord(input) ? str(input.patchText) : undefined;
    return patch ? patchPaths(patch) : [];
  }
  if (!isRecord(input)) return [];
  if (FILE_TOOLS.has(tool)) {
    const file = str(input.path) ?? str(input.filePath);
    return file ? [file] : [];
  }
  if (tool !== "shell") return [];
  const workdir = str(input.workdir);
  const command = str(input.command);
  // `cd` and `git -C` arguments are relative to the directory the command starts in.
  const inner = (command ? shellTargets(command) : []).map((target) =>
    workdir && !path.isAbsolute(target) ? path.join(workdir, target) : target,
  );
  return workdir ? [workdir, ...inner] : inner;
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
  /** A session's parent never changes, so the chain is looked up once per session. */
  readonly #parents = new Map<string, string | null>();
  /** Checkout lookups by directory; the plugin lives as long as the OpenCode server. */
  readonly #checkouts = new Map<string, string | undefined>();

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
    recordToolCall({
      agentId,
      instance: root === session.id ? MAIN_INSTANCE : session.id,
      harness: "opencode",
      cwd: session.location.directory,
      targets: targetsOf(event.tool, event.input),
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
    if (event.delivery === "queue" || event.metadata?.automation !== undefined) return;
    if (!isUserText(str(event.prompt?.text) ?? "")) return;
    const session = await this.#session.get({ sessionID: event.sessionID });
    // Child sessions are subagents; a prompt into a running session is steered mid-turn.
    if (session.parentID !== undefined || isRunning(session)) return;
    // An unmapped session is no Paseo agent, or one the snapshot does not list yet: nothing is saved, so its next
    // prompt counts as its first.
    const agentId = agentOf(session.id);
    if (!agentId) return;
    const epoch = compactionEpoch(await this.#session.context({ sessionID: session.id }));
    const note = noteForPrompt({
      agentId,
      cwd: session.location.directory,
      session: session.id,
      epoch,
      now: Date.now(),
    });
    if (!note) return;
    await this.#session.synthetic({
      sessionID: session.id,
      text: note,
      metadata: { source: "paseo-peers" },
      delivery: "steer",
      resume: false,
    });
  }

  async #rootOf(session: SessionInfo): Promise<string> {
    this.#parents.set(session.id, session.parentID ?? null);
    let current = session.id;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      let parent = this.#parents.get(current);
      if (parent === undefined) {
        parent = (await this.#session.get({ sessionID: current })).parentID ?? null;
        this.#parents.set(current, parent);
      }
      if (parent === null) return current;
      current = parent;
    }
    return current;
  }
}
