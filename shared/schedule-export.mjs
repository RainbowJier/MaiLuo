import { daysBetween, localDay, taskStates, workdaysBetween } from './schedule.mjs';

const INVALID_FILE_CHARS = /[\\/:*?"<>|\u0000-\u001f]+/g;

export function sanitizeFileName(raw, fallback = 'schedule') {
  const cleaned = String(raw ?? '')
    .replace(INVALID_FILE_CHARS, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 60);
  return cleaned || fallback;
}

export function buildScheduleFileName({ projectName = '', scopeName = '', ext = 'csv', day = localDay() } = {}) {
  const parts = [projectName, scopeName, '排期', day].map(p => sanitizeFileName(p, '')).filter(Boolean);
  const base = parts.join('-') || `排期-${day}`;
  return `${base}.${ext}`;
}

export function selectExportGroups(board, { versionId = -1, includeArchived = false } = {}) {
  const safeBoard = board || { schema: 1, versions: [], tasks: [] };
  const unassigned = { id: 0, name: '未分配', due: null, archived: false };
  const allVersions = [...safeBoard.versions, unassigned];
  const byVersion = new Map(allVersions.map(v => [v.id, []]));
  for (const task of safeBoard.tasks) {
    if (!byVersion.has(task.versionId)) byVersion.set(task.versionId, []);
    byVersion.get(task.versionId).push(task);
  }

  let selectedVersions;
  if (versionId === -1) {
    selectedVersions = allVersions.filter(v => {
      if (v.id === 0) return (byVersion.get(0)?.length || 0) > 0;
      return includeArchived || !v.archived;
    });
  } else {
    const match = allVersions.find(v => v.id === versionId);
    selectedVersions = match ? [match] : [];
  }

  const groups = selectedVersions.map(v => {
    const tasks = byVersion.get(v.id) || [];
    const done = tasks.filter(t => t.status === 'done').length;
    const overdue = v.due ? tasks.filter(t => t.status !== 'done' && t.end > v.due).length : 0;
    return { ...v, tasks, done, overdue };
  });
  const tasks = groups.flatMap(g => g.tasks);
  return { groups, tasks };
}

function escapeCsvCell(value, { neutralize = false } = {}) {
  let text = String(value ?? '');
  if (neutralize && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

export function formatScheduleCsv(board, { versionId = -1, includeArchived = false } = {}) {
  const { groups } = selectExportGroups(board, { versionId, includeArchived });
  const header = ['编号', '版本', '计划交付日', '任务名称', '分配人', '状态', '进度(%)', '开始日期', '结束日期', '工期(工作日)', '是否超期', '归档状态', '备注'];
  const lines = [header.map(cell => escapeCsvCell(cell)).join(',')];
  for (const g of groups) {
    for (const t of g.tasks) {
      const duration = workdaysBetween(t.start, t.end);
      const isOverdue = !!(g.due && t.status !== 'done' && t.end > g.due);
      const row = [
        escapeCsvCell(`T${t.id}`),
        escapeCsvCell(g.name, { neutralize: true }),
        escapeCsvCell(g.due || ''),
        escapeCsvCell(t.name, { neutralize: true }),
        escapeCsvCell(t.assignee, { neutralize: true }),
        escapeCsvCell(taskStates[t.status] || t.status),
        String(t.progress),
        escapeCsvCell(t.start),
        escapeCsvCell(t.end),
        String(duration),
        isOverdue ? '是' : '否',
        g.archived ? '已归档' : '',
        escapeCsvCell(t.note || '', { neutralize: true }),
      ];
      lines.push(row.join(','));
    }
  }
  // 添加 UTF-8 BOM，确保 Excel 在 Windows 上直接打开中文不乱码。
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function escapeMdCell(value) {
  return String(value ?? '')
    .replaceAll('\\', '\\\\')
    .replaceAll('|', '\\|')
    .replace(/\r\n?|\n/g, '<br>');
}

export function formatScheduleMarkdown(board, {
  projectName = '',
  versionId = -1,
  includeArchived = false,
  day = localDay(),
} = {}) {
  const { groups, tasks } = selectExportGroups(board, { versionId, includeArchived });
  const scopeLabel = versionId === -1
    ? (includeArchived ? '全部版本（含已归档）' : '全部版本')
    : (groups[0]?.name || '当前版本');
  const totalDone = tasks.filter(t => t.status === 'done').length;
  const totalOverdue = groups.reduce((sum, g) => sum + g.overdue, 0);

  const lines = [
    `# ${projectName ? `${projectName} · ` : ''}任务排期`,
    '',
    `- 导出范围：${scopeLabel}`,
    `- 导出日期：${day}`,
    `- 任务统计：共 ${tasks.length} 项，已完成 ${totalDone} 项${totalOverdue ? `，超期未完成 ${totalOverdue} 项` : ''}`,
    '',
  ];

  if (!groups.length) {
    lines.push('暂无可导出的版本或任务。', '');
    return lines.join('\n');
  }

  for (const g of groups) {
    const meta = [
      `已完成 ${g.done} / ${g.tasks.length}`,
      g.due ? `计划交付 ${g.due}` : '待确定版本',
      g.overdue ? `${g.overdue} 项超期` : '',
      g.archived ? '已归档' : '',
    ].filter(Boolean).join(' · ');
    lines.push(`## ${g.name}`, '', `> ${meta}`, '');
    if (!g.tasks.length) {
      lines.push('暂无任务。', '');
      continue;
    }
    lines.push(
      '| 编号 | 任务名称 | 分配人 | 状态 | 进度 | 开始日期 | 结束日期 | 工期（工作日） | 超期（自然日） | 备注 |',
      '| --- | --- | --- | --- | ---: | --- | --- | ---: | --- | --- |',
    );
    for (const t of g.tasks) {
      const duration = workdaysBetween(t.start, t.end);
      const overdue = g.due && t.status !== 'done' && t.end > g.due ? `超出 ${daysBetween(g.due, t.end)} 天` : '';
      lines.push(`| T${t.id} | ${escapeMdCell(t.name)} | ${escapeMdCell(t.assignee)} | ${taskStates[t.status] || t.status} | ${t.progress}% | ${t.start} | ${t.end} | ${duration} 天 | ${overdue} | ${escapeMdCell(t.note)} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function formatScheduleJson(board, {
  versionId = -1,
  includeArchived = false,
  day = localDay(),
} = {}) {
  if (versionId === -1 && includeArchived) {
    return `${JSON.stringify(board, null, 2)}\n`;
  }
  const { groups, tasks } = selectExportGroups(board, { versionId, includeArchived });
  const versions = groups.filter(g => g.id > 0).map(({ id, name, due, archived }) => ({ id, name, due, archived: !!archived }));
  return `${JSON.stringify({
    schema: board.schema,
    revision: board.revision,
    exportedAt: day,
    versions,
    tasks,
  }, null, 2)}\n`;
}
