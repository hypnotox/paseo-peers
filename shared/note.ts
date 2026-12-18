import type { Peer, PeerView } from "./model.ts";

/** Wraps text paseo-peers inserts into an agent's context, so the agent can tell it from user text. */
function insertedContext(body: string): string {
  return `<inserted-context source="paseo-peers">\n${body}\n</inserted-context>`;
}

export const PEER_ADVICE =
  "Commits need no coordination when they include only your changes and leave others' staging intact.\n" +
  "Coordinate only if you could disrupt others' work, for example by editing the same lines, merging, stashing, rebasing, resetting or switching branches.";
export const PEER_LOOKUP = "Use `checkout_peers` if unsure who's active.";
const SET_CHECKOUT_ONLY = "`set_checkout` declares a checkout your tool calls do not show.";
const BOTH_TOOLS = `${PEER_LOOKUP} ${SET_CHECKOUT_ONLY}`;

export type AdviceMode = "full" | "without-tools" | "set-checkout-only";

function adviceFor(mode: AdviceMode): string {
  if (mode === "without-tools") return PEER_ADVICE;
  return `${PEER_ADVICE}\n${mode === "set-checkout-only" ? SET_CHECKOUT_ONLY : BOTH_TOOLS}`;
}

function shortId(id: string): string {
  return id.slice(0, 7);
}

function quoted(title: string | null, id: string): string {
  return title ? `"${title}" (${shortId(id)})` : `agent ${shortId(id)}`;
}

function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 1 ? "just now" : `${minutes}m ago`;
}

function peerLine(peer: Peer, now: number): string {
  const facts: string[] = [];
  if (peer.provider) facts.push(peer.provider);
  facts.push(`agent ${shortId(peer.agentId)}`);
  if (peer.parent) facts.push(`child of ${quoted(peer.parent.title, peer.parent.id)}`);
  if (peer.status === "running") facts.push("running");
  else if (peer.backgroundCount > 0) facts.push("background work");
  else if (peer.lastActiveAt !== null) facts.push(`last active ${ago(now - peer.lastActiveAt)}`);
  const extras: string[] = [];
  if (peer.subagents > 0) {
    const count = `${peer.subagents} subagent${peer.subagents === 1 ? "" : "s"}`;
    extras.push(peer.viaSubagentsOnly ? `via ${count}` : `${count} active here`);
  }
  const name = peer.title ? `"${peer.title}"` : "Untitled agent";
  return `- ${name} (${facts.join(", ")}${extras.length ? `; ${extras.join(", ")}` : ""})`;
}

/**
 * What an announcement compares: the peer ids per checkout that has peers.
 * Titles, run state and subagent counts do not make a new announcement.
 */
export function viewKey(view: PeerView): string {
  const parts: string[] = [];
  for (const checkout of [...view.checkouts].sort()) {
    const ids = (view.peers.get(checkout) ?? []).map((peer) => peer.agentId).sort();
    if (ids.length > 0) parts.push(`${checkout}=${ids.join(",")}`);
  }
  return parts.join(";");
}

export interface NoteOptions {
  /** True when the note reports a change (adds "anymore" to the all-clear). */
  readonly asChange?: boolean;
  readonly advice?: AdviceMode;
}

/**
 * The note body for a view: peers grouped by checkout, or the all-clear when
 * none are left (`asChange` says they left; otherwise it states the present).
 */
export function noteBody(view: PeerView, now: number, options: NoteOptions = {}): string {
  const { asChange = true, advice = "full" } = options;
  const withPeers = view.checkouts.filter((checkout) => (view.peers.get(checkout) ?? []).length);
  if (withPeers.length === 0) {
    const where = view.checkouts.length ? ` (${view.checkouts.join(", ")})` : "";
    return `No other Paseo agents are active in your checkout${view.checkouts.length > 1 ? "s" : ""}${where}${asChange ? " anymore" : ""}.`;
  }
  const sections = withPeers.map((checkout) => {
    const lines = (view.peers.get(checkout) ?? []).map((peer) => peerLine(peer, now));
    return [`Other Paseo agents active in ${checkout}:`, ...lines].join("\n");
  });
  return [...sections, adviceFor(advice)].join("\n");
}

/** What an agent was last told, per harness session. */
export interface Announced {
  /** The harness session the agent was told in. */
  readonly session: string;
  /** The session's compaction marker when it was told; a new marker means it forgot. */
  readonly epoch: string;
  readonly key: string;
}

/**
 * Decides whether a user prompt carries a note: on a session's first prompt (or
 * the first after compaction) when peers exist, and afterwards whenever the peer
 * set changed. Returns the note and the state to save, or no note and the state.
 */
export function announce(
  view: PeerView,
  previous: Announced | undefined,
  session: string,
  epoch: string,
  now: number,
  advice: AdviceMode = "full",
): { note: string | undefined; next: Announced } {
  const key = viewKey(view);
  const next = { session, epoch, key };
  const fresh = previous === undefined || previous.session !== session || previous.epoch !== epoch;
  if (fresh) {
    return { note: key ? insertedContext(noteBody(view, now, { advice })) : undefined, next };
  }
  if (key === previous.key) return { note: undefined, next };
  return { note: insertedContext(noteBody(view, now, { advice })), next };
}
