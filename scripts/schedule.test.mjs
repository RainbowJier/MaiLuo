import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MAX_DAY, MIN_DAY, addDays, daysBetween, weekStart, validDay, withStatus, withProgress, emptySchedule, changeSchedule } from '../shared/schedule.mjs';
import { buildScheduleFileName, formatScheduleCsv, formatScheduleJson, formatScheduleMarkdown, sanitizeFileName } from '../shared/schedule-export.mjs';
import { createScheduleStore } from '../electron/main/schedule-store.mjs';

const task = { name: '准备发布说明', start: '2026-12-31', end: '2027-01-02', note: '手动排期', versionId: 0, status: 'doing', progress: 45 };

test('排期按自然日计算，跨年与闰日正确', () => {
  assert.equal(weekStart('2027-01-03'), '2026-12-28');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(daysBetween(task.start, task.end), 2);
  assert(!validDay('2026-02-29'));
  assert(validDay('2028-02-29'));
});

test('状态快捷操作恢复上次进度，不修改原任务', () => {
  const done = withStatus(task, 'done');
  assert.equal(done.progress, 100);
  assert.equal(withStatus(done, 'doing').progress, 45);
  assert.equal(withStatus(task, 'late').progress, 45);
  assert.equal(withStatus(task, 'todo').progress, 0);
  assert.equal(task.progress, 45);
});

test('快捷进度预览和保存一致，未修改时保留状态，完成后可恢复进度', () => {
  const late = Object.freeze({ ...task, status: 'late', progress: 0 });
  assert.deepEqual(withProgress(late, 0), late);
  assert.equal(withProgress(task, 0).status, 'todo');
  assert.equal(withProgress(withStatus(task, 'todo'), 1).status, 'doing');
  const data = changeSchedule(emptySchedule(), { revision: 0, type: 'task', value: late });
  const update = (schedule, value) => changeSchedule(schedule, { type: 'progress', id: 1, revision: schedule.revision, value });
  const preview = withProgress(data.tasks[0], 75);
  assert.equal(data.tasks[0].progress, 0);
  assert.equal(preview.status, 'late');
  const partial = update(data, 75);
  assert.deepEqual(partial.tasks[0], preview);
  const done = update(partial, 100).tasks[0];
  assert.equal(done.status, 'done');
  assert.equal(withStatus(done, 'late').progress, 75);
  assert.equal(withProgress(done, 99).status, 'doing');
  for (const bad of [-1, 101, 2.5, '50', null]) assert.throws(() => update(data, bad), /整数/);
});

test('改期只更新指定任务的起止日，允许跨月、同日和超期', () => {
  let data = changeSchedule(emptySchedule(), { revision: 0, type: 'version', value: { name: '一期', due: task.end } });
  for (const value of [task, { ...withStatus(task, 'done'), versionId: 1 }]) {
    data = changeSchedule(data, { revision: data.revision, type: 'task', value });
  }
  const move = value => changeSchedule(data, { revision: 3, type: 'dates', id: 2, value });
  for (const start of ['2028-01-31', '2028-02-29']) {
    const end = '2028-02-29';
    const next = move({ start, end, status: 'todo', versionId: 0 });
    assert.deepEqual(next.tasks, [data.tasks[0], { ...data.tasks[1], start, end }]);
    assert.equal(data.tasks[1].start, task.start);
  }
  for (const bad of [{ start: task.end, end: task.start }, { start: task.start }, { start: task.start, end: '2027-02-29' }]) {
    assert.throws(() => move(bad), /日期/);
  }
});

test('无效日期、进度、归属和重复版本不写入', () => {
  for (const bad of [{ end: '2026-01-01' }, { progress: 120 }, { versionId: 1 }, { name: ' ' }, { status: 'done' }]) {
    assert.throws(() => changeSchedule(emptySchedule(), { revision: 0, type: 'task', value: { ...task, ...bad } }));
  }
  const value = { name: '1.4.3', due: task.start };
  assert.throws(() => changeSchedule(emptySchedule(), { revision: 0, type: 'version', value: { ...value, name: '  ' } }), /请填写版本号/);
  const data = changeSchedule(emptySchedule(), { revision: 0, type: 'version', value });
  assert.equal(data.versions[0].name, '1.4.3');
  assert.throws(() => changeSchedule(data, { revision: 1, type: 'version', value }), /已存在/);
});

