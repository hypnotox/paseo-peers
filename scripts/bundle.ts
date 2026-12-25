// Bundle the harness integrations into the committed files each harness runs.
// `--check` fails when a committed bundle differs from a fresh build.

import { build } from "esbuild";
import { bundleHooks } from "paseo-plugin-core/bundle";

const root = new URL("..", import.meta.url);
const hooks = [
  { entry: "harness/claude/hook.ts", output: "dist/claude-hook.mjs" },
  { entry: "harness/codex/hook.ts", output: "dist/codex-hook.mjs" },
  { entry: "harness/codex/install.ts", output: "dist/codex-install.mjs" },
  { entry: "harness/antigravity/hook.ts", output: "dist/antigravity-hook.mjs" },
  { entry: "harness/opencode/plugin.ts", output: "dist/opencode-plugin.mjs" },
  { entry: "harness/omp/extension.ts", output: "dist/omp-extension.mjs" },
];

await bundleHooks(build, root, hooks, process.argv.includes("--check") ? "check" : "write");
