import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createJsonStore } from './json-store.mjs';

const FILE_NAME = 'servers.json';
const GITIGNORE_NAME = '.gitignore';
const MAX_PROFILES = 50;
const MAX_NAME_LENGTH = 60;
const HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const validPort = n => Number.isInteger(n) && n >= 1 && n <= 65535;
const normalizeHost = host => host.toLowerCase().replace(/\.$/, '');

function validateName(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new Error('服务器名称须为字符串');
  const clean = value.trim();
  if (clean.length > MAX_NAME_LENGTH || /[\x00-\x1f\x7f]/.test(clean)) {
    throw new Error(`服务器名称不能包含控制字符且长度不超过 ${MAX_NAME_LENGTH} 个字符`);
  }
  return clean;
}

function normalizeRoot(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const resolved = path.resolve(p.trim());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function inspectPath(file) {
  try { return await lstat(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function resolveProjectDataDir(root) {
  const preferred = path.join(root, '.MaiLuo');
  const preferredStat = await inspectPath(preferred);
  if (preferredStat) {
    if (!preferredStat.isDirectory()) throw new Error('.MaiLuo 必须是项目内的普通目录');
    return preferred;
  }
  const lower = path.join(root, '.mailuo');
  const lowerStat = await inspectPath(lower);
  if (lowerStat?.isDirectory()) return lower;
  return preferred;
}

function validateEndpoint({ host, port = 22, username }) {
  const cleanHost = typeof host === 'string' ? host.trim() : '';
  const cleanUser = typeof username === 'string' ? username.trim() : '';
  if (!cleanHost || cleanHost.length > 253 || (!isIP(cleanHost) && !HOSTNAME_RE.test(cleanHost))) {
    throw new Error('服务器主机地址无效');
  }
  if (!validPort(port)) {
    throw new Error('服务器端口须为 1 至 65535 的整数');
  }
  if (!cleanUser || cleanUser.length > 256 || /[\x00-\x1f\x7f]/.test(cleanUser)) {
    throw new Error('服务器用户名无效');
  }
  return { host: cleanHost, port, username: cleanUser };
}

function validatePasswordEnc(value) {
  if (typeof value !== 'string' || !value || value.length > 32768 || !BASE64_RE.test(value)) {
    throw new Error('已保存的密码密文格式无效');
  }
  return value;
}

function emptyProfiles() {
  return { schema: 1, profiles: [] };
}

function validateData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('服务器配置文件格式无效');
  }
  const schema = raw.schema ?? 1;
  if (schema !== 1 || !Array.isArray(raw.profiles) || raw.profiles.length > MAX_PROFILES) {
    throw new Error('服务器配置文件版本或数量无效');
  }
  const seen = new Set();
  const profiles = raw.profiles.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('服务器配置条目格式无效');
    }
    if (typeof item.id !== 'string' || !UUID_RE.test(item.id) || seen.has(item.id)) {
      throw new Error('服务器配置编号无效或重复');
    }
    seen.add(item.id);
    const { host, port, username } = validateEndpoint(item);
    const name = validateName(item.name);
    const passwordEnc = item.passwordEnc ? validatePasswordEnc(item.passwordEnc) : null;
    const updatedAt = typeof item.updatedAt === 'string' ? item.updatedAt : '';
    return { id: item.id, name, host, port, username, passwordEnc, updatedAt };
  });
  return { schema: 1, profiles };
}

// Never include passwordEnc or plaintext password in data returned to the renderer.
function toPublicProfile({ id, name, host, port, username, passwordEnc, updatedAt }) {
  return { id, name: name || '', host, port, username, hasPassword: !!passwordEnc, updatedAt };
}

async function ensureGitignoreEntry(dir, entry) {
  const file = path.join(dir, GITIGNORE_NAME);
  try {
    await mkdir(dir, { recursive: true });
    const dirStat = await lstat(dir);
    if (!dirStat.isDirectory()) return;
    const existing = await inspectPath(file);
    if (existing && (!existing.isFile() || existing.nlink > 1)) return;
    let content = '';
    if (existing) {
      content = await readFile(file, 'utf8');
      const lines = content.split(/\r?\n/).map(line => line.trim());
      if (lines.includes(entry)) return;
    }
    const prefix = content && !content.endsWith('\n') ? '\n' : '';
    await writeFile(file, `${content}${prefix}${entry}\n`, 'utf8');
  } catch (err) {
    console.warn('[server-profiles] 更新 .gitignore 失败:', err?.message || String(err));
  }
}

