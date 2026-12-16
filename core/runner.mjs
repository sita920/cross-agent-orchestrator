import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { resolveWindowsCmdShim } from './adapters/cli-presets.mjs';
import { getAdapter } from './adapters/index.mjs';
import { loadConfig } from './config.mjs';
import { getAgentCatalog } from './discovery.mjs';
import {
  canonicalizeRoleName,
  computeWorkerStatus,
  extractScopeBasenames,
  findReusableWorker,
  loadPool,
  normalizeScopePath,
  resolveScopeKey,
  setWorkerInFlight,
  upsertWorker,
} from './pool.mjs';

const MAX_REPORT_LINES = 15;
const MAX_REPORT_CHARS = 800;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 1 * 1024 * 1024;
const STALE_PATCH_MAX_AGE_MS = 15 * 60 * 1000;

export function redactSecrets(text) {
  return String(text || '')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_KEY]')
    .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|password|secret)["']?\s*[:=]\s*["']?)([^\s"'`,;}\]]{6,})/gi, '$1[REDACTED]');
}

function cleanupStalePatchFiles(dir) {
  try {
    const now = Date.now();
    for (const name of readdirSync(dir)) {
      if (!/^dsh-patch-.*\.yml$/i.test(name)) continue;
      const fullPath = join(dir, name);
      try {
        const st = statSync(fullPath);
        if (st.isFile() && now - st.mtimeMs > STALE_PATCH_MAX_AGE_MS) {
          rmSync(fullPath, { force: true });
        }
      } catch {
        // ignore single file cleanup errors
      }
    }
  } catch {
    // ignore dir scan errors
  }
}

export function assertSpecificCwd(cwd) {
  if (process.env.CROSS_ORCH_ALLOW_BROAD_CWD === '1') return resolve(cwd);
  const resolved = resolve(String(cwd || ''));
  const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  if (norm(resolved) === norm(homedir()) || norm(resolved) === norm(parse(resolved).root)) {
    throw new Error(`Refused broad cwd "${resolved}": pass a specific project/repo subdirectory (or set CROSS_ORCH_ALLOW_BROAD_CWD=1).`);
  }
  return resolved;
}

function safeText(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function formatK(tokens) {
  if (!tokens || tokens <= 0) return '<1k';
  if (tokens < 1000) return `${tokens}`;
  return `~${Math.round(tokens / 1000)}k`;
}

function oneLine(value, max = 220) {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function resolveContextWindow(catalog, adapter, model, cfg) {
  const agent = catalog?.agents?.find((entry) => entry.id === adapter.name);
  if (model) {
    const wanted = String(model).trim();
    const match = (agent?.models || []).find((entry) => (
      entry.id === wanted || entry.modelId === wanted
    ));
    if (match && Number(match.contextWindow) > 0) return Math.round(Number(match.contextWindow));
  }
  if (agent?.defaultModel && Number(agent.defaultModel.contextWindow) > 0) {
    return Math.round(Number(agent.defaultModel.contextWindow));
  }
  if (Number(cfg.contextWindow) > 0) return Math.round(Number(cfg.contextWindow));
  return Number(adapter.defaultContextWindow) || 200000;
}

function resolveCommand(adapter, override) {
  const raw = safeText(override);
  if (!raw) return adapter.resolveExecutable();
  if (process.env.CROSS_ORCH_ALLOW_TEST_CMD !== '1') {
    throw new Error('adapterCmdOverride requires CROSS_ORCH_ALLOW_TEST_CMD=1');
  }
  if (/\.(m?js|cjs)$/i.test(raw)) return { command: process.execPath, baseArgs: [raw] };
  return resolveWindowsCmdShim(raw);
}

function runProcess({ command, args, cwd, env, stdinText, timeoutSec }) {
  return new Promise((resolveRun) => {
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let timedOut = false;
    let killTimer = null;

    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const finish = (code, spawnError = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (spawnError && !stderr.includes(spawnError)) {
        stderr = stderr ? `${stderr}\n${spawnError}` : spawnError;
      }
      resolveRun({
        exitCode: timedOut ? 124 : (typeof code === 'number' ? code : 1),
        stdout,
        stderr,
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child.pid) {
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => {
            try { child.kill('SIGKILL'); } catch {}
          });
        } catch {
          try { child.kill('SIGKILL'); } catch {}
        }
      } else {
        try { child.kill('SIGTERM'); } catch {}
      }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 3000);
    }, Math.max(1, Number(timeoutSec) || 300) * 1000);

    child.stdout.on('data', (chunk) => {
      if (stdoutTruncated) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (stdoutBytes + buf.length > MAX_STDOUT_BYTES) {
        const remain = Math.max(0, MAX_STDOUT_BYTES - stdoutBytes);
        if (remain > 0) stdout += buf.subarray(0, remain).toString('utf8');
        stdout += '\n[STDOUT TRUNCATED]';
        stdoutBytes = MAX_STDOUT_BYTES;
        stdoutTruncated = true;
        return;
      }
      stdoutBytes += buf.length;
      stdout += buf.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderrTruncated) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (stderrBytes + buf.length > MAX_STDERR_BYTES) {
        const remain = Math.max(0, MAX_STDERR_BYTES - stderrBytes);
        if (remain > 0) stderr += buf.subarray(0, remain).toString('utf8');
        stderr += '\n[STDERR TRUNCATED]';
        stderrBytes = MAX_STDERR_BYTES;
        stderrTruncated = true;
        return;
      }
      stderrBytes += buf.length;
      stderr += buf.toString('utf8');
    });
    child.on('error', (error) => finish(1, error.message));
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText || '');
  });
}

function compressBody(text) {
  const lines = String(text || '')
    .replace(/```+/g, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !line.trim().startsWith('```'));
  const output = [];
  let previousBlank = false;
  for (const raw of lines) {
    const line = raw.trimEnd();
    const blank = !line.trim();
    if (blank) {
      if (!previousBlank && output.length > 0) output.push('');
      previousBlank = true;
    } else {
      output.push(line);
      previousBlank = false;
    }
  }
  while (output.length > 0 && !output[output.length - 1]) output.pop();
  return output;
}

