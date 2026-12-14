import { loadConfig, saveConfig } from '../../core/config.mjs';
import { getAgentCatalog } from '../../core/discovery.mjs';
import { formatPoolMarkdown, getPoolTelemetry, loadPool } from '../../core/pool.mjs';
import { buildBrainProtocol } from '../../core/prompt-protocol.mjs';
import { dispatchExternalWorker } from '../../core/runner.mjs';

export const name = 'cross-agent-orchestrator';
export const inject = { optional: ['tools', 'systemPrompt'] };

async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (typeof mod?.defineTool === 'function') {
      return mod.defineTool;
    }
  } catch {
    // Fallback for standalone environments or isolated unit tests without dsh-tools
  }
  return (spec) => spec;
}

function resolveScope(scopeKey) {
  return typeof scopeKey === 'string' && scopeKey.trim() ? scopeKey.trim() : process.cwd();
}

function defaultRender(out) {
  if (typeof out === 'string') return out;
  return out?.summary || JSON.stringify(out, null, 2);
}

const OUTPUT_SPEC = {
  schema: { type: 'object', additionalProperties: true },
  render: defaultRender,
};

export async function apply(ctx, pluginConfig = {}) {
  // Anti-recursion guard: never register Brain orchestration tools/prompts inside an external worker
  if (process.env.CROSS_ORCH_WORKER === '1') {
    return;
  }

  if (pluginConfig && typeof pluginConfig === 'object' && Object.keys(pluginConfig).length > 0) {
    const seedPatch = {};
    for (const key of ['enabled', 'strictBrain', 'defaultAgent', 'defaultModel', 'defaultPermission', 'maxActiveWorkers']) {
      if (pluginConfig[key] !== undefined) seedPatch[key] = pluginConfig[key];
    }
    if (Object.keys(seedPatch).length > 0) {
      saveConfig(seedPatch, resolveScope());
    }
  }

  if (typeof ctx?.systemPrompt?.section === 'function') {
    ctx.systemPrompt.section({
      name: 'cross-agent-orchestrator',
      order: 45,
      text: () => {
        const scope = resolveScope();
        const cfg = loadConfig(scope);
        if (!cfg.enabled) return '';
        const pool = loadPool(scope);
        return buildBrainProtocol({
          hostName: 'DeepSeek Harness (dsh)',
          config: cfg,
          poolMarkdown: formatPoolMarkdown(pool, cfg),
        });
      },
    });
  }

  if (typeof ctx?.tools?.register !== 'function') {
    return;
  }

  const defineTool = await loadDefineTool();

  ctx.tools.register(
    defineTool({
      name: 'orch_list_agents',
      description: 'Discover installed external CLI agent adapters and their available model counts.',
      parameters: {
        forceRefresh: {
          type: 'boolean',
          required: false,
          description: 'Bypass cache and re-probe installed agent CLIs.',
        },
      },
      output: OUTPUT_SPEC,
      async execute(args = {}) {
        const catalog = getAgentCatalog(Boolean(args?.forceRefresh), resolveScope());
        const agents = (catalog?.agents || []).map((a) => ({
          id: a.id,
          label: a.label || a.id,
          installed: Boolean(a.installed),
          modelCount: Array.isArray(a.models) ? a.models.length : 0,
          defaultModel: a.defaultModel?.id || '',
        }));
        const summary = agents
          .map((a) => `- ${a.id}: ${a.installed ? `installed (${a.modelCount} models)` : 'not found'}`)
          .join('\n');
        return { agents, summary: summary || 'No external agents discovered.' };
      },
    })
  );

  ctx.tools.register(
    defineTool({
      name: 'orch_list_models',
      description: 'List discovered models for one or all external CLI agents (empty model uses agent default).',
      parameters: {
        agent: {
          type: 'string',
          required: false,
          description: 'Filter by agent id (e.g. "dsh", "claude", "codex", "gemini").',
        },
        forceRefresh: {
          type: 'boolean',
          required: false,
          description: 'Bypass cache and re-scan agent model catalogs.',
        },
      },
      output: OUTPUT_SPEC,
      async execute(args = {}) {
        const catalog = getAgentCatalog(Boolean(args?.forceRefresh), resolveScope());
        const target = typeof args?.agent === 'string' ? args.agent.trim().toLowerCase() : '';
        const agents = (catalog?.agents || []).filter((a) => !target || a.id.toLowerCase() === target);
        const lines = [];
        for (const a of agents) {
          lines.push(`[${a.id}] installed=${Boolean(a.installed)} default=${a.defaultModel?.id || '(agent-default)'}`);
          for (const m of a.models || []) {
            lines.push(`  - ${m.id} (${m.label || m.id}, win=${m.contextWindow || 'default'})`);
          }
        }
        return { agents, summary: lines.join('\n') || 'No matching agents found.' };
      },
    })
  );

  ctx.tools.register(
    defineTool({
      name: 'orch_pool',
      description: 'Inspect active module-pinned external worker sessions and context usage.',
      parameters: {
        scopeKey: {
          type: 'string',
          required: false,
          description: 'Workspace or scope identifier (defaults to current working directory).',
        },
      },
      output: OUTPUT_SPEC,
      async execute(args = {}) {
        const scope = resolveScope(args?.scopeKey);
        const cfg = loadConfig(scope);
        const pool = loadPool(scope);
        const markdown = formatPoolMarkdown(pool, cfg);
        const telemetry = getPoolTelemetry(scope, cfg);
        return {
          pool,
          telemetry,
          markdown,
          summary: markdown || '[ORCH POOL] empty (no active external workers yet)',
        };
      },
    })
  );

  ctx.tools.register(
    defineTool({
      name: 'orch_config',
      description: 'Read or update Cross-Agent Orchestrator configuration (supports toggling strictBrain or default worker/model).',
      parameters: {
        strictBrain: {
          type: 'boolean',
          required: false,
          description: 'When true, restrict Brain from direct multi-file edits and force delegation to Hands.',
        },
        enabled: {
          type: 'boolean',
          required: false,
          description: 'Enable or disable orchestrator protocol injection for this scope.',
        },
        defaultAgent: {
          type: 'string',
          required: false,
          description: 'Default external agent adapter id (e.g. "dsh", "claude", "codex", "gemini").',
        },
        defaultModel: {
          type: 'string',
          required: false,
          description: 'Default model id for the target agent (empty string follows the agent default).',
        },
        defaultPermission: {
          type: 'string',
          required: false,
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Default sandbox/approval permission preset for dispatched workers.',
        },
        maxActiveWorkers: {
          type: 'number',
          required: false,
          description: 'Maximum concurrent READY workers in pool before cap fallback reuse triggers (2..10, default 4).',
        },
        scopeKey: {
          type: 'string',
          required: false,
          description: 'Workspace or scope identifier (defaults to current working directory).',
        },
      },
      output: OUTPUT_SPEC,
      async execute(args = {}) {
        const scope = resolveScope(args?.scopeKey);
        const patch = {};
        for (const key of ['strictBrain', 'enabled', 'defaultAgent', 'defaultModel', 'defaultPermission', 'maxActiveWorkers']) {
          if (args[key] !== undefined) patch[key] = args[key];
        }
        const config = Object.keys(patch).length > 0 ? saveConfig(patch, scope) : loadConfig(scope);
        const summary = `enabled=${config.enabled} strictBrain=${config.strictBrain} agent=${config.defaultAgent} model=${config.defaultModel || '(follow-default)'} perm=${config.defaultPermission} cap=${config.maxActiveWorkers}`;
        return { config, summary };
      },
    })
  );

  ctx.tools.register(
    defineTool({
      name: 'orch_dispatch',
      description: 'Dispatch a task to an isolated external CLI agent worker, reusing module-pinned sessions when READY.',
      parameters: {
        role: {
          type: 'string',
          required: true,
          description: 'Stable module/domain role label (e.g. "DSH [backend]", "CLI [tests]").',
        },
        prompt: {
          type: 'string',
          required: true,
          description: 'Self-contained task brief, target files, constraints, and verification commands.',
        },
        cwd: {
          type: 'string',
          required: false,
          description: 'Working directory for the worker (defaults to current working directory).',
        },
        adapter: {
          type: 'string',
          required: false,
          description: 'External CLI adapter id (defaults to configured defaultAgent).',
        },
        model: {
          type: 'string',
          required: false,
          description: 'Optional model override (omit or empty to follow the target agent default).',
        },
        mode: {
          type: 'string',
          required: false,
          enum: ['exec', 'research'],
          description: 'Execution mode; "research" enforces read-only permissions.',
        },
        permission: {
          type: 'string',
          required: false,
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Permission preset for this worker run.',
        },
        sessionId: {
          type: 'string',
          required: false,
          description: 'Existing session ID from orch_pool to resume and reuse KV cache.',
        },
        fresh: {
          type: 'boolean',
          required: false,
          description: 'Force a fresh session (used when rotating a PREPARE/ROTATE worker).',
        },
        forceNew: {
          type: 'boolean',
          required: false,
          description: 'Bypass pool cap reuse only for genuine parallel disjoint edits.',
        },
        targetFiles: {
          type: 'array',
          required: false,
          description: 'Optional target file paths/basenames used for scope-based worker reuse.',
        },
        timeoutSec: {
          type: 'number',
          required: false,
          description: 'Maximum execution timeout in seconds.',
        },
        scopeKey: {
          type: 'string',
          required: false,
          description: 'Workspace or scope identifier (defaults to current working directory).',
        },
      },
      output: OUTPUT_SPEC,
      async execute(args = {}) {
        const scope = resolveScope(args?.scopeKey);
        return await dispatchExternalWorker({
          scopeKey: scope,
          adapter: args.adapter,
          role: args.role,
          cwd: args.cwd || process.cwd(),
          mode: args.mode || 'exec',
          model: args.model,
          permission: args.permission,
          sessionId: args.sessionId,
          fresh: Boolean(args.fresh),
          forceNew: Boolean(args.forceNew),
          targetFiles: Array.isArray(args.targetFiles) ? args.targetFiles : [],
          timeoutSec: args.timeoutSec,
          prompt: args.prompt,
        });
      },
    })
  );
}
