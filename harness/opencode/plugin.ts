// OpenCode 2.x server plugin entry (`package.json` `exports["./server"]`); the logic lives in peers.ts.
// docs/topics/harness-opencode.md records the hook choices and their evidence.
import { refOf } from "../../server/proc.ts";
import type { PluginContext } from "./opencode.ts";
import { OpenCodePeers } from "./peers.ts";

// A failure here must never fail the user's prompt or the agent's tool call.
const report = (error: unknown) => console.error("paseo-peers:", error);

export default {
  id: "paseo-peers",
  async setup(ctx: PluginContext): Promise<void> {
    // The plugin runs inside the OpenCode server, so the server process stands for every session it serves.
    const peers = new OpenCodePeers(ctx.session, refOf(process.pid) ?? null);
    await ctx.tool.hook("execute.after", async (event) => {
      try {
        await peers.afterTool(event);
      } catch (error) {
        report(error);
      }
    });
    await ctx.session.hook("prompt", async (event) => {
      try {
        await peers.onPrompt(event);
      } catch (error) {
        report(error);
      }
    });
  },
};
