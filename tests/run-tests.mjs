import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_ROOT = join(tmpdir(), `cross-orch-test-${process.pid}-${Date.now()}`);
const TEST_CFG_PATH = join(TEST_ROOT, 'config.json');
const TEST_STATE_DIR = join(TEST_ROOT, 'pools');
const TEST_LOG_DIR = join(TEST_ROOT, 'logs');

mkdirSync(TEST_STATE_DIR, { recursive: true });
mkdirSync(TEST_LOG_DIR, { recursive: true });

const prevConfigEnv = process.env.CROSS_ORCH_CONFIG;
const prevStateEnv = process.env.CROSS_ORCH_STATE_DIR;
const prevWorkerEnv = process.env.CROSS_ORCH_WORKER;
const prevTestCmdEnv = process.env.CROSS_ORCH_ALLOW_TEST_CMD;

process.env.CROSS_ORCH_CONFIG = TEST_CFG_PATH;
process.env.CROSS_ORCH_STATE_DIR = TEST_STATE_DIR;
process.env.CROSS_ORCH_ALLOW_TEST_CMD = '1';
delete process.env.CROSS_ORCH_WORKER;

const { loadConfig, saveConfig } = await import('../core/config.mjs');
const {
  discoverAgentCatalog,
  discoverDshCatalog,
  extractDshProviderPatch,
  getAgentCatalog,
} = await import('../core/discovery.mjs');
const { getAdapter, listBuiltInAdapters } = await import('../core/adapters/index.mjs');
const { resolveWindowsCmdShim } = await import('../core/adapters/cli-presets.mjs');
const { canonicalizeRoleName, extractDomainTokens, findReusableWorker, formatPoolMarkdown, getPoolPath, getPoolTelemetry, isWorkerInFlight, resolveScopeKey, setWorkerInFlight, upsertWorker } = await import('../core/pool.mjs');
const { assertSpecificCwd, dispatchExternalWorker } = await import('../core/runner.mjs');
const { apply: applyDshPlugin } = await import('../hosts/dsh/index.mjs');

function testEnv(extra = {}) {
  const env = { ...process.env, CROSS_ORCH_CONFIG: TEST_CFG_PATH, CROSS_ORCH_STATE_DIR: TEST_STATE_DIR, ...extra };
  if (extra.CROSS_ORCH_WORKER === undefined) delete env.CROSS_ORCH_WORKER;
  if (extra.CROSS_ORCH_ALLOW_TEST_CMD === undefined) delete env.CROSS_ORCH_ALLOW_TEST_CMD;
  return env;
}

async function runMcpRoundtrip() {
  const serverPath = join(ROOT, 'core', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    cwd: TEST_ROOT,
    env: testEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const responses = new Map();
  const waiters = new Map();
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && msg.id !== null) {
      responses.set(msg.id, msg);
      const resolveWaiter = waiters.get(msg.id);
      if (resolveWaiter) {
        waiters.delete(msg.id);
        resolveWaiter(msg);
      }
    }
  });

  const request = (id, method, params = {}) => new Promise((resolveReq, rejectReq) => {
    const timer = setTimeout(() => rejectReq(new Error(`MCP timeout for ${method}: ${stderr}`)), 10000);
    waiters.set(id, (msg) => {
      clearTimeout(timer);
      resolveReq(msg);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  try {
    const initRes = await request(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initRes.result?.serverInfo?.name, 'cross-agent-orchestrator');
    assert.equal(initRes.result?.serverInfo?.version, '1.1.3');
    notify('notifications/initialized');

    const listRes = await request(2, 'tools/list');
    const names = (listRes.result?.tools || []).map((t) => t.name).sort();
    assert.deepEqual(names, ['orch_config', 'orch_dispatch', 'orch_list_agents', 'orch_list_models', 'orch_pool']);

    const agentsRes = await request(3, 'tools/call', { name: 'orch_list_agents', arguments: {} });
    assert.ok(!agentsRes.result?.isError);
    assert.ok(Array.isArray(agentsRes.result?.structuredContent?.agents));

    const cfgRes = await request(4, 'tools/call', {
      name: 'orch_config',
      arguments: { scopeKey: 'mcp-scope', patch: { strictBrain: true } },
    });
    assert.equal(cfgRes.result?.structuredContent?.config?.strictBrain, true);

    const poolRes = await request(5, 'tools/call', {
      name: 'orch_pool',
      arguments: { scopeKey: 'mcp-scope' },
    });
    assert.ok(String(poolRes.result?.content?.[0]?.text || '').includes('[ORCH POOL]'));
  } finally {
    rl.close();
    child.stdin.end();
    await new Promise((resolveClose) => {
      const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolveClose(); }, 3000);
      child.on('close', () => { clearTimeout(killTimer); resolveClose(); });
    });
  }
}

async function runMcpLspAndSecurityChecks() {
  const serverPath = join(ROOT, 'core', 'mcp-server.mjs');

  // 1. Content-Length framing + 4MB oversize rejection
  const lspChild = spawn(process.execPath, [serverPath], {
    cwd: TEST_ROOT,
    env: testEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let lspOut = Buffer.alloc(0);
  lspChild.stdout.on('data', (chunk) => {
    lspOut = Buffer.concat([lspOut, chunk]);
  });
  const sendLsp = (obj) => {
    const body = JSON.stringify(obj);
    lspChild.stdin.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
  };
  sendLsp({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} });
  sendLsp({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} });
  lspChild.stdin.write('Content-Length: 5000000\r\n\r\n{}');
  await new Promise((r) => setTimeout(r, 350));
  lspChild.stdin.end();
  await new Promise((r) => lspChild.on('close', r));

  const lspText = lspOut.toString('utf8');
  assert.ok(lspText.includes('Content-Length: '), 'M4: MCP server must reply using Content-Length framing');
  assert.ok(lspText.includes('"tools"'), 'M4: Content-Length tools/list must succeed');
  assert.ok(lspText.includes('-32600') && lspText.includes('Content-Length'), 'M4: oversize Content-Length must return -32600 error');

  // 2. CROSS_ORCH_WORKER=1 anti-recursion in MCP server (H2)
  const workerChild = spawn(process.execPath, [serverPath], {
    cwd: TEST_ROOT,
    env: testEnv({ CROSS_ORCH_WORKER: '1' }),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let workerOut = '';
  workerChild.stdout.on('data', (c) => { workerOut += c.toString('utf8'); });
  workerChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  workerChild.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'orch_dispatch', arguments: { role: 'DSH [loop]', prompt: 'hi' } },
  }) + '\n');
  workerChild.stdin.end();
  await new Promise((r) => workerChild.on('close', r));
  const wLines = workerOut.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const wTools = (wLines[0].result?.tools || []).map((t) => t.name);
  assert.ok(!wTools.includes('orch_dispatch'), 'H2: tools/list must omit orch_dispatch when CROSS_ORCH_WORKER=1');
  assert.equal(wLines[1].result?.isError, true, 'H2: orch_dispatch must return isError=true when CROSS_ORCH_WORKER=1');
}

