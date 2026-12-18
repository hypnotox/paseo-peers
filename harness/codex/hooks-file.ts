// Edits Codex's user-level `hooks.json` so it runs the installed peers hook.
// Codex keys a hook's trust by its event and position (`<file>:<event>:<group>:<handler>`),
// so other tools' hooks must never move: new groups go last, removals only drop ours.
import { singleCommandWords } from "../command.ts";
import { isRecord } from "../stdin.ts";

/** The events the hook handles: tool calls record signals, user prompts get the note. */
export const HOOK_EVENTS = ["PostToolUse", "UserPromptSubmit"] as const;
type HookEvent = (typeof HOOK_EVENTS)[number];

/** Where a handler sits in `hooks.json`. */
export interface HookPosition {
  readonly event: HookEvent;
  readonly group: number;
  readonly handler: number;
}

type Document = Record<string, unknown>;

/** The handler definition. Changing any field makes Codex ask for review again. */
function peersHandler(command: string): Document {
  // A hung hook would hold up the model; Codex's own default is ten minutes.
  return { type: "command", command, timeout: 10 };
}

/** The shell command that runs the installed script, quoted for POSIX shells and fish. */
export function hookCommand(scriptPath: string): string {
  return `node '${scriptPath.replaceAll("'", "'\\''")}'`;
}

function groupsOf(document: Document, event: HookEvent): unknown[] {
  const hooks = isRecord(document.hooks) ? document.hooks : {};
  const groups = hooks[event];
  return Array.isArray(groups) ? groups : [];
}

function handlersOf(group: unknown): unknown[] {
  return isRecord(group) && Array.isArray(group.hooks) ? group.hooks : [];
}

/** Whether a shell command runs the installed hook script, whatever the quoting. */
export function runsPeersHook(command: string | undefined, scriptPath: string): boolean {
  if (command === undefined) return false;
  if (command === hookCommand(scriptPath)) return true;
  const words = singleCommandWords(command);
  if (words === undefined || words.length !== 2) return false;
  const [binary, target] = words;
  return (binary === "node" || binary?.endsWith("/node") === true) && target === scriptPath;
}

/** Whether a handler runs the installed script, recognized by its path whatever the quoting. */
function runsScript(hook: unknown, scriptPath: string): boolean {
  return (
    isRecord(hook) && typeof hook.command === "string" && runsPeersHook(hook.command, scriptPath)
  );
}

/** Every handler, of any of the hook's events, that runs the installed script. */
export function findPeersHooks(document: Document, scriptPath: string): HookPosition[] {
  const positions: HookPosition[] = [];
  for (const event of HOOK_EVENTS) {
    for (const [group, entry] of groupsOf(document, event).entries()) {
      for (const [handler, hook] of handlersOf(entry).entries()) {
        if (runsScript(hook, scriptPath)) positions.push({ event, group, handler });
      }
    }
  }
  return positions;
}

function withGroups(document: Document, event: HookEvent, groups: unknown[]): Document {
  const hooks = isRecord(document.hooks) ? { ...document.hooks } : {};
  if (groups.length > 0) hooks[event] = groups;
  else delete hooks[event];
  return { ...document, hooks };
}

export type EventAction = "added" | "updated" | "kept";

/** One event's groups with the handler in place, and what changed. */
function withHandler(
  groups: unknown[],
  scriptPath: string,
  handler: Document,
): { groups: unknown[]; action: EventAction } {
  const index = groups.findIndex((group) =>
    handlersOf(group).some((hook) => runsScript(hook, scriptPath)),
  );
  // A matcher-less group last: it matches every tool and shifts no other hook.
  if (index === -1) return { groups: [...groups, { hooks: [handler] }], action: "added" };
  const group = groups[index] as Document;
  const handlers = [...handlersOf(group)];
  const position = handlers.findIndex((hook) => runsScript(hook, scriptPath));
  const changed = JSON.stringify(handlers[position]) !== JSON.stringify(handler);
  handlers[position] = handler;
  return {
    groups: groups.map((entry, at) => (at === index ? { ...group, hooks: handlers } : entry)),
    action: changed ? "updated" : "kept",
  };
}

export interface Installation {
  readonly document: Document;
  /** The events whose handler was added or brought to the current definition. */
  readonly changed: readonly HookEvent[];
  /** What happened for each event: added in a new group, updated in place, or kept unchanged. */
  readonly actions: Readonly<Record<HookEvent, EventAction>>;
}

/**
 * The document with a handler for every hook event. An existing handler for
 * the script keeps its position, so its trust key stays the same, and is
 * brought to the current definition; a missing one goes into a new last group.
 */
export function withPeersHooks(
  document: Document,
  scriptPath: string,
  command: string,
): Installation {
  let result = document;
  const changed: HookEvent[] = [];
  const actions = {} as Record<HookEvent, EventAction>;
  for (const event of HOOK_EVENTS) {
    const update = withHandler(groupsOf(result, event), scriptPath, peersHandler(command));
    result = withGroups(result, event, update.groups);
    actions[event] = update.action;
    if (update.action !== "kept") changed.push(event);
  }
  return { document: result, changed, actions };
}

/**
 * The document without any handler for the script; groups left empty are
 * removed. Hooks after a removed group move up a position, and Codex asks
 * the user to review them again.
 */
export function withoutPeersHooks(document: Document, scriptPath: string): Document {
  let result = document;
  for (const event of HOOK_EVENTS) {
    const groups = groupsOf(result, event).flatMap((entry) => {
      const kept = handlersOf(entry).filter((hook) => !runsScript(hook, scriptPath));
      if (kept.length === handlersOf(entry).length) return [entry];
      return kept.length === 0 ? [] : [{ ...(entry as Document), hooks: kept }];
    });
    result = withGroups(result, event, groups);
  }
  return result;
}
