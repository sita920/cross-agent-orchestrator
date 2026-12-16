#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../core/config.mjs';
import { buildBrainProtocol } from '../core/prompt-protocol.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const check = (cond, msg) => { if (!cond) errors.push(msg); };

const budgets = [
  ['hosts/antigravity/skills/orch-x/SKILL.md', 2400],
  ['hosts/claude/skills/orch/SKILL.md', 2000],
  ['hosts/codex/AGENTS.snippet.md', 1400],
];
const sizes = {};
const mcpSrc = readFileSync(join(ROOT, 'core', 'mcp-server.mjs'), 'utf8');
const mcpTools = new Set([...mcpSrc.matchAll(/name:\s*'(orch_[a-z_]+)'/g)].map((m) => m[1]));

for (const [rel, maxBytes] of budgets) {
  const buf = readFileSync(join(ROOT, rel));
  sizes[rel] = buf.length;
  check(buf.length <= maxBytes, `${rel} exceeds budget: ${buf.length}B > ${maxBytes}B`);
  const txt = buf.toString('utf8');
  for (const m of txt.matchAll(/`(orch_[a-z_]+)`/g)) {
    check(mcpTools.has(m[1]), `${rel} references unknown MCP tool: ${m[1]}`);
  }
}

const renderedProtocol = buildBrainProtocol({ hostName: 'Antigravity', config: DEFAULT_CONFIG });
check(Buffer.byteLength(renderedProtocol, 'utf8') <= 1800, `Rendered brain protocol exceeds 1800B: ${Buffer.byteLength(renderedProtocol, 'utf8')}B`);

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const agyManifest = JSON.parse(readFileSync(join(ROOT, 'hosts', 'antigravity', 'plugin.json'), 'utf8'));
const claudeManifest = JSON.parse(readFileSync(join(ROOT, 'hosts', 'claude', '.claude-plugin', 'plugin.json'), 'utf8'));
check(agyManifest.version === pkg.version, `Antigravity plugin.json version ${agyManifest.version} != package.json ${pkg.version}`);
check(claudeManifest.version === pkg.version, `Claude plugin.json version ${claudeManifest.version} != package.json ${pkg.version}`);
check(mcpSrc.includes(`version: '${pkg.version}'`), `core/mcp-server.mjs SERVER_INFO.version != package.json ${pkg.version}`);

const schema = JSON.parse(readFileSync(join(ROOT, 'config.schema.json'), 'utf8'));
for (const key of Object.keys(DEFAULT_CONFIG)) {
  check(Boolean(schema.properties?.[key]), `config.schema.json missing property "${key}"`);
}

if (errors.length > 0) {
  process.stderr.write(`CROSS_ORCH_AI_CONTRACT_LINT_FAILED (${errors.length}):\n- ${errors.join('\n- ')}\n`);
  process.exit(1);
}
console.log(`CROSS_ORCH_AI_CONTRACT_LINT_PASSED (${Object.entries(sizes).map(([k, v]) => `${k.split('/').pop()}=${v}B`).join(', ')}, protocol=${Buffer.byteLength(renderedProtocol, 'utf8')}B, tools=${mcpTools.size})`);
