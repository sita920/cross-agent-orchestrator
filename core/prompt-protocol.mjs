import { DEFAULT_CONFIG } from './config.mjs';

/**
 * Build the host-facing orchestration protocol. The host Brain is deliberately
 * model-agnostic: worker sessions live in an external persistent pool, so a
 * Brain model switch never tears READY workers down.
 */
export function buildBrainProtocol({
  hostName = 'Host Agent',
  config = DEFAULT_CONFIG,
  poolMarkdown = '',
} = {}) {
  if (!config || config.enabled === false) return '';

  const preparePct = Number(config.preparePct) || DEFAULT_CONFIG.preparePct;
  const rotatePct = Number(config.rotatePct) || DEFAULT_CONFIG.rotatePct;
  const maxActive = Number(config.maxActiveWorkers) || DEFAULT_CONFIG.maxActiveWorkers;
  const strict = Boolean(config.strictBrain);
  const tools = 'orch_list_agents, orch_list_models, orch_pool, orch_config, orch_dispatch';
  const persistence = 'Host Brain is model-agnostic: the user may switch Brain models at any time; the external worker pool and READY sessions persist across switches.';
  const selectionTree = [
    `Worker Selection Tree (cap=${maxActive} active READY workers):`,
    `1. Keep coarse subsystem roles (<= ${maxActive}); NEVER spawn disposable batch-*/hotfix-* or per-component workers.`,
    `2. Before spawning, check [ORCH POOL]: reuse READY (<${preparePct}%) worker matching scope: -> coarse domain -> lowest-pct under [POOL CAP].`,
    `3. Always pass the specific project/repo subdirectory as cwd (never a broad home directory), and keep cwd aligned when resuming sessionId.`,
    `4. Use forceNew=true only for genuine parallel disjoint edits; use fresh=true only to rotate >=${preparePct}% PREPARE/ROTATE workers.`,
    `5. KV-Cache Hygiene: scope each external subtask to finish within ~90–120s (well under the 3–5 min host KV-cache idle eviction window), and wrap up / compact before Brain context exceeds ~150k.`,
  ].join('\n');

  let protocol;
  if (!strict) {
    protocol = [
      `[CROSS-AGENT ORCHESTRATOR | ${hostName} | Tool-Ready Mode]`,
      persistence,
      `Tools: ${tools}.`,
      'Use orchestration on demand for heavy implementation, broad exploration (orch_dispatch with mode="research"), parallel independent work, multi-step testing, audit, or a useful cross-model check. Do not block casual chat or simple one-step answers.',
      'Strict External Exclusivity: when orchestrating, route BOTH exec and read-only research through orch_dispatch; NEVER fall back to built-in subagents unless the user explicitly asks or orch_dispatch fails.',
      selectionTree,
      'Host keeps final direction, user communication, and acceptance. Switch to strict Brain-hands separation with orch_config({ strictBrain: true }).',
    ].join('\n');
  } else {
    protocol = [
      `[CROSS-AGENT ORCHESTRATOR | ${hostName} | Strict Brain-Hands Separation]`,
      persistence,
      `Tools: ${tools}.`,
      'Brain scope: plan, design, decompose, route, review, and communicate. Do not directly implement, run multi-step tests, or perform broad audits in the Brain window.',
      'Delegate ALL implementation, investigation (mode="research"), testing, and audit through orch_dispatch with clear role, specific project cwd, acceptance criteria, and expected evidence. NEVER spawn built-in subagents instead.',
      selectionTree,
      `Parallelize only independent work. Allow at most ${Number(config.maxReworkRounds) || 0} focused rework round(s) before escalating. Review returned evidence before accepting.`,
    ].join('\n');
  }

  const pool = String(poolMarkdown || '').trim();
  return pool ? `${protocol}\n\n${pool}` : protocol;
}
