// The part of omp's extension API this integration uses (omp 19.4.9, `@oh-my-pi/pi-coding-agent`
// `extensibility/extensions/types.ts` and `extensibility/shared-events.ts`), declared here so the
// bundle carries no omp dependency.

/** A session entry; compactions are `compaction`, `/clear` appends a `reset_boundary`. */
export interface SessionEntry {
  readonly type: string;
  readonly id: string;
}

export interface OmpContext {
  /** The session's live working directory (follows `/move`); a subagent's own. */
  readonly cwd: string;
  /** The agent this session runs; subagents (and an advisor's calls) have `kind: "sub"`. */
  readonly agent: { readonly kind: "main" | "sub"; readonly id: string };
  readonly sessionManager: {
    getSessionId(): string;
    /** Entries from the root to the current leaf. */
    getBranch(): readonly SessionEntry[];
  };
}

export interface ToolResultEvent {
  readonly toolName: string;
  readonly toolCallId: string;
  /** Set for a call another call made: a tool command inside bash, a tool called from an eval cell. */
  readonly parentToolCallId?: string;
  /** The call's arguments; omp adds `path`/`paths` to hashline `edit` calls from their headers. */
  readonly input: Record<string, unknown>;
  readonly details: unknown;
  readonly isError: boolean;
}

export interface BeforeAgentStartEvent {
  /** `revive` restarts a parked subagent; omp discards its result. */
  readonly reason: "prompt" | "revive";
  /** The user-authored text, already expanded. */
  readonly prompt: string;
}

/** A message omp stores after the prompt and sends with it; `display: false` hides it from UIs. */
export interface CustomMessage {
  readonly customType: string;
  readonly content: string;
  readonly display: boolean;
}

export interface OmpExtensionAPI {
  on(event: "tool_result", handler: (event: ToolResultEvent, ctx: OmpContext) => undefined): void;
  on(
    event: "before_agent_start",
    handler: (
      event: BeforeAgentStartEvent,
      ctx: OmpContext,
    ) => { message: CustomMessage } | undefined,
  ): void;
}
