import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NOT_FOUND_HINT = '未找到 pi 程序。请先安装本机 pi CLI（npm i -g @earendil-works/pi-coding-agent）并重启 MaiLuo。';

/** PATH 拆分时剥掉 Windows 常见的引号包裹，并补上常见的全局 bin 目录。 */
function pathDirs(env = process.env, platform = process.platform) {
  const raw = (env.PATH || env.Path || '')
    .split(platform === 'win32' ? ';' : ':')
    .map(d => d.trim().replace(/^"+|"+$/g, '').trim())
    .filter(Boolean);
  if (env.USERPROFILE) raw.push(path.join(env.USERPROFILE, '.local', 'bin'));
  if (platform === 'win32') {
    // npm 默认的全局 bin（每用户安装）；显式 PATH 条目优先，这里只是兜底。
    if (env.APPDATA) raw.push(path.join(env.APPDATA, 'npm'));
    const home = env.USERPROFILE || env.HOME;
    if (home) raw.push(path.join(home, 'AppData', 'Roaming', 'npm'));
  }
  return [...new Set(raw)];
}

function isExecutable(file, platform) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

function findInDirs(name, dirs, platform) {
  for (const dir of dirs) {
    const file = path.join(dir, name);
    if (isExecutable(file, platform)) return path.resolve(file);
  }
  return null;
}

/**
 * npm 生成的 Windows 垫片（pi.cmd）里写着真正的 JS 入口：
 * `"%_prog%"  "%dp0%\node_modules\@earendil-works\pi-coding-agent\dist\index.js" %*`
 * 从垫片文本里提取该相对路径，避免猜测包名或安装布局。
 */
function entryFromCmdShim(shimPath) {
  try {
    const text = fs.readFileSync(shimPath, 'utf8');
    // 全局安装从 node_modules 开始，本地 .bin 垫片则相对上一级目录。
    const match = text.match(/"(?:%dp0%|%~dp0)[\\/]*((?:node_modules|\.\.)[\\/][^\r\n"]+?\.m?js)"/i);
    if (!match) return null;
    const entry = path.resolve(path.dirname(shimPath), match[1].replaceAll('\\', path.sep));
    return fs.statSync(entry, { throwIfNoEntry: false })?.isFile() ? entry : null;
  } catch { return null; }
}

/** Windows npm 垫片只用于定位 JS 入口，动态参数始终通过 argv 传递。 */
export function resolvePiRuntime(env = process.env, platform = process.platform) {
  const dirs = pathDirs(env, platform);
  const windows = platform === 'win32';
  const override = String(env.MAILUO_PI_BIN || '').trim();
  const file = override || (windows
    ? findInDirs('pi.exe', dirs, platform) || findInDirs('pi.cmd', dirs, platform)
    : findInDirs('pi', dirs, platform));
  if (!file) throw new Error(NOT_FOUND_HINT);
  if (override && (!path.isAbsolute(file) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile())) {
    throw new Error('MAILUO_PI_BIN 路径无效');
  }
  const shim = windows && /[.](cmd|bat)$/i.test(file);
  if (shim || /[.]m?js$/i.test(file)) {
    const entry = shim ? entryFromCmdShim(file) : file;
    if (!entry) throw new Error('无法解析 Pi 启动脚本，请用 MAILUO_PI_BIN 指定 Pi 的 JS 入口。');
    const node = env.MAILUO_PI_NODE || findInDirs(windows ? 'node.exe' : 'node', shim ? [path.dirname(file), ...dirs] : dirs, platform);
    if (!node || !path.isAbsolute(node) || !isExecutable(node, platform)) throw new Error('未找到 Node.js，请设置 MAILUO_PI_NODE。');
    return { command: node, prefix: [entry] };
  }
  if (override && !isExecutable(file, platform)) throw new Error('Pi 程序没有执行权限');
  return { command: file, prefix: [] };
}

// Pi 会按 ID 打开已有会话，或创建同一 ID 的新会话。
export function buildPiTerminalArgs(sessionId, model) {
  const args = [];
  if (sessionId) args.push('--session-id', sessionId);
  if (model) args.push('--model', model);
  return args;
}

export function parsePiLine(line) {
  try { return JSON.parse(line); } catch { return null; }
}

export function normalizePiUsage(source, model) {
  if (!source) return null;
  const usage = {};
  const metrics = {
    inputTokens: source.input,
    cacheReadTokens: source.cacheRead,
    cacheCreationTokens: source.cacheWrite,
    outputTokens: source.output,
    costUsd: source.cost?.total
  };
  for (const [key, value] of Object.entries(metrics)) {
    if (Number.isFinite(value)) usage[key] = value;
  }
  if (!Object.keys(usage).length) return null;
  if (usage.inputTokens !== undefined) {
    usage.cacheReadTokens ??= 0;
    usage.cacheCreationTokens ??= 0;
    usage.outputTokens ??= 0;
    usage.contextTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens;
  }
  if (typeof model === 'string' && model.trim()) usage.model = model.trim();
  return usage;
}

/**
 * pi 把工作目录编码成会话分组目录名：去掉开头的分隔符，
 * 把 `/`、`\`、`:` 全部替换为 `-`，再整体包一层 `--`。
 * 例：`/home/user/proj` → `--home-user-proj--`；`D:\Projects\MaiLuo` → `--D--Projects-MaiLuo--`。
 */
export function piCwdDirName(root) {
  const stripped = String(root).replace(/^[\\/]+/, '');
  const encoded = stripped.replace(/[\\/:]/g, '-');
  return `--${encoded}--`;
}

function sessionSetting(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))?.sessionDir; }
  catch { return null; }
}

// Pi 只在默认目录下按 cwd 分组。显式指定的 sessionDir 直接存放 JSONL。
export function piSessionsDir(root, env = process.env, home = os.homedir()) {
  const cwd = path.resolve(root);
  const agent = path.resolve(cwd, env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent'));
  const custom = env.PI_CODING_AGENT_SESSION_DIR || sessionSetting(path.join(cwd, '.pi')) || sessionSetting(agent);
  if (typeof custom === 'string' && custom.trim()) {
    return /^~[\\/]/.test(custom) ? path.resolve(home, custom.slice(2)) : path.resolve(cwd, custom);
  }
  return path.join(agent, 'sessions', piCwdDirName(cwd));
}

function matchesSession(file, root, id) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const length = fs.readSync(fd, buf, 0, buf.length, 0);
    const header = parsePiLine(buf.toString('utf8', 0, length).split('\n', 1)[0]);
    return header?.type === 'session' && header.id === id && typeof header.cwd === 'string' && path.relative(root, header.cwd) === '';
  } finally { fs.closeSync(fd); }
}

export function findPiSessionFile(root, sessionId, { env = process.env, home = os.homedir(), dir } = {}) {
  if (!/^[0-9a-zA-Z-]+$/.test(sessionId || '')) return null;
  const folder = dir || piSessionsDir(root, env, home);
  let names;
  try { names = fs.readdirSync(folder); } catch { return null; }
  let best = null;
  let bestMtime = -1;
  for (const name of names) {
    if (!name.endsWith('_' + sessionId + '.jsonl')) continue;
    const file = path.join(folder, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && stat.mtimeMs > bestMtime && matchesSession(file, root, sessionId)) {
        bestMtime = stat.mtimeMs;
        best = file;
      }
    } catch { /* 会话头可能还没写完，下一次轮询再读。 */ }
  }
  return best;
}
