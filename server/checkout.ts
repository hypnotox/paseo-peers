import { realpathSync, statSync } from "node:fs";
import path from "node:path";

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 512;

export interface CheckoutCacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

/**
 * Bounded, short-TTL memoization of directory → git checkout lookups for
 * long-lived integrations (omp, OpenCode). Entries expire so `git init` or
 * worktree changes take effect without restarting the harness.
 */
export class CheckoutCache {
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, { value: string | undefined; expiresAt: number }>();

  constructor(options: CheckoutCacheOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#now = options.now ?? Date.now;
  }

  lookup(directory: string): { readonly value: string | undefined } | undefined {
    const entry = this.#entries.get(directory);
    if (entry === undefined) return undefined;
    if (this.#now() >= entry.expiresAt) {
      this.#entries.delete(directory);
      return undefined;
    }
    this.#entries.delete(directory);
    this.#entries.set(directory, entry);
    return { value: entry.value };
  }

  remember(directory: string, value: string | undefined): void {
    this.#entries.delete(directory);
    if (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(directory, { value, expiresAt: this.#now() + this.#ttlMs });
  }
}

export type PathCheckoutCache = CheckoutCache | Map<string, string | undefined>;

function cacheLookup(
  cache: PathCheckoutCache | undefined,
  directory: string,
): { readonly value: string | undefined } | undefined {
  if (cache === undefined) return undefined;
  if (cache instanceof CheckoutCache) return cache.lookup(directory);
  return cache.has(directory) ? { value: cache.get(directory) } : undefined;
}

function cacheRemember(
  cache: PathCheckoutCache | undefined,
  directory: string,
  value: string | undefined,
): void {
  if (cache === undefined) return;
  if (cache instanceof CheckoutCache) cache.remember(directory, value);
  else cache.set(directory, value);
}

/**
 * The checkout a path belongs to: the real path of the nearest directory at or
 * above it that holds `.git` (a directory in a main checkout, a file in a
 * linked worktree or submodule). Undefined outside git. Runs no `git` process,
 * since hooks call it on every tool call.
 */
export function checkoutOf(target: string, cache?: PathCheckoutCache): string | undefined {
  let directory: string;
  try {
    const real = realpathSync(target);
    directory = statSync(real).isDirectory() ? real : path.dirname(real);
  } catch {
    // A deleted file or a path not created yet: start from the nearest existing ancestor.
    directory = nearestExisting(path.resolve(target));
    if (directory === "") return undefined;
  }
  const cached = cacheLookup(cache, directory);
  if (cached !== undefined) return cached.value;
  let current = directory;
  for (;;) {
    try {
      statSync(path.join(current, ".git"));
      cacheRemember(cache, directory, current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        cacheRemember(cache, directory, undefined);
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
