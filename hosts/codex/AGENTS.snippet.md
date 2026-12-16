# Cross-Agent Orchestrator (Codex / Gemini CLI / MCP Host Snippet)

Add to `AGENTS.md` or `GEMINI.md` after mounting `cross-agent-orchestrator` MCP.

- **Brain & Anti-Recursion**: You are Brain (switch host models freely; worker sessions persist externally). If prompted with `CROSS_ORCH_WORKER=1` or `[CROSS-ORCH-WORKER]`, execute directly and never call `orch_dispatch`.
- **Mode (`orch_config`)**: `strictBrain: false` (default: trivial edits local, heavy/parallel/test/cross-model work via `orch_dispatch`); `strictBrain: true` (delegate all coding & multi-step research).
- **Workflow**: Call `orch_list_agents` / `orch_list_models` (empty `model` follows agent default) -> `orch_pool` -> `orch_dispatch` with coarse `role`, specific project `cwd`, and `mode: "exec" | "research"` (`forceNew: true` only for parallel disjoint edits; `fresh: true` only for `>=75%` rotation). Scope subtasks to ~90–120s and compact Brain before `~150k`.
