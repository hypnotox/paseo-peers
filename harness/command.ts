import path from "node:path";

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const COMMAND_PREFIXES = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{"]);

/** Global `git` options that consume the following argument before the subcommand. */
const GIT_ARG_FLAGS = new Set([
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
]);

const CD_FLAGS = new Set(["-L", "-P", "-e", "-@"]);
const PUSHD_ROTATION = /^[+-]\d+$/;
const DIGITS_ONLY = /^\d+$/;

interface Heredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

type SegmentAfter = "start" | "seq" | "break";

type ShellItem =
  | { readonly kind: "cmd"; readonly words: string[]; readonly after: SegmentAfter }
  | { readonly kind: "subshell"; readonly items: ShellItem[]; readonly after: SegmentAfter };

interface ScanResult {
  readonly items: ShellItem[];
  readonly nextIndex: number;
  readonly balanced: boolean;
  readonly hadHeredoc: boolean;
  readonly hasSeparator: boolean;
}

function skipHeredocs(text: string, start: number, heredocs: readonly Heredoc[]): number {
  let i = start;
  for (const { delimiter, stripTabs } of heredocs) {
    while (i < text.length) {
      const newline = text.indexOf("\n", i);
      const end = newline < 0 ? text.length : newline;
      let line = text.slice(i, end);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (stripTabs) line = line.replace(/^\t+/, "");
      i = newline < 0 ? text.length : newline + 1;
      if (line === delimiter) break;
    }
  }
  return i;
}

/**
 * Scans a POSIX shell fragment into command segments and nested subshells/command
 * substitutions, honoring single quotes, double quotes (including nested `$(...)`),
 * backslash escapes, comments, redirections, and heredoc bodies.
 */
function scanShell(text: string, start: number, stopOnCloseParen: boolean): ScanResult {
  const items: ShellItem[] = [];
  let words: string[] = [];
  let current = "";
  let started = false;
  let quotedWord = false;
  let quote: "'" | '"' | undefined;
  let after: SegmentAfter = "start";
  const heredocs: Heredoc[] = [];
  let expectHeredoc: { stripTabs: boolean } | undefined;
  let expectRedirTarget = false;
  let hadHeredoc = false;
  let hasSeparator = false;

  const finishWord = () => {
    if (!started) return;
    if (expectHeredoc) {
      heredocs.push({ delimiter: current, stripTabs: expectHeredoc.stripTabs });
      expectHeredoc = undefined;
    } else if (expectRedirTarget) {
      expectRedirTarget = false;
    } else {
      words.push(current);
    }
    current = "";
    started = false;
    quotedWord = false;
  };

  const finishSegment = (nextAfter: SegmentAfter) => {
    finishWord();
    expectRedirTarget = false;
    if (words.length > 0) {
      items.push({ kind: "cmd", words, after });
      words = [];
    }
    after = nextAfter;
  };

  let i = start;
  while (i < text.length) {
    const char = text.charAt(i);
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else current += char;
      i++;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = undefined;
        i++;
      } else if (char === "$" && text[i + 1] === "(") {
        // Parse `$(...)` with its own quoting and heredoc state so inner quotes never flip outer parity.
        const inner = scanShell(text, i + 2, true);
        items.push({ kind: "subshell", items: inner.items, after });
        hadHeredoc ||= inner.hadHeredoc;
        hasSeparator = true;
        i = inner.nextIndex;
        if (!inner.balanced) {
          return { items, nextIndex: i, balanced: false, hadHeredoc, hasSeparator };
        }
        current += "$()";
      } else if (char === "\\" && i + 1 < text.length) {
        const next = text.charAt(i + 1);
        if (next === "\n") {
          i += 2;
        } else if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 2;
        } else {
          current += char;
          i++;
        }
      } else {
        current += char;
        i++;
      }
      continue;
    }

    // Outside quotes.
    if (char === "\\") {
      if (i + 1 < text.length) {
        const next = text.charAt(i + 1);
        if (next !== "\n") {
          current += next;
          started = true;
          quotedWord = true;
        }
        i += 2;
      } else {
        current += char;
        started = true;
        i++;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      quotedWord = true;
      i++;
      continue;
    }
    if (char === "#" && !started) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (char === "$" && text[i + 1] === "(") {
      const inner = scanShell(text, i + 2, true);
      items.push({ kind: "subshell", items: inner.items, after });
      hadHeredoc ||= inner.hadHeredoc;
      hasSeparator = true;
      i = inner.nextIndex;
      if (!inner.balanced) {
        return { items, nextIndex: i, balanced: false, hadHeredoc, hasSeparator };
      }
      current += "$()";
      started = true;
      continue;
    }
    if (char === "(") {
      const subshellAfter: SegmentAfter = words.length > 0 || started ? "break" : after;
      finishSegment("break");
      hasSeparator = true;
      const inner = scanShell(text, i + 1, true);
      items.push({ kind: "subshell", items: inner.items, after: subshellAfter });
      hadHeredoc ||= inner.hadHeredoc;
      i = inner.nextIndex;
      if (!inner.balanced) {
        return { items, nextIndex: i, balanced: false, hadHeredoc, hasSeparator };
      }
      after = subshellAfter === "break" ? "break" : "seq";
      continue;
    }
    if (char === ")") {
      finishSegment("break");
      hasSeparator = true;
      if (stopOnCloseParen) {
        return { items, nextIndex: i + 1, balanced: true, hadHeredoc, hasSeparator };
      }
      i++;
      continue;
    }
    if (char === "\n") {
      finishSegment("seq");
      hasSeparator = true;
      i++;
      if (expectHeredoc) {
        // Malformed heredoc without a delimiter: stop before misreading following lines as commands.
        return { items, nextIndex: i, balanced: true, hadHeredoc: true, hasSeparator };
      }
      if (heredocs.length > 0) {
        i = skipHeredocs(text, i, heredocs);
        heredocs.length = 0;
      }
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") {
      finishWord();
      i++;
      continue;
    }
    if (char === "<" && text[i + 1] === "<") {
      if (started && !quotedWord && DIGITS_ONLY.test(current)) {
        current = "";
        started = false;
      } else {
        finishWord();
      }
      hasSeparator = true;
      if (text[i + 2] === "<") {
        // Here-string (`<<<`), not a heredoc.
        expectRedirTarget = true;
        i += 3;
      } else if (text[i + 2] === "-") {
        expectHeredoc = { stripTabs: true };
        hadHeredoc = true;
        i += 3;
      } else {
        expectHeredoc = { stripTabs: false };
        hadHeredoc = true;
        i += 2;
      }
      continue;
    }
    // Redirection operators (`>`, `>>`, `<`, `<>`, `>|`, `>&`, `<&`, `&>`, `&>>`) do not start a new segment.
    if (char === ">" || char === "<" || (char === "&" && text[i + 1] === ">")) {
      if (started && !quotedWord && DIGITS_ONLY.test(current)) {
        current = "";
        started = false;
      } else {
        finishWord();
      }
      hasSeparator = true;
      expectRedirTarget = true;
      if (char === "&" && text[i + 1] === ">" && text[i + 2] === ">") i += 3;
      else if (
        (char === ">" && (text[i + 1] === ">" || text[i + 1] === "&" || text[i + 1] === "|")) ||
        (char === "<" && (text[i + 1] === "&" || text[i + 1] === ">")) ||
        (char === "&" && text[i + 1] === ">")
      ) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (char === "&" && text[i + 1] === "&") {
      finishSegment("seq");
      hasSeparator = true;
      i += 2;
      continue;
    }
    if (char === "|" && text[i + 1] === "|") {
      finishSegment("break");
      hasSeparator = true;
      i += 2;
      continue;
    }
    if (char === ";") {
      finishSegment("seq");
      hasSeparator = true;
      i++;
      continue;
    }
    if (char === "|" || char === "&") {
      finishSegment("break");
      hasSeparator = true;
      i++;
      continue;
    }
    current += char;
    started = true;
    i++;
  }

  if (quote !== undefined || stopOnCloseParen) {
    return { items, nextIndex: i, balanced: false, hadHeredoc, hasSeparator };
  }
  finishSegment("seq");
  return { items, nextIndex: i, balanced: true, hadHeredoc, hasSeparator };
}

