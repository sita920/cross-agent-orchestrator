#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, saveConfig } from '../core/config.mjs';
import { getAgentCatalog } from '../core/discovery.mjs';
import { getPoolTelemetry } from '../core/pool.mjs';
import { dispatchExternalWorker } from '../core/runner.mjs';

const HELP = `cross-agent-orchestrator worker CLI

Usage:
  run-worker.mjs --list-agents [--json] [--scope-key KEY]
  run-worker.mjs --list-models [AGENT] [--json] [--scope-key KEY]
  run-worker.mjs --pool [--json] [--scope-key KEY]
  run-worker.mjs --config [--json] [--scope-key KEY]
  run-worker.mjs --set-strict <true|false> [--scope-key KEY]
  run-worker.mjs --prompt TEXT --role ROLE [dispatch options]

Dispatch options:
  --adapter NAME  --cwd PATH  --mode exec|research  --model NAME
  --permission read-only|workspace-write|danger-full-access
  --session-id ID  --fresh  --force-new  --files a.ts,b.ts
  --prompt-file PATH  --prompt-stdin  --timeout-sec N  --adapter-cmd PATH
  --scope-key KEY  --json

Prompt may also be supplied by --prompt-file or --prompt-stdin.`;

function parseArgs(argv) {
  const opts = {
    listAgents: false,
    listModels: false,
    listModelsAgent: '',
    pool: false,
    config: false,
    setStrict: null,
    json: false,
    help: false,
    adapter: '',
    role: '',
    cwd: '',
    mode: '',
    model: '',
    permission: '',
    sessionId: '',
    fresh: false,
    forceNew: false,
    targetFiles: [],
    prompt: '',
    promptFile: '',
    promptStdin: false,
    scopeKey: '',
    timeoutSec: 0,
    adapterCmd: '',
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    switch (arg) {
      case '--list-agents': opts.listAgents = true; break;
      case '--list-models':
        opts.listModels = true;
        if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opts.listModelsAgent = argv[++i];
        break;
      case '--pool': opts.pool = true; break;
      case '--config': opts.config = true; break;
      case '--set-strict': opts.setStrict = next(); break;
      case '--json': opts.json = true; break;
      case '--help': case '-h': opts.help = true; break;
      case '--adapter': opts.adapter = next(); break;
      case '--role': opts.role = next(); break;
      case '--cwd': opts.cwd = next(); break;
      case '--mode': opts.mode = next(); break;
      case '--model': opts.model = next(); break;
      case '--permission': opts.permission = next(); break;
      case '--session-id': opts.sessionId = next(); break;
      case '--fresh': opts.fresh = true; break;
      case '--force-new': opts.forceNew = true; break;
      case '--files': {
        for (const f of String(next()).split(',').map((s) => s.trim()).filter(Boolean)) {
          opts.targetFiles.push(f);
        }
        break;
      }
      case '--prompt': opts.prompt = next(); break;
      case '--prompt-file': opts.promptFile = next(); break;
      case '--prompt-stdin': opts.promptStdin = true; break;
      case '--scope-key': opts.scopeKey = next(); break;
      case '--timeout-sec': opts.timeoutSec = Number(next()) || 0; break;
      case '--adapter-cmd': opts.adapterCmd = next(); break;
      default: break;
    }
  }
  return opts;
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function parseBoolean(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  return null;
}

function promptFrom(opts) {
  if (opts.prompt) return opts.prompt;
  if (opts.promptFile) return readFileSync(resolve(opts.promptFile), 'utf8');
  if (opts.promptStdin) return readFileSync(0, 'utf8');
  return '';
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }

  if (opts.listAgents) {
    const catalog = getAgentCatalog(false, opts.scopeKey);
    if (opts.json) {
      printJson(catalog);
    } else {
      const lines = catalog.agents.map((agent) => {
        const model = agent.defaultModel?.id || 'none';
        return `${agent.id} | installed=${agent.installed} | default=${model} | models=${agent.models.length}`;
      });
      process.stdout.write(`${lines.join('\n')}\n`);
    }
    return;
  }

  if (opts.listModels) {
    const catalog = getAgentCatalog(false, opts.scopeKey);
    const wanted = opts.listModelsAgent.trim().toLowerCase();
    if (wanted) {
      const agent = catalog.agents.find((item) => item.id.toLowerCase() === wanted);
      if (!agent) throw new Error(`Unknown agent: ${opts.listModelsAgent}`);
      if (opts.json) printJson(agent);
      else process.stdout.write(`${JSON.stringify(agent, null, 2)}\n`);
      return;
    }
    if (opts.json) {
      printJson(catalog);
    } else {
      const lines = [];
      for (const agent of catalog.agents) {
        lines.push(`[${agent.id}] installed=${agent.installed} default=${agent.defaultModel?.id || 'none'}`);
        for (const model of agent.models) {
          lines.push(`  - ${model.id} (${model.label}, ${Math.round(model.contextWindow / 1000)}k, ${model.sourceProfile})`);
        }
      }
      process.stdout.write(`${lines.join('\n')}\n`);
    }
    return;
  }

  if (opts.pool) {
    const cfg = loadConfig(opts.scopeKey);
    const telemetry = getPoolTelemetry(opts.scopeKey, cfg);
    if (opts.json) printJson(telemetry);
    else process.stdout.write(`${telemetry.markdown}\n`);
    return;
  }

  if (opts.config) {
    const cfg = loadConfig(opts.scopeKey);
    if (opts.json) printJson(cfg);
    else process.stdout.write(`${JSON.stringify(cfg, null, 2)}\n`);
    return;
  }

  if (opts.setStrict !== null) {
    const value = parseBoolean(opts.setStrict);
    if (value === null) throw new Error('--set-strict expects true or false');
    const cfg = saveConfig({ strictBrain: value }, opts.scopeKey);
    if (opts.json) printJson(cfg);
    else process.stdout.write(`strictBrain=${cfg.strictBrain}\n`);
    return;
  }

  if (opts.adapterCmd && process.env.CROSS_ORCH_ALLOW_TEST_CMD !== '1') {
    throw new Error('--adapter-cmd requires CROSS_ORCH_ALLOW_TEST_CMD=1');
  }

  const prompt = promptFrom(opts);
  if (!prompt.trim()) {
    throw new Error('prompt is required (--prompt, --prompt-file, or --prompt-stdin)');
  }

  const result = await dispatchExternalWorker({
    scopeKey: opts.scopeKey,
    adapter: opts.adapter,
    role: opts.role || 'External Worker',
    cwd: opts.cwd,
    mode: opts.mode || 'exec',
    model: opts.model,
    permission: opts.permission,
    sessionId: opts.sessionId,
    fresh: opts.fresh,
    forceNew: opts.forceNew,
    targetFiles: opts.targetFiles,
    timeoutSec: opts.timeoutSec || 300,
    prompt,
    adapterCmdOverride: opts.adapterCmd,
  });

  if (opts.json) printJson(result);
  else process.stdout.write(`${result.report}\n`);
  process.exitCode = result.ok ? 0 : (result.timedOut ? 124 : (result.exitCode || 1));
}

main().catch((error) => {
  process.stderr.write(`Error: ${error?.message || String(error)}\n`);
  process.exitCode = 2;
});
