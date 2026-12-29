import { spawn, execFile as nodeExecFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { sanitizeChildEnv } from '../electron/main/child-env.mjs';
import { normalizePiUsage, parsePiLine, resolvePiRuntime } from '../electron/main/agent-runtime.mjs';

const execFileAsync = promisify(nodeExecFile);

/**
 * pi 的内置工具名（小写）。旧契约层沿用的 Claude 风格名称在这里统一翻译，
 * 未知名称一律丢弃：把无效名传给 pi 的 -t/--tools 会让整次运行直接失败。
 */
const PI_TOOL_NAMES = new Set(['read', 'write', 'edit', 'bash', 'find', 'grep', 'ls', 'powershell']);
const TOOL_NAME_MAP = {
  Read: 'read', Write: 'write', Edit: 'edit', NotebookEdit: 'edit', MultiEdit: 'edit',
  Bash: 'bash', Glob: 'find', Grep: 'grep', Ls: 'ls', LS: 'ls',
};
const DEFAULT_READ_ONLY_ALLOWED_TOOLS = ['read', 'find', 'grep'];
const READ_ONLY_TOOLS = new Set([...DEFAULT_READ_ONLY_ALLOWED_TOOLS, 'ls']);
const DEFAULT_SCOPED_WRITE_TOOLS = ['read', 'edit', 'write', 'find', 'grep', 'ls'];
const MAX_STDERR_CHARS = 64 * 1024;

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const msg = reason instanceof Error ? reason.message : (typeof reason === 'string' && reason ? reason : 'Run aborted');
  const err = new Error(msg);
  err.name = 'AbortError';
  err.code = (reason && typeof reason === 'object' && reason.code) ? reason.code : 'ABORT_ERR';
  return err;
}

function piToolList(list) {
  if (!Array.isArray(list)) return [];
  const tools = new Set();
  for (const item of list) {
    const name = String(item ?? '').trim();
    if (PI_TOOL_NAMES.has(name)) tools.add(name);
    else if (Object.hasOwn(TOOL_NAME_MAP, name)) tools.add(TOOL_NAME_MAP[name]);
  }
  return [...tools];
}

/**
 * Pure translation from AgentRunSpec into exact native `pi` CLI arguments.
 * Prompts are always piped over stdin (never positional CLI args) to avoid OS argv length limits.
 * pi 没有与 Claude 的 --json-schema / --max-turns / --permission-mode 对应的参数：
 * 契约校验与修复环（Layer-2/3）仍然兜底输出格式，权限由工具白名单表达。
 */
export function buildPiCliArgs(spec = {}) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const args = ['--mode', 'json'];

  // Session persistence / resume
  const session = s.session && typeof s.session === 'object' ? s.session : null;
  if (session?.mode === 'ephemeral') {
    args.push('--no-session');
  } else if (session?.mode === 'resume') {
    const sid = String(session.providerSessionId ?? '').trim();
    if (!sid) {
      throw new Error('session.providerSessionId is required when session.mode is "resume"');
    }
    // --fork 不能与 --session 组合：分叉模式直接用 --fork 打开会话副本。
    args.push(session.fork ? '--fork' : '--session', sid);
  } else if (session?.mode === 'new' && session.providerSessionId) {
    args.push('--session-id', String(session.providerSessionId).trim());
  }

  // Hard tool policy enforcement
  if (s.toolPolicy !== undefined && s.toolPolicy !== null) {
    const policyObj = typeof s.toolPolicy === 'string' ? { mode: s.toolPolicy } : s.toolPolicy;
    const mode = policyObj?.mode ?? policyObj?.type;

    args.push('--no-extensions', '--no-mcp');
    if (s.isolated === true) {
      args.push('--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve');
    }
    if (mode === 'none') {
      args.push('--no-tools');
    } else if (mode === 'read-only' || mode === 'scoped-write') {
      const denied = new Set(piToolList(policyObj.disallowedTools));
      const requested = policyObj.allowedTools === undefined
        ? (mode === 'read-only' ? DEFAULT_READ_ONLY_ALLOWED_TOOLS : DEFAULT_SCOPED_WRITE_TOOLS)
        : piToolList(policyObj.allowedTools);
      const allowed = requested.filter(name => !denied.has(name) && (mode !== 'read-only' || READ_ONLY_TOOLS.has(name)));
      if (allowed.length) args.push('--tools', allowed.join(','));
      else args.push('--no-tools');
    } else {
      throw new Error(`Unsupported toolPolicy mode: ${String(mode)}`);
    }
  }

  if (typeof s.systemPrompt === 'string' && s.systemPrompt.length > 0) {
    args.push('--append-system-prompt', s.systemPrompt);
  }

  if (typeof s.model === 'string' && s.model.trim().length > 0) {
    args.push('--model', s.model.trim());
  }

  return args;
}

function extractToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(block => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object') {
          if (typeof block.text === 'string') return block.text;
          if (typeof block.content === 'string') return block.content;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    try { return JSON.stringify(content); } catch { return ''; }
  }
  return '';
}

/**
 * pi `--mode json` 事件流翻译器（有状态）。
 *
 * pi 的 stdout 每行一个 JSON 事件；关键的收口信号是 `agent_settled`：
 * 重试、恢复与排队工作都结束后才会出现，且取消/失败也可能以零退出码结束，
 * 所以不能只看进程退出码。本翻译器累积最终回复文本与用量，在 agent_settled
 * 上合成任务运行器需要的 `result` 事件；进程退出仍未收口时由调用方兜底。
 * 未知事件一律忽略，绝不对单个条目抛错。
 */
export function createPiEventTranslator() {
  let providerSessionId = null;
  let reply = null;
  let usage = null;
  let model = '';
  let streamedText = false;
  let settled = false;

  function finish(subtype, error) {
    if (settled) return null;
    settled = true;
    return {
      type: 'result',
      subtype,
      isError: subtype !== 'success',
      text: reply?.text ?? '',
      structuredOutput: null,
      providerSessionId,
      durationMs: null,
      numTurns: null,
      costUsd: usage?.costUsd ?? null,
      usage,
      errors: error ? [error] : undefined
    };
  }

  return {
    push(entry) {
      if (!entry || settled) return [];

      if (entry.type === 'session') {
        providerSessionId = entry.id || null;
        return [{
          type: 'run:started',
          providerSessionId,
          model: null,
          cwd: entry.cwd || null,
          tools: [],
          permissionMode: null
        }];
      }

      if (entry.type === 'message_update' && entry.assistantMessageEvent?.type === 'text_delta') {
        const text = entry.assistantMessageEvent.delta;
        if (typeof text !== 'string' || !text) return [];
        streamedText = true;
        return [{ type: 'agent:text_delta', text, partial: true }];
      }

      if (entry.type === 'message_end' && entry.message?.role === 'assistant') {
        const msg = entry.message;
        const events = [];
        const textBlocks = [];
        for (const block of Array.isArray(msg.content) ? msg.content : []) {
          if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
            textBlocks.push(block.text);
            if (!streamedText) events.push({ type: 'agent:text_delta', text: block.text, partial: false });
          } else if (block?.type === 'thinking') {
            const text = typeof block.thinking === 'string' ? block.thinking : block.text;
            if (typeof text === 'string' && text) events.push({ type: 'agent:thinking', text, partial: false });
          } else if (block?.type === 'toolCall') {
            events.push({
              type: 'agent:tool_start',
              toolUseId: block.id || null,
              toolName: block.name || '',
              input: block.arguments && typeof block.arguments === 'object' ? block.arguments : {},
              partial: false
            });
          }
        }
        streamedText = false;
        reply = { text: textBlocks.join('\n'), stopReason: msg.stopReason, errorMessage: msg.errorMessage };
        model = msg.model || model;
        const observedUsage = normalizePiUsage(msg.usage, model);
        if (observedUsage) {
          usage = observedUsage;
          events.push({ type: 'agent:usage', usage });
        }
        return events;
      }

      if (entry.type === 'tool_execution_end') {
        return [{
          type: 'agent:tool_end',
          toolUseId: entry.toolCallId || null,
          toolName: entry.toolName || '',
          isError: Boolean(entry.isError),
          output: extractToolResultText(entry.result)
        }];
      }

      if (entry.type === 'agent_settled') {
        if (entry.aborted === true || reply?.stopReason === 'aborted') return [finish('aborted', '运行被中止')];
        if (reply?.stopReason === 'stop' && reply.text.trim()) return [finish('success')];
        const error = reply?.errorMessage || `Pi 未返回完整回复（${reply?.stopReason || '无结束状态'}）`;
        return [finish('error', error)];
      }

      return [];
    },
    synthesizeResult: (reason) => finish('error', reason)
  };
}

function defaultSleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function isPidAlive(pid, killFn) {
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isWindowsNotFoundError(err) {
  if (!err) return false;
  const code = Number(err.code);
  if (code === 128) return true;
  const msg = `${err.message || ''} ${err.stderr || ''} ${err.stdout || ''}`.toLowerCase();
  return msg.includes('not found') || msg.includes('no running instance') || msg.includes('找不到');
}

async function waitForExit(pid, graceMs, killFn, sleepFn, pollIntervalMs = 50) {
  if (graceMs <= 0) return !isPidAlive(pid, killFn);
  const stepMs = Math.max(1, Math.floor(pollIntervalMs) || 50);
  let elapsed = 0;
  while (elapsed < graceMs) {
    if (!isPidAlive(pid, killFn)) return true;
    const wait = Math.min(stepMs, graceMs - elapsed);
    await sleepFn(wait);
    elapsed += wait;
  }
  return !isPidAlive(pid, killFn);
}

/**
 * Deterministic cross-platform process tree termination.
 * - win32: `taskkill /T /PID <pid>` followed by `/F /T /PID <pid>` fallback if still running or graceful fails.
 * - POSIX: SIGTERM to process group `-pid` (fallback `pid`), waiting `graceMs`, then SIGKILL to `-pid` (fallback `pid`).
 */
export async function killProcessTree(pid, platform = process.platform, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, forced: false, reason: 'invalid-pid' };
  }

  const graceMs = options.graceMs ?? 1500;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const execFileFn = options.execFile ?? ((file, args, opts) => execFileAsync(file, args, opts));
  const killFn = options.kill ?? process.kill.bind(process);
  const sleepFn = options.sleep ?? defaultSleep;
  const checkAlive = options.isAlive ?? (p => isPidAlive(p, killFn));

  if (platform === 'win32') {
    let needsForce = false;
    try {
      await execFileFn('taskkill', ['/T', '/PID', String(pid)], { windowsHide: true });
    } catch (err) {
      if (isWindowsNotFoundError(err)) {
        return { ok: true, forced: false, alreadyExited: true };
      }
      needsForce = true;
    }

    if (!needsForce) {
      const exited = await waitForExit(pid, graceMs, (p, sig) => {
        if (!checkAlive(p)) {
          const e = new Error('ESRCH');
          e.code = 'ESRCH';
          throw e;
        }
        return sig === 0 ? true : undefined;
      }, sleepFn, pollIntervalMs);
      if (exited) return { ok: true, forced: false };
      needsForce = true;
    }

    if (needsForce) {
      try {
        await execFileFn('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true });
      } catch (err) {
        if (isWindowsNotFoundError(err)) {
          return { ok: true, forced: true, alreadyExited: true };
        }
        return { ok: false, forced: true, error: err?.message || String(err) };
      }
      return { ok: true, forced: true };
    }
    return { ok: true, forced: false };
  }

  // POSIX process group termination (-pid) with direct pid fallback
  const sendPosixSignal = (sig) => {
    try {
      killFn(-pid, sig);
      return true;
    } catch (err) {
      if (err?.code === 'ESRCH' || err?.code === 'EPERM') {
        try {
          killFn(pid, sig);
          return true;
        } catch (innerErr) {
          if (innerErr?.code === 'ESRCH') return false;
          throw innerErr;
        }
      }
      throw err;
    }
  };

  let alive = false;
  try {
    alive = sendPosixSignal('SIGTERM');
  } catch (err) {
    return { ok: false, forced: false, error: err?.message || String(err) };
  }
  if (!alive) {
    return { ok: true, forced: false, alreadyExited: true };
  }

  const isPosixAlive = (p) => {
    // Poll the POSIX process group first so surviving child processes are not missed,
    // and fall back to checking the direct pid when the process is not a group leader.
    try {
      if (checkAlive(-p)) return true;
    } catch (err) {
      if (err?.code !== 'ESRCH' && err?.code !== 'EPERM') throw err;
    }
    return checkAlive(p);
  };
  const checkPosixKill = (p) => {
    if (!isPosixAlive(p)) {
      const e = new Error('ESRCH');
      e.code = 'ESRCH';
      throw e;
    }
  };

  const exited = await waitForExit(pid, graceMs, checkPosixKill, sleepFn, pollIntervalMs);
  if (exited) {
    return { ok: true, forced: false };
  }

  try {
    sendPosixSignal('SIGKILL');
  } catch (err) {
    return { ok: false, forced: true, error: err?.message || String(err) };
  }
  const killed = await waitForExit(pid, Math.min(graceMs, 500), checkPosixKill, sleepFn, pollIntervalMs);
  if (!killed) {
    return { ok: false, forced: true, error: 'Process group did not exit after SIGKILL' };
  }
  return { ok: true, forced: true };
}

