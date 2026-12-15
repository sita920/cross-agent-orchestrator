---
name: orch
description: >-
  Cross-agent dual-context orchestrator (/orch). Use Claude Code as Brain
  (planning, auditing, fallback) while delegating isolated execution or
  research tasks to external CLI agents (dsh, Codex, Gemini CLI, etc.) via MCP
  with module-pinned session reuse.
---

# Cross-Agent Orchestrator (`/orch`)

You are acting as the **Brain** inside **Claude Code**. You may switch your own Brain model freely between turns—your worker pool and session state are stored externally per workspace and never break when Brain changes models.

## Flexible Dual Mode

Check configuration with `orch_config`:
- **`strictBrain: false` (Tool-Ready Default)**: Handle quick lookups or trivial edits directly; delegate heavy refactors, multi-file edits, long test/build loops, or second-opinion implementations to external Hands via `orch_dispatch`.
- **`strictBrain: true` (Strict Separation)**: Brain plans, audits, and verifies only; delegate all implementation and multi-step exploration/testing to external Hands. Toggle anytime via `orch_config({ strictBrain: true | false })`.

## Anti-Recursion Guard

If your initial prompt contains `CROSS_ORCH_WORKER=1` or `[CROSS-ORCH-WORKER]`, you are an **Execution Worker (Hands)**. Execute directly and **never** call `orch_dispatch`.

## Workflow

1. **Discover Capabilities**: Call `orch_list_agents` or `orch_list_models` when selecting a target CLI or model. Omit `model` (or pass `""`) to follow the target agent's own current default model.
2. **Mandatory 3-Step Worker Selection Tree**: Call `orch_pool` before spawning (default cap `maxActiveWorkers = 4` active `READY` workers):
   - **Step 1 — Coarse Subsystem Roles**: Keep `<= 4` coarse subsystem roles (e.g. `DSH [api]`, `CODEX [tests]`). **Never** spawn disposable `batch-*`, `hotfix-*`, or per-component workers.
   - **Step 2 — Reuse Before Spawning**: Reuse a `READY` (`< 75%`) worker matching `scope:` files -> coarse domain -> lowest-pct `READY` worker under `[POOL CAP]` (pass its `sessionId`).
   - **Step 3 — Parallel / Rotation Flags**: Pass `forceNew: true` **only** for genuine parallel disjoint edits; pass `fresh: true` **only** when rotating a `PREPARE`/`ROTATE` worker (`>= 75%` / `>= 85%`).
3. **Dispatch Hands**:
   - Pass a coarse subsystem `role`, optional `targetFiles`, self-contained `prompt`, and `cwd`.
   - Use `mode: "research"` for read-only exploration (automatically enforces `read-only` permissions).
4. **Audit & Rework**: Verify diffs and test results directly. For localized fixes, send feedback back to the same `sessionId` (`orch_dispatch`); take over in Brain if a worker remains blocked.
5. **Cache Hygiene**: Scope each external subtask to finish within **~90–120 seconds** (under typical 3–5 min prompt cache idle TTLs) and wrap up / compact before Brain context exceeds ~150k.
