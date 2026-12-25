// Installs, updates, or removes the Codex peers hook and its trust entries.
// Usage: node dist/codex-install.mjs [--yes] [--remove]
// A user-level hook rather than a plugin hook: Codex ties a plugin hook's trust
// to a hash of the whole plugin directory, so every update would need review again.

import { errorMessage } from "paseo-plugin-core";
import { runCodexInstaller } from "paseo-plugin-core/codex";
import { peersHooks } from "./hooks-file.ts";

runCodexInstaller({
  ...peersHooks,
  id: "paseo-peers",
  bundle: new URL("./codex-hook.mjs", import.meta.url),
  description:
    "Under Paseo, the hook records which git checkouts each tool call touches and adds a note about other Paseo agents in the same checkout to user prompts.",
}).catch((error: unknown) => {
  console.error(`paseo-peers: ${errorMessage(error)}`);
  process.exitCode = 1;
});
