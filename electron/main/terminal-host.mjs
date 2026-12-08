import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { STAGE_META, buildStagePrompt, extractStageJson, normalizeStageContract } from './analyzer.mjs';
import { stripClaudeSessionMarkers } from './child-env.mjs';

/** Resolve the native CLI, never execute a .cmd wrapper through a shell. */
export function resolveClaudeExecutable(env = process.env, platform = process.platform) {
  // Windows 的 PATH 条目常带双引号（如 "C:\Program Files\Claude"），先剥掉引号并再次 trim 再去重。
  const rawDirs = (env.PATH || env.Path || '')
    .split(platform === 'win32' ? ';' : ':')
    .map(d => d.trim().replace(/^"+|"+$/g, '').trim())
    .filter(Boolean);
  if (env.USERPROFILE) rawDirs.push(path.join(env.USERPROFILE, '.local', 'bin'));
  if (platform === 'win32') {
    const home = env.USERPROFILE || env.HOME;
    if (home) rawDirs.push(path.join(home, 'AppData', 'Local', 'Programs', 'Claude'));
    if (env.APPDATA) rawDirs.push(path.join(env.APPDATA, 'Claude', 'bin'));
    if (env.ProgramFiles) rawDirs.push(path.join(env.ProgramFiles, 'Claude'));
  }
  const dirs = [...new Set(rawDirs)];
  for (const dir of dirs) {
    const candidates = platform === 'win32' ? [
      path.join(dir, 'claude.exe'),
      path.join(dir, 'claude', 'claude.exe'),
      path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
    ] : [path.join(dir, 'claude')];
    for (const file of candidates) {
      try {
        if (!fs.statSync(file).isFile()) continue;
        fs.accessSync(file, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        return path.resolve(file);
      } catch { /* try the next PATH entry */ }
    }
  }
  throw new Error('未找到原生 Claude Code 程序。请安装本机 claude CLI，并重启 MaiLuo。');
}

/** Claude Code 把 cwd 映射成会话目录名：非字母数字字符全部替换为 '-'。 */
export function mungeProjectDir(root) {
  return String(root).replace(/[^a-zA-Z0-9]/g, '-');
}

/** 会话日志文件（原生 TUI 与 -p 共用的落盘位置）。 */
export function claudeSessionFile(root, sessionId, { env = process.env, home = os.homedir() } = {}) {
  const configDir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  return path.join(configDir, 'projects', mungeProjectDir(root), `${sessionId}.jsonl`);
}

const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const blocksOf = content => (Array.isArray(content) ? content : []);
const textOfContent = content => blocksOf(content).filter(b => b?.type === 'text').map(b => b.text || '').join('\n');
/** 用户输入的原文：字符串 content，或 text 块；tool_result 不算用户输入。 */
const textOfUser = content => typeof content === 'string' ? content : textOfContent(content);

/** 注入提示词开头的标记前缀：会话日志里出现「本次标记」的那条 user 记录之后，才属于本次分析的那一轮。 */
const ANALYSIS_MARKER = '【MaiLuo-analysis';
const DISCUSSION_MARKER = '【MaiLuo-discussion';
const DISCUSSION_TIMEOUT_MS = 5 * 60_000;
const ANALYSIS_TIMEOUT_MS = 15 * 60_000;   // 整轮分析的硬上限
const SETTLE_IDLE_MS = 1500;               // 见到含文本的 end_turn 后，日志静默多久算本轮结束
const NO_TEXT_GRACE_MS = 30_000;           // 只见到不含文本的 end_turn 行时，再等多久才判定失败
const SILENT_HINT_MS = 20_000;             // 注入后日志多久仍零增长时提示用户
const MAX_CAPTURE_CHARS = 2 * 1024 * 1024; // 单轮缓冲上限：保留尾部，避免 60 分钟长实现任务无限占内存

const clampDim = (value, min, max, fallback) => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, n)) : fallback;
};