function formatMicroReport({ adapter, role, sessionId, exitCode, model, status, logPath, bodyText, errorText, reusedReason }) {
  const safeRole = oneLine(role, 34) || 'Worker';
  const reuseTag = reusedReason ? ` reuse=${reusedReason}` : '';
  const header = oneLine(
    `[EXT-WORKER] ${adapter} role=${safeRole} session=${oneLine(sessionId, 36) || 'none'} exit=${exitCode} model=${oneLine(model, 36) || 'default'} ctx=${status.pct}% (${formatK(status.contextTokens)}) ${status.status} turns=${status.turns}${reuseTag}`,
    320,
  );
  const footer = [];
  if (errorText) footer.push(`Error: ${oneLine(errorText, 150).replace(/```+/g, '')}`);
  if (logPath) footer.push(`Log: ${logPath}`);
  const maxBodyLines = Math.max(0, MAX_REPORT_LINES - 1 - footer.length);
  const bodyBudget = Math.max(0, MAX_REPORT_CHARS - header.length - footer.reduce((sum, line) => sum + line.length + 1, 0) - 1);
  const body = [];
  let used = 0;
  for (const line of compressBody(bodyText)) {
    if (body.length >= maxBodyLines) break;
    if (used + line.length + 1 > bodyBudget) {
      const room = bodyBudget - used - 4;
      if (room >= 8) body.push(`${line.slice(0, room)}...`);
      break;
    }
    body.push(line);
    used += line.length + 1;
  }
  let report = [header, ...body, ...footer].join('\n');
  if (report.length > MAX_REPORT_CHARS) report = `${report.slice(0, MAX_REPORT_CHARS - 3)}...`;
  return report;
}

/**
 * Dispatch one prompt to an external CLI worker, reusing a READY session when
 * appropriate. CROSS_ORCH_WORKER is always injected to prevent dsh recursion.
 */
export async function dispatchExternalWorker(options = {}) {
  const cwd = assertSpecificCwd(safeText(options.cwd) || process.cwd());
  const scopeKey = resolveScopeKey({ scopeKey: options.scopeKey, cwd });
  const cfg = loadConfig(scopeKey);
  const adapterName = (safeText(options.adapter) || cfg.defaultAgent || 'dsh').toLowerCase();
  const role = safeText(options.role) || 'External Worker';
  const canonicalRole = canonicalizeRoleName(role, adapterName);
  const mode = options.mode === 'research' ? 'research' : 'exec';
  const model = safeText(options.model ?? cfg.defaultModel);
  const permission = safeText(options.permission)
    || (mode === 'research' ? 'read-only' : cfg.defaultPermission);
  const timeoutSec = Math.max(1, Number(options.timeoutSec) || 300);
  const adapter = getAdapter(adapterName, cfg.customAgents);
  const catalog = getAgentCatalog(false, scopeKey);
  const contextWindow = Number(options.contextWindow) > 0
    ? Math.round(Number(options.contextWindow))
    : resolveContextWindow(catalog, adapter, model, cfg);
  const poolOptions = { cwd };
  const pool = loadPool(scopeKey, poolOptions);
  const explicitTargetFiles = Array.isArray(options.targetFiles) ? options.targetFiles : [];
  const promptScopes = extractScopeBasenames(String(options.prompt ?? ''), explicitTargetFiles);

  let sessionId = safeText(options.sessionId);
  let reusedReason = sessionId ? 'explicit_session' : 'new';
  if (!sessionId && !options.fresh) {
    const match = findReusableWorker(pool, {
      role,
      adapter: adapterName,
      cwd,
      targetFiles: promptScopes,
      cfg,
      forceNew: Boolean(options.forceNew),
    });
    if (match?.worker?.sessionId) {
      sessionId = match.worker.sessionId;
      reusedReason = match.reason || 'exact_role';
    }
  }

  const logsDir = resolve(safeText(options.logDir) || join(homedir(), '.cross-agent-orchestrator', 'logs'));
  mkdirSync(logsDir, { recursive: true });
  cleanupStalePatchFiles(logsDir);

  let launchCwd = cwd;
  let effectivePrompt = String(options.prompt ?? '');
  if (safeText(options.sessionId)) {
    const matchedBySid = pool.workers.find(
      (worker) => worker.adapter === adapterName && worker.sessionId === sessionId,
    );
    if (
      matchedBySid?.cwd &&
      existsSync(matchedBySid.cwd) &&
      normalizeScopePath(matchedBySid.cwd) !== normalizeScopePath(cwd)
    ) {
      launchCwd = resolve(matchedBySid.cwd);
      effectivePrompt = `[CWD NOTE: session runs in ${launchCwd}; target workspace is ${cwd}]\n${effectivePrompt}`;
    }
  }

  let markedInFlight = false;
  if (sessionId) {
    try {
      markedInFlight = setWorkerInFlight(scopeKey, { adapter: adapterName, sessionId, inFlight: true }, poolOptions);
    } catch {
      markedInFlight = false;
    }
  }
  const clearInFlight = () => {
    if (!markedInFlight || !sessionId) return;
    markedInFlight = false;
    try {
      setWorkerInFlight(scopeKey, { adapter: adapterName, sessionId, inFlight: false }, poolOptions);
    } catch {}
  };

  const { command, baseArgs } = resolveCommand(adapter, options.adapterCmdOverride);
  const invocation = adapter.buildInvocation({
    prompt: effectivePrompt,
    cwd: launchCwd,
    mode,
    model,
    permission,
    sessionId,
    tempDir: logsDir,
  });
  const finalArgs = [...baseArgs, ...invocation.args];
  const env = { ...invocation.env, CROSS_ORCH_WORKER: '1' };
  const tempFiles = invocation.tempFiles || [];
  const cleanupTemp = () => {
    for (const tmp of tempFiles) {
      try { rmSync(tmp, { force: true }); } catch {}
    }
  };
  const onSigInt = () => {
    clearInFlight();
    cleanupTemp();
    process.removeListener('SIGTERM', onSigTerm);
    process.removeListener('exit', cleanupTemp);
    try { process.kill(process.pid, 'SIGINT'); } catch {}
  };
  const onSigTerm = () => {
    clearInFlight();
    cleanupTemp();
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('exit', cleanupTemp);
    try { process.kill(process.pid, 'SIGTERM'); } catch {}
  };
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  process.once('exit', cleanupTemp);

  let runResult;
  try {
    runResult = await runProcess({
      command,
      args: finalArgs,
      cwd: launchCwd,
      env,
      stdinText: invocation.stdinText,
      timeoutSec,
    });
  } catch (err) {
    clearInFlight();
    throw err;
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    process.removeListener('exit', cleanupTemp);
    cleanupTemp();
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeRoleFile = role.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'worker';
  const logPath = join(
    logsDir,
    `${stamp}-${adapterName}-${safeRoleFile}-${randomBytes(3).toString('hex')}.log`,
  );
  const logText = [
    `# adapter=${adapterName} role=${role} mode=${mode} cwd=${launchCwd} exit=${runResult.exitCode} timedOut=${runResult.timedOut}`,
    `# command=${command} ${finalArgs.join(' ')}`,
    '=== STDOUT ===',
    runResult.stdout,
    '=== STDERR ===',
    runResult.stderr,
  ].join('\n');
  try {
    writeFileSync(logPath, redactSecrets(logText), 'utf8');
  } catch {
    // The structured result still carries process output even if logging fails.
  }

  let parsed;
  try {
    parsed = adapter.parseOutput(runResult.stdout, runResult.stderr, runResult.exitCode);
  } catch (error) {
    parsed = {
      sessionId: '',
      text: '',
      errors: [error?.message || String(error)],
      turn: 1,
      steps: 0,
      actualModel: '',
      contextTokens: 0,
      usage: null,
      exitCode: runResult.exitCode,
    };
  }

  const effectiveSessionId = safeText(parsed.sessionId) || sessionId;
  const previous = effectiveSessionId
    ? pool.workers.find((worker) => worker.adapter === adapterName && worker.sessionId === effectiveSessionId)
    : null;
  const contextTokens = Number(parsed.contextTokens) > 0
    ? Number(parsed.contextTokens)
    : (Number(previous?.contextTokens) || 0);
  const turns = previous ? (Number(previous.turns) || 1) + 1 : 1;
  const preliminaryStatus = computeWorkerStatus({ contextWindow, contextTokens }, cfg);
  const now = new Date().toISOString();

  const ownedScopes = extractScopeBasenames(`${options.prompt ?? ''}\n${parsed.text || ''}`, promptScopes);
  const shouldPersist = Boolean(effectiveSessionId) || runResult.exitCode === 0;
  let entry;
  const storedRole = reusedReason === 'new' ? canonicalRole : role;
  if (shouldPersist) {
    markedInFlight = false;
    try {
      entry = upsertWorker(scopeKey, {
        ...(previous || {}),
        sessionId: effectiveSessionId,
        adapter: adapterName,
        role: reusedReason === 'cap_fallback' || reusedReason === 'domain_match' ? (previous?.role || storedRole) : storedRole,
        requestedModel: model,
        actualModel: parsed.actualModel || previous?.actualModel || '',
        mode,
        cwd: launchCwd,
        ownedScopes,
        inFlight: false,
        inFlightPid: 0,
        inFlightStartedAt: '',
        contextWindow,
        contextTokens,
        turns,
        contextHeavy: preliminaryStatus.status === 'ROTATE',
        lastExitCode: runResult.exitCode,
        lastLogPath: logPath,
        lastActiveAt: now,
      }, poolOptions);
    } catch {
      entry = null;
    }
  } else {
    clearInFlight();
  }
  if (!entry) {
    entry = {
      ...(previous || {}),
      sessionId: effectiveSessionId,
      adapter: adapterName,
      role,
      requestedModel: model,
      actualModel: parsed.actualModel || '',
      ownedScopes,
      contextWindow,
      contextTokens,
      turns,
    };
  }

  const computed = computeWorkerStatus(entry, cfg);
  const status = { ...computed, turns };
  const error = runResult.timedOut
    ? `Timed out after ${timeoutSec}s`
    : (parsed.errors?.[0]
      || (runResult.exitCode !== 0 ? `Exited with code ${runResult.exitCode}` : ''));
  const ok = !runResult.timedOut && runResult.exitCode === 0 && !(parsed.errors?.length);
  const summary = oneLine(parsed.text, 1200);
  const report = formatMicroReport({
    adapter: adapterName,
    role,
    sessionId: effectiveSessionId,
    exitCode: runResult.exitCode,
    model: parsed.actualModel || model,
    status,
    logPath,
    bodyText: parsed.text,
    errorText: error,
    reusedReason,
  });

  return {
    ok,
    exitCode: runResult.exitCode,
    timedOut: runResult.timedOut,
    adapter: adapterName,
    role,
    sessionId: effectiveSessionId,
    reusedReason,
    ownedScopes: entry.ownedScopes || ownedScopes,
    model: parsed.actualModel || model,
    contextTokens: status.contextTokens,
    contextWindow: status.contextWindow,
    pct: status.pct,
    status: status.status,
    turns,
    summary,
    logPath,
    error,
    report,
  };
}
