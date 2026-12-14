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
  const strict = Boolean(config.strictBrain);
  const tools = 'orch_list_agents, orch_list_models, orch_pool, orch_config, orch_dispatch';
  const persistence = 'Host Brain is model-agnostic: the user may switch Brain models at any time; the external worker pool and READY sessions persist across switches.';

  let protocol;
  if (!strict) {
    protocol = [
      `[CROSS-AGENT ORCHESTRATOR | ${hostName} | Tool-Ready Mode]`,
      persistence,
      `Tools: ${tools}.`,
      'Use orchestration on demand for heavy implementation, broad exploration, parallel independent work, multi-step testing, audit, or a useful cross-model check. Do not block casual chat or simple one-step answers.',
      `Reuse a READY worker by stable module role before creating a new session; treat <${preparePct}% READY, >=${preparePct}% PREPARE, >=${rotatePct}% ROTATE. Pass fresh=true only when isolation is required.`,
      'Host keeps final direction, user communication, and acceptance. Switch to strict Brain-hands separation with orch_config({ strictBrain: true }).',
    ].join('\n');
  } else {
    protocol = [
      `[CROSS-AGENT ORCHESTRATOR | ${hostName} | Strict Brain-Hands Separation]`,
      persistence,
      `Tools: ${tools}.`,
      'Brain scope: plan, design, decompose, route, review, and communicate. Do not directly implement, run multi-step tests, or perform broad audits in the Brain window.',
      'Delegate implementation, investigation, testing, and audit through orch_dispatch with clear role, scope, acceptance criteria, and expected evidence.',
      `Reuse READY sessions by stable module role. At <${preparePct}% READY reuse; at >=${preparePct}% PREPARE handoff; at >=${rotatePct}% ROTATE to a new session.`,
      `Parallelize only independent work. Allow at most ${Number(config.maxReworkRounds) || 0} focused rework round(s) before escalating. Review returned evidence before accepting.`,
    ].join('\n');
  }

  const pool = String(poolMarkdown || '').trim();
  return pool ? `${protocol}\n\n${pool}` : protocol;
}