test('独立排期存储支持跨版本、超期保存、重载及删除，拒绝过期修改和损坏数据', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mailuo-schedule-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const open = () => {
    const request = createScheduleStore(() => dir);
    return action => request({ ...action, root: dir });
  };
  const save = open();
  const create = { revision: 0, type: 'task', value: task };
  const [one, two] = await Promise.allSettled([save(create), save(create)]);
  assert.equal(one.status, 'fulfilled');
  assert.match(two.reason.message, /重新加载/);
  const name = '春节版 / 2027-01 · Release Candidate #2';
  await save({ revision: 1, type: 'version', value: { name, due: task.start } });
  await save({ revision: 2, type: 'task', id: 1, value: { ...task, versionId: 2 } });
  await save({ revision: 3, type: 'status', id: 1, value: 'done' });
  const data = await open()({ type: 'load' });
  assert.equal(data.versions[0].name, name);
  assert.equal(data.tasks[0].versionId, 2);
  assert.equal(data.tasks[0].progress, 100);
  assert.equal(data.tasks[0].note, task.note);
  assert.equal((await save({ revision: 4, type: 'delete', id: 1 })).tasks.length, 0);
  const file = path.join(dir, '.MaiLuo', 'schedule.json');
  await writeFile(file, '{');
  await assert.rejects(save(create));
  assert.equal(await readFile(file, 'utf8'), '{');
});

test('旧版本可更名、改交付日、归档和恢复，删除时一次迁移全部任务', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mailuo-versions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, '.MaiLuo');
  await mkdir(dir);
  const legacy = { ...emptySchedule(), revision: 1, versions: [{ id: 1, name: '旧版', due: task.end }] };
  await writeFile(path.join(dir, 'schedule.json'), JSON.stringify(legacy));
  const load = () => createScheduleStore(() => root)({ root, type: 'load' });
  let data = await load();
  assert.equal(data.versions[0].archived, false);
  const request = createScheduleStore(() => root);
  async function save(type, id, value) {
    data = await request({ root, type, id, value, revision: data.revision });
  }
  await save('version', null, { name: '二期', due: task.end });
  assert.equal(data.versions[1].archived, false);
  for (const versionId of [1, 0, 1, 2]) await save('task', null, { ...task, versionId });
  await save('progress', 3, 100);
  await save('dates', 1, { start: task.end, end: task.end });
  const original = data.tasks;
  for (const name of ['  ', ' 二期 ']) await assert.rejects(save('versionEdit', 1, { name, due: task.end }), /版本号/);
  await assert.rejects(save('versionEdit', 1, { name: '一期', due: '2027-02-29' }), /交付日期/);
  await assert.rejects(save('versionArchive', 1, 'false'), /归档/);
  for (const id of [0, 999]) await assert.rejects(save('versionDelete', id), /版本不存在/);
  await save('versionEdit', 1, { name: ' 春节版 ', due: task.start });
  await save('versionArchive', 1, true);
  assert.deepEqual(data.versions[0], { id: 1, name: '春节版', due: task.start, archived: true });
  assert.deepEqual(data.tasks, original);
  await assert.rejects(save('task', null, { ...task, versionId: 1 }), /已归档/);
  await assert.rejects(save('task', 2, { ...task, versionId: 1 }), /已归档/);
  assert.deepEqual(await load(), data);
  await save('task', 1, { ...original[0], note: '更新备注' });
  await save('versionArchive', 1, false);
  assert.equal(data.versions[0].archived, false);
  assert.deepEqual(data.tasks, original.map(t => t.id === 1 ? { ...t, note: '更新备注' } : t));
  const before = data;
  await save('versionDelete', 1);
  assert.deepEqual(await load(), {
    ...before, revision: before.revision + 1, versions: [before.versions[1]],
    tasks: before.tasks.map(t => t.versionId === 1 ? { ...t, versionId: 0 } : t),
  });
});

