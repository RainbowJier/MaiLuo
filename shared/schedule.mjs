export const taskStates = { todo: '待开始', doing: '进行中', late: '已延期', done: '已完成' };
export const emptySchedule = () => ({ schema: 1, revision: 0, taskSeq: 0, versions: [], tasks: [] });

// 用本地日期定位今天，日历运算只处理日期，避免夏令时和时区导致日期偏移。
export function localDay(date = new Date()) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}
export function validDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}
export const addDays = (day, n) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
export const daysBetween = (start, end) => (Date.parse(end) - Date.parse(start)) / 86400000;
export const weekStart = day => addDays(day, -((new Date(day).getUTCDay() + 6) % 7));

export function withStatus(task, status) {
  const lastProgress = ['doing', 'late'].includes(task.status) ? task.progress : task.lastProgress ?? 0;
  const progress = status === 'done' ? 100 : status === 'todo' ? 0 : task.status === 'done' ? lastProgress : task.progress;
  return { ...task, status, progress, lastProgress };
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function validateSchedule(data) {
  check(data?.schema === 1 && Number.isSafeInteger(data.revision) && data.revision >= 0 &&
    Number.isSafeInteger(data.taskSeq) && data.taskSeq >= 0 && data.taskSeq <= data.revision &&
    Array.isArray(data.versions) && Array.isArray(data.tasks), '排期数据格式不正确');
  const ids = new Set(), names = new Set(), versions = new Set();
  function checkId(id) {
    check(Number.isSafeInteger(id) && id > 0 && id <= data.revision && !ids.has(id), '排期编号无效');
    ids.add(id);
  }
  for (const v of data.versions) {
    checkId(v.id);
    check(typeof v.name === 'string' && v.name.trim(), '请填写版本号');
    check(!names.has(v.name), '版本号已存在');
    check(validDay(v.due), '请选择计划交付日期');
    versions.add(v.id);
    names.add(v.name);
  }
  ids.clear();
  for (const t of data.tasks) {
    checkId(t.id);
    check(t.id <= data.taskSeq, '任务序号无效');
    check(t.versionId === 0 || versions.has(t.versionId), '所属版本不存在');
    check(typeof t.name === 'string' && t.name.trim() && t.name.length <= 80, '请输入 1 至 80 个字符的任务名称');
    check(typeof t.note === 'string' && t.note.length <= 10000, '备注最多 10000 字');
    check(validDay(t.start) && validDay(t.end) && t.start <= t.end, '请选择有效日期，结束日期不能早于开始日期');
    check(Object.hasOwn(taskStates, t.status), '请选择任务状态');
    check(Number.isInteger(t.progress) && t.progress >= 0 && t.progress <= 100, '进度须为 0 到 100 的整数');
    check((t.status === 'done') === (t.progress === 100) && (t.status !== 'todo' || t.progress === 0), '待开始的进度为 0%，只有已完成的进度为 100%');
    check(Number.isInteger(t.lastProgress) && t.lastProgress >= 0 && t.lastProgress < 100, '历史进度无效');
  }
  return data;
}

export function changeSchedule(data, action) {
  check(action?.revision === data.revision, '排期已更新，请重新加载后再操作');
  const next = { ...data, revision: data.revision + 1 };
  const { type, id, value } = action;
  if (type === 'version') {
    const name = String(value.name || '').trim();
    next.versions = [...data.versions, { id: next.revision, name, due: value.due }];
  } else {
    const current = data.tasks.find(t => t.id === id);
    check(current || (id == null && type === 'task'), '任务不存在');
    if (type === 'reorder') {
      const target = data.tasks.find(t => t.id === value?.targetId);
      check(target && target !== current && target.versionId === current.versionId && typeof value.after === 'boolean', '只能在同一版本内排序');
      // 按目标任务定位，筛选和跨周视图中的行号不等于完整列表中的位置。
      next.tasks = data.tasks.filter(t => t !== current);
      next.tasks.splice(next.tasks.indexOf(target) + Number(value.after), 0, current);
    } else if (type === 'delete') next.tasks = data.tasks.filter(t => t !== current);
    else {
      check(type === 'task' || type === 'status', '未知排期操作');
      const task = type === 'status' ? withStatus(current, value) : {
        id: current?.id ?? ++next.taskSeq, name: value.name.trim(), versionId: value.versionId,
        start: value.start, end: value.end, status: value.status, progress: value.progress,
        note: value.note, lastProgress: value.lastProgress ?? 0,
      };
      next.tasks = current ? data.tasks.map(t => t === current ? task : t) : [...data.tasks, task];
    }
  }
  return validateSchedule(next);
}
