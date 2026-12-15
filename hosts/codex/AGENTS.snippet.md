# Cross-Agent Orchestrator (Codex CLI / Gemini CLI / Generic MCP Host Snippet)

Add this snippet to your project's `AGENTS.md` (Codex CLI) or `GEMINI.md` (Gemini CLI) after mounting the `cross-agent-orchestrator` MCP server.

## Role & Model Freedom
- You are the **Brain** (planner, reviewer, integrator). You can switch your own host model freely between turns—worker sessions live in external pool state and stay intact.
- **Anti-Recursion Guard**: If your initial prompt includes `CROSS_ORCH_WORKER=1` or `[CROSS-ORCH-WORKER]`, execute directly and never call `orch_dispatch`.

## Flexible Dual Mode (`orch_config`)
- **Tool-Ready Default (`strictBrain: false`)**: Handle quick single-file lookups/edits directly; delegate heavy multi-file implementations, long test/build loops, or cross-model second opinions via `orch_dispatch`.
- **Strict Separation (`strictBrain: true`)**: Delegate all implementation, multi-step exploration, and verification suites to external workers. Toggle anytime with `orch_config({ strictBrain: true | false })`.

## Orchestration Workflow
1. **Discover Agents & Models**: Run `orch_list_agents` / `orch_list_models` when choosing an external CLI (`dsh`, `claude`, `codex`, `gemini`, or custom). Leave `model` empty to follow the target agent's current default model.
2. **Mandatory 3-Step Worker Selection Tree**: Call `orch_pool` first (default cap `maxActiveWorkers = 4` active `READY` workers). Keep coarse subsystem roles (`DSH [api]`, `CLAUDE [frontend]`); never spawn disposable `batch-*`/`hotfix-*` workers. Reuse `READY` (`< 75%`) workers by `scope:` -> coarse domain -> lowest-pct under `[POOL CAP]`.
3. **Dispatch & Rotate**:
   - Pass `forceNew: true` only for genuine parallel disjoint edits; pass `fresh: true` only when rotating `PREPARE` (`>= 75%`) / `ROTATE` (`>= 85%`).
   - Use `mode: "research"` for read-only exploration (enforces `read-only` permissions).
4. **Verify & Cache Hygiene**: Inspect diffs/test output directly and route localized fixes back to the same `sessionId`. Keep each external subtask scoped to ~90–120s (under typical 3–5 min prompt cache idle TTLs) and wrap up / compact before Brain context exceeds ~150k.
