import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkpointCount,
  newestSteps,
  personPrompt,
  requestText,
} from "../harness/antigravity/transcript.ts";

const FIXTURES = new URL("fixtures/antigravity/", import.meta.url);
const fixture = (name: string): string => fileURLToPath(new URL(name, FIXTURES));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pp-agy-transcript-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function transcript(lines: unknown[], separator = "\n"): string {
  const file = path.join(dir, "transcript_full.jsonl");
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join(separator) + separator);
  return file;
}

const prompt = (text: string) => ({
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
});
const model = { source: "MODEL", type: "PLANNER_RESPONSE", content: "Done." };

describe("personPrompt", () => {
  it("finds the person's prompt that starts a turn", () => {
    const content = personPrompt(newestSteps(fixture("user-prompt.jsonl")));
    expect(content && requestText(content)).toBe("Do the task.");
  });

  it("looks past steps other hooks injected into the same call", () => {
    const content = personPrompt(newestSteps(fixture("prompt-after-injected-step.jsonl")));
    expect(content && requestText(content)).toBe("Next task.");
  });

  it("finds no prompt when the model spoke last (background and subagent wake-ups)", () => {
    expect(personPrompt(newestSteps(fixture("wake-up.jsonl")))).toBeUndefined();
  });

  it("gives up after the newest 50 steps", () => {
    const injected = { source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: "x" };
    const near = transcript([prompt("hi"), ...Array(49).fill(injected)]);
    expect(personPrompt(newestSteps(near))).toBeDefined();
    const far = transcript([prompt("hi"), ...Array(50).fill(injected)]);
    expect(personPrompt(newestSteps(far))).toBeUndefined();
  });

  it("reads lines longer than a read block and without a final newline", () => {
    const long = "y".repeat(200_000);
    const file = path.join(dir, "t.jsonl");
    writeFileSync(file, `${JSON.stringify(model)}\n${JSON.stringify(prompt(long))}`);
    expect(requestText(personPrompt(newestSteps(file)) ?? "")).toBe(long);
  });

  it("throws on a step that is not JSON, so the caller treats the turn as automatic", () => {
    const file = path.join(dir, "t.jsonl");
    writeFileSync(file, `${JSON.stringify(model)}\n{"source":"USER_`);
    expect(() => personPrompt(newestSteps(file))).toThrow();
  });
});

describe("requestText", () => {
  it("unwraps USER_REQUEST and drops the metadata agy appends", () => {
    expect(
      requestText("<USER_REQUEST>\n/compact keep\nit\n</USER_REQUEST>\n<ADDITIONAL_METADATA>"),
    ).toBe("/compact keep\nit");
  });

  it("keeps content without the wrapper and preserves literal closing tags inside the request", () => {
    expect(requestText("plain")).toBe("plain");
    expect(
      requestText(
        "<USER_REQUEST>\nFix\n</USER_REQUEST>\nhandling\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow",
      ),
    ).toBe("Fix\n</USER_REQUEST>\nhandling");
  });
});

describe("checkpointCount", () => {
  it("counts compactions", () => {
    expect(checkpointCount(fixture("user-prompt.jsonl"))).toBe(0);
    expect(checkpointCount(fixture("after-compaction.jsonl"))).toBe(1);
  });

  it("finds a marker split across read blocks once, and ignores quoted text and nested objects", () => {
    const checkpoint = { source: "SYSTEM", type: "CHECKPOINT", content: "summary" };
    const quoting = { source: "MODEL", type: "PLANNER_RESPONSE", content: '"type":"CHECKPOINT"' };
    const nested = { source: "MODEL", type: "TOOL_CALL", args: { type: "CHECKPOINT" } };
    for (let pad = 65_480; pad < 65_520; pad++) {
      const file = transcript([{ pad: "z".repeat(pad) }, checkpoint, quoting, nested, checkpoint]);
      expect(checkpointCount(file)).toBe(2);
    }
  });
});
