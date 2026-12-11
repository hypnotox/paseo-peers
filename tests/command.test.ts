import { describe, expect, it } from "vitest";
import { patchTargets, shellTargets } from "../harness/command.ts";
import { isUserText, pathArgs } from "../harness/core.ts";

describe("shellTargets", () => {
  it("finds cd, pushd and git -C targets in each segment", () => {
    expect(shellTargets("cd ../wt && make")).toEqual(["../wt"]);
    expect(shellTargets("git -C '/p/my wt' status; pushd /x | cat")).toEqual(["/p/my wt", "/x"]);
    expect(shellTargets("make\ncd ~/repo", "/home/u")).toEqual(["/home/u/repo"]);
    expect(shellTargets('cd "/tmp/a;b" && pwd')).toEqual(["/tmp/a;b"]);
    expect(shellTargets("cd '/tmp/it'\\''s;here' && pwd")).toEqual(["/tmp/it's;here"]);
    expect(shellTargets("git -C '/tmp/a;b' status")).toEqual(["/tmp/a;b"]);
    expect(shellTargets("GIT_PAGER=cat git --no-pager -C /other log")).toEqual(["/other"]);
    expect(shellTargets("git -C /a -C sub status")).toEqual(["/a/sub"]);
    expect(shellTargets('echo "<<" && cd /real')).toEqual(["/real"]);
    expect(shellTargets("if git -C /other diff --quiet; then cd ../wt && make; fi")).toEqual([
      "/other",
      "../wt",
    ]);
    expect(shellTargets("{ cd ../wt && make; }")).toEqual(["../wt"]);
    expect(shellTargets("! git -C /other status")).toEqual(["/other"]);
  });

  it("skips what it cannot resolve or what is not a command", () => {
    expect(shellTargets("cd $WT && make")).toEqual([]);
    expect(shellTargets("cd - && echo 'unbalanced")).toEqual([]);
    expect(shellTargets("echo cd /x")).toEqual([]);
    expect(shellTargets("printf '%s\\n' git -C /other")).toEqual([]);
    expect(shellTargets("echo git -C /other")).toEqual([]);
    expect(shellTargets("git commit -m 'git -C /other'")).toEqual([]);
    expect(shellTargets("cd ~other")).toEqual([]);
  });
});

describe("heredocs and patches", () => {
  it("reads no commands from a heredoc body", () => {
    expect(shellTargets("cd /a && cat > s.sh <<'EOF'\ncd /srv/build\nEOF")).toEqual(["/a"]);
    expect(shellTargets("cat <<'EOF'\ncd /fake\nEOF\ncd /real")).toEqual(["/real"]);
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
