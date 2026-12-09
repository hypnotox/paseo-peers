// A stand-in for omp's extension runner: records handlers and calls them with a context per session.
import type {
  BeforeAgentStartEvent,
  CustomMessage,
  OmpContext,
  OmpExtensionAPI,
  SessionEntry,
  ToolResultEvent,
} from "../../harness/omp/omp.ts";

interface Session {
  readonly id?: string;
  readonly cwd: string;
  readonly kind?: "main" | "sub";
  readonly agentId?: string;
  readonly branch?: readonly SessionEntry[];
}

type Handler = (event: never, ctx: OmpContext) => unknown;

export function fakeOmp() {
  const handlers = new Map<string, Handler>();
  const pi: OmpExtensionAPI = {
    on: (event: string, handler: Handler) => void handlers.set(event, handler),
  };
  const ctx = (session: Session): OmpContext => ({
    cwd: session.cwd,
    agent: { kind: session.kind ?? "main", id: session.agentId ?? "Main" },
    sessionManager: {
      getSessionId: () => session.id ?? "session-1",
      getBranch: () => session.branch ?? [],
    },
  });
  return {
    pi,
    registered: () => [...handlers.keys()].sort(),
    toolResult(event: Partial<ToolResultEvent> & { toolName: string }, session: Session): void {
      const handler = handlers.get("tool_result") as
        | ((event: ToolResultEvent, ctx: OmpContext) => unknown)
        | undefined;
      handler?.(
        { toolCallId: "call-1", input: {}, details: undefined, isError: false, ...event },
        ctx(session),
      );
    },
    prompt(
      event: Partial<BeforeAgentStartEvent>,
      session: Session,
    ): { message: CustomMessage } | undefined {
      const handler = handlers.get("before_agent_start") as
        | ((
            event: BeforeAgentStartEvent,
            ctx: OmpContext,
          ) => { message: CustomMessage } | undefined)
        | undefined;
      return handler?.({ reason: "prompt", prompt: "hello", ...event }, ctx(session));
    },
  };
}
