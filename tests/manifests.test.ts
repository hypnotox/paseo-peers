import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function readJson(relativePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(ROOT, relativePath), "utf8")) as Record<string, unknown>;
}

describe("packaging manifests", () => {
  it("pin core to a commit tarball so OpenCode skips Git dependency preparation", () => {
    expect(readJson("package.json").dependencies).toMatchObject({
      "paseo-plugin-core": expect.stringMatching(
        /^https:\/\/codeload\.github\.com\/hypnotox\/paseo-plugin-core\/tar\.gz\/[0-9a-f]{40}$/,
      ),
    });
  });

  it("keep versions synchronized across all release manifests", () => {
    const pkg = readJson("package.json");
    const agy = readJson("plugin.json");
    const claude = readJson(".claude-plugin/plugin.json");
    const marketplace = readJson(".claude-plugin/marketplace.json");
    const plugins = marketplace.plugins as Array<Record<string, unknown>>;

    expect(typeof pkg.version).toBe("string");
    expect(agy.version).toBe(pkg.version);
    expect(claude.version).toBe(pkg.version);
    expect(plugins).toHaveLength(1);
    expect(plugins[0]?.version).toBe(pkg.version);
  });

  it("reference existing bundle files across all manifests", () => {
    const pkg = readJson("package.json");
    const exportsField = pkg.exports as Record<string, string>;
    const ompField = pkg.omp as { extensions: string[] };
    expect(existsSync(path.join(ROOT, exportsField["./server"] ?? ""))).toBe(true);
    for (const ext of ompField.extensions) {
      expect(existsSync(path.join(ROOT, ext))).toBe(true);
    }

    const paseo = readJson("paseo-plugin.json");
    expect(paseo.id).toBe("hypnotox-peers");
    expect(existsSync(path.join(ROOT, "index.server.ts"))).toBe(true);

    const agyHooks = readJson("hooks.json");
    expect(JSON.stringify(agyHooks)).toContain("./dist/antigravity-hook.mjs");
    expect(existsSync(path.join(ROOT, "dist/antigravity-hook.mjs"))).toBe(true);

    const claudeHooks = readJson("hooks/hooks.json");
    const claudeSerialized = JSON.stringify(claudeHooks);
    expect(claudeSerialized).toContain("CLAUDE_PLUGIN_ROOT");
    expect(claudeSerialized).toContain("/dist/claude-hook.mjs");
    expect(existsSync(path.join(ROOT, "dist/claude-hook.mjs"))).toBe(true);

    expect(existsSync(path.join(ROOT, "dist/codex-hook.mjs"))).toBe(true);
    expect(existsSync(path.join(ROOT, "dist/codex-install.mjs"))).toBe(true);
  });
});
