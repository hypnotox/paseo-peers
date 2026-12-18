// A JSON-RPC client for `codex app-server`, adapted from paseo-continuity's Codex installer.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { isRecord } from "../stdin.ts";

/** One hook as Codex's `hooks/list` reports it. */
export interface ListedHook {
  /** `<hooks.json path>:<snake_case event>:<group>:<handler>`. */
  readonly key: string;
  readonly command: string | undefined;
  readonly currentHash: string;
  readonly trustStatus: string;
}

export interface StartOptions {
  readonly command?: string;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_STDERR_BYTES = 4096;

/**
 * A session with `codex app-server` over stdio, so hooks are listed and trust
 * is written by Codex itself: it computes the hashes and edits its own
 * `config.toml`.
 */
export class CodexAppServer {
  readonly #process: ChildProcessWithoutNullStreams;
  readonly #readline: Interface;
  readonly #timeoutMs: number;
  readonly #pending = new Map<number, (message: Record<string, unknown>) => void>();
  #nextId = 0;
  #exited: Error | undefined;
  #stderr = "";

  private constructor(child: ChildProcessWithoutNullStreams, timeoutMs: number) {
    this.#process = child;
    this.#timeoutMs = timeoutMs;
    this.#readline = createInterface({ input: child.stdout });
    this.#readline.on("line", (line) => this.#receive(line));
    child.stderr.on("data", (chunk: Buffer | string) => {
      this.#stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (this.#stderr.length > MAX_STDERR_BYTES) {
        this.#stderr = this.#stderr.slice(-MAX_STDERR_BYTES);
      }
    });
    const fail = (error: Error) => {
      const detailed = this.#withStderr(error);
      this.#exited ??= detailed;
      for (const resolve of this.#pending.values()) {
        resolve({ error: { message: this.#exited.message } });
      }
      this.#pending.clear();
    };
    child.on("error", fail);
    child.stdin.on("error", fail);
    // Use "close" rather than "exit" so stdout/stderr pipes finish draining before fail() snapshots stderr.
    child.on("close", (code, signal) => {
      const reason = code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`;
      fail(new Error(`codex app-server exited with ${reason}`));
    });
  }

  static async start(env: NodeJS.ProcessEnv, options: StartOptions = {}): Promise<CodexAppServer> {
    const child = options.command
      ? spawn(options.command, [...(options.args ?? [])], { env })
      : spawn("codex", ["app-server"], { env });
    const server = new CodexAppServer(child, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    try {
      await server.request("initialize", {
        clientInfo: { name: "paseo-peers", version: "0" },
        capabilities: { experimentalApi: true },
      });
      server.#process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
      return server;
    } catch (error) {
      server.close();
      throw error;
    }
  }

  #withStderr(error: Error): Error {
    const tail = this.#stderr.trim();
    if (!tail || error.message.includes(tail)) return error;
    return new Error(`${error.message}\n${tail}`);
  }

  #receive(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    // Requests from Codex carry a method; only replies answer this client's requests.
    if (!isRecord(message) || typeof message.id !== "number" || "method" in message) return;
    this.#pending.get(message.id)?.(message);
    this.#pending.delete(message.id);
  }

  async request(method: string, params: unknown): Promise<unknown> {
    if (this.#exited !== undefined) throw this.#exited;
    const id = this.#nextId++;
    const reply = await new Promise<Record<string, unknown>>((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        resolve({ error: { message: "no reply in time" } });
      }, this.#timeoutMs);
      this.#pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.#process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    if (isRecord(reply.error)) {
      throw this.#withStderr(
        new Error(`codex app-server ${method}: ${String(reply.error.message)}`),
      );
    }
    return reply.result;
  }

  /** The user-level hooks Codex sees from `cwd`. */
  async userHooks(cwd: string): Promise<ListedHook[]> {
    const result = await this.request("hooks/list", { cwds: [cwd] });
    const entries = isRecord(result) && Array.isArray(result.data) ? result.data : [];
    return entries.flatMap((entry) => {
      const hooks = isRecord(entry) && Array.isArray(entry.hooks) ? entry.hooks : [];
      return hooks.filter(isRecord).flatMap((hook): ListedHook[] => {
        const { key, command, currentHash, trustStatus, source } = hook;
        if (source !== "user" || typeof key !== "string" || typeof currentHash !== "string") {
          return [];
        }
        return [
          {
            key,
            command: typeof command === "string" ? command : undefined,
            currentHash,
            trustStatus: String(trustStatus),
          },
        ];
      });
    });
  }

  /** Records the user's trust in hooks' current definitions, as Codex's `/hooks` does. */
  async trust(hooks: readonly ListedHook[]): Promise<void> {
    if (hooks.length === 0) return;
    const value = Object.fromEntries(
      hooks.map((hook) => [hook.key, { trusted_hash: hook.currentHash }]),
    );
    await this.request("config/batchWrite", {
      edits: [{ keyPath: "hooks.state", mergeStrategy: "upsert", value }],
    });
  }

  /** Removes a hook's trust entry. */
  async forget(key: string): Promise<void> {
    await this.request("config/value/write", {
      keyPath: `hooks.state.${JSON.stringify(key)}`,
      mergeStrategy: "replace",
      value: null,
    });
  }

  close(): void {
    this.#readline.close();
    this.#process.kill();
  }
}
