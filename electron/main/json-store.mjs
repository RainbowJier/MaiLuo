import { copyFile, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * 串行原子 JSON 存储（纯 Node 实现，不依赖 Electron，可直接单测）。
 * - 同一文件的并发写入按顺序串行执行，后发起的内容不会被先发起的覆盖回去；
 * - 先写独立临时文件再原子 rename，避免进程被杀/断电留下半截 JSON；
 * - 读取遇到损坏 JSON 时先另存备份（*.corrupt-<ts>），防止回退值被下一次保存覆盖掉。
 */
export function createJsonStore(resolveDir) {
  const dirOf = () => (typeof resolveDir === 'function' ? resolveDir() : resolveDir);
  const fileOf = name => path.join(dirOf(), name);
  const queues = new Map();
  let seq = 0;

  async function writeAtomic(f, content, { atomicOnly = false } = {}) {
    await mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.${++seq}.tmp`;
    try {
      await writeFile(tmp, content, 'utf8');
    } catch (e) {
      try { await unlink(tmp); } catch { /* tmp 可能未创建 */ }
      throw e;
    }
    for (let attempt = 0; ; attempt++) {
      try { await rename(tmp, f); return; }
      catch (e) {
        // Windows 上目标文件可能被杀软/索引器短暂占用（EPERM/EBUSY/EACCES），稍后重试
        const busy = e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES');
        if (busy && attempt < 4) { await new Promise(r => setTimeout(r, 50 * (attempt + 1))); continue; }
        if (atomicOnly) {
          try { await unlink(tmp); } catch { /* tmp 已不存在 */ }
          throw new Error('文件正被其他程序占用，请稍后重试');
        }
        // 实在替换不了也不能丢数据：退回直接写入原文件（失败则原样抛给调用方），并清掉临时文件
        try { await writeFile(f, content, 'utf8'); }
        finally { try { await unlink(tmp); } catch { /* tmp 已不存在 */ } }
        return;
      }
    }
  }

  async function backupCorrupt(f) {
    try {
      const content = await readFile(f);
      const dir = path.dirname(f);
      const prefix = `${path.basename(f)}.corrupt-`;
      const existing = (await readdir(dir)).filter(n => n.startsWith(prefix)).sort();
      if (existing.length) {
        const latest = path.join(dir, existing[existing.length - 1]);
        try {
          if (Buffer.compare(await readFile(latest), content) === 0) return latest;
        } catch { /* latest unreadable, fall through to create a new backup */ }
      }
      const backup = `${f}.corrupt-${Date.now()}`;
      await copyFile(f, backup);
      return backup;
    } catch { /* best effort */ return ''; }
  }

  async function readJson(name, fallback, { strict = false } = {}) {
    // 同一文件尚有在途写入时先等它完成，避免 reload 读到旧内容或 Windows 回退直写时的半截内容。
    const pending = queues.get(name);
    if (pending) await pending;
    const f = fileOf(name);
    try {
      const txt = await readFile(f, 'utf8');
      return JSON.parse(txt);
    } catch (e) {
      // 文件存在但解析失败（写入途中被杀、磁盘满导致的半截 JSON）：先把残件另存一份（内容相同时去重）。
      // 否则这里的 fallback 会被当成「没有数据」，下一次保存就把还能抢救的内容永久覆盖掉。
      let backup = '';
      if (e instanceof SyntaxError) backup = await backupCorrupt(f);
      if (strict && e.code !== 'ENOENT') {
        if (e instanceof SyntaxError) {
          throw new Error(backup ? `数据文件格式损坏，已备份至 ${path.basename(backup)}` : '数据文件格式损坏，请检查后再试');
        }
        throw e;
      }
      return fallback;
    }
  }

  function writeJson(name, data, options) {
    const f = fileOf(name);
    // 同步序列化快照，防止调用方在异步排队期间修改入参对象导致落盘内容漂移。
    const content = JSON.stringify(data);
    const prev = queues.get(name) || Promise.resolve();
    const next = prev.then(() => writeAtomic(f, content, options));
    queues.set(name, next.catch(() => {}));
    return next;
  }

  /** 等待所有在途的落盘队列完成（退出应用前调用，避免最后一次保存被截断）。 */
  async function flushAll(timeoutMs = 2000) {
    const pending = [...queues.values()];
    if (!pending.length) return;
    let timer = null;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise(r => { timer = setTimeout(r, timeoutMs); timer.unref?.(); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return { readJson, writeJson, flushAll };
}
