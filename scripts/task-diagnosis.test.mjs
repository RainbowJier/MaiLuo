import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseTask, safeDiagnosisPath } from '../src/task-diagnosis.js';

const diagnosis = (error, extra = {}) => diagnoseTask({ task: { id:'T2', deps:[] }, status:'failed', record:{ error }, ...extra });

test('识别八类问题与未知兜底，并保留原始证据', () => {
  const cases = [
    ['修改超出负责文件范围 src/a.js', 'scope'],
    ["Cannot find module 'vue'", 'dependency'],
    ['需求存在矛盾，请澄清', 'requirement'],
    ['HTTP 503 服务不可用', 'service'],
    ['测试失败：AssertionError', 'test'],
    ['编译失败：类型不匹配', 'compile'],
    ['无法执行测试，需要后续验证', 'verification'],
    ['未能运行 mvn verify、npm run build 及手工走查。', 'verification'],
    ['Tests run: 4, Failures: 1, Errors: 0', 'test'],
    ['npm run build · failed', 'compile'],
    ['意料之外的错误', 'unknown'],
  ];
  for (const [error, kind] of cases) {
    const result = diagnosis(error);
    assert.equal(result.kind, kind, error);
    assert.ok(result.evidence.includes(error));
    assert.ok(result.title && result.suggestion);
  }
  const blocked = diagnoseTask({ task:{deps:['T1','T3']}, status:'blocked', statusById:{T1:'partial',T3:'done'} });
  assert.equal(blocked.kind, 'upstream');
  assert.deepEqual(blocked.upstream, ['T1']);
  assert.equal(diagnosis('', {status:'done'}), null);
  assert.equal(diagnosis('', {status:'canceled'}), null);
});

test('范围预填仅使用明确越界且安全的项目相对路径', () => {
  const result = diagnosis('修改超出负责文件范围 src/a.js、../secret、C:\\outside.js、.git/config、src/b.js', {
    result: {review:{files:[{name:'src/c.js',outside:true},{name:'src/inside.js',outside:false},{name:'/etc/passwd',outside:true}]}}
  });
  assert.deepEqual(result.files, ['src/c.js','src/a.js','src/b.js']);
  for (const path of ['/a','../a','a/../b','C:\\a','.GIT/config','a//b','a/*','a\nfoo']) assert.equal(safeDiagnosisPath(path), '');
  assert.equal(safeDiagnosisPath('src\\main.js'), 'src/main.js');
});

test('结果说明和后续验证项可诊断，证据去重且空输入安全', () => {
  const result = diagnosis('任务未完成', { status:'partial', result:{notes:'任务未完成',nextSteps:['未运行测试，请手动验证']} });
  assert.equal(result.kind, 'verification');
  assert.deepEqual(result.evidence, ['任务未完成','未运行测试，请手动验证']);
  assert.equal(diagnoseTask({status:'failed'}).kind, 'unknown');
});
