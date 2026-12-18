import { describe, expect, it } from "vitest";
import { patchTargets, shellTargets, singleCommandWords } from "../harness/command.ts";
import { isUserText, pathArgs } from "../harness/core.ts";
import { AGENT_MESSAGE, AGENT_NOTIFICATION } from "./fixtures/paseo.ts";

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
    expect(shellTargets("cd ../wt && cd sub && make")).toEqual(["../wt", "../wt/sub"]);
    expect(shellTargets("cd .. && cd wt && git -C nested status")).toEqual([
      "..",
      "../wt",
      "../wt/nested",
    ]);
    expect(shellTargets("cd ../wt>/dev/null && make")).toEqual(["../wt"]);
    expect(shellTargets("2>/dev/null cd ../wt && make")).toEqual(["../wt"]);
    expect(shellTargets("pushd -n ../wt && cd sub")).toEqual(["sub"]);
    expect(shellTargets("(cd ../wt && make) && cd sub")).toEqual(["../wt", "sub"]);
    expect(shellTargets("cd /a || (cd sub && make)")).toEqual(["/a"]);
    expect(shellTargets("cd /a | (cat); cd sub")).toEqual(["/a"]);
    expect(shellTargets('cd /a || echo "$(cd sub && pwd)"')).toEqual(["/a"]);
  });

  it("skips what it cannot resolve or what is not a command", () => {
    expect(shellTargets("cd $WT && make")).toEqual([]);
    expect(shellTargets("cd $WT && cd sub && make")).toEqual([]);
    expect(shellTargets("cd - && echo 'unbalanced")).toEqual([]);
    expect(shellTargets("pushd -n ../wt && make")).toEqual([]);
    expect(shellTargets("pushd +1 && make")).toEqual([]);
    expect(shellTargets("echo cd /x")).toEqual([]);
    expect(shellTargets("printf '%s\\n' git -C /other")).toEqual([]);
    expect(shellTargets("echo git -C /other")).toEqual([]);
    expect(shellTargets("git commit -m 'git -C /other'")).toEqual([]);
    expect(shellTargets("cd ~other")).toEqual([]);
    expect(
      shellTargets('git commit -m "$(cat <<\'EOF\'\nRun "make && cd ../wt && ls"\nEOF\n)"'),
    ).toEqual([]);
  });

  it("rejects redirections and here-strings in singleCommandWords", () => {
    expect(singleCommandWords("node '/a/b.mjs'")).toEqual(["node", "/a/b.mjs"]);
    expect(singleCommandWords("node /a/b.mjs > /tmp/out")).toBeUndefined();
    expect(singleCommandWords("node /a/b.mjs <<< hi")).toBeUndefined();
    expect(singleCommandWords("node /a/b.mjs 2>&1")).toBeUndefined();
  });
});

describe("heredocs and patches", () => {
  it("reads no commands from a heredoc body", () => {
    expect(shellTargets("cd /a && cat > s.sh <<'EOF'\ncd /srv/build\nEOF")).toEqual(["/a"]);
    expect(shellTargets("cat <<'EOF'\ncd /fake\nEOF\ncd /real")).toEqual(["/real"]);
  });

  it("finds column-0 patch file headers and ignores hunk context lines", () => {
    const patch =
      "*** Begin Patch\r\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n *** Add File: context-line.txt\n*** Delete File: c.txt\n";
    expect(patchTargets(patch)).toEqual(["a.txt", "b.txt", "c.txt"]);
  });
});

describe("isUserText", () => {
  const user = 'Ready?\n\n<paseo-message kind="user-message" message-id="m3" length="6"/>';

  it("skips Paseo deliveries with no human input", () => {
    expect(isUserText(AGENT_MESSAGE)).toBe(false);
    expect(isUserText(AGENT_NOTIFICATION)).toBe(false);
    expect(isUserText(`${AGENT_MESSAGE}\n\n${AGENT_NOTIFICATION}\n`)).toBe(false);
    expect(isUserText(AGENT_MESSAGE + AGENT_NOTIFICATION)).toBe(false);
    expect(isUserText('Run.\n\n<paseo-message kind="schedule" message-id="m4" length="4"/>')).toBe(
      false,
    );
    expect(
      isUserText(
        'Merged.\n\n<paseo-message kind="change-request-update" message-id="m5" source-url="https://example.org/1" length="7"/>',
      ),
    ).toBe(false);
  });

  it("keeps a human message anywhere in a batch and respects quoted markers", () => {
    expect(isUserText(`${user}\n\n${AGENT_MESSAGE}`)).toBe(true);
    expect(isUserText(`${AGENT_MESSAGE}\n${user}`)).toBe(true);
    expect(isUserText(AGENT_MESSAGE + user + AGENT_NOTIFICATION)).toBe(true);
    expect(
      isUserText(
        `${AGENT_MESSAGE}\n\n<paseo-message kind="user-message" message-id="m6" length="${AGENT_MESSAGE.length}"/>`,
      ),
    ).toBe(true);
    expect(
      isUserText(
        `${user}\n\n<paseo-message kind="agent-message" message-id="m7" source-agent-id="peer" length="${user.length}"/>`,
      ),
    ).toBe(false);
  });

  it("applies the usual exclusions to the user part of a batch", () => {
    const block = '<inserted-context source="paseo-continuity/compact">Go on.</inserted-context>';
    const marked = `${block}\n\n<paseo-message kind="user-message" message-id="m8" length="${block.length}"/>`;
    expect(isUserText(AGENT_MESSAGE + marked)).toBe(false);
    expect(isUserText(user + marked)).toBe(true);
  });

  it("preserves prose around a marker, bad lengths and textless user prompts", () => {
    expect(isUserText(`Explain this message.\n${AGENT_MESSAGE}`)).toBe(true);
    expect(isUserText(`${AGENT_MESSAGE}\nWhat does it mean?`)).toBe(true);
    expect(isUserText(AGENT_MESSAGE.replace('length="13"', 'length="14"'))).toBe(true);
    expect(isUserText("")).toBe(true);
  });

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
