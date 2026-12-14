#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveExecutable } from '../core/adapters/dsh.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_PATH = join(ROOT, 'core', 'mcp-server.mjs');
const PLUGIN_NAME = 'cross-agent-orchestrator';
const TARGETS = new Set(['dsh', 'claude', 'codex', 'gemini', 'antigravity', 'mcp']);

const HELP = `cross-agent-orchestrator installer

Usage:
  install.mjs [--target] <dsh|claude|codex|gemini|antigravity|mcp> [options]

Options:
  --profile NAME   dsh profile (default: desktop)
  --dry-run        print actions without changing anything
  --uninstall      remove or print removal steps
  --help           show this help

Targets:
  dsh          link this package as a dsh plugin
  antigravity  copy core and hosts/antigravity into the Antigravity plugin dir
  claude       print Claude Code plugin and .mcp.json setup
  codex        print MCP config and AGENTS.md setup
  gemini       print MCP config and AGENTS.md setup
  mcp          print generic MCP server config`;

function parseArgs(argv) {
  const opts = { target: '', profile: 'desktop', dryRun: false, uninstall: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (arg === '--target') opts.target = next();
    else if (arg.startsWith('--target=')) opts.target = arg.slice('--target='.length);
    else if (arg === '--profile') opts.profile = next();
    else if (arg.startsWith('--profile=')) opts.profile = arg.slice('--profile='.length);
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--uninstall') opts.uninstall = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (!arg.startsWith('-') && !opts.target) opts.target = arg;
  }
  return opts;
}

function quoteArg(value) {
  const text = String(value);
  return /\s/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

function mcpConfig() {
  return JSON.stringify({
    mcpServers: {
      [PLUGIN_NAME]: {
        command: process.execPath,
        args: [SERVER_PATH],
      },
    },
  }, null, 2);
}

function agentsSnippet() {
  return [
    '## Cross-agent orchestration',
    'Use the MCP tools orch_list_agents, orch_list_models, orch_pool, orch_config, and orch_dispatch.',
    'Reuse READY sessions by stable role; delegate heavy, parallel, cross-model, or audit work.',
    `MCP server: ${SERVER_PATH}`,
  ].join('\n');
}

function printMcpSetup(target) {
  process.stdout.write([
    `[${target}] MCP configuration`,
    mcpConfig(),
    '',
    'AGENTS.md snippet',
    agentsSnippet(),
    '',
  ].join('\n'));
}

function validateProfileName(profile) {
  const trimmed = String(profile || '').trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    !/^[a-zA-Z0-9._-]{1,64}$/.test(trimmed)
  ) {
    throw new Error(`Invalid --profile "${profile}": must match /^[a-zA-Z0-9._-]{1,64}$/ without leading "-" or ".."`);
  }
  return trimmed;
}

