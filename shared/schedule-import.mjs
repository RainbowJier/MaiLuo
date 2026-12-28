import { MAX_DAY, addDays, localDay, taskStates, validDay, workdayEnd, workdaysBetween } from './schedule.mjs';

export const MAX_IMPORT_TEXT = 20000;
export const MAX_IMPORT_TASKS = 100;
export const MAX_IMPORT_VERSIONS = 20;

const UNASSIGNED_NAMES = new Set(['', '未分配', '未分组', '无', '无版本', '默认', '待定', 'unassigned', 'none', 'null', 'n/a']);

const STATUS_ALIASES = {
  todo: 'todo',
  pending: 'todo',
  not_started: 'todo',
  open: 'todo',
  待开始: 'todo',
  未开始: 'todo',
  计划中: 'todo',
  doing: 'doing',
  in_progress: 'doing',
  inprogress: 'doing',
  wip: 'doing',
  active: 'doing',
  进行中: 'doing',
  开发中: 'doing',
  处理中: 'doing',
  late: 'late',
  delayed: 'late',
  overdue: 'late',
  blocked: 'late',
  已延期: 'late',
  延期: 'late',
  逾期: 'late',
  阻塞: 'late',
  done: 'done',
  completed: 'done',
  finished: 'done',
  closed: 'done',
  已完成: 'done',
  完成: 'done',
  已上线: 'done',
};

function cleanText(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200d\ufeff]/g, '')
    .trim();
}

function cleanSingleLine(value, maxLen) {
  return cleanText(value).replace(/\s+/g, ' ').slice(0, maxLen).trim();
}

function normalizeKey(name) {
  return cleanSingleLine(name, 80).toLowerCase();
}

function stripVPrefix(key) {
  return key.replace(/^v(?=\d)/i, '');
}

/**
 * 从模型回复文本中提取首个完整的 JSON 对象，容忍代码块包裹或少量前后说明文字。
 */
export function extractJsonObject(text) {
  const source = String(text ?? '').trim();
  if (!source) return null;
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = fenced ? [fenced[1].trim(), source] : [source];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* fallback to balanced brace scan */ }
    const start = candidate.indexOf('{');
    if (start < 0) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < candidate.length; i += 1) {
      const ch = candidate[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(candidate.slice(start, i + 1));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
          } catch { /* keep scanning */ }
          break;
        }
      }
    }
  }
  return null;
}

/**
 * 归一化日期字符串：支持 YYYY-MM-DD、YYYY/M/D、YYYY.M.D、M月D日 / M-D / M/D（跨年时自动向后贴近 today）。
 */
export function normalizeImportDay(raw, today = localDay()) {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text) return '';
  if (validDay(text)) return text;

  const full = text.match(/^(\d{4})[./年-](\d{1,2})[./月-](\d{1,2})日?$/);
  if (full) {
    const day = `${full[1]}-${full[2].padStart(2, '0')}-${full[3].padStart(2, '0')}`;
    return validDay(day) ? day : '';
  }

  const md = text.match(/^(\d{1,2})[./月-](\d{1,2})日?$/);
  if (md && validDay(today)) {
    const year = Number(today.slice(0, 4));
    const m = md[1].padStart(2, '0');
    const d = md[2].padStart(2, '0');
    const thisYear = `${String(year).padStart(4, '0')}-${m}-${d}`;
    const nextYear = `${String(year + 1).padStart(4, '0')}-${m}-${d}`;
    // 跨年排期场景：例如今天 12 月底，输入 "1月5日" 应归入次年 1 月。
    if (validDay(thisYear) && thisYear < addDays(today, -180) && validDay(nextYear)) return nextYear;
    if (validDay(thisYear)) return thisYear;
    if (validDay(nextYear)) return nextYear;
  }
  return '';
}

function normalizeStatus(raw) {
  if (typeof raw !== 'string') return '';
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (Object.hasOwn(taskStates, key)) return key;
  return STATUS_ALIASES[key] || STATUS_ALIASES[raw.trim()] || '';
}

function normalizeProgress(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.min(100, Math.max(0, Math.round(raw)));
  }
  if (typeof raw === 'string') {
    const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*%?$/);
    if (match) return Math.min(100, Math.max(0, Math.round(Number(match[1]))));
  }
  return null;
}

function reconcileStatusAndProgress(rawStatus, rawProgress) {
  let status = normalizeStatus(rawStatus);
  let progress = normalizeProgress(rawProgress);

  if (status === 'done' || progress === 100) {
    return { status: 'done', progress: 100, lastProgress: 0 };
  }
  if (!status) {
    status = progress != null && progress > 0 ? 'doing' : 'todo';
  }
  if (status === 'todo') {
    if (progress != null && progress > 0) {
      return { status: 'doing', progress, lastProgress: progress };
    }
    return { status: 'todo', progress: 0, lastProgress: 0 };
  }
  // doing | late
  const pct = progress == null ? 0 : Math.min(99, Math.max(0, progress));
  return { status, progress: pct, lastProgress: pct };
}

