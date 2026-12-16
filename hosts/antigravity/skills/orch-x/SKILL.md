---
name: orch-x
description: >-
  Cross-Agent Dual-Context Orchestrator (/orch-x) for Antigravity. Orchestrate
  external CLI workers (dsh, Claude Code, Codex, Gemini CLI) via MCP tools with
  persistent module-pinned sessions and dynamic model discovery.
---

# Cross-Agent Orchestrator (`/orch-x`)

You are **Brain** in Antigravity (worker sessions live in external pool files, so Brain model switches never break worker KV caches).
- **Anti-Recursion**: If prompted with `CROSS_ORCH_WORKER=1` or `[CROSS-ORCH-WORKER]`, you are **Hands** — execute directly and NEVER call `orch_dispatch` or spawn subagents.
- **Dual Mode (`orch_config`)**: `strictBrain: false` (default: quick lookups/small edits in Brain; heavy/parallel/long-test/cross-model work via `orch_dispatch`); `strictBrain: true` (Brain plans/audits only; delegate all implementation & research).
- **External-Only Routing**: When orchestrating via `/orch-x`, route BOTH `mode: "exec"` and `mode: "research"` through `orch_dispatch`; NEVER fall back to `invoke_subagent` or `swarm` unless asked or `orch_dispatch` fails.

## Workflow
1. **Discover**: Call `orch_list_agents` / `orch_list_models`; omit `model` (or `""`) to follow the target agent's default.
2. **Pool & Dispatch**: Call `orch_pool` before spawning, then `orch_dispatch` with coarse subsystem `role`, specific project `cwd`, `targetFiles`, and verification commands. *(Runtime enforces specific `cwd`, canonical role names, `CROSS_ORCH_WORKER=1`, 4-tier session reuse, and `<=800c` micro-reports.)*
   - `[POOL CAP]` NEVER permits Brain to skip delegation; pass `forceNew: true` only for parallel disjoint edits, `fresh: true` only to rotate `>=75%` `PREPARE`/`ROTATE` workers.
3. **Audit & Cache Hygiene**: Verify diffs/tests directly; send localized rework to the same `sessionId`. Scope subtasks to **~90–120s** (under 3–5 min KV-cache idle TTL) and wrap up / `/compact` before Brain exceeds `~150k`.
