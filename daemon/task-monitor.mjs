import path from 'node:path';

const actions = new Map([
  ['read', '读取'], ['edit', '编辑'], ['write', '写入'],
  ['ls', '列出目录'], ['find', '查找文件'], ['grep', '搜索'],
]);

function relativeFile(cwd, input) {
  const file = input?.path ?? input?.file_path;
  if (typeof file !== 'string' || !file || /[\x00-\x1f]/.test(file)) return '';
  const rel = path.relative(cwd, path.resolve(cwd, file));
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return '项目目录外';
  return rel.split(path.sep).join('/').slice(0, 240) || '.';
}

// Retain only bounded metadata, never tool arguments, output or generated text.
export function createTaskMonitor(cwd, report) {
  const pending = new Map();
  const activity = { events: [], usage: {}, reports: 0, priced: 0 };
  function publish() {
    report(structuredClone(activity));
  }
  function usage(value) {
    if (!value) return;
    const keys = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'costUsd'];
    const observed = keys.filter(k => Number.isFinite(value[k]) && value[k] >= 0);
    if (!observed.length) return;
    activity.reports++;
    if (observed.includes('costUsd')) activity.priced++;
    for (const k of observed) activity.usage[k] = (activity.usage[k] || 0) + value[k];
    publish();
  }
  return event => {
    // Pi's final result echoes the last assistant turn, not a separate charge.
    if (event.type === 'agent:usage') return usage(event.usage);
    if (event.type === 'result' && !activity.reports) return usage(event.usage);
    if (event.type === 'agent:tool_start') {
      const action = actions.get(String(event.toolName).toLowerCase());
      const row = { action: action || '调用工具', file: action ? relativeFile(cwd, event.input) : '', at: Date.now() };
      pending.set(event.toolUseId, row);
      activity.events.push(row);
      if (activity.events.length > 40) activity.events.shift();
      publish();
    } else if (event.type === 'agent:tool_end') {
      const row = pending.get(event.toolUseId);
      if (!row) return;
      pending.delete(event.toolUseId);
      row.end = Date.now();
      row.failed = Boolean(event.isError);
      publish();
    }
  };
}