/**
 * 将版本号文本匹配到当前排期看板的已有版本（区分活跃与已归档）。
 */
export function matchBoardVersion(versionName, versions = []) {
  const key = normalizeKey(versionName);
  if (!key || UNASSIGNED_NAMES.has(key)) return { kind: 'unassigned' };

  const active = versions.filter(v => !v.archived);
  const archived = versions.filter(v => v.archived);

  // 1. 精确忽略大小写匹配活跃版本
  const exactActive = active.find(v => normalizeKey(v.name) === key);
  if (exactActive) return { kind: 'active', version: exactActive };

  // 2. 精确忽略大小写匹配已归档版本（禁止新建同名或写入已归档版本）
  const exactArchived = archived.find(v => normalizeKey(v.name) === key);
  if (exactArchived) return { kind: 'archived', version: exactArchived };

  // 3. 容忍 v 前缀差异（如 1.4.3 ↔ v1.4.3），仅在唯一匹配时生效
  const stripped = stripVPrefix(key);
  if (stripped) {
    const activeByV = active.filter(v => stripVPrefix(normalizeKey(v.name)) === stripped);
    if (activeByV.length === 1) return { kind: 'active', version: activeByV[0] };
    const archivedByV = archived.filter(v => stripVPrefix(normalizeKey(v.name)) === stripped);
    if (archivedByV.length === 1) return { kind: 'archived', version: archivedByV[0] };
  }

  return { kind: 'new', name: cleanSingleLine(versionName, 60) };
}

/**
 * 将 AI 返回的原始排期 JSON 规范化为可直接预览或原子导入的计划对象。
 */
