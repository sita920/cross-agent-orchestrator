import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Reject leading `-` and ASCII control characters in CLI option values such as model/sessionId.
 */
export function assertSafeArgValue(value, label = 'argument') {
  const str = String(value ?? '').trim();
  if (!str) return '';
  if (str.startsWith('-')) {
    throw new Error(`Invalid ${label}: leading "-" is not allowed`);
  }
  if (/[\x00-\x1f\x7f]/.test(str)) {
    throw new Error(`Invalid ${label}: control characters are not allowed`);
  }
  return str;
}

function findCmdOnPath(cmdName) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(';').map((s) => s.trim()).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, /\.cmd$/i.test(cmdName) ? cmdName : `${cmdName}.cmd`);
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

/**
 * Resolve Windows `.cmd` npm shims directly to node + underlying `.js` script so `shell: false` works.
 */
export function resolveWindowsCmdShim(cmdOrPath) {
  const target = String(cmdOrPath || '').trim();
  if (!target) return { command: target, baseArgs: [] };
  if (process.platform !== 'win32') return { command: target, baseArgs: [] };

  let cmdPath = '';
  if (/[\\/]/.test(target)) {
    if (/\.cmd$/i.test(target) && existsSync(target)) cmdPath = target;
    else if (existsSync(`${target}.cmd`)) cmdPath = `${target}.cmd`;
  } else {
    cmdPath = findCmdOnPath(target);
  }

  if (!cmdPath) return { command: target, baseArgs: [] };
  try {
    const cmdDir = dirname(cmdPath);
    const body = readFileSync(cmdPath, 'utf8');
    const match = body.match(/%dp0%\\([^"'\r\n]+?\.(?:m?js|cjs))/i) || body.match(/%~dp0([^"'\r\n]+?\.(?:m?js|cjs))/i);
    if (match) {
      const rel = match[1].replace(/^[\\/]+/, '');
      const jsPath = join(cmdDir, rel);
      if (existsSync(jsPath)) {
        const localNode = join(cmdDir, 'node.exe');
        return { command: existsSync(localNode) ? localNode : process.execPath, baseArgs: [jsPath] };
      }
    }
  } catch {
    // fall back to original target
  }
  return { command: target, baseArgs: [] };
}

function parseJsonLines(stdout) {
  const events = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Ignore non-JSON output lines.
    }
  }
  return events;
}

function appendStderrTail(errors, stderr, exitCode) {
  const trimmed = String(stderr || '').trim();
  if (exitCode !== 0 && trimmed) {
    const tail = trimmed.split(/\r?\n/).slice(-3).join(' | ').slice(-300);
    if (tail && !errors.some((entry) => entry.includes(tail))) errors.push(tail);
  }
}

function sumUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const total = Number(usage.total_tokens ?? usage.totalTokens);
  if (Number.isFinite(total) && total > 0) return total;
  return (
    (Number(usage.input_tokens ?? usage.inputTokens) || 0) +
    (Number(usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? usage.cached_input_tokens) || 0) +
    (Number(usage.cache_creation_input_tokens ?? usage.cacheWriteTokens) || 0) +
    (Number(usage.output_tokens ?? usage.outputTokens) || 0)
  );
}

export const claudeAdapter = {
  name: 'claude',
  defaultContextWindow: 200000,
  resolveExecutable() {
    return resolveWindowsCmdShim(String(process.env.CLAUDE_BIN || '').trim() || 'claude');
  },
  buildInvocation({ prompt, mode = 'exec', model = '', permission = 'workspace-write', sessionId = '' } = {}) {
    const safeSession = assertSafeArgValue(sessionId, 'sessionId');
    const safeModel = assertSafeArgValue(model, 'model');
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (safeSession) args.push('--resume', safeSession);
    if (safeModel) args.push('--model', safeModel);
    if (mode === 'research' || permission === 'read-only') {
      args.push('--permission-mode', 'plan');
    } else if (permission === 'danger-full-access') {
      args.push('--dangerously-skip-permissions');
    } else {
      args.push('--permission-mode', 'acceptEdits');
    }
    return {
      args,
      env: { ...process.env },
      stdinText: `${String(prompt ?? '')}\n`,
      tempFiles: [],
    };
  },
  parseOutput(stdout = '', stderr = '', exitCode = 0) {
    let sessionId = '';
    let resultText = '';
    let actualModel = '';
    let contextTokens = 0;
    let usage = null;
    let steps = 0;
    const chunks = [];
    const errors = [];

    for (const event of parseJsonLines(stdout)) {
      if (!sessionId && typeof (event.session_id || event.sessionId) === 'string') {
        sessionId = event.session_id || event.sessionId;
      }
      if (typeof event.model === 'string' && event.model) actualModel = event.model;
      if (typeof event.message?.model === 'string' && event.message.model) actualModel = event.message.model;

      const eventUsage = event.usage || event.message?.usage;
      if (eventUsage && typeof eventUsage === 'object') {
        usage = eventUsage;
        contextTokens = sumUsageTokens(eventUsage) || contextTokens;
      }

      if (event.type === 'assistant') {
        steps += 1;
        const content = event.message?.content ?? event.content;
        if (typeof content === 'string') {
          chunks.push(content);
        } else if (Array.isArray(content)) {
          for (const part of content) {
            if (part?.type === 'text' && typeof part.text === 'string') chunks.push(part.text);
          }
        }
      } else if (event.type === 'result') {
        if (event.is_error) {
          errors.push(String(event.result || event.error || 'claude error'));
        } else if (typeof event.result === 'string') {
          resultText = event.result;
        }
      } else if (event.type === 'error') {
        errors.push(String(event.error?.message || event.message || JSON.stringify(event)));
      }
    }

    appendStderrTail(errors, stderr, exitCode);
    return {
      sessionId,
      text: resultText || chunks.join(''),
      errors,
      turn: 1,
      steps,
      actualModel,
      contextTokens,
      usage,
      exitCode,
    };
  },
};