/**
 * Parses a single simple shell command into its unquoted words, or undefined
 * when the string is empty, has unbalanced quotes, or uses shell operators,
 * redirections, or heredocs.
 */
export function singleCommandWords(command: string): string[] | undefined {
  const { items, balanced, hadHeredoc, hasSeparator } = scanShell(command, 0, false);
  if (!balanced || hadHeredoc || hasSeparator || items.length !== 1) return undefined;
  const only = items[0];
  return only?.kind === "cmd" ? only.words : undefined;
}

function resolveWord(word: string | undefined, home: string | undefined): string | undefined {
  if (!word || word === "-" || /[$`*?]/.test(word)) return undefined;
  if (word === "~" || word.startsWith("~/")) {
    return home ? home + word.slice(1) : undefined;
  }
  if (word.startsWith("~")) return undefined;
  return word;
}

interface CdResult {
  readonly target: string | undefined;
  /** True for `pushd -n`, which modifies the directory stack without changing cwd. */
  readonly noChange: boolean;
}

function cdTarget(
  words: readonly string[],
  start: number,
  home: string | undefined,
  isPushd: boolean,
): CdResult {
  let index = start;
  let noChange = false;
  while (index < words.length) {
    const arg = words[index];
    if (arg === undefined) break;
    if (arg === "--") {
      index++;
      break;
    }
    if (isPushd && arg === "-n") {
      noChange = true;
      index++;
      continue;
    }
    if (!isPushd && CD_FLAGS.has(arg)) {
      index++;
      continue;
    }
    break;
  }
  const raw = words[index];
  if (isPushd && raw !== undefined && PUSHD_ROTATION.test(raw)) {
    return { target: undefined, noChange };
  }
  return { target: resolveWord(raw, home), noChange };
}

function gitTarget(
  words: readonly string[],
  start: number,
  home: string | undefined,
): string | undefined {
  let dir: string | undefined;
  let index = start;
  while (index < words.length) {
    const arg = words[index];
    if (arg === undefined) break;
    let raw: string | undefined;
    if (arg === "-C") {
      raw = words[index + 1];
      index += 2;
    } else if (arg.startsWith("-C") && arg.length > 2) {
      raw = arg.slice(2);
      index += 1;
    } else if (GIT_ARG_FLAGS.has(arg)) {
      index += 2;
      continue;
    } else if (arg === "--") {
      break;
    } else if (arg.startsWith("-")) {
      index += 1;
      continue;
    } else {
      break;
    }
    const resolved = resolveWord(raw, home);
    if (resolved === undefined) return undefined;
    dir = dir === undefined ? resolved : joinLexical(dir, resolved);
  }
  return dir;
}

/** Combines a tracked working directory (`""` = starting dir) with a target path. */
function joinLexical(base: string, target: string): string {
  if (path.isAbsolute(target) || base === "") return target;
  return path.posix.join(base, target);
}

function collectTargets(
  items: readonly ShellItem[],
  home: string | undefined,
  initialCwd: string | undefined,
  targets: string[],
): void {
  // `""` means still at the command's starting directory; `undefined` means lost after an unknown move.
  let cwd: string | undefined = initialCwd;
  for (const item of items) {
    if (item.after === "break") cwd = undefined;
    if (item.kind === "subshell") {
      collectTargets(item.items, home, cwd, targets);
      continue;
    }
    const { words } = item;
    let cmdIndex = 0;
    while (cmdIndex < words.length) {
      const word = words[cmdIndex];
      if (word === undefined || (!COMMAND_PREFIXES.has(word) && !ENV_ASSIGN.test(word))) break;
      cmdIndex++;
    }
    const cmd = words[cmdIndex];
    if (cmd === "cd" || cmd === "pushd") {
      const { target, noChange } = cdTarget(words, cmdIndex + 1, home, cmd === "pushd");
      if (noChange) continue;
      if (target === undefined) {
        cwd = undefined;
      } else if (path.isAbsolute(target)) {
        cwd = target;
        targets.push(target);
      } else if (cwd !== undefined) {
        cwd = joinLexical(cwd, target);
        targets.push(cwd);
      }
    } else if (cmd === "popd") {
      cwd = undefined;
    } else if (cmd === "git" || cmd?.endsWith("/git")) {
      const target = gitTarget(words, cmdIndex + 1, home);
      if (target === undefined) continue;
      if (path.isAbsolute(target)) {
        targets.push(target);
      } else if (cwd !== undefined) {
        targets.push(joinLexical(cwd, target));
      }
    }
  }
}

/**
 * The directories a shell command explicitly works in: the argument of a
 * `cd`/`pushd` or `git -C` in command position of any segment, chaining
 * sequential relative directory changes while isolating subshells. Harnesses
 * may reset the shell's directory between calls (Claude Code does outside its
 * project), so `cd ../wt && make` is the only trace of working elsewhere.
 * Variables, `~user` and command substitutions are not expanded; such
 * arguments are skipped.
 */
export function shellTargets(command: string, home = process.env.HOME): string[] {
  const targets: string[] = [];
  collectTargets(scanShell(command, 0, false).items, home, "", targets);
  return targets;
}

/** Files an `apply_patch`-style patch adds, updates, deletes or moves to (column-0 headers only). */
export function patchTargets(patch: string): string[] {
  const targets: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(
      line.trimEnd(),
    );
    if (match?.[1]) targets.push(match[1].trim());
  }
  return targets;
}
