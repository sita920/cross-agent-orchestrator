# Cross-Agent Orchestrator

[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![Multi-Host](https://img.shields.io/badge/hosts-dsh%20%7C%20Claude%20%7C%20Codex%20%7C%20Gemini%20%7C%20Antigravity-purple)](#supported-host-matrix)

**[English](./README.md)** | **[简体中文](./README.zh-CN.md)**

**Any-Agent Brain → Any-Agent Hands.**  
Install `cross-agent-orchestrator` into **DeepSeek Harness (`dsh`)**, **Claude Code**, **Codex CLI**, **Gemini CLI**, or **Antigravity** so any host model can orchestrate external CLI agents with persistent, module-pinned worker sessions and live model discovery.

---

## Why Cross-Agent Orchestrator?

- **Switch Brain Models Freely**: Worker sessions live in external pool state (`sessionId` + context telemetry), never inside Brain's prompt history. Change your Brain model or thinking tier mid-session without invalidating worker KV caches.
- **Zero Hardcoded Models**: Dynamically probes installed CLI adapters (`dsh`, `claude`, `codex`, `gemini`, or custom adapters) and discovers available models and context windows at runtime.
- **Follow Target Agent's Default**: Leave `model` empty (`""`) to use whatever model is currently configured in the target CLI—zero forced overrides unless you explicitly request one.
- **Flexible Dual Mode (`strictBrain`)**:
  - **Tool-Ready Default (`strictBrain: false`)**: Brain handles quick reads/edits directly and delegates heavy multi-file work, long test suites, or cross-model second opinions to external Hands.
  - **Strict Separation (`strictBrain: true`)**: Brain plans, audits, and verifies only; all implementation and multi-step exploration go to external workers. Toggle anytime via `orch_config`.
- **Module-Pinned Session Reuse & Rotation**: Tracks each worker's context usage (`<75% READY` reuse via `sessionId`, `75–84% PREPARE`, `>=85% ROTATE` with `fresh: true`).
- **4-Tier Smart Worker Selection & `[POOL CAP]` Anti-Sprawl Guard**: Routes tasks through `exact_role` → `scope_match` (`ownedScopes`) / `domain_match` → `cap_fallback` (reusing the lowest-`pct` `READY` worker once `maxActiveWorkers` is reached, default `4`), preventing disposable `batch-*`/`hotfix-*` worker sprawl while keeping `forceNew: true` for genuine parallel disjoint edits.
- **Anti-Recursion Guard (`CROSS_ORCH_WORKER=1`)**: Prevents a spawned external worker (including `dsh` spawning `dsh`) from recursively loading Brain orchestration tools or prompts.

---

## Architecture

```mermaid
flowchart LR
  Brain["Any Host Brain (dsh / Claude Code / Codex / Gemini CLI / Antigravity)"]
  Bridge["Core Engine (MCP Server / dsh Cordis Plugin / CLI Runner)"]
  Pool["Module-Pinned Pool & Telemetry (READY <75% / PREPARE / ROTATE)"]
  Dsh["dsh Worker (CROSS_ORCH_WORKER=1)"]
  Claude["Claude Code CLI"]
  Codex["Codex CLI"]
  Gemini["Gemini CLI"]
  Custom["Custom CLI Adapter"]

  Brain --> Bridge
  Bridge <--> Pool
  Bridge --> Dsh
  Bridge --> Claude
  Bridge --> Codex
  Bridge --> Gemini
  Bridge --> Custom
```

---

## Supported Host Matrix

| Host / Agent | As Brain (Orchestrator) | As Worker (Hands) | Integration Path |
| :--- | :--- | :--- | :--- |
| **DeepSeek Harness (`dsh`)** | Native Cordis plugin (`tools` + `systemPrompt`) | Headless CLI (`--json`, `--session-id`, `--patch`) | `hosts/dsh/index.mjs` |
| **Claude Code** | Plugin + MCP + `/orch` skill | Non-interactive CLI (`--print`, `--resume`) | `hosts/claude/` |
| **Codex CLI** | MCP server + `AGENTS.snippet.md` | Non-interactive CLI (`exec` / `resume`) | `hosts/codex/` |
| **Gemini CLI** | MCP server + `GEMINI.md` snippet | Non-interactive CLI | `hosts/codex/mcp-config.example.json` |
| **Antigravity** | Plugin + MCP + `/orch-x` skill + hook | Subagent / external dispatch | `hosts/antigravity/` |
| **Standalone Node CLI** | Script / CI pipeline | Any adapter | `bin/run-worker.mjs` |

---

## Quick Start & Installation

Clone the repository from [github.com/sita920/cross-agent-orchestrator](https://github.com/sita920/cross-agent-orchestrator) (Node.js `>= 20.0.0`, zero npm install required):

```bash
git clone https://github.com/sita920/cross-agent-orchestrator.git
```

### 1. DeepSeek Harness (`dsh`) — Native Cordis Plugin

```bash
dsh plugin --profile desktop add link:/path/to/cross-agent-orchestrator
```

Verify installation:

```bash
dsh desktop --dump-config | grep cross-agent-orchestrator
```

### 2. Claude Code

Load directly as a plugin directory or mount via the installer:

```bash
claude --plugin-dir /path/to/cross-agent-orchestrator/hosts/claude
```

Or generate standalone user config:

```bash
node /path/to/cross-agent-orchestrator/bin/install.mjs claude
```

### 3. Codex CLI / Gemini CLI / Generic MCP Host

Run the helper installer or copy [`hosts/codex/mcp-config.example.json`](./hosts/codex/mcp-config.example.json) into your MCP config and append [`hosts/codex/AGENTS.snippet.md`](./hosts/codex/AGENTS.snippet.md) to `AGENTS.md` / `GEMINI.md`:

```bash
node /path/to/cross-agent-orchestrator/bin/install.mjs codex
```

### 4. Antigravity

Install/link `hosts/antigravity` into your Antigravity plugins directory (or run the installer):

```bash
node /path/to/cross-agent-orchestrator/bin/install.mjs antigravity
```

Invoke with `/orch-x` inside any Antigravity chat window.

### 5. Standalone CLI Runner

```bash
node /path/to/cross-agent-orchestrator/bin/run-worker.mjs \
  --adapter dsh \
  --role "CLI [api]" \
  --cwd /path/to/workspace \
  --mode exec \
  --prompt "Implement pagination and run unit tests"
```

---

## Tool Reference (`MCP` & `dsh` Cordis)

| Tool | Key Parameters | Purpose |
| :--- | :--- | :--- |
| `orch_list_agents` | `forceRefresh?: boolean` | Probe installed external CLI adapters and model counts. |
| `orch_list_models` | `agent?: string`, `forceRefresh?: boolean` | List discovered models & context windows (`""` = follow default). |
| `orch_pool` | `scopeKey?: string` | Show active module-pinned worker sessions, turns, and status (`READY`/`PREPARE`/`ROTATE`). |
| `orch_config` | `strictBrain?`, `enabled?`, `defaultAgent?`, `defaultModel?`, `defaultPermission?`, `maxActiveWorkers?` | Read or update orchestrator behavior for the current workspace/scope. |
| `orch_dispatch` | `role*`, `prompt*`, `cwd?`, `adapter?`, `model?`, `mode?`, `permission?`, `sessionId?`, `fresh?`, `forceNew?`, `targetFiles?`, `timeoutSec?` | Run or resume an isolated external CLI worker. |

---

## Configuration

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | Enable dynamic Brain protocol injection for the scope. |
| `strictBrain` | `boolean` | `false` | `false` = tool-ready Brain; `true` = strict Brain/Hands separation. |
| `defaultAgent` | `string` | `"dsh"` | Default external adapter (`dsh`, `claude`, `codex`, `gemini`, or custom). |
| `defaultModel` | `string` | `""` | Empty follows target agent's own default; or set e.g. `my-provider:my-model`. |
| `defaultPermission` | `string` | `"workspace-write"` | `"read-only"`, `"workspace-write"`, or `"danger-full-access"`. |
| `preparePct` / `rotatePct` | `number` | `75` / `85` | Context utilization thresholds for `PREPARE` and `ROTATE` signals. |
| `maxActiveWorkers` | `number` | `4` | Active `READY` worker cap (`2–10`) before `[POOL CAP]` triggers lowest-`pct` reuse. |

---

## Security & Privacy Guarantees

- **Zero-Secret Discovery**: Model catalog discovery explicitly strips `apiKey`, `apiKeyEnv`, `baseURL`, `headers`, and token environment names—never exposed to MCP output or Brain prompts.
- **Ephemeral Patch Cleanup**: Temporary per-run model/provider patch files are created only when overriding a cross-profile model and deleted immediately in `finally` blocks.
- **Read-Only Research Enforcement**: Setting `mode: "research"` automatically forces `read-only` permissions regardless of `defaultPermission`.
- **Recursion Safety**: Every spawned worker receives `CROSS_ORCH_WORKER=1`, causing host plugins and hooks to skip Brain registration cleanly.

---

## License

[MIT](./LICENSE) © 2026 cross-agent-orchestrator contributors