test('拖动仅移动同版本的指定任务，保留编号、日期和其他任务的相对位置', () => {
  let data = emptySchedule();
  function apply(action) {
    data = changeSchedule(data, { ...action, revision: data.revision });
  }
  apply({ type: 'version', value: { name: '一期', due: task.end } });
  for (const versionId of [1, 0, 1, 1]) apply({ type: 'task', value: { ...task, versionId } });
  const original = [...data.tasks];
  apply({ type: 'reorder', id: 1, value: { targetId: 4, after: true } });
  assert.deepEqual(data.tasks, [original[1], original[2], original[3], original[0]]);
  apply({ type: 'reorder', id: 4, value: { targetId: 3, after: false } });
  assert.deepEqual(data.tasks.map(t => t.id), [2, 4, 3, 1]);
  for (const targetId of [1, 2, 100]) {
    assert.throws(() => apply({ type: 'reorder', id: 1, value: { targetId, after: false } }), /同一版本/);
  }
});

test('按当前项目隔离，切换时拒绝旧项目请求，不读写全局排期', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mailuo-projects-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = path.join(dir, 'a'), b = path.join(dir, 'b');
  await Promise.all([mkdir(a), mkdir(b)]);
  let root = '';
  const request = createScheduleStore(() => root);
  await assert.rejects(request({ type: 'load', root }), /选择项目/);
  root = a;
  await request({ type: 'task', root, revision: 0, value: task });
  root = b;
  assert.deepEqual(await request({ type: 'load', root }), emptySchedule());
  await request({ type: 'version', root, revision: 0, value: { name: '项目 B', due: task.end } });
  await assert.rejects(request({ type: 'delete', root: a, id: 1, revision: 1 }), /项目已切换/);
  assert.equal((await request({ type: 'load', root })).versions[0].name, '项目 B');
  root = a;
  assert.equal((await request({ type: 'load', root })).tasks[0].name, task.name);
  await assert.rejects(readFile(path.join(dir, 'schedule.json')), { code: 'ENOENT' });
});

test('状态来回切换保留历史进度，日期边界与非法入参有明确校验', () => {
  const start = { ...task, status: 'doing', progress: 75, lastProgress: 0 };
  const todo = withStatus(start, 'todo');
  assert.equal(todo.lastProgress, 75);
  const back = withStatus(todo, 'doing');
  assert.equal(back.progress, 75);
  const done = withStatus(back, 'done');
  assert.equal(done.lastProgress, 75);

  const lateZero = withProgress({ ...task, status: 'late', progress: 80, lastProgress: 0 }, 0);
  assert.equal(lateZero.status, 'todo');
  assert.equal(lateZero.lastProgress, 80);
  assert.equal(withStatus(lateZero, 'late').progress, 80);

  assert.equal(validDay('0000-01-01'), false);
  assert.equal(addDays(MAX_DAY, 5), MAX_DAY);
  assert.equal(addDays(MIN_DAY, -5), MIN_DAY);

  assert.throws(() => changeSchedule(emptySchedule(), { revision: 0, type: 'task', value: null }), /任务数据无效/);
  assert.throws(() => changeSchedule(emptySchedule(), { revision: 0, type: 'task', value: { ...task, name: 123 } }), /任务名称/);
  assert.throws(() => changeSchedule(emptySchedule(), { revision: 0, type: 'version', value: { name: '\u200b', due: task.start } }), /版本号/);
  assert.throws(() => changeSchedule(emptySchedule(), { revision: 0, type: 'task', value: { ...task, status: 'done', progress: 50 } }), /已完成的进度须为 100%/);
  assert.throws(() => changeSchedule(emptySchedule(), { revision: 0, type: 'task', value: { ...task, status: 'doing', progress: 100 } }), /进度为 100% 时状态须为已完成/);
  assert.throws(() => changeSchedule(emptySchedule(), { revision: 0, type: 'task', value: { ...task, status: 'todo', progress: 20 } }), /待开始的进度须为 0%/);
});

