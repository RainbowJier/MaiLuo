import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import { MAX_IMAGES, MAX_IMAGE_BYTES } from '../shared/schedule-images.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MAX_DAY, MIN_DAY, addDays, calendarDay, localDay, workdaysBetween, workdayEnd, daysBetween, weekStart, validDay, withStatus, withProgress, emptySchedule, changeSchedule, validateSchedule } from '../shared/schedule.mjs';
import { buildScheduleFileName, formatScheduleCsv, formatScheduleJson, formatScheduleMarkdown, sanitizeFileName } from '../shared/schedule-export.mjs';
import {
  extractJsonObject,
  normalizeImportDay,
  matchBoardVersion,
  normalizeScheduleImportPlan,
  buildImportBatchPayload,
} from '../shared/schedule-import.mjs';
import { createScheduleStore } from '../electron/main/schedule-store.mjs';
import { analyzeScheduleImport } from '../electron/main/schedule-import.mjs';

const task = { name: '准备发布说明', start: '2026-12-31', end: '2027-01-02', note: '手动排期', versionId: 0, status: 'doing', progress: 45 };

test('北京时间跨日，假期和周末不计工期，调休补班计入', () => {
  assert.equal(localDay(new Date('2026-12-31T15:59:59Z')), '2026-12-31');
  assert.equal(localDay(new Date('2026-12-31T16:00:00Z')), '2027-01-01');
  assert.equal(calendarDay('2025-02-01').holiday, '春节');
  assert.equal(calendarDay('2026-10-10').makeup, true);
  assert.equal(workdaysBetween('2026-10-01', '2026-10-07'), 0);
  assert.equal(workdaysBetween('2026-10-08', '2026-10-11'), 3);
  assert.equal(workdaysBetween('2027-02-05', '2027-02-14'), 1);
  assert.equal(workdaysBetween('2026-12-28', '2027-01-10'), 9);
  assert.equal(workdayEnd('2026-12-31', 2), '2027-01-04');
  assert.equal(workdayEnd('2026-10-01', 3), '2026-10-10');
  assert.equal(calendarDay('2028-01-01').known, false);
  assert.equal(workdaysBetween('2028-01-01', '2028-01-07'), 5);
  assert.throws(() => workdayEnd(MAX_DAY, 2), /超出/);
});

test('按工作日推算导入工期并保留手填日期，导出工期扣除放假日', () => {
  const plan = normalizeScheduleImportPlan({ tasks: [
    { name: '跨年', start: task.start, durationWorkdays: 2, end: '' },
    { ...task, durationWorkdays: 2 },
  ] }, emptySchedule());
  assert.equal(plan.tasks[0].end, '2027-01-04');
  assert.equal(plan.tasks[1].end, task.end);
  const data = changeSchedule(emptySchedule(), { type: 'task', revision: 0, value: task });
  assert.match(formatScheduleCsv(data), /2026-12-31,2027-01-02,1,/);
  assert.ok(formatScheduleMarkdown(data).includes('2027-01-02 | 1 天 |'));
});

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

test('分配人兼容旧任务，去除首尾空白后最多 40 字，编辑可保留、替换或清空', () => {
  const legacy = { ...emptySchedule(), revision: 1, taskSeq: 1,
    versions: [{ id: 1, name: '旧版', due: task.end }], tasks: [{ ...task, id: 1, lastProgress: 0 }] };
  const loaded = validateSchedule(legacy);
  assert.equal(loaded.tasks[0].assignee, '');
  assert.equal(loaded.versions[0].archived, false);
  assert.equal(legacy.tasks[0].assignee, undefined);

  const name = '张'.repeat(40);
  const board = changeSchedule(emptySchedule(), { revision: 0, type: 'task', value: { ...task, assignee: ` ${name} ` } });
  const edit = fields => changeSchedule(board, { revision: 1, type: 'task', id: 1, value: { ...task, ...fields } }).tasks[0];
  assert.equal(board.tasks[0].assignee, name);
  assert.equal(edit({ note: '修改备注' }).assignee, name);
  assert.equal(edit({ assignee: ' 李 明 ' }).assignee, '李 明');
  for (const assignee of ['', ' \t ']) assert.equal(edit({ assignee }).assignee, '');
  for (const assignee of [null, 123, {}, `${name}张`]) assert.throws(() => edit({ assignee }), /分配人/);
});

