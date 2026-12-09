import { readFileSync } from "node:fs";
import { isRecord } from "../stdin.ts";

/**
 * The session's compaction marker: how many `compacted` records the rollout
 * at `transcriptPath` holds. Codex appends one per compaction, automatic or
 * `/compact`, so a changed count means the model lost earlier notes. A
 * missing or unreadable rollout counts as no compaction.
 */
export function compactionEpoch(transcriptPath: string | undefined): string {
  if (!transcriptPath) return "0";
  let text: string;
  try {
    text = readFileSync(transcriptPath, "utf8");
  } catch {
    return "0";
  }
  let count = 0;
  for (const line of text.split("\n")) {
    // Only candidate lines are parsed; rollouts run to megabytes.
    if (!line.includes('"compacted"')) continue;
    try {
      const record: unknown = JSON.parse(line);
      if (isRecord(record) && record.type === "compacted") count++;
    } catch {
      // A line still being written.
    }
  }
  return String(count);
}
