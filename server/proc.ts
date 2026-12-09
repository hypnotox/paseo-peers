import { readFileSync } from "node:fs";

/** A process identity that survives PID reuse: its PID and its start time in clock ticks. */
export interface ProcessRef {
  readonly pid: number;
  readonly start: string;
}

/** Field 22 of `/proc/<pid>/stat` (start time), or undefined when the process is gone or not on Linux. */
function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) may hold spaces and parentheses; fields resume after the last ')'.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return rest[19];
  } catch {
    return undefined;
  }
}

function parentOf(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
  } catch {
    return undefined;
  }
}

function hasEnv(pid: number, entry: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(entry);
  } catch {
    return false;
  }
}

export function refOf(pid: number): ProcessRef | undefined {
  const start = processStart(pid);
  return start === undefined ? undefined : { pid, start };
}

/**
 * The harness process a command hook runs under: the topmost ancestor whose
 * environment holds `PASEO_AGENT_ID=<agentId>`. The hook's own parent may be a
 * short-lived shell (fish does not exec its last command), and the process that
 * started the harness (the Paseo daemon) lacks the variable.
 */
export function harnessProcess(agentId: string): ProcessRef | undefined {
  const entry = `PASEO_AGENT_ID=${agentId}`;
  let found: number | undefined;
  let pid = process.ppid;
  for (let depth = 0; depth < 16 && pid > 1; depth++) {
    if (!hasEnv(pid, entry)) break;
    found = pid;
    const parent = parentOf(pid);
    if (parent === undefined) break;
    pid = parent;
  }
  return refOf(found ?? process.ppid);
}

/** True while the process still runs, judged by PID and start time where `/proc` exists. */
export function isAlive(ref: ProcessRef): boolean {
  const start = processStart(ref.pid);
  if (start !== undefined) return start === ref.start;
  try {
    process.kill(ref.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
