import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const INSTALLER = fileURLToPath(new URL("../dist/codex-install.mjs", import.meta.url));

let dir: string;
let codexHome: string;
let fakeBin: string;
let rpcLog: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pp-codex-install-"));
  codexHome = path.join(dir, "codex-home");
  fakeBin = path.join(dir, "bin");
  rpcLog = path.join(dir, "rpc.jsonl");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function installFakeCodex(mode: "ok" | "duplicate-single-event" | "fail" = "ok"): void {
  const shim = path.join(fakeBin, "codex");
  const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const mode = ${JSON.stringify(mode)};
if (mode === "fail") {
  process.stderr.write("codex unavailable\\n");
  process.exit(1);
}
const home = process.env.CODEX_HOME;
const hooksPath = path.join(home, "hooks.json");
const logPath = ${JSON.stringify(rpcLog)};

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify(msg) + "\\n");
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    return;
  }
  if (msg.method === "hooks/list") {
    const doc = fs.existsSync(hooksPath) ? JSON.parse(fs.readFileSync(hooksPath, "utf8")) : {};
    const listed = [];
    const map = { PostToolUse: "post_tool_use", UserPromptSubmit: "user_prompt_submit" };
    for (const [ev, snake] of Object.entries(map)) {
      const groups = doc.hooks?.[ev] ?? [];
      groups.forEach((group, gi) => {
        (group.hooks ?? []).forEach((h, hi) => {
          if (mode === "duplicate-single-event" && ev === "UserPromptSubmit") return;
          listed.push({
            source: "user",
            key: \`\${hooksPath}:\${snake}:\${gi}:\${hi}\`,
            command: h.command,
            currentHash: \`hash-\${snake}-\${gi}-\${hi}\`,
            trustStatus: "untrusted",
          });
          if (mode === "duplicate-single-event" && ev === "PostToolUse") {
            listed.push({
              source: "user",
              key: \`\${hooksPath}:\${snake}:\${gi}:1\`,
              command: h.command,
              currentHash: \`hash-\${snake}-\${gi}-1\`,
              trustStatus: "untrusted",
            });
          }
        });
      });
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [{ hooks: listed }] } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
});
`;
  writeFileSync(shim, script, "utf8");
  chmodSync(shim, 0o755);
}

function runInstaller(args: string[]) {
  return spawnSync(process.execPath, [INSTALLER, ...args], {
    env: {
      ...process.env,
      CODEX_HOME: codexHome,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    },
    encoding: "utf8",
  });
}

describe("bundled Codex installer", () => {
  it("installs, updates in place with accurate wording, and removes cleanly", () => {
    installFakeCodex("ok");
    const installed = runInstaller(["--yes"]);
    expect(installed.status).toBe(0);
    expect(installed.stdout).toContain("add a PostToolUse hook");
    expect(installed.stdout).toContain("add a UserPromptSubmit hook");
    expect(existsSync(path.join(codexHome, "hooks", "paseo-peers.mjs"))).toBe(true);

    // Manually degrade timeout on PostToolUse so rerun performs an in-place update.
    const hooksFile = path.join(codexHome, "hooks.json");
    const doc = JSON.parse(readFileSync(hooksFile, "utf8")) as {
      hooks: { PostToolUse: Array<{ hooks: Array<Record<string, unknown>> }> };
    };
    const firstHandler = doc.hooks.PostToolUse[0]?.hooks[0];
    if (!firstHandler) throw new Error("expected PostToolUse handler");
    firstHandler.timeout = 5;
    writeFileSync(hooksFile, JSON.stringify(doc, null, 2));

    const updated = runInstaller(["--yes"]);
    expect(updated.status).toBe(0);
    expect(updated.stdout).toContain("update its PostToolUse hook");
    expect(updated.stdout).toContain("keep its UserPromptSubmit hook");

    const removed = runInstaller(["--remove", "--yes"]);
    expect(removed.status).toBe(0);
    expect(existsSync(path.join(codexHome, "hooks", "paseo-peers.mjs"))).toBe(false);
    const rpcMethods = readFileSync(rpcLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { method?: string }).method);
    expect(rpcMethods).toContain("config/batchWrite");
    expect(rpcMethods).toContain("config/value/write");
  });

  it("preserves a dangling symlink for hooks.json", () => {
    installFakeCodex("ok");
    const dotfileTarget = path.join(dir, "dotfiles", "hooks.json");
    const hooksLink = path.join(codexHome, "hooks.json");
    symlinkSync(dotfileTarget, hooksLink);

    const res = runInstaller(["--yes"]);
    expect(res.status).toBe(0);
    expect(lstatSync(hooksLink).isSymbolicLink()).toBe(true);
    expect(existsSync(dotfileTarget)).toBe(true);
  });

  it("rejects missing event even if another event has duplicate matches", () => {
    installFakeCodex("duplicate-single-event");
    const res = runInstaller(["--yes"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("UserPromptSubmit");
  });

  it("explains files were written untrusted when codex app-server fails after writing", () => {
    installFakeCodex("fail");
    const res = runInstaller(["--yes"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("not trusted");
    expect(res.stderr).toContain("codex unavailable");
  });

  it("refuses non-TTY runs without --yes and rejects unknown flags", () => {
    expect(runInstaller([]).status).toBe(1);
    expect(runInstaller(["--bogus"]).status).toBe(1);
  });
});
