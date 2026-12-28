import { IMAGE_TYPES, MAX_IMAGES } from './schedule-images.mjs';

export const taskStates = { todo: '待开始', doing: '进行中', late: '已延期', done: '已完成' };
export const MIN_DAY = '0001-01-01';
export const MAX_DAY = '9999-12-31';
const MIN_DAY_MS = Date.parse(MIN_DAY);
const MAX_DAY_MS = Date.parse(MAX_DAY);
export const emptySchedule = () => ({ schema: 1, revision: 0, taskSeq: 0, versions: [], tasks: [] });

export { localDay, calendarDay, workdaysBetween, workdayEnd } from './schedule-calendar.mjs';

export function validDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  if (day < MIN_DAY || day > MAX_DAY) return false;
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}
export const addDays = (day, n) => {
  const ms = Math.min(MAX_DAY_MS, Math.max(MIN_DAY_MS, Date.parse(day) + n * 86400000));
  return new Date(ms).toISOString().slice(0, 10);
};
export const daysBetween = (start, end) => (Date.parse(end) - Date.parse(start)) / 86400000;
export const weekStart = day => addDays(day, -((new Date(day).getUTCDay() + 6) % 7));

export function withStatus(task, status) {
  const isPartial = ['doing', 'late'].includes(task.status);
  const lastProgress = isPartial && task.progress > 0 && task.progress < 100
    ? task.progress
    : (task.lastProgress ?? 0);
  const isPartialTarget = ['doing', 'late'].includes(status);
  const progress = status === 'done'
    ? 100
    : status === 'todo'
      ? 0
      : (task.status === 'done' || task.status === 'todo')
        ? lastProgress
        : task.progress;
  return { ...task, status, progress, lastProgress: isPartialTarget && progress > 0 && progress < 100 ? progress : lastProgress };
}

function checkProgress(progress) {
  check(Number.isInteger(progress) && progress >= 0 && progress <= 100, '进度须为 0 到 100 的整数');
}

export function withProgress(task, progress) {
  checkProgress(progress);
  if (progress === task.progress) return { ...task };
  if (progress === 100) return withStatus(task, 'done');
  if (progress === 0) return withStatus(task, 'todo');
  return { ...task, progress, status: task.status === 'late' ? 'late' : 'doing' };
}

const isPlainObj = value => !!value && typeof value === 'object' && !Array.isArray(value);
const hasVisibleText = value => typeof value === 'string'
  && value.replace(/[\u0000-\u001f\u007f\u200b-\u200d\ufeff]/g, '').trim().length > 0;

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
    check(isPlainObj(v), '排期数据格式不正确');
    checkId(v.id);
    check(hasVisibleText(v.name), '请填写版本号');
    check(!names.has(v.name.trim()), '版本号已存在');
    check(validDay(v.due), '请选择计划交付日期');
    check(v.archived === undefined || typeof v.archived === 'boolean', '版本归档状态无效');
    versions.add(v.id);
    names.add(v.name.trim());
  }
  ids.clear();
  const imageIds = new Set();
  let tasks = data.tasks;
  for (const [index, t] of data.tasks.entries()) {
    check(isPlainObj(t), '排期数据格式不正确');
    checkId(t.id);
    check(t.id <= data.taskSeq, '任务序号无效');
    check(t.versionId === 0 || versions.has(t.versionId), '所属版本不存在');
    check(hasVisibleText(t.name) && t.name.length <= 80, '请输入 1 至 80 个字符的任务名称');
    if (t.images !== undefined) {
      check(Array.isArray(t.images) && t.images.length <= MAX_IMAGES, `每项任务最多 ${MAX_IMAGES} 张图片`);
      for (const image of t.images) {
        check(isPlainObj(image) && Object.keys(image).length === 3 && hasVisibleText(image.name)
          && IMAGE_TYPES.includes(image.type), '任务图片信息无效');
        check(typeof image.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(image.id)
          && !imageIds.has(image.id), '任务图片编号无效或重复');
        imageIds.add(image.id);
      }
    }
    const { assignee = '' } = t;
    check(typeof assignee === 'string', '分配人须为字符串');
    const trimmed = assignee.trim();
    check(trimmed.length <= 40, '分配人最多 40 个字符');
    if (trimmed !== t.assignee) {
      if (tasks === data.tasks) tasks = data.tasks.slice();
      tasks[index] = { ...t, assignee: trimmed };
    }
    check(typeof t.note === 'string' && t.note.length <= 10000, '备注最多 10000 字');
    check(validDay(t.start) && validDay(t.end) && t.start <= t.end, '请选择有效日期，结束日期不能早于开始日期');
    check(Object.hasOwn(taskStates, t.status), '请选择任务状态');
    checkProgress(t.progress);
    check(t.status !== 'done' || t.progress === 100, '已完成的进度须为 100%');
    check(t.status === 'done' || t.progress !== 100, '进度为 100% 时状态须为已完成');
    check(t.status !== 'todo' || t.progress === 0, '待开始的进度须为 0%');
    check(Number.isInteger(t.lastProgress) && t.lastProgress >= 0 && t.lastProgress < 100, '历史进度无效');
  }
  if (data.versions.some(v => v.archived === undefined)) {
    return { ...data, tasks, versions: data.versions.map(v => v.archived === undefined ? { ...v, archived: false } : v) };
  }
  return tasks === data.tasks ? data : { ...data, tasks };
}

