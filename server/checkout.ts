import { realpathSync, statSync } from "node:fs";
import path from "node:path";

/**
 * The checkout a path belongs to: the real path of the nearest directory at or
 * above it that holds `.git` (a directory in a main checkout, a file in a
 * linked worktree or submodule). Undefined outside git. Runs no `git` process,
 * since hooks call it on every tool call.
 */
export function checkoutOf(
  target: string,
  cache?: Map<string, string | undefined>,
): string | undefined {
  let directory: string;
  try {
    const real = realpathSync(target);
    directory = statSync(real).isDirectory() ? real : path.dirname(real);
  } catch {
    // A deleted file or a path not created yet: start from the nearest existing ancestor.
    directory = nearestExisting(path.resolve(target));
    if (directory === "") return undefined;
  }
  const cached = cache?.get(directory);
  if (cached !== undefined || cache?.has(directory)) return cached;
  let current = directory;
  for (;;) {
    try {
      statSync(path.join(current, ".git"));
      cache?.set(directory, current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        cache?.set(directory, undefined);
        return undefined;
      }
      current = parent;
    }
  }
}

function nearestExisting(start: string): string {
  let current = start;
  for (;;) {
    try {
      const real = realpathSync(current);
      return statSync(real).isDirectory() ? real : path.dirname(real);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return "";
      current = parent;
    }
  }
}

/** Resolves a tool's path argument against the directory the tool ran in. */
export function resolveAgainst(cwd: string, target: string): string {
  return path.isAbsolute(target) ? target : path.resolve(cwd, target);
}
