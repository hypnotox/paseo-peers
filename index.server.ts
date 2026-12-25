import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAdapter } from "paseo-plugin-core/runtime";
import { appendSessionTools } from "paseo-plugin-core/sdk";
import { ownToolApproval } from "./server/permissions.ts";
import { Publisher, registrySink } from "./server/publisher.ts";
import { checkoutPeersTool, setCheckoutTool } from "./server/tools.ts";
import { SYSTEM_GUIDANCE } from "./shared/guidance.ts";

const report = (error: unknown) => console.error("paseo-peers:", error);

export default createAdapter({ id: "hypnotox-peers", report }, registerPeers);

function registerPeers(server: PluginServerContext) {
  const publisher = new Publisher(registrySink, report);
  const tools = [checkoutPeersTool, setCheckoutTool];
  const toolNames = tools.map((tool) => tool.name);

  // Only hooks receive the Paseo API, so the first one starts the snapshot.
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    publisher.start(paseo).catch(report);
    if (request.purpose !== "interactive") return;
    // No env keys here: any key outside PASEO_* gives each OpenCode agent its own server.
    return appendSessionTools(request, tools, [SYSTEM_GUIDANCE]);
  });

  server.addHook("agent.turn.before", async (_payload, { paseo }) => {
    publisher.start(paseo).catch(report);
  });

  // Only archiving ends an agent for good; closed agents resume and keep their declarations.
  server.addHook("agent.archive.after", async ({ agent }) => publisher.forget(agent.id));

  // Several harness modes ask before plugin tools; these two only read and declare.
  server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    const response = ownToolApproval(request, toolNames);
    if (response === undefined) return;
    await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response });
  });

  return () => publisher.stop();
}
