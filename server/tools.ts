import { existsSync } from "node:fs";
import path from "node:path";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { peerView } from "../shared/model.ts";
import { noteBody } from "../shared/note.ts";
import { checkoutOf, resolveAgainst } from "./checkout.ts";
import { clearOverride, readOverride, writeOverride } from "./registry.ts";
import { loadWorld } from "./world.ts";

const CHECKOUT_PEERS = "checkout_peers";
const SET_CHECKOUT = "set_checkout";

export const checkoutPeersTool = defineAgentTool({
  name: CHECKOUT_PEERS,
  title: "Checkout peers",
  description:
    "Lists the other Paseo agents active in the git checkouts you work in (running, with running background work, or active in the last 5 minutes), " +
    "so you avoid disturbing their work before committing, merging, stashing, rebasing, resetting or switching branches.",
  input: z.object({}),
  execute: (_input, { agent }) => {
    const now = Date.now();
    const world = loadWorld(now);
    const view = peerView(world, agent.id, agent.cwd ? checkoutOf(agent.cwd) : undefined);
    const override = world.overrides.get(agent.id);
    const declared = override ? `\nYou declared ${override.checkout} with set_checkout.` : "";
    if (view.checkouts.length === 0) {
      return { text: `paseo-peers sees you in no git checkout yet.${declared}` };
    }
    return {
      text: `${noteBody(view, now, { asChange: false, advice: "set-checkout-only" })}${declared}`,
    };
  },
});

export const setCheckoutTool = defineAgentTool({
  name: SET_CHECKOUT,
  title: "Set checkout",
  description:
    "Declares the git checkout (for example a worktree) you now work in when your tool calls do not show it, " +
    'such as a script that changes directory internally or `cd "$WT"`. This shifts both where other agents see you ' +
    "and which checkout your own peer notes and `checkout_peers` watch (edits elsewhere after declaring still count). " +
    "Pass `clear: true` when you return. A declaration whose directory is removed lapses.",
  input: z.object({
    path: z
      .string()
      .optional()
      .describe(
        "A path inside the checkout; relative paths resolve against your working directory.",
      ),
    clear: z.boolean().optional().describe("Remove your declaration."),
  }),
  execute: (input, { agent }) => {
    if (input.clear && input.path) {
      return { text: "Pass either `path` or `clear: true`, not both.", isError: true };
    }
    if (input.clear) {
      const previous = readOverride(agent.id);
      clearOverride(agent.id);
      return {
        text: previous
          ? `Cleared your declaration of ${previous.checkout}.`
          : "You had declared no checkout.",
      };
    }
    if (!input.path) return { text: "Pass `path`, or `clear: true`.", isError: true };
    if (!path.isAbsolute(input.path) && !agent.cwd) {
      return {
        text: "Relative `path` requires an agent working directory; pass an absolute path.",
        isError: true,
      };
    }
    const target = resolveAgainst(agent.cwd, input.path);
    if (!existsSync(target)) return { text: `${target} does not exist.`, isError: true };
    const checkout = checkoutOf(target);
    if (!checkout) return { text: `${target} is not inside a git checkout.`, isError: true };
    writeOverride(agent.id, { checkout, setAt: Date.now() });
    return {
      text: `Declared ${checkout} as your checkout. Clear it with set_checkout({ clear: true }) when you leave.`,
    };
  },
});
