import { closeSync, openSync, readSync } from "node:fs";

const BLOCK_BYTES = 65_536;
const NEWLINE = 0x0a;

/**
 * Streams a JSONL file in fixed blocks and counts top-level records matching
 * `predicate`. Only lines whose raw bytes contain `needle` are decoded to UTF-8
 * and JSON-parsed, keeping multi-megabyte transcripts fast without allocating
 * the whole file in memory. Throws when the file cannot be opened or read.
 */
export function countJsonlRecords(
  file: string,
  needle: string,
  predicate: (record: unknown) => boolean,
): number {
  const fd = openSync(file, "r");
  const marker = Buffer.from(needle, "utf8");
  try {
    let count = 0;
    const carry: Buffer[] = [];
    const block = Buffer.alloc(BLOCK_BYTES);

    const checkLine = (line: Buffer) => {
      if (line.length === 0 || !line.includes(marker)) return;
      try {
        if (predicate(JSON.parse(line.toString("utf8")))) count++;
      } catch {
        // Ignore a partial line still being written.
      }
    };

    for (;;) {
      const read = readSync(fd, block, 0, BLOCK_BYTES, null);
      if (read === 0) break;
      const chunk = block.subarray(0, read);
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(NEWLINE, start);
        if (nl < 0) break;
        const slice = chunk.subarray(start, nl);
        if (carry.length > 0) {
          carry.push(Buffer.from(slice));
          checkLine(Buffer.concat(carry));
          carry.length = 0;
        } else {
          checkLine(slice);
        }
        start = nl + 1;
      }
      const tail = chunk.subarray(start);
      if (tail.length > 0) carry.push(Buffer.from(tail));
    }

    if (carry.length > 0) checkLine(Buffer.concat(carry));
    return count;
  } finally {
    closeSync(fd);
  }
}
