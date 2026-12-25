import { hookCommand, planInstallation, planRemoval } from "paseo-plugin-core/codex";
import { describe, expect, it } from "vitest";
import { peersHooks, runsPeersHook } from "../harness/codex/hooks-file.ts";

const SCRIPT = "/home/u/.codex/hooks/paseo-peers.mjs";
const COMMAND = hookCommand(SCRIPT);
const OURS = { type: "command", command: COMMAND, timeout: 10 };
const CONTINUITY = {
  type: "command",
  command: "node '/home/u/.codex/hooks/paseo-continuity.mjs'",
  timeout: 10,
};
const WALLCLOCK = { type: "command", command: "python3 wallclock.py", timeout: 10 };

/** A hooks.json as other tools leave it: paseo-continuity's tool hook and a prompt hook. */
const EXISTING = {
  hooks: {
    PostToolUse: [{ hooks: [CONTINUITY] }],
    UserPromptSubmit: [{ hooks: [WALLCLOCK] }],
  },
};

describe("hookCommand", () => {
  it("quotes the path for POSIX shells and fish", () => {
    expect(hookCommand("/a b/it's.mjs")).toBe("node '/a b/it'\\''s.mjs'");
  });

  it("matches only commands that run the exact installed script under node", () => {
    const quoted = "/home/o'brien/.codex/hooks/paseo-peers.mjs";
    expect(runsPeersHook(hookCommand(quoted), quoted)).toBe(true);
    expect(runsPeersHook(`node "${quoted}"`, quoted)).toBe(true);
    expect(runsPeersHook(`/usr/local/bin/node '${SCRIPT}'`, SCRIPT)).toBe(true);
    expect(runsPeersHook(`node '${SCRIPT}.bak'`, SCRIPT)).toBe(false);
    expect(runsPeersHook(`${COMMAND} --extra`, SCRIPT)).toBe(false);
    expect(runsPeersHook(`${COMMAND} && true`, SCRIPT)).toBe(false);
    expect(runsPeersHook(`echo '${SCRIPT}'`, SCRIPT)).toBe(false);
    expect(runsPeersHook(undefined, SCRIPT)).toBe(false);
  });
});

describe("planInstallation", () => {
  it("adds one matcher-less group per event after existing groups", () => {
    const { document, actions } = planInstallation(EXISTING, SCRIPT, peersHooks);
    expect(actions.map((a) => [a.event, a.action])).toEqual([
      ["PostToolUse", "added"],
      ["UserPromptSubmit", "added"],
    ]);
    expect(document).toEqual({
      hooks: {
        PostToolUse: [{ hooks: [CONTINUITY] }, { hooks: [OURS] }],
        UserPromptSubmit: [{ hooks: [WALLCLOCK] }, { hooks: [OURS] }],
      },
    });
    expect(planRemoval(document, SCRIPT, peersHooks).positions).toEqual([
      { event: "PostToolUse", group: 1, handler: 0 },
      { event: "UserPromptSubmit", group: 1, handler: 0 },
    ]);
  });

  it("creates the file's structure when there is none", () => {
    const { document } = planInstallation({}, SCRIPT, peersHooks);
    expect(document).toEqual({
      hooks: { PostToolUse: [{ hooks: [OURS] }], UserPromptSubmit: [{ hooks: [OURS] }] },
    });
  });

  it("keeps an installed handler in place, updating an outdated definition", () => {
    const installed = planInstallation(EXISTING, SCRIPT, peersHooks).document;
    expect(planInstallation(installed, SCRIPT, peersHooks)).toEqual({
      document: installed,
      actions: [
        { event: "PostToolUse", group: 1, handler: 0, action: "kept" },
        { event: "UserPromptSubmit", group: 1, handler: 0, action: "kept" },
      ],
    });

    const outdated = {
      hooks: {
        PostToolUse: [
          { hooks: [{ type: "command", command: `node ${SCRIPT}` }] },
          { hooks: [CONTINUITY] },
        ],
        UserPromptSubmit: [{ hooks: [OURS] }],
      },
    };
    const { document, actions } = planInstallation(outdated, SCRIPT, peersHooks);
    expect(actions.map((a) => [a.event, a.action])).toEqual([
      ["PostToolUse", "updated"],
      ["UserPromptSubmit", "kept"],
    ]);
    expect(planRemoval(document, SCRIPT, peersHooks).positions).toEqual([
      { event: "PostToolUse", group: 0, handler: 0 },
      { event: "UserPromptSubmit", group: 0, handler: 0 },
    ]);
  });

  it("keeps unrelated top-level keys", () => {
    const { document } = planInstallation({ version: 1, ...EXISTING }, SCRIPT, peersHooks);
    expect(document.version).toBe(1);
  });
});

