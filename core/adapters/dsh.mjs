import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { extractDshProviderPatch, hasDshProviderInProfile } from '../discovery.mjs';
import { assertSafeArgValue, resolveWindowsCmdShim } from './cli-presets.mjs';

function compareVersionsDesc(a, b) {
  const left = String(a).replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  const right = String(b).replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (right[i] || 0) - (left[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function findLatestNode(aiManagerRoot) {
  const runtimesDir = join(aiManagerRoot, 'runtimes', 'node');
  if (!existsSync(runtimesDir)) return '';
  try {
    const versions = readdirSync(runtimesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareVersionsDesc);
    for (const version of versions) {
      const candidate = join(runtimesDir, version, process.platform === 'win32' ? 'node.exe' : 'node');
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // Ignore unreadable runtime trees.
  }
  return '';
}

function findDshBinJs(aiManagerRoot) {
  const npmGlobal = join(aiManagerRoot, 'npm-global');
  if (!existsSync(npmGlobal)) return '';
  const preferred = join(npmGlobal, 'node-v24', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (existsSync(preferred)) return preferred;
  try {
    const dirs = readdirSync(npmGlobal, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('node-'))
      .map((entry) => entry.name);
    for (const dir of dirs) {
      const candidate = join(npmGlobal, dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // Ignore unreadable global package trees.
  }
  return '';
}

function resolveFromPathWrapper(aiManagerRoot) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(';').map((part) => part.trim()).filter(Boolean);
  for (const dir of dirs) {
    const cmdPath = join(dir, 'dsh.cmd');
    if (!existsSync(cmdPath)) continue;
    try {
      const cmdText = readFileSync(cmdPath, 'utf8');
      const match = cmdText.match(/%dp0%\\([^"'\r\n]+bin\.js)/i);
      const binJs = match
        ? join(dir, match[1])
        : join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      if (!existsSync(binJs)) continue;
      const localNode = join(dir, 'node.exe');
      const nodeExe = existsSync(localNode)
        ? localNode
        : (findLatestNode(aiManagerRoot) || process.execPath);
      return { command: nodeExe, baseArgs: [binJs] };
    } catch {
      // Ignore malformed wrappers.
    }
  }
  return null;
}

/**
 * Resolve node + dsh bin.js directly on Windows so stdin never passes through
 * a .cmd/.ps1 shim that may close the pipe early.
 */
export function resolveExecutable() {
  const envBin = String(process.env.DSH_BIN || '').trim();
  const envNode = String(process.env.DSH_NODE || '').trim();
  const aiManagerRoot = join(homedir(), '.ai-manager');
  const nodeExe = envNode || findLatestNode(aiManagerRoot) || process.execPath;

  if (envBin) {
    if (/\.(m?js|cjs)$/i.test(envBin)) return { command: nodeExe, baseArgs: [envBin] };
    return resolveWindowsCmdShim(envBin);
  }

  const binJs = findDshBinJs(aiManagerRoot);
  if (binJs) return { command: nodeExe, baseArgs: [binJs] };

  if (process.platform === 'win32') {
    const fromPath = resolveFromPathWrapper(aiManagerRoot);
    if (fromPath) return fromPath;
    return resolveWindowsCmdShim('dsh.cmd');
  }
  return { command: 'dsh', baseArgs: [] };
}

function buildPatchYaml({ effectivePerm, model, profilesDir }) {
  const sections = [];
  const trimmedModel = String(model || '').trim();

  if (trimmedModel) {
    const separator = trimmedModel.indexOf(':');
    const provider = separator > 0 ? trimmedModel.slice(0, separator).trim() : '';
    const modelId = separator > 0 ? trimmedModel.slice(separator + 1).trim() : trimmedModel;
    if (provider && !hasDshProviderInProfile(provider, 'headless', { profilesDir })) {
      const providerPatch = extractDshProviderPatch(provider, {
        profiles: ['headless', 'desktop', 'web'],
        profilesDir,
      });
      if (providerPatch) sections.push(providerPatch.trimEnd());
    }
    const lines = ['- id: agent-default-model', '  config:'];
    if (provider) lines.push(`    provider: ${JSON.stringify(provider)}`);
    if (modelId) lines.push(`    model: ${JSON.stringify(modelId)}`);
    sections.push(lines.join('\n'));
  }

  if (effectivePerm === 'workspace-write' || effectivePerm === 'read-only') {
    sections.push([
      '- id: approval',
      '  config:',
      '    policy: never',
    ].join('\n'));
  }

  return sections.length > 0 ? `${sections.join('\n')}\n` : '';
}

export function buildInvocation({
  prompt,
  cwd,
  mode = 'exec',
  model = '',
  permission = 'workspace-write',
  sessionId = '',
  tempDir,
  profilesDir,
} = {}) {
  const safeModel = assertSafeArgValue(model, 'model');
  const safeSession = assertSafeArgValue(sessionId, 'sessionId');
  const effectivePerm = mode === 'research' ? 'read-only' : (permission || 'workspace-write');
  const patchYaml = buildPatchYaml({
    effectivePerm,
    model: safeModel,
    profilesDir: profilesDir || join(homedir(), '.dsh', 'profiles'),
  });
  const tempFiles = [];
  let patchPath = '';

  if (patchYaml) {
    const dir = tempDir || join(cwd || process.cwd(), '.tmp-dsh-patch');
    mkdirSync(dir, { recursive: true });
    patchPath = join(
      dir,
      `dsh-patch-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.yml`,
    );
    writeFileSync(patchPath, patchYaml, { encoding: 'utf8', mode: 0o600 });
    tempFiles.push(patchPath);
  }

  const args = [
    'headless',
    ...(patchPath ? ['--patch', patchPath] : []),
    '--json',
    ...(safeSession ? ['--session-id', safeSession] : []),
    '-',
  ];

  return {
    args,
    env: { ...process.env, DSH_PERMISSION_MODE: effectivePerm },
    stdinText: `${String(prompt ?? '')}\n`,
    tempFiles,
    effectivePerm,
  };
}

export function parseOutput(stdout = '', stderr = '', exitCode = 0) {
  let sessionId = '';
  let finalText = '';
  const textChunks = [];
  const errors = [];
  let turn = 0;
  let steps = 0;
  let actualModel = '';
  let usage = null;
  let contextTokens = 0;

  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }

    if (!sessionId && typeof event.sessionId === 'string' && event.sessionId) sessionId = event.sessionId;
    if (typeof event.model === 'string' && event.model) actualModel = event.model;
    if (event.type === 'session' && typeof event.sessionId === 'string' && event.sessionId) {
      sessionId = event.sessionId;
    }
    if (event.type === 'text' && typeof event.text === 'string') {
      textChunks.push(event.text);
      continue;
    }
    if (event.type === 'final' && typeof event.text === 'string') {
      finalText = event.text;
      continue;
    }
    if (event.type === 'error') {
      errors.push(String(event.message || event.error?.message || JSON.stringify(event)));
      continue;
    }
    if (event.type === 'status') {
      if (Number.isFinite(Number(event.turn))) turn = Math.max(turn, Number(event.turn));
      if (Number.isFinite(Number(event.step))) steps = Math.max(steps, Number(event.step));
      if (event.usage && typeof event.usage === 'object') {
        usage = event.usage;
        const total = Number(event.usage.totalTokens);
        const computed =
          (Number(event.usage.inputTokens) || 0) +
          (Number(event.usage.cacheReadTokens) || 0) +
          (Number(event.usage.cacheWriteTokens) || 0) +
          (Number(event.usage.outputTokens) || 0);
        contextTokens = Number.isFinite(total) && total > 0 ? total : computed;
      }
    }
  }

  const stderrText = String(stderr || '').trim();
  if (exitCode !== 0 && stderrText) {
    const tail = stderrText.split(/\r?\n/).slice(-3).join(' | ').slice(-300);
    if (tail && !errors.some((entry) => entry.includes(tail))) errors.push(tail);
  }

  return {
    sessionId,
    text: finalText || textChunks.join(''),
    errors,
    turn,
    steps,
    actualModel,
    contextTokens,
    usage,
    exitCode,
  };
}

export const dshAdapter = {
  name: 'dsh',
  defaultContextWindow: 200000,
  resolveExecutable,
  buildInvocation,
  parseOutput,
};
