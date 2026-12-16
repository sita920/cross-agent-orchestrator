import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * @typedef {'read-only'|'workspace-write'|'danger-full-access'} PermissionMode
 * @typedef {'tiered'|'strict'|'auto'} PlanGateMode
 * @typedef {{ command: string, label?: string, shortLabel?: string, modelFlag?: string, defaultModel?: string, stdinMode?: 'stdin'|'arg', contextWindow?: number, args?: string[], resumeArgs?: string[], env?: Record<string, string> }} CustomAgentSpec
 * @typedef {{ enabled: boolean, strictBrain: boolean, defaultAgent: string, defaultModel: string, defaultPermission: PermissionMode, contextWindow: number, preparePct: number, rotatePct: number, maxActiveWorkers: number, maxReworkRounds: number, planGate: PlanGateMode, customAgents: Record<string, CustomAgentSpec> }} OrchestratorConfig
 */

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  strictBrain: false,
  defaultAgent: 'dsh',
  defaultModel: '',
  defaultPermission: 'workspace-write',
  contextWindow: 200000,
  preparePct: 75,
  rotatePct: 85,
  maxActiveWorkers: 4,
  maxReworkRounds: 1,
  planGate: 'tiered',
  customAgents: {},
});

const PERMISSIONS = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const PLAN_GATES = new Set(['tiered', 'strict', 'auto']);
const RESERVED_ADAPTER_NAMES = new Set(['dsh', 'claude', 'codex', 'gemini']);
const BLOCKED_CUSTOM_ENV_KEYS = new Set([
  'CROSS_ORCH_WORKER',
  'CROSS_ORCH_ALLOW_TEST_CMD',
  'NEON_HY_ALLOW_TEST_CMD',
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
]);
const MAX_SCOPES = 50;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function integer(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeCustomAgents(value) {
  if (!isObject(value)) return {};
  const clean = {};
  for (const [rawName, rawSpec] of Object.entries(value)) {
    const name = text(rawName);
    if (!name || RESERVED_ADAPTER_NAMES.has(name.toLowerCase()) || !isObject(rawSpec)) continue;
    const command = text(rawSpec.command);
    if (!command) continue;
    const spec = { command };
    const label = text(rawSpec.label);
    const shortLabel = text(rawSpec.shortLabel);
    const modelFlag = text(rawSpec.modelFlag);
    const defaultModel = text(rawSpec.defaultModel);
    const stdinMode = text(rawSpec.stdinMode);
    if (label) spec.label = label;
    if (shortLabel) spec.shortLabel = shortLabel;
    if (modelFlag) spec.modelFlag = modelFlag;
    if (defaultModel) spec.defaultModel = defaultModel;
    if (stdinMode === 'stdin' || stdinMode === 'arg') spec.stdinMode = stdinMode;
    if (Number.isFinite(Number(rawSpec.contextWindow))) {
      spec.contextWindow = integer(rawSpec.contextWindow, 200000, 1000, 10000000);
    }
    for (const key of ['args', 'resumeArgs']) {
      if (Array.isArray(rawSpec[key])) {
        const values = rawSpec[key].filter((item) => typeof item === 'string');
        if (values.length > 0) spec[key] = values;
      }
    }
    if (isObject(rawSpec.env)) {
      const cleanEnv = {};
      for (const [envKey, envVal] of Object.entries(rawSpec.env)) {
        const k = text(envKey);
        if (!k || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) continue;
        if (BLOCKED_CUSTOM_ENV_KEYS.has(k.toUpperCase())) continue;
        if (typeof envVal === 'string') cleanEnv[k] = envVal;
      }
      if (Object.keys(cleanEnv).length > 0) spec.env = cleanEnv;
    }
    clean[name] = spec;
  }
  return clean;
}

/**
 * Normalize a raw config object to the public, secret-free schema.
 */
export function normalizeConfig(raw) {
  const input = isObject(raw) ? raw : {};
  const permission = PERMISSIONS.has(input.defaultPermission)
    ? input.defaultPermission
    : DEFAULT_CONFIG.defaultPermission;
  const preparePct = integer(input.preparePct, DEFAULT_CONFIG.preparePct, 40, 95);
  let rotatePct = integer(input.rotatePct, DEFAULT_CONFIG.rotatePct, 50, 99);
  if (rotatePct <= preparePct) rotatePct = Math.min(99, preparePct + 10);
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_CONFIG.enabled,
    strictBrain: typeof input.strictBrain === 'boolean' ? input.strictBrain : DEFAULT_CONFIG.strictBrain,
    defaultAgent: text(input.defaultAgent, DEFAULT_CONFIG.defaultAgent) || DEFAULT_CONFIG.defaultAgent,
    defaultModel: text(input.defaultModel, DEFAULT_CONFIG.defaultModel),
    defaultPermission: permission,
    contextWindow: integer(input.contextWindow, DEFAULT_CONFIG.contextWindow, 1000, 10000000),
    preparePct,
    rotatePct,
    maxActiveWorkers: integer(input.maxActiveWorkers, DEFAULT_CONFIG.maxActiveWorkers, 2, 10),
    maxReworkRounds: integer(input.maxReworkRounds, DEFAULT_CONFIG.maxReworkRounds, 0, 10),
    planGate: PLAN_GATES.has(text(input.planGate)) ? text(input.planGate) : DEFAULT_CONFIG.planGate,
    customAgents: normalizeCustomAgents(input.customAgents),
  };
}

