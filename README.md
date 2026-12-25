# paseo-peers

Tells each [Paseo](https://paseo.sh) agent which other Paseo agents are active in its git checkout, so agents sharing a repository don't trip over each other's commits, merges, stashes, rebases, resets or branch switches.

```text
<inserted-context source="paseo-peers">
Other Paseo agents active in /home/me/Projects/app:
- "Fix flaky tests" (codex, agent 1a2b3c4, running; 2 subagents active here)
- "Docs pass" (antigravity, agent 9f8e7d6, child of "Release prep" (5e6f7a8), last active 3m ago)
Commits need no coordination when they include only your changes and leave others' staging intact.
Coordinate only if you could disrupt others' work, for example by editing the same lines, merging, stashing, rebasing, resetting or switching branches.
Use `checkout_peers` if unsure who's active. `set_checkout` declares a checkout your tool calls do not show.
</inserted-context>
```

Supports **Claude Code**, **Codex**, **omp**, **OpenCode**, and **Antigravity** (`agy`). Only agents started by Paseo take part; other sessions are left alone.

Part of [paseo-plugins](https://github.com/hypnotox/paseo-plugins), a catalog of published Paseo plugins.

## How it works

- **When the note comes:** only with a user prompt. The first prompt gets a note if peers are active. Later prompts get one when the set of peers changes, including when everyone leaves. After compaction or `/clear`, the next user prompt counts as the first again. Slash commands, agent messages and automatic notifications leave the note pending. A batch that also contains a person's prompt still counts.
- **Active:** an open agent that is running (including background work and subagents) or used a tool in the last 5 minutes.
- **Where an agent works:** the git top-level of its working directory, of files its tools wrote, and of directories its shell commands `cd` or `git -C` into. A subagent working in a worktree puts its agent in that worktree, not in the root.
- **Who counts:** every other active agent in the checkout, including the agent's Paseo parent and siblings. An agent's own subagents and Paseo children never count. Another agent's subagents are attributed to it.
- **Tools:** with the Paseo plugin, agents get `checkout_peers` (the current list) and `set_checkout` (declare a checkout the hooks cannot see, such as a script that changes directory internally or `cd "$WT"`; `set_checkout({ clear: true })` to return). A declaration lapses when its directory is removed.

The Paseo plugin publishes agent state to `~/.local/state/paseo-peers/`; the harness integrations record where each agent works there and add the note. Without the Paseo plugin, the integrations (all except OpenCode) still work from what they record, without titles, run state or parent links.

When an agent opens, Peers can host other plugins’ modules in the [shared runtime](https://github.com/hypnotox/paseo-plugin-core/blob/v0.3.0/runtime.md). The tools and harness integrations still compute peer lists locally using the same rules. Peers keeps agent snapshots and checkout paths out of shared hooks and runtime checkpoints.

## Requirements

- Paseo Git installation and updates need **npm** on the daemon host and access to GitHub. Paseo installs the pinned [paseo-plugin-core](https://github.com/hypnotox/paseo-plugin-core) library automatically. For a local path install, run `npm ci` in the checkout first.
- **Paseo 0.21+** with `pluginsEnabled` and `daemon.tools.enabled`.
- **Node.js 22+** on `PATH` for the Claude Code, Codex and Antigravity hooks (bundled; no `npm install`).
- Linux for process-liveness checks (`/proc`); elsewhere liveness falls back to `kill -0`.

## Installation

Install the Paseo plugin, then the integration for each harness you use. Running agents pick everything up when their session next opens.

### Paseo plugin

```bash
paseo daemon config set pluginsEnabled true
paseo daemon config set daemon.tools.enabled true
paseo plugin install git:hypnotox/paseo-peers
```

Run `paseo plugin ls` to confirm `hypnotox-peers` is `running`.

### Harnesses

<details>
<summary><strong>Claude Code</strong></summary>

```bash
claude plugin marketplace add hypnotox/paseo-peers
claude plugin install paseo-peers@paseo-peers
```

Tool-call hooks run asynchronously; the prompt hook adds the note as `additionalContext`.

</details>

<details>
<summary><strong>Codex</strong></summary>

Codex ties plugin-hook trust to a hash of the whole plugin directory, so the hook installs as a user-level hook:

```bash
git clone https://github.com/hypnotox/paseo-peers.git /path/to/paseo-peers
node /path/to/paseo-peers/dist/codex-install.mjs
```

The installer previews its changes and asks first (`--yes` skips the question). It copies the hook to `$CODEX_HOME/hooks/paseo-peers.mjs`, adds `PostToolUse` and `UserPromptSubmit` entries to `hooks.json` after existing ones, and records their trust through `codex app-server`. Update with `git pull` and a re-run; remove with `--remove`.

Removal may leave an empty group in `hooks.json` to preserve trust for later groups. If you manually combined handlers in the same group, review those following the removed handler.

</details>

<details>
<summary><strong>omp</strong></summary>

```bash
omp plugin install github:hypnotox/paseo-peers
```

</details>

<details>
<summary><strong>OpenCode</strong></summary>

```bash
opencode plugin add git+https://github.com/hypnotox/paseo-peers.git
```

Paseo runs one OpenCode server for all agents, so the plugin finds each session's agent through the Paseo plugin's state; it needs the Paseo plugin.

</details>

<details>
<summary><strong>Antigravity (<code>agy</code>)</strong></summary>

```bash
git clone https://github.com/hypnotox/paseo-peers.git ~/.gemini/config/plugins/paseo-peers
```

Or `agy plugin install /path/to/paseo-peers`.

</details>

## Limits

- An agent working elsewhere in ways its tool calls do not show (a script that changes directory, an editor outside the harness) needs `set_checkout`.
- A long-idle agent drops out after 5 minutes even if it will resume work in the same checkout.
- Per-harness gaps are listed in `docs/topics/harness-*.md`.

## Development

Requires **Node.js 22.18+** (runs the TypeScript build script directly).

```bash
npm ci
npm run bundle    # rebuild the committed bundles in dist/
npm run check     # format, lint, types, dead code, bundle freshness, tests, plugin validators
./awf check       # docs and workflow files
```

See [AGENTS.md](AGENTS.md) for contributor rules and `docs/` for design and per-harness details.

## License

[AGPL-3.0-only](LICENSE).