export function createServerProfileStore(getProjectRoot, cryptoAdapter) {
  const stores = new Map();
  const queues = new Map();

  const isEncryptionAvailable = () => {
    try { return !!cryptoAdapter?.isAvailable?.(); }
    catch { return false; }
  };

  function getStore(dir) {
    const key = normalizeRoot(dir);
    let store = stores.get(key);
    if (!store) {
      store = createJsonStore(dir);
      stores.set(key, store);
    }
    return store;
  }

  function encryptPassword(password) {
    if (typeof password !== 'string' || !password || password.length > 4096) {
      throw new Error('密码须为 1 至 4096 个字符');
    }
    if (!isEncryptionAvailable()) {
      throw new Error('当前系统不支持安全加密存储，无法保存密码到项目，请取消勾选后重试');
    }
    const encrypted = cryptoAdapter.encrypt(password);
    if (!Buffer.isBuffer(encrypted) && !(encrypted instanceof Uint8Array)) {
      throw new Error('密码加密失败');
    }
    return Buffer.from(encrypted).toString('base64');
  }

  function decryptPassword(passwordEnc) {
    if (!passwordEnc) throw new Error('该服务器尚未保存密码，请手动输入');
    if (!isEncryptionAvailable()) {
      throw new Error('当前系统不支持安全加密存储，无法解密已保存的密码，请手动输入');
    }
    try {
      const text = cryptoAdapter.decrypt(Buffer.from(validatePasswordEnc(passwordEnc), 'base64'));
      if (typeof text !== 'string' || !text) throw new Error('empty');
      return text;
    } catch {
      throw new Error('无法解密该项目保存的密码（可能来自其他设备或系统账号），请重新输入密码');
    }
  }

  async function withProject(actionRoot, fn) {
    const configured = await getProjectRoot();
    const expectedKey = normalizeRoot(configured);
    if (!expectedKey || !path.isAbsolute(String(configured).trim())) {
      throw new Error('请先在左侧选择项目根目录');
    }
    const actionKey = normalizeRoot(actionRoot);
    if (!actionKey || actionKey !== expectedKey) {
      throw new Error('项目已切换，请重新打开连接窗口');
    }
    const root = path.resolve(String(configured).trim());

    const prev = queues.get(expectedKey) || Promise.resolve();
    const result = prev.then(async () => {
      let rootStat;
      try { rootStat = await stat(root); }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
          throw new Error('项目根目录不存在或不可用');
        }
        throw error;
      }
      if (!rootStat.isDirectory()) throw new Error('项目根目录不可用');
      const dir = await resolveProjectDataDir(root);
      const target = await inspectPath(path.join(dir, FILE_NAME));
      if (target && (!target.isFile() || target.nlink > 1)) {
        throw new Error('服务器配置文件不能是链接或目录');
      }
      const store = getStore(dir);
      const data = validateData(await store.readJson(FILE_NAME, emptyProfiles(), { strict: true }));
      return fn({ dir, store, data });
    });
    queues.set(expectedKey, result.catch(() => {}));
    return result;
  }

  async function list(root) {
    const encryptionAvailable = isEncryptionAvailable();
    const configured = await getProjectRoot();
    const expectedKey = normalizeRoot(configured);
    if (!expectedKey || (root && normalizeRoot(root) !== expectedKey)) {
      return { hasProject: false, encryptionAvailable, profiles: [] };
    }
    const profiles = await withProject(configured, ({ data }) => data.profiles.map(toPublicProfile));
    return { hasProject: true, encryptionAvailable, profiles };
  }

  async function saveEncrypted({ root, profileId, name, host, port, username, passwordEnc }) {
    const clean = validateEndpoint({ host, port, username });
    const hasNameInput = name !== undefined;
    const cleanName = hasNameInput ? validateName(name) : '';
    const enc = passwordEnc ? validatePasswordEnc(passwordEnc) : null;
    if (profileId !== undefined && profileId !== null && (typeof profileId !== 'string' || !UUID_RE.test(profileId))) {
      throw new Error('服务器配置编号无效');
    }
    return withProject(root, async ({ dir, store, data }) => {
      const hostKey = normalizeHost(clean.host);
      let index = -1;
      if (profileId) {
        const candidate = data.profiles.findIndex(p => p.id === profileId);
        if (candidate >= 0) {
          const existing = data.profiles[candidate];
          if (normalizeHost(existing.host) === hostKey && existing.port === clean.port && existing.username === clean.username) {
            index = candidate;
          }
        }
      }
      if (index < 0) {
        index = data.profiles.findIndex(
          p => normalizeHost(p.host) === hostKey && p.port === clean.port && p.username === clean.username,
        );
      }
      const now = new Date().toISOString();
      let saved;
      if (index >= 0) {
        const existing = data.profiles[index];
        saved = {
          id: existing.id,
          name: hasNameInput ? cleanName : (existing.name || ''),
          ...clean,
          passwordEnc: enc ?? existing.passwordEnc ?? null,
          updatedAt: now,
        };
        data.profiles[index] = saved;
      } else {
        if (data.profiles.length >= MAX_PROFILES) {
          throw new Error(`每个项目最多保存 ${MAX_PROFILES} 个服务器配置`);
        }
        saved = { id: randomUUID(), name: cleanName, ...clean, passwordEnc: enc, updatedAt: now };
        data.profiles.unshift(saved);
      }
      await ensureGitignoreEntry(dir, FILE_NAME);
      await store.writeJson(FILE_NAME, data, { atomicOnly: true });
      return { profile: toPublicProfile(saved), profiles: data.profiles.map(toPublicProfile) };
    });
  }

  async function rename({ root, id, host, port, username, name }) {
    const cleanName = validateName(name);
    const hasId = typeof id === 'string' && UUID_RE.test(id);
    const endpoint = (!hasId && host && username) ? validateEndpoint({ host, port: port ?? 22, username }) : null;
    if (!hasId && !endpoint) throw new Error('服务器配置标识无效');
    return withProject(root, async ({ store, data }) => {
      let index = hasId ? data.profiles.findIndex(p => p.id === id) : -1;
      if (index < 0 && host && username) {
        const clean = endpoint || validateEndpoint({ host, port: port ?? 22, username });
        const hostKey = normalizeHost(clean.host);
        index = data.profiles.findIndex(
          p => normalizeHost(p.host) === hostKey && p.port === clean.port && p.username === clean.username,
        );
      }
      if (index < 0) {
        return { updated: false, profile: null, profiles: data.profiles.map(toPublicProfile) };
      }
      const existing = data.profiles[index];
      const updated = { ...existing, name: cleanName, updatedAt: new Date().toISOString() };
      data.profiles[index] = updated;
      await store.writeJson(FILE_NAME, data, { atomicOnly: true });
      return { updated: true, profile: toPublicProfile(updated), profiles: data.profiles.map(toPublicProfile) };
    });
  }

  async function remove({ root, id }) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw new Error('服务器配置编号无效');
    return withProject(root, async ({ store, data }) => {
      const next = data.profiles.filter(p => p.id !== id);
      if (next.length !== data.profiles.length) {
        data.profiles = next;
        await store.writeJson(FILE_NAME, data, { atomicOnly: true });
      }
      return { profiles: data.profiles.map(toPublicProfile) };
    });
  }

  async function resolveCredentials({ root, profileId }) {
    if (typeof profileId !== 'string' || !UUID_RE.test(profileId)) {
      throw new Error('服务器配置编号无效');
    }
    return withProject(root, ({ data }) => {
      const found = data.profiles.find(p => p.id === profileId);
      if (!found) throw new Error('未找到已保存的服务器配置，请刷新后重试');
      const password = decryptPassword(found.passwordEnc);
      return {
        id: found.id,
        name: found.name || '',
        host: found.host,
        port: found.port,
        username: found.username,
        password,
      };
    });
  }

  return {
    list,
    encryptPassword,
    saveEncrypted,
    rename,
    remove,
    resolveCredentials,
    flush: (timeoutMs = 2000) => {
      const pending = [...queues.values()];
      if (!pending.length) return Promise.resolve();
      let timer;
      return Promise.race([
        Promise.allSettled(pending),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); }),
      ]).finally(() => clearTimeout(timer));
    },
  };
}
