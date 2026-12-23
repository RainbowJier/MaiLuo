import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { addDays, daysBetween, weekStart, validDay, withStatus, emptySchedule, changeSchedule } from '../shared/schedule.mjs';
import { createScheduleStore } from '../electron/main/schedule-store.mjs';
import { createJsonStore } from '../electron/main/json-store.mjs';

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
  const open = () => createScheduleStore(createJsonStore(dir));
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
  const file = path.join(dir, 'schedule.json');
  await writeFile(file, '{');
  await assert.rejects(save(create));
  assert.equal(await readFile(file, 'utf8'), '{');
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
