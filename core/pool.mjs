import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_CONFIG } from './config.mjs';

function stateRoot() {
  const override = String(process.env.CROSS_ORCH_STATE_DIR || '').trim();
  return override || join(homedir(), '.cross-agent-orchestrator', 'pools');
}

function poolIdentity(scopeKey, options = {}) {
  const scope = String(scopeKey || '').trim();
  const cwd = String(options.cwd || process.cwd()).trim();
  const raw = `${scope || cwd || 'global'}`;
  const key = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return {
    scopeKey: scope,
    key,
    filePath: join(stateRoot(), `${key}.json`),
  };
}

function safeText(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function safeInt(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : fallback;
}

function sanitizeWorker(worker) {
  if (!worker || typeof worker !== 'object') return null;
  const sessionId = safeText(worker.sessionId);
  const id = safeText(worker.id) || sessionId;
  if (!id) return null;
  return {
    id,
    sessionId,
    adapter: safeText(worker.adapter, 'cli') || 'cli',
    role: safeText(worker.role, 'External Worker') || 'External Worker',
    requestedModel: safeText(worker.requestedModel),
    actualModel: safeText(worker.actualModel),
    mode: safeText(worker.mode, 'exec') || 'exec',
    cwd: safeText(worker.cwd),
    contextWindow: Math.max(0, safeInt(worker.contextWindow)),
    contextTokens: Math.max(0, safeInt(worker.contextTokens)),
    turns: Math.max(1, safeInt(worker.turns, 1)),
    contextHeavy: Boolean(worker.contextHeavy),
    lastExitCode: safeInt(worker.lastExitCode),
    lastLogPath: safeText(worker.lastLogPath),
    lastActiveAt: safeText(worker.lastActiveAt) || new Date(0).toISOString(),
    createdAt: safeText(worker.createdAt) || new Date().toISOString(),
  };
}

function emptyPool(identity) {
  return {
    version: 1,
    scopeKey: identity.scopeKey,
    key: identity.key,
    updatedAt: null,
    workers: [],
  };
}

export function getPoolPath(scopeKey, options = {}) {
  return poolIdentity(scopeKey, options).filePath;
}

/**
 * Load a scope's persistent pool. The on-disk filename is only a hash, so
 * scope labels never become path components.
 */
export function loadPool(scopeKey = '', options = {}) {
  const identity = poolIdentity(scopeKey, options);
  if (!existsSync(identity.filePath)) return emptyPool(identity);
  try {
    const parsed = JSON.parse(readFileSync(identity.filePath, 'utf8'));
    const workers = Array.isArray(parsed?.workers)
      ? parsed.workers.map(sanitizeWorker).filter(Boolean)
      : [];
    return {
      ...emptyPool(identity),
      updatedAt: safeText(parsed?.updatedAt) || null,
      workers,
    };
  } catch {
    return emptyPool(identity);
  }
}

/**
 * Persist a pool atomically via temp file plus rename.
 */
export function savePool(scopeKey = '', pool = {}, options = {}) {
  const identity = poolIdentity(scopeKey, options);
  const workers = Array.isArray(pool?.workers)
    ? pool.workers.map(sanitizeWorker).filter(Boolean)
    : [];
  const serialized = {
    version: 1,
    key: identity.key,
    updatedAt: safeText(pool?.updatedAt) || new Date().toISOString(),
    workers,
  };
  mkdirSync(stateRoot(), { recursive: true });
  const tmpPath = `${identity.filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}`;
  writeFileSync(tmpPath, `${JSON.stringify(serialized, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, identity.filePath);
  return { ...emptyPool(identity), ...serialized };
}

/**
 * Compute READY / PREPARE / ROTATE from a worker's own context window.
 */
export function computeWorkerStatus(worker = {}, cfg = {}) {
  const configuredWindow = safeInt(cfg.contextWindow, DEFAULT_CONFIG.contextWindow);
  const contextWindow = Math.max(1000, safeInt(worker.contextWindow, configuredWindow) || configuredWindow);
  const contextTokens = Math.max(0, safeInt(worker.contextTokens));
  const preparePct = Math.min(95, Math.max(40, safeInt(cfg.preparePct, DEFAULT_CONFIG.preparePct)));
  const rotatePct = Math.min(99, Math.max(
    preparePct + 1,
    safeInt(cfg.rotatePct, DEFAULT_CONFIG.rotatePct),
  ));
  const pct = Math.min(100, Math.round((contextTokens / contextWindow) * 100));
  let status = 'READY';
  if (worker.contextHeavy || pct >= rotatePct) status = 'ROTATE';
  else if (pct >= preparePct) status = 'PREPARE';
  return { status, pct, contextWindow, contextTokens, preparePct, rotatePct };
}

function normalizeCwd(value) {
  const raw = safeText(value);
  if (!raw) return '';
  const norm = resolve(raw);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * Return the most recently active READY worker for a stable role, adapter, and matching cwd.
 */
export function findReusableWorker(pool = {}, { role = '', adapter = '', cwd = '', cfg = {} } = {}) {
  const wantedRole = safeText(role);
  const wantedAdapter = safeText(adapter).toLowerCase();
  const wantedCwd = normalizeCwd(cwd);
  const candidates = (Array.isArray(pool.workers) ? pool.workers : [])
    .filter((worker) => {
      if (!worker?.sessionId) return false;
      if (safeText(worker.role) !== wantedRole) return false;
      if (safeText(worker.adapter).toLowerCase() !== wantedAdapter) return false;
      if (wantedCwd && worker.cwd && normalizeCwd(worker.cwd) !== wantedCwd) return false;
      return computeWorkerStatus(worker, cfg).status === 'READY';
    })
    .sort((a, b) => {
      const ta = Date.parse(a.lastActiveAt || '') || 0;
      const tb = Date.parse(b.lastActiveAt || '') || 0;
      return tb - ta;
    });
  return candidates[0] || null;
}

/**
 * Insert or update a session record, keyed by adapter + session id when known.
 */
export function upsertWorker(scopeKey, record = {}, options = {}) {
  const pool = loadPool(scopeKey, options);
  const now = new Date().toISOString();
  const adapter = safeText(record.adapter, 'cli') || 'cli';
  const sessionId = safeText(record.sessionId);
  const providedId = safeText(record.id);
  const index = pool.workers.findIndex((worker) => {
    if (sessionId && worker.adapter === adapter && worker.sessionId === sessionId) return true;
    return Boolean(providedId && worker.id === providedId);
  });

  let entry;
  if (index >= 0) {
    const previous = pool.workers[index];
    entry = sanitizeWorker({
      ...previous,
      ...record,
      id: previous.id,
      sessionId: sessionId || previous.sessionId,
      adapter,
      turns: record.turns ?? ((safeInt(previous.turns, 1) || 1) + 1),
      createdAt: previous.createdAt,
      lastActiveAt: now,
    });
    pool.workers[index] = entry;
  } else {
    const id = providedId || (
      sessionId ? `ext-${adapter}-${sessionId}` : `ext-${adapter}-${randomBytes(4).toString('hex')}`
    );
    entry = sanitizeWorker({
      ...record,
      id,
      sessionId,
      adapter,
      turns: record.turns ?? 1,
      createdAt: safeText(record.createdAt) || now,
      lastActiveAt: now,
    });
    if (entry) pool.workers.push(entry);
  }

  if (!entry) throw new Error('Cannot persist an empty worker record');
  pool.updatedAt = now;
  savePool(scopeKey, pool, options);
  return entry;
}

function formatK(tokens) {
  if (!tokens || tokens <= 0) return '<1k';
  if (tokens < 1000) return `${tokens}`;
  return `~${Math.round(tokens / 1000)}k`;
}

function oneLine(value, max = 48) {
  return String(value || '').replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Render a compact pool view without dumping worker logs or prompts.
 */
export function formatPoolMarkdown(pool = {}, cfg = {}) {
  const preparePct = safeInt(cfg.preparePct, DEFAULT_CONFIG.preparePct);
  const rotatePct = safeInt(cfg.rotatePct, DEFAULT_CONFIG.rotatePct);
  const header = `[ORCH POOL] (<${preparePct}% READY, >=${preparePct}% PREPARE, >=${rotatePct}% ROTATE)`;
  const workers = Array.isArray(pool.workers) ? pool.workers : [];
  if (workers.length === 0) return `${header}\n- no persistent workers`;
  const lines = [...workers]
    .sort((a, b) => (Date.parse(a.lastActiveAt || '') || 0) - (Date.parse(b.lastActiveAt || '') || 0))
    .map((worker) => {
      const status = computeWorkerStatus(worker, cfg);
      const session = oneLine(worker.sessionId || worker.id, 40) || 'none';
      const role = oneLine(worker.role, 32) || 'Worker';
      const adapter = oneLine(worker.adapter, 16) || 'cli';
      const model = oneLine(worker.actualModel || worker.requestedModel, 36);
      return `- ${session} | ${role} | ${adapter}${model ? `:${model}` : ''} | ${status.pct}% (${formatK(status.contextTokens)}) ${status.status} turns=${safeInt(worker.turns, 1)}`;
    });
  return [header, ...lines].join('\n');
}

/**
 * Return computed workers, counts, and markdown for a scope.
 */
export function getPoolTelemetry(scopeKey = '', cfg = {}, options = {}) {
  const pool = loadPool(scopeKey, options);
  const workers = pool.workers.map((worker) => ({
    ...worker,
    ...computeWorkerStatus(worker, cfg),
  }));
  const counts = { READY: 0, PREPARE: 0, ROTATE: 0 };
  for (const worker of workers) counts[worker.status] += 1;
  return {
    scopeKey: pool.scopeKey,
    key: pool.key,
    path: getPoolPath(scopeKey, options),
    updatedAt: pool.updatedAt,
    counts,
    workers,
    markdown: formatPoolMarkdown({ ...pool, workers }, cfg),
  };
}
