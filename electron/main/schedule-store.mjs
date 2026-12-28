import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, stat, unlink } from 'node:fs/promises';
import { MAX_IMAGES, MAX_IMAGE_BYTES } from '../../shared/schedule-images.mjs';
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

function checkImage(type, bytes, copy = false) {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new Error('图片须为非空二进制数据且不超过 5 MB');
  }
  const data = copy ? Buffer.from(bytes) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const valid = (type === 'image/png' && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    || (type === 'image/jpeg' && data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')))
    || (type === 'image/webp' && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP');
  if (!valid) throw new Error('图片格式无效或与类型不符');
  return data;
}

function prepareImages(items, previous, pending) {
  if (!Array.isArray(items) || items.length > MAX_IMAGES) throw new Error(`每项任务最多 ${MAX_IMAGES} 张图片`);
  return Array.from(items, item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('图片参数无效');
    if (Object.hasOwn(item, 'id')) {
      const image = previous.find(image => image.id === item.id);
      if (!image || Object.keys(item).length !== 1) throw new Error('保留的图片无效或不属于当前任务');
      return image;
    }
    const id = randomUUID();
    pending.push({ id, data: checkImage(item.type, item.bytes, true) });
    return { id, name: item.name, type: item.type };
  });
}

// 路径只使用已校验的 UUID，逐层检查目录，避免跟随符号链接或 Windows 联接点。
async function imagePath(dir, id, create = false) {
  const folder = path.join(dir, 'schedule-images');
  for (const parent of [dir, folder]) {
    if (create) {
      try { await mkdir(parent); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    if (!(await lstat(parent)).isDirectory()) throw new Error('图片目录不能是链接或文件');
  }
  return path.join(folder, id);
}

async function existingImage(dir, id) {
  const file = await imagePath(dir, id);
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error('图片文件不能是链接或目录');
  return { file, info };
}

async function readImage(dir, image) {
  if (!image) throw new Error('任务图片不存在');
  const { file, info } = await existingImage(dir, image.id);
  const handle = await open(file, 'r');
  try {
    const actual = await handle.stat();
    if (actual.dev !== info.dev || actual.ino !== info.ino || actual.nlink !== 1 || actual.size > MAX_IMAGE_BYTES) {
      throw new Error('图片文件已变更或过大');
    }
    const bytes = new Uint8Array(actual.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new Error('图片文件读取不完整');
      offset += bytesRead;
    }
    checkImage(image.type, bytes);
    return bytes;
  } finally { await handle.close(); }
}

async function cleanupImages(dir, images) {
  // JSON 已提交或正在回滚，清理失败不能改变保存结果。
  for (const { id } of images) {
    try { await unlink((await existingImage(dir, id)).file); }
    catch (error) { if (error.code !== 'ENOENT') console.warn('排期图片清理失败', id, error.message); }
  }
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
      const previous = current.tasks.find(task => task.id === action.id)?.images ?? [];
      if (action.type === 'image') return readImage(dir, previous.find(image => image.id === action.imageId));

      const pending = [];
      const replacingImages = action.type === 'task' && action.value?.images !== undefined;
      let update = action;
      if (replacingImages) {
        const images = prepareImages(action.value.images, previous, pending);
        update = { ...action, value: { ...action.value, images } };
      }
      const next = changeSchedule(current, update);
      const created = [];
      try {
        for (const image of pending) {
          const handle = await open(await imagePath(dir, image.id, true), 'wx');
          created.push(image);
          try { await handle.writeFile(image.data); }
          finally { await handle.close(); }
        }
        await writeJson(file, next, { atomicOnly: true });
      } catch (error) {
        await cleanupImages(dir, created);
        throw error;
      }
      if (previous.length && (action.type === 'delete' || replacingImages)) {
        const retained = new Set(next.tasks.flatMap(task => (task.images ?? []).map(image => image.id)));
        await cleanupImages(dir, previous.filter(image => !retained.has(image.id)));
      }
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
