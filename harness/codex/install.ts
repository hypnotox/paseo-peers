// Installs, updates, or removes the Codex peers hook and its trust entries.
// Usage: node dist/codex-install.mjs [--yes] [--remove]
// A user-level hook rather than a plugin hook: Codex ties a plugin hook's trust
// to a hash of the whole plugin directory, so every update would need review again.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { isRecord } from "../stdin.ts";
import { CodexAppServer } from "./app-server.ts";
import {
  findPeersHooks,
  HOOK_EVENTS,
  hookCommand,
  runsPeersHook,
  withoutPeersHooks,
  withPeersHooks,
} from "./hooks-file.ts";

/** The bundled hook beside this script, which the install copies. */
const BUNDLED_HOOK = fileURLToPath(new URL("./codex-hook.mjs", import.meta.url));

/** The user's Codex directory: `CODEX_HOME`, else `~/.codex`. */
function codexHome(): string {
  return path.resolve(process.env.CODEX_HOME || path.join(homedir(), ".codex"));
}

/** Where the installed hook lives. The definition names this fixed path, so updates keep its trust. */
function installedHook(home: string): string {
  return path.join(home, "hooks", "paseo-peers.mjs");
}

async function readHooksFile(file: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const document: unknown = JSON.parse(text);
  if (!isRecord(document)) throw new Error(`${file} does not hold a JSON object`);
  return document;
}

/**
 * Writes through a temporary file, so Codex never reads a half-written file.
 * A symlinked file (dotfile managers) is written at its target, keeping the link.
 */
async function writeAtomically(link: string, content: string): Promise<void> {
  const file = await realpath(link).catch(() => link);
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, content);
  await rename(temporary, file);
}

async function confirm(question: string, assumeYes: boolean): Promise<boolean> {
  if (assumeYes) return true;
  if (!process.stdin.isTTY) {
    throw new Error("confirmation needs a terminal; rerun with --yes to approve these changes");
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(`${question} [y/N] `);
  prompt.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function withAppServer<T>(task: (server: CodexAppServer) => Promise<T>): Promise<T> {
  const server = await CodexAppServer.start(process.env);
  try {
    return await task(server);
  } finally {
    server.close();
  }
}

async function install(home: string, assumeYes: boolean): Promise<void> {
  const hooksFile = path.join(home, "hooks.json");
  const script = installedHook(home);
  const command = hookCommand(script);
  const installation = withPeersHooks(await readHooksFile(hooksFile), script, command);
  const changed = new Set(installation.changed);
  console.log(
    [
      "This will:",
      `- copy the peers hook to ${script}`,
      ...HOOK_EVENTS.map((event) =>
        changed.has(event)
          ? `- add a ${event} hook running \`${command}\` to ${hooksFile}, after any existing ones`
          : `- keep its ${event} hook in ${hooksFile}`,
      ),
      `- record your trust in those hooks in ${path.join(home, "config.toml")} through Codex`,
      "Under Paseo, the hook records which git checkouts each tool call touches and adds a note about other Paseo agents in the same checkout to user prompts.",
    ].join("\n"),
  );
  if (!(await confirm("Proceed?", assumeYes))) {
    console.log("Nothing changed.");
    return;
  }
  await writeAtomically(script, await readFile(BUNDLED_HOOK, "utf8"));
  if (changed.size > 0) {
    await writeAtomically(hooksFile, `${JSON.stringify(installation.document, null, 2)}\n`);
  }
  await withAppServer(async (server) => {
    // Found by command, so the keys are whatever path spelling Codex itself uses.
    const listed = (await server.userHooks(process.cwd())).filter(
      (hook) => hook.command === command,
    );
    if (listed.length < HOOK_EVENTS.length) {
      throw new Error(
        `the hook script and ${hooksFile} are written, but Codex lists ${listed.length} of its ${HOOK_EVENTS.length} hooks, so they are not trusted; check ${hooksFile} and run this command again`,
      );
    }
    await server.trust(listed.filter((hook) => hook.trustStatus !== "trusted"));
  });
  console.log("Installed. New Codex sessions run the hook.");
}

async function remove(home: string, assumeYes: boolean): Promise<void> {
  const hooksFile = path.join(home, "hooks.json");
  const script = installedHook(home);
  const document = await readHooksFile(hooksFile);
  const count = findPeersHooks(document, script).length;
  console.log(
    [
      "This will:",
      `- remove ${count} hook(s) running ${script} from ${hooksFile}`,
      `- remove their trust entries from ${path.join(home, "config.toml")} through Codex`,
      `- delete ${script}`,
    ].join("\n"),
  );
  if (!(await confirm("Proceed?", assumeYes))) {
    console.log("Nothing changed.");
    return;
  }
  if (count > 0) {
    // Trust goes first: its keys name positions in hooks.json, which the rewrite changes.
    await withAppServer(async (server) => {
      for (const hook of await server.userHooks(process.cwd())) {
        if (runsPeersHook(hook.command, script)) await server.forget(hook.key);
      }
    });
    const remaining = withoutPeersHooks(document, script);
    await writeAtomically(hooksFile, `${JSON.stringify(remaining, null, 2)}\n`);
  }
  await rm(script, { force: true });
  console.log("Removed.");
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const unknown = [...args].filter((arg) => arg !== "--yes" && arg !== "--remove");
  if (unknown.length > 0) throw new Error(`unknown arguments: ${unknown.join(" ")}`);
  const home = codexHome();
  if (args.has("--remove")) await remove(home, args.has("--yes"));
  else await install(home, args.has("--yes"));
}

main().catch((error: unknown) => {
  console.error(`paseo-peers: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
