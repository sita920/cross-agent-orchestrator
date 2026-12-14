#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { getConfigPath, loadConfig, saveConfig } from './config.mjs';
import { getAgentCatalog } from './discovery.mjs';
import { getPoolTelemetry } from './pool.mjs';
import { dispatchExternalWorker } from './runner.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'cross-agent-orchestrator', version: '1.1.0' };

const TOOLS = [
  {
    name: 'orch_list_agents',
    description: 'List installed CLI agents and safe model metadata.',
    inputSchema: {
      type: 'object',
      properties: { forceRefresh: { type: 'boolean' } },
      additionalProperties: false,
    },
  },
  {
    name: 'orch_list_models',
    description: 'List discovered models, optionally for one agent.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string' },
        forceRefresh: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'orch_pool',
    description: 'Show persistent external worker sessions and context status.',
    inputSchema: {
      type: 'object',
      properties: { scopeKey: { type: 'string' }, cwd: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'orch_config',
    description: 'Read or patch orchestrator configuration for a scope.',
    inputSchema: {
      type: 'object',
      properties: {
        scopeKey: { type: 'string' },
        patch: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            strictBrain: { type: 'boolean' },
            defaultAgent: { type: 'string' },
            defaultModel: { type: 'string' },
            defaultPermission: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
            contextWindow: { type: 'number' },
            maxActiveWorkers: { type: 'number' },
            maxReworkRounds: { type: 'number' },
            planGate: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'orch_dispatch',
    description: 'Dispatch a prompt to an external CLI worker, reusing a READY session by role.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string' },
        prompt: { type: 'string' },
        cwd: { type: 'string' },
        adapter: { type: 'string' },
        model: { type: 'string' },
        mode: { type: 'string', enum: ['exec', 'research'] },
        permission: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
        sessionId: { type: 'string' },
        fresh: { type: 'boolean' },
        forceNew: { type: 'boolean' },
        targetFiles: { type: 'array', items: { type: 'string' } },
        timeoutSec: { type: 'number' },
        scopeKey: { type: 'string' },
      },
      required: ['role', 'prompt'],
      additionalProperties: false,
    },
  },
];

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function textResult(text, structuredContent) {
  const result = { content: [{ type: 'text', text: String(text) }] };
  if (structuredContent !== undefined) result.structuredContent = structuredContent;
  return result;
}

async function callTool(name, rawArgs) {
  const args = asObject(rawArgs);
  const scopeKey = typeof args.scopeKey === 'string' ? args.scopeKey.trim() : '';

  if (name === 'orch_list_agents') {
    const catalog = getAgentCatalog(Boolean(args.forceRefresh), scopeKey);
    return textResult(JSON.stringify(catalog, null, 2), catalog);
  }

  if (name === 'orch_list_models') {
    const catalog = getAgentCatalog(Boolean(args.forceRefresh), scopeKey);
    const agent = typeof args.agent === 'string' ? args.agent.trim().toLowerCase() : '';
    if (!agent) return textResult(JSON.stringify(catalog, null, 2), catalog);
    const entry = catalog.agents.find((item) => item.id.toLowerCase() === agent);
    if (!entry) throw new Error(`Unknown agent: ${args.agent}`);
    return textResult(JSON.stringify(entry, null, 2), entry);
  }

  if (name === 'orch_pool') {
    const cfg = loadConfig(scopeKey);
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined;
    const telemetry = getPoolTelemetry(scopeKey, cfg, cwd ? { cwd } : {});
    return textResult(telemetry.markdown, telemetry);
  }

  if (name === 'orch_config') {
    let cfg;
    if (args.patch !== undefined) {
      if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch)) {
        throw new Error('patch must be an object');
      }
      cfg = saveConfig(args.patch, scopeKey);
    } else {
      cfg = loadConfig(scopeKey);
    }
    return textResult(JSON.stringify(cfg, null, 2), { config: cfg, path: getConfigPath() });
  }

  if (name === 'orch_dispatch') {
    const role = typeof args.role === 'string' ? args.role.trim() : '';
    const prompt = typeof args.prompt === 'string' ? args.prompt : '';
    if (!role) throw new Error('role is required');
    if (!prompt.trim()) throw new Error('prompt is required');
    const result = await dispatchExternalWorker({
      scopeKey,
      role,
      prompt,
      cwd: args.cwd,
      adapter: args.adapter,
      model: args.model,
      mode: args.mode,
      permission: args.permission,
      sessionId: args.sessionId,
      fresh: args.fresh,
      forceNew: args.forceNew,
      targetFiles: args.targetFiles,
      timeoutSec: args.timeoutSec,
    });
    return textResult(result.report, result);
  }

  throw new Error(`Unknown tool: ${name}`);
}

function success(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function failure(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

/**
 * Handle one JSON-RPC request or notification. Returns null when no response is
 * expected (including notifications).
 */
export async function handleMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return failure(null, -32600, 'Invalid Request');
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = hasId ? message.id : null;
  const method = typeof message.method === 'string' ? message.method : '';
  if (!method) return hasId ? failure(id, -32600, 'Invalid Request') : null;

  if (!hasId) {
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
    return null;
  }

  if (method === 'initialize') {
    return success(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
    });
  }
  if (method === 'ping') return success(id, {});
  if (method === 'tools/list') return success(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const params = asObject(message.params);
    const name = typeof params.name === 'string' ? params.name : '';
    if (!name) return failure(id, -32602, 'Tool name is required');
    try {
      return success(id, await callTool(name, params.arguments));
    } catch (error) {
      return success(id, {
        content: [{ type: 'text', text: `Error: ${error?.message || String(error)}` }],
        isError: true,
      });
    }
  }

  return failure(id, -32601, `Method not found: ${method}`);
}

function writeMessage(message, output) {
  if (!message) return;
  output.write(`${JSON.stringify(message)}\n`);
}

export function startMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  output.on?.('error', () => {});
  input.on?.('error', () => {});
  const work = (async () => {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        writeMessage(failure(null, -32700, 'Parse error'), output);
        continue;
      }
      try {
        writeMessage(await handleMessage(message), output);
      } catch (error) {
        writeMessage(failure(message?.id ?? null, -32603, error?.message || 'Internal error'), output);
      }
    }
  })();
  return { rl, work };
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (entryPath && entryPath === fileURLToPath(import.meta.url)) {
  startMcpServer();
}
