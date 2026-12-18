import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodexAppServer } from "../harness/codex/app-server.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pp-codex-rpc-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeScript(name: string, body: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, body, "utf8");
  return file;
}

describe("CodexAppServer", () => {
  it("runs initialize, userHooks, trust, and forget over JSON-RPC", async () => {
    const script = writeScript(
      "fake-codex.mjs",
      `
import readline from "node:readline";
const log = [];
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  log.push(msg.method);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
  } else if (msg.method === "hooks/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        data: [{
          hooks: [
            { source: "user", key: "/h/hooks.json:post_tool_use:0:0", command: "node '/h/p.mjs'", currentHash: "h1", trustStatus: "untrusted" },
            { source: "project", key: "/p/hooks.json:post_tool_use:0:0", command: "node '/p/x.mjs'", currentHash: "h2", trustStatus: "trusted" }
          ]
        }]
      }
    }) + "\\n");
  } else if (msg.method === "config/batchWrite" || msg.method === "config/value/write") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, params: msg.params } }) + "\\n");
  }
});
`,
    );

    const env = { ...process.env, CODEX_HOME: dir };
    const server = await CodexAppServer.start(env, {
      command: process.execPath,
      args: [script],
    });
    try {
      const hooks = await server.userHooks(dir);
      expect(hooks).toEqual([
        {
          key: "/h/hooks.json:post_tool_use:0:0",
          command: "node '/h/p.mjs'",
          currentHash: "h1",
          trustStatus: "untrusted",
        },
      ]);
      await server.trust(hooks);
      const first = hooks[0];
      if (!first) throw new Error("expected one hook");
      await server.forget(first.key);
    } finally {
      server.close();
    }
  });

  it("closes the child process and includes stderr when initialize fails", async () => {
    const pidFile = path.join(dir, "child.pid");
    const script = writeScript(
      "fail-init.mjs",
      `
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stderr.write("fatal startup diagnostic\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { message: "bad init" } }) + "\\n");
  }
});
setInterval(() => {}, 10_000);
`,
    );

    const env = { ...process.env, CODEX_HOME: dir };
    await expect(
      CodexAppServer.start(env, {
        command: process.execPath,
        args: [script],
      }),
    ).rejects.toThrow(/bad init/);

    // Verify the child was actually terminated and not leaked.
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    await new Promise((r) => setTimeout(r, 100));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  it("includes stderr diagnostics when the child exits prematurely", async () => {
    const script = writeScript(
      "crash.mjs",
      `process.stderr.write("broken config.toml\\n"); process.exit(2);\n`,
    );
    const env = { ...process.env, CODEX_HOME: dir };
    await expect(
      CodexAppServer.start(env, {
        command: process.execPath,
        args: [script],
      }),
    ).rejects.toThrow(/broken config\.toml/);
  });

  it("drains large stderr output without deadlocking", async () => {
    const script = writeScript(
      "noisy.mjs",
      `
import readline from "node:readline";
process.stderr.write("x".repeat(128 * 1024) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
    );
    const env = { ...process.env, CODEX_HOME: dir };
    const server = await CodexAppServer.start(env, {
      command: process.execPath,
      args: [script],
      timeoutMs: 3000,
    });
    server.close();
  });
});
