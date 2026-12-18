/** Appended to the system prompt of every interactive Paseo session. */
export const SYSTEM_GUIDANCE = [
  "paseo-peers: other Paseo agents may work in the same git checkout as you.",
  'Peer notes (`<inserted-context source="paseo-peers">`) arrive only with user messages, never mid-turn; a later note means the list changed, and a peer may still join mid-turn.',
  "Before committing, merging, stashing, rebasing, resetting or switching branches, check `checkout_peers` if unsure and make sure you do not disturb their work.",
  'If you work in another checkout in a way your tool calls do not show (for example a script or Makefile that changes directory internally, `cd "$WT"`, or an editor outside the harness), call `set_checkout` with that path, and `set_checkout({ clear: true })` when you return.',
].join("\n");
