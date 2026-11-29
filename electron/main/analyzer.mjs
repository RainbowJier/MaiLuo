/**
 * MaiLuo 五阶段工作流契约引擎
 * - 为 bizFlow / apiFlow / tasks / implement 四个可提取阶段提供提示词、JSON 抽取与归一化
 * - discuss（需求讨论）为自由原生对话阶段，不走结构化抽取
 */

export const WORKFLOW_STAGES = ['discuss', 'bizFlow', 'apiFlow', 'tasks', 'implement'];

export const STAGE_META = {
  discuss:   { label: '需求讨论', readOnly: true,  hasContract: false, timeoutMs: 0 },
  digest:    { label: '提炼要点', readOnly: true,  hasContract: true,  timeoutMs: 5 * 60_000, hintKey: '' },
  bizFlow:   { label: '业务流程', readOnly: true,  hasContract: true,  timeoutMs: 15 * 60_000, hintKey: '"nodes"' },
  apiFlow:   { label: '接口流程图', readOnly: true, hasContract: true, timeoutMs: 15 * 60_000, hintKey: '"functions"' },
  tasks:     { label: '拆分任务', readOnly: true,  hasContract: true,  timeoutMs: 15 * 60_000, hintKey: '"tasks"' },
  implement: { label: '功能实现', readOnly: false, hasContract: true,  timeoutMs: 60 * 60_000, hintKey: '"results"' },
};

const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const strArr = a => (Array.isArray(a) ? a : []).map(x => String(x ?? '').trim()).filter(Boolean);

function uniqueId(base, usedIds) {
  let id = base;
  for (let n = 2; usedIds.has(id); n++) id = `${base}_${n}`;
  usedIds.add(id);
  return id;
}

function projectHint(ctx) {
  const lines = [];
  if (ctx.requirementName) lines.push(`【需求名称】${ctx.requirementName}`);
  if (ctx.notes) lines.push(`【补充说明】${ctx.notes}`);
  if (ctx.frontendRel) lines.push(`【前端目录】${ctx.frontendRel}`);
  if (ctx.backendRel) lines.push(`【后端目录】${ctx.backendRel}`);
  return lines.join('\n');
}

/* ---------------- 各阶段提示词 ---------------- */

function buildBizFlowPrompt(ctx = {}) {
  return `你是资深的系统架构与业务分析专家。请结合我们在当前对话中已经讨论的需求内容，以及项目现有代码结构（保持只读，不要修改任何文件），梳理出清晰的端到端「业务流程」。

${projectHint(ctx) || '【项目上下文】请结合当前工作区代码与上下文对话分析'}

【整理要求】
1. 识别参与该业务的核心角色/端（actors，如：用户、前端页面、订单服务、库存服务、第三方回调）。
2. 将业务按执行顺序拆分为清晰的流程节点（nodes）：含起点（start）、核心步骤（step）、关键判断分支（decision）、终态（end）。
3. 清晰表达节点之间的流转关系（edges），包含正常流转（normal）、条件分支（branch）及回退/重试路径（loop）。
4. 每个节点尽量用简洁的中文短语命名（6~14字），并在 desc 中说明关键业务规则。

【输出要求】
最后一条消息中只输出一个 \`\`\`json 代码块，结构如下（全部字段必填，无可填空数组）：
{
  "title": "业务流程标题",
  "summary": "一句话总结业务闭环目标",
  "actors": ["角色1", "角色2"],
  "nodes": [
    {
      "id": "唯一短id（如 start / check_stock）",
      "label": "节点中文短语",
      "type": "start|step|decision|end",
      "actor": "所属角色/系统",
      "desc": "业务规则与边界说明"
    }
  ],
  "edges": [
    {
      "from": "源节点id",
      "to": "目标节点id",
      "label": "流转条件或动作说明（可空字符串）",
      "kind": "normal|branch|loop"
    }
  ]
}`;
}

