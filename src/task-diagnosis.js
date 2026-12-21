// Diagnosis is advisory: only explicit, safe project-relative paths are prefilled.
export function safeDiagnosisPath(value) {
  if (typeof value !== 'string') return '';
  const path = value.trim().replaceAll('\\', '/');
  if (!path || /[\s\x00-\x1f\x7f:*?"<>|]/.test(path) || path.startsWith('/')) return '';
  if (path.split('/').some(part => !part || ['.', '..', '.git', '.mailuo-worktrees'].includes(part.toLowerCase()))) return '';
  return path;
}

function scopeFiles(text, result) {
  const candidates = (result?.review?.files || []).filter(file => file.outside).map(file => file.name);
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/(?:修改超出负责文件范围|超出(?:负责)?文件范围|越界文件|请先批准额外文件|未经授权的文件)\s*[:：]?\s*(.+)/i);
    if (match) candidates.push(...match[1].split(/[、,，;；]/));
  }
  return [...new Set(candidates.map(safeDiagnosisPath).filter(Boolean))];
}

const rules = [
  ['scope', '文件范围不足', /修改超出负责文件范围|超出(?:负责)?文件范围|越界文件|请先批准额外文件|未经授权的文件|outside (?:the )?(?:allowed |assigned )?(?:file )?scope/i, '检查越界文件是否确为本任务所需，再批准追加文件并继续。'],
  ['dependency', '缺少依赖', /cannot find module|module not found|cannot resolve (?:module|dependency)|no module named|package .* does not exist|could not resolve (?:dependencies|artifact)|dependency resolution|依赖(?:缺失|未安装|不存在|无法解析)|找不到(?:模块|依赖|包)/i, '确认项目和依赖来源可信后，选择验证命令并安装依赖。'],
  ['requirement', '需求存在矛盾', /需求.{0,12}(?:矛盾|冲突|不明确|不清楚)|(?:矛盾|冲突).{0,12}需求|conflicting requirements|ambiguous requirements/i, '返回需求讨论，澄清并确认冲突后更新任务蓝图。'],
  ['service', '服务或网络异常', /(?:429|502|503|504)\b|rate limit|timed? ?out|econnreset|econnrefused|network error|服务(?:异常|不可用|超时)|网络(?:异常|错误|超时)|请求超时|地区.*不支持/i, '检查服务、网络及配置，恢复后重试任务。'],
  ['test', '测试失败', /(?:tests? (?:failed|failure)|failing tests?|测试(?:失败|未通过|出错)|there are test failures|Tests run:.*(?:Failures|Errors): [1-9]|npm test · failed|assertionerror|assertion failed|\bfail(?:ed)?\s+\S+\.test\b)/i, '检查测试输出，将失败日志交给 AI 接续修复。'],
  ['compile', '编译或构建失败', /(?:compilation (?:failed|error)|build failed|npm run build · failed|compile error|error TS\d{4}|编译(?:失败|错误|出错)|构建(?:失败|错误|出错)|\[ERROR\].*(?:compiler|compilation))/i, '检查构建输出，将错误日志交给 AI 接续修复。'],
  ['verification', '缺少验证', /未(?:能|曾)?(?:执行|运行|完成).{0,20}(?:mvn\s+(?:verify|test|package)|npm\s+(?:run build|test)|手工走查)|(?:未(?:执行|运行|完成|进行|验证)|无法(?:执行|运行|完成|验证)|尚未(?:执行|运行|验证)|缺少).{0,20}(?:测试|验证|构建|编译)|(?:测试|验证|构建|编译).{0,20}(?:未执行|未运行|未完成|无法执行|未通过验证)|(?:not run|unable to run|not verified|verification (?:missing|not performed))/i, '确认人工验收后选择项目命令，验证成功再采纳改动。'],
];

export function diagnoseTask({ task = {}, status = '', record = null, result = null, statusById = {} } = {}) {
  if (!['failed', 'partial', 'blocked'].includes(status)) return null;
  const evidence = [...new Set([record?.error, result?.error, result?.notes, ...(Array.isArray(result?.nextSteps) ? result.nextSteps : [])]
    .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim()))];
  const upstream = (task.deps || []).filter(id => ['failed', 'partial', 'canceled', 'blocked'].includes(statusById[id]));
  if (status === 'blocked') return {
    kind: 'upstream', title: '前置任务未完成', suggestion: '先定位并处理未完成的前置任务，再继续队列。',
    evidence: evidence.length ? evidence : ['前置任务未完成'], upstream, files: [],
  };
  const outside = result?.review?.files?.filter(file => file.outside).map(file => file.name);
  const text = evidence.join('\n');
  if (outside?.length) evidence.unshift(`越界文件：${outside.join('、')}`);
  const match = rules.find(rule => (rule[0] === 'scope' && outside?.length) || rule[2].test(text));
  const [kind, title, , suggestion] = match || ['unknown', '暂无法确定原因', null, '查看任务输出和原任务目录，补充信息后重试或人工介入。'];
  return { kind, title, suggestion, evidence: evidence.length ? evidence : ['没有可用的错误或验证信息。'],
    files: kind === 'scope' ? scopeFiles(text, result) : [], upstream: [] };
}