function versionFields(value) {
  check(isPlainObj(value) && typeof value.name === 'string', '请填写版本号');
  return { name: value.name.trim(), due: value.due };
}

export function changeSchedule(data, action) {
  check(isPlainObj(action), '排期操作无效');
  check(action.revision === data.revision, '排期已更新，请重新加载后再操作');
  const next = { ...data, revision: data.revision + 1 };
  const { type, id, value } = action;
  if (type === 'version') {
    next.versions = [...data.versions, { id: next.revision, ...versionFields(value), archived: false }];
  } else if (type === 'importBatch') {
    check(isPlainObj(value), '导入数据无效');
    const newVersions = Array.isArray(value.versions) ? value.versions : [];
    const newTasks = Array.isArray(value.tasks) ? value.tasks : [];
    check(newTasks.length > 0 && newTasks.length <= 100, '单次导入需包含 1 至 100 项任务');
    check(newVersions.length <= 20, '单次最多新建 20 个版本');
    let rev = data.revision;
    let seq = data.taskSeq;
    const keyToId = new Map();
    const createdVersions = [];
    for (const nv of newVersions) {
      check(isPlainObj(nv) && typeof nv.key === 'string' && nv.key.trim() && !keyToId.has(nv.key), '新建版本标识无效');
      const fields = versionFields(nv);
      rev += 1;
      keyToId.set(nv.key, rev);
      createdVersions.push({ id: rev, ...fields, archived: false });
    }
    const createdTasks = [];
    for (const nt of newTasks) {
      check(isPlainObj(nt) && typeof nt.name === 'string', '任务数据无效');
      let versionId;
      if (nt.newVersionKey != null && nt.newVersionKey !== '') {
        check(typeof nt.newVersionKey === 'string' && keyToId.has(nt.newVersionKey), '所属新建版本不存在');
        versionId = keyToId.get(nt.newVersionKey);
      } else {
        versionId = nt.versionId ?? 0;
        check(!data.versions.some(v => v.id === versionId && v.archived), '不能分配到已归档版本');
      }
      rev += 1;
      seq += 1;
      createdTasks.push({
        id: seq,
        name: nt.name.trim(),
        versionId,
        start: nt.start,
        end: nt.end,
        status: nt.status,
        progress: nt.progress,
        note: typeof nt.note === 'string' ? nt.note : '',
        lastProgress: nt.lastProgress ?? 0,
      });
    }
    next.revision = rev;
    next.taskSeq = seq;
    next.versions = [...data.versions, ...createdVersions];
    next.tasks = [...data.tasks, ...createdTasks];
  } else if (['versionEdit', 'versionArchive', 'versionDelete'].includes(type)) {
    check(data.versions.some(v => v.id === id), '版本不存在');
    if (type === 'versionDelete') {
      next.versions = data.versions.filter(v => v.id !== id);
      next.tasks = data.tasks.map(t => t.versionId === id ? { ...t, versionId: 0 } : t);
    } else {
      if (type === 'versionArchive') check(typeof value === 'boolean', '版本归档状态无效');
      const fields = type === 'versionEdit' ? versionFields(value) : { archived: value };
      next.versions = data.versions.map(v => v.id === id ? { ...v, ...fields } : v);
    }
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
      let task;
      if (type === 'status') task = withStatus(current, value);
      else if (type === 'progress') task = withProgress(current, value);
      else if (type === 'dates') {
        check(isPlainObj(value), '请选择有效日期，结束日期不能早于开始日期');
        task = { ...current, start: value.start, end: value.end };
      } else {
        check(type === 'task', '未知排期操作');
        check(isPlainObj(value), '任务数据无效');
        check(typeof value.name === 'string', '请输入 1 至 80 个字符的任务名称');
        if (value.versionId !== current?.versionId) {
          check(!data.versions.some(v => v.id === value.versionId && v.archived), '不能分配到已归档版本');
        }
        task = {
          id: current?.id ?? ++next.taskSeq, name: value.name.trim(), versionId: value.versionId,
          start: value.start, end: value.end, status: value.status, progress: value.progress,
          assignee: value.assignee === undefined ? (current?.assignee ?? '') : value.assignee,
          note: value.note, lastProgress: value.lastProgress ?? 0,
        };
        const images = value.images === undefined ? current?.images : value.images;
        if (images !== undefined) task.images = images;
      }
      next.tasks = current ? data.tasks.map(t => t === current ? task : t) : [...data.tasks, task];
    }
  }
  return validateSchedule(next);
}
