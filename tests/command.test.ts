import { describe, expect, it } from "vitest";
import { patchTargets, shellTargets } from "../harness/command.ts";
import { isUserText, pathArgs } from "../harness/core.ts";

describe("shellTargets", () => {
  it("finds cd, pushd and git -C targets in each segment", () => {
    expect(shellTargets("cd ../wt && make")).toEqual(["../wt"]);
    expect(shellTargets("git -C '/p/my wt' status; pushd /x | cat")).toEqual(["/p/my wt", "/x"]);
    expect(shellTargets("make\ncd ~/repo", "/home/u")).toEqual(["/home/u/repo"]);
  });

  it("skips what it cannot resolve", () => {
    expect(shellTargets("cd $WT && make")).toEqual([]);
    expect(shellTargets("cd - && echo 'unbalanced")).toEqual([]);
    expect(shellTargets("echo cd /x")).toEqual([]);
    expect(shellTargets("cd ~other")).toEqual([]);
  });
});

describe("heredocs and patches", () => {
  it("reads no commands from a heredoc body", () => {
    expect(shellTargets("cd /a && cat > s.sh <<'EOF'\ncd /srv/build\nEOF")).toEqual(["/a"]);
  });

  it("finds patch file headers", () => {
    const patch =
      "*** Begin Patch\r\n*** Update File: a.txt\n*** Move to: b.txt\n *** Add File: c.txt\n";
    expect(patchTargets(patch)).toEqual(["a.txt", "b.txt", "c.txt"]);
  });
});

describe("isUserText", () => {
  it("rejects slash commands, notifications and inserted-context-only prompts", () => {
    expect(isUserText("/compact keep the plan")).toBe(false);
    expect(isUserText("  /clear")).toBe(false);
    expect(isUserText("<task-notification>done</task-notification>")).toBe(false);
    expect(
      isUserText(
        '<inserted-context source="paseo-continuity/compact">\nGo on.\n</inserted-context>',
      ),
    ).toBe(false);
  });

  it("accepts messages, including ones starting with a path or carrying user text after a block", () => {
    expect(isUserText("/home/me/x.ts throws on load")).toBe(true);
    expect(
      isUserText(
        '<inserted-context source="paseo-continuity/handoff">x</inserted-context>\nFix it.',
      ),
    ).toBe(true);
    expect(isUserText("please commit")).toBe(true);
  });
});

describe("pathArgs", () => {
  it("collects path-like string arguments and skips URLs", () => {
    expect(
      pathArgs({
        file_path: "/a",
        Path: "/b",
        paths: ["/c", 1],
        pattern: "x",
        url: "y",
        SearchPath: "local://z",
      }),
    ).toEqual(["/a", "/b", "/c"]);
    expect(pathArgs("nope")).toEqual([]);
  });
});
