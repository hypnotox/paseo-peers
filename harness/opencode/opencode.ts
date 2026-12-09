// The parts of OpenCode's 2.x Promise plugin API (`@opencode/plugin`) this plugin uses, typed here so the
// package needs no dependency. Established against `@opencode/plugin` 2.5.0 (`dist/promise/{plugin,session,tool}.d.ts`)
// and live trials with OpenCode 2.5.0; docs/topics/harness-opencode.md records the evidence.

/** `Session.Info` as the API encodes it: times are milliseconds since the epoch. */
export interface SessionInfo {
  readonly id: string;
  readonly parentID?: string;
  /** `busy` is the start of the latest execution; while it runs, `idle` still holds the previous one's end. */
  readonly time: { readonly busy?: number; readonly idle?: number };
  /** The directory the session works in. */
  readonly location: { readonly directory: string };
}

export interface ExecuteAfter {
  readonly tool: string;
  readonly sessionID: string;
  /** The tool's arguments as the model sent them. */
  readonly input: unknown;
}

export interface SessionPrompt {
  readonly sessionID: string;
  readonly prompt?: { readonly text?: unknown };
  readonly metadata?: Record<string, unknown>;
  readonly delivery: "steer" | "queue";
}

export interface PluginContext {
  readonly session: {
    get(input: { sessionID: string }): Promise<SessionInfo>;
    /** The stored messages since the last compaction, which leads the list once one completed. */
    context(input: { sessionID: string }): Promise<readonly unknown[]>;
    synthetic(input: {
      sessionID: string;
      text: string;
      metadata?: Record<string, unknown>;
      delivery?: "steer" | "queue";
      resume?: boolean;
    }): Promise<unknown>;
    hook(name: "prompt", callback: (event: SessionPrompt) => Promise<void>): Promise<unknown>;
  };
  readonly tool: {
    hook(name: "execute.after", callback: (event: ExecuteAfter) => Promise<void>): Promise<unknown>;
  };
}
