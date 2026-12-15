import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CORE_DIR = existsSync(join(__dirname, 'core', 'config.mjs'))
  ? join(__dirname, 'core')
  : join(__dirname, '..', '..', 'core');
const importCore = (file) => import(pathToFileURL(join(CORE_DIR, file)).href);

const { loadConfig } = await importCore('config.mjs');
const { computeWorkerStatus, formatPoolMarkdown, loadPool, resolveScopeKey } = await importCore('pool.mjs');
const { buildBrainProtocol } = await importCore('prompt-protocol.mjs');

function readStdin() {
  return new Promise((resolveStr) => {
    let buf = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => { buf += chunk; });
    process.stdin.on('end', () => resolveStr(buf));
    process.stdin.on('error', () => resolveStr(''));
  });
}

function isWorkerTranscript(artifactDir) {
  if (!artifactDir || typeof artifactDir !== 'string') return false;
  const transcriptPath = join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return false;
  let fd = -1;
  try {
    fd = openSync(transcriptPath, 'r');
    const buf = Buffer.allocUnsafe(8192);
    const bytesRead = readSync(fd, buf, 0, 8192, 0);
    const firstLine = buf.subarray(0, bytesRead).toString('utf-8').split('\n')[0] || '';
    if (firstLine.includes('[CROSS-ORCH-WORKER]') || firstLine.includes('[HY-EXECUTOR]')) {
      return true;
    }
    return (
      /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(firstLine) &&
      /"source"\s*:\s*"SYSTEM"/.test(firstLine) &&
      /sender=[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i.test(firstLine)
    );
  } catch {
    return false;
  } finally {
    if (fd !== -1) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function getStateFile(artifactDir) {
  if (artifactDir && typeof artifactDir === 'string') {
    return join(artifactDir, 'scratch', '.cross_orch_hook_state.json');
  }
  return join(process.cwd(), '.cross_orch_hook_state.json');
}

function readHookState(filePath) {
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // ignore
  }
  return { enabled: false, sig: '', checkpointSig: '', brainTier: '' };
}

const BRAIN_CONTEXT_WINDOW = 500000;
const BRAIN_WARN_PCT = 30;
const BRAIN_HIGH_PCT = 45;

function inspectTranscriptSignals(artifactDirectoryPath) {
  const empty = { checkpointSig: '', brainTier: '', brainNotice: '' };
  if (!artifactDirectoryPath || typeof artifactDirectoryPath !== 'string') return empty;
  const transcriptPath = join(artifactDirectoryPath, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return empty;
  let count = 0;
  let lastStep = 0;
  let latestTokens = 0;
  try {
    const lines = readFileSync(transcriptPath, 'utf-8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;
      if (obj.type === 'PLANNER_RESPONSE') {
        const tot = (Number(obj.input_tokens) || 0) + (Number(obj.cache_read_tokens) || 0);
        if (tot > 0) latestTokens = tot;
        continue;
      }
      const content = typeof obj.content === 'string' ? obj.content : '';
      const isCheckpoint = obj.type === 'CHECKPOINT'
        || content.trimStart().startsWith('# Resuming from a compaction')
        || content.includes('<CONTEXT_SUMMARY>');
      if (!isCheckpoint) continue;
      count += 1;
      const step = Number(obj.step ?? obj.stepIndex ?? obj.stepNumber);
      lastStep = Number.isFinite(step) ? step : (i + 1);
    }
  } catch {
    return empty;
  }
  const checkpointSig = count > 0 ? `${count}:${lastStep}` : '';
  const pct = latestTokens > 0 ? Math.round((latestTokens / BRAIN_CONTEXT_WINDOW) * 100) : 0;
  const approxK = Math.round(latestTokens / 1000);
  let brainTier = '';
  let brainNotice = '';
  if (pct >= BRAIN_HIGH_PCT) {
    brainTier = 'HIGH';
    brainNotice = `[BRAIN CONTEXT] Main window context reached ~${approxK}k (${pct}%); high cache eviction & recompute risk. Wrap up this phase and suggest /compact or a fresh handoff window.`;
  } else if (pct >= BRAIN_WARN_PCT) {
    brainTier = 'WARN';
    brainNotice = `[BRAIN CONTEXT] Main window context reached ~${approxK}k (${pct}%); consider wrapping up this phase and running /compact before cache eviction spikes.`;
  }
  return { checkpointSig, brainTier, brainNotice };
}

function writeHookState(filePath, data) {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(data), 'utf-8');
  } catch {
    // non-fatal
  }
}

async function main() {
  if (process.env.CROSS_ORCH_WORKER === '1') {
    process.stdout.write('{}');
    return;
  }

  const raw = (await readStdin()).trim();
  if (!raw) {
    process.stdout.write('{}');
    return;
  }

  const input = JSON.parse(raw);
  const conversationId = typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  const artifactDir = typeof input.artifactDirectoryPath === 'string' ? input.artifactDirectoryPath : '';

  if (isWorkerTranscript(artifactDir)) {
    process.stdout.write('{}');
    return;
  }

  const workspace =
    (typeof input.workspacePath === 'string' && input.workspacePath.trim()) ||
    (typeof input.workspaceRoot === 'string' && input.workspaceRoot.trim()) ||
    (typeof input.cwd === 'string' && input.cwd.trim()) ||
    process.cwd();
  const scopeKey = resolveScopeKey({
    scopeKey: typeof input.scopeKey === 'string' ? input.scopeKey : '',
    cwd: workspace,
    conversationId,
  });
  const cfg = loadConfig(scopeKey);
  const stateFile = getStateFile(artifactDir);
  const prev = readHookState(stateFile);

  if (!cfg.enabled) {
    if (prev.enabled) {
      writeHookState(stateFile, { enabled: false, sig: '', checkpointSig: '', brainTier: '' });
      process.stdout.write(
        JSON.stringify({
          injectSteps: [
            {
              systemMessage: {
                systemMessage: '[CROSS-ORCH: OFF] Cross-Agent Orchestrator disabled for this scope.',
              },
            },
          ],
          terminationBehavior: '',
        })
      );
      return;
    }
    process.stdout.write('{}');
    return;
  }

  const { checkpointSig, brainTier, brainNotice } = inspectTranscriptSignals(artifactDir);
  const pool = loadPool(scopeKey, { cwd: workspace, conversationId });
  const poolMarkdown = formatPoolMarkdown(pool, cfg);
  const stablePoolSig = [...(pool.workers || [])]
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    .map((worker) => `${worker.id}:${worker.sessionId || ''}:${computeWorkerStatus(worker, cfg).status}`)
    .join(';');
  const sig = [
    cfg.strictBrain,
    cfg.defaultAgent,
    cfg.defaultModel,
    cfg.defaultPermission,
    cfg.maxActiveWorkers,
    stablePoolSig,
  ].join('|');

  const prevBrainTier = prev.brainTier || '';
  const brainChanged = brainTier !== prevBrainTier;
  const compactResync = Boolean(
    prev.enabled && checkpointSig && checkpointSig !== (prev.checkpointSig || ''),
  );
  const needsFullRules = !prev.enabled || prev.sig !== sig || compactResync;

  if (!needsFullRules) {
    if (brainChanged) {
      writeHookState(stateFile, { enabled: true, sig, checkpointSig, brainTier });
      if (brainNotice) {
        process.stdout.write(
          JSON.stringify({
            injectSteps: [{ systemMessage: { systemMessage: brainNotice } }],
            terminationBehavior: '',
          })
        );
        return;
      }
    }
    process.stdout.write('{}');
    return;
  }

  const rules = buildBrainProtocol({
    hostName: 'Antigravity',
    config: cfg,
    poolMarkdown,
  });
  let injectedText = compactResync
    ? `[CROSS-ORCH: COMPACT RESYNC]\n\n${rules}`
    : rules;
  if (brainNotice && (!prev.enabled || compactResync || brainChanged)) {
    injectedText += `\n\n${brainNotice}`;
  }

  writeHookState(stateFile, { enabled: true, sig, checkpointSig, brainTier });
  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: injectedText,
          },
        },
      ],
      terminationBehavior: '',
    })
  );
}

main().catch(() => {
  process.stdout.write('{}');
});
