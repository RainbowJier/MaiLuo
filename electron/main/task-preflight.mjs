import path from 'node:path';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { analyzeTaskPlan, normalizeTaskFilePath } from '../../src/tasks.js';

const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec('git', args, { cwd, timeout: 15000, maxBuffer: 8 * 1024 * 1024, windowsHide: true })).stdout.trim();

async function hasCommand(name) {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) for (const ext of extensions) {
    try { await access(path.join(dir, name + ext), process.platform === 'win32' ? constants.F_OK : constants.X_OK); return true; } catch { /* try next */ }
  }
  return false;
}

/** Inspect committed content only: task worktrees do not include the user's dirty files. */
export async function inspectTaskPreflight({ cwd, plan, baseRef = 'HEAD', frontendRel = '', backendRel = '' }) {
  const blockers = [], warnings = [], suggestions = [], checks = [];
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : [];
  const analysis = analyzeTaskPlan(plan);
  for (const issue of analysis.depIssues) blockers.push(issue.message);
  for (const conflict of analysis.fileConflicts) blockers.push(`并行文件冲突：${conflict.file || JSON.stringify(conflict)}`);
  if (!tasks.length) blockers.push('任务计划为空');
  if (new Set(tasks.map(t => t.id)).size !== tasks.length) blockers.push('任务编号重复');
  if (!blockers.length) checks.push('任务依赖有效，未发现循环依赖或并行文件冲突');
  let root, prefix, base, files;
  try {
    if (baseRef !== 'HEAD' && !/^[a-f\d]{40,64}$/i.test(baseRef)) throw new Error('基准提交无效');
    root = await git(cwd, 'rev-parse', '--show-toplevel');
    prefix = await git(cwd, 'rev-parse', '--show-prefix');
    base = await git(cwd, 'rev-parse', '--verify', `${baseRef}^{commit}`);
    files = (await git(root, 'ls-tree', '-rz', '--name-only', base, '--', prefix || '.')).split('\0').filter(Boolean);
    const dirty = await git(cwd, 'status', '--porcelain', '--untracked-files=normal');
    if (dirty) warnings.push('当前工作区有未提交或未跟踪的内容；隔离工作树只包含基准提交。');
  } catch (e) {
    return { ok: false, blockers: [...blockers, `无法读取 Git 基准：${e.message}`], warnings, suggestions };
  }
  const relative = files.map(f => f.slice(prefix.length));
  const manifestIn = (rel, name) => relative.includes([(rel === '(根目录)' ? '' : rel).replace(/\\/g, '/').replace(/^\.\/?|\/$/g, ''), name].filter(Boolean).join('/'));
  const nodeProject = (frontendRel ? [frontendRel] : ['', 'frontend']).some(rel => manifestIn(rel, 'package.json'));
  const mavenDirs = backendRel ? [backendRel] : ['', 'backend'];
  const mavenProject = mavenDirs.some(rel => manifestIn(rel, 'pom.xml'));
  if (nodeProject) {
    if (await hasCommand('node')) checks.push('已找到 Node.js');
    else blockers.push('项目包含 package.json，但 PATH 中未找到 Node.js。');
  }
  if (nodeProject && !(await hasCommand('npm'))) warnings.push('项目包含 package.json，但 PATH 中未找到 npm；请核对项目使用的包管理器。');
  let javaHomeValid = false;
  if (mavenProject && process.env.JAVA_HOME) {
    try { await access(path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'), process.platform === 'win32' ? constants.F_OK : constants.X_OK); javaHomeValid = true; } catch { /* fall back to PATH */ }
  }
  if (mavenProject && !(await hasCommand('java')) && !javaHomeValid) blockers.push('项目包含 pom.xml，但未找到可用的 Java 或 JAVA_HOME。');
  if (mavenProject) {
    if (await hasCommand('mvn')) checks.push('已找到 Maven');
    else if (mavenDirs.some(rel => manifestIn(rel, process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw'))) warnings.push('仅找到 Maven Wrapper，内置 Maven 验证需要 PATH 中的 mvn。');
    else blockers.push('项目包含 pom.xml，但未找到 Maven 或项目 Maven Wrapper。');
  }
  const javaFiles = relative.filter(f => f.endsWith('.java'));
  if (javaFiles.length > 500) warnings.push('Java 文件超过扫描上限，遗漏文件建议可能不完整。');
  const java = [];
  const scanFiles = javaFiles.slice(0, 500);
  for (let i = 0; i < scanFiles.length; i += 8) {
    const batch = await Promise.all(scanFiles.slice(i, i + 8).map(async file => {
      try { return { file, text: await git(root, 'show', `${base}:${prefix}${file}`) }; }
      catch { return { file, error: true }; }
    }));
    for (const item of batch) {
      if (item.error) warnings.push(`无法扫描 ${item.file}`);
      else java.push(item);
    }
  }
  const textOf = t => [t.title, t.desc, ...(t.accept || []), ...(t.files || [])].join(' ');
  const byId = new Map(tasks.map(t => [t.id, t]));
  const dependsOn = (task, id, seen = new Set()) => {
    if (seen.has(task.id)) return false;
    seen.add(task.id);
    return (task.deps || []).some(dep => dep === id || (byId.has(dep) && dependsOn(byId.get(dep), id, seen)));
  };
  for (const dto of java) {
    const required = [...dto.text.matchAll(/@(?:NotNull|NotBlank|NotEmpty)\b(?:\([^)]*\))?(?:\s*@\w+(?:\([^)]*\))?)*\s*(?:(?:private|public|protected|final)\s+)*(?:[\w.<>?,\[\]]+\s+)(\w+)/g)].map(m => m[1]);
    if (!required.length) continue;
    const dtoName = path.posix.basename(dto.file, '.java');
    for (const source of tasks) {
      const sourceText = textOf(source);
      if (!(source.files || []).some(f => normalizeTaskFilePath(f) === normalizeTaskFilePath(dto.file)) && !sourceText.includes(dtoName)) continue;
      // A task may describe request, response and query classes together. Only
      // explicit required-field declarations can add to the committed DTO.
      const planned = sourceText.split(/[；;。\n]/).filter(clause => clause.includes(dtoName))
        .flatMap(clause => [...clause.matchAll(/(?:\brequired\s+|必填(?:字段)?\s*|@Not(?:Null|Blank|Empty)\s+)([a-z]\w*)\b|\b([a-z]\w*)\s*(?:@Not(?:Null|Blank|Empty)|(?:设为|为)?必填|is required)/gi)]
          .map(m => m[1] || m[2]));
      const fields = [...new Set([...required, ...planned])];
      const downstream = tasks.filter(t => t !== source && dependsOn(t, source.id)
        && (/测试|\btests?\b/i.test(t.title) || t.files?.some(f => /(?:\/test\/|Test\.java$)/i.test(f)))
        && (!t.files?.length || t.files.some(f => f.endsWith('.java'))));
      const targets = downstream.length ? downstream : [source];
      for (const factory of java) {
        if (!/(?:test|fixture)/i.test(factory.file) || factory.file === dto.file) continue;
        // Inspect each returned map separately: unrelated factories in one file must not mask omissions.
        for (const map of factory.text.matchAll(/\bMap\s*<[^;{}]+>\s+(\w+)\s*=\s*[^;]+;([\s\S]{0,4000}?)\breturn\s+\1\s*;/g)) {
          if (/\n {0,4}\}/.test(map[2])) continue;
          const puts = new RegExp(`\\b${map[1]}\\.put\\(\\s*"(\\w+)"`, 'g');
          const keys = [...map[2].matchAll(puts)].map(m => m[1]);
          const shared = keys.filter(k => required.includes(k)).length;
          if (shared < 2 || shared < required.length / 2) continue;
          const absent = fields.filter(k => !keys.includes(k) && !/(Request|Response|Service|Controller|Test|Mapper|Repository|Dto|DTO)$/.test(k));
          if (!absent.length) continue;
          for (const task of targets) {
            if ((task.files || []).some(f => normalizeTaskFilePath(f) === normalizeTaskFilePath(factory.file))) continue;
            if (suggestions.some(s => s.taskId === task.id && s.file === factory.file)) continue;
            suggestions.push({ taskId: task.id, file: factory.file, evidence: `${source.id} 涉及 ${dto.file}；现有必填字段或计划中的候选字段 ${absent.join('、')} 未在 ${factory.file} 的请求 Map（${map[1]}）中发现。${task.id !== source.id ? `${task.id} 依赖 ${source.id}。` : ''}请核对字段及工厂与 DTO 的实际关系。` });
          }
        }
      }
    }
  }
  return { ok: blockers.length === 0, blockers, warnings, suggestions, checks, base, root, prefix };
}
