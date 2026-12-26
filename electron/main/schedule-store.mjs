import path from 'node:path';
import { lstat, stat } from 'node:fs/promises';
import { createJsonStore } from './json-store.mjs';
import { changeSchedule, emptySchedule, validateSchedule } from '../../shared/schedule.mjs';

async function inspectPath(file) {
  try { return await lstat(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

export function createScheduleStore(getProjectRoot) {
  const file = 'schedule.json';
  let pending = Promise.resolve();
  // 在同一个队列里核对修订号和写入，防止旧窗口覆盖新排期。
  function request(action) {
    const result = pending.then(async () => {
      // 路径以主进程配置为准。即使两个项目修订号相同，也拒绝旧看板发来的写入。
      const root = await getProjectRoot();
      if (!root || !path.isAbsolute(root)) throw new Error('请先选择项目根目录');
      if (action?.root !== root) throw new Error('项目已切换，请重新打开排期看板');
      if (!(await stat(root)).isDirectory()) throw new Error('项目根目录不可用');
      const dir = path.join(root, '.MaiLuo');
      const folder = await inspectPath(dir);
      if (folder && !folder.isDirectory()) throw new Error('.MaiLuo 必须是项目内的普通目录');
      const target = await inspectPath(path.join(dir, file));
      if (target && (!target.isFile() || target.nlink > 1)) throw new Error('排期文件不能是链接或目录');
      const { readJson, writeJson } = createJsonStore(dir);
      const current = validateSchedule(await readJson(file, emptySchedule(), { strict: true }));
      if (action?.type === 'load') return current;
      const next = changeSchedule(current, action);
      await writeJson(file, next);
      return next;
    });
    pending = result.catch(() => {});
    return result;
  }
  request.flush = () => pending;
  return request;
}