test('导出分配人时防止 CSV 公式、转义表格分隔符和换行，JSON 保留原值', () => {
  const assignee = '@张,"三"|甲\r\n乙';
  const board = changeSchedule(emptySchedule(), { revision: 0, type: 'task', value: { ...task, assignee } });
  const csv = formatScheduleCsv(board);
  assert.ok(csv.includes('任务名称,分配人,状态'));
  assert.ok(csv.includes(`准备发布说明,"'@张,""三""|甲\r\n乙",进行中`));
  const md = formatScheduleMarkdown(board);
  assert.ok(md.includes('| 任务名称 | 分配人 | 状态 |'));
  assert.ok(md.includes('| 准备发布说明 | @张,"三"\\|甲<br>乙 | 进行中 |'));
  for (const options of [{ versionId: 0 }, { includeArchived: true }]) {
    assert.equal(JSON.parse(formatScheduleJson(board, options)).tasks[0].assignee, assignee);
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

const png = { name: '../截图.png', type: 'image/png', bytes: Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10) };
const jpeg = { name: '照片.jpg', type: 'image/jpeg', bytes: Uint8Array.of(255, 216, 255, 224) };
const webp = { name: '图.webp', type: 'image/webp', bytes: new TextEncoder().encode('RIFF0000WEBP') };

async function imageStore(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'mailuo-images-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, '.MaiLuo');
  const folder = path.join(dir, 'schedule-images');
  const store = createScheduleStore(() => root);
  const request = action => store({ root, ...action });
  const save = (revision, images, id) => request({ type: 'task', revision, id, value: { ...task, images } });
  const read = (id, imageId) => request({ type: 'image', id, imageId });
  return { root, dir, folder, request, save, read };
}

test('任务图片独立存储，重载、混排、保留、清空和删除只影响本任务', async t => {
  const { root, folder, save, read, request } = await imageStore(t);
  const first = await save(0, [png, jpeg]);
  const [a, b] = first.tasks[0].images;
  assert.deepEqual(a, { id: a.id, name: png.name, type: png.type });
  assert.deepEqual(await createScheduleStore(() => root)({ root, type: 'load' }), first);
  assert.deepEqual(await read(1, a.id), png.bytes);
  const other = (await save(1, [png])).tasks[1].images[0];
  await assert.rejects(read(1, other.id), /不存在/);
  await assert.rejects(read(1, '../schedule.json'), /不存在/);
  await assert.rejects(save(2, [{ id: other.id }], 1), /图片/);
  await assert.rejects(save(2, [{ id: a.id }, { id: a.id }], 1), /重复/);
  const mixed = (await save(2, [{ id: b.id }, webp, { id: a.id }], 1)).tasks[0].images;
  assert.deepEqual(mixed.map(i => i.name), [jpeg.name, webp.name, png.name]);
  assert.deepEqual(await read(1, mixed[1].id), webp.bytes);
  assert.deepEqual((await save(3, undefined, 1)).tasks[0].images, mixed);
  await save(4, [{ id: b.id }], 1);
  assert.deepEqual((await readdir(folder)).sort(), [b.id, other.id].sort());
  assert.deepEqual(await read(1, b.id), jpeg.bytes);
  await request({ type: 'delete', revision: 5, id: 1 });
  assert.deepEqual(await readdir(folder), [other.id]);
  assert.deepEqual(await read(2, other.id), png.bytes);
  await save(6, [], 2);
  assert.deepEqual(await readdir(folder), []);
});

test('图片校验和排期写入失败均不遗留新图，不破坏旧图', async t => {
  const { dir, folder, save, read, request } = await imageStore(t);
  const first = await save(0, [png]);
  const [image] = first.tasks[0].images;
  const oversized = new Uint8Array(MAX_IMAGE_BYTES + 1);
  oversized.set(png.bytes);
  for (const invalid of [null, {}, new Array(MAX_IMAGES + 1).fill(png), [jpeg, { ...png, name: ' ' }],
    [jpeg, { ...png, type: jpeg.type }], [{ ...png, bytes: oversized }], [{ ...png, bytes: [...png.bytes] }],
    [{ ...png, id: image.id }], [{ ...png, type: 'image/gif' }]]) {
    await assert.rejects(save(1, invalid, 1), /图片/);
  }
  await assert.rejects(save(0, [webp], 1), /重新加载/);
  for (const bad of [{ ...image, id: '../schedule.json' }, { ...image, bytes: [] }, { ...image, type: 'text/html' }]) {
    assert.throws(() => validateSchedule({ ...first, tasks: [{ ...first.tasks[0], images: [bad] }] }), /图片/);
  }
  // 占用 JSON 存储的第二个临时文件路径，模拟图片已写完、排期提交失败。
  await mkdir(path.join(dir, `schedule.json.${process.pid}.2.tmp`));
  await assert.rejects(save(1, [webp, jpeg], 1));
  assert.deepEqual(await readdir(folder), [image.id]);
  assert.deepEqual(await request({ type: 'load' }), first);
  assert.deepEqual(await read(1, image.id), png.bytes);
  await writeFile(path.join(folder, image.id), jpeg.bytes);
  await assert.rejects(read(1, image.id), /格式/);
  await writeFile(path.join(folder, image.id), oversized);
  await assert.rejects(read(1, image.id), /过大/);
});

test('拒绝图片硬链接和目录联接，删除任务不会沿链接清理', async t => {
  const { root, folder, save, read, request } = await imageStore(t);
  const [{ id }] = (await save(0, [png])).tasks[0].images;
  const alias = path.join(root, 'alias');
  await link(path.join(folder, id), alias);
  await assert.rejects(read(1, id), /链接/);
  await rm(alias);
  const outside = path.join(root, 'outside');
  await rename(folder, outside);
  await symlink(outside, folder, 'junction');
  await assert.rejects(read(1, id), /链接/);
  await assert.rejects(save(1, [jpeg], 1), /链接/);
  await request({ type: 'delete', revision: 1, id: 1 });
  assert.deepEqual(await readdir(outside), [id]);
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

test('importBatch 原子创建多版本与多任务，满足 revision/taskSeq 约束并拒绝非法输入', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mailuo-import-batch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const request = createScheduleStore(() => dir);
  const run = action => request({ ...action, root: dir });

  let board = await run({ type: 'load' });
  board = await run({ type: 'version', revision: board.revision, value: { name: 'v1.4.3', due: '2027-01-10' } });
  board = await run({ type: 'version', revision: board.revision, value: { name: '旧归档', due: '2026-12-20' } });
  board = await run({ type: 'versionArchive', id: 2, revision: board.revision, value: true });

  const imported = await run({
    type: 'importBatch',
    revision: board.revision,
    value: {
      versions: [{ key: 'new-1', name: 'v2.0', due: '2027-01-25' }],
      tasks: [
        { name: '补齐权限校验', versionId: 1, start: '2027-01-02', end: '2027-01-04', status: 'doing', progress: 40, lastProgress: 40, note: '现有版本' },
        { name: '看板统计接口', versionId: null, newVersionKey: 'new-1', start: '2027-01-08', end: '2027-01-12', status: 'todo', progress: 0, lastProgress: 0, note: '' },
        { name: '报表导出联调', versionId: null, newVersionKey: 'new-1', start: '2027-01-13', end: '2027-01-15', status: 'done', progress: 100, lastProgress: 0, note: '' },
        { name: '临时调研', versionId: 0, start: '2027-01-03', end: '2027-01-03', status: 'late', progress: 25, lastProgress: 25, note: '' },
      ],
    },
  });

  const v2 = imported.versions.find(v => v.name === 'v2.0');
  assert.ok(v2 && v2.id > 0 && v2.id <= imported.revision, 'created version id must satisfy revision invariant');
  assert.equal(imported.tasks.length, 4);
  assert.ok(imported.taskSeq <= imported.revision, 'taskSeq must not exceed revision');
  assert.deepEqual(
    imported.tasks.filter(item => item.versionId === v2.id).map(item => item.name),
    ['看板统计接口', '报表导出联调'],
  );

  // 重新实例化 store 加载磁盘文件，确保落盘数据完整通过 validateSchedule。
  const reloaded = await createScheduleStore(() => dir)({ type: 'load', root: dir });
  assert.deepEqual(reloaded, imported);

  assert.throws(() => changeSchedule(imported, { type: 'importBatch', revision: imported.revision, value: { versions: [], tasks: [] } }), /1 至 100 项任务/);
  assert.throws(() => changeSchedule(imported, { type: 'importBatch', revision: imported.revision - 1, value: { versions: [], tasks: [task] } }), /重新加载/);
  assert.throws(() => changeSchedule(imported, { type: 'importBatch', revision: imported.revision, value: { versions: [{ key: 'dup', name: '旧归档', due: '2027-02-01' }], tasks: [{ ...task, versionId: null, newVersionKey: 'dup' }] } }), /已存在/);
  assert.throws(() => changeSchedule(imported, { type: 'importBatch', revision: imported.revision, value: { versions: [], tasks: [{ ...task, versionId: 2 }] } }), /已归档/);
  assert.throws(() => changeSchedule(imported, { type: 'importBatch', revision: imported.revision, value: { versions: [], tasks: [{ ...task, versionId: null, newVersionKey: 'missing' }] } }), /所属新建版本不存在/);
  await request.flush(500);
});

test('AI 导入解析器支持 JSON 提取、跨年日期、版本模糊匹配、归档拦截、日期进度修复与载荷裁剪', () => {
  assert.deepEqual(extractJsonObject('结果如下：\n```json\n{"tasks":[{"name":"A"}]}\n```\n请查收'), { tasks: [{ name: 'A' }] });
  assert.deepEqual(extractJsonObject('前缀 {"summary":"ok","tasks":[]} 后缀'), { summary: 'ok', tasks: [] });
  assert.equal(extractJsonObject('纯文本无对象'), null);

  assert.equal(normalizeImportDay('2026-12-31', '2026-12-28'), '2026-12-31');
  assert.equal(normalizeImportDay('2027/1/5', '2026-12-28'), '2027-01-05');
  assert.equal(normalizeImportDay('1月5日', '2026-12-28'), '2027-01-05');
  assert.equal(normalizeImportDay('2026-02-29', '2026-12-28'), '');

  const board = {
    versions: [
      { id: 1, name: 'v1.4.3', due: '2027-01-10', archived: false },
      { id: 2, name: '旧归档', due: '2026-12-01', archived: true },
    ],
    tasks: [
      { id: 1, versionId: 1, name: '登录鉴权重构', start: '2026-12-28', end: '2026-12-30', status: 'doing', progress: 50, lastProgress: 50, note: '' },
    ],
  };

  assert.equal(matchBoardVersion('1.4.3', board.versions).kind, 'active');
  assert.equal(matchBoardVersion('V1.4.3', board.versions).version.id, 1);
  assert.equal(matchBoardVersion('旧归档', board.versions).kind, 'archived');
  assert.equal(matchBoardVersion('未分配', board.versions).kind, 'unassigned');
  assert.deepEqual(matchBoardVersion('v2.0', board.versions), { kind: 'new', name: 'v2.0' });

  const autoPlan = normalizeScheduleImportPlan({
    summary: '自动归属测试',
    versions: [{ name: 'v2.0', due: '' }],
    tasks: [
      { name: '登录鉴权重构', versionName: '1.4.3', start: '2027-01-02', end: '2027-01-01', status: 'done', progress: 20 },
      { name: '旧版补丁', versionName: '旧归档', start: '', end: '', status: 'todo', progress: 40 },
      { name: '数据大屏', versionName: 'v2.0', start: '1月5日', end: '1月12日', status: 'doing', progress: 100 },
      { name: '未指定版本任务', versionName: '', start: '2027-01-03', end: '2027-01-04', status: 'late', progress: '65%' },
    ],
    warnings: [],
  }, board, { today: '2026-12-28', defaultVersionId: 1, versionMode: 'auto' });

  assert.equal(autoPlan.versions.length, 1);
  assert.deepEqual(autoPlan.versions[0], { key: 'new-1', name: 'v2.0', due: '2027-01-12' });

  const [t1, t2, t3, t4] = autoPlan.tasks;
  assert.equal(t1.versionId, 1);
  assert.equal(t1.duplicate, true);
  assert.equal(t1.start, '2027-01-01');
  assert.equal(t1.end, '2027-01-02');
  assert.equal(t1.status, 'done');
  assert.equal(t1.progress, 100);

  assert.equal(t2.versionId, 0);
  assert.equal(t2.newVersionKey, null);
  assert.equal(t2.start, '2026-12-28');
  assert.equal(t2.end, '2026-12-28');
  assert.equal(t2.status, 'doing');
  assert.equal(t2.progress, 40);

  assert.equal(t3.newVersionKey, 'new-1');
  assert.equal(t3.start, '2027-01-05');
  assert.equal(t3.end, '2027-01-12');
  assert.equal(t3.status, 'done');
  assert.equal(t3.progress, 100);

  assert.equal(t4.versionId, 1);
  assert.equal(t4.status, 'late');
  assert.equal(t4.progress, 65);
  assert.ok(autoPlan.warnings.some(w => w.includes('已归档')));
  assert.ok(autoPlan.warnings.some(w => w.includes('起止日期倒置')));

  // 取消勾选新建版本的任务后，裁剪后的 payload 不应包含悬空新建版本。
  const pruned = buildImportBatchPayload(autoPlan, [t1.tempId, t4.tempId]);
  assert.equal(pruned.versions.length, 0);
  assert.equal(pruned.tasks.length, 2);

  // force 模式全部归入指定版本，不新建版本。
  const forcedPlan = normalizeScheduleImportPlan({
    tasks: [{ name: '强制归入任务', versionName: 'v9.9', start: '2027-01-02', end: '2027-01-03', status: 'todo', progress: 0 }],
  }, board, { today: '2026-12-28', defaultVersionId: 1, versionMode: 'force' });
  assert.equal(forcedPlan.versions.length, 0);
  assert.equal(forcedPlan.tasks[0].versionId, 1);
});

test('主进程 analyzeScheduleImport 使用无头 ephemeral/none 策略调用 Pi Provider 并支持取消与错误传播', async () => {
  let capturedSpec = null;
  const okProvider = {
    async *execute(spec) {
      capturedSpec = spec;
      yield {
        type: 'result',
        isError: false,
        text: '```json\n{"summary":"识别 1 项任务","versions":[{"name":"v2.1","due":"2027-01-20"}],"tasks":[{"name":"接入单点登录","versionName":"v2.1","start":"2027-01-05","end":"2027-01-08","status":"doing","progress":30,"note":"负责人：张三"}]}\n```',
      };
    },
  };

  const plan = await analyzeScheduleImport(okProvider, {
    text: 'v2.1 接入单点登录 1月5日到1月8日 进行中30%',
    today: '2026-12-28',
    model: 'claude-test',
    board: { versions: [{ id: 1, name: 'v1.4.3', due: '2027-01-10', archived: false }], tasks: [] },
    defaultVersionId: 0,
    versionMode: 'auto',
  });

  assert.equal(capturedSpec.session.mode, 'ephemeral');
  assert.equal(capturedSpec.toolPolicy.mode, 'none');
  assert.equal(capturedSpec.model, 'claude-test');
  assert.ok(capturedSpec.userPrompt.includes('v1.4.3'));
  assert.equal(plan.versions.length, 1);
  assert.equal(plan.versions[0].name, 'v2.1');
  assert.equal(plan.tasks[0].newVersionKey, 'new-1');
  assert.equal(plan.tasks[0].progress, 30);

  const errProvider = {
    async *execute() {
      yield { type: 'result', isError: true, errors: ['模型配额不足'] };
    },
  };
  await assert.rejects(
    analyzeScheduleImport(errProvider, { text: '测试任务', board: emptySchedule() }),
    /模型配额不足/,
  );

  const ac = new AbortController();
  ac.abort();
  const abortProvider = {
    async *execute(_spec, signal) {
      signal.throwIfAborted();
      yield { type: 'result', text: '{}' };
    },
  };
  await assert.rejects(
    analyzeScheduleImport(abortProvider, { text: '测试取消', board: emptySchedule() }, ac.signal),
    { name: 'AbortError' },
  );
});
