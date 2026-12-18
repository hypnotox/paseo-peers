import { existsSync, readFileSync } from "node:fs";

/**
 * A process identity: its PID and, where `/proc` is readable, its start time
 * in clock ticks to guard against PID reuse (`null` when `/proc` is unavailable).
 */
export interface ProcessRef {
  readonly pid: number;
  readonly start: string | null;
}

interface ProcStat {
  readonly state: string;
  readonly ppid: number;
  readonly start: string;
}

function isDeadState(state: string): boolean {
  return state === "Z" || state === "X";
}

/** Parses state (field 3), ppid (field 4) and start time (field 22) from `/proc/<pid>/stat`. */
function readProcStat(pid: number, procRoot = "/proc"): ProcStat | undefined {
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, "utf8");
    // The command name (field 2) may hold spaces and parentheses; fields resume after the last ')'.
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    const rest = stat.slice(close + 2).split(" ");
    const state = rest[0]?.trim();
    const ppid = Number(rest[1]);
    const start = rest[19]?.trim();
    if (!state || !Number.isInteger(ppid) || ppid < 0 || !start) return undefined;
    return { state, ppid, start };
  } catch {
    return undefined;
  }
}

function hasEnv(pid: number, entry: string, procRoot = "/proc"): boolean {
  try {
    return readFileSync(`${procRoot}/${pid}/environ`, "utf8").split("\0").includes(entry);
  } catch {
    return false;
  }
}

function pidExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Reference to a live process: includes its `/proc` start time when readable,
 * otherwise falls back to `{ pid, start: null }` while `kill -0` confirms it exists.
 */
export function refOf(pid: number, procRoot = "/proc"): ProcessRef | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const stat = readProcStat(pid, procRoot);
  if (stat !== undefined) return isDeadState(stat.state) ? undefined : { pid, start: stat.start };
  if (existsSync(procRoot)) return undefined;
  return pidExists(pid) ? { pid, start: null } : undefined;
}

/**
 * The harness process a command hook runs under: the topmost ancestor whose
 * environment holds `PASEO_AGENT_ID=<agentId>`. The hook's own parent may be a
 * short-lived shell (fish does not exec its last command), and the process that
 * started the harness (the Paseo daemon) lacks the variable.
 */
export function harnessProcess(agentId: string, procRoot = "/proc"): ProcessRef | undefined {
  const entry = `PASEO_AGENT_ID=${agentId}`;
  let found: number | undefined;
  let pid = process.ppid;
  for (let depth = 0; depth < 16 && pid > 1; depth++) {
    if (!hasEnv(pid, entry, procRoot)) break;
    found = pid;
    const parent = readProcStat(pid, procRoot)?.ppid;
    if (parent === undefined || parent <= 0) break;
    pid = parent;
  }
  if (found !== undefined) return refOf(found, procRoot);
  // Never attribute signals to PID 1 if an async hook was reparented after the harness died.
  return process.ppid > 1 ? refOf(process.ppid, procRoot) : undefined;
}

/** True while the process still runs, judged by PID and start time where `/proc` exists, else `kill -0`. */
export function isAlive(ref: ProcessRef, procRoot = "/proc"): boolean {
  if (!Number.isInteger(ref.pid) || ref.pid <= 0) return false;
  const stat = readProcStat(ref.pid, procRoot);
  if (stat !== undefined) {
    if (isDeadState(stat.state)) return false;
    return ref.start === null || stat.start === ref.start;
  }
  if (ref.start !== null && existsSync(procRoot)) return false;
  return pidExists(ref.pid);
}