export const codexAdapter = {
  name: 'codex',
  defaultContextWindow: 200000,
  resolveExecutable() {
    return resolveWindowsCmdShim(String(process.env.CODEX_BIN || '').trim() || 'codex');
  },
  buildInvocation({ prompt, mode = 'exec', model = '', permission = 'workspace-write', sessionId = '' } = {}) {
    const safeSession = assertSafeArgValue(sessionId, 'sessionId');
    const safeModel = assertSafeArgValue(model, 'model');
    const sandbox = mode === 'research' ? 'read-only' : (permission || 'workspace-write');
    const args = ['exec', '--json', '--sandbox', sandbox];
    if (safeModel) args.push('-m', safeModel);
    if (safeSession) args.push('resume', safeSession);
    args.push('-');
    return {
      args,
      env: { ...process.env },
      stdinText: `${String(prompt ?? '')}\n`,
      tempFiles: [],
    };
  },
  parseOutput(stdout = '', stderr = '', exitCode = 0) {
    let sessionId = '';
    let actualModel = '';
    let contextTokens = 0;
    let usage = null;
    let steps = 0;
    const messages = [];
    const errors = [];

    for (const event of parseJsonLines(stdout)) {
      if (!sessionId && typeof (event.thread_id || event.session_id || event.sessionId) === 'string') {
        sessionId = event.thread_id || event.session_id || event.sessionId;
      }
      if (typeof event.model === 'string' && event.model) actualModel = event.model;
      if (event.usage && typeof event.usage === 'object') {
        usage = event.usage;
        contextTokens = sumUsageTokens(event.usage) || contextTokens;
      }
      if (event.type === 'item.completed' && event.item) {
        steps += 1;
        if (event.item.type === 'agent_message' && typeof event.item.text === 'string') {
          messages.push(event.item.text);
        }
      } else if (event.type === 'agent_message' && typeof event.text === 'string') {
        messages.push(event.text);
      } else if (event.type === 'error' || event.type === 'turn.failed') {
        errors.push(String(event.error?.message || event.message || JSON.stringify(event)));
      }
    }

    appendStderrTail(errors, stderr, exitCode);
    return {
      sessionId,
      text: messages.join('\n'),
      errors,
      turn: 1,
      steps,
      actualModel,
      contextTokens,
      usage,
      exitCode,
    };
  },
};

export const geminiAdapter = {
  name: 'gemini',
  defaultContextWindow: 1000000,
  resolveExecutable() {
    return resolveWindowsCmdShim(String(process.env.GEMINI_BIN || '').trim() || 'gemini');
  },
  buildInvocation({ prompt, mode = 'exec', model = '', permission = 'workspace-write', sessionId = '' } = {}) {
    const safeSession = assertSafeArgValue(sessionId, 'sessionId');
    const safeModel = assertSafeArgValue(model, 'model');
    const args = ['-p', '', '--output-format', 'stream-json'];
    if (safeSession) args.push('--resume', safeSession);
    if (safeModel) args.push('-m', safeModel);
    if (mode !== 'research' && permission === 'danger-full-access') {
      args.push('--approval-mode', 'yolo');
    } else if (mode !== 'research' && permission !== 'read-only') {
      args.push('--approval-mode', 'auto_edit');
    }
    return {
      args,
      env: { ...process.env },
      stdinText: `${String(prompt ?? '')}\n`,
      tempFiles: [],
    };
  },
  parseOutput(stdout = '', stderr = '', exitCode = 0) {
    let sessionId = '';
    let finalText = '';
    let actualModel = '';
    let contextTokens = 0;
    let usage = null;
    let steps = 0;
    const chunks = [];
    const errors = [];

    for (const event of parseJsonLines(stdout)) {
      if (!sessionId && typeof (event.session_id || event.sessionId) === 'string') {
        sessionId = event.session_id || event.sessionId;
      }
      if (typeof event.model === 'string' && event.model) actualModel = event.model;
      const eventUsage = event.usage || event.stats;
      if (eventUsage && typeof eventUsage === 'object') {
        usage = eventUsage;
        contextTokens = sumUsageTokens(eventUsage) || contextTokens;
      }
      if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') {
        steps += 1;
        chunks.push(event.content);
      } else if (event.type === 'text' && typeof event.text === 'string') {
        chunks.push(event.text);
      } else if (event.type === 'result' && typeof (event.response ?? event.text) === 'string') {
        finalText = event.response ?? event.text;
      } else if (event.type === 'error') {
        errors.push(String(event.error?.message || event.message || JSON.stringify(event)));
      }
    }

    appendStderrTail(errors, stderr, exitCode);
    return {
      sessionId,
      text: finalText || chunks.join(''),
      errors,
      turn: 1,
      steps,
      actualModel,
      contextTokens,
      usage,
      exitCode,
    };
  },
};