function installDsh(profile, dryRun, uninstall) {
  const safeProfile = validateProfileName(profile);
  const args = uninstall
    ? ['plugin', '--profile', safeProfile, 'remove', PLUGIN_NAME]
    : ['plugin', '--profile', safeProfile, 'add', `link:${ROOT}`];
  if (dryRun) {
    process.stdout.write(`[dry-run] dsh ${args.map(quoteArg).join(' ')}\n`);
    return 0;
  }
  const { command, baseArgs } = resolveExecutable();
  const result = spawnSync(command, [...baseArgs, ...args], {
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function antigravityDest() {
  return resolve(join(homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME));
}

function installAntigravity(dryRun, uninstall) {
  const dest = antigravityDest();
  const expected = resolve(join(homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME));
  if (dest !== expected) throw new Error('Refusing to write outside the expected plugin directory');
  if (uninstall) {
    if (dryRun) {
      process.stdout.write(`[dry-run] remove ${dest}\n`);
      return 0;
    }
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
    process.stdout.write(`Removed ${dest}\n`);
    return 0;
  }

  const sourceHost = join(ROOT, 'hosts', 'antigravity');
  const sourceCore = join(ROOT, 'core');
  if (dryRun) {
    process.stdout.write([
      `[dry-run] copy ${sourceHost} -> ${dest}`,
      `[dry-run] copy ${sourceCore} -> ${join(dest, 'core')}`,
      `[dry-run] update ${join(dest, 'mcp_config.json')} -> \${PLUGIN_ROOT}/core/mcp-server.mjs`,
      '',
    ].join('\n'));
    return 0;
  }
  if (!existsSync(sourceCore)) throw new Error(`Missing source directory: ${sourceCore}`);
  if (!existsSync(sourceHost)) throw new Error(`Missing source directory: ${sourceHost}`);
  mkdirSync(dest, { recursive: true });
  cpSync(sourceHost, dest, { recursive: true, force: true });
  cpSync(sourceCore, join(dest, 'core'), { recursive: true, force: true });

  const mcpConfigPath = join(dest, 'mcp_config.json');
  const bundledMcp = {
    mcpServers: {
      [PLUGIN_NAME]: {
        command: 'node',
        args: ['${PLUGIN_ROOT}/core/mcp-server.mjs'],
        env: { CROSS_ORCH_HOST: 'antigravity' },
      },
    },
  };
  if (existsSync(mcpConfigPath)) {
    try {
      const existing = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
      if (existing?.mcpServers?.[PLUGIN_NAME]?.args) {
        existing.mcpServers[PLUGIN_NAME].args = ['${PLUGIN_ROOT}/core/mcp-server.mjs'];
        delete existing._comment;
        writeFileSync(mcpConfigPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
      } else {
        writeFileSync(mcpConfigPath, `${JSON.stringify(bundledMcp, null, 2)}\n`, 'utf8');
      }
    } catch {
      writeFileSync(mcpConfigPath, `${JSON.stringify(bundledMcp, null, 2)}\n`, 'utf8');
    }
  } else {
    writeFileSync(mcpConfigPath, `${JSON.stringify(bundledMcp, null, 2)}\n`, 'utf8');
  }

  process.stdout.write(`Installed ${PLUGIN_NAME} into ${dest} (bundled core/mcp-server.mjs)\n`);
  return 0;
}

function claudeDest() {
  return resolve(join(homedir(), '.claude', 'plugins', PLUGIN_NAME));
}

function installClaude(dryRun, uninstall) {
  const dest = claudeDest();
  const expected = resolve(join(homedir(), '.claude', 'plugins', PLUGIN_NAME));
  if (dest !== expected) throw new Error('Refusing to write outside the expected Claude plugin directory');

  if (uninstall) {
    if (dryRun) {
      process.stdout.write(`[dry-run] remove ${dest}\n`);
      return 0;
    }
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
    process.stdout.write(`Removed ${dest}\n`);
    return 0;
  }

  const sourceHost = join(ROOT, 'hosts', 'claude');
  const sourceCore = join(ROOT, 'core');
  if (dryRun) {
    process.stdout.write([
      `[dry-run] copy ${sourceHost} -> ${dest}`,
      `[dry-run] copy ${sourceCore} -> ${join(dest, 'core')}`,
      `[dry-run] update ${join(dest, '.mcp.json')} -> \${CLAUDE_PLUGIN_ROOT}/core/mcp-server.mjs`,
      '',
      'Claude .mcp.json',
      mcpConfig(),
      '',
      'AGENTS.md snippet',
      agentsSnippet(),
      '',
    ].join('\n'));
    return 0;
  }

  if (!existsSync(sourceCore)) throw new Error(`Missing source directory: ${sourceCore}`);
  if (!existsSync(sourceHost)) throw new Error(`Missing source directory: ${sourceHost}`);
  mkdirSync(dest, { recursive: true });
  cpSync(sourceHost, dest, { recursive: true, force: true });
  cpSync(sourceCore, join(dest, 'core'), { recursive: true, force: true });

  const mcpJsonPath = join(dest, '.mcp.json');
  const bundledMcp = {
    mcpServers: {
      [PLUGIN_NAME]: {
        command: 'node',
        args: ['${CLAUDE_PLUGIN_ROOT}/core/mcp-server.mjs'],
        env: { CROSS_ORCH_HOST: 'claude-code' },
      },
    },
  };
  if (existsSync(mcpJsonPath)) {
    try {
      const existing = JSON.parse(readFileSync(mcpJsonPath, 'utf8'));
      if (existing?.mcpServers?.[PLUGIN_NAME]?.args) {
        existing.mcpServers[PLUGIN_NAME].args = ['${CLAUDE_PLUGIN_ROOT}/core/mcp-server.mjs'];
        delete existing._comment;
        writeFileSync(mcpJsonPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
      } else {
        writeFileSync(mcpJsonPath, `${JSON.stringify(bundledMcp, null, 2)}\n`, 'utf8');
      }
    } catch {
      writeFileSync(mcpJsonPath, `${JSON.stringify(bundledMcp, null, 2)}\n`, 'utf8');
    }
  } else {
    writeFileSync(mcpJsonPath, `${JSON.stringify(bundledMcp, null, 2)}\n`, 'utf8');
  }

  process.stdout.write(`Installed ${PLUGIN_NAME} into ${dest} (bundled core/mcp-server.mjs)\n`);
  return 0;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.target) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const target = opts.target.trim().toLowerCase();
  if (!TARGETS.has(target)) throw new Error(`Unknown target "${opts.target}". Use --help for targets.`);
  if (!opts.profile.trim()) throw new Error('--profile requires a name');

  if (target === 'dsh') return installDsh(opts.profile.trim(), opts.dryRun, opts.uninstall);
  if (target === 'antigravity') return installAntigravity(opts.dryRun, opts.uninstall);
  if (target === 'claude') return installClaude(opts.dryRun, opts.uninstall);

  if (opts.uninstall) {
    process.stdout.write(`Remove the MCP server "${PLUGIN_NAME}" from the ${target} configuration.\n`);
    return 0;
  }

  printMcpSetup(target);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  process.stderr.write(`Error: ${error?.message || String(error)}\n`);
  process.exitCode = 2;
}
