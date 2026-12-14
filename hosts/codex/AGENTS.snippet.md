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
2. **Reuse Module-Pinned Sessions**: Call `orch_pool` first. If a `READY` (`< 75%` context) worker owns the target module, pass its `sessionId` to `orch_dispatch` to preserve KV cache.
3. **Dispatch & Rotate**:
   - Use a stable module `role` (e.g. `DSH [api]`, `CLAUDE [frontend]`), clear `prompt`, and explicit `cwd`.
   - Use `mode: "research"` for read-only exploration (enforces `read-only` permissions).
   - Pass `fresh: true` only when rotating a `PREPARE` (`>= 75%`) or `ROTATE` (`>= 85%`) worker.
4. **Verify**: Inspect diffs/test output directly and route localized fixes back to the same `sessionId`.