export function normalizeScheduleImportPlan(raw, board, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('模型未返回有效的排期 JSON，请重试。');
  }
  const today = validDay(options.today) ? options.today : localDay();
  const versions = Array.isArray(board?.versions) ? board.versions : [];
  const existingTasks = Array.isArray(board?.tasks) ? board.tasks : [];
  const versionMode = options.versionMode === 'force' ? 'force' : 'auto';
  const defaultActive = versions.find(v => v.id === options.defaultVersionId && !v.archived) || null;
  const fallbackVersionId = defaultActive ? defaultActive.id : 0;
  const fallbackVersionLabel = defaultActive ? defaultActive.name : '未分配';

  const warnings = [];
  const warnSet = new Set();
  const addWarning = msg => {
    const text = cleanSingleLine(msg, 200);
    if (text && !warnSet.has(text)) {
      warnSet.add(text);
      warnings.push(text);
    }
  };

  if (Array.isArray(raw.warnings)) {
    for (const w of raw.warnings.slice(0, 8)) addWarning(w);
  }

  // 收集 AI 建议的新版本交付日映射
  const suggestedDue = new Map();
  if (Array.isArray(raw.versions)) {
    for (const item of raw.versions) {
      if (!item || typeof item !== 'object') continue;
      const name = cleanSingleLine(item.name, 60);
      const due = normalizeImportDay(item.due, today);
      if (name && due) suggestedDue.set(normalizeKey(name), due);
    }
  }

  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  if (!rawTasks.length) {
    throw new Error('未从输入内容中识别出可导入的任务，请补充任务描述后重试。');
  }

  const existingNameByVersion = new Map();
  for (const t of existingTasks) {
    const set = existingNameByVersion.get(t.versionId) || new Set();
    set.add(normalizeKey(t.name));
    existingNameByVersion.set(t.versionId, set);
  }

  const newVersionMap = new Map(); // normalizedKey -> { key, name, due, maxEnd }
  const tasks = [];
  let truncatedCount = 0;

  for (let idx = 0; idx < rawTasks.length; idx += 1) {
    const item = rawTasks[idx];
    if (!item || typeof item !== 'object') continue;
    const name = cleanSingleLine(item.name ?? item.title, 80);
    if (!name) continue;
    if (tasks.length >= MAX_IMPORT_TASKS) {
      truncatedCount += 1;
      continue;
    }

    let start = normalizeImportDay(item.start ?? item.startDate, today);
    let end = normalizeImportDay(item.end, today) || normalizeImportDay(item.endDate, today);
    if (!start && !end) {
      addWarning(`任务「${name}」未明确日期，已默认排在 ${today}`);
    }
    start ||= end || today;
    if (!end) {
      const count = item.durationWorkdays;
      if (Number.isSafeInteger(count) && count > 0) {
        const limit = workdaysBetween(start, MAX_DAY);
        if (count > limit) {
          addWarning(`任务「${name}」工期超出上限，已按 ${limit} 个工作日计算`);
        }
        end = limit > 0 ? workdayEnd(start, Math.min(count, limit)) : start;
      } else {
        end = start;
        if (count != null) addWarning(`任务「${name}」工作日工期无效，已将结束日期设为开始日期`);
      }
    }
    if (end < start) {
      [start, end] = [end, start];
      addWarning(`任务「${name}」起止日期倒置，已自动调整为 ${start} 至 ${end}`);
    }

    const { status, progress, lastProgress } = reconcileStatusAndProgress(item.status, item.progress);
    const note = cleanText(item.note ?? item.description ?? '').slice(0, 10000);

    let versionId = fallbackVersionId;
    let newVersionKey = null;
    let versionLabel = fallbackVersionLabel;

    if (versionMode === 'auto') {
      let matched = null;
      if (Number.isSafeInteger(item.versionId) && item.versionId > 0) {
        const byId = versions.find(v => v.id === item.versionId);
        if (byId && !byId.archived) matched = { kind: 'active', version: byId };
        else if (byId?.archived) matched = { kind: 'archived', version: byId };
      }
      if (!matched) {
        matched = matchBoardVersion(item.versionName ?? item.version ?? '', versions);
      }

      if (matched.kind === 'active') {
        versionId = matched.version.id;
        versionLabel = matched.version.name;
      } else if (matched.kind === 'archived') {
        versionId = 0;
        versionLabel = '未分配';
        addWarning(`版本「${matched.version.name}」已归档，任务「${name}」已暂放至「未分配」`);
      } else if (matched.kind === 'new') {
        const vKey = normalizeKey(matched.name);
        let entry = newVersionMap.get(vKey);
        if (!entry) {
          if (newVersionMap.size >= MAX_IMPORT_VERSIONS) {
            versionId = fallbackVersionId;
            versionLabel = fallbackVersionLabel;
            addWarning(`单次最多新建 ${MAX_IMPORT_VERSIONS} 个版本，任务「${name}」已归入「${fallbackVersionLabel}」`);
          } else {
            entry = {
              key: `new-${newVersionMap.size + 1}`,
              name: matched.name,
              due: suggestedDue.get(vKey) || '',
              maxEnd: end,
            };
            newVersionMap.set(vKey, entry);
          }
        } else if (end > entry.maxEnd) {
          entry.maxEnd = end;
        }
        if (entry) {
          versionId = null;
          newVersionKey = entry.key;
          versionLabel = entry.name;
        }
      }
    }

    const duplicate = versionId != null && (existingNameByVersion.get(versionId)?.has(normalizeKey(name)) ?? false);
    tasks.push({
      tempId: `imp-${tasks.length + 1}`,
      name,
      versionId,
      newVersionKey,
      versionLabel,
      start,
      end,
      status,
      progress,
      lastProgress,
      note,
      duplicate,
    });
  }

  if (!tasks.length) {
    throw new Error('未从输入内容中识别出有效的任务名称，请补充后重试。');
  }
  if (truncatedCount > 0) {
    addWarning(`超出单次导入上限（${MAX_IMPORT_TASKS} 项），已自动截取前 ${MAX_IMPORT_TASKS} 项任务`);
  }

  const createdVersions = [...newVersionMap.values()].map(v => ({
    key: v.key,
    name: v.name,
    due: validDay(v.due) ? v.due : (validDay(v.maxEnd) ? v.maxEnd : today),
  }));

  const defaultSummary = createdVersions.length
    ? `识别出 ${tasks.length} 项任务，将新建 ${createdVersions.length} 个版本`
    : `识别出 ${tasks.length} 项任务`;

  return {
    summary: cleanSingleLine(raw.summary, 160) || defaultSummary,
    versions: createdVersions,
    tasks,
    warnings,
  };
}

/**
 * 根据用户勾选的任务构建 importBatch payload，并自动裁剪未被任何选中任务引用的新建版本。
 */
export function buildImportBatchPayload(plan, selectedIds = null) {
  const selectedSet = selectedIds ? new Set(selectedIds) : null;
  const tasks = (plan?.tasks || [])
    .filter(t => !selectedSet || selectedSet.has(t.tempId))
    .map(t => ({
      name: cleanSingleLine(t.name, 80),
      versionId: t.newVersionKey ? null : (t.versionId ?? 0),
      newVersionKey: t.newVersionKey || null,
      start: t.start,
      end: t.end,
      status: t.status,
      progress: t.progress,
      lastProgress: t.lastProgress ?? 0,
      note: typeof t.note === 'string' ? t.note.slice(0, 10000) : '',
    }));
  const usedKeys = new Set(tasks.map(t => t.newVersionKey).filter(Boolean));
  const versions = (plan?.versions || [])
    .filter(v => usedKeys.has(v.key))
    .map(v => ({
      key: v.key,
      name: cleanSingleLine(v.name, 60),
      due: v.due,
    }));
  return { versions, tasks };
}
