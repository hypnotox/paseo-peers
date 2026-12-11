// A stand-in for the OpenCode plugin context: sessions held in memory, hooks captured for the test to call.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ExecuteAfter,
  PluginContext,
  SessionInfo,
  SessionPrompt,
} from "../../harness/opencode/opencode.ts";
import { refOf } from "../../server/proc.ts";
import { writeSnapshot } from "../../server/registry.ts";
import type { AgentInfo } from "../../shared/model.ts";

interface SyntheticCall {
  readonly sessionID: string;
  readonly text: string;
  readonly metadata?: Record<string, unknown>;
  readonly delivery?: string;
  readonly resume?: boolean;
}

export interface FakeOpenCode {
  readonly ctx: PluginContext;
  readonly sessions: Map<string, SessionInfo>;
  readonly contexts: Map<string, unknown[]>;
  readonly synthetic: SyntheticCall[];
  onSynthetic?: (input: SyntheticCall) => void | Promise<void>;
  afterTool(event: ExecuteAfter): Promise<void>;
  prompt(event: SessionPrompt): Promise<void>;
}

export function fakeOpenCode(): FakeOpenCode {
  const sessions = new Map<string, SessionInfo>();
  const contexts = new Map<string, unknown[]>();
  const synthetic: SyntheticCall[] = [];
  let afterTool: ((event: ExecuteAfter) => Promise<void>) | undefined;
  let prompt: ((event: SessionPrompt) => Promise<void>) | undefined;
  const fake: FakeOpenCode = {
    ctx: {
      session: {
        get: async ({ sessionID }) => {
          const session = sessions.get(sessionID);
          if (!session) throw new Error(`no session ${sessionID}`);
          return session;
        },
        context: async ({ sessionID }) => contexts.get(sessionID) ?? [],
        synthetic: async (input) => {
          await fake.onSynthetic?.(input);
          synthetic.push(input);
        },
        hook: async (_name, callback) => {
          prompt = callback;
        },
      },
      tool: {
        hook: async (_name, callback) => {
          afterTool = callback;
        },
      },
    },
    sessions,
    contexts,
    synthetic,
    afterTool: (event) => {
      if (!afterTool) throw new Error("execute.after was not registered");
      return afterTool(event);
    },
    prompt: (event) => {
      if (!prompt) throw new Error("session prompt was not registered");
      return prompt(event);
    },
  };
  return fake;
}

export function session(
  id: string,
  directory: string,
  extra: Partial<SessionInfo> = {},
): SessionInfo {
  return { id, time: {}, location: { directory }, ...extra };
}

/** A temporary registry plus two git checkouts, removed by `dispose`. */
export interface Sandbox {
  readonly root: string;
  readonly repo: string;
  readonly worktree: string;
  dispose(): void;
}

export function sandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-peers-opencode-")));
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "repo-wt");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
  mkdirSync(path.join(repo, "src"), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  // A linked worktree marks itself with a `.git` file; a directory works the same for checkout lookup.
  mkdirSync(path.join(worktree, ".git"));
  const previous = process.env.PASEO_PEERS_STATE_DIR;
  process.env.PASEO_PEERS_STATE_DIR = path.join(root, "state");
  return {
    root,
    repo,
    worktree,
    dispose() {
      if (previous === undefined) delete process.env.PASEO_PEERS_STATE_DIR;
      else process.env.PASEO_PEERS_STATE_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function agent(id: string, sessionId: string, cwd: string): AgentInfo {
  return {
    id,
    title: `Agent ${id}`,
    provider: "opencode",
    status: "idle",
    backgroundCount: 0,
    parentAgentId: null,
    cwd,
    sessionId,
    predecessor: null,
  };
}

/** Publishes agents as a running Paseo daemon would; this test process stands in for the daemon. */
export function publish(agents: AgentInfo[], daemonAlive = true): void {
  const self = refOf(process.pid);
  if (!self) throw new Error("no /proc entry for the test process");
  writeSnapshot({
    daemon: daemonAlive ? self : { pid: self.pid, start: "0" },
    updatedAt: Date.now(),
    agents,
  });
}
