# Cross-Agent Orchestrator（跨智能体编排器）

[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![Multi-Host](https://img.shields.io/badge/hosts-dsh%20%7C%20Claude%20%7C%20Codex%20%7C%20Gemini%20%7C%20Antigravity-purple)](#支持矩阵)

**[English](./README.md)** | **[简体中文](./README.zh-CN.md)**

**任意宿主为大脑（Brain）→ 任意 CLI Agent 为手脚（Hands）。**  
将 `cross-agent-orchestrator` 安装到 **DeepSeek Harness (`dsh`)**、**Claude Code**、**Codex CLI**、**Gemini CLI** 或 **Antigravity** 中，让当前主模型自由调度外部 CLI 智能体执行编码、测试与调研，并自动按模块持久化复用子会话与动态发现模型目录。

---

## 核心特性

- **大脑模型自由切换**：外部 Worker 会话（`sessionId` 与上下文遥测）独立持久化在工作区外部池中，主窗口随时切换模型或思考等级也不会破坏 Worker 的 KV 缓存。
- **零硬编码模型**：启动与运行时动态探测本机已安装的 CLI 适配器（`dsh`、`claude`、`codex`、`gemini` 或自定义适配器）及其可用模型与上下文窗口。
- **默认跟随目标 Agent 配置**：`model` 留空（`""`）即自动沿用目标 CLI 当前选定的默认模型，零强制覆盖；需要跨模型协作时再显式指定 `my-provider:my-model`。
- **弹性双模式（`strictBrain`）**：
  - **Tool-Ready 默认模式（`strictBrain: false`）**：轻量点查/小改由 Brain 直接完成；大规模重构、长耗时跑测或跨模型二审交给外部 Hands。
  - **严格隔离模式（`strictBrain: true`）**：Brain 仅负责规划、审计与验收，实现与多步探索全权交由外部 Worker。可随时通过 `orch_config` 切换。
- **按模块固定会话复用与轮换**：自动追踪每个 Worker 的上下文水位（`<75% READY` 传 `sessionId` 续用、`75–84% PREPARE`、`>=85% ROTATE` 传 `fresh: true` 轮换）。
- **四级智能选人 & `[POOL CAP]` 防泛滥护栏**：按 `exact_role` → `scope_match`（`ownedScopes` 文件归属）/ `domain_match` → `cap_fallback`（达到 `maxActiveWorkers` 默认 `4` 上限时自动复用最低水位 `READY` Worker）逐级匹配，杜绝一次性 `batch-*`/`hotfix-*` 子代理泛滥，同时保留 `forceNew: true` 支持真正互不相交的并行修改。
- **防递归安全护栏（`CROSS_ORCH_WORKER=1`）**：派发外部 Worker（包括 `dsh` 调用 `dsh`）时自动注入环境变量与标记，阻止子进程递归加载 Brain 编排工具或提示词。

---

## 架构总览

```mermaid
flowchart LR
  Brain["任意宿主大脑 (dsh / Claude Code / Codex / Gemini CLI / Antigravity)"]
  Bridge["核心编排引擎 (MCP Server / dsh Cordis 插件 / CLI Runner)"]
  Pool["按模块持久化会话池与遥测 (READY <75% / PREPARE / ROTATE)"]
  Dsh["dsh Worker (CROSS_ORCH_WORKER=1)"]
  Claude["Claude Code CLI"]
  Codex["Codex CLI"]
  Gemini["Gemini CLI"]
  Custom["自定义 CLI 适配器"]

  Brain --> Bridge
  Bridge <--> Pool
  Bridge --> Dsh
  Bridge --> Claude
  Bridge --> Codex
  Bridge --> Gemini
  Bridge --> Custom
```

---

## 支持矩阵

| 宿主 / Agent | 作为大脑（Brain） | 作为手脚（Hands） | 接入方式 |
| :--- | :--- | :--- | :--- |
| **DeepSeek Harness (`dsh`)** | 原生 Cordis 插件（`tools` + `systemPrompt`） | Headless CLI（`--json` / `--session-id` / `--patch`） | `hosts/dsh/index.mjs` |
| **Claude Code** | 插件 + MCP + `/orch` 技能 | 非交互 CLI（`--print` / `--resume`） | `hosts/claude/` |
| **Codex CLI** | MCP Server + `AGENTS.snippet.md` | 非交互 CLI（`exec` / `resume`） | `hosts/codex/` |
| **Gemini CLI** | MCP Server + `GEMINI.md` 片段 | 非交互 CLI | `hosts/codex/mcp-config.example.json` |
| **Antigravity** | 插件 + MCP + `/orch-x` 技能 + Hook | 子代理 / 外部 CLI 派发 | `hosts/antigravity/` |
| **独立 Node CLI** | 脚本 / CI 流水线 | 任意适配器 | `bin/run-worker.mjs` |

---

## 快速安装与使用

从 [github.com/sita920/cross-agent-orchestrator](https://github.com/sita920/cross-agent-orchestrator) 克隆仓库（仅需 Node.js `>= 20.0.0`，零第三方依赖）：

```bash
git clone https://github.com/sita920/cross-agent-orchestrator.git
```

### 1. DeepSeek Harness (`dsh`) — 原生 Cordis 插件

```bash
dsh plugin --profile desktop add link:/path/to/cross-agent-orchestrator
```

验证插件已挂载：

```bash
dsh desktop --dump-config | grep cross-agent-orchestrator
```

### 2. Claude Code

直接作为插件目录加载，或使用安装器写入配置：

```bash
claude --plugin-dir /path/to/cross-agent-orchestrator/hosts/claude
```

或生成独立配置：

```bash
node /path/to/cross-agent-orchestrator/bin/install.mjs claude
```

### 3. Codex CLI / Gemini CLI / 通用 MCP 宿主

运行安装器或参考 [`hosts/codex/mcp-config.example.json`](./hosts/codex/mcp-config.example.json) 挂载 MCP，并将 [`hosts/codex/AGENTS.snippet.md`](./hosts/codex/AGENTS.snippet.md) 追加到项目的 `AGENTS.md` / `GEMINI.md`：

```bash
node /path/to/cross-agent-orchestrator/bin/install.mjs codex
```

### 4. Antigravity

安装或软链 `hosts/antigravity` 到 Antigravity 插件目录（或运行安装器）：

```bash
node /path/to/cross-agent-orchestrator/bin/install.mjs antigravity
```

在聊天窗口输入 `/orch-x` 即可激活跨 Agent 编排。

### 5. 独立 CLI 直接调用

```bash
node /path/to/cross-agent-orchestrator/bin/run-worker.mjs \
  --adapter dsh \
  --role "CLI [api]" \
  --cwd /path/to/workspace \
  --mode exec \
  --prompt "实现分页接口并运行单元测试"
```

---

## 工具接口参考（`MCP` 与 `dsh` Cordis 共有）

| 工具名 | 核心参数 | 用途 |
| :--- | :--- | :--- |
| `orch_list_agents` | `forceRefresh?: boolean` | 探测本机已安装的外部 CLI 适配器与可用模型数量。 |
| `orch_list_models` | `agent?: string`, `forceRefresh?: boolean` | 列出指定或全部外部 Agent 的模型与上下文窗口（留空即跟随默认）。 |
| `orch_pool` | `scopeKey?: string` | 查看当前工作区按模块固定复用的 Worker 会话、轮次与水位状态。 |
| `orch_config` | `strictBrain?`, `enabled?`, `defaultAgent?`, `defaultModel?`, `defaultPermission?`, `maxActiveWorkers?` | 读取或修改当前工作区的编排策略与默认适配器/模型。 |
| `orch_dispatch` | `role*`, `prompt*`, `cwd?`, `adapter?`, `model?`, `mode?`, `permission?`, `sessionId?`, `fresh?`, `forceNew?`, `targetFiles?`, `timeoutSec?` | 派发或断点续聊外部 CLI Worker。 |

---

## 配置项说明

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | 是否为当前工作区注入跨 Agent 编排协议。 |
| `strictBrain` | `boolean` | `false` | `false` = Tool-Ready 弹性模式；`true` = 严格分离大脑与手脚。 |
| `defaultAgent` | `string` | `"dsh"` | 默认外部适配器（`dsh`、`claude`、`codex`、`gemini` 或自定义）。 |
| `defaultModel` | `string` | `""` | 留空自动跟随目标 Agent 默认模型；也可显式指定 `my-provider:my-model`。 |
| `defaultPermission` | `string` | `"workspace-write"` | `"read-only"`、`"workspace-write"` 或 `"danger-full-access"`。 |
| `preparePct` / `rotatePct` | `number` | `75` / `85` | 触发 `PREPARE` 与 `ROTATE` 轮换提醒的上下文占比阈值。 |
| `maxActiveWorkers` | `number` | `4` | 触发 `[POOL CAP]` 最低水位复用保底前的活跃 `READY` Worker 上限（`2–10`）。 |

---

## 安全与隐私保障

- **零密钥脱敏探测**：模型目录发现层会自动剔除 `apiKey`、`apiKeyEnv`、`baseURL`、`headers` 等敏感字段，绝不透出给 MCP 输出或 Brain 提示词。
- **临时配置用完即删**：仅在跨 profile 切换模型时按需生成临时 `--patch` 文件，并在 `finally` 阶段立即清理。
- **调研自动锁只读**：当 `mode: "research"` 时强制降级为 `read-only` 权限，防止只读探索误改代码。
- **递归安全隔离**：所有外部 Worker 均带 `CROSS_ORCH_WORKER=1` 启动，宿主插件与 Hook 会自动跳过 Brain 规则与工具注册。

---

## 开源协议

[MIT](./LICENSE) © 2026 cross-agent-orchestrator contributors
