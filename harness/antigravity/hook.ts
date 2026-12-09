// Antigravity (agy) command hook entry; the logic lives in antigravity.ts.
// agy expects a JSON object on stdout from every hook, so this always prints one.
import { readStdin } from "../stdin.ts";
import { type HookOutput, handle } from "./antigravity.ts";

async function main(): Promise<void> {
  const agentId = process.env.PASEO_AGENT_ID;
  // Read the payload even when unused, so agy never writes into a closed pipe.
  const input = await readStdin();
  const output: HookOutput = agentId ? handle(input, agentId, Date.now()) : {};
  process.stdout.write(JSON.stringify(output));
}

main().catch((error) => {
  console.error("paseo-peers:", error);
  process.stdout.write("{}");
});
