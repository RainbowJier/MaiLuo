import { changeSchedule, emptySchedule, validateSchedule } from '../../shared/schedule.mjs';

export function createScheduleStore({ readJson, writeJson }) {
  const file = 'schedule.json';
  let pending = Promise.resolve();
  // 在同一个队列里核对修订号和写入，防止旧窗口覆盖新排期。
  function request(action) {
    const result = pending.then(async () => {
      const current = validateSchedule(await readJson(file, emptySchedule(), { strict: true }));
      if (action?.type === 'load') return current;
      const next = changeSchedule(current, action);
      await writeJson(file, next);
      return next;
    });
    pending = result.catch(() => {});
    return result;
  }
  return request;
}