function substituteTokens(value, tokens) {
  return String(value).replace(/\{\{(prompt|sessionId|model|cwd|permission|mode)\}\}/g, (_, key) => tokens[key] ?? '');
}

export function createCustomAdapter(spec = {}, adapterName = 'custom') {
  const contextWindow = Number(spec.contextWindow);
  return {
    name: adapterName,
    defaultContextWindow: Number.isFinite(contextWindow) && contextWindow >= 1000 ? contextWindow : 200000,
    resolveExecutable() {
      const command = typeof spec.command === 'string' ? spec.command.trim() : '';
      if (!command) throw new Error(`Custom adapter "${adapterName}" has no command`);
      return resolveWindowsCmdShim(command);
    },
    buildInvocation({ prompt = '', cwd = process.cwd(), mode = 'exec', model = '', permission = 'workspace-write', sessionId = '' } = {}) {
      const effectivePermission = mode === 'research' ? 'read-only' : (permission || 'workspace-write');
      const safeSession = assertSafeArgValue(sessionId, 'sessionId');
      const effectiveModel = assertSafeArgValue(model || spec.defaultModel || '', 'model');
      const tokens = {
        prompt: String(prompt),
        sessionId: safeSession,
        model: effectiveModel,
        cwd: String(cwd),
        permission: String(effectivePermission),
        mode: String(mode),
      };
      const rawArgs = Array.isArray(spec.args) ? spec.args : [];
      const hasModelToken = rawArgs.some((arg) => String(arg).includes('{{model}}'));
      const hasPromptToken = rawArgs.some((arg) => String(arg).includes('{{prompt}}'));
      const args = rawArgs.map((arg) => substituteTokens(arg, tokens));

      if (sessionId && Array.isArray(spec.resumeArgs)) {
        for (const arg of spec.resumeArgs) args.push(substituteTokens(arg, tokens));
      }
      if (effectiveModel && spec.modelFlag && !hasModelToken) {
        args.push(String(spec.modelFlag), String(effectiveModel));
      }
      const usePromptArg = hasPromptToken || spec.stdinMode === 'arg';
      if (usePromptArg && !hasPromptToken) args.push(String(prompt));

      const env = { ...process.env };
      if (spec.env && typeof spec.env === 'object') {
        for (const [key, value] of Object.entries(spec.env)) {
          if (value !== undefined && value !== null) env[key] = substituteTokens(value, tokens);
        }
      }

      return {
        args,
        env,
        stdinText: usePromptArg ? '' : `${String(prompt)}\n`,
        tempFiles: [],
      };
    },
    parseOutput(stdout = '', stderr = '', exitCode = 0) {
      const events = parseJsonLines(stdout);
      const errors = [];
      appendStderrTail(errors, stderr, exitCode);
      if (events.length === 0) {
        return {
          sessionId: '',
          text: String(stdout || '').trim(),
          errors,
          turn: 1,
          steps: 1,
          actualModel: '',
          contextTokens: 0,
          usage: null,
          exitCode,
        };
      }

      let sessionId = '';
      let finalText = '';
      let actualModel = '';
      let contextTokens = 0;
      let usage = null;
      const chunks = [];
      for (const event of events) {
        if (!sessionId && typeof (event.sessionId || event.session_id || event.thread_id) === 'string') {
          sessionId = event.sessionId || event.session_id || event.thread_id;
        }
        if (typeof event.model === 'string' && event.model) actualModel = event.model;
        if (event.usage && typeof event.usage === 'object') {
          usage = event.usage;
          contextTokens = sumUsageTokens(event.usage) || contextTokens;
        }
        if (event.type === 'final' && typeof event.text === 'string') {
          finalText = event.text;
        } else if (event.type === 'result' && typeof event.result === 'string') {
          finalText = event.result;
        } else if (typeof (event.text ?? event.content) === 'string') {
          chunks.push(event.text ?? event.content);
        } else if (event.type === 'error') {
          errors.push(String(event.message || event.error?.message || JSON.stringify(event)));
        }
      }

      return {
        sessionId,
        text: finalText || chunks.join(''),
        errors,
        turn: 1,
        steps: events.length,
        actualModel,
        contextTokens,
        usage,
        exitCode,
      };
    },
  };
}
