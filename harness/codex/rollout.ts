import { countJsonlRecords } from "../jsonl.ts";
import { isRecord } from "../stdin.ts";

/**
 * The session's compaction marker: how many `compacted` records the rollout
 * at `transcriptPath` holds. Codex appends one per compaction, automatic or
 * `/compact`, so a changed count means the model lost earlier notes. A
 * missing or unreadable rollout counts as no compaction.
 */
export function compactionEpoch(transcriptPath: string | undefined): string {
  if (!transcriptPath) return "0";
  try {
    return String(
      countJsonlRecords(
        transcriptPath,
        '"compacted"',
        (record) => isRecord(record) && record.type === "compacted",
      ),
    );
  } catch {
    return "0";
  }
}
