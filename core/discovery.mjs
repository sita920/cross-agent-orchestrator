import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from './config.mjs';

const PREFERRED_PROFILES = ['headless', 'desktop', 'web'];
const DEFAULT_CLAUDE_MODELS = ['sonnet', 'opus', 'haiku'];
const CACHE_TTL_MS = 5000;
const catalogCache = new Map();

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseYamlScalar(raw) {
  const cleaned = stripInlineComment(String(raw ?? ''));
  if (!cleaned) return '';
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    try {
      return JSON.parse(cleaned);
    } catch {
      return cleaned.slice(1, -1);
    }
  }
  if (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) {
    return cleaned.slice(1, -1).replace(/''/g, "'");
  }
  return cleaned;
}

function getIndent(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') count++;
  return count;
}

function isBlankOrComment(line) {
  const trimmed = line.trim();
  return !trimmed || trimmed.startsWith('#');
}

function splitTopLevelEntries(yamlText) {
  const entries = [];
  let current = null;
  for (const line of String(yamlText || '').split(/\r?\n/)) {
    if (/^-\s+id:\s*/.test(line) || /^-\s+insert:\s*/.test(line) || /^-\s/.test(line)) {
      if (current) entries.push(current);
      const match = line.match(/^-\s+id:\s*(.+)$/);
      current = { id: match ? parseYamlScalar(match[1]) : '', lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) entries.push(current);
  return entries;
}

function parseProviderBlock(providerLines) {
  let defaultContextWindow = 0;
  const models = [];
  let inModels = false;
  let modelsIndent = -1;
  let currentModel = null;
  let modelPropIndent = -1;

  const flushModel = () => {
    if (currentModel && currentModel.id) models.push(currentModel);
    currentModel = null;
  };

  for (let i = 1; i < providerLines.length; i++) {
    const line = providerLines[i];
    if (isBlankOrComment(line)) continue;
    const indent = getIndent(line);
    const trimmed = line.trim();

    if (inModels) {
      if (indent <= modelsIndent && !trimmed.startsWith('-')) {
        flushModel();
        inModels = false;
      } else {
        const itemMatch = trimmed.match(/^-\s+id:\s*(.+)$/);
        if (itemMatch && indent <= modelsIndent + 4) {
          flushModel();
          modelPropIndent = indent + 2;
          currentModel = { id: parseYamlScalar(itemMatch[1]), name: '', contextWindow: 0 };
          continue;
        }
        if (currentModel && indent >= modelPropIndent) {
          const kv = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
          if (kv) {
            if (kv[1] === 'name') currentModel.name = parseYamlScalar(kv[2]);
            else if (kv[1] === 'contextWindow') {
              const value = Number(parseYamlScalar(kv[2]));
              if (Number.isFinite(value) && value > 0) currentModel.contextWindow = Math.round(value);
            }
          }
        }
        continue;
      }
    }

    const kv = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    if (kv[1] === 'defaultContextWindow') {
      const value = Number(parseYamlScalar(kv[2]));
      if (Number.isFinite(value) && value > 0) defaultContextWindow = Math.round(value);
    } else if (kv[1] === 'models' && !parseYamlScalar(kv[2])) {
      inModels = true;
      modelsIndent = indent;
    }
  }
  flushModel();
  return { defaultContextWindow, models, rawLines: providerLines };
}

function parseDshProfileYaml(yamlText) {
  const entries = splitTopLevelEntries(yamlText);
  let defaultModel = null;
  const providers = new Map();

  for (const entry of entries) {
    if (entry.id === 'agent-default-model') {
      let provider = '';
      let model = '';
      let inConfig = false;
      for (const line of entry.lines.slice(1)) {
        if (isBlankOrComment(line)) continue;
        const indent = getIndent(line);
        const trimmed = line.trim();
        if (indent === 2 && trimmed === 'config:') {
          inConfig = true;
          continue;
        }
        if (indent <= 2) inConfig = false;
        if (inConfig && indent === 4) {
          const kv = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
          if (kv) {
            if (kv[1] === 'provider') provider = parseYamlScalar(kv[2]);
            else if (kv[1] === 'model') model = parseYamlScalar(kv[2]);
          }
        }
      }
      if (model || provider) defaultModel = { provider, model };
    }

    if (entry.id === 'llm-pi-ai') {
      let inConfig = false;
      let inProviders = false;
      let providersIndent = -1;
      let providerIndent = -1;
      let currentProvider = '';
      let currentProviderLines = [];

      const flushProvider = () => {
        if (currentProvider && currentProviderLines.length > 0) {
          providers.set(currentProvider, parseProviderBlock(currentProviderLines));
        }
        currentProvider = '';
        currentProviderLines = [];
      };

      for (const line of entry.lines.slice(1)) {
        if (isBlankOrComment(line)) {
          if (currentProvider) currentProviderLines.push(line);
          continue;
        }
        const indent = getIndent(line);
        const trimmed = line.trim();

        if (!inConfig) {
          if (indent === 2 && trimmed === 'config:') inConfig = true;
          continue;
        }
        if (indent <= 2) {
          flushProvider();
          inProviders = false;
          inConfig = trimmed === 'config:';
          continue;
        }
        if (!inProviders) {
          if (trimmed === 'providers:') {
            inProviders = true;
            providersIndent = indent;
          }
          continue;
        }
        if (indent <= providersIndent) {
          flushProvider();
          inProviders = false;
          continue;
        }

        if (providerIndent === -1 || indent <= providerIndent) {
          const keyMatch = trimmed.match(/^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+'):\s*$/);
          if (keyMatch) {
            flushProvider();
            providerIndent = indent;
            currentProvider = parseYamlScalar(keyMatch[1]);
            currentProviderLines = [line];
            continue;
          }
        }
        if (currentProvider) currentProviderLines.push(line);
      }
      flushProvider();
    }
  }

  return { defaultModel, providers };
}

function getOrderedProfiles(profilesDir) {
  if (!existsSync(profilesDir)) return [];
  let all = [];
  try {
    all = readdirSync(profilesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const ordered = PREFERRED_PROFILES.filter((name) => all.includes(name));
  for (const name of all.sort()) {
    if (!ordered.includes(name)) ordered.push(name);
  }
  return ordered;
}

/**
 * Check a command file or PATH entry without spawning a process.
 */
export function isCommandAvailable(cmd) {
  const target = String(cmd || '').trim();
  if (!target) return false;
  if (/[\\/]/.test(target)) return existsSync(target);

  const pathEnv = process.env.PATH || '';
  const separator = process.platform === 'win32' ? ';' : ':';
  const dirs = pathEnv.split(separator).map((part) => part.trim()).filter(Boolean);
  const extensions = process.platform === 'win32' ? ['', '.exe', '.cmd', '.ps1', '.bat'] : [''];
  for (const dir of dirs) {
    for (const extension of extensions) {
      if (existsSync(join(dir, `${target}${extension}`))) return true;
    }
  }
  return false;
}

function findLatestAiManagerNode(aiManagerRoot) {
  const runtimesDir = join(aiManagerRoot, 'runtimes', 'node');
  if (!existsSync(runtimesDir)) return '';
  try {
    const versions = readdirSync(runtimesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => {
        const left = a.replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
        const right = b.replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
        for (let i = 0; i < Math.max(left.length, right.length); i++) {
          const diff = (right[i] || 0) - (left[i] || 0);
          if (diff !== 0) return diff;
        }
        return 0;
      });
    for (const version of versions) {
      const candidate = join(runtimesDir, version, process.platform === 'win32' ? 'node.exe' : 'node');
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // Ignore unreadable runtime directories.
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
    // Ignore unreadable global package directories.
  }
  return '';
}

function isDshInstalled(options = {}) {
  if (typeof options.dshInstalled === 'boolean') return options.dshInstalled;
  const home = options.homedir || homedir();
  const envBin = String(process.env.DSH_BIN || '').trim();
  if (envBin) {
    if (/\.(m?js|cjs)$/i.test(envBin)) return existsSync(envBin);
    return isCommandAvailable(envBin);
  }
  const aiManagerRoot = join(home, '.ai-manager');
  if (findDshBinJs(aiManagerRoot)) return true;
  if (process.platform === 'win32' && isCommandAvailable('dsh.cmd')) return true;
  return isCommandAvailable('dsh');
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function modelEntry(id, provider, label, contextWindow, sourceProfile) {
  return {
    id,
    provider,
    modelId: id.includes(':') ? id.slice(id.indexOf(':') + 1) : id,
    label: label || id,
    contextWindow: Number(contextWindow) || 200000,
    sourceProfile,
  };
}

/**
 * Discover dsh profiles and safe model metadata without reading out credentials.
 */
export function discoverDshCatalog(options = {}) {
  const home = options.homedir || homedir();
  const profilesDir = options.profilesDir || join(home, '.dsh', 'profiles');
  const installed = isDshInstalled({ ...options, homedir: home });
  const profiles = getOrderedProfiles(profilesDir);
  const modelMap = new Map();
  const profilesScanned = [];
  let defaultRaw = null;
  let defaultProfile = '';

  for (const profile of profiles) {
    const patchPath = join(profilesDir, profile, 'cordis.patch.yml');
    if (!existsSync(patchPath)) continue;
    profilesScanned.push(profile);
    try {
      const parsed = parseDshProfileYaml(readFileSync(patchPath, 'utf8'));
      if (!defaultRaw && parsed.defaultModel && (parsed.defaultModel.model || parsed.defaultModel.provider)) {
        defaultRaw = parsed.defaultModel;
        defaultProfile = profile;
      }
      for (const [provider, info] of parsed.providers.entries()) {
        for (const model of info.models) {
          const id = `${provider}:${model.id}`;
          if (modelMap.has(id)) continue;
          modelMap.set(id, {
            id,
            provider,
            modelId: model.id,
            label: model.name || model.id,
            contextWindow: model.contextWindow || info.defaultContextWindow || 200000,
            sourceProfile: profile,
          });
        }
      }
    } catch {
      // Ignore malformed profiles and continue discovery.
    }
  }

  const models = [...modelMap.values()];
  let defaultModel = null;
  if (defaultRaw) {
    const candidateId = defaultRaw.provider && defaultRaw.model
      ? `${defaultRaw.provider}:${defaultRaw.model}`
      : defaultRaw.model;
    const matched = models.find((model) => model.id === candidateId || model.modelId === defaultRaw.model);
    if (matched) {
      defaultModel = { ...matched };
    } else if (defaultRaw.model) {
      defaultModel = {
        id: candidateId,
        provider: defaultRaw.provider || '',
        modelId: defaultRaw.model,
        label: defaultRaw.model,
        contextWindow: 200000,
        sourceProfile: defaultProfile,
      };
    }
  } else if (models.length > 0) {
    defaultModel = { ...models[0] };
  }

  return { installed, defaultModel, models, profilesScanned };
}

function resolveProfilesOptions(providerName, options) {
  if (Array.isArray(options)) {
    return {
      preferredProfiles: options,
      profilesDir: join(homedir(), '.dsh', 'profiles'),
    };
  }
  const opts = options && typeof options === 'object' ? options : {};
  const home = opts.homedir || homedir();
  return {
    preferredProfiles: Array.isArray(opts.profiles) ? opts.profiles : PREFERRED_PROFILES,
    profilesDir: opts.profilesDir || join(home, '.dsh', 'profiles'),
  };
}

/**
 * Check whether a provider is already configured for a specific profile.
 */
export function hasDshProviderInProfile(providerName, profileName = 'headless', options = {}) {
  const name = String(providerName || '').trim();
  if (!name) return false;
  const { profilesDir } = resolveProfilesOptions(name, options);
  const patchPath = join(profilesDir, String(profileName), 'cordis.patch.yml');
  if (!existsSync(patchPath)) return false;
  try {
    return parseDshProfileYaml(readFileSync(patchPath, 'utf8')).providers.has(name);
  } catch {
    return false;
  }
}

/**
 * Extract only one provider's YAML patch. This is consumed internally by the
 * dsh adapter so a model from another profile can be injected safely.
 */
export function extractDshProviderPatch(providerName, options = {}) {
  const name = String(providerName || '').trim();
  if (!name) return '';
  const { preferredProfiles, profilesDir } = resolveProfilesOptions(name, options);
  const profiles = [
    ...preferredProfiles,
    ...getOrderedProfiles(profilesDir).filter((profile) => !preferredProfiles.includes(profile)),
  ];

  for (const profile of profiles) {
    const patchPath = join(profilesDir, profile, 'cordis.patch.yml');
    if (!existsSync(patchPath)) continue;
    try {
      const block = parseDshProfileYaml(readFileSync(patchPath, 'utf8')).providers.get(name);
      if (!block || !Array.isArray(block.rawLines) || block.rawLines.length === 0) continue;
      const baseIndent = getIndent(block.rawLines[0]);
      const normalized = block.rawLines.map((line) => {
        if (!line.trim()) return '';
        return `      ${line.slice(Math.min(baseIndent, getIndent(line)))}`;
      });
      return [
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        ...normalized,
      ].join('\n') + '\n';
    } catch {
      // Try the next profile.
    }
  }
  return '';
}

function discoverClaude(home) {
  const installed = isCommandAvailable(String(process.env.CLAUDE_BIN || '').trim() || 'claude');
  const settings = readJsonSafe(join(home, '.claude', 'settings.json'));
  const configured = typeof settings?.model === 'string'
    ? settings.model.trim()
    : (typeof settings?.model?.name === 'string' ? settings.model.name.trim() : '');
  const models = DEFAULT_CLAUDE_MODELS.map((alias) => (
    modelEntry(alias, 'anthropic', alias, 200000, 'claude')
  ));
  if (configured && !DEFAULT_CLAUDE_MODELS.includes(configured)) {
    models.unshift(modelEntry(configured, 'anthropic', configured, 200000, 'claude-settings'));
  }
  return {
    id: 'claude',
    label: 'Claude Code (claude)',
    shortLabel: 'Claude',
    installed,
    defaultModel: configured ? modelEntry(configured, 'anthropic', configured, 200000, 'claude-settings') : null,
    models,
  };
}

function discoverCodex(home) {
  const installed = isCommandAvailable(String(process.env.CODEX_BIN || '').trim() || 'codex');
  const configPath = join(home, '.codex', 'config.toml');
  let configured = '';
  if (existsSync(configPath)) {
    try {
      const match = readFileSync(configPath, 'utf8').match(/^\s*model\s*=\s*["']([^"']+)["']/m);
      if (match) configured = match[1].trim();
    } catch {
      // Ignore unreadable config.
    }
  }
  const defaultModel = configured
    ? modelEntry(configured, 'openai', configured, 200000, 'codex-config')
    : null;
  return {
    id: 'codex',
    label: 'OpenAI Codex (codex)',
    shortLabel: 'Codex',
    installed,
    defaultModel,
    models: defaultModel ? [defaultModel] : [],
  };
}

function discoverGemini(home) {
  const installed = isCommandAvailable(String(process.env.GEMINI_BIN || '').trim() || 'gemini');
  const settings = readJsonSafe(join(home, '.gemini', 'settings.json'));
  const configured = typeof settings?.model === 'string'
    ? settings.model.trim()
    : (typeof settings?.model?.name === 'string' ? settings.model.name.trim() : '');
  const defaultModel = configured
    ? modelEntry(configured, 'google', configured, 1000000, 'gemini-settings')
    : null;
  return {
    id: 'gemini',
    label: 'Gemini CLI (gemini)',
    shortLabel: 'Gemini',
    installed,
    defaultModel,
    models: defaultModel ? [defaultModel] : [],
  };
}

/**
 * Discover built-in and configured CLI agents without exposing command specs,
 * environment values, endpoints, or credentials.
 */
export function discoverAgentCatalog(cfg = {}, options = {}) {
  const home = options.homedir || homedir();
  const dsh = discoverDshCatalog({ ...options, homedir: home });
  const agents = [
    {
      id: 'dsh',
      label: 'DeepSeek Harness (dsh)',
      shortLabel: 'DSH',
      installed: dsh.installed,
      defaultModel: dsh.defaultModel,
      models: dsh.models,
    },
    discoverClaude(home),
    discoverCodex(home),
    discoverGemini(home),
  ];

  const customAgents = cfg?.customAgents && typeof cfg.customAgents === 'object' ? cfg.customAgents : {};
  for (const [rawName, spec] of Object.entries(customAgents)) {
    const id = String(rawName || '').trim();
    if (!id || !spec || typeof spec !== 'object') continue;
    const command = typeof spec.command === 'string' ? spec.command.trim() : '';
    const contextWindow = Number(spec.contextWindow) >= 1000 ? Math.round(Number(spec.contextWindow)) : 200000;
    const defaultId = typeof spec.defaultModel === 'string' ? spec.defaultModel.trim() : '';
    const defaultModel = defaultId
      ? modelEntry(defaultId, id, defaultId, contextWindow, 'custom')
      : null;
    const entry = {
      id,
      label: typeof spec.label === 'string' && spec.label.trim() ? spec.label.trim() : `Custom (${id})`,
      shortLabel: typeof spec.shortLabel === 'string' && spec.shortLabel.trim() ? spec.shortLabel.trim() : id,
      installed: Boolean(command && isCommandAvailable(command)),
      defaultModel,
      models: defaultModel ? [defaultModel] : [],
    };
    const existing = agents.findIndex((agent) => agent.id === id);
    if (existing >= 0) agents[existing] = entry;
    else agents.push(entry);
  }

  return { updatedAt: new Date().toISOString(), agents };
}

/**
 * Read a cached agent catalog for one scope. Cache lifetime is five seconds.
 */
export function getAgentCatalog(forceRefresh = false, scopeKey = '') {
  const key = `${scopeKey || ''}|${process.env.CROSS_ORCH_CONFIG || ''}`;
  const now = Date.now();
  const cached = catalogCache.get(key);
  if (!forceRefresh && cached && now - cached.at < CACHE_TTL_MS) return cached.catalog;
  const catalog = discoverAgentCatalog(loadConfig(scopeKey));
  catalogCache.set(key, { at: now, catalog });
  return catalog;
}
