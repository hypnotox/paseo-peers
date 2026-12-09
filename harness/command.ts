/**
 * The directories a shell command explicitly works in: the argument of a
 * `cd`/`pushd` that starts a command segment, and of `git -C`. Harnesses may
 * reset the shell's directory between calls (Claude Code does outside its
 * project), so `cd ../wt && make` is the only trace of working elsewhere.
 * Variables, `~user` and command substitutions are not expanded; such
 * arguments are skipped.
 */
export function shellTargets(command: string, home = process.env.HOME): string[] {
  const targets: string[] = [];
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    const words = splitWords(segment.trim());
    if (words === undefined) continue;
    const [first, second] = words;
    if ((first === "cd" || first === "pushd") && second !== undefined) push(targets, second, home);
    for (let index = 0; index < words.length - 2; index++) {
      if (words[index] === "git" && words[index + 1] === "-C")
        push(targets, words[index + 2], home);
    }
  }
  return targets;
}

function push(targets: string[], word: string | undefined, home: string | undefined): void {
  if (word === undefined || word === "-" || /[$`*?]/.test(word)) return;
  if (word === "~" || word.startsWith("~/")) {
    if (home) targets.push(home + word.slice(1));
    return;
  }
  if (word.startsWith("~")) return;
  targets.push(word);
}

/** Splits on whitespace, honoring single and double quotes; undefined for unbalanced quotes. */
function splitWords(text: string): string[] | undefined {
  const words: string[] = [];
  let current = "";
  let quote: string | undefined;
  let started = false;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote) return undefined;
  if (started) words.push(current);
  return words;
}
