import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext } from "../harness/opencode/opencode.ts";
import { compactionEpoch, toolPathsOf } from "../harness/opencode/peers.ts";
import { readAnnounced, readSignals, writeOverride, writeSignal } from "../server/registry.ts";
import {
  agent,
  type FakeOpenCode,
  fakeOpenCode,
  publish,
  type Sandbox,
  sandbox,
  session,
} from "./fixtures/opencode-context.ts";
import { AGENT_MESSAGE } from "./fixtures/paseo.ts";

describe("toolPathsOf", () => {
  it("takes the file of edit and write calls", () => {
    expect(toolPathsOf("edit", { path: "src/a.ts", oldString: "a", newString: "b" })).toEqual({
      targets: ["src/a.ts"],
      shellTargets: [],
      toolCwd: undefined,
    });
    expect(toolPathsOf("write", { path: "/abs/b.ts", content: "" })).toEqual({
      targets: ["/abs/b.ts"],
      shellTargets: [],
      toolCwd: undefined,
    });
    expect(toolPathsOf("write", { filePath: "c.ts", content: "" })).toEqual({
      targets: ["c.ts"],
      shellTargets: [],
      toolCwd: undefined,
    });
  });

  it("takes every file header of a patch, structured or freeform", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: new.txt",
      "+x",
      "*** Update File: src/a.ts",
      "*** Move to: ../wt/a.ts",
      "@@",
      "-a",
      "+b",
      "*** Delete File: old.txt",
      "*** End Patch",
    ].join("\n");
    const files = ["new.txt", "src/a.ts", "../wt/a.ts", "old.txt"];
    expect(toolPathsOf("patch", { patchText: patch })).toEqual({
      targets: files,
      shellTargets: [],
      toolCwd: undefined,
    });
    expect(toolPathsOf("patch", patch)).toEqual({
      targets: files,
      shellTargets: [],
      toolCwd: undefined,
    });
  });

  it("separates a shell call's workdir from the directories its command enters", () => {
    expect(toolPathsOf("shell", { command: "ls", workdir: "sub" })).toEqual({
      targets: [],
      shellTargets: [],
      toolCwd: "sub",
    });
    expect(toolPathsOf("shell", { command: "cd ../wt && make", workdir: "/r/sub" })).toEqual({
      targets: [],
      shellTargets: ["../wt"],
      toolCwd: "/r/sub",
    });
    expect(toolPathsOf("shell", { command: "git -C /other status" })).toEqual({
      targets: [],
      shellTargets: ["/other"],
      toolCwd: undefined,
    });
    expect(toolPathsOf("shell", { command: "ls" })).toEqual({
      targets: [],
      shellTargets: [],
      toolCwd: undefined,
    });
  });

  it("ignores reading tools and malformed input", () => {
    expect(toolPathsOf("read", { path: "a.ts" })).toEqual({
      targets: [],
      shellTargets: [],
      toolCwd: undefined,
    });
    expect(toolPathsOf("edit", "a.ts")).toEqual({
      targets: [],
      shellTargets: [],
      toolCwd: undefined,
    });
    expect(toolPathsOf("shell", null)).toEqual({
      targets: [],
      shellTargets: [],
      toolCwd: undefined,
    });
  });
});

describe("compactionEpoch", () => {
  it("is the id of the last completed compaction", () => {
    expect(compactionEpoch([])).toBe("0");
    expect(
      compactionEpoch([
        { id: "msg_1", type: "compaction", status: "completed" },
        { id: "msg_2", type: "user" },
        { id: "msg_3", type: "compaction", status: "failed" },
      ]),
    ).toBe("msg_1");
  });
});

type Plugin = { id: string; setup(ctx: PluginContext): Promise<void> };

const entries: [string, () => Promise<{ default: Plugin }>][] = [
  ["source", () => import("../harness/opencode/plugin.ts")],
  // The bundle OpenCode loads through `exports["./server"]`.
  ["bundle", () => import("../dist/opencode-plugin.mjs" as string) as Promise<{ default: Plugin }>],
];