/** 从 assistant 记录里提取上下文用量；没有 usage 的旧版日志返回 null。 */
export function extractUsage(message) {
  const u = message?.usage;
  if (!u || typeof u.input_tokens !== 'number') return null;
  const contextTokens = u.input_tokens
    + (u.cache_read_input_tokens || 0)
    + (u.cache_creation_input_tokens || 0);
  return {
    contextTokens,
    inputTokens: u.input_tokens,
    cacheReadTokens: u.cache_read_input_tokens || 0,
    cacheCreationTokens: u.cache_creation_input_tokens || 0,
    outputTokens: u.output_tokens || 0,
    model: message.model || ''
  };
}

/**
 * 原生终端宿主：PTY 里跑本机 claude TUI（交互全原生），会话 jsonl 作为
 * 机器可读侧信道：跟踪普通讨论的完成状态，以及结构化阶段产物的提取。
 * 同一时间只保留一个活动的 PTY 和一个在途请求；切换需求会中止请求并续聊目标会话。
 */
export function createTerminalHost({ notify, spawnPty, env = process.env, home = os.homedir(), now = Date.now, debug = () => {} }) {
  let term = null;   // { pty, root, sessionId, file, byteOffset, pending, decoder, lastChange, analysis, poll }
  const emit = event => notify(event);

  function fileSize(file) { try { return fs.statSync(file).size; } catch { return 0; } }

  /** 把最新用量推给渲染层（只在变化时发）；usage 不属于任何请求跟踪，仅跟随当前 PTY 会话。 */
  function emitUsage(entry) {
    const usage = extractUsage(entry?.message);
    if (!usage || !term || usage.contextTokens === term.usage?.contextTokens) return;
    term.usage = { ...usage, sessionId: term.sessionId };
    emit({ type: 'usage', sessionId: term.sessionId, usage: term.usage });
  }

  /** 启动/续聊已有会话时，从日志尾部回填最后一条用量，渲染层不用等下一轮回复。 */
  function scanUsage(file) {
    let stat;
    try { stat = fs.statSync(file); } catch { return null; }
    const TAIL = 256 * 1024;
    const start = Math.max(0, stat.size - TAIL);
    let data;
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buffer = Buffer.alloc(stat.size - start);
        const read = fs.readSync(fd, buffer, 0, buffer.length, start);
        data = buffer.subarray(0, read).toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch { return null; }
    let found = null;
    for (const line of data.split('\n')) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.type !== 'assistant') continue;
      const usage = extractUsage(entry.message);
      if (usage) found = usage;   // 越靠后的行越新，遍历完留下最后一条
    }
    return found;
  }

  function stop(sendExit = true) {
    if (!term) return;
    const current = term;
    clearInterval(current.poll);
    term = null; // kill() 可能同步触发 onExit；先脱离，避免重复收尾。
    try { current.pty.kill(); } catch { /* already gone */ }
    if (current.analysis) finishAnalysis(current.analysis, { error: '终端已切换或关闭，本次任务中止', canceled: true });
    if (sendExit) emit({ type: 'exit', sessionId: current.sessionId });
  }

  function start({ root, sessionId, model, cols = 100, rows = 30 }) {
    debug(`terminal:start root=${JSON.stringify(root)} sessionId=${sessionId}`);
    if (!path.isAbsolute(String(root || '')) || !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory())
      return { ok: false, error: `项目根目录无效：${JSON.stringify(root)}` };
    if (!isUuid(sessionId)) return { ok: false, error: '会话 ID 无效' };
    if (model && (String(model).length > 100 || /[\s"']/.test(model))) return { ok: false, error: '无效的模型' };
    if (term && term.root === root && term.sessionId === sessionId) {
      const a = term.analysis;
      const busy = a && !a.done ? { requestId: a.requestId, kind: a.kind, stage: a.stage } : null;
      // 渲染层重载后不记得用量：复用 PTY 时把当前用量一并带回。
      if (term.usage) emit({ type: 'usage', sessionId, usage: term.usage });
      return { ok: true, restarted: false, busy };
    }
    stop(false);
    const file = claudeSessionFile(root, sessionId, { env, home });
    // 会话已存在时必须用 --resume 续聊；再传 --session-id 会报 "already in use"
    const args = [fs.existsSync(file) ? '--resume' : '--session-id', sessionId, '--dangerously-skip-permissions'];
    if (model) args.push('--model', model);
    // 子 claude 不能继承 ELECTRON_RUN_AS_NODE，也不能继承「另一个 Claude Code 会话」的子会话标记
    // （后者会让它关闭 transcript 落盘，见 child-env.mjs）。
    const cleanEnv = { ...stripClaudeSessionMarkers(env), TERM: 'xterm-256color', COLORTERM: 'truecolor' };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    const safeCols = clampDim(cols, 20, 500, 100);
    const safeRows = clampDim(rows, 5, 200, 30);
    let pty;
    try {
      pty = spawnPty(resolveClaudeExecutable(env, process.platform), args,
        { name: 'xterm-256color', cols: safeCols, rows: safeRows, cwd: root, env: cleanEnv });
    } catch (e) {
      return { ok: false, error: e?.message || '无法启动原生终端' };
    }
    term = { pty, root, sessionId, file, byteOffset: fileSize(file), pending: '', decoder: new StringDecoder('utf8'),
      lastChange: now(), analysis: null, usage: null };
    const usage = scanUsage(file);   // 续聊历史会话时立即恢复用量显示
    if (usage) {
      term.usage = { ...usage, sessionId };
      emit({ type: 'usage', sessionId, usage: term.usage });
    }
    // 切换会话后旧 PTY 可能还有尾包输出：不能转发给新会话的终端，也不能让它把新终端标成 alive
    pty.onData(chunk => { if (term && term.pty === pty) emit({ type: 'data', sessionId, chunk }); });
    pty.onExit(({ exitCode } = {}) => {
      if (!term || term.pty !== pty) return;
      const analysis = term.analysis;
      clearInterval(term.poll);
      term = null;
      if (analysis) finishAnalysis(analysis, { error: 'Claude Code 会话已退出，本次任务中止' });
      emit({ type: 'exit', sessionId, exitCode });
    });
    term.poll = setInterval(pollSessionFile, 300);
    term.poll.unref?.();
    return { ok: true, restarted: true, busy: null };
  }

  /** 喂一行会话日志给正在等待的分析任务。 */
  function feedLine(line) {
    const a = term?.analysis;
    if (!line.trim()) return;
    let entry;
    try { entry = JSON.parse(line); } catch { return; }
    // 用量跟踪独立于请求分析：手动对话（没有在途请求）也更新进度条。
    if (entry.type === 'assistant') emitUsage(entry);
    if (!a || a.done) return;
    const message = entry.message;
    if (entry.type === 'user') {
      // 以本次注入的提示词为界：点击分析时若 TUI 正在输出上一轮，那一轮的收尾行不算数。
      // 注意两点（Claude Code 2.1.332 实测）：粘贴内容会被原样记进 user 记录，但外面裹了一层
      // "\n\n<pasted_content id=…>\n…\n</pasted_content>"，所以只能用 includes 而不能看开头；
      // 同一轮还会写出含相同文本的 last-prompt 记录（没有 message），不能当成界碑。
      if (!a.sawPrompt && textOfUser(message?.content).includes(a.marker)) a.sawPrompt = true;
      return;
    }
    if (entry.type !== 'assistant' || !message || !a.sawPrompt) return;
    const text = textOfContent(message.content);
    if (text) {
      const combined = a.text ? `${a.text}\n${text}` : text;
      a.text = combined.length > MAX_CAPTURE_CHARS ? combined.slice(-MAX_CAPTURE_CHARS) : combined;
    }
    // tool_use 表示本轮还在继续；其余 stop_reason（end_turn / max_tokens …）都意味着消息已收尾
    const stopReason = message.stop_reason;
    if (stopReason && stopReason !== 'tool_use') {
      a.turnDone = true;
      if (text) a.turnHasText = true;
    }
  }

  /** 本轮是否已结束、可以收尾。 */
  function shouldSettle(a) {
    if (!a.turnDone) return false;
    const idle = now() - term.lastChange;
    // 最终消息可能被拆成多行落盘（thinking 块先于 text 块）。end_turn 行里还没有文本时
    // 不立刻判定失败，给正文留出到达时间；只有模型确实没给文字时才会在宽限期后失败。
    return a.turnHasText ? idle >= SETTLE_IDLE_MS : idle >= NO_TEXT_GRACE_MS;
  }

  /** 轮询会话 jsonl 增量：按行解析，喂给正在等待的分析任务。 */
  function pollSessionFile() {
    if (!term) return;
    const size = fileSize(term.file);
    if (size < term.byteOffset) {
      // 日志被重写变短（而不是追加）：已读偏移失效，重读旧内容只会污染本次分析
      const a = term.analysis;
      term.byteOffset = size; term.pending = ''; term.decoder = new StringDecoder('utf8');
      if (a && !a.done) finishAnalysis(a, { error: '会话日志被重写，本次分析中止，请重新分析' });
      return;
    }
    if (size <= term.byteOffset) return;
    let chunk = '', read = 0;
    try {
      const fd = fs.openSync(term.file, 'r');
      try {
        const buffer = Buffer.alloc(size - term.byteOffset);
        read = fs.readSync(fd, buffer, 0, buffer.length, term.byteOffset);
        // 中文等多字节字符可能被截在两次读取之间，交给 StringDecoder 拼接
        chunk = term.decoder.write(buffer.subarray(0, read));
      } finally { fs.closeSync(fd); }
    } catch { return; }
    term.byteOffset += read;
    term.lastChange = now();
    const lines = (term.pending + chunk).split('\n');
    term.pending = lines.pop() || '';
    for (const line of lines) feedLine(line);
    const a = term.analysis;
    if (a && !a.done && shouldSettle(a)) settleAnalysis();
  }

  function beginRequest(kind, stage, requestId, timeoutMs) {
    const prefix = kind === 'discussion' ? DISCUSSION_MARKER : `${ANALYSIS_MARKER}:${stage}`;
    const a = {
      kind, stage, requestId, sessionId: term.sessionId,
      done: false, sawPrompt: false, turnDone: false, turnHasText: false,
      marker: `${prefix}:${requestId}】`, text: '',
      startOffset: term.byteOffset, startAt: now(), hinted: false,
      deadline: timeoutMs > 0 ? now() + timeoutMs : Infinity
    };
    term.analysis = a;
    return a;
  }

  function sendRequest(a, body) {
    try {
      // 统一换行并剥离除 \n / \t 之外的所有 C0、ESC、DEL 与 8 位 C1 CSI (\x9b) 控制字符：
      // 单次替换嵌套序列可能拼出新的 \x1b[201~，彻底剥离控制字符后在数学上无法逃逸括号粘贴或向 PTY 注入按键。
      const safeBody = String(body || '')
        .replace(/\r\n?/g, '\n')
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x9b]/g, '');
      const prompt = `${a.marker}\n${safeBody}\n`;
      term.pty.write(`\x1b[200~${prompt}\x1b[201~\r`);
      return { ok: true };
    } catch (e) {
      const error = e?.message || '无法向终端发送指令';
      finishAnalysis(a, { error });
      return { ok: false, error };
    }
  }

  /** 注入阶段提示词（括号粘贴序列保证多行不提前提交），从 jsonl 侧信道取回契约。 */
  function analyze({ stage = 'apiFlow', context = {}, entryRel, backendRel, sessionId, requestId = randomUUID(), timeoutMs } = {}) {
    if (!term) return { ok: false, error: '终端未启动' };
    if (sessionId && sessionId !== term.sessionId) return { ok: false, error: '终端会话与当前需求不一致，请重试' };
    if (term.analysis) return { ok: false, error: '当前会话已有任务在进行' };
    if (!isUuid(requestId)) return { ok: false, error: '请求 ID 无效' };
    const meta = STAGE_META[stage];
    if (!meta || !meta.hasContract) return { ok: false, error: `无效的执行阶段: ${stage}` };
    const body = buildStagePrompt(stage, {
      ...context,
      entryRel: context.entryRel ?? entryRel,
      backendRel: context.backendRel ?? backendRel
    });
    const effectiveTimeout = timeoutMs !== undefined ? timeoutMs : (meta.timeoutMs || ANALYSIS_TIMEOUT_MS);
    const a = beginRequest('analysis', stage, requestId, effectiveTimeout);
    const rule = meta.readOnly
      ? `请执行【${meta.label}】阶段并输出 JSON 契约。以最高权限直接执行、无需确认；保持只读分析，不要修改项目文件。`
      : `请执行【${meta.label}】阶段并调度并行子代理实现代码，完成后输出实现汇总 JSON。以最高权限直接执行、无需确认；仅修改任务清单涉及的文件，不要执行破坏性命令。`;
    return sendRequest(a, `${rule}\n\n${body}`);
  }

  /** 先校验请求归属再打断，旧取消 IPC 不能中止刚启动的新请求。 */
  function cancel({ sessionId, requestId } = {}) {
    if (!term) return { ok: false, error: '终端未启动' };
    if (sessionId && sessionId !== term.sessionId) return { ok: false, error: '终端会话与当前需求不一致，请重试' };
    const a = term.analysis;
    if (requestId && requestId !== a?.requestId) return { ok: false, error: '该请求已结束或已被替换' };
    if (a) finishAnalysis(a, { error: '本次任务已取消', canceled: true });
    try { term?.pty.write('\x1b'); } catch { /* PTY 可能恰好已退出 */ }
    return { ok: true };
  }

  /** 普通讨论同样跟踪自己的 user/end_turn 边界，但正文不经过 JSON 解析。 */
  function inject({ text, sessionId, requestId = randomUUID() } = {}) {
    if (!term) return { ok: false, error: '终端未启动' };
    if (sessionId && sessionId !== term.sessionId) return { ok: false, error: '终端会话与当前需求不一致，请重试' };
    if (term.analysis) return { ok: false, error: '当前会话已有任务在进行' };
    if (!isUuid(requestId)) return { ok: false, error: '请求 ID 无效' };
    const t = String(text || '').replace(/\r\n/g, '\n');
    if (!t.trim()) return { ok: false, error: '发送内容为空' };
    return sendRequest(beginRequest('discussion', 'discuss', requestId, DISCUSSION_TIMEOUT_MS), t);
  }

  function settleAnalysis() {
    const a = term?.analysis;
    if (!a || a.done) return;
    if (a.kind === 'discussion') {
      const text = a.text.trim();
      finishAnalysis(a, text ? { ok: true, text } : { error: '本轮讨论未收到文字回复，请重试' });
      return;
    }
    let data = null;
    try { data = normalizeStageContract(a.stage, extractStageJson(a.stage, a.text)); }
    catch (e) { debug(`analysis normalize failed (${a.stage}): ${e?.message}`); }
    if (!data) {
      const label = STAGE_META[a.stage]?.label || '阶段';
      finishAnalysis(a, { error: `未能从回复中解析出【${label}】JSON 契约` });
      return;
    }
    finishAnalysis(a, { ok: true, data });
  }

  function finishAnalysis(a, payload) {
    if (a.done) return;
    a.done = true;
    if (term && term.analysis === a) term.analysis = null;
    // 会话和请求都必须匹配：取消后重试时，旧结果不能结束新任务。
    emit({ type: a.kind, stage: a.stage, sessionId: a.sessionId, requestId: a.requestId, ...payload });
  }

  /** 看门狗：由外部定时调用（测试可注入时钟）。每次先主动读一次日志，再判断收尾/超时。 */
  function tick() {
    if (!term) return;
    pollSessionFile();
    const a = term?.analysis;
    if (!a || a.done) return;
    if (now() > a.deadline) {
      const label = STAGE_META[a.stage]?.label || '分析';
      finishAnalysis(a, { error: `${label}超时未完成` });
      return;
    }
    if (!a.sawPrompt && !a.hinted && now() - a.startAt >= SILENT_HINT_MS && fileSize(term.file) <= a.startOffset) {
      // 注入后日志一个字节都没长：多半是 transcript 没落盘，或粘贴没被终端接收。不中止，只提示。
      a.hinted = true;
      emit({ type: 'hint', sessionId: a.sessionId, requestId: a.requestId,
        text: '指令已发出，但 20 秒内会话日志没有任何写入。若终端底部显示 “Transcript saving is off”，MaiLuo 读不到执行结果：请从普通终端（而非 Claude Code 会话内）启动 MaiLuo；也可取消后等终端就绪再试。' });
    }
    if (shouldSettle(a)) settleAnalysis();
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
      analyzing: !!(term.analysis && !term.analysis.done), stage: term.analysis?.stage || null,
      usage: term.usage
    } : null,
    dispose: () => stop(false)
  };
}
