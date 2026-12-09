// Reads what the hooks need from Antigravity's transcript (`transcriptPath`,
// `transcript_full.jsonl`): one JSON step per line, appended as the
// conversation goes. Transcripts grow to megabytes, so the prompt check reads
// only the newest steps and the compaction count streams the file.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isRecord } from "../stdin.ts";

const BLOCK_BYTES = 65_536;
const NEWLINE = 0x0a;

/** The steps scanned back from the end when looking for the prompt that started a turn. */
const MAX_STEPS_SCANNED = 50;

/** The file's non-blank lines from the last to the first, reading only as far back as consumed. */
function* linesBackwards(file: string): Generator<string> {
  const fd = openSync(file, "r");
  try {
    let position = fstatSync(fd).size;
    let rest = Buffer.alloc(0);
    while (position > 0) {
      const size = Math.min(BLOCK_BYTES, position);
      position -= size;
      const block = Buffer.alloc(size);
      readSync(fd, block, 0, size, position);
      // Splitting at the newline byte is safe in UTF-8: it never occurs inside a multi-byte character.
      const data = Buffer.concat([block, rest]);
      let end = data.length;
      for (let index = data.length - 1; index >= 0; index--) {
        if (data[index] !== NEWLINE) continue;
        const line = data.subarray(index + 1, end).toString("utf8");
        if (line.trim() !== "") yield line;
        end = index;
      }
      rest = data.subarray(0, end);
    }
    const first = rest.toString("utf8");
    if (first.trim() !== "") yield first;
  } finally {
    closeSync(fd);
  }
}

/** The transcript's newest steps, newest first. Throws when the file is unreadable or a step is not JSON. */
export function* newestSteps(file: string): Generator<unknown> {
  let count = 0;
  for (const line of linesBackwards(file)) {
    if (count++ >= MAX_STEPS_SCANNED) return;
    yield JSON.parse(line);
  }
}

/**
 * The content of the prompt a person sent, among the steps added since the
 * model last spoke; undefined for an automatic turn.
 *
 * Typed, `-p`, stream-json and ACP prompts all become a `USER_INPUT` step with
 * source `USER_EXPLICIT` before the turn's first model call. Background-task
 * and subagent messages become `SYSTEM` steps only after that call's hooks have
 * run, so the newest step is still the model's last one. Steps other hooks
 * inject in the same call are `SYSTEM_SDK` and do not stop the search.
 */
export function personPrompt(stepsNewestFirst: Iterable<unknown>): string | undefined {
  for (const step of stepsNewestFirst) {
    if (!isRecord(step)) continue;
    if (step.source === "MODEL") return undefined;
    if (step.type === "USER_INPUT" && step.source === "USER_EXPLICIT") {
      return typeof step.content === "string" ? step.content : "";
    }
  }
  return undefined;
}

const USER_REQUEST = /^<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>/;

/** The text the person sent: agy wraps it in `<USER_REQUEST>` and appends metadata. */
export function requestText(content: string): string {
  return USER_REQUEST.exec(content)?.[1] ?? content;
}

/**
 * Go's JSON encoder writes no spaces, and a quote inside a string value is
 * escaped, so this byte sequence marks a step's own type and nothing else.
 */
const CHECKPOINT = Buffer.from('"type":"CHECKPOINT"');

/**
 * The number of compactions so far: each one appends a `CHECKPOINT` step, and
 * agy has no compaction hook. Streams the file in blocks. Throws when the file
 * is unreadable.
 */
export function checkpointCount(file: string): number {
  const fd = openSync(file, "r");
  try {
    let count = 0;
    let carry = Buffer.alloc(0);
    const block = Buffer.alloc(BLOCK_BYTES);
    for (;;) {
      const read = readSync(fd, block, 0, BLOCK_BYTES, null);
      if (read === 0) return count;
      const data = Buffer.concat([carry, block.subarray(0, read)]);
      let from = 0;
      for (;;) {
        const found = data.indexOf(CHECKPOINT, from);
        if (found < 0) break;
        count++;
        from = found + CHECKPOINT.length;
      }
      // Keep a tail too short to hold a whole match, so a match split across blocks is found once.
      carry = Buffer.from(data.subarray(Math.max(from, data.length - (CHECKPOINT.length - 1))));
    }
  } finally {
    closeSync(fd);
  }
}