function createAsyncQueue() {
  const items = [];
  let closed = false;
  let notify = null;

  function wake() {
    if (notify) {
      const resolve = notify;
      notify = null;
      resolve();
    }
  }

  return {
    push(item) {
      if (closed) return;
      items.push(item);
      wake();
    },
    close() {
      closed = true;
      wake();
    },
    async next() {
      while (items.length === 0 && !closed) {
        await new Promise(resolve => { notify = resolve; });
      }
      if (items.length > 0) {
        return { done: false, value: items.shift() };
      }
      return { done: true, value: undefined };
    }
  };
}

/**
 * Native pi CLI headless provider (`pi --mode json`).
 * Pipes `spec.userPrompt` to stdin and yields normalized `RunEvent` items.
 * pi 用 `agent_settled` 收口，取消/失败也可能以零退出码结束，所以结果由翻译器合成，
 * 进程正常退出后才交付最终结果。
 */
export function createPiCliProvider({
  spawnProcess = null,
  resolveRuntime = resolvePiRuntime,
  env = process.env,
  platform = process.platform,
  killTree = killProcessTree,
  execFile = null,
  healthTimeoutMs = 5000
} = {}) {
  const id = 'pi-cli';
  const doSpawn = typeof spawnProcess === 'function' ? spawnProcess : spawn;
  const doExecFile = execFile ?? execFileAsync;

  async function checkHealth() {
    let executable;
    try {
      const { command, prefix } = resolveRuntime(env, platform);
      executable = command;
      if (doSpawn !== spawn && !execFile) return { ok: true, id, executable };
      const { stdout } = await doExecFile(command, [...prefix, '--version'], {
        env: sanitizeChildEnv(env),
        timeout: healthTimeoutMs,
        windowsHide: true
      });
      return { ok: true, id, executable, version: String(stdout ?? '').trim() };
    } catch (err) {
      const failure = { ok: false, id, error: err?.message || String(err) };
      if (executable) failure.executable = executable;
      return failure;
    }
  }

  async function* execute(spec = {}, signal = undefined) {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    const runtime = resolveRuntime(env, platform);
    const args = [...runtime.prefix, ...buildPiCliArgs(spec)];
    const cleanEnv = sanitizeChildEnv(env, spec.env);
    const cwd = spec.cwd || process.cwd();
    const promptText = String(spec.userPrompt ?? '');
    const prompt = spec.jsonSchema
      ? `请按以下 JSON Schema 输出最终结果：\n${JSON.stringify(spec.jsonSchema)}\n\n${promptText}`
      : promptText;

    const child = doSpawn(runtime.command, args, {
      cwd,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: platform !== 'win32',
      windowsHide: true
    });

    const translator = createPiEventTranslator();
    const queue = createAsyncQueue();
    const decoder = new StringDecoder('utf8');
    let pendingStdout = '';
    let stderrBuf = '';
    let childExited = false;
    let exitCode = null;
    let exitSignal = null;
    let spawnError = null;
    let finalResult = null;

    const readStdout = (text) => {
      const lines = (pendingStdout + text).split('\n');
      pendingStdout = lines.pop();
      for (const line of lines) {
        for (const ev of translator.push(parsePiLine(line))) {
          if (ev.type === 'result') finalResult = ev;
          else queue.push(ev);
        }
      }
    };
    child.stdout?.on('data', (chunk) => readStdout(typeof chunk === 'string' ? chunk : decoder.write(chunk)));

    child.stderr?.on('data', (chunk) => {
      if (stderrBuf.length >= MAX_STDERR_CHARS) return;
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(0, MAX_STDERR_CHARS);
    });

    child.on('error', (err) => {
      spawnError = err;
      childExited = true;
      queue.close();
    });

    child.on('close', (code, sig) => {
      readStdout(decoder.end() + '\n');
      exitCode = code;
      exitSignal = sig;
      childExited = true;
      if (!finalResult && exitCode === 0) {
        finalResult = translator.synthesizeResult('Pi 进程已退出，但没有收到 agent_settled 收口事件');
      }
      queue.close();
    });

    let killPromise = null;
    const terminateChild = () => {
      if (childExited || killPromise) return killPromise;
      if (Number.isInteger(child.pid) && child.pid > 0) {
        killPromise = Promise.resolve()
          .then(() => killTree(child.pid, platform))
          .then((res) => {
            if (res && res.ok === false) {
              console.warn(`[agent-provider] failed to terminate pid ${child.pid}: ${res.error || 'unknown error'}`);
            }
            return res;
          })
          .catch((err) => {
            console.warn(`[agent-provider] terminate error for pid ${child.pid}: ${err?.message || String(err)}`);
            return { ok: false, forced: false, error: err?.message || String(err) };
          });
      } else {
        try { child.kill?.('SIGTERM'); } catch { /* ignore */ }
        killPromise = Promise.resolve(null);
      }
      return killPromise;
    };

    const onAbort = () => {
      terminateChild();
      queue.close();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    // The CLI may exit before reading stdin.
    child.stdin?.on('error', () => {});

    try {
      if (signal?.aborted) throw createAbortError(signal.reason);
      child.stdin?.end(prompt, 'utf8');

      while (true) {
        const step = await queue.next();
        if (step.done || signal?.aborted) break;
        yield step.value;
      }

      if (signal?.aborted) throw createAbortError(signal.reason);

      if (spawnError) {
        throw spawnError;
      }

      if (exitCode !== 0 && !finalResult?.isError) {
        const detail = stderrBuf.trim();
        const err = new Error(
          detail
            ? `Pi CLI exited with code ${exitCode}${exitSignal ? ` (${exitSignal})` : ''}: ${detail}`
            : `Pi CLI exited with code ${exitCode}${exitSignal ? ` (${exitSignal})` : ''}`
        );
        err.code = 'PROVIDER_EXIT_ERROR';
        err.exitCode = exitCode;
        err.exitSignal = exitSignal;
        err.stderr = detail;
        throw err;
      }
      if (finalResult) yield finalResult;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await terminateChild();
    }
  }

  return { id, checkHealth, execute };
}

/**
 * Deterministic provider for unit/integration tests and UI fixtures.
 * `handler` may be:
 * - an async or sync generator function `(spec, signal, callIndex) => AsyncIterable<RunEvent> | Iterable<RunEvent>`
 * - a function returning a string, a RunEvent array, or `{ text?, structuredOutput?, data?, usage?, providerSessionId?, isError?, errors?, events? }`
 * - an array of handlers/responses consumed in call order
 */
export function createMockProvider(handler, { id = 'mock', health = null } = {}) {
  let callIndex = 0;

  async function checkHealth() {
    if (typeof health === 'function') return await health();
    if (health && typeof health === 'object') return { id, ...health };
    return { ok: true, id };
  }

  async function* emitNormalizedValue(value, signal) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    if (value === undefined || value === null) return;

    if (typeof value === 'string') {
      yield { type: 'agent:text_delta', text: value };
      yield {
        type: 'result',
        subtype: 'success',
        isError: false,
        text: value,
        structuredOutput: null,
        providerSessionId: null,
        usage: null
      };
      return;
    }

    if (typeof value[Symbol.asyncIterator] === 'function' || typeof value[Symbol.iterator] === 'function') {
      for await (const item of value) {
        if (signal?.aborted) throw createAbortError(signal.reason);
        yield item;
      }
      return;
    }

    if (typeof value === 'object') {
      if (Array.isArray(value.events)) {
        yield* emitNormalizedValue(value.events, signal);
        return;
      }

      const structured = value.structuredOutput !== undefined
        ? value.structuredOutput
        : (value.data !== undefined ? value.data : null);
      const text = typeof value.text === 'string'
        ? value.text
        : (structured !== null ? JSON.stringify(structured) : '');

      if (value.providerSessionId || value.model) {
        yield {
          type: 'run:started',
          providerSessionId: value.providerSessionId || null,
          ...(value.model ? { model: value.model } : {})
        };
      }
      if (text.length > 0 && !value.isError) {
        yield { type: 'agent:text_delta', text };
      }
      if (value.usage) {
        yield { type: 'agent:usage', usage: value.usage };
      }
      yield {
        type: 'result',
        subtype: value.subtype || (value.isError ? 'error' : 'success'),
        isError: Boolean(value.isError),
        text,
        structuredOutput: structured,
        providerSessionId: value.providerSessionId || null,
        ...(value.model ? { model: value.model } : {}),
        ...(typeof value.costUsd === 'number' ? { costUsd: value.costUsd } : {}),
        usage: value.usage || null,
        errors: value.errors
      };
    }
  }

  async function* execute(spec = {}, signal = undefined) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    const idx = callIndex++;
    let target = handler;
    if (Array.isArray(handler)) {
      target = handler[Math.min(idx, handler.length - 1)];
    }

    const output = typeof target === 'function' ? await target(spec, signal, idx) : target;
    yield* emitNormalizedValue(output, signal);
  }

  return {
    id,
    checkHealth,
    execute
  };
}