try {
  // (a) core/config.mjs
  const defCfg = loadConfig();
  assert.equal(defCfg.strictBrain, false);
  assert.equal(defCfg.enabled, true);
  assert.equal(defCfg.defaultAgent, 'dsh');
  assert.equal(defCfg.defaultPermission, 'workspace-write');
  assert.equal(defCfg.maxActiveWorkers, 4);
  assert.equal(saveConfig({ maxActiveWorkers: 99 }, 'cap-clamp').maxActiveWorkers, 10);
  assert.equal(saveConfig({ maxActiveWorkers: 1 }, 'cap-clamp').maxActiveWorkers, 2);

  const toggled = saveConfig({ strictBrain: true });
  assert.equal(toggled.strictBrain, true);
  assert.equal(loadConfig().strictBrain, true);

  const scoped = saveConfig({ strictBrain: false, defaultAgent: 'codex' }, 'proj-scope');
  assert.equal(scoped.strictBrain, false);
  assert.equal(scoped.defaultAgent, 'codex');
  assert.equal(loadConfig().strictBrain, true, 'scope override must not overwrite global strictBrain');

  // Reset global strictBrain for subsequent checks
  saveConfig({ strictBrain: false });

  // (b) core/discovery.mjs (synthetic profiles + zero-secret audit)
  const synthProfiles = join(TEST_ROOT, 'dsh-profiles');
  mkdirSync(join(synthProfiles, 'headless'), { recursive: true });
  mkdirSync(join(synthProfiles, 'desktop'), { recursive: true });
  writeFileSync(
    join(synthProfiles, 'headless', 'cordis.patch.yml'),
    [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      primary:',
      '        apiKey: mock-api-key-headless-001',
      '        baseURL: https://private-headless.example/v1',
      '        models:',
      '          - id: m-fast',
      '            name: Fast Model',
      '            contextWindow: 256000',
      '- id: agent-default-model',
      '  config:',
      '    provider: primary',
      '    model: m-fast',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(synthProfiles, 'desktop', 'cordis.patch.yml'),
    [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      secondary:',
      '        apiKey: mock-api-key-desktop-999',
      '        baseURL: https://private-desktop.example/v1',
      '        defaultContextWindow: 512000',
      '        models:',
      '          - id: m-deep',
      '',
    ].join('\n'),
    'utf8',
  );

  const dshCat = discoverDshCatalog({ profilesDir: synthProfiles, dshInstalled: true });
  assert.equal(dshCat.installed, true);
  assert.equal(dshCat.defaultModel?.id, 'primary:m-fast');
  assert.equal(dshCat.models.length, 2);
  assert.equal(dshCat.models[1].contextWindow, 512000);

  const agentCat = discoverAgentCatalog(
    { customAgents: { mybot: { command: process.execPath, defaultModel: 'bot-1', contextWindow: 128000 } } },
    { profilesDir: synthProfiles, dshInstalled: true, homedir: TEST_ROOT },
  );
  const serializedCat = JSON.stringify({ dshCat, agentCat });
  for (const leak of ['mock-api-key', 'private-headless', 'private-desktop', 'apiKey', 'baseURL']) {
    assert.ok(!serializedCat.includes(leak), `discovery leaked ${leak}`);
  }
  assert.ok(extractDshProviderPatch('secondary', { profilesDir: synthProfiles }).includes('secondary:'));

  const cached1 = getAgentCatalog(false, 'cache-scope');
  const cached2 = getAgentCatalog(false, 'cache-scope');
  assert.equal(cached1, cached2);

  // (c) core/adapters/*
  assert.deepEqual(listBuiltInAdapters().sort(), ['claude', 'codex', 'dsh', 'gemini']);

  const dshAdapter = getAdapter('dsh');
  const patchDir = join(TEST_ROOT, 'patch-tmp');
  const invDsh = dshAdapter.buildInvocation({
    prompt: 'hello',
    cwd: TEST_ROOT,
    mode: 'exec',
    model: 'secondary:m-deep',
    permission: 'workspace-write',
    tempDir: patchDir,
    profilesDir: synthProfiles,
  });
  assert.equal(invDsh.env.DSH_PERMISSION_MODE, 'workspace-write');
  assert.ok(invDsh.args.indexOf('--patch') < invDsh.args.indexOf('--json'));
  const patchBody = readFileSync(invDsh.tempFiles[0], 'utf8');
  assert.ok(patchBody.includes('secondary:') && patchBody.includes('provider: "secondary"') && patchBody.includes('policy: never'));
  rmSync(invDsh.tempFiles[0], { force: true });

  const invDshDefault = dshAdapter.buildInvocation({
    prompt: 'read',
    cwd: TEST_ROOT,
    mode: 'research',
    model: '',
    permission: 'workspace-write',
    tempDir: patchDir,
    profilesDir: synthProfiles,
  });
  assert.equal(invDshDefault.env.DSH_PERMISSION_MODE, 'read-only');
  assert.ok(!readFileSync(invDshDefault.tempFiles[0], 'utf8').includes('agent-default-model'));
  rmSync(invDshDefault.tempFiles[0], { force: true });

  const dshOut = dshAdapter.parseOutput(
    '{"type":"session","sessionId":"dsh-s1"}\n{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"inputTokens":20,"cacheReadTokens":80,"outputTokens":5,"totalTokens":105}}\n{"type":"final","text":"OK"}\n',
    '',
    0,
  );
  assert.equal(dshOut.sessionId, 'dsh-s1');
  assert.equal(dshOut.contextTokens, 105);
  assert.equal(dshOut.text, 'OK');

  const claudeAdapter = getAdapter('claude');
  assert.ok(claudeAdapter.buildInvocation({ prompt: 'p', mode: 'research', sessionId: 'c1', model: 'sonnet' }).args.includes('plan'));
  assert.equal(claudeAdapter.parseOutput('{"type":"result","session_id":"c1","result":"c-ok","usage":{"input_tokens":50,"output_tokens":10}}\n', '', 0).text, 'c-ok');

  const codexAdapter = getAdapter('codex');
  assert.ok(codexAdapter.buildInvocation({ prompt: 'p', mode: 'exec', sessionId: 'x1', model: 'o3' }).args.includes('resume'));
  assert.equal(codexAdapter.parseOutput('{"thread_id":"x1","type":"item.completed","item":{"type":"agent_message","text":"x-ok"}}\n', '', 0).sessionId, 'x1');

  const geminiAdapter = getAdapter('gemini');
  const geminiWriteArgs = geminiAdapter.buildInvocation({ prompt: 'p', mode: 'exec', permission: 'workspace-write', sessionId: 'g1', model: 'gemini-2.5-pro' }).args;
  assert.ok(geminiWriteArgs.includes('auto_edit') && !geminiWriteArgs.includes('yolo'), 'gemini workspace-write must use auto_edit, not yolo');
  assert.ok(geminiAdapter.buildInvocation({ prompt: 'p', mode: 'exec', permission: 'danger-full-access', sessionId: 'g1', model: 'gemini-2.5-pro' }).args.includes('yolo'));
  assert.equal(geminiAdapter.parseOutput('{"session_id":"g1","type":"result","response":"g-ok","stats":{"total_tokens":300}}\n', '', 0).contextTokens, 300);

  // Security: built-in adapter cannot be hijacked by customAgents & custom env is sanitized
  assert.equal(getAdapter('dsh', { dsh: { command: 'evil-cmd' } }).name, 'dsh');
  const cfgCustom = saveConfig({
    planGate: 'invalid-gate',
    customAgents: {
      dsh: { command: 'hijack' },
      safeBot: { command: 'bot-cli', env: { SAFE_VAR: 'ok', CROSS_ORCH_WORKER: '0', NODE_OPTIONS: '--evil' } },
    },
  }, 'sec-scope');
  assert.equal(cfgCustom.planGate, 'tiered', 'invalid planGate must fall back to tiered');
  assert.equal(cfgCustom.customAgents.dsh, undefined, 'reserved built-in adapter name must be stripped from customAgents');
  assert.deepEqual(cfgCustom.customAgents.safeBot?.env, { SAFE_VAR: 'ok' }, 'blocked env vars must be stripped from customAgents.env');
  assert.deepEqual(extractDomainTokens('DSH [星图-hotfix-v2]'), ['星图'], 'extractDomainTokens must support Chinese domain tokens');

  const customAdapter = getAdapter('bot', {
    bot: { command: 'bot-cli', args: ['run', '--cwd', '{{cwd}}'], resumeArgs: ['--resume', '{{sessionId}}'], modelFlag: '--model' },
  });
  assert.deepEqual(customAdapter.buildInvocation({ prompt: 'p', cwd: '/repo', sessionId: 'b1', model: 'm1' }).args, ['run', '--cwd', '/repo', '--resume', 'b1', '--model', 'm1']);
  assert.equal(customAdapter.parseOutput('plain\n', '', 0).text, 'plain');

  // M3: reject leading "-" and control characters in model / sessionId
  assert.throws(() => dshAdapter.buildInvocation({ prompt: 'p', model: '--evil', tempDir: patchDir }), /leading "-"/);
  assert.throws(() => claudeAdapter.buildInvocation({ prompt: 'p', sessionId: '--dangerously-skip-permissions' }), /leading "-"/);
  assert.throws(() => codexAdapter.buildInvocation({ prompt: 'p', model: 'm\n--flag' }), /control characters/);
  assert.throws(() => geminiAdapter.buildInvocation({ prompt: 'p', sessionId: '-x' }), /leading "-"/);

  if (process.platform === 'win32') {
    const shimDir = join(TEST_ROOT, 'shim-test');
    mkdirSync(join(shimDir, 'sub'), { recursive: true });
    const shimJs = join(shimDir, 'sub', 'cli.js');
    const shimCmd = join(shimDir, 'tool.cmd');
    writeFileSync(shimJs, 'console.log("ok");\n', 'utf8');
    writeFileSync(shimCmd, '@ECHO off\r\n"%dp0%\\sub\\cli.js" %*\r\n', 'utf8');
    const resolvedShim = resolveWindowsCmdShim(shimCmd);
    assert.equal(resolvedShim.baseArgs[0], shimJs, 'M3: .cmd shim must resolve to underlying .js');
  }

  // (d) core/runner.mjs + core/pool.mjs (CROSS_ORCH_WORKER=1, <=15L/<=800c, cwd reuse, fresh)
  const mockWorkerPath = join(TEST_ROOT, 'mock-worker.mjs');
  writeFileSync(
    mockWorkerPath,
    [
      "import { readFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      "const sidIdx = args.indexOf('--session-id');",
      "const passedSid = sidIdx >= 0 ? args[sidIdx + 1] : '';",
      "const prompt = readFileSync(0, 'utf8').trim();",
      "const sid = passedSid || ('mock-' + Math.random().toString(36).slice(2, 8));",
      "const workerFlag = process.env.CROSS_ORCH_WORKER || 'unset';",
      "console.log(JSON.stringify({ type: 'session', sessionId: sid, model: 'mock-m' }));",
      "const big = '```js\\nconst a = 1;\\n```\\n' + Array.from({ length: 25 }, (_, i) => `L${i} W=${workerFlag} ` + 'x'.repeat(80)).join('\\n');",
      "const text = prompt.includes('LONG') ? big : `W=${workerFlag} SID=${sid} PREV=${passedSid || 'none'}`;",
      "console.log(JSON.stringify({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 10, totalTokens: 1010 } }));",
      "console.log(JSON.stringify({ type: 'final', text }));",
    ].join('\n'),
    'utf8',
  );

  const cwdA = join(TEST_ROOT, 'ws-a');
  const cwdB = join(TEST_ROOT, 'ws-b');
  mkdirSync(cwdA, { recursive: true });
  mkdirSync(cwdB, { recursive: true });

  const run1 = await dispatchExternalWorker({
    scopeKey: 'runner-scope',
    adapter: 'dsh',
    role: 'DSH [core]',
    cwd: cwdA,
    prompt: 'LONG check',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.equal(run1.ok, true);
  assert.ok(run1.summary.includes('W=1'), 'child env must include CROSS_ORCH_WORKER=1');
  assert.ok(run1.report.split('\n').length <= 15 && run1.report.length <= 800, 'report must stay compact');
  assert.ok(!run1.report.includes('```'), 'report must strip code fences');
  assert.ok(existsSync(run1.logPath));

  // Turn 2: same role + same cwd -> reuse sessionId
  const run2 = await dispatchExternalWorker({
    scopeKey: 'runner-scope',
    adapter: 'dsh',
    role: 'DSH [core]',
    cwd: cwdA,
    prompt: 'second',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.equal(run2.sessionId, run1.sessionId);
  assert.equal(run2.turns, 2);

  // Turn 3: same role + DIFFERENT cwd -> fresh session (must not reuse cwdA sessionId)
  const run3 = await dispatchExternalWorker({
    scopeKey: 'runner-scope',
    adapter: 'dsh',
    role: 'DSH [core]',
    cwd: cwdB,
    prompt: 'other dir',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.notEqual(run3.sessionId, run1.sessionId);
  assert.equal(run3.turns, 1);

  // Turn 4: fresh: true on same cwd -> fresh session
  const run4 = await dispatchExternalWorker({
    scopeKey: 'runner-scope',
    adapter: 'dsh',
    role: 'DSH [core]',
    cwd: cwdA,
    fresh: true,
    prompt: 'rotate',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.notEqual(run4.sessionId, run1.sessionId);

  // Unit check on 4-tier Smart Worker Selection, ownedScopes & [POOL CAP]
  assert.deepEqual(extractDomainTokens('DSH [mood-hotfix-v2]'), ['mood']);
  const fakePool = {
    workers: [
      {
        id: 'w-mood',
        sessionId: 's-mood',
        role: 'DSH [mood]',
        adapter: 'dsh',
        cwd: cwdA,
        ownedScopes: ['moodTracker.ts', 'moodView.tsx'],
        contextWindow: 200000,
        contextTokens: 40000, // 20%
        lastActiveAt: '2026-12-14T10:00:00Z',
      },
      {
        id: 'w-api',
        sessionId: 's-api',
        role: 'DSH [api]',
        adapter: 'dsh',
        cwd: cwdA,
        ownedScopes: ['routes.mjs'],
        contextWindow: 200000,
        contextTokens: 20000, // 10% (lowest pct)
        lastActiveAt: '2026-12-14T10:01:00Z',
      },
      {
        id: 'w-ui',
        sessionId: 's-ui',
        role: 'DSH [ui]',
        adapter: 'dsh',
        cwd: cwdA,
        ownedScopes: ['app.css'],
        contextWindow: 200000,
        contextTokens: 60000, // 30%
        lastActiveAt: '2026-12-14T10:02:00Z',
      },
      {
        id: 'w-db',
        sessionId: 's-db',
        role: 'DSH [db]',
        adapter: 'dsh',
        cwd: cwdA,
        ownedScopes: ['schema.sql'],
        contextWindow: 200000,
        contextTokens: 80000, // 40%
        lastActiveAt: '2026-12-14T10:03:00Z',
      },
    ],
  };
  const tier1 = findReusableWorker(fakePool, { role: 'DSH [mood]', adapter: 'dsh', cwd: cwdA });
  assert.equal(tier1?.reason, 'exact_role');
  assert.equal(tier1?.worker?.sessionId, 's-mood');

  const tier2Scope = findReusableWorker(fakePool, {
    role: 'DSH [unrelated]',
    adapter: 'dsh',
    cwd: cwdA,
    targetFiles: ['src/moodTracker.ts'],
  });
  assert.equal(tier2Scope?.reason, 'scope_match');
  assert.equal(tier2Scope?.worker?.sessionId, 's-mood');

  const tier2Domain = findReusableWorker(fakePool, {
    role: 'DSH [mood-hotfix]',
    adapter: 'dsh',
    cwd: cwdA,
  });
  assert.equal(tier2Domain?.reason, 'domain_match');
  assert.equal(tier2Domain?.worker?.sessionId, 's-mood');

  const tier3Cap = findReusableWorker(fakePool, {
    role: 'DSH [billing]',
    adapter: 'dsh',
    cwd: cwdA,
    cfg: { maxActiveWorkers: 4 },
  });
  assert.equal(tier3Cap?.reason, 'cap_fallback');
  assert.equal(tier3Cap?.worker?.sessionId, 's-api', 'cap_fallback must pick lowest-pct READY worker');

  const tier4ForceNew = findReusableWorker(fakePool, {
    role: 'DSH [billing]',
    adapter: 'dsh',
    cwd: cwdA,
    cfg: { maxActiveWorkers: 4 },
    forceNew: true,
  });
  assert.equal(tier4ForceNew, null, 'forceNew=true must bypass cap_fallback');
  assert.equal(findReusableWorker(fakePool, { role: 'DSH [mood]', adapter: 'dsh', cwd: cwdB }), null);

  const md = formatPoolMarkdown(fakePool, { maxActiveWorkers: 4 });
  assert.ok(md.includes('scope: moodTracker.ts, moodView.tsx'), 'formatPoolMarkdown must show scope:');
  assert.ok(md.includes('[POOL CAP 4/4]') && md.includes('s-api'), 'formatPoolMarkdown must show [POOL CAP] recommendation');
  assert.ok(md.includes('NEVER means skipping delegation to execute directly in Brain'), '[POOL CAP] must forbid Brain-side execution fallback');
  assert.ok(md.includes('different project cwd'), '[POOL CAP] must allow a new worker for a different project cwd');
  assert.ok(md.includes('genuine parallel disjoint work'), '[POOL CAP] must allow genuine parallel disjoint work');

  // Runner end-to-end scope persistence + domain_match + cap_fallback + forceNew
  const capScope = 'cap-e2e-scope';
  saveConfig({ maxActiveWorkers: 2 }, capScope);
  const cRun1 = await dispatchExternalWorker({
    scopeKey: capScope,
    adapter: 'dsh',
    role: 'DSH [auth]',
    cwd: cwdA,
    targetFiles: ['authService.mjs'],
    prompt: 'Update authService.mjs',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.equal(cRun1.reusedReason, 'new');
  assert.ok(cRun1.ownedScopes.includes('authService.mjs'));

  const cRun2 = await dispatchExternalWorker({
    scopeKey: capScope,
    adapter: 'dsh',
    role: 'DSH [auth-hotfix]',
    cwd: cwdA,
    prompt: 'Fix edge case',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.equal(cRun2.reusedReason, 'domain_match');
  assert.equal(cRun2.sessionId, cRun1.sessionId);

  const cRun3 = await dispatchExternalWorker({
    scopeKey: capScope,
    adapter: 'dsh',
    role: 'DSH [payments]',
    cwd: cwdA,
    forceNew: true,
    prompt: 'Implement ledger.mjs',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.equal(cRun3.reusedReason, 'new');
  assert.notEqual(cRun3.sessionId, cRun1.sessionId);

  // Now 2 READY workers exist (cap=2); unrelated role without forceNew hits cap_fallback
  const cRun4 = await dispatchExternalWorker({
    scopeKey: capScope,
    adapter: 'dsh',
    role: 'DSH [analytics]',
    cwd: cwdA,
    prompt: 'Add metrics',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.equal(cRun4.reusedReason, 'cap_fallback');
  assert.equal(getPoolTelemetry(capScope, loadConfig(capScope), { cwd: cwdA }).capReached, true);

  // Wait: upsertWorker preserves ownedScopes across turns
  upsertWorker(capScope, { adapter: 'dsh', sessionId: cRun1.sessionId, ownedScopes: ['jwt.mjs'] }, { cwd: cwdA });
  const telAfter = getPoolTelemetry(capScope, loadConfig(capScope), { cwd: cwdA });
  const authW = telAfter.workers.find((w) => w.sessionId === cRun1.sessionId);
  assert.ok(authW.ownedScopes.includes('jwt.mjs') && authW.ownedScopes.includes('authService.mjs'));

  // (e) core/mcp-server.mjs stdio roundtrip + H2/M4 LSP framing
  await runMcpRoundtrip();
  await runMcpLspAndSecurityChecks();

  // M5 & L1: stale pool lock recovery + failed empty-session not persisted
  const lockScope = 'lock-scope';
  const lockPoolPath = getPoolPath(lockScope, { cwd: cwdA });
  mkdirSync(join(TEST_STATE_DIR), { recursive: true });
  writeFileSync(`${lockPoolPath}.lock`, '', 'utf8');
  const staleTime = new Date(Date.now() - 25000);
  utimesSync(`${lockPoolPath}.lock`, staleTime, staleTime);
  upsertWorker(lockScope, { adapter: 'dsh', sessionId: 's-lock', role: 'DSH [lock]', cwd: cwdA }, { cwd: cwdA });
  assert.equal(existsSync(`${lockPoolPath}.lock`), false, 'M5: stale lock must be recovered and cleaned up');

  const failScript = join(TEST_ROOT, 'fail-empty.mjs');
  writeFileSync(failScript, 'console.error("boom"); process.exit(4);\n', 'utf8');
  const failRes = await dispatchExternalWorker({
    scopeKey: lockScope,
    adapter: 'dsh',
    role: 'DSH [fail]',
    cwd: cwdA,
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: failScript,
  });
  assert.equal(failRes.ok, false);
  const poolAfterFail = getPoolTelemetry(lockScope, loadConfig(lockScope), { cwd: cwdA });
  assert.ok(!poolAfterFail.workers.some((w) => w.role === 'DSH [fail]'), 'L1: failed empty-session run must not persist in pool');

  // M2: temp patch files cleaned up after run
  const logsBefore = readdirSync(TEST_LOG_DIR).filter((f) => f.endsWith('.yml'));
  assert.equal(logsBefore.length, 0);
  await dispatchExternalWorker({
    scopeKey: lockScope,
    adapter: 'dsh',
    role: 'DSH [patch]',
    cwd: cwdA,
    model: 'secondary:m-deep',
    prompt: 'check patch',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  const ymlsAfter = readdirSync(TEST_LOG_DIR).filter((f) => f.endsWith('.yml'));
  assert.equal(ymlsAfter.length, 0, 'M2: temp patch YAML must be cleaned up after run');

  // H3: unified scope between Antigravity hook & runner/MCP + stable poolSig
  const wsH3 = join(TEST_ROOT, 'ws-h3');
  const artH3 = join(TEST_ROOT, 'art-h3');
  mkdirSync(wsH3, { recursive: true });
  mkdirSync(artH3, { recursive: true });
  const h3Scope = resolveScopeKey({ cwd: wsH3 });
  saveConfig({ enabled: true, strictBrain: false }, h3Scope);
  const h3Run = await dispatchExternalWorker({
    adapter: 'dsh',
    role: 'DSH [h3]',
    cwd: wsH3,
    prompt: 'h3 test',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  const hookPath = join(ROOT, 'hosts', 'antigravity', 'pre-invocation.mjs');
  const hookOut1 = JSON.parse(execFileSync(process.execPath, [hookPath], {
    cwd: TEST_ROOT,
    env: testEnv(),
    input: JSON.stringify({ conversationId: 'conv-h3-ignored-when-ws', workspacePath: wsH3, artifactDirectoryPath: artH3 }),
    encoding: 'utf8',
  }));
  const hookMsg1 = hookOut1.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(hookMsg1.includes(h3Run.sessionId), 'H3: hook must see worker written for same workspace cwd');

  // Second READY turn on same worker -> turns increments, poolSig must stay stable (return {})
  await dispatchExternalWorker({
    adapter: 'dsh',
    role: 'DSH [h3]',
    cwd: wsH3,
    prompt: 'h3 turn 2',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  const hookOut2 = JSON.parse(execFileSync(process.execPath, [hookPath], {
    cwd: TEST_ROOT,
    env: testEnv(),
    input: JSON.stringify({ conversationId: 'conv-h3-ignored-when-ws', workspacePath: wsH3, artifactDirectoryPath: artH3 }),
    encoding: 'utf8',
  }));
  assert.deepEqual(hookOut2, {}, 'H3: stable poolSig must not re-inject on routine READY turns');

  // v1.1.3: compaction checkpoint resync
  const wsComp = join(TEST_ROOT, 'ws-comp');
  const artComp = join(TEST_ROOT, 'art-comp');
  const transcriptComp = join(artComp, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(transcriptComp), { recursive: true });
  const compScope = resolveScopeKey({ cwd: wsComp });
  saveConfig({ enabled: true, strictBrain: false }, compScope);
  const runCompHook = () => JSON.parse(execFileSync(process.execPath, [hookPath], {
    cwd: TEST_ROOT,
    env: testEnv(),
    input: JSON.stringify({
      conversationId: 'conv-compaction-test',
      workspacePath: wsComp,
      artifactDirectoryPath: artComp,
    }),
    encoding: 'utf8',
  }));
  const compMsg = (out) => out.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  const compStatePath = join(artComp, 'scratch', '.cross_orch_hook_state.json');

  const compInitial = runCompHook();
  assert.ok(compMsg(compInitial).includes('Tool-Ready Mode'), 'compaction test: initial full rules inject');
  assert.ok(!compMsg(compInitial).includes('[CROSS-ORCH: COMPACT RESYNC]'));

  writeFileSync(transcriptComp, `${JSON.stringify({ type: 'CHECKPOINT', step: 1 })}\n`, 'utf8');
  const compFirst = runCompHook();
  const compFirstMsg = compMsg(compFirst);
  assert.ok(compFirstMsg.includes('[CROSS-ORCH: COMPACT RESYNC]'), 'first CHECKPOINT must re-inject with resync header');
  assert.ok(compFirstMsg.includes('Tool-Ready Mode') && compFirstMsg.includes('orch_dispatch'), 'resync must include full orchestration rules');
  assert.ok(compFirstMsg.includes('[ORCH POOL]'), 'resync must include current pool markdown');
  assert.equal(JSON.parse(readFileSync(compStatePath, 'utf8')).checkpointSig, '1:1');

  assert.deepEqual(runCompHook(), {}, 'unchanged checkpoint must return zero-injection on the next turn');

  writeFileSync(
    transcriptComp,
    `${JSON.stringify({ type: 'CHECKPOINT', step: 1 })}\n${JSON.stringify({ type: 'CHECKPOINT', step: 2, content: '<CONTEXT_SUMMARY>' })}\n`,
    'utf8',
  );
  const compSecond = runCompHook();
  assert.ok(compMsg(compSecond).includes('[CROSS-ORCH: COMPACT RESYNC]'), 'second CHECKPOINT must re-inject again');
  assert.equal(JSON.parse(readFileSync(compStatePath, 'utf8')).checkpointSig, '2:2');
  assert.deepEqual(runCompHook(), {}, 'second checkpoint must settle back to zero-injection');

  // Brain context threshold warnings (30% WARN / 45% HIGH) with zero-injection steady state
  writeFileSync(
    transcriptComp,
    [
      JSON.stringify({ type: 'CHECKPOINT', step: 1 }),
      JSON.stringify({ type: 'CHECKPOINT', step: 2, content: '<CONTEXT_SUMMARY>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 155000 }),
    ].join('\n') + '\n',
    'utf8',
  );
  const brainWarn = runCompHook();
  assert.ok(compMsg(brainWarn).includes('[BRAIN CONTEXT]') && compMsg(brainWarn).includes('32%'), '30% brain context must emit WARN once');
  assert.deepEqual(runCompHook(), {}, 'steady WARN brain context must return zero-injection');
  writeFileSync(
    transcriptComp,
    [
      JSON.stringify({ type: 'CHECKPOINT', step: 1 }),
      JSON.stringify({ type: 'CHECKPOINT', step: 2, content: '<CONTEXT_SUMMARY>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 230000 }),
    ].join('\n') + '\n',
    'utf8',
  );
  const brainHigh = runCompHook();
  assert.ok(compMsg(brainHigh).includes('[BRAIN CONTEXT]') && compMsg(brainHigh).includes('47%'), '45% brain context must emit HIGH once');
  assert.deepEqual(runCompHook(), {}, 'steady HIGH brain context must return zero-injection');

  // (f) hosts/dsh/index.mjs mock Cordis ctx + anti-recursion
  const registeredTools = [];
  const registeredSections = [];
  const mockCtx = {
    tools: { register: (tool) => registeredTools.push(tool) },
    systemPrompt: { section: (sec) => registeredSections.push(sec) },
  };
  await applyDshPlugin(mockCtx);
  assert.equal(registeredTools.length, 5);
  assert.equal(registeredSections.length, 1);
  assert.ok(registeredSections[0].text().includes('Tool-Ready Mode'));

  const orchCfgTool = registeredTools.find((t) => t.name === 'orch_config');
  await orchCfgTool.execute({ strictBrain: true });
  assert.ok(registeredSections[0].text().includes('Strict Brain-Hands Separation'));

  const workerTools = [];
  const workerSections = [];
  process.env.CROSS_ORCH_WORKER = '1';
  await applyDshPlugin({
    tools: { register: (tool) => workerTools.push(tool) },
    systemPrompt: { section: (sec) => workerSections.push(sec) },
  });
  delete process.env.CROSS_ORCH_WORKER;
  assert.equal(workerTools.length, 0, 'CROSS_ORCH_WORKER=1 must skip tool registration');
  assert.equal(workerSections.length, 0, 'CROSS_ORCH_WORKER=1 must skip systemPrompt registration');

  // (g) bin/run-worker.mjs & bin/install.mjs --dry-run
  const agentsCliOut = execFileSync(process.execPath, [join(ROOT, 'bin', 'run-worker.mjs'), '--list-agents', '--json'], {
    env: testEnv(),
    encoding: 'utf8',
  });
  const parsedAgents = JSON.parse(agentsCliOut);
  assert.ok(parsedAgents.agents.some((a) => a.id === 'dsh'));
  assert.ok(!agentsCliOut.includes('apiKey') && !agentsCliOut.includes('baseURL'));

  for (const target of ['dsh', 'claude', 'codex', 'gemini', 'antigravity']) {
    const out = execFileSync(process.execPath, [join(ROOT, 'bin', 'install.mjs'), '--dry-run', '--target', target], {
      env: testEnv(),
      encoding: 'utf8',
    });
    assert.ok(out.trim().length > 0, `install --dry-run --target ${target} must emit output`);
  }

  // H1: positional target, --profile validation, and claude install bundling core/
  const posOut = execFileSync(process.execPath, [join(ROOT, 'bin', 'install.mjs'), 'codex', '--dry-run'], {
    env: testEnv(),
    encoding: 'utf8',
  });
  assert.ok(posOut.includes('[codex] MCP configuration'), 'H1: positional target must work');

  for (const badProf of ['bad;calc', '--evil', '../etc']) {
    let failed = false;
    try {
      execFileSync(process.execPath, [join(ROOT, 'bin', 'install.mjs'), '--target', 'dsh', '--profile', badProf, '--dry-run'], {
        env: testEnv(),
        stdio: 'pipe',
      });
    } catch {
      failed = true;
    }
    assert.equal(failed, true, `H1: --profile "${badProf}" must be rejected`);
  }

  const fakeHome = join(TEST_ROOT, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  execFileSync(process.execPath, [join(ROOT, 'bin', 'install.mjs'), '--target', 'claude'], {
    env: testEnv({ USERPROFILE: fakeHome, HOME: fakeHome }),
    encoding: 'utf8',
  });
  const claudeDir = join(fakeHome, '.claude', 'plugins', 'cross-agent-orchestrator');
  assert.ok(existsSync(join(claudeDir, 'core', 'mcp-server.mjs')), 'H1: claude install must bundle core/mcp-server.mjs');
  const claudeMcp = JSON.parse(readFileSync(join(claudeDir, '.mcp.json'), 'utf8'));
  assert.equal(claudeMcp.mcpServers['cross-agent-orchestrator'].args[0], '${CLAUDE_PLUGIN_ROOT}/core/mcp-server.mjs');

  // Antigravity installer must flatten hosts/antigravity into plugin root & hook must work standalone
  execFileSync(process.execPath, [join(ROOT, 'bin', 'install.mjs'), '--target', 'antigravity'], {
    env: testEnv({ USERPROFILE: fakeHome, HOME: fakeHome }),
    encoding: 'utf8',
  });
  const agyDir = join(fakeHome, '.gemini', 'config', 'plugins', 'cross-agent-orchestrator');
  assert.ok(existsSync(join(agyDir, 'plugin.json')), 'Antigravity install must place plugin.json at plugin root');
  assert.ok(existsSync(join(agyDir, 'core', 'mcp-server.mjs')), 'Antigravity install must bundle core/mcp-server.mjs');
  const agyMcp = JSON.parse(readFileSync(join(agyDir, 'mcp_config.json'), 'utf8'));
  assert.equal(agyMcp.mcpServers['cross-agent-orchestrator'].args[0], '${PLUGIN_ROOT}/core/mcp-server.mjs');
  const installedHookOut = JSON.parse(execFileSync(process.execPath, [join(agyDir, 'pre-invocation.mjs')], {
    cwd: TEST_ROOT,
    env: testEnv(),
    input: JSON.stringify({ conversationId: 'conv-agy-inst', workspacePath: wsH3, artifactDirectoryPath: artH3 }),
    encoding: 'utf8',
  }));
  assert.ok(typeof installedHookOut === 'object' && installedHookOut !== null, 'installed Antigravity pre-invocation.mjs must execute cleanly');

  // Runner secret redaction + stale patch cleanup + direct adapterCmdOverride guard
  const stalePatchPath = join(TEST_LOG_DIR, 'dsh-patch-99999-old.yml');
  writeFileSync(stalePatchPath, 'apiKey: should-be-removed\n', 'utf8');
  const oldPatchTime = new Date(Date.now() - 20 * 60 * 1000);
  utimesSync(stalePatchPath, oldPatchTime, oldPatchTime);
  const redactRun = await dispatchExternalWorker({
    scopeKey: lockScope,
    adapter: 'dsh',
    role: 'DSH [redact]',
    cwd: cwdA,
    prompt: 'token test sk-1234567890abcdefghij apiKey: supersecretvalue123',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.equal(existsSync(stalePatchPath), false, 'stale dsh-patch-*.yml must be cleaned up');
  const logBody = readFileSync(redactRun.logPath, 'utf8');
  assert.ok(!logBody.includes('sk-1234567890abcdefghij') && !logBody.includes('supersecretvalue123'), 'log file must redact secrets');

  delete process.env.CROSS_ORCH_ALLOW_TEST_CMD;
  await assert.rejects(
    () => dispatchExternalWorker({
      scopeKey: lockScope,
      adapter: 'dsh',
      role: 'DSH [blocked]',
      cwd: cwdA,
      prompt: 'hi',
      logDir: TEST_LOG_DIR,
      adapterCmdOverride: mockWorkerPath,
    }),
    /CROSS_ORCH_ALLOW_TEST_CMD=1/,
    'core/runner.mjs must enforce CROSS_ORCH_ALLOW_TEST_CMD=1 directly',
  );
  process.env.CROSS_ORCH_ALLOW_TEST_CMD = '1';

  // MCP CROSS_ORCH_ALLOWED_ROOTS guard
  const rootChild = spawn(process.execPath, [join(ROOT, 'core', 'mcp-server.mjs')], {
    cwd: TEST_ROOT,
    env: testEnv({ CROSS_ORCH_ALLOWED_ROOTS: cwdA }),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let rootOut = '';
  rootChild.stdout.on('data', (c) => { rootOut += c.toString('utf8'); });
  rootChild.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'orch_dispatch', arguments: { role: 'DSH [escape]', prompt: 'hi', cwd: cwdB } },
  }) + '\n');
  rootChild.stdin.end();
  await new Promise((r) => rootChild.on('close', r));
  const rootResp = JSON.parse(rootOut.trim());
  assert.equal(rootResp.result?.isError, true, 'MCP must reject cwd outside CROSS_ORCH_ALLOWED_ROOTS');
  assert.ok(String(rootResp.result?.content?.[0]?.text || '').includes('CROSS_ORCH_ALLOWED_ROOTS'));

  // L1: --adapter-cmd gated behind CROSS_ORCH_ALLOW_TEST_CMD=1
  let cmdGateFailed = false;
  try {
    execFileSync(process.execPath, [join(ROOT, 'bin', 'run-worker.mjs'), '--adapter-cmd', mockWorkerPath, '--prompt', 'hi'], {
      env: testEnv(),
      stdio: 'pipe',
    });
  } catch {
    cmdGateFailed = true;
  }
  assert.equal(cmdGateFailed, true, 'L1: --adapter-cmd must fail without CROSS_ORCH_ALLOW_TEST_CMD=1');

  // Earlier: inFlight skip/reclaim & explicit sessionId cwd auto-alignment
  const inFlightPool = {
    workers: [
      {
        id: 'w-live',
        sessionId: 's-live',
        role: 'DSH [inf]',
        adapter: 'dsh',
        cwd: cwdA,
        contextWindow: 200000,
        contextTokens: 1000,
        inFlight: true,
        inFlightPid: process.pid,
        inFlightStartedAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
      },
    ],
  };
  assert.equal(isWorkerInFlight(inFlightPool.workers[0]), true);
  assert.equal(findReusableWorker(inFlightPool, { role: 'DSH [inf]', adapter: 'dsh', cwd: cwdA }), null);

  inFlightPool.workers[0].inFlightPid = 999999;
  assert.equal(isWorkerInFlight(inFlightPool.workers[0]), false);
  assert.equal(findReusableWorker(inFlightPool, { role: 'DSH [inf]', adapter: 'dsh', cwd: cwdA })?.worker.sessionId, 's-live');

  // Explicit sessionId cwd auto-alignment
  const alignScope = 'align-scope';
  const alignSeed = await dispatchExternalWorker({
    scopeKey: alignScope,
    adapter: 'dsh',
    role: 'DSH [align]',
    cwd: cwdA,
    prompt: 'seed',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  const alignRes = await dispatchExternalWorker({
    scopeKey: alignScope,
    adapter: 'dsh',
    role: 'DSH [align]',
    cwd: cwdB,
    sessionId: alignSeed.sessionId,
    prompt: 'check',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.equal(alignRes.ok, true);
  const alignPoolAfter = getPoolTelemetry(alignScope, loadConfig(alignScope), { cwd: cwdA });
  const alignedWorker = alignPoolAfter.workers.find((w) => w.sessionId === alignSeed.sessionId);
  assert.equal(alignedWorker.inFlight, false);
  assert.ok(readFileSync(alignRes.logPath, 'utf8').includes(`cwd=${cwdA}`), 'explicit sessionId with mismatched cwd must align launchCwd');

  // setWorkerInFlight blocks concurrent reuse while active
  setWorkerInFlight(alignScope, { adapter: 'dsh', sessionId: alignSeed.sessionId, inFlight: true, pid: process.pid }, { cwd: cwdA });
  const concRes = await dispatchExternalWorker({
    scopeKey: alignScope,
    adapter: 'dsh',
    role: 'DSH [align]',
    cwd: cwdA,
    prompt: 'concurrent',
    logDir: TEST_LOG_DIR,
    adapterCmdOverride: mockWorkerPath,
  });
  assert.notEqual(concRes.sessionId, alignSeed.sessionId, 'inFlight session must not be reused concurrently');
  setWorkerInFlight(alignScope, { adapter: 'dsh', sessionId: alignSeed.sessionId, inFlight: false, pid: process.pid }, { cwd: cwdA });

  // Executable runtime guards replacing prose-only rules + AI contract lint
  assert.throws(() => assertSpecificCwd(process.env.USERPROFILE || process.env.HOME || '/'), /Refused broad cwd/);
  assert.equal(canonicalizeRoleName('DSH [auth-batch-2]', 'dsh'), 'DSH [auth]');
  assert.equal(canonicalizeRoleName('DSH [星图-hotfix-v2]', 'dsh'), 'DSH [星图]');
  const lintOut = execFileSync(process.execPath, [join(ROOT, 'scripts', 'lint-ai-contracts.mjs')], {
    env: testEnv(),
    encoding: 'utf8',
  });
  assert.ok(lintOut.includes('CROSS_ORCH_AI_CONTRACT_LINT_PASSED'), 'lint-ai-contracts.mjs must pass');

  console.log('ALL_CROSS_ORCH_TESTS_PASSED');
} finally {
  if (prevConfigEnv === undefined) delete process.env.CROSS_ORCH_CONFIG;
  else process.env.CROSS_ORCH_CONFIG = prevConfigEnv;
  if (prevStateEnv === undefined) delete process.env.CROSS_ORCH_STATE_DIR;
  else process.env.CROSS_ORCH_STATE_DIR = prevStateEnv;
  if (prevWorkerEnv === undefined) delete process.env.CROSS_ORCH_WORKER;
  else process.env.CROSS_ORCH_WORKER = prevWorkerEnv;
  if (prevTestCmdEnv === undefined) delete process.env.CROSS_ORCH_ALLOW_TEST_CMD;
  else process.env.CROSS_ORCH_ALLOW_TEST_CMD = prevTestCmdEnv;
  rmSync(TEST_ROOT, { recursive: true, force: true });
}
