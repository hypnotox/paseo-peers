// Claude Code command hook entry; the logic lives in claude.ts.
import { readStdin } from "../stdin.ts";
import { handle } from "./claude.ts";

async function main(): Promise<void> {
  const agentId = process.env.PASEO_AGENT_ID;
  if (!agentId) return;
  const input = await readStdin();
  const output = handle(input, agentId, Date.now());
  if (output) process.stdout.write(JSON.stringify(output));
}

main().catch((error) => console.error("paseo-peers:", error));
