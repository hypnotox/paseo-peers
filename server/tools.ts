import { existsSync } from "node:fs";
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
    "Lists the other Paseo agents active in the git checkouts you work in (running, or active in the last 5 minutes), " +
    "so you can coordinate before committing, merging, stashing, rebasing or switching branches.",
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
    "Declares the git checkout (for example a worktree) you now work in, when your tool calls do not show it, " +
    "such as `cd ../wt && make` inside one shell command. Other agents then see you there instead of in the " +
    "checkout you started in. Pass `clear: true` when you return. A declaration whose path is removed lapses.",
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