function readRawConfig(configPath) {
  if (!existsSync(configPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeRawConfig(configPath, raw) {
  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, configPath);
}

function mergeCustom(base, extra) {
  return {
    ...normalizeCustomAgents(base),
    ...normalizeCustomAgents(extra),
  };
}

export function getConfigPath() {
  const override = text(process.env.CROSS_ORCH_CONFIG);
  return override || join(homedir(), '.cross-agent-orchestrator', 'config.json');
}

/**
 * Load the effective config, merging an optional scope override.
 */
export function loadConfig(scopeKey = '') {
  const raw = readRawConfig(getConfigPath());
  const key = text(scopeKey);
  const scoped = key && isObject(raw.scopes) && isObject(raw.scopes[key]) ? raw.scopes[key] : null;
  const base = { ...raw };
  delete base.scopes;
  delete base.updatedAt;
  if (!scoped) return normalizeConfig(base);

  const merged = { ...base, ...scoped };
  merged.customAgents = mergeCustom(base.customAgents, scoped.customAgents);
  return normalizeConfig(merged);
}

function sanitizePatch(patch) {
  if (!isObject(patch)) return {};
  const normalized = normalizeConfig({ ...DEFAULT_CONFIG, ...patch });
  const out = {};
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (key === 'customAgents') continue;
    if (Object.prototype.hasOwnProperty.call(patch, key)) out[key] = normalized[key];
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'customAgents')) {
    out.customAgents = normalizeCustomAgents(patch.customAgents);
  }
  return out;
}

function pruneScopes(scopes) {
  const entries = Object.entries(scopes)
    .filter(([, value]) => isObject(value))
    .sort((a, b) => {
      const ta = Date.parse(a[1].updatedAt || '') || 0;
      const tb = Date.parse(b[1].updatedAt || '') || 0;
      return tb - ta;
    });
  const kept = {};
  for (const [key, value] of entries.slice(0, MAX_SCOPES)) kept[key] = value;
  return kept;
}

/**
 * Merge a patch into global config or a named scope and persist atomically.
 */
export function saveConfig(patch = {}, scopeKey = '') {
  const configPath = getConfigPath();
  const raw = readRawConfig(configPath);
  const cleanPatch = sanitizePatch(patch);
  const key = text(scopeKey);

  if (!key) {
    const next = { ...raw, ...cleanPatch };
    if (cleanPatch.customAgents) {
      next.customAgents = mergeCustom(raw.customAgents, cleanPatch.customAgents);
    }
    if (isObject(raw.scopes)) next.scopes = raw.scopes;
    writeRawConfig(configPath, next);
    return loadConfig('');
  }

  const scopes = isObject(raw.scopes) ? { ...raw.scopes } : {};
  const current = isObject(scopes[key]) ? scopes[key] : {};
  const nextScope = { ...current, ...cleanPatch, updatedAt: new Date().toISOString() };
  if (cleanPatch.customAgents) {
    nextScope.customAgents = mergeCustom(current.customAgents, cleanPatch.customAgents);
  }
  scopes[key] = nextScope;
  const next = { ...raw, scopes: pruneScopes(scopes) };
  writeRawConfig(configPath, next);
  return loadConfig(key);
}
