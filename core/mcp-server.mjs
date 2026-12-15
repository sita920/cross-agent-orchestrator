#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { delimiter, relative, resolve } from 'node:path';
import { getConfigPath, loadConfig, saveConfig } from './config.mjs';
import { getAgentCatalog } from './discovery.mjs';
import { getPoolTelemetry, resolveScopeKey } from './pool.mjs';
import { dispatchExternalWorker } from './runner.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'cross-agent-orchestrator', version: '1.1.3' };
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_HEADER_BYTES = 16384;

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

function assertAllowedCwd(cwd) {
  const rawRoots = String(process.env.CROSS_ORCH_ALLOWED_ROOTS || '').trim();
  if (!rawRoots) return;
  const roots = rawRoots.split(delimiter).map((s) => s.trim()).filter(Boolean).map((r) => resolve(r));
  if (roots.length === 0) return;
  const target = resolve(cwd);
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const normTarget = norm(target);
  const ok = roots.some((root) => {
    const rel = relative(norm(root), normTarget);
    return rel === '' || (!rel.startsWith('..') && rel !== '..' && !/^[a-zA-Z]:/.test(rel) && !rel.startsWith('/') && !rel.startsWith('\\'));
  });
  if (!ok) {
    throw new Error(`cwd "${target}" is outside CROSS_ORCH_ALLOWED_ROOTS`);
  }
}

async function callTool(name, rawArgs) {
  const args = asObject(rawArgs);
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd();
  const explicitScope = typeof args.scopeKey === 'string' ? args.scopeKey.trim() : '';
  const scopeKey = resolveScopeKey({ scopeKey: explicitScope, cwd });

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
    const telemetry = getPoolTelemetry(scopeKey, cfg, { cwd });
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
    if (process.env.CROSS_ORCH_WORKER === '1') {
      return {
        content: [{ type: 'text', text: 'Refused: orch_dispatch cannot run inside an external worker (CROSS_ORCH_WORKER=1).' }],
        isError: true,
      };
    }
    const role = typeof args.role === 'string' ? args.role.trim() : '';
    const prompt = typeof args.prompt === 'string' ? args.prompt : '';
    if (!role) throw new Error('role is required');
    if (!prompt.trim()) throw new Error('prompt is required');
    assertAllowedCwd(cwd);
    const result = await dispatchExternalWorker({
      scopeKey,
      role,
      prompt,
      cwd,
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
  if (method === 'tools/list') {
    const tools = process.env.CROSS_ORCH_WORKER === '1'
      ? TOOLS.filter((tool) => tool.name !== 'orch_dispatch')
      : TOOLS;
    return success(id, { tools });
  }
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

function writeMessage(message, output, framing = 'ndjson') {
  if (!message) return;
  const json = JSON.stringify(message);
  if (framing === 'lsp') {
    const byteLen = Buffer.byteLength(json, 'utf8');
    output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    output.write(`${json}\n`);
  }
}

function findHeaderEnd(buf) {
  const crlfIdx = buf.indexOf('\r\n\r\n');
  const lfIdx = buf.indexOf('\n\n');
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return { headerEnd: crlfIdx, sepLen: 4 };
  }
  if (lfIdx !== -1) {
    return { headerEnd: lfIdx, sepLen: 2 };
  }
  return null;
}

export function startMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  output.on?.('error', () => {});
  input.on?.('error', () => {});

  let buf = Buffer.alloc(0);
  let lastFraming = 'ndjson';
  let chain = Promise.resolve();

  const enqueuePayload = (rawText, framing) => {
    lastFraming = framing;
    chain = chain.then(async () => {
      let message;
      try {
        message = JSON.parse(rawText);
      } catch {
        writeMessage(failure(null, -32700, 'Parse error'), output, framing);
        return;
      }
      try {
        writeMessage(await handleMessage(message), output, framing);
      } catch (error) {
        writeMessage(failure(message?.id ?? null, -32603, error?.message || 'Internal error'), output, framing);
      }
    });
  };

  const drainBuffer = () => {
    while (buf.length > 0) {
      const headPreview = buf.toString('latin1', 0, Math.min(buf.length, 64));
      if (/^\s*Content-Length\s*:/i.test(headPreview)) {
        const hdr = findHeaderEnd(buf);
        if (!hdr) {
          if (buf.length > MAX_HEADER_BYTES) {
            writeMessage(failure(null, -32600, 'Header exceeds maximum size'), output, 'lsp');
            buf = Buffer.alloc(0);
          }
          return;
        }
        const headerText = buf.toString('latin1', 0, hdr.headerEnd);
        const lenMatch = headerText.match(/Content-Length\s*:\s*(\d+)/i);
        const contentLength = lenMatch ? Number.parseInt(lenMatch[1], 10) : -1;
        if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_MESSAGE_BYTES) {
          writeMessage(failure(null, -32600, 'Invalid or oversized Content-Length'), output, 'lsp');
          buf = Buffer.alloc(0);
          return;
        }
        const bodyStart = hdr.headerEnd + hdr.sepLen;
        if (buf.length < bodyStart + contentLength) return;
        const bodyText = buf.toString('utf8', bodyStart, bodyStart + contentLength);
        buf = buf.subarray(bodyStart + contentLength);
        enqueuePayload(bodyText, 'lsp');
        continue;
      }

      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1) {
        if (buf.length > MAX_MESSAGE_BYTES) {
          writeMessage(failure(null, -32600, 'Message exceeds 4MB limit'), output, lastFraming);
          buf = Buffer.alloc(0);
        }
        return;
      }
      if (nlIdx > MAX_MESSAGE_BYTES) {
        writeMessage(failure(null, -32600, 'Message exceeds 4MB limit'), output, 'ndjson');
        buf = buf.subarray(nlIdx + 1);
        continue;
      }
      const lineText = buf.toString('utf8', 0, nlIdx).trim();
      buf = buf.subarray(nlIdx + 1);
      if (!lineText) continue;
      enqueuePayload(lineText, 'ndjson');
    }
  };

  const work = new Promise((resolveWork) => {
    input.on('data', (chunk) => {
      const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.length + chunkBuf.length > MAX_MESSAGE_BYTES + MAX_HEADER_BYTES) {
        writeMessage(failure(null, -32600, 'Message buffer exceeds 4MB limit'), output, lastFraming);
        buf = Buffer.alloc(0);
        return;
      }
      buf = Buffer.concat([buf, chunkBuf]);
      drainBuffer();
    });
    input.on('end', () => {
      const rem = buf.toString('utf8').trim();
      buf = Buffer.alloc(0);
      if (rem) enqueuePayload(rem, 'ndjson');
      chain.then(resolveWork, resolveWork);
    });
    input.on('error', () => {
      chain.then(resolveWork, resolveWork);
    });
  });

  return { work };
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (entryPath && entryPath === fileURLToPath(import.meta.url)) {
  startMcpServer();
}
