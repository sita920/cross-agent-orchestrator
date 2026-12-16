import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DEFAULT_CONFIG } from './config.mjs';

const LOCK_STALE_MS = 15000;
const LOCK_WAIT_MS = 2500;
const INFLIGHT_STALE_MS = 10 * 60 * 1000;
const SYNC_SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isWorkerInFlight(worker) {
  if (!worker || worker.inFlight !== true) return false;
  const startedMs = worker.inFlightStartedAt ? Date.parse(worker.inFlightStartedAt) : 0;
  if (!Number.isFinite(startedMs) || startedMs <= 0 || Date.now() - startedMs >= INFLIGHT_STALE_MS) {
    return false;
  }
  return isPidAlive(worker.inFlightPid);
}

function sleepSync(ms) {
  Atomics.wait(SYNC_SLEEP_ARR, 0, 0, Math.max(1, ms));
}

function withPoolLock(poolFilePath, fn) {
  const dir = stateRoot();
  mkdirSync(dir, { recursive: true });
  const lockPath = `${poolFilePath}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;

  while (Date.now() <= deadline) {
    try {
      const fd = openSync(lockPath, 'wx');
      closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(15);
    }
  }

  if (!acquired) {
    throw new Error(`Timed out waiting for pool lock: ${lockPath}`);
  }

  try {
    return fn();
  } finally {
    try { rmSync(lockPath, { force: true }); } catch {}
  }
}

export function normalizeScopePath(value) {
  const raw = safeText(value);
  if (!raw) return '';
  const norm = resolve(raw);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * Shared scope resolution across Hook, MCP server, and Runner:
 * explicit scopeKey -> normalized workspace/cwd path -> conversationId -> 'global'.
 */
export function resolveScopeKey({ scopeKey = '', cwd = '', conversationId = '' } = {}) {
  const explicit = safeText(scopeKey);
  if (explicit) return explicit;
  const normCwd = normalizeScopePath(cwd);
  if (normCwd) return normCwd;
  const conv = safeText(conversationId);
  if (conv) return conv;
  return 'global';
}

function stateRoot() {
  const override = String(process.env.CROSS_ORCH_STATE_DIR || '').trim();
  return override || join(homedir(), '.cross-agent-orchestrator', 'pools');
}

function poolIdentity(scopeKey, options = {}) {
  const scope = resolveScopeKey({
    scopeKey,
    cwd: options.cwd,
    conversationId: options.conversationId,
  });
  const key = createHash('sha256').update(scope).digest('hex').slice(0, 16);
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

const STRIP_ROLE_TOKENS = new Set([
  'hy', 'dsh', 'ext', 'claude', 'codex', 'gemini', 'worker', 'agent',
  'batch', 'hotfix', 'fix', 'step', 'qa', 'polish', 'patch', 'tweak',
]);

function normalizeScopes(list = []) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const base = basename(safeText(item));
    if (!base) continue;
    const key = base.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(base);
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * Extract coarse subsystem/domain tokens from a worker role label, stripping
 * harness prefixes and disposable modifier words like batch/hotfix/v1.
 */
export function extractDomainTokens(role = '') {
  const seen = new Set();
  for (const token of String(role || '').toLowerCase().split(/[^a-z0-9\u4e00-\u9fa5]+/)) {
    if (!token) continue;
    if (token.length < 2 && !/[\u4e00-\u9fa5]/.test(token)) continue;
    if (STRIP_ROLE_TOKENS.has(token)) continue;
    if (/^(v\d+|\d+)$/.test(token)) continue;
    seen.add(token);
  }
  return [...seen];
}

/**
 * Strip disposable batch/hotfix/step/vN modifiers from role names when persisting
 * new pool entries so disposable labels cannot pollute the worker pool.
 */
export function canonicalizeRoleName(role = '', adapterName = '') {
  const raw = safeText(role);
  if (!raw) return 'External Worker';
  const cleanTag = (inner) => {
    const parts = inner
      .split(/([\s/_-]+)/)
      .filter((tok) => {
        const low = tok.trim().toLowerCase();
        if (!low) return false;
        if (/^[\s/_-]+$/.test(tok)) return true;
        if (/^(batch|hotfix|step|part|tweak|polish|patch|fix|v\d+|\d+)$/i.test(low)) return false;
        return true;
      })
      .join('')
      .replace(/^[\s/_-]+|[\s/_-]+$/g, '')
      .replace(/[\s/_-]{2,}/g, '-');
    return parts || inner.trim();
  };
  const bracketed = raw.match(/^(.*?)\[([^\]]+)\](.*)$/);
  if (bracketed) {
    const prefix = (bracketed[1] || '').trim() || (adapterName ? adapterName.toUpperCase() : 'EXT');
    const domain = cleanTag(bracketed[2]);
    return `${prefix} [${domain}]`.slice(0, 64);
  }
  return (cleanTag(raw) || raw).slice(0, 64);
}

/**
 * Extract up to 3 unique file basenames from explicit targetFiles and text.
 */
export function extractScopeBasenames(text = '', explicitFiles = []) {
  const combined = [...(Array.isArray(explicitFiles) ? explicitFiles : [])];
  const fileRegex = /\b([a-zA-Z0-9._-]+\.(?:mjs|cjs|js|ts|tsx|jsx|json|yml|yaml|md|py|go|rs|css|html|sh|ps1|txt|sql))\b/g;
  let match;
  while ((match = fileRegex.exec(String(text || ''))) !== null) {
    combined.push(match[1]);
    if (combined.length >= 12) break;
  }
  return normalizeScopes(combined);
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
    ownedScopes: normalizeScopes(worker.ownedScopes),
    contextWindow: Math.max(0, safeInt(worker.contextWindow)),
    contextTokens: Math.max(0, safeInt(worker.contextTokens)),
    turns: Math.max(1, safeInt(worker.turns, 1)),
    contextHeavy: Boolean(worker.contextHeavy),
    lastExitCode: safeInt(worker.lastExitCode),
    lastLogPath: safeText(worker.lastLogPath),
    inFlight: Boolean(worker.inFlight),
    ...(Number.isInteger(Number(worker.inFlightPid)) && Number(worker.inFlightPid) > 0
      ? { inFlightPid: Number(worker.inFlightPid) }
      : {}),
    ...(safeText(worker.inFlightStartedAt) ? { inFlightStartedAt: safeText(worker.inFlightStartedAt) } : {}),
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
  const tmpPath = `${identity.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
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

function compareByLowestPctNewest(a, b) {
  if (a.status.pct !== b.status.pct) return a.status.pct - b.status.pct;
  return (Date.parse(b.worker.lastActiveAt || '') || 0) - (Date.parse(a.worker.lastActiveAt || '') || 0);
}

/**
 * 4-Tier Smart Worker Selection:
 * Tier 1 exact_role -> Tier 2 scope_match / domain_match -> Tier 3 cap_fallback -> Tier 4 null.
 */
export function findReusableWorker(
  pool = {},
  { role = '', adapter = '', cwd = '', targetFiles = [], cfg = {}, forceNew = false } = {},
) {
  const wantedRole = safeText(role);
  const wantedAdapter = safeText(adapter).toLowerCase();
  const wantedCwd = normalizeCwd(cwd);
  const maxActiveWorkers = Math.max(2, safeInt(cfg.maxActiveWorkers, DEFAULT_CONFIG.maxActiveWorkers));

  const candidates = (Array.isArray(pool.workers) ? pool.workers : [])
    .map((worker) => ({ worker, status: computeWorkerStatus(worker, cfg) }))
    .filter(({ worker, status }) => {
      if (!worker?.sessionId) return false;
      if (isWorkerInFlight(worker)) return false;
      if (safeText(worker.adapter).toLowerCase() !== wantedAdapter) return false;
      if (wantedCwd && worker.cwd && normalizeCwd(worker.cwd) !== wantedCwd) return false;
      return status.status === 'READY';
    });

  if (candidates.length === 0) return null;

  // Tier 1: exact role match
  if (wantedRole) {
    const exact = candidates
      .filter(({ worker }) => safeText(worker.role).toLowerCase() === wantedRole.toLowerCase())
      .sort(compareByLowestPctNewest);
    if (exact.length > 0) return { worker: exact[0].worker, reason: 'exact_role' };
  }

  // Tier 2a: scope overlap on ownedScopes
  const wantedScopes = new Set(normalizeScopes(targetFiles).map((s) => s.toLowerCase()));
  if (wantedScopes.size > 0) {
    const scopeMatches = candidates
      .map((item) => {
        const scopes = Array.isArray(item.worker.ownedScopes) ? item.worker.ownedScopes : [];
        const overlap = scopes.filter((s) => wantedScopes.has(String(s).toLowerCase())).length;
        return { ...item, overlap };
      })
      .filter((item) => item.overlap > 0)
      .sort((a, b) => (b.overlap - a.overlap) || compareByLowestPctNewest(a, b));
    if (scopeMatches.length > 0) return { worker: scopeMatches[0].worker, reason: 'scope_match' };
  }

  // Tier 2b: coarse domain token overlap
  const wantedTokens = new Set(extractDomainTokens(wantedRole));
  if (wantedTokens.size > 0) {
    const domainMatches = candidates
      .map((item) => {
        const overlap = extractDomainTokens(item.worker.role).filter((t) => wantedTokens.has(t)).length;
        return { ...item, overlap };
      })
      .filter((item) => item.overlap > 0)
      .sort((a, b) => (b.overlap - a.overlap) || compareByLowestPctNewest(a, b));
    if (domainMatches.length > 0) return { worker: domainMatches[0].worker, reason: 'domain_match' };
  }

  // Tier 3: anti-sprawl pool cap fallback
  if (!forceNew && candidates.length >= maxActiveWorkers) {
    const lowest = [...candidates].sort(compareByLowestPctNewest);
    return { worker: lowest[0].worker, reason: 'cap_fallback' };
  }

  // Tier 4: spawn a new session
  return null;
}

/**
 * Insert or update a session record, keyed by adapter + session id when known.
 */
export function setWorkerInFlight(scopeKey, { adapter = '', sessionId = '', inFlight = false, pid = process.pid } = {}, options = {}) {
  const sid = safeText(sessionId);
  const ad = safeText(adapter, 'cli').toLowerCase();
  if (!sid) return false;
  const identity = poolIdentity(scopeKey, options);
  return withPoolLock(identity.filePath, () => {
    const pool = loadPool(scopeKey, options);
    const idx = pool.workers.findIndex((w) => w.adapter.toLowerCase() === ad && w.sessionId === sid);
    if (idx < 0) return false;
    if (inFlight) {
      pool.workers[idx] = {
        ...pool.workers[idx],
        inFlight: true,
        inFlightPid: pid,
        inFlightStartedAt: new Date().toISOString(),
      };
    } else {
      if (pool.workers[idx].inFlightPid && pool.workers[idx].inFlightPid !== pid) return false;
      const next = { ...pool.workers[idx], inFlight: false };
      delete next.inFlightPid;
      delete next.inFlightStartedAt;
      pool.workers[idx] = next;
    }
    pool.updatedAt = new Date().toISOString();
    savePool(scopeKey, pool, options);
    return true;
  });
}

export function upsertWorker(scopeKey, record = {}, options = {}) {
  const identity = poolIdentity(scopeKey, options);
  return withPoolLock(identity.filePath, () => {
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
      const mergedScopes = normalizeScopes([
        ...(Array.isArray(record.ownedScopes) ? record.ownedScopes : []),
        ...(Array.isArray(previous.ownedScopes) ? previous.ownedScopes : []),
      ]);
      entry = sanitizeWorker({
        ...previous,
        ...record,
        id: previous.id,
        sessionId: sessionId || previous.sessionId,
        adapter,
        ownedScopes: mergedScopes,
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
  });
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
  const maxActiveWorkers = Math.max(2, safeInt(cfg.maxActiveWorkers, DEFAULT_CONFIG.maxActiveWorkers));
  const header = `[ORCH POOL] (<${preparePct}% READY, >=${preparePct}% PREPARE, >=${rotatePct}% ROTATE, cap=${maxActiveWorkers})`;
  const workers = Array.isArray(pool.workers) ? pool.workers : [];
  if (workers.length === 0) return `${header}\n- no persistent workers`;
  const computedList = [...workers]
    .sort((a, b) => (Date.parse(a.lastActiveAt || '') || 0) - (Date.parse(b.lastActiveAt || '') || 0))
    .map((worker) => ({ worker, status: computeWorkerStatus(worker, cfg) }));
  const lines = computedList.map(({ worker, status }) => {
    const session = oneLine(worker.sessionId || worker.id, 40) || 'none';
    const role = oneLine(worker.role, 32) || 'Worker';
    const adapter = oneLine(worker.adapter, 16) || 'cli';
    const model = oneLine(worker.actualModel || worker.requestedModel, 36);
    const scopes = normalizeScopes(worker.ownedScopes);
    const scopeStr = scopes.length > 0 ? ` | scope: ${scopes.join(', ')}` : '';
    return `- ${session} | ${role} | ${adapter}${model ? `:${model}` : ''} | ${status.pct}% (${formatK(status.contextTokens)}) ${status.status} turns=${safeInt(worker.turns, 1)}${scopeStr}`;
  });
  const ready = computedList.filter((item) => item.status.status === 'READY').sort(compareByLowestPctNewest);
  if (ready.length >= maxActiveWorkers) {
    const best = ready[0];
    const sid = oneLine(best.worker.sessionId || best.worker.id, 40);
    lines.push(
      `[POOL CAP ${ready.length}/${maxActiveWorkers}] NEVER means skipping delegation to execute directly in Brain. If no scope/domain match: reuse lowest-pct READY worker ${sid} (${oneLine(best.worker.role, 28)}, ${best.status.pct}%), or spawn a new worker for a different project cwd or genuine parallel disjoint work (forceNew=true).`,
    );
  }
  return [header, ...lines].join('\n');
}

/**
 * Return computed workers, counts, and markdown for a scope.
 */
export function getPoolTelemetry(scopeKey = '', cfg = {}, options = {}) {
  const pool = loadPool(scopeKey, options);
  const maxActiveWorkers = Math.max(2, safeInt(cfg.maxActiveWorkers, DEFAULT_CONFIG.maxActiveWorkers));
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
    maxActiveWorkers,
    capReached: counts.READY >= maxActiveWorkers,
    counts,
    workers,
    markdown: formatPoolMarkdown({ ...pool, workers }, cfg),
  };
}
