---
name: orch
description: >-
  Cross-agent dual-context orchestrator (/orch) for Claude Code. Delegate
  execution or research to external CLI agents via MCP with persistent
  module-pinned sessions.
---

# Cross-Agent Orchestrator (`/orch`)

You are **Brain** inside Claude Code (worker sessions live externally per workspace, so switching Brain models never breaks worker KV caches).
- **Anti-Recursion**: If prompted with `CROSS_ORCH_WORKER=1` or `[CROSS-ORCH-WORKER]`, execute directly and NEVER call `orch_dispatch`.
- **Dual Mode (`orch_config`)**: `strictBrain: false` (default: quick edits in Brain, heavy/parallel/long-test/cross-model work via `orch_dispatch`); `strictBrain: true` (Brain plans/audits only).

## Workflow
1. **Discover**: Use `orch_list_agents` / `orch_list_models`; leave `model` empty to follow the target agent's default.
2. **Pool & Dispatch**: Check `orch_pool`, then call `orch_dispatch` with coarse subsystem `role`, specific project `cwd`, and `mode: "exec" | "research"`. *(Runtime enforces specific `cwd`, canonical role names, 4-tier reuse, and `<=800c` micro-reports.)*
   - Use `forceNew: true` only for parallel disjoint edits; `fresh: true` only to rotate `>=75%` workers.
3. **Audit & Cache Hygiene**: Verify diffs/tests directly; route localized rework to the same `sessionId`. Keep subtasks within **~90–120s** and wrap up / compact before Brain exceeds `~150k`.
