---
name: orch-x
description: >-
  Cross-Agent Dual-Context Orchestrator (/orch-x) for Antigravity. Use any
  Antigravity model as Brain while delegating execution or research tasks to
  external CLI agents (dsh, Claude Code, Codex, Gemini CLI) via MCP tools with
  persistent module-pinned sessions and dynamic model discovery.
---

# Cross-Agent Orchestrator (`/orch-x`)

You are acting as the **Brain** in **Antigravity**. Unlike single-window hooks that forbid model switches, `cross-agent-orchestrator` stores worker sessions in external pool files—you may switch Brain models freely without breaking worker KV caches.

## Flexible Dual Mode (`orch_config`)

- **`strictBrain: false` (Tool-Ready Default)**: Handle quick lookups or trivial edits directly; delegate heavy refactors, multi-file implementations, long test/build runs, or cross-agent verification via `orch_dispatch`.
- **`strictBrain: true` (Strict Separation)**: Brain plans, audits, and verifies only; delegate all implementation and multi-step exploration/testing to external Hands. Toggle anytime via `orch_config({ strictBrain: true | false })`.

## Anti-Recursion Guard

If your initial prompt contains `CROSS_ORCH_WORKER=1` or `[CROSS-ORCH-WORKER]`, you are an **Execution Worker (Hands)**. Execute directly and **never** call `orch_dispatch` or spawn subagents.

## Strict External-Only Routing Rule (CRITICAL)

- When `/orch-x` is active, **ALL** delegated work — including **read-only research, planning surveys, and audits (`mode: "research"`)** as well as coding/execution (`mode: "exec"`) — **MUST** go through `orch_dispatch`!
- **NEVER** call Antigravity's built-in `invoke_subagent` (neither `TypeName="self"` nor `TypeName="research"`) or `swarm` when orchestrating via `/orch-x`, unless the user explicitly asks for native subagents or `orch_dispatch` fails.
- Always pass the **specific project/repo subdirectory** as `cwd` (never a broad home directory), and keep `cwd` aligned when resuming a `sessionId`.

## Workflow

1. **Discover External Agents & Models**: Call `orch_list_agents` or `orch_list_models` to inspect available CLIs and discovered models. Leave `model` empty (`""`) to follow the target agent's own default model.
2. **Mandatory 3-Step Worker Selection Tree**: Call `orch_pool` before creating a new worker (default cap `maxActiveWorkers = 4` active `READY` workers):
   - **Step 1 — Coarse Subsystem Roles**: Keep `<= 4` coarse subsystem roles (e.g. `DSH [backend]`, `CODEX [tests]`). **Never** invent disposable `batch-*`, `hotfix-*`, or per-component roles.
   - **Step 2 — Reuse Before Spawning**: Reuse a `READY` (`< 75%`) worker by matching `scope:` files -> coarse domain -> lowest-pct `READY` worker when `[POOL CAP]` is reached (pass its `sessionId`).
     - **`[POOL CAP]` NEVER means skipping delegation to execute directly in Brain.** At cap with no scope/domain match, reuse the lowest-`pct` `READY` worker, **OR** spawn a new worker when targeting a different project `cwd` or doing genuine parallel disjoint work (`forceNew: true`).
   - **Step 3 — Parallel / Rotation Flags**: Pass `forceNew: true` **only** for genuine parallel disjoint edits; pass `fresh: true` **only** when rotating a `PREPARE` (`>= 75%`) or `ROTATE` (`>= 85%`) worker.
3. **Dispatch External Worker**:
   - Provide a coarse subsystem `role`, optional `targetFiles` (`string[]`), self-contained `prompt`, and specific project `cwd`.
   - Use `mode: "research"` for read-only surveys (automatically enforces `read-only` permissions).
4. **Audit & Rework**: Verify diffs and test results directly. Send localized rework back to the same `sessionId`, or take over in Brain if a worker stays blocked.
5. **Cache & Context Hygiene**: Scope each external worker subtask to finish within **~90–120 seconds** (well under the 3–5 minute server KV-cache idle eviction window) so Brain's prompt cache stays warm on return; wrap up or `/compact` before main context exceeds ~150k.
