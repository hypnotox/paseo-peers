import { describe, expect, it } from "vitest";
import {
  findPeersHooks,
  hookCommand,
  runsPeersHook,
  withoutPeersHooks,
  withPeersHooks,
} from "../harness/codex/hooks-file.ts";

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

describe("withPeersHooks", () => {
  it("adds one matcher-less group per event after existing groups", () => {
    const { document, changed } = withPeersHooks(EXISTING, SCRIPT, COMMAND);
    expect(changed).toEqual(["PostToolUse", "UserPromptSubmit"]);
    expect(document).toEqual({
      hooks: {
        PostToolUse: [{ hooks: [CONTINUITY] }, { hooks: [OURS] }],
        UserPromptSubmit: [{ hooks: [WALLCLOCK] }, { hooks: [OURS] }],
      },
    });
    expect(findPeersHooks(document, SCRIPT)).toEqual([
      { event: "PostToolUse", group: 1, handler: 0 },
      { event: "UserPromptSubmit", group: 1, handler: 0 },
    ]);
  });

  it("creates the file's structure when there is none", () => {
    const { document } = withPeersHooks({}, SCRIPT, COMMAND);
    expect(document).toEqual({
      hooks: { PostToolUse: [{ hooks: [OURS] }], UserPromptSubmit: [{ hooks: [OURS] }] },
    });
  });

  it("keeps an installed handler in place, updating an outdated definition", () => {
    const installed = withPeersHooks(EXISTING, SCRIPT, COMMAND).document;
    expect(withPeersHooks(installed, SCRIPT, COMMAND)).toEqual({
      document: installed,
      changed: [],
      actions: { PostToolUse: "kept", UserPromptSubmit: "kept" },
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
    const { document, changed } = withPeersHooks(outdated, SCRIPT, COMMAND);
    expect(changed).toEqual(["PostToolUse"]);
    expect(findPeersHooks(document, SCRIPT)).toEqual([
      { event: "PostToolUse", group: 0, handler: 0 },
      { event: "UserPromptSubmit", group: 0, handler: 0 },
    ]);
  });

  it("keeps unrelated top-level keys", () => {
    const { document } = withPeersHooks({ version: 1, ...EXISTING }, SCRIPT, COMMAND);
    expect(document.version).toBe(1);
  });
});

describe("withoutPeersHooks", () => {
  it("restores the file as it was before installing", () => {
    const installed = withPeersHooks(EXISTING, SCRIPT, COMMAND).document;
    expect(withoutPeersHooks(installed, SCRIPT)).toEqual(EXISTING);
  });

  it("keeps other handlers of a shared group and drops events left empty", () => {
    const shared = {
      hooks: {
        PostToolUse: [{ matcher: "*", hooks: [CONTINUITY, OURS] }],
        UserPromptSubmit: [{ hooks: [OURS] }],
      },
    };
    expect(withoutPeersHooks(shared, SCRIPT)).toEqual({
      hooks: { PostToolUse: [{ matcher: "*", hooks: [CONTINUITY] }] },
    });
  });

  it("handles an apostrophe in CODEX_HOME without duplicating or leaving hooks behind", () => {
    const quotedScript = "/home/o'brien/.codex/hooks/paseo-peers.mjs";
    const quotedCommand = hookCommand(quotedScript);
    const first = withPeersHooks(EXISTING, quotedScript, quotedCommand);
    expect(first.changed).toEqual(["PostToolUse", "UserPromptSubmit"]);
    expect(findPeersHooks(first.document, quotedScript)).toEqual([
      { event: "PostToolUse", group: 1, handler: 0 },
      { event: "UserPromptSubmit", group: 1, handler: 0 },
    ]);

    const second = withPeersHooks(first.document, quotedScript, quotedCommand);
    expect(second).toEqual({
      document: first.document,
      changed: [],
      actions: { PostToolUse: "kept", UserPromptSubmit: "kept" },
    });
    expect(withoutPeersHooks(first.document, quotedScript)).toEqual(EXISTING);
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
    expect(findPeersHooks(doc, SCRIPT)).toEqual([]);

    const installed = withPeersHooks(doc, SCRIPT, COMMAND);
    expect(installed.changed).toEqual(["PostToolUse", "UserPromptSubmit"]);
    expect(installed.document).toEqual({
      hooks: {
        PostToolUse: [{ hooks: [similar] }, { hooks: [OURS] }],
        UserPromptSubmit: [{ hooks: [wrapped] }, { hooks: [OURS] }],
      },
    });
    expect(withoutPeersHooks(installed.document, SCRIPT)).toEqual(doc);
  });
});
