import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentInfo, AgentStatus, Override, Signal, SignalKind } from "../shared/model.ts";
import type { Announced } from "../shared/note.ts";
import type { ProcessRef } from "./proc.ts";

/**
 * The registry directory. A fixed path rather than `$XDG_STATE_HOME`, because
 * the Paseo daemon and the harness processes must agree on it whatever their
 * environments; `PASEO_PEERS_STATE_DIR` moves it for tests.
 */
function stateDir(): string {
  return (
    process.env.PASEO_PEERS_STATE_DIR || path.join(homedir(), ".local", "state", "paseo-peers")
  );
}

/** Agent ids, instance keys and hashes become path segments; keep them inside the directory. */
function segment(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9_.-]/g, "_");
  return safe === "" || safe === "." || safe === ".." ? "_" : safe.slice(0, 120);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Writes through a temporary file and a rename, so no reader sees a half-written file. */
function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value));
  renameSync(temporary, file);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function parseProcessRef(value: unknown): ProcessRef | null {
  if (!isRecord(value)) return null;
  if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0) return null;
  if (typeof value.start === "string") return { pid: value.pid, start: value.start };
  if (value.start === null) return { pid: value.pid, start: null };
  return null;
}

// ---------------------------------------------------------------- signals

export interface SignalRecord extends Signal {
  readonly process: ProcessRef | null;
  readonly sessionId: string | null;
}

/** A rewrite of the same signal file within this time is skipped; precision is not worth the writes. */
const REWRITE_AFTER_MS = 10_000;

function signalFile(agentId: string, instance: string, kind: SignalKind, checkout: string): string {
  const digest = createHash("sha256").update(`${kind}\0${checkout}`).digest("hex").slice(0, 24);
  return path.join(stateDir(), "signals", segment(agentId), segment(instance), `${digest}.json`);
}

function sameProcess(a: ProcessRef | null, b: ProcessRef | null): boolean {
  return a?.pid === b?.pid && a?.start === b?.start;
}

function shouldSkipRewrite(file: string, record: SignalRecord): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return false;
  }
  if (record.at < mtimeMs || record.at - mtimeMs >= REWRITE_AFTER_MS) return false;
  const existing = parseSignal(readJson(file));
  if (existing === undefined) return false;
  // A restarted harness process within 10 s must replace the dead process ref immediately.
  if (!sameProcess(existing.process, record.process)) return false;
  if (record.kind !== "target") return true;
  const override = readOverride(record.agentId);
  if (
    override === undefined ||
    override.checkout === record.checkout ||
    record.at < override.setAt
  ) {
    return true;
  }
  // A target signal elsewhere counts only when `at >= override.setAt`; do not skip
  // a rewrite that crosses that boundary from a pre-override signal to a post-override one.
  return existing.at >= override.setAt;
}

/**
 * Records that an instance was seen in a checkout. One file per agent,
 * instance, kind and checkout, so parallel hooks never overwrite each other's
 * checkouts.
 */
export function writeSignal(record: SignalRecord): void {
  const file = signalFile(record.agentId, record.instance, record.kind, record.checkout);
  if (shouldSkipRewrite(file, record)) return;
  writeJson(file, record);
}

function parseSignal(value: unknown): SignalRecord | undefined {
  if (!isRecord(value)) return undefined;
  const agentId = str(value.agentId);
  const instance = str(value.instance);
  const checkout = str(value.checkout);
  const kind = value.kind === "cwd" || value.kind === "target" ? value.kind : undefined;
  const at = typeof value.at === "number" ? value.at : undefined;
  if (!agentId || !instance || !checkout || !kind || at === undefined) return undefined;
  const processRef = parseProcessRef(value.process);
  return {
    agentId,
    instance,
    checkout,
    kind,
    at,
    harness: nonEmptyStr(value.harness) ?? "unknown",
    process: processRef,
    sessionId: nonEmptyStr(value.sessionId) ?? null,
  };
}

