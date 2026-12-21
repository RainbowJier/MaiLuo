import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspectTaskPreflight } from '../electron/main/task-preflight.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function repo(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mailuo-preflight-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'Test');
  await mkdir(path.join(dir, 'src', 'test'), { recursive: true });
  await writeFile(path.join(dir, 'src', 'UserCreateRequest.java'), 'class UserCreateRequest { @NotBlank @Pattern(regexp="abc") private String username; @NotNull private Long roleId; }');
  await writeFile(path.join(dir, 'src', 'test', 'BaseApiTest.java'), 'class BaseApiTest { Map<String, Object> factory() { Map<String, Object> req = new HashMap<>(); req.put("username", name); req.put("roleId", id); return req; } }');
  git(dir, 'add', '.'); git(dir, 'commit', '-m', 'fixture');
  return dir;
}

test('uses committed base and suggests shared factory for a planned DTO field', async t => {
  const cwd = await repo(t);
  const plan = { tasks: [{ id: 'T4', title: 'Update UserCreateRequest with required deptId', files: ['src/UserCreateRequest.java'], deps: [] }] };
  const result = await inspectTaskPreflight({ cwd, plan });
  assert.equal(result.ok, true);
  assert.equal(result.base, git(cwd, 'rev-parse', 'HEAD'));
  assert.ok(result.suggestions.some(s => s.taskId === 'T4' && s.file === 'src/test/BaseApiTest.java' && s.evidence.includes('deptId')));
  await writeFile(path.join(cwd, 'src', 'test', 'BaseApiTest.java'), 'uncommitted change');
  const dirty = await inspectTaskPreflight({ cwd, plan });
  assert.ok(dirty.warnings.some(w => w.includes('未提交')));
  assert.deepEqual(dirty.suggestions, result.suggestions);
});

test('connects a planned required DTO field to a downstream integration test factory', async t => {
  const cwd = await repo(t);
  const plan = { tasks: [
    { id: 'T2', title: 'Add required deptId to UserCreateRequest', files: ['src/UserCreateRequest.java'], deps: [] },
    { id: 'T4', title: '后端集成测试', files: ['src/test/UserApiTest.java'], deps: ['T2'] },
  ] };
  const result = await inspectTaskPreflight({ cwd, plan });
  assert.ok(result.suggestions.some(s => s.taskId === 'T4' && s.file === 'src/test/BaseApiTest.java' && s.evidence.includes('deptId')));
});

test('keeps response fields and documentation tasks out of the integration test scope', async t => {
  const cwd = await repo(t);
  const plan = { tasks: [
    { id:'T3', title:'用户归属', desc:'UserCreateRequest 增加 deptId @NotNull；UserVO 增加 deptId 与 deptName', files:['src/UserCreateRequest.java'], deps:[] },
    { id:'T4', title:'后端集成测试', files:['src/test/UserApiTest.java'], deps:['T3'] },
    { id:'T7', title:'文档更新与全量回归验收', desc:'README 增加 DepartmentApiTest 测试说明', files:['README.md'], deps:['T3','T4'] },
  ] };
  const { suggestions } = await inspectTaskPreflight({cwd,plan});
  assert.deepEqual(suggestions.map(item => item.taskId),['T4']);
  assert.match(suggestions[0].evidence,/deptId/);
  assert.doesNotMatch(suggestions[0].evidence,/deptName/);
  plan.tasks[1].files.push('src/test/BaseApiTest.java');
  assert.deepEqual((await inspectTaskPreflight({cwd,plan})).suggestions,[]);
});

test('blocks missing dependencies and cycles', async t => {
  const cwd = await repo(t);
  const plan = { tasks: [
    { id: 'T1', title: 'one', files: [], deps: ['T2'] },
    { id: 'T2', title: 'two', files: [], deps: ['T1', 'missing'] },
  ] };
  const result = await inspectTaskPreflight({ cwd, plan });
  assert.equal(result.ok, false);
  assert.ok(result.blockers.some(s => s.includes('循环')));
  assert.ok(result.blockers.some(s => s.includes('不存在')));
});

test('rejects an invalid historical base', async t => {
  const cwd = await repo(t);
  const result = await inspectTaskPreflight({ cwd, plan: { tasks: [{ id: 'T1', title: 'one', files: [] }] }, baseRef: 'not-a-commit' });
  assert.equal(result.ok, false);
  assert.ok(result.blockers.some(s => s.includes('Git 基准')));
});