describe("planRemoval", () => {
  it("restores the file as it was before installing", () => {
    const installed = planInstallation(EXISTING, SCRIPT, peersHooks).document;
    expect(planRemoval(installed, SCRIPT, peersHooks).document).toEqual(EXISTING);
  });

  it("keeps other handlers of a shared group and drops events left empty", () => {
    const shared = {
      hooks: {
        PostToolUse: [{ matcher: "*", hooks: [CONTINUITY, OURS] }],
        UserPromptSubmit: [{ hooks: [OURS] }],
      },
    };
    expect(planRemoval(shared, SCRIPT, peersHooks).document).toEqual({
      hooks: { PostToolUse: [{ matcher: "*", hooks: [CONTINUITY] }] },
    });
  });

  it("handles an apostrophe in CODEX_HOME without duplicating or leaving hooks behind", () => {
    const quotedScript = "/home/o'brien/.codex/hooks/paseo-peers.mjs";
    const first = planInstallation(EXISTING, quotedScript, peersHooks);
    expect(first.actions.map((a) => [a.event, a.action])).toEqual([
      ["PostToolUse", "added"],
      ["UserPromptSubmit", "added"],
    ]);
    expect(planRemoval(first.document, quotedScript, peersHooks).positions).toEqual([
      { event: "PostToolUse", group: 1, handler: 0 },
      { event: "UserPromptSubmit", group: 1, handler: 0 },
    ]);

    const second = planInstallation(first.document, quotedScript, peersHooks);
    expect(second).toEqual({
      document: first.document,
      actions: [
        { event: "PostToolUse", group: 1, handler: 0, action: "kept" },
        { event: "UserPromptSubmit", group: 1, handler: 0, action: "kept" },
      ],
    });
    expect(planRemoval(first.document, quotedScript, peersHooks).document).toEqual(EXISTING);
  });

  it("does not match another handler whose script path starts with the installed hook path", () => {
    const similar = {
      type: "command",
      command: `node '${SCRIPT}.bak'`,
      timeout: 10,
    };
    const wrapped = {
      type: "command",
      command: `${COMMAND} --other`,
      timeout: 10,
    };
    const doc = {
      hooks: {
        PostToolUse: [{ hooks: [similar] }],
        UserPromptSubmit: [{ hooks: [wrapped] }],
      },
    };
    expect(planRemoval(doc, SCRIPT, peersHooks).positions).toEqual([]);

    const installed = planInstallation(doc, SCRIPT, peersHooks);
    expect(installed.actions.map((a) => [a.event, a.action])).toEqual([
      ["PostToolUse", "added"],
      ["UserPromptSubmit", "added"],
    ]);
    expect(installed.document).toEqual({
      hooks: {
        PostToolUse: [{ hooks: [similar] }, { hooks: [OURS] }],
        UserPromptSubmit: [{ hooks: [wrapped] }, { hooks: [OURS] }],
      },
    });
    expect(planRemoval(installed.document, SCRIPT, peersHooks).document).toEqual(doc);
  });
});