function buildApiFlowPrompt(ctx = {}) {
  const entryLine = ctx.entryRel ? `【参考入口文件】${ctx.entryRel}\n` : '';
  const bizSection = ctx.bizFlow
    ? `\n【已确认的业务流程 JSON（以此为准进行接口拆分与设计）】\n\`\`\`json\n${JSON.stringify(ctx.bizFlow, null, 2)}\n\`\`\`\n`
    : '';
  return `你是全栈架构与代码链路分析专家。请结合已确认的业务流程和项目现有源码（保持只读，不要修改任何文件），设计或梳理出该需求涉及的每一个接口的完整前后端「节点流程图」。

${projectHint(ctx)}
${entryLine}${bizSection}
【分析与设计步骤】
1. 列出满足上述业务流程所需的每个交互功能/API 接口（含需新增、修改或复用的接口）。
2. 对每个功能，追踪或设计前端侧：Vue 事件绑定 → API 封装函数 → 实际的 HTTP method + url（若文件尚待新建，在行号处标注「待新建」）。
3. 在后端代码中定位或规划对应的 Controller 映射方法，并沿调用链拆解到 Service / Repository / SQL 或外部调用为止。
4. 后端不要按技术分层平铺，而是拆解为业务逻辑点：每个逻辑点用一句中文短语描述它“做了什么”（如：校验订单参数、计算总金额、扣减库存、写入订单明细），并标注类名.方法名() · 行号（或「待新建」）。
5. 识别：必填校验/规则失败等异常分支（branch: true，✗ 中断）、@Transactional 事务边界（tx: begin/in）、乐观锁等关键机制。
6. 请求参数按来源分组：path / query / body，逐个给出 name/type/req/desc。

【输出要求】
最后一条消息中只输出一个 \`\`\`json 代码块，结构如下（全部字段必填，无可填空数组/null）：
{
  "file": "${ctx.requirementName || ctx.entryRel || '需求接口设计'}",
  "functions": [
    {
      "id": "唯一短id",
      "name": "功能中文名（如 新增订单）",
      "method": "get|post|put|delete",
      "url": "请求路径",
      "desc": "一句话功能描述",
      "tag": ["success|warning", "标签文字（如 新增设计 / 含分支·事务）"],
      "front": [
        {"t": "vue",  "n": "handleXxx()", "s": "文件 · 行号或待新建"},
        {"t": "api",  "n": "apiFn(args)", "s": "api/xxx.js · 行号或待新建"},
        {"t": "http", "n": "POST /api/xxx", "s": "参数来源摘要"}
      ],
      "params": {
        "path":  [{"name":"id","type":"long","req":true,"desc":"..."}],
        "query": [],
        "body":  []
      },
      "logic": [
        {"t": "check|logic|data", "n": "逻辑点中文短语", "where": "类.方法() · 行号或待新建", "branch": false, "tx": null}
      ],
      "branchText": ["✓ 校验通过 → 继续", "✗ 失败 → 异常 → 状态码"],
      "clsCount": 1
    }
  ]
}
注意：front 固定三段 vue→api→http；logic 中 branch=true 表示该逻辑点有失败中断分支；tx 取值 "begin"（事务开始）或 "in"（事务内）或 null。`;
}

function buildTasksPrompt(ctx = {}) {
  const bizSection = ctx.bizFlow
    ? `\n【已确认的业务流程】\n\`\`\`json\n${JSON.stringify(ctx.bizFlow, null, 2)}\n\`\`\`\n`
    : '';
  const apiSection = ctx.apiFlow
    ? `\n【已确认的接口节点流程图】\n\`\`\`json\n${JSON.stringify(ctx.apiFlow, null, 2)}\n\`\`\`\n`
    : '';
  return `你是技术负责人。请基于已确认的业务流程和接口节点流程图，将本需求的开发工作拆分为可由**子代理并行实现**的工程任务清单（保持只读，不要修改任何文件）。

${projectHint(ctx)}${bizSection}${apiSection}
【拆分原则】
1. 尽量让没有依赖关系的任务可以并行执行，并且**不同并行任务负责修改的文件路径（files）互不重叠**，避免并发写入冲突。
2. 如有强前置依赖（例如先建表/先定义 DTO 或公共接口，再写上层调用），用 deps 明确列出前置任务 id。
3. 每个任务给出清晰的验收标准（accept）与关联的接口 id（apiIds）。
4. 文件路径尽量结合当前项目真实目录结构（相对项目根路径）。

【输出要求】
最后一条消息中只输出一个 \`\`\`json 代码块，结构如下：
{
  "summary": "一句话总结任务拆分与并行策略",
  "tasks": [
    {
      "id": "T1",
      "title": "任务简短标题",
      "desc": "具体实现要求与技术细节",
      "files": ["relative/path/to/File.java"],
      "deps": [],
      "apiIds": ["接口id"],
      "accept": ["可验证的验收条件1", "可验证的验收条件2"]
    }
  ]
}`;
}