test('损坏文件重复加载只保留一份备份，且路径归一化与切换项目不误拒在途保存', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mailuo-edges-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  await Promise.all([mkdir(path.join(a, '.mailuo'), { recursive: true }), mkdir(b)]);
  await writeFile(path.join(a, '.mailuo', 'schedule.json'), '{broken');

  let root = `${a}${path.sep}`;
  const request = createScheduleStore(() => root);
  await assert.rejects(request({ type: 'load', root: a }), /已备份/);
  await assert.rejects(request({ type: 'load', root: a }), /已备份/);
  const backups = (await readdir(path.join(a, '.mailuo'))).filter(n => n.startsWith('schedule.json.corrupt-'));
  assert.equal(backups.length, 1);

  await writeFile(path.join(a, '.mailuo', 'schedule.json'), JSON.stringify(emptySchedule()));
  const first = request({ type: 'task', root: a, revision: 0, value: task });
  root = b;
  const second = request({ type: 'version', root: b, revision: 0, value: { name: 'B1', due: task.end } });
  const [resA, resB] = await Promise.all([first, second]);
  assert.equal(resA.tasks[0].name, task.name);
  assert.equal(resB.versions[0].name, 'B1');
  await request.flush(500);
});

test('排期导出支持 CSV/Markdown/JSON，处理公式转义、归档过滤、已完成不计超期与文件名安全', () => {
  let data = emptySchedule();
  const apply = action => { data = changeSchedule(data, { ...action, revision: data.revision }); };
  apply({ type: 'version', value: { name: '春节/版:1', due: '2026-12-31' } });
  apply({ type: 'version', value: { name: '旧归档', due: '2026-12-20' } });
  apply({ type: 'task', value: { ...task, versionId: 1, name: '=SUM(A1:A2)', note: '第一行\n带|竖线,引号"测"' } });
  apply({ type: 'task', value: { ...task, versionId: 1, status: 'done', progress: 100, note: '' } });
  apply({ type: 'task', value: { ...task, versionId: 2, name: '归档任务' } });
  apply({ type: 'versionArchive', id: 2, value: true });
  apply({ type: 'task', value: { ...task, versionId: 0, name: '未分配任务' } });

  assert.equal(sanitizeFileName('春节/版:1*?"<>|'), '春节-版-1');
  assert.equal(buildScheduleFileName({ projectName: 'demo', scopeName: '春节/版:1', ext: 'csv', day: '2026-12-26' }), 'demo-春节-版-1-排期-2026-12-26.csv');

  const csvDefault = formatScheduleCsv(data, { versionId: -1, includeArchived: false });
  assert.ok(csvDefault.startsWith('\uFEFF'), 'CSV must include UTF-8 BOM');
  assert.ok(csvDefault.includes("'=SUM(A1:A2)"), 'CSV must neutralize formula injection');
  assert.ok(csvDefault.includes('"第一行\n带|竖线,引号""测"""'), 'CSV must escape quotes and newlines');
  assert.ok(csvDefault.includes(',是,,'), 'unfinished task past due should be overdue');
  assert.ok(csvDefault.includes(',否,,'), 'done task past due should not be overdue');
  assert.ok(!csvDefault.includes('归档任务'), 'archived version excluded by default');
  assert.ok(csvDefault.includes('未分配任务'), 'unassigned tasks included in all-versions export');

  const csvAll = formatScheduleCsv(data, { versionId: -1, includeArchived: true });
  assert.ok(csvAll.includes('归档任务') && csvAll.includes('已归档'));

  const md = formatScheduleMarkdown(data, { projectName: 'demo', versionId: 1, day: '2026-12-26' });
  assert.ok(md.includes('# demo · 任务排期') && md.includes('## 春节/版:1') && md.includes('1 项超期'));
  assert.ok(md.includes('第一行<br>带\\|竖线,引号"测"'));
  assert.ok(!md.includes('归档任务') && !md.includes('未分配任务'));

  const jsonBackup = JSON.parse(formatScheduleJson(data, { versionId: -1, includeArchived: true }));
  assert.deepEqual(jsonBackup, data);
  const jsonSingle = JSON.parse(formatScheduleJson(data, { versionId: 1, day: '2026-12-26' }));
  assert.equal(jsonSingle.versions.length, 1);
  assert.equal(jsonSingle.tasks.length, 2);
});
