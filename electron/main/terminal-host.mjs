import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { STAGE_META, buildStagePrompt, extractStageJson, normalizeStageContract } from './analyzer.mjs';
import { sanitizeChildEnv } from './child-env.mjs';
import { buildPiTerminalArgs, findPiSessionFile, normalizePiUsage, parsePiLine, piSessionsDir, resolvePiRuntime } from './agent-runtime.mjs';

const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const PASTE_MODE = '\x1b[?2004h';
const POLL_MS = 300;
const DISCUSSION_TIMEOUT_MS = 5 * 60_000;
const ANALYSIS_TIMEOUT_MS = 15 * 60_000;
const SETTLE_IDLE_MS = 1500;
const NO_TEXT_GRACE_MS = 30_000;
const SILENT_HINT_MS = 20_000;
const MAX_REPLY_CHARS = 2 * 1024 * 1024;
const USAGE_TAIL_BYTES = 256 * 1024;

function clampDim(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, n)) : fallback;
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n');
}

function contextUsage(message) {
  if (message?.role !== 'assistant') return null;
  const usage = normalizePiUsage(message.usage, message.model);
  return usage?.contextTokens !== undefined ? usage : null;
}

function fileSize(file) {
  if (!file) return 0;
  try { return fs.statSync(file).size; } catch { return 0; }
}

function readSessionBytes(file, offset, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(length);
    const read = fs.readSync(fd, bytes, 0, length, offset);
    return bytes.subarray(0, read);
  } finally { fs.closeSync(fd); }
}

function latestUsage(file, size) {
  if (!size) return null;
  try {
    const length = Math.min(size, USAGE_TAIL_BYTES);
    const lines = readSessionBytes(file, size - length, length).toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const entry = parsePiLine(lines[i]);
      if (entry?.type !== 'message') continue;
      const usage = contextUsage(entry.message);
      if (usage) return usage;
    }
  } catch { /* 会话文件可能在读取前被移除 */ }
  return null;
}

/** 同时保留一个 Pi PTY 和一个 MaiLuo 请求，通过会话 JSONL 读取回复。 */
// 需求工作流仍共用一个终端。自由会话按 ID 独立运行，直到退出或被删除。
export function createTerminalHost(options) {
  const workflow = createSingleTerminal(options);
  const chats = new Map();

  function start(payload) {
    const { sessionId, freeChat } = payload;
    if (!freeChat) return workflow.start(payload);
    let host = chats.get(sessionId);
    if (!host) {
      host = createSingleTerminal({ ...options, notify(event) {
        if (event.type === 'exit' && chats.get(sessionId) === host) chats.delete(sessionId);
        options.notify(event);
      } });
      chats.set(sessionId, host);
    }
    const result = host.start(payload);
    if (!result.ok && !host.snapshot()) chats.delete(sessionId);
    return result;
  }

  function route(action, payload = {}) {
    const host = chats.get(payload.sessionId) || workflow;
    if (payload.sessionId && host.snapshot()?.sessionId !== payload.sessionId) {
      return { ok: false, error: '终端会话已切换或关闭' };
    }
    return host[action](payload);
  }

  return {
    ...workflow, start,
    write: payload => route('write', payload),
    resize: payload => route('resize', payload),
    stop: payload => route('stop', payload),
    dispose() {
      for (const chat of chats.values()) chat.dispose();
      chats.clear();
      workflow.dispose();
    }
  };
}