function buildImplementPrompt(ctx = {}) {
  const apiSection = ctx.apiFlow
    ? `\n【已确认的接口设计契约】\n\`\`\`json\n${JSON.stringify(ctx.apiFlow, null, 2)}\n\`\`\`\n`
    : '';
  const tasksSection = ctx.tasks
    ? `\n【已确认的并行任务清单】\n\`\`\`json\n${JSON.stringify(ctx.tasks, null, 2)}\n\`\`\`\n`
    : '';
  return `现在进入【功能实现】阶段。请严格依据下方已确认的接口设计和任务清单落地代码实现。

${projectHint(ctx)}${apiSection}${tasksSection}
【执行规范】
1. **子代理并行实现**：使用原生子代理工具（Agent）按任务清单调度实现——无依赖或依赖已完成的任务尽量并行派发；每个子代理严格只修改自己任务 \`files\` 范围内的文件，禁止越界改写其他并行任务的文件。
2. **安全约束**：禁止执行破坏性命令（如 \`rm -rf\`、\`git reset --hard\` 等）；如项目已有构建或单测命令，请在实现完成后运行验证。
3. **如实汇报**：如某任务部分完成或遇到阻塞，在汇总中如实标记 \`partial\` / \`failed\` 并说明原因。

【输出要求】
全部实现与验证完成后，最后一条消息中只输出一个 \`\`\`json 代码块作为实现汇总：
{
  "summary": "整体实现结果总结",
  "results": [
    {
      "taskId": "T1",
      "status": "done|partial|failed",
      "filesChanged": ["实际创建或修改的文件路径"],
      "notes": "实现要点、测试情况或异常说明"
    }
  ],
  "nextSteps": ["建议的人工验证或后续步骤"]
}`;
}

function buildDigestPrompt(ctx = {}) {
  const draft = ctx.notes ? `\n【当前画像底稿（可在其基础上修订补充）】\n${ctx.notes}\n` : '';
  return `你是需求分析专家。请回顾本会话中迄今为止的全部需求讨论内容，将其提炼为一份结构化的「需求画像」，供后续业务流程与接口设计阶段直接引用。保持只读，不要修改任何文件。
${draft}
【提炼要求】
1. 只汇总讨论中已经明确的内容；推测性、待确认的内容放入 openQuestions，不要编造。
2. 每个字段用简洁中文描述；acceptance 与 openQuestions 为字符串条目数组。
3. 某个方面确实没有讨论到时，对应字段填空字符串或空数组。

【输出要求】
最后一条消息中只输出一个 \`\`\`json 代码块，结构如下：
{
  "goal": "一句话需求目标",
  "background": "业务背景与动机",
  "scope": "范围说明与明确排除项",
  "constraints": "技术/业务约束",
  "acceptance": ["验收标准1", "验收标准2"],
  "openQuestions": ["尚未明确、需要人工决策的问题1"]
}`;
}

/* ---------------- JSON 抽取（通用有界括号匹配 + 容错解析） ---------------- */

