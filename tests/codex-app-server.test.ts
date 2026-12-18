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

async function waitForExit(pid: number, timeoutMs = 1500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

describe("CodexAppServer", () => {
  it("runs initialize, initialized, userHooks, trust, and forget with expected JSON-RPC payloads", async () => {
    const logFile = path.join(dir, "rpc.jsonl");
    const script = writeScript(
      "fake-codex.mjs",
      `
import fs from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  fs.appendFileSync(${JSON.stringify(logFile)}, line + "\\n");
  const msg = JSON.parse(line);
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
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n");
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

    const messages = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params?: unknown });
    expect(messages.map((m) => m.method)).toEqual([
      "initialize",
      "initialized",
      "hooks/list",
      "config/batchWrite",
      "config/value/write",
    ]);
    expect(messages[3]?.params).toEqual({
      edits: [
        {
          keyPath: "hooks.state",
          mergeStrategy: "upsert",
          value: { "/h/hooks.json:post_tool_use:0:0": { trusted_hash: "h1" } },
        },
      ],
    });
    expect(messages[4]?.params).toEqual({
      keyPath: 'hooks.state."/h/hooks.json:post_tool_use:0:0"',
      mergeStrategy: "replace",
      value: null,
    });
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
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { message: "bad init" } }) + "\\n");
    }, 20);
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
    ).rejects.toThrow(/bad init[\s\S]*fatal startup diagnostic/);

    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(await waitForExit(pid)).toBe(true);
  });

  it("closes the child process when initialize times out", async () => {
    const pidFile = path.join(dir, "hung.pid");
    const script = writeScript(
      "hang.mjs",
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 10_000);\n`,
    );
    const env = { ...process.env, CODEX_HOME: dir };
    await expect(
      CodexAppServer.start(env, {
        command: process.execPath,
        args: [script],
        timeoutMs: 120,
      }),
    ).rejects.toThrow(/no reply in time/);

    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(await waitForExit(pid)).toBe(true);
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