describe.each(entries)("OpenCode plugin (%s)", (_name, load) => {
  let box: Sandbox;
  let oc: FakeOpenCode;

  beforeEach(async () => {
    box = sandbox();
    oc = fakeOpenCode();
    oc.sessions.set("ses_root", session("ses_root", box.repo));
    oc.sessions.set("ses_child", session("ses_child", box.repo, { parentID: "ses_root" }));
    oc.sessions.set(
      "ses_grandchild",
      session("ses_grandchild", box.repo, { parentID: "ses_child" }),
    );
    oc.sessions.set("ses_other", session("ses_other", box.repo));
    publish([agent("agent-a", "ses_root", box.repo), agent("agent-b", "ses_b", box.repo)]);
    const plugin = (await load()).default;
    expect(plugin.id).toBe("paseo-peers");
    await plugin.setup(oc.ctx);
  });

  afterEach(() => box.dispose());

  const call = (sessionID: string, tool: string, input: unknown) =>
    oc.afterTool({ sessionID, tool, input });
  const userPrompt = (sessionID: string, text: string, extra = {}) =>
    oc.prompt({ sessionID, prompt: { text }, delivery: "steer", ...extra });
  /** Agent B worked in the repository a moment ago. */
  const peerActive = () =>
    writeSignal({
      agentId: "agent-b",
      instance: "main",
      checkout: box.repo,
      kind: "cwd",
      at: Date.now(),
      harness: "claude",
      process: null,
      sessionId: "ses_b",
    });
  const notified = () => readAnnounced("agent-a", "ses_root") !== undefined;

  describe("tool calls", () => {
    it("record the session's checkout for the main session", async () => {
      await call("ses_root", "read", { path: "src/a.ts" });
      expect(readSignals()).toEqual([
        expect.objectContaining({
          agentId: "agent-a",
          instance: "main",
          checkout: box.repo,
          kind: "cwd",
          harness: "opencode",
          sessionId: "ses_root",
          process: expect.objectContaining({ pid: process.pid }),
        }),
      ]);
    });

    it("record the checkout an edit wrote to", async () => {
      await call("ses_root", "edit", { path: path.join(box.worktree, "a.ts") });
      expect(readSignals()).toContainEqual(
        expect.objectContaining({ instance: "main", checkout: box.worktree, kind: "target" }),
      );
    });

    it("record the directory a shell command entered without tagging the root checkout", async () => {
      await call("ses_root", "shell", { workdir: box.repo, command: "cd ../repo-wt && make" });
      expect(readSignals()).toEqual([
        expect.objectContaining({ checkout: box.worktree, kind: "target" }),
      ]);
    });

    it("treat a same-checkout shell workdir as cwd only, preserving set_checkout", async () => {
      writeOverride("agent-a", { checkout: box.worktree, setAt: Date.now() - 5000 });
      await call("ses_root", "shell", { workdir: "src", command: "ls" });
      expect(readSignals()).toEqual([expect.objectContaining({ checkout: box.repo, kind: "cwd" })]);
    });

    it("does not double-resolve a relative shell workdir through reads in a nested submodule", async () => {
      const submod = path.join(box.repo, "submod");
      const submodSrc = path.join(submod, "src");
      mkdirSync(submodSrc, { recursive: true });
      writeFileSync(path.join(submod, ".git"), "gitdir: ../.git/modules/submod\n");
      oc.sessions.set("ses_submod", session("ses_submod", submodSrc));
      publish([agent("agent-sub", "ses_submod", submodSrc)]);

      await call("ses_submod", "shell", { workdir: "..", command: "ls" });
      expect(readSignals()).toEqual([
        expect.objectContaining({ agentId: "agent-sub", checkout: submod, kind: "cwd" }),
      ]);
    });

    it("record subagents under their own session id", async () => {
      await call("ses_child", "read", { path: "a.ts" });
      await call("ses_grandchild", "read", { path: "a.ts" });
      const instances = readSignals().map((signal) => [signal.agentId, signal.instance]);
      expect(instances.sort()).toEqual([
        ["agent-a", "ses_child"],
        ["agent-a", "ses_grandchild"],
      ]);
    });

    it("record nothing for a session no Paseo agent owns", async () => {
      await call("ses_other", "edit", { path: "src/a.ts" });
      expect(readSignals()).toEqual([]);
    });

    it("record nothing when the daemon that published the agents is gone", async () => {
      publish([agent("agent-a", "ses_root", box.repo)], false);
      await call("ses_root", "read", { path: "a.ts" });
      expect(readSignals()).toEqual([]);
    });

    it("never fail the call when OpenCode cannot answer", async () => {
      await expect(call("ses_missing", "read", {})).resolves.toBeUndefined();
    });
  });

  describe("user prompts", () => {
    it("get the peer note once, as a steered synthetic message that does not resume the session", async () => {
      peerActive();
      await userPrompt("ses_root", "fix the bug");
      expect(oc.synthetic).toEqual([
        {
          sessionID: "ses_root",
          text: expect.stringContaining('"Agent agent-b"'),
          metadata: { source: "paseo-peers" },
          delivery: "steer",
          resume: false,
        },
      ]);
      expect(oc.synthetic[0]?.text).toMatch(/^<inserted-context source="paseo-peers">/);
      await userPrompt("ses_root", "and the next one");
      expect(oc.synthetic).toHaveLength(1);
    });

    it("get the note again after a compaction", async () => {
      peerActive();
      await userPrompt("ses_root", "first");
      oc.contexts.set("ses_root", [{ id: "msg_c", type: "compaction", status: "completed" }]);
      await userPrompt("ses_root", "after compaction");
      expect(oc.synthetic).toHaveLength(2);
    });

    it("get no note without peers", async () => {
      await userPrompt("ses_root", "fix the bug");
      expect(oc.synthetic).toEqual([]);
    });

    it.each([
      ["a slash command", "ses_root", "/compact", {}],
      ["a Paseo peer message", "ses_root", AGENT_MESSAGE, {}],
      ["a queued prompt", "ses_root", "later", { delivery: "queue" }],
      ["an automation", "ses_root", "nightly", { metadata: { automation: "auto_1" } }],
      ["a subagent's prompt", "ses_child", "task", {}],
      ["an unmapped session", "ses_other", "hello", {}],
    ])("skip %s without saving what the agent was told", async (_case, id, text, extra) => {
      peerActive();
      await userPrompt(id, text, extra);
      expect(oc.synthetic).toEqual([]);
      expect(notified()).toBe(false);
    });

    it("skip prompts steered into a running turn", async () => {
      peerActive();
      oc.sessions.set("ses_root", session("ses_root", box.repo, { time: { busy: 2, idle: 1 } }));
      await userPrompt("ses_root", "also do this");
      expect(oc.synthetic).toEqual([]);
      oc.sessions.set("ses_root", session("ses_root", box.repo, { time: { busy: 1, idle: 2 } }));
      await userPrompt("ses_root", "next");
      expect(oc.synthetic).toHaveLength(1);
    });

    it("retries the note on the next prompt if synthetic delivery fails", async () => {
      peerActive();
      let fail = true;
      oc.onSynthetic = () => {
        if (fail) {
          fail = false;
          throw new Error("synthetic delivery failed");
        }
      };
      await expect(userPrompt("ses_root", "first")).resolves.toBeUndefined();
      expect(oc.synthetic).toEqual([]);
      expect(notified()).toBe(false);

      await userPrompt("ses_root", "second");
      expect(oc.synthetic).toHaveLength(1);
      expect(oc.synthetic[0]?.text).toContain('"Agent agent-b"');
      expect(notified()).toBe(true);
    });

    it("does not skip prompts with metadata.automation set to false", async () => {
      peerActive();
      await userPrompt("ses_root", "real prompt", { metadata: { automation: false } });
      expect(oc.synthetic).toHaveLength(1);
    });

    it("never fail the prompt when OpenCode cannot answer", async () => {
      await expect(userPrompt("ses_missing", "hello")).resolves.toBeUndefined();
    });
  });
});
