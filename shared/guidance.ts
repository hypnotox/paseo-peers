import { PEER_ADVICE, PEER_LOOKUP } from "./note.ts";

/** Appended to the system prompt of every interactive Paseo session. */
export const SYSTEM_GUIDANCE = [
  'Peer notes (`<inserted-context source="paseo-peers">`) list other Paseo agents active in your git checkout. Updates arrive only with user prompts.',
  `Peers can join mid-turn. ${PEER_LOOKUP}`,
  PEER_ADVICE,
  'If you work in another checkout and your tool calls do not show it (for example a script changes directory internally or you run `cd "$WT"`), call `set_checkout` with that path and `set_checkout({ clear: true })` when you return.',
].join("\n");
