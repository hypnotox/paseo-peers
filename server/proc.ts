import { readFileSync } from "node:fs";

/**
 * A process identity: its PID and, where `/proc` is readable, its start time
 * in clock ticks to guard against PID reuse (`null` when `/proc` is unavailable).
 */
export interface ProcessRef {
  readonly pid: number;
  readonly start: string | null;
}

/** Field 22 of `/proc/<pid>/stat` (start time), or undefined when the process is gone or not on Linux. */
function processStart(pid: number, procRoot = "/proc"): string | undefined {
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, "utf8");
    // The command name (field 2) may hold spaces and parentheses; fields resume after the last ')'.
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    const rest = stat.slice(close + 2).split(" ");
    return rest[19]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

function parentOf(pid: number, procRoot = "/proc"): number | undefined {
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    const ppid = Number(stat.slice(close + 2).split(" ")[1]);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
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
  const start = processStart(pid, procRoot);
  if (start !== undefined) return { pid, start };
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
    const parent = parentOf(pid, procRoot);
    if (parent === undefined) break;
    pid = parent;
  }
  return refOf(found ?? process.ppid, procRoot);
}

/** True while the process still runs, judged by PID and start time where `/proc` exists, else `kill -0`. */
export function isAlive(ref: ProcessRef, procRoot = "/proc"): boolean {
  if (!Number.isInteger(ref.pid) || ref.pid <= 0) return false;
  if (ref.start !== null) {
    const start = processStart(ref.pid, procRoot);
    if (start !== undefined) return start === ref.start;
  }
  return pidExists(ref.pid);
}
