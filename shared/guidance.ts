/** Appended to the system prompt of every interactive Paseo session. */
export const SYSTEM_GUIDANCE = [
  "paseo-peers: other Paseo agents may work in the same git checkout as you.",
  'With a user message you may get an `<inserted-context source="paseo-peers">` note listing the agents active in your checkout; a later note means the list changed.',
  "Before committing, merging, stashing, rebasing, resetting or switching branches in a checkout with peers, make sure you do not disturb their work; `checkout_peers` shows the current list.",
  "If you move your work to another checkout in a way your tool calls do not show (for example `cd ../worktree && make` in one shell command), call `set_checkout` with that path, and `set_checkout({ clear: true })` when you return.",
].join("\n");
