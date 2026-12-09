// Codex command hook entry, installed as a user-level hook by install.ts; the logic lives in codex.ts.
import { readStdin } from "../stdin.ts";
import { handle } from "./codex.ts";

async function main(): Promise<void> {
  const agentId = process.env.PASEO_AGENT_ID;
  if (!agentId) return;
  const input = await readStdin();
  const output = handle(input, { agentId, now: Date.now(), sessionCwd: process.cwd() });
  if (output) process.stdout.write(JSON.stringify(output));
}

// A failure must never disturb the session, so it is reported and the hook succeeds.
main().catch((error) => console.error("paseo-peers:", error));
