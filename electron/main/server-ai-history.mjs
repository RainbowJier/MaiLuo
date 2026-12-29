import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rmdir, unlink } from 'node:fs/promises';

const PREFIX = 'server-ai-history-';
const IGNORE = `/${PREFIX}*`;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_PLAIN_BYTES = 8 * 1024 * 1024;
const MAX_IGNORE_BYTES = 1024 * 1024;
const MAX_CONVERSATIONS = 100;
const MAX_MESSAGES = 2000;
const MAX_STRING = 256 * 1024;
const CONVERSATION_KEYS = new Set(['id', 'title', 'createdAt', 'updatedAt', 'goal', 'messages']);
const MESSAGE_STRINGS = new Set(['key', 'kind', 'title', 'detail', 'command', 'state', 'risk', 'riskLabel', 'stdout', 'stderr', 'message']);
const MESSAGE_NUMBERS = new Set(['stepIndex', 'exitCode', 'durationMs']);
const MESSAGE_BOOLEANS = new Set(['truncated', 'remoteExitUnconfirmed', 'failed']);
const MESSAGE_ARRAYS = new Set(['findings', 'nextGoals']);

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
function rootKey(value) {
  if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value.trim()) || /[\x00-\x1f\x7f]/.test(value)) return '';
  const normalized = path.resolve(value.trim());
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
function endpointOf(session) {
  const host = typeof session?.host === 'string' ? session.host.trim().toLowerCase().replace(/\.$/, '') : '';
  const username = typeof session?.username === 'string' ? session.username.trim() : '';
  const port = session?.port;
  if (!host || host.length > 253 || /[\x00-\x20\x7f]/.test(host) || !username || username.length > 256 || /[\x00-\x1f\x7f]/.test(username) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw fail('SESSION_UNAVAILABLE', '服务器会话不可用，请重新连接服务器。');
  }
  return { host, port, username };
}
function endpointKey(endpoint) { return JSON.stringify([endpoint.host, endpoint.port, endpoint.username]); }
function filename(endpoint) { return `${PREFIX}${createHash('sha256').update(endpointKey(endpoint)).digest('hex')}.json`; }
async function inspect(file) {
  try { return await lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function regularFile(file) {
  const info = await inspect(file);
  if (info && (!info.isFile() || info.nlink !== 1)) throw fail('UNSAFE_PATH', '历史文件或忽略文件不能是链接或目录。');
  return info;
}
async function readLimited(file, maxBytes) {
  const info = await regularFile(file);
  if (!info) return null;
  if (info.size > maxBytes) throw fail('TOO_LARGE', '历史文件超过大小限制，无法读取或覆盖。');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.size > maxBytes || actual.dev !== info.dev || actual.ino !== info.ino) throw fail('UNSAFE_PATH', '历史文件路径已变化或不安全。');
    // Read at most the allowed size even if another process grows the file after stat.
    const buffer = Buffer.alloc(actual.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > actual.size) throw fail('TOO_LARGE', '读取时文件发生变化，请重试。');
    return buffer.subarray(0, offset);
  } finally { await handle.close(); }
}
async function atomicWrite(file, content) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
    await handle.writeFile(content);
    await handle.close();
    handle = null;
    await regularFile(file);
    // Atomic replacement only: never fall back to writing the destination in place.
    await rename(tmp, file);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
  }
}
async function dataDir(root) {
  const rootInfo = await inspect(root);
  if (!rootInfo?.isDirectory()) throw fail('UNSAFE_PATH', '项目根目录不存在，或不是普通目录。');
  for (const name of ['.MaiLuo', '.mailuo']) {
    const dir = path.join(root, name);
    const info = await inspect(dir);
    if (info) {
      if (!info.isDirectory()) throw fail('UNSAFE_PATH', '项目数据目录不能是符号链接或其他文件。');
      return dir;
    }
  }
  const dir = path.join(root, '.MaiLuo');
  try { await mkdir(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!(await inspect(dir))?.isDirectory()) throw fail('UNSAFE_PATH', '项目数据目录不能是符号链接或其他文件。');
  return dir;
}
async function ensureIgnored(dir) {
  const file = path.join(dir, '.gitignore');
  const bytes = await readLimited(file, MAX_IGNORE_BYTES);
  const current = bytes ? bytes.toString('utf8') : '';
  // Put our rule last so an existing later negation cannot re-include history files.
  if (current.split(/\r?\n/).filter(line => line.trim()).at(-1)?.trim() === IGNORE) return;
  await atomicWrite(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${IGNORE}\n`);
}

// Only passive JSON snapshots are accepted. Execution/approval state and credential fields
// are never restored; stdout and stderr are deliberately kept in full inside ciphertext.
function validText(value) { return typeof value === 'string' && value.length <= MAX_STRING; }
function validateMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.key !== 'string' || !message.key || typeof message.kind !== 'string' || !message.kind) throw fail('INVALID_CONTENT', '消息格式无效。');
  const result = {};
  for (const [key, value] of Object.entries(message)) {
    if (MESSAGE_STRINGS.has(key) && validText(value)) result[key] = value;
    else if (MESSAGE_NUMBERS.has(key) && (value === null || (typeof value === 'number' && Number.isFinite(value)))) result[key] = value;
    else if (MESSAGE_BOOLEANS.has(key) && typeof value === 'boolean') result[key] = value;
    else if (MESSAGE_ARRAYS.has(key) && Array.isArray(value) && value.length <= 100 && value.every(validText)) result[key] = [...value];
    else throw fail('INVALID_CONTENT', '消息字段无效、内容过长或包含未允许的数据。');
  }
  return result;
}
function validateConversations(input) {
  if (!Array.isArray(input) || input.length > MAX_CONVERSATIONS) throw fail('INVALID_CONTENT', '会话列表无效或数量超过限制。');
  const ids = new Set();
  let count = 0;
  const conversations = input.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !CONVERSATION_KEYS.has(key)) || typeof item.id !== 'string' || !item.id || item.id.length > 128 || ids.has(item.id) || typeof item.title !== 'string' || item.title.length > 500 || !Number.isFinite(item.createdAt) || !Number.isFinite(item.updatedAt) || (item.goal !== undefined && !validText(item.goal)) || !Array.isArray(item.messages)) throw fail('INVALID_CONTENT', '会话格式无效、编号重复或包含未允许的数据。');
    ids.add(item.id);
    count += item.messages.length;
    if (count > MAX_MESSAGES) throw fail('TOO_LARGE', '会话消息数量超过限制。');
    const result = { id: item.id, title: item.title, createdAt: item.createdAt, updatedAt: item.updatedAt };
    if (item.goal !== undefined) result.goal = item.goal;
    result.messages = item.messages.map(validateMessage);
    return result;
  });
  if (Buffer.byteLength(JSON.stringify(conversations), 'utf8') > MAX_PLAIN_BYTES) throw fail('TOO_LARGE', '会话历史超过 8 MiB，请精简后重试。');
  return conversations;
}

export function createServerAiHistoryStore({ getProjectRoot, serverHost, cryptoAdapter }) {
  const queues = new Map();
  const bindings = new Map();
  function encryptionReady() {
    try { return !!cryptoAdapter?.isAvailable?.(); } catch { return false; }
  }
  async function captureProject() {
    const current = await getProjectRoot();
    const key = rootKey(current);
    if (!key) return null;
    const root = path.resolve(current.trim());
    if (!(await inspect(root))?.isDirectory()) return null;
    return { key, root, realRoot: rootKey(await realpath(root)) };
  }
  async function project(root, expected) {
    if (expected) {
      if (rootKey(root) !== expected.key || !(await inspect(expected.root))?.isDirectory() || rootKey(await realpath(expected.root)) !== expected.realRoot) {
        throw fail('PROJECT_CHANGED', '服务器所属项目目录已变化，请重新连接服务器。');
      }
      return expected;
    }
    const current = await captureProject();
    if (!current || rootKey(root) !== current.key) {
      throw fail('PROJECT_CHANGED', '当前项目已切换或项目目录已变化，请重新连接服务器。');
    }
    return current;
  }
  function bindSession(serverId, identity) {
    if (!identity || !rootKey(identity.root) || !identity.realRoot) return false;
    const session = serverHost?.getSession(serverId);
    if (!session || session.phase !== 'ready') return false;
    bindings.set(serverId, { ...identity, endpoint: endpointOf(session) });
    return true;
  }
  function binding(serverId, key) {
    if (typeof serverId !== 'string' || !serverId || serverId.length > 256) throw fail('SESSION_UNAVAILABLE', '服务器会话编号无效。');
    const saved = bindings.get(serverId);
    if (!saved) throw fail('SESSION_UNAVAILABLE', '服务器没有已验证的项目绑定，请重新连接。');
    if (saved.key !== key) throw fail('PROJECT_CHANGED', '服务器属于其他项目，请重新连接。');
    const live = serverHost?.getSession(serverId);
    if (live && (live.phase !== 'ready' || endpointKey(endpointOf(live)) !== endpointKey(saved.endpoint))) {
      throw fail('SESSION_UNAVAILABLE', '服务器尚未连接或会话已变化。');
    }
    return saved;
  }
  // All MaiLuo history and profile writers use this cross-process lock. An abandoned
  // lock fails closed: removing it automatically could admit a still-running writer.
  async function withProjectLock(root, callback, expected) {
    const identity = await project(root, expected);
    const dir = await dataDir(identity.root);
    const lock = path.join(dir, `${PREFIX}lock`);
    const deadline = Date.now() + 3000;
    while (true) {
      try { await mkdir(lock, { mode: 0o700 }); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const info = await inspect(lock);
        if (!info?.isDirectory()) throw fail('UNSAFE_PATH', '项目历史锁路径不安全。');
        if (Date.now() >= deadline) throw fail('LOCKED', '项目历史正在其他进程中使用；若应用已全部退出，请检查并移除遗留锁目录。');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    try {
      await project(root, expected || identity);
      if ((await dataDir(identity.root)) !== dir) throw fail('UNSAFE_PATH', '项目数据目录已变化，请重试。');
      return await callback({ ...identity, dir });
    } finally {
      await rmdir(lock);
    }
  }
  async function readHistory(file, endpoint) {
    if (!encryptionReady()) throw fail('ENCRYPTION_UNAVAILABLE', '系统安全加密存储不可用，无法读取或保存历史。');
    const bytes = await readLimited(file, MAX_FILE_BYTES);
    if (!bytes) return { revision: 0, conversations: [] };
    try {
      const envelope = JSON.parse(bytes.toString('utf8'));
      if (!envelope || envelope.schema !== 1 || typeof envelope.ciphertext !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(envelope.ciphertext) || !envelope.ciphertext) throw new Error('invalid envelope');
      const plaintext = cryptoAdapter.decrypt(Buffer.from(envelope.ciphertext, 'base64'));
      if (typeof plaintext !== 'string' || Buffer.byteLength(plaintext, 'utf8') > MAX_PLAIN_BYTES + 65536) throw new Error('invalid plaintext');
      const data = JSON.parse(plaintext);
      if (data.schema !== 1 || endpointKey(data.endpoint || {}) !== endpointKey(endpoint) || !Number.isSafeInteger(data.revision) || data.revision < 1) throw new Error('invalid history');
      return { revision: data.revision, conversations: validateConversations(data.conversations) };
    } catch {
      throw fail('CORRUPT', '历史文件损坏、无法解密或不属于当前服务器，原文件未被覆盖。');
    }
  }
  function perform(payload, save) {
    let conversations;
    let revision;
    try {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw fail('INVALID_CONTENT', '历史请求参数无效。');
      if (save) {
        revision = payload.revision ?? 0;
        if (!Number.isSafeInteger(revision) || revision < 0) throw fail('INVALID_CONTENT', '历史版本无效。');
        conversations = validateConversations(payload.conversations);
      }
    } catch (error) { return Promise.resolve({ ok: false, code: error.code || 'INVALID_CONTENT', error: error.message }); }
    return (async () => {
      try {
        const key = rootKey(payload.root);
        if (!key) throw fail('PROJECT_CHANGED', '当前项目已切换或项目根目录无效。');
        const bound = binding(payload.serverId, key);
        const { endpoint } = bound;
        const previous = queues.get(key) || Promise.resolve();
        const operation = previous.then(() => withProjectLock(payload.root, async ({ root, dir }) => {
          const file = path.join(dir, filename(endpoint));
          const existing = await readHistory(file, endpoint);
          if (!save) return { ok: true, ...existing };
          if (existing.revision !== revision) return { ok: false, code: 'CONFLICT', error: '历史已被其他会话更新，请重新加载并合并后保存。', revision: existing.revision };
          if (revision >= Number.MAX_SAFE_INTEGER) throw fail('INVALID_CONTENT', '历史版本已达到上限。');
          const next = { schema: 1, endpoint, revision: revision + 1, conversations };
          const encrypted = cryptoAdapter.encrypt(JSON.stringify(next));
          if ((!Buffer.isBuffer(encrypted) && !(encrypted instanceof Uint8Array)) || !encrypted.length) throw fail('ENCRYPTION_FAILED', '无法加密会话历史。');
          const content = JSON.stringify({ schema: 1, ciphertext: Buffer.from(encrypted).toString('base64') });
          if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw fail('TOO_LARGE', '加密后的历史文件超过大小限制。');
          await ensureIgnored(dir);
          await project(root, bound);
          if ((await dataDir(root)) !== dir) throw fail('UNSAFE_PATH', '项目数据目录已变化，请重试。');
          await atomicWrite(file, content);
          return { ok: true, revision: next.revision };
        }, bound));
        queues.set(key, operation.catch(() => {}));
        return await operation;
      } catch (error) {
        return { ok: false, code: error.code || 'IO_ERROR', error: error.code ? error.message : '无法读取或保存历史，请检查项目目录与系统加密存储。' };
      }
    })();
  }
  return {
    captureProject,
    bindSession,
    withProjectLock,
    load: payload => perform(payload, false),
    save: payload => perform(payload, true),
    async flush(timeoutMs) {
      const pending = Promise.allSettled([...queues.values()]).then(() => ({ ok: true }));
      if (timeoutMs === undefined) return pending;
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('无效的等待时间');
      let timer;
      try {
        return await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve({ ok: false, code: 'FLUSH_TIMEOUT', error: '历史保存仍在进行，尚未确认完成。' }), timeoutMs); })]);
      } finally { clearTimeout(timer); }
    },
  };
}
