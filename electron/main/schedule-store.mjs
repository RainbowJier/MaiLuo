import path from 'node:path';
import { lstat, stat } from 'node:fs/promises';
import { createJsonStore } from './json-store.mjs';
import { changeSchedule, emptySchedule, validateSchedule } from '../../shared/schedule.mjs';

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

async function resolveScheduleDir(root) {
  const preferred = path.join(root, '.MaiLuo');
  const preferredStat = await inspectPath(preferred);
  if (preferredStat) {
    if (!preferredStat.isDirectory()) throw new Error('.MaiLuo 必须是项目内的普通目录');
    return preferred;
  }
  // 大小写敏感文件系统上若已存在 .mailuo（产物导出目录），沿用它避免分裂成两个目录。
  const lower = path.join(root, '.mailuo');
  const lowerStat = await inspectPath(lower);
  if (lowerStat?.isDirectory()) return lower;
  return preferred;
}

export function createScheduleStore(getProjectRoot) {
  const file = 'schedule.json';
  const stores = new Map();
  const queues = new Map();

  function getStore(dir) {
    const key = normalizeRoot(dir);
    let store = stores.get(key);
    if (!store) {
      store = createJsonStore(dir);
      stores.set(key, store);
    }
    return store;
  }

  // 入队前立即校验当前项目；同一项目内串行执行，避免切换项目时误拒上一项目的在途保存。
  async function request(action) {
    const configured = await getProjectRoot();
    const expectedKey = normalizeRoot(configured);
    if (!expectedKey || !path.isAbsolute(String(configured).trim())) throw new Error('请先选择项目根目录');
    const actionKey = normalizeRoot(action?.root);
    if (!actionKey || actionKey !== expectedKey) throw new Error('项目已切换，请重新打开排期看板');
    const root = path.resolve(String(configured).trim());

    const prev = queues.get(expectedKey) || Promise.resolve();
    const result = prev.then(async () => {
      let rootStat;
      try { rootStat = await stat(root); }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('项目根目录不存在或不可用');
        throw error;
      }
      if (!rootStat.isDirectory()) throw new Error('项目根目录不可用');
      const dir = await resolveScheduleDir(root);
      const target = await inspectPath(path.join(dir, file));
      if (target && (!target.isFile() || target.nlink > 1)) throw new Error('排期文件不能是链接或目录');
      const { readJson, writeJson } = getStore(dir);
      const current = validateSchedule(await readJson(file, emptySchedule(), { strict: true }));
      if (action?.type === 'load') return current;
      const next = changeSchedule(current, action);
      await writeJson(file, next, { atomicOnly: true });
      return next;
    });
    queues.set(expectedKey, result.catch(() => {}));
    return result;
  }

  request.flush = (timeoutMs = 2000) => {
    const pending = [...queues.values()];
    if (!pending.length) return Promise.resolve();
    let timer;
    return Promise.race([
      Promise.allSettled(pending),
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer));
  };
  return request;
}
