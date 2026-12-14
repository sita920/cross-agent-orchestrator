import { dshAdapter } from './dsh.mjs';
import { claudeAdapter, codexAdapter, geminiAdapter, createCustomAdapter } from './cli-presets.mjs';

const BUILT_IN_ADAPTERS = {
  dsh: dshAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  gemini: geminiAdapter,
};

export function listBuiltInAdapters() {
  return Object.keys(BUILT_IN_ADAPTERS);
}

/**
 * Resolve a built-in or user-configured CLI adapter by name.
 */
export function getAdapter(name, customAgents = {}) {
  const key = String(name || 'dsh').trim().toLowerCase();
  const specs = customAgents && typeof customAgents === 'object' ? customAgents : {};
  const customSpec = specs[name] || specs[key];
  if (customSpec && typeof customSpec === 'object' && customSpec.command) {
    return createCustomAdapter(customSpec, key || 'custom');
  }
  if (BUILT_IN_ADAPTERS[key]) return BUILT_IN_ADAPTERS[key];
  const available = [...new Set([...Object.keys(BUILT_IN_ADAPTERS), ...Object.keys(specs)])];
  throw new Error(`Unknown external adapter "${name}". Available: ${available.join(', ')}`);
}