function createSingleTerminal({ notify, spawnPty, env = process.env, home = os.homedir(), now = Date.now, startupGraceMs = 500, debug = () => {} }) {
  let term = null;

  function emitUsage(current) {
    if (current.usage) notify({ type: 'usage', sessionId: current.sessionId, usage: current.usage });
  }

  function updateUsage(current, usage) {
    if (!usage) return;
    const next = { ...usage, sessionId: current.sessionId };
    const previous = current.usage;
    if (previous && Object.keys(previous).length === Object.keys(next).length &&
        Object.keys(next).every(key => previous[key] === next[key])) return;
    current.usage = next;
    emitUsage(current);
  }

  function finishRequest(current, result) {
    const request = current.request;
    if (!request) return;
    current.request = null;
    notify({ type: request.kind, stage: request.stage, sessionId: current.sessionId, requestId: request.id, ...result });
  }

  function detachTerminal(current) {
    clearInterval(current.poll);
    term = null;
  }

  function stop(sendExit = true) {
    if (!term) return;
    const current = term;
    detachTerminal(current); // kill() 可能同步触发 onExit。
    try { current.pty.kill(); } catch { /* already gone */ }
    finishRequest(current, { error: '终端已切换或关闭，本次任务中止', canceled: true });
    if (sendExit) notify({ type: 'exit', sessionId: current.sessionId });
  }

  function start({ root, sessionId, model, cols, rows }) {
    debug(`terminal:start root=${JSON.stringify(root)} sessionId=${sessionId}`);
    if (typeof root !== 'string' || !path.isAbsolute(root) || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      return { ok: false, error: `项目根目录无效：${JSON.stringify(root)}` };
    }
    if (!isUuid(sessionId)) return { ok: false, error: '会话 ID 无效' };
    if (model && (String(model).length > 100 || /[\s"']/.test(model))) return { ok: false, error: '无效的模型' };
    if (term?.root === root && term.sessionId === sessionId) {
      const request = term.request;
      const busy = request ? { requestId: request.id, kind: request.kind, stage: request.stage } : null;
      emitUsage(term); // 渲染层重载时回填当前用量。
      return { ok: true, restarted: false, busy };
    }

    stop(false);
    let pty;
    try {
      const { command, prefix } = resolvePiRuntime(env);
      pty = spawnPty(command, [...prefix, ...buildPiTerminalArgs(sessionId, model)], {
        name: 'xterm-256color',
        cols: clampDim(cols, 20, 500, 100),
        rows: clampDim(rows, 5, 200, 30),
        cwd: root,
        env: sanitizeChildEnv(env, { TERM: 'xterm-256color', COLORTERM: 'truecolor' })
      });
    } catch (e) {
      return { ok: false, error: e?.message || '无法启动原生终端' };
    }

    const sessionDir = piSessionsDir(root, env, home);
    const file = findPiSessionFile(root, sessionId, { dir: sessionDir });
    const current = {
      pty, root, sessionId, sessionDir, file, byteOffset: fileSize(file),
      pendingLine: '', decoder: new StringDecoder('utf8'), lastChange: now(),
      request: null, usage: null, readyAt: Infinity, startupTail: ''
    };
    term = current;
    updateUsage(current, latestUsage(file, current.byteOffset));

    pty.onData(chunk => {
      if (term !== current) return;
      // ConPTY 的首段输出可能早于 Pi 输入框。检测粘贴模式后再发送排队请求。
      if (current.readyAt === Infinity) {
        const data = current.startupTail + chunk;
        if (data.includes(PASTE_MODE)) {
          current.readyAt = now() + startupGraceMs;
          current.startupTail = '';
        } else current.startupTail = data.slice(1 - PASTE_MODE.length);
      }
      notify({ type: 'data', sessionId, chunk });
    });
    pty.onExit(({ exitCode } = {}) => {
      if (term !== current) return;
      detachTerminal(current);
      finishRequest(current, { error: 'Pi 会话已退出，本次任务中止' });
      notify({ type: 'exit', sessionId, exitCode });
    });
    if (term === current) {
      current.poll = setInterval(tick, POLL_MS);
      current.poll.unref?.();
    }
    return { ok: true, restarted: true, busy: null };
  }

  function settleRequest(current) {
    const { kind, stage, reply } = current.request;
    if (reply.error) return finishRequest(current, { error: reply.error, canceled: reply.canceled });
    if (kind === 'discussion') {
      const text = reply.text.trim();
      return finishRequest(current, text ? { ok: true, text } : { error: '本轮讨论未收到文字回复，请重试' });
    }
    let data;
    try { data = normalizeStageContract(stage, extractStageJson(stage, reply.text)); }
    catch (e) { debug(`analysis normalize failed (${stage}): ${e?.message}`); }
    const label = STAGE_META[stage]?.label || '阶段';
    return finishRequest(current, data ? { ok: true, data } : { error: `未能从回复中解析出【${label}】JSON 契约` });
  }

  function feedLine(current, line) {
    const entry = parsePiLine(line);
    if (entry?.type === 'context_edit' && entry.replacement === null) {
      // Pi 在重试前将失败的 assistant 条目标记为省略。
      const reply = current.request?.reply;
      if (reply?.entryId && reply.entryId === entry.targetId) reply.omitted = true;
      return;
    }
    if (entry?.type !== 'message') return;
    const message = entry.message;
    const role = message?.role;
    if (role === 'assistant') updateUsage(current, contextUsage(message));
    const request = current.request;
    if (!request || request.pendingBody !== null) return;
    if (role === 'user') {
      // 只有当前请求的用户消息能开启本轮。手动发送的新一轮会结束跟踪。
      if (!request.sawPrompt) request.sawPrompt = messageText(message.content).includes(request.marker);
      else if (request.reply && !request.reply.omitted) settleRequest(current);
      else finishRequest(current, { error: 'Pi 会话已进入下一轮，本次回复未完成' });
      return;
    }
    if (role !== 'assistant' || !request.sawPrompt) return;
    const reason = message.stopReason;
    request.reply = null;
    if (!reason || reason === 'toolUse' || reason === 'pending') return;
    request.reply = reason === 'stop'
      ? { entryId: entry.id, text: messageText(message.content).slice(-MAX_REPLY_CHARS) }
      : { entryId: entry.id, error: message.errorMessage || `Pi 未完成回复（${reason}）`, canceled: reason === 'aborted' };
  }

  function readSessionUpdates(current) {
    // 新会话可能在收到第一条回复后才落盘。
    current.file ??= findPiSessionFile(current.root, current.sessionId, { dir: current.sessionDir });
    const size = fileSize(current.file);
    if (size < current.byteOffset) {
      current.byteOffset = size;
      current.pendingLine = '';
      current.decoder = new StringDecoder('utf8');
      finishRequest(current, { error: '会话日志被重写，本次分析中止，请重新分析' });
      return;
    }
    if (size === current.byteOffset) return;
    let bytes;
    try { bytes = readSessionBytes(current.file, current.byteOffset, size - current.byteOffset); }
    catch { return; }
    if (!bytes.length) return;
    current.byteOffset += bytes.length;
    current.lastChange = now();
    // StringDecoder 保留跨读取边界的 UTF-8 字节。
    const lines = (current.pendingLine + current.decoder.write(bytes)).split('\n');
    current.pendingLine = lines.pop();
    for (const line of lines) feedLine(current, line);
  }

  function sendRequest(current) {
    const request = current.request;
    // 保留换行和制表符，剥离可作为 PTY 按键解释的控制字符。
    const body = request.pendingBody.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x9b]/g, '');
    request.pendingBody = null;
    request.startAt = now();
    request.startOffset = current.byteOffset;
    try {
      current.pty.write(`\x1b[200~${request.marker}\n${body}\n\x1b[201~\r`);
      return { ok: true };
    } catch (e) {
      const error = e?.message || '无法向终端发送指令';
      finishRequest(current, { error });
      return { ok: false, error };
    }
  }

  function beginRequest(kind, stage, id, timeoutMs, body) {
    const startAt = now();
    const marker = kind === 'discussion' ? `【MaiLuo-discussion:${id}】` : `【MaiLuo-analysis:${stage}:${id}】`;
    term.request = {
      kind, stage, id, marker, startAt, pendingBody: body, sawPrompt: false, reply: null, hinted: false,
      deadline: timeoutMs > 0 ? startAt + timeoutMs : Infinity
    };
    return startAt >= term.readyAt ? sendRequest(term) : { ok: true };
  }

  function sessionError(sessionId) {
    if (!term) return '终端未启动';
    if (sessionId && sessionId !== term.sessionId) return '终端会话与当前需求不一致，请重试';
    return null;
  }

  function requestError(sessionId, requestId) {
    const error = sessionError(sessionId);
    if (error) return error;
    if (term.request) return '当前会话已有任务在进行';
    return isUuid(requestId) ? null : '请求 ID 无效';
  }

  function analyze({ stage = 'apiFlow', context = {}, entryRel, backendRel, sessionId, requestId = randomUUID(), timeoutMs } = {}) {
    const error = requestError(sessionId, requestId);
    if (error) return { ok: false, error };
    const meta = STAGE_META[stage];
    if (!meta?.hasContract) return { ok: false, error: `无效的执行阶段: ${stage}` };
    const body = buildStagePrompt(stage, {
      ...context,
      entryRel: context.entryRel ?? entryRel,
      backendRel: context.backendRel ?? backendRel
    });
    const rule = meta.readOnly
      ? `请执行【${meta.label}】阶段并输出 JSON 契约。保持只读分析，不要修改项目文件。`
      : `请执行【${meta.label}】阶段并按依赖顺序实现代码，完成后输出实现汇总 JSON。仅修改任务清单涉及的文件，不要执行破坏性命令。`;
    const effectiveTimeout = timeoutMs !== undefined ? timeoutMs : (meta.timeoutMs || ANALYSIS_TIMEOUT_MS);
    return beginRequest('analysis', stage, requestId, effectiveTimeout, `${rule}\n\n${body}`);
  }

  function inject({ text, sessionId, requestId = randomUUID() } = {}) {
    const error = requestError(sessionId, requestId);
    if (error) return { ok: false, error };
    const body = String(text || '');
    if (!body.trim()) return { ok: false, error: '发送内容为空' };
    return beginRequest('discussion', 'discuss', requestId, DISCUSSION_TIMEOUT_MS, body);
  }

  function cancel({ sessionId, requestId } = {}) {
    const error = sessionError(sessionId);
    if (error) return { ok: false, error };
    const current = term;
    const request = current.request;
    if (requestId && requestId !== request?.id) return { ok: false, error: '该请求已结束或已被替换' };
    finishRequest(current, { error: '本次任务已取消', canceled: true });
    if (!request || request.pendingBody === null) {
      try { current.pty.write('\x1b'); } catch { /* PTY 可能恰好已退出 */ }
    }
    return { ok: true };
  }

  function tick() {
    const current = term;
    if (!current) return;
    readSessionUpdates(current);
    const request = current.request;
    if (!request || term !== current) return;
    const time = now();
    const reply = request.reply;
    if (time > request.deadline) {
      const label = STAGE_META[request.stage]?.label || '分析';
      finishRequest(current, { error: reply?.error || `${label}超时未完成` });
      return;
    }
    if (request.pendingBody !== null) {
      if (time >= current.readyAt) sendRequest(current);
      else if (time - request.startAt >= SILENT_HINT_MS) {
        finishRequest(current, { error: 'Pi 终端尚未就绪，请在终端完成启动设置后重试' });
      }
      return;
    }
    if (reply && !reply.omitted) {
      const idleMs = reply.text || reply.error ? SETTLE_IDLE_MS : NO_TEXT_GRACE_MS;
      if (time - current.lastChange >= idleMs) settleRequest(current);
    } else if (!request.sawPrompt && !request.hinted && time - request.startAt >= SILENT_HINT_MS && current.byteOffset <= request.startOffset) {
      request.hinted = true;
      notify({ type: 'hint', sessionId: current.sessionId, requestId: request.id,
        text: '指令已发出，但 20 秒内会话日志没有任何写入。请查看 Pi 终端中的提示，完成启动设置后重试。' });
    }
  }

  return {
    start, stop: () => stop(),
    write: ({ data } = {}) => {
      if (!term) return { ok: false, error: '终端未启动' };
      if (typeof data !== 'string' || !data) return { ok: false, error: '无效输入' };
      try { term.pty.write(data); return { ok: true }; }
      catch (e) { return { ok: false, error: e?.message || '终端写入失败' }; }
    },
    resize: ({ cols, rows } = {}) => {
      if (!term) return { ok: false };
      const safeCols = clampDim(cols, 2, 500, 0);
      const safeRows = clampDim(rows, 2, 200, 0);
      if (!safeCols || !safeRows) return { ok: false, error: '终端尺寸无效' };
      try { term.pty.resize(safeCols, safeRows); } catch { /* gone */ }
      return { ok: true };
    },
    analyze, cancel, inject, tick,
    snapshot: () => term ? {
      root: term.root, sessionId: term.sessionId, alive: true,
      analyzing: !!term.request, stage: term.request?.stage || null, usage: term.usage
    } : null,
    dispose: () => stop(false)
  };
}
