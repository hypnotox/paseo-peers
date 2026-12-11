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

interface Heredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

interface TokenizedShell {
  readonly segments: string[][];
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
 * Splits a POSIX shell command string into command segments of unquoted words,
 * honoring single quotes, double quotes, backslash escapes, comments, and
 * heredoc bodies.
 */
function tokenizeShell(text: string): TokenizedShell {
  const segments: string[][] = [];
  let words: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  const heredocs: Heredoc[] = [];
  let expectHeredoc: { stripTabs: boolean } | undefined;
  let hadHeredoc = false;
  let hasSeparator = false;

  const finishWord = () => {
    if (!started) return;
    if (expectHeredoc) {
      heredocs.push({ delimiter: current, stripTabs: expectHeredoc.stripTabs });
      expectHeredoc = undefined;
    } else {
      words.push(current);
    }
    current = "";
    started = false;
  };

  const finishSegment = () => {
    finishWord();
    if (words.length > 0) {
      segments.push(words);
      words = [];
    }
  };

  let i = 0;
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
      i++;
      continue;
    }
    if (char === "#" && !started) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (char === "\n") {
      finishSegment();
      hasSeparator = true;
      i++;
      if (expectHeredoc) {
        // Malformed heredoc without a delimiter: stop before misreading following lines as commands.
        return { segments, balanced: true, hadHeredoc: true, hasSeparator };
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
      finishWord();
      if (text[i + 2] === "<") {
        // Here-string (`<<<`), not a heredoc.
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
    // Redirection operators containing `&` (`>&`, `<&`, `&>`) do not start a new command segment.
    if (
      ((char === ">" || char === "<") && text[i + 1] === "&") ||
      (char === "&" && text[i + 1] === ">")
    ) {
      finishWord();
      i += 2;
      continue;
    }
    if ((char === "&" && text[i + 1] === "&") || (char === "|" && text[i + 1] === "|")) {
      finishSegment();
      hasSeparator = true;
      i += 2;
      continue;
    }
    if (char === ";" || char === "|" || char === "&" || char === "(" || char === ")") {
      finishSegment();
      hasSeparator = true;
      i++;
      continue;
    }
    current += char;
    started = true;
    i++;
  }

  if (quote !== undefined) {
    return { segments, balanced: false, hadHeredoc, hasSeparator };
  }
  finishSegment();
  return { segments, balanced: true, hadHeredoc, hasSeparator };
}

/**
 * Parses a single simple shell command into its unquoted words, or undefined
 * when the string is empty, has unbalanced quotes, or uses shell operators or
 * heredocs.
 */
export function singleCommandWords(command: string): string[] | undefined {
  const { segments, balanced, hadHeredoc, hasSeparator } = tokenizeShell(command);
  if (!balanced || hadHeredoc || hasSeparator || segments.length !== 1) return undefined;
  return segments[0];
}

function resolveWord(word: string | undefined, home: string | undefined): string | undefined {
  if (!word || word === "-" || /[$`*?]/.test(word)) return undefined;
  if (word === "~" || word.startsWith("~/")) {
    return home ? home + word.slice(1) : undefined;
  }
  if (word.startsWith("~")) return undefined;
  return word;
}

function cdTarget(
  words: readonly string[],
  start: number,
  home: string | undefined,
): string | undefined {
  let index = start;
  while (index < words.length) {
    const arg = words[index];
    if (arg === undefined) break;
    if (arg === "--") {
      index++;
      break;
    }
    if (CD_FLAGS.has(arg)) {
      index++;
      continue;
    }
    break;
  }
  return resolveWord(words[index], home);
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
    dir =
      dir === undefined || resolved.startsWith("/")
        ? resolved
        : `${dir.replace(/\/+$/, "")}/${resolved}`;
  }
  return dir;
}

/**
 * The directories a shell command explicitly works in: the argument of a
 * `cd`/`pushd` or `git -C` in command position of any segment. Harnesses may
 * reset the shell's directory between calls (Claude Code does outside its
 * project), so `cd ../wt && make` is the only trace of working elsewhere.
 * Variables, `~user` and command substitutions are not expanded; such
 * arguments are skipped.
 */
export function shellTargets(command: string, home = process.env.HOME): string[] {
  const targets: string[] = [];
  for (const words of tokenizeShell(command).segments) {
    let cmdIndex = 0;
    while (cmdIndex < words.length) {
      const word = words[cmdIndex];
      if (word === undefined || (!COMMAND_PREFIXES.has(word) && !ENV_ASSIGN.test(word))) break;
      cmdIndex++;
    }
    const cmd = words[cmdIndex];
    if (cmd === "cd" || cmd === "pushd") {
      const target = cdTarget(words, cmdIndex + 1, home);
      if (target !== undefined) targets.push(target);
    } else if (cmd === "git" || cmd?.endsWith("/git")) {
      const target = gitTarget(words, cmdIndex + 1, home);
      if (target !== undefined) targets.push(target);
    }
  }
  return targets;
}

/** Files an `apply_patch`-style patch adds, updates, deletes or moves to. */
export function patchTargets(patch: string): string[] {
  const targets: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line.trim());
    if (match?.[1]) targets.push(match[1].trim());
  }
  return targets;
}