function matchingBrace(text, start, budget) {
  let depth = 0, inStr = false;
  for (let i = start; i < text.length; i++) {
    if (--budget.left < 0) return -1;
    const c = text[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

function tryParse(s) {
  try { return JSON.parse(s); }
  catch {
    try { return JSON.parse(s.replace(/,\s*([}\]])/g, '$1')); }
    catch { return null; }
  }
}

/**
 * 从模型输出文本中按指定校验器抽取 JSON 契约（代码块从后往前试，裸 JSON 兜底）。
 */
export function extractJsonWith(text, isValid, hintKey = '') {
  if (!text || typeof isValid !== 'function') return null;
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(m => m[1]);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const parsed = tryParse(blocks[i]);
    if (isValid(parsed)) return parsed;
  }
  const budget = { left: 8_000_000 };
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const end = matchingBrace(text, start, budget);
    if (end < 0) { if (budget.left <= 0) break; continue; }
    const candidate = text.slice(start, end + 1);
    if (hintKey && !candidate.includes(hintKey)) continue;
    const parsed = tryParse(candidate);
    if (isValid(parsed)) return parsed;
  }
  return null;
}

/* ---------------- 各阶段契约校验与归一化 ---------------- */

const isBizFlow = p => !!p && Array.isArray(p.nodes) && p.nodes.length > 0;
const isApiFlow = p => !!p && Array.isArray(p.functions) && p.functions.length > 0;
const isTasks = p => !!p && Array.isArray(p.tasks) && p.tasks.length > 0;
const isImplement = p => !!p && Array.isArray(p.results) && p.results.length > 0;

function normalizeBizFlow(raw) {
  raw = obj(raw);
  if (!isBizFlow(raw)) return null;
  const usedIds = new Set();
  const nodes = raw.nodes.map((item, i) => {
    const n = obj(item);
    const id = uniqueId(String(n.id || `n${i}`), usedIds);
    const type = ['start', 'step', 'decision', 'end'].includes(n.type) ? n.type : 'step';
    return {
      id,
      label: String(n.label || n.name || `步骤${i + 1}`),
      type,
      actor: String(n.actor || ''),
      desc: String(n.desc || '')
    };
  });
  const nodeIds = new Set(nodes.map(n => n.id));
  const edges = (Array.isArray(raw.edges) ? raw.edges : [])
    .map(item => {
      const e = obj(item);
      const from = String(e.from || e.source || '');
      const to = String(e.to || e.target || '');
      const kind = ['normal', 'branch', 'loop'].includes(e.kind) ? e.kind : 'normal';
      return { from, to, label: String(e.label || ''), kind };
    })
    .filter(e => e.from && e.to && nodeIds.has(e.from) && nodeIds.has(e.to));
  return {
    title: String(raw.title || '业务流程'),
    summary: String(raw.summary || ''),
    actors: strArr(raw.actors),
    nodes,
    edges
  };
}

function arrParams(a) {
  return (Array.isArray(a) ? a : []).map(p => ({
    name: String(p?.name || ''), type: String(p?.type || ''),
    req: !!p?.req, desc: String(p?.desc || '')
  })).filter(p => p.name);
}

export function normalizeContract(raw) {
  raw = obj(raw);
  if (!isApiFlow(raw)) return null;
  const usedIds = new Set();
  const functions = raw.functions.map((item, i) => {
    const f = obj(item);
    const id = uniqueId(String(f.id || `fn${i}`), usedIds);
    return {
      id,
      name: String(f.name || `功能${i + 1}`),
      method: ['get', 'post', 'put', 'delete'].includes(String(f.method || '').toLowerCase())
        ? String(f.method).toLowerCase() : 'get',
      url: String(f.url || '/'),
      desc: String(f.desc || ''),
      tag: Array.isArray(f.tag) && f.tag.length === 2 ? f.tag.map(String) : ['success', '链路完整'],
      front: (Array.isArray(f.front) ? f.front : []).slice(0, 3).map(step => {
        const s = obj(step);
        return { t: s.t || 'vue', n: String(s.n || ''), s: String(s.s || '') };
      }),
      params: {
        path:  arrParams(obj(f.params).path),
        query: arrParams(obj(f.params).query),
        body:  arrParams(obj(f.params).body),
      },
      logic: (Array.isArray(f.logic) ? f.logic : []).map(step => {
        const l = obj(step);
        return {
          t: ['check', 'logic', 'data'].includes(l.t) ? l.t : 'logic',
          n: String(l.n || ''), where: String(l.where || ''),
          branch: !!l.branch, tx: l.tx === 'begin' || l.tx === 'in' ? l.tx : null
        };
      }),
      branchText: Array.isArray(f.branchText) ? f.branchText.map(String) : [],
      clsCount: Number(f.clsCount) || 0,
    };
  });
  return { file: String(raw.file || ''), functions };
}

