/**
 * 拆分任务（tasks）阶段纯函数工具集（零 Vue/Node 依赖，可在浏览器与 node:test 中复用）。
 *
 * - `analyzeTaskPlan(data)`：计算并行执行批次（waves）、关键路径、并行文件冲突与依赖告警
 * - `tasksToMarkdown(data, meta)`：导出结构化 Markdown 执行蓝图
 * - `addTaskItem` / `updateTaskItem` / `removeTaskItem`：本地增删改并清理悬空依赖引用
 */

/** 规范化路径用于冲突比对（统一斜杠、去前导 ./、Windows 大小写敏感性折叠） */
export function normalizeTaskFilePath(file) {
  return String(file || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/{2,}/g, '/')
    .toLowerCase();
}

function cleanStrList(arr) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(arr) ? arr : []) {
    const s = String(item ?? '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function normalizeTasksData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  const usedIds = new Set();
  const tasks = rawTasks.map((item, i) => {
    const t = item && typeof item === 'object' ? item : {};
    let id = String(t.id || `T${i + 1}`).trim() || `T${i + 1}`;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${String(t.id || `T${i + 1}`).trim()}_${suffix++}`;
    }
    usedIds.add(id);
    return {
      id,
      title: String(t.title || `任务 ${i + 1}`).trim() || `任务 ${i + 1}`,
      desc: String(t.desc || '').trim(),
      files: cleanStrList(t.files),
      deps: cleanStrList(t.deps),
      apiIds: cleanStrList(t.apiIds),
      accept: cleanStrList(t.accept),
    };
  });
  return { summary: String(raw.summary || '').trim(), tasks };
}

/** 计算下一个未使用的 T<n> 编号 */
export function nextTaskId(tasks = []) {
  const used = new Set((Array.isArray(tasks) ? tasks : []).map(t => String(t?.id || '').trim()));
  let n = 1;
  while (used.has(`T${n}`)) n += 1;
  return `T${n}`;
}

/** 新增一项任务并返回新对象（不修改入参） */
export function addTaskItem(data, partial = {}) {
  const base = normalizeTasksData(data) || { summary: '', tasks: [] };
  const requestedId = String(partial.id || '').trim();
  const used = new Set(base.tasks.map(t => t.id));
  const id = requestedId && !used.has(requestedId) ? requestedId : nextTaskId(base.tasks);
  const next = {
    id,
    title: String(partial.title || `新任务 ${id}`).trim() || `新任务 ${id}`,
    desc: String(partial.desc || '').trim(),
    files: cleanStrList(partial.files),
    deps: cleanStrList(partial.deps).filter(d => used.has(d) && d !== id),
    apiIds: cleanStrList(partial.apiIds),
    accept: cleanStrList(partial.accept),
  };
  return {
    summary: base.summary,
    tasks: [...base.tasks, next],
  };
}

/** 更新指定任务并返回新对象（过滤自依赖与未知依赖） */
export function updateTaskItem(data, taskId, patch = {}) {
  const base = normalizeTasksData(data);
  if (!base) return null;
  const id = String(taskId || '').trim();
  const allIds = new Set(base.tasks.map(t => t.id));
  if (!allIds.has(id)) return base;
  return {
    summary: base.summary,
    tasks: base.tasks.map(t => {
      if (t.id !== id) return t;
      return {
        id: t.id,
        title: patch.title !== undefined ? (String(patch.title).trim() || t.title) : t.title,
        desc: patch.desc !== undefined ? String(patch.desc).trim() : t.desc,
        files: patch.files !== undefined ? cleanStrList(patch.files) : t.files,
        deps: patch.deps !== undefined
          ? cleanStrList(patch.deps).filter(d => allIds.has(d) && d !== id)
          : t.deps,
        apiIds: patch.apiIds !== undefined ? cleanStrList(patch.apiIds) : t.apiIds,
        accept: patch.accept !== undefined ? cleanStrList(patch.accept) : t.accept,
      };
    }),
  };
}

/** 删除指定任务并自动移除其他任务中对它的依赖引用 */
export function removeTaskItem(data, taskId) {
  const base = normalizeTasksData(data);
  if (!base) return null;
  const id = String(taskId || '').trim();
  return {
    summary: base.summary,
    tasks: base.tasks
      .filter(t => t.id !== id)
      .map(t => ({
        ...t,
        deps: t.deps.filter(d => d !== id),
      })),
  };
}

/**
 * 分析任务计划：依赖检查、拓扑并行批次、关键路径与并行文件写入冲突。
 */
export function analyzeTaskPlan(rawData) {
  const data = normalizeTasksData(rawData);
  const tasks = data?.tasks || [];
  if (!tasks.length) {
    return {
      waves: [],
      waveById: {},
      criticalPath: [],
      criticalSet: new Set(),
      fileConflicts: [],
      conflictFilesByTask: {},
      depIssues: [],
      stats: {
        total: 0,
        waves: 0,
        maxParallel: 0,
        criticalLen: 0,
        conflictCount: 0,
        issueCount: 0,
        totalFiles: 0,
        totalAccept: 0,
      },
    };
  }

  const byId = new Map(tasks.map(t => [t.id, t]));
  const validPreds = new Map(tasks.map(t => [t.id, []]));
  const validSuccs = new Map(tasks.map(t => [t.id, []]));
  const depIssues = [];

  for (const t of tasks) {
    for (const dep of t.deps) {
      if (dep === t.id) {
        depIssues.push({ kind: 'self', taskId: t.id, dep, message: `任务 ${t.id} 不能依赖自身` });
      } else if (!byId.has(dep)) {
        depIssues.push({ kind: 'missing', taskId: t.id, dep, message: `任务 ${t.id} 引用了不存在的前置任务 ${dep}` });
      } else {
        validPreds.get(t.id).push(dep);
        validSuccs.get(dep).push(t.id);
      }
    }
  }

  // 三色 DFS 检测循环依赖
  const color = new Map();
  const inCycle = new Set();
  const stack = [];
  const dfs = id => {
    color.set(id, 1);
    stack.push(id);
    for (const dep of validPreds.get(id) || []) {
      const c = color.get(dep) || 0;
      if (c === 1) {
        const idx = stack.indexOf(dep);
        for (let k = idx; k < stack.length; k++) inCycle.add(stack[k]);
      } else if (c === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    color.set(id, 2);
  };
  for (const t of tasks) {
    if ((color.get(t.id) || 0) === 0) dfs(t.id);
  }
  for (const id of inCycle) {
    depIssues.push({ kind: 'cycle', taskId: id, dep: '', message: `任务 ${id} 存在循环依赖，无法确定执行顺序` });
  }

  // Kahn 拓扑分层：同批次任务可并行执行
  const indeg = new Map(tasks.map(t => [t.id, validPreds.get(t.id).length]));
  const remaining = new Set(tasks.map(t => t.id));
  const waves = [];
  const waveById = Object.create(null);

  while (remaining.size > 0) {
    const ready = tasks.filter(t => remaining.has(t.id) && (indeg.get(t.id) || 0) === 0);
    if (!ready.length) {
      // 循环依赖兜底：把剩余节点集中放在最后一批，确保界面完整可见
      const cyclic = tasks.filter(t => remaining.has(t.id));
      const waveIdx = waves.length;
      cyclic.forEach(t => {
        waveById[t.id] = waveIdx;
        remaining.delete(t.id);
      });
      waves.push(cyclic);
      break;
    }
    const waveIdx = waves.length;
    ready.forEach(t => {
      waveById[t.id] = waveIdx;
      remaining.delete(t.id);
    });
    waves.push(ready);
    for (const t of ready) {
      for (const nextId of validSuccs.get(t.id) || []) {
        indeg.set(nextId, Math.max(0, (indeg.get(nextId) || 0) - 1));
      }
    }
  }

  // 无环子图上计算关键路径（最长依赖链）
  const topoOrder = waves.flat().filter(t => !inCycle.has(t.id));
  const dist = new Map();
  const prev = new Map();
  let bestEnd = null;
  let bestDist = 0;
  for (const t of topoOrder) {
    let bestP = null;
    let bestD = 0;
    for (const p of validPreds.get(t.id) || []) {
      if (inCycle.has(p)) continue;
      const d = dist.get(p) || 0;
      if (d > bestD) {
        bestD = d;
        bestP = p;
      }
    }
    const cur = bestD + 1;
    dist.set(t.id, cur);
    prev.set(t.id, bestP);
    if (cur > bestDist) {
      bestDist = cur;
      bestEnd = t.id;
    }
  }
  const criticalPath = [];
  for (let cur = bestEnd; cur != null; cur = prev.get(cur) ?? null) {
    criticalPath.push(cur);
  }
  criticalPath.reverse();
  const criticalSet = new Set(criticalPath);

  // 计算可达祖先集合，判定两个任务是否存在先后依赖顺序
  const ancestors = new Map();
  const getAncestors = (id, seen = new Set()) => {
    if (ancestors.has(id)) return ancestors.get(id);
    if (seen.has(id)) return new Set();
    seen.add(id);
    const res = new Set();
    for (const p of validPreds.get(id) || []) {
      res.add(p);
      for (const a of getAncestors(p, seen)) res.add(a);
    }
    seen.delete(id);
    ancestors.set(id, res);
    return res;
  };
  for (const t of tasks) getAncestors(t.id);

  const isOrdered = (a, b) =>
    ancestors.get(a)?.has(b) || ancestors.get(b)?.has(a);

  // 并行文件冲突检测：若两个任务修改同一文件且没有传递依赖关系，则并行执行会冲突
  const fileMap = new Map(); // normalizedPath -> { display, taskIds[] }
  for (const t of tasks) {
    for (const f of t.files) {
      const key = normalizeTaskFilePath(f);
      if (!key) continue;
      if (!fileMap.has(key)) fileMap.set(key, { display: f, taskIds: [] });
      const entry = fileMap.get(key);
      if (!entry.taskIds.includes(t.id)) entry.taskIds.push(t.id);
    }
  }
  const fileConflicts = [];
  const conflictFilesByTask = Object.create(null);
  for (const [key, { display, taskIds }] of fileMap.entries()) {
    if (taskIds.length < 2) continue;
    const colliding = new Set();
    for (let i = 0; i < taskIds.length; i++) {
      for (let j = i + 1; j < taskIds.length; j++) {
        if (!isOrdered(taskIds[i], taskIds[j])) {
          colliding.add(taskIds[i]);
          colliding.add(taskIds[j]);
        }
      }
    }
    if (colliding.size >= 2) {
      const ids = [...colliding];
      fileConflicts.push({ key, file: display, taskIds: ids });
      for (const tid of ids) {
        if (!conflictFilesByTask[tid]) conflictFilesByTask[tid] = [];
        conflictFilesByTask[tid].push(key);
      }
    }
  }

  const uniqueFiles = new Set();
  let totalAccept = 0;
  for (const t of tasks) {
    t.files.forEach(f => uniqueFiles.add(normalizeTaskFilePath(f)));
    totalAccept += t.accept.length;
  }

  return {
    waves,
    waveById,
    criticalPath,
    criticalSet,
    fileConflicts,
    conflictFilesByTask,
    depIssues,
    stats: {
      total: tasks.length,
      waves: waves.length,
      maxParallel: waves.reduce((m, w) => Math.max(m, w.length), 0),
      criticalLen: criticalPath.length,
      conflictCount: fileConflicts.length,
      issueCount: depIssues.length,
      totalFiles: uniqueFiles.size,
      totalAccept,
    },
  };
}

/** 导出 Markdown 格式的任务执行蓝图 */
export function tasksToMarkdown(rawData, { requirementName = '', confirmed = false } = {}) {
  const data = normalizeTasksData(rawData);
  if (!data || !data.tasks.length) return '';
  const plan = analyzeTaskPlan(data);
  const lines = [];
  const heading = requirementName ? `# ${requirementName} · 任务执行蓝图` : '# 任务执行蓝图';
  lines.push(heading, '');
  lines.push(`- **状态**：${confirmed ? '已确认' : '草稿（待确认）'}`);
  lines.push(`- **规模**：${plan.stats.total} 个任务 · ${plan.stats.waves} 个执行批次 · 最大并行 ${plan.stats.maxParallel} · 关键路径 ${plan.stats.criticalLen} 步`);
  if (data.summary) lines.push(`- **拆分策略**：${data.summary}`);
  if (plan.criticalPath.length) {
    lines.push(`- **关键路径**：${plan.criticalPath.join(' → ')}`);
  }
  lines.push('');

  if (plan.depIssues.length || plan.fileConflicts.length) {
    lines.push('## ⚠️ 风险与冲突检查', '');
    for (const iss of plan.depIssues) lines.push(`- [依赖] ${iss.message}`);
    for (const c of plan.fileConflicts) {
      lines.push(`- [文件冲突] \`${c.file}\` 被并行任务 ${c.taskIds.join('、')} 同时修改，建议补充 \`deps\` 顺序或拆分文件`);
    }
    lines.push('');
  }

  plan.waves.forEach((wave, wi) => {
    const tag = wave.length > 1 ? '（可并行）' : '';
    lines.push(`## 第 ${wi + 1} 批${tag}`, '');
    for (const t of wave) {
      const cp = plan.criticalSet.has(t.id) ? ' `[关键路径]`' : '';
      lines.push(`### ${t.id} · ${t.title}${cp}`, '');
      if (t.desc) lines.push(t.desc, '');
      if (t.deps.length) lines.push(`- **前置依赖**：${t.deps.join(', ')}`);
      if (t.apiIds.length) lines.push(`- **关联接口**：${t.apiIds.join(', ')}`);
      if (t.files.length) lines.push(`- **负责文件**：${t.files.map(f => `\`${f}\``).join('、')}`);
      if (t.accept.length) {
        lines.push('- **验收标准**：');
        for (const ac of t.accept) lines.push(`  - [ ] ${ac}`);
      }
      lines.push('');
    }
  });

  return lines.join('\n').trimEnd() + '\n';
}