function listDir(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

/** Every signal on record; unreadable files are skipped. */
export function readSignals(): SignalRecord[] {
  const root = path.join(stateDir(), "signals");
  const signals: SignalRecord[] = [];
  for (const agent of listDir(root)) {
    for (const instance of listDir(path.join(root, agent))) {
      for (const name of listDir(path.join(root, agent, instance))) {
        if (!name.endsWith(".json")) continue;
        const signal = parseSignal(readJson(path.join(root, agent, instance, name)));
        if (signal) signals.push(signal);
      }
    }
  }
  return signals;
}

/** Removes signal files older than `before` (ms since the epoch); the plugin calls this. */
export function pruneSignals(before: number): void {
  const root = path.join(stateDir(), "signals");
  for (const agent of listDir(root)) {
    for (const instance of listDir(path.join(root, agent))) {
      const directory = path.join(root, agent, instance);
      for (const name of listDir(directory)) {
        const file = path.join(directory, name);
        try {
          if (statSync(file).mtimeMs < before) rmSync(file, { force: true });
        } catch {
          // Already gone.
        }
      }
      removeIfEmpty(directory);
    }
    removeIfEmpty(path.join(root, agent));
  }
}

/** Removes a directory only while it is empty, so a hook writing into it meanwhile wins. */
function removeIfEmpty(directory: string): void {
  try {
    rmdirSync(directory);
  } catch {
    // Not empty, or already gone.
  }
}

// ---------------------------------------------------------------- agents snapshot

export interface Snapshot {
  readonly daemon: ProcessRef | null;
  readonly updatedAt: number;
  readonly agents: readonly AgentInfo[];
}

function agentsFile(): string {
  return path.join(stateDir(), "agents.json");
}

const STATUSES = new Set<AgentStatus>(["initializing", "idle", "running", "error", "closed"]);

function parseAgent(value: unknown): AgentInfo | undefined {
  if (!isRecord(value)) return undefined;
  const id = str(value.id);
  const status = str(value.status) as AgentStatus | undefined;
  if (!id || !status || !STATUSES.has(status)) return undefined;
  return {
    id,
    title: str(value.title) ?? null,
    provider: nonEmptyStr(value.provider) ?? "unknown",
    status,
    backgroundCount: typeof value.backgroundCount === "number" ? value.backgroundCount : 0,
    parentAgentId: nonEmptyStr(value.parentAgentId) ?? null,
    cwd: str(value.cwd) ?? "",
    sessionId: nonEmptyStr(value.sessionId) ?? null,
    predecessor: nonEmptyStr(value.predecessor) ?? null,
  };
}

export function readSnapshot(): Snapshot | undefined {
  const value = readJson(agentsFile());
  if (!isRecord(value) || !Array.isArray(value.agents)) return undefined;
  return {
    daemon: parseProcessRef(value.daemon),
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    agents: value.agents.map(parseAgent).filter((agent) => agent !== undefined),
  };
}

export function writeSnapshot(snapshot: Snapshot): void {
  writeJson(agentsFile(), snapshot);
}

export function removeSnapshot(): void {
  rmSync(agentsFile(), { force: true });
}

// ---------------------------------------------------------------- overrides

function overrideFile(agentId: string): string {
  return path.join(stateDir(), "overrides", `${segment(agentId)}.json`);
}

function parseOverride(value: unknown): (Override & { agentId?: string }) | undefined {
  if (!isRecord(value)) return undefined;
  const checkout = nonEmptyStr(value.checkout);
  if (!checkout || typeof value.setAt !== "number") return undefined;
  const agentId = nonEmptyStr(value.agentId);
  return agentId ? { agentId, checkout, setAt: value.setAt } : { checkout, setAt: value.setAt };
}

export function readOverride(agentId: string): Override | undefined {
  const parsed = parseOverride(readJson(overrideFile(agentId)));
  return parsed ? { checkout: parsed.checkout, setAt: parsed.setAt } : undefined;
}

export function readOverrides(): Map<string, Override> {
  const overrides = new Map<string, Override>();
  const dir = path.join(stateDir(), "overrides");
  for (const name of listDir(dir)) {
    if (!name.endsWith(".json")) continue;
    const parsed = parseOverride(readJson(path.join(dir, name)));
    if (!parsed) continue;
    const agentId = parsed.agentId ?? name.slice(0, -".json".length);
    overrides.set(agentId, { checkout: parsed.checkout, setAt: parsed.setAt });
  }
  return overrides;
}

export function writeOverride(agentId: string, override: Override): void {
  writeJson(overrideFile(agentId), { agentId, ...override });
}

export function clearOverride(agentId: string): void {
  rmSync(overrideFile(agentId), { force: true });
}

// ---------------------------------------------------------------- announcements

/**
 * One record per agent and harness session: a nested session that inherits the
 * agent's `PASEO_AGENT_ID` (a `claude -p` run from its shell) keeps its own.
 */
function announcedFile(agentId: string, session: string): string {
  const digest = createHash("sha256").update(session).digest("hex").slice(0, 24);
  return path.join(stateDir(), "notified", segment(agentId), `${digest}.json`);
}

export function readAnnounced(agentId: string, session: string): Announced | undefined {
  const value = readJson(announcedFile(agentId, session));
  if (!isRecord(value)) return undefined;
  const epoch = str(value.epoch);
  const key = str(value.key);
  return value.session === session && epoch !== undefined && key !== undefined
    ? { session, epoch, key }
    : undefined;
}

export function writeAnnounced(agentId: string, announced: Announced): void {
  writeJson(announcedFile(agentId, announced.session), announced);
}

/** Makes the session's next user prompt count as its first, as after compaction. */
export function forgetAnnounced(agentId: string, session: string): void {
  rmSync(announcedFile(agentId, session), { force: true });
}

// ---------------------------------------------------------------- cleanup

/** Forgets everything about an archived or removed agent. */
export function forgetAgent(agentId: string): void {
  const id = segment(agentId);
  rmSync(path.join(stateDir(), "signals", id), { recursive: true, force: true });
  rmSync(overrideFile(agentId), { force: true });
  rmSync(path.join(stateDir(), "notified", id), { recursive: true, force: true });
}
