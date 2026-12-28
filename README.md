<p align="center">
  <img src="plugin/assets/logo-color.svg?v=2" alt="RelayDeck logo" width="96" height="96" />
</p>

<h1 align="center">RelayDeck</h1>

RelayDeck is an Antigravity plugin and MCP app that turns Antigravity into an orchestrator for external coding CLIs.  
It dispatches implementation, debugging, tests, and reviews to parallel workers with a live Workers Monitor, steering, isolated worktrees, and usage analytics.  
It supports 13 native coding CLIs (including DeepSeek Harness, Claude Code, Codex, Gemini, Copilot, Cursor, and OpenCode), ACP agents, and custom CLI templates.

## Quick Start

Requirements: **Node.js >= 20**, **Git**, Antigravity, and at least one supported coding CLI installed and authenticated.

1. Clone RelayDeck:

   ```bash
   git clone https://github.com/PouyaZX4/RelayDeck.git
   ```

2. Configure and install it:

   ```bash
   cd RelayDeck && npm run setup
   ```

3. Restart Antigravity and enable **RelayDeck** in **Plugins**.

`npm run setup` installs the web build dependencies when needed, builds the Workers Monitor and MCP server bundles, validates the plugin when the `agy` CLI is available, installs to `~/.gemini/config/plugins/relay-deck/` (override with `AGY_PLUGIN_DIR`), and configures `config.json` with an automatic `config.json.bak-<timestamp>` backup. Run `npm run setup -- --help` for all flags, or run non-interactively:

```bash
npm run setup -- --preset dsh --model deepseek-official/deepseek-chat --yes
```

## Setup Presets

| Preset | Flag | What it configures |
| --- | --- | --- |
| **AGY + DSH** | `--preset dsh` | Enables DeepSeek Harness with `transport: "oneshot"`, local credential/provider inheritance, discovered DSH model ID, `dsh-default` execution profile, `external-executor` mode, and `strict-workers` routing. |
| **AGY + Claude Code** | `--preset claude` | Enables Claude Code and sets `claude-sonnet` / `claude-opus` as the default execution and advisor profiles. |
| **AGY + Codex** | `--preset codex` | Enables Codex and sets `codex-default` as the default execution profile. |
| **Multi-harness** | `--preset multi` | Preserves your existing enabled harnesses, or enables detected installed CLIs when starting from a fresh config. |

Optional DSH-local switches: `--keep-docs-local`, `--keep-frontend-local`, and `--keep-trivial-local` set `skipPureText`, `skipFrontend`, and `skipTrivial` so those edits stay in Antigravity.

## Doctor & Troubleshooting

Run the read-only diagnostics checklist:

```bash
npm run doctor
```

Doctor checks Node.js and zstd support, the installed plugin version, dual-install conflicts, resolved data paths, `config.json` validity, and enabled harness binaries. It exits `0` when only warnings are present and `1` on hard failures. It never prints secrets or `harness.env` values.

### Windows sandbox `Win32 5` ACL note

On Windows, restricted terminals/sandboxes can fail file operations with **`Win32 error 5` (Access denied)** when ACLs block child processes or access to the repo, plugin folder, or data directory. Run `npm run setup` / `npm run doctor` from a normal terminal outside the restricted sandbox, or grant your user read/write permissions on the repository and `%USERPROFILE%\.gemini\config\plugins` plus the RelayDeck data directory. The setup and build scripts invoke Node directly instead of relying on shell quoting or permission-changing shell commands.

### Node.js version and `zlib.zstdDecompressSync`

Node.js **>= 20** is required. Recovering DSH v4 multi-frame `.zstd` session transcripts additionally requires `zlib.zstdDecompressSync`, which is available in **Node.js 22.15+ / 24+**. On older Node.js versions Doctor reports a warning and those `.zstd` transcripts cannot be read; other RelayDeck features continue to work. Doctor also warns if `dsh` is enabled with a transport other than `"oneshot"`.

### DSH `transport: "oneshot"` vs ACP

The Setup Wizard intentionally sets DSH to `transport: "oneshot"`. That bypasses the bidirectional ACP handshake/probe for reliable headless DSH runs. Use ACP only if your DSH build supports it and you specifically need persistent ACP sessions; headless DSH execution should stay on `"oneshot"`. DSH local `~/.dsh` credential and desktop-provider inheritance are opt-in settings that the DSH preset enables explicitly.

### Do not enable both plugins at once

If `~/.gemini/config/plugins/harnesses-orchestrator` and `~/.gemini/config/plugins/relay-deck` both exist, disable or remove the legacy `harnesses-orchestrator` plugin in Antigravity. RelayDeck's installer and Doctor warn about the legacy folder but never delete it. Keeping both plugins enabled simultaneously can duplicate hooks/tools and confuse routing.

## What You Get

- **Workers Monitor side pane**: live worker streams, search and filters, editable follow-up queues, `Steer live`, warm interrupt, worktree diff/apply, persistent history, and DSH/Antigravity themes.
- **Execution + Advisor model split**: route coding and tests to an execution worker and reviews/architecture checks to an independent read-only advisor.
- **Parallel batches and isolated worktrees**: launch independent tasks with `StartBatch`, auto-isolate writable Git tasks in worktrees, and wake with zero polling via `wait.mjs`.
- **Usage analytics**: token counts, cache hit rates, TTFT, generation TPS, and per-conversation breakdowns for external workers and AGY activity.
- **Settings**: enable harnesses, pick models, set sandbox defaults, tune delegation/advisor/collaboration policy, and manage credentials locally.

## Origin & Credits

RelayDeck is a fork and rebrand of [Yuzuriha03/harnesses-orchestrator](https://github.com/Yuzuriha03/harnesses-orchestrator), licensed under the MIT License. The original copyright notice (`Copyright (c) 2026 Yuzuriha03`) is preserved verbatim in [LICENSE](LICENSE).

Major RelayDeck additions:

- RelayDeck rebrand and unified `resolvePluginPaths(env)` path resolution.
- Dual-theme Workers Monitor (`DSH` ↔ `Antigravity`).
- DSH v4 multi-frame `.zstd` transcript recovery and `transport: "oneshot"` probe bypass.
- AGY brain usage analytics and a redesigned Usage tab.
- Interactive Setup Wizard (`npm run setup`) and Doctor diagnostics (`npm run doctor`).
- Sanitized neutral public defaults and clean fork attribution.

## License

[MIT](LICENSE)
