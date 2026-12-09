import { describe, expect, it } from "vitest";
import { shellTargets } from "../harness/command.ts";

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