function normalizeTasks(raw) {
  raw = obj(raw);
  if (!isTasks(raw)) return null;
  const usedIds = new Set();
  const tasks = raw.tasks.map((item, i) => {
    const t = obj(item);
    const id = uniqueId(String(t.id || `T${i + 1}`), usedIds);
    return {
      id,
      title: String(t.title || `任务 ${i + 1}`),
      desc: String(t.desc || ''),
      files: strArr(t.files),
      deps: strArr(t.deps),
      apiIds: strArr(t.apiIds),
      accept: strArr(t.accept)
    };
  });
  return { summary: String(raw.summary || ''), tasks };
}

function normalizeImplement(raw) {
  raw = obj(raw);
  if (!isImplement(raw)) return null;
  const results = raw.results.map((item, i) => {
    const r = obj(item);
    const status = ['done', 'partial', 'failed'].includes(r.status) ? r.status : 'done';
    return {
      taskId: String(r.taskId || `T${i + 1}`),
      status,
      filesChanged: strArr(r.filesChanged),
      notes: String(r.notes || '')
    };
  });
  return {
    summary: String(raw.summary || ''),
    results,
    nextSteps: strArr(raw.nextSteps)
  };
}

const isDigest = p => !!p && typeof p === 'object' && !Array.isArray(p) && (
  String(p.goal || '').trim() || String(p.background || '').trim() ||
  String(p.scope || '').trim() || String(p.constraints || '').trim() ||
  (Array.isArray(p.acceptance) && p.acceptance.length) ||
  (Array.isArray(p.openQuestions) && p.openQuestions.length)
);

function normalizeDigest(raw) {
  raw = obj(raw);
  if (!isDigest(raw)) return null;
  return {
    goal: String(raw.goal || '').trim(),
    background: String(raw.background || '').trim(),
    scope: String(raw.scope || '').trim(),
    constraints: String(raw.constraints || '').trim(),
    acceptance: strArr(raw.acceptance),
    openQuestions: strArr(raw.openQuestions),
  };
}

const STAGE_HANDLERS = {
  digest:    { buildPrompt: buildDigestPrompt,    validate: isDigest,    normalize: normalizeDigest },
  bizFlow:   { buildPrompt: buildBizFlowPrompt,   validate: isBizFlow,   normalize: normalizeBizFlow },
  apiFlow:   { buildPrompt: buildApiFlowPrompt,   validate: isApiFlow,   normalize: normalizeContract },
  tasks:     { buildPrompt: buildTasksPrompt,     validate: isTasks,     normalize: normalizeTasks },
  implement: { buildPrompt: buildImplementPrompt, validate: isImplement, normalize: normalizeImplement },
};

/** 组装指定阶段的提示词 */
export function buildStagePrompt(stage, context = {}) {
  const h = STAGE_HANDLERS[stage];
  if (!h) throw new Error(`不支持的工作流阶段: ${stage}`);
  return h.buildPrompt(context);
}

/** 按阶段从回复文本抽取对应结构的 JSON */
export function extractStageJson(stage, text) {
  const h = STAGE_HANDLERS[stage];
  const meta = STAGE_META[stage];
  if (!h || !meta) return null;
  return extractJsonWith(text, h.validate, meta.hintKey || '');
}

/** 按阶段归一化契约对象（永不抛异常） */
export function normalizeStageContract(stage, raw) {
  const h = STAGE_HANDLERS[stage];
  return h ? h.normalize(raw) : null;
}

/** 兼容辅助：接口流程图提示词与抽取 */
export const buildPrompt = (entryRel, backendRel) => buildApiFlowPrompt({ entryRel, backendRel });
export const extractJson = text => extractStageJson('apiFlow', text);
