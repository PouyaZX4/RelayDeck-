# Changelog

All notable changes to **RelayDeck** are documented in this file.

## [1.2.0] - 2026-12-28

### Highlights

- **RelayDeck Rebrand & Unified Path Resolution**: Renamed the plugin, MCP server, UI, assets, and documentation to **RelayDeck** and centralized path resolution behind `resolvePluginPaths(env)` so plugin data, config, live signals, plan grants, and collaboration grants resolve consistently everywhere.
- **Dual-Theme Workers Monitor (`DSH` ↔ `Antigravity`)**: Added a live Monitor theme switch that shifts the side pane — worker list, chat stream, and composer — between the compact DSH style and the Antigravity app style.
- **DSH v4 `.zstd` Recovery & Oneshot Probe Bypass**: Recovered DSH v4 multi-frame `.zstd` session transcripts and added `transport: "oneshot"` handling that bypasses the bidirectional ACP probe for headless DSH runs.
- **AGY Brain Usage Analytics & Redesigned Usage Tab**: Added AGY brain token/usage aggregation alongside external worker telemetry and redesigned the Usage tab with source filters, token splits, and per-conversation summaries.
- **Setup Wizard & Doctor Diagnostics**: Added an interactive and scriptable `npm run setup` wizard (`dsh`, `claude`, `codex`, and `multi` presets) and read-only `npm run doctor` diagnostics for Node/zstd support, plugin install state, paths, config validation, and enabled CLI probes.
- **Sanitized Neutral Public Defaults & Attribution**: Replaced machine-specific defaults with neutral public ones and preserved MIT attribution to [Yuzuriha03/harnesses-orchestrator](https://github.com/Yuzuriha03/harnesses-orchestrator).

## [1.0.0] - 2026-12-22

### Highlights

- **Full Native Bidirectional Protocols Across All 13 Built-In Harnesses + Universal ACP**:
  - **Pi CLI (`pi-rpc`)**: Persistent `--mode rpc` stdio sessions with `get_state`, multi-turn warm model/thinking sync (`set_model`, `set_thinking_level`), live mid-turn `steer`, warm `abort` / `abort_bash`, and automatic headless `extension_ui_request` cancellation.
  - **OpenAI Codex CLI (`codex-app-server`)**: Persistent `app-server --listen stdio://` JSON-RPC sessions (`initialize` → `thread/start` / `thread/resume` → multi-turn `turn/start`), `expectedTurnId`-checked live `turn/steer`, warm `turn/interrupt`, per-turn incremental token usage delta accounting, and reverse sandbox patch/command approval enforcement (including `*** Move to:` / `Rename to:` destination checks).
  - **Claude Code / Qwen Code / Amp CLI (`*-stream-json`)**: Persistent open-stdin JSON user framing, `--replay-user-messages` echo suppression, reverse `control_request` (`can_use_tool`) path & command sandbox enforcement, live mid-turn `steer`, and `control_request: interrupt`.
  - **Factory Droid (`droid-jsonrpc`)**: Native `stream-jsonrpc` (`factoryApiVersion: "1.0.0"`) multi-turn sessions with `droid.request_permission` sandbox enforcement and live steering.
  - **Gemini CLI / OpenCode / DeepSeek Harness (`dsh`) / GitHub Copilot CLI / Cursor CLI / Kimi CLI / Goose CLI / Universal `acp`**: Persistent multi-turn `acp` (`session/prompt`) sessions; unlocks `read-only` and `workspace-write` per-tool permission enforcement on ACP-capable CLIs while failing closed if pre-turn fallback would escalate permissions.
  - **Warm `LiveSessionPool` & Automatic One-Shot Fallback**: Bounded LRU warm process pool for zero-cold-start `ResumeTask` and follow-up chains, per-harness transport mode (`auto` / `bidirectional` / `oneshot`), and seamless pre-turn fallback to legacy one-shot CLI execution when bidirectional handshakes are unavailable.
- **7-Mode `SteerTask` & Interactive Queue Editor**:
  - Added live mid-turn injection (`mode: "steer"` with automatic front-of-queue fallback), protocol-level warm `interrupt` (`preserve_queue`), and full queue editing (`edit_followup`, `remove_followup`, `replace_queue`, `clear_queue`).
  - Added an interactive, IME-safe, accessible Follow-up Queue Editor and `Steer live` / `Queue next` controls to **Workers Monitor**.
- **Execution / Advisor Dispatch Policy & `delegationMode`**:
  - Added `policy.delegationMode` (`on-demand` / `prefer-workers` / `strict-workers`), configurable retry budgets, user-gated Advisor efforts, and warm-session `ResumeTask` rework rules in `plugin/rules/AGENTS.md`.
- **Zero-Poll Background Wakeup, Isolated Worktrees & Usage Analytics**:
  - Event-driven `fs.watch` completion waiter (`plugin/bin/wait.mjs`) for instant zero-token background wakeups without wall-clock worker kill timeouts.
  - Conflict-checked Git `worktree` diff, apply, and cleanup across all backends.
  - **Usage** analytics tab tracking token usage, cache hit rates, TTFT, and active generation TPS by model and main conversation.
