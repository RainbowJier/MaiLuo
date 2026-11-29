/** 链路图/链路条的纯数据构建（与 UI demo 同一套配色与布局算法） */

export const NODE_STYLE = {
  vue:  { bg: '#FFFFFF', border: '#D97757', bw: 2.5, label: '#C15F3C' },
  api:  { bg: '#C99B7A' },
  http: { bg: '#5F7D58' },
  check:{ bg: '#B08034' },
  logic:{ bg: '#D97757' },
  data: { bg: '#5A6E8C' },
  err:  { bg: '#B54A35', label: '#B54A35' },
  start:    { bg: '#5F7D58' },
  step:     { bg: '#D97757' },
  decision: { bg: '#B08034' },
  end:      { bg: '#5A6E8C' },
};
/** HTTP 节点统一使用 GET 的绿色（不再按方法着色） */
export const METHOD_COLOR = { get: '#5F7D58', post: '#5F7D58', put: '#5F7D58', delete: '#5F7D58' };
export const BAR_LETTER = { vue: 'V', api: 'A', http: 'M' };
export const BAR_TITLE = { vue: 'Vue 事件函数', api: 'API 封装', http: 'HTTP 请求', check: '参数校验', logic: '业务逻辑', data: '数据读写' };

export const seq = fn => [...(fn.front || []), ...(fn.logic || [])];
/** 图节点标签截断（完整文案保留在 tooltip / 下方链路卡） */
export const cut = (s, n = 12) => {
  const t = String(s || '');
  return t.length > n ? t.slice(0, n) + '…' : t;
};
export const stepLoc = s => s.s || s.where || '';
export const paramSummary = fn => {
  const p = fn.params || {}; const parts = [];
  if (p.path?.length)  parts.push('Path: '  + p.path.map(i => i.name).join(', '));
  if (p.query?.length) parts.push('Query: ' + p.query.map(i => i.name).join(', '));
  if (p.body?.length)  parts.push('Body: '  + p.body.map(i => i.name).join(', '));
  return parts.join(' · ');
};
/**
 * tooltip 走 ECharts 的 HTML 渲染（innerHTML）。节点名、来源行号、URL 都是模型从被分析
 * 项目里读出来再输出的文本，必须转义：否则源码里埋一段带 <img onerror=…> 的注释，就可能
 * 经模型输出进到渲染进程执行，而这里的 window.api 能往一个免确认的 Claude 终端里打字。
 * 只有我们自己拼的 <br/> 保留为标签。
 */
export const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function baseNode(name, x, y, size, type, extra = {}) {
  const st = NODE_STYLE[type] || {};
  return {
    name, x, y, symbolSize: size, draggable: true,
    itemStyle: { color: extra.bg || st.bg, borderColor: st.border || extra.bg || st.bg, borderWidth: st.bw || 0 },
    label: {
      show: true, position: extra.pos || 'bottom', distance: 6,
      color: extra.labelColor || st.label || '#1F1E1D', fontSize: extra.fSize || 11,
      fontFamily: "'Cascadia Code', Consolas, monospace", fontWeight: 500,
      formatter: extra.short || name
    },
    tip: extra.tip || ''
  };
}
export function baseLink(s, t, label, opt = {}) {
  return {
    source: s, target: t, value: label,
    lineStyle: { color: opt.color || '#B3B0A6', width: opt.w || 1.8, curveness: opt.c || 0.08, type: opt.type || 'solid' },
    label: { show: opt.showLabel !== false, fontSize: 10, color: opt.labelColor || '#83827D', formatter: '{c}' }
  };
}
export function chartOption(nodes, links) {
  return {
    backgroundColor: '#FAF9F5',
    animationDuration: 800,
    animationEasing: 'cubicOut',
    tooltip: {
      trigger: 'item', backgroundColor: '#FFFFFF', borderColor: '#E3E0D6',
      textStyle: { color: '#1F1E1D', fontSize: 12 },
      extraCssText: 'box-shadow: 0 8px 20px rgba(60,50,30,0.12); border-radius: 7px; white-space: pre-wrap;',
      formatter: p => p.dataType === 'edge'
        ? `${escapeHtml(p.data.source)} → ${escapeHtml(p.data.target)}<br/><b>${escapeHtml(p.data.value)}</b>`
        : `<b>${escapeHtml(p.name)}</b>` + (p.data.tip ? `<br/><span style="color:#83827D">${p.data.tip}</span>` : '')
    },
    series: [{
      type: 'graph', layout: 'none', roam: true,
      edgeSymbol: ['none', 'arrow'], edgeSymbolSize: [0, 7],
      emphasis: { focus: 'adjacency', lineStyle: { width: 3 } },
      data: nodes, links
    }]
  };
}

/** 全部功能：泳道总览 */
export function buildAllGraph(functions, width = 900) {
  const nodes = [], links = [];
  const entryName = 'entry.vue';
  const httpX = 280, startX = 460;
  // 按容器宽度收口逻辑点间距，避免最右一列贴边被裁
  const maxLogic = Math.max(1, ...functions.map(f => (f.logic || []).length));
  const gap = Math.max(96, Math.min(150, (width - startX - 80) / Math.max(1, maxLogic - 1)));
  const laneH = 120;
  nodes.push(baseNode(entryName, 80, (functions.length - 1) * laneH / 2 + 70, 50, 'vue'));
  functions.forEach((fn, li) => {
    const y = 70 + li * laneH;
    const tail = fn.url.split('/').filter(Boolean).pop() || '/';
    const httpName = `${fn.id}::${fn.method.toUpperCase()} ${tail}`;
    nodes.push(baseNode(httpName, httpX, y, 42, 'http', {
      bg: METHOD_COLOR[fn.method],
      short: `${fn.name}\n${fn.method.toUpperCase()} ${tail}`,
      tip: `${escapeHtml(fn.url)}<br>${escapeHtml(paramSummary(fn))}`
    }));
    links.push(baseLink(entryName, httpName, fn.method.toUpperCase(), { showLabel: false }));
    let prev = httpName;
    (fn.logic || []).forEach((step, i) => {
      const name = `${fn.id}:${i}:${step.n}`;
      nodes.push(baseNode(name, startX + i * gap, y, 38, step.t, {
        short: cut(step.n, 11),
        tip: escapeHtml(step.where),
        pos: i % 2 === 0 ? 'bottom' : 'top',   // 上下交错，避免相邻标签压字
        fSize: 10.5
      }));
      links.push(baseLink(prev, name, '', { showLabel: false }));
      prev = name;
    });
  });
  return { nodes, links };
}

/** 单功能：前端三段 + 逻辑点 水平链（标签上下交错） */
export function buildFnGraph(fn) {
  const nodes = [], links = [];
  const main = seq(fn);
  const N = main.length || 1;
  const startX = 80, gap = Math.min(150, 1150 / Math.max(1, N - 1));
  const yMid = 170;
  main.forEach((step, i) => {
    let bg;
    if (step.t === 'http') bg = METHOD_COLOR[fn.method];
    const name = `${i}. ${step.n}`;
    const pos = i % 2 === 0 ? 'bottom' : 'top';
    nodes.push(baseNode(name, startX + i * gap, yMid, step.t === 'vue' ? 48 : 40, step.t, {
      bg, tip: escapeHtml(stepLoc(step)), short: cut(step.n, 14), pos, fSize: 10.5
    }));
    if (i > 0) {
      const edgeLabel = i === 1 ? '调用' : (i === 2 ? fn.method.toUpperCase() : '');
      links.push(baseLink(`${i - 1}. ${main[i - 1].n}`, name, edgeLabel, { c: 0.05, showLabel: !!edgeLabel }));
    }
  });
  (fn.logic || []).forEach((step, i) => {
    if (!step.branch) return;
    const srcIdx = (fn.front || []).length + i;
    const srcName = `${srcIdx}. ${step.n}`;
    const errName = `✗ ${step.n}失败`;
    if (!nodes.find(n => n.name === errName)) {
      nodes.push(baseNode(errName, startX + srcIdx * gap, yMid + 150, 30, 'err', { short: '✗ 中断 →\n异常返回' }));
    }
    links.push(baseLink(srcName, errName, '✗ 失败', { c: 0.12, color: '#C96A54', type: 'dashed', labelColor: '#B54A35' }));
  });
  return { nodes, links };
}

/**
 * 业务流程图：基于有向边做无环分层（BFS/最长前驱层），自动计算 (x, y) 坐标，
 * 回环边（loop）以较大曲率绕行，避免与主流程边重叠。
 */
export function buildBizFlowGraph(bizFlow, width = 900) {
  const rawNodes = Array.isArray(bizFlow?.nodes) ? bizFlow.nodes : [];
  const rawEdges = Array.isArray(bizFlow?.edges) ? bizFlow.edges : [];
  if (!rawNodes.length) return { nodes: [], links: [] };

  const out = new Map(rawNodes.map(n => [n.id, []]));
  const inDeg = new Map(rawNodes.map(n => [n.id, 0]));
  for (const e of rawEdges) {
    if (!out.has(e.from) || !out.has(e.to) || e.from === e.to) continue;
    // 回环边不参与前向分层，避免形成环导致全部节点塌缩
    if (e.kind === 'loop') continue;
    out.get(e.from).push(e.to);
    inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1);
  }

  // Kahn 拓扑分层；遇到非 loop 标记的隐式环时，按剩余节点顺序补层
  const layer = new Map();
  const queue = [];
  for (const n of rawNodes) {
    if ((inDeg.get(n.id) || 0) === 0) { layer.set(n.id, 0); queue.push(n.id); }
  }
  if (!queue.length) { layer.set(rawNodes[0].id, 0); queue.push(rawNodes[0].id); }

  const visited = new Set();
  while (queue.length) {
    const u = queue.shift();
    if (visited.has(u)) continue;
    visited.add(u);
    const lu = layer.get(u) ?? 0;
    for (const v of out.get(u) || []) {
      layer.set(v, Math.max(layer.get(v) ?? 0, lu + 1));
      const nextDeg = (inDeg.get(v) || 0) - 1;
      inDeg.set(v, nextDeg);
      if (nextDeg <= 0 && !visited.has(v)) queue.push(v);
    }
  }
  let maxLayer = Math.max(0, ...layer.values());
  for (const n of rawNodes) {
    if (!layer.has(n.id)) layer.set(n.id, ++maxLayer);
  }

  const cols = new Map();
  for (const n of rawNodes) {
    const l = layer.get(n.id);
    if (!cols.has(l)) cols.set(l, []);
    cols.get(l).push(n);
  }
  const colKeys = [...cols.keys()].sort((a, b) => a - b);
  const startX = 90;
  const colGap = Math.max(120, Math.min(200, (width - 180) / Math.max(1, colKeys.length - 1)));
  const maxRows = Math.max(1, ...[...cols.values()].map(a => a.length));
  const rowGap = 115;
  const centerY = Math.max(160, (maxRows * rowGap) / 2 + 40);

  const idToNodeName = new Map();
  const nodes = [];
  colKeys.forEach((lk, ci) => {
    const list = cols.get(lk);
    const x = startX + ci * colGap;
    const topY = centerY - ((list.length - 1) * rowGap) / 2;
    list.forEach((n, ri) => {
      const y = topY + ri * rowGap;
      const nodeName = `${n.id}::${n.label}`;
      idToNodeName.set(n.id, nodeName);
      const size = n.type === 'start' || n.type === 'end' ? 46 : (n.type === 'decision' ? 44 : 40);
      const tipParts = [];
      if (n.actor) tipParts.push(`角色：${escapeHtml(n.actor)}`);
      if (n.desc) tipParts.push(escapeHtml(n.desc));
      nodes.push(baseNode(nodeName, x, y, size, n.type, {
        short: cut(n.label, 12),
        tip: tipParts.join('<br/>'),
        pos: ri % 2 === 0 ? 'bottom' : 'top',
        fSize: 10.5
      }));
    });
  });

  const links = rawEdges
    .filter(e => idToNodeName.has(e.from) && idToNodeName.has(e.to))
    .map(e => {
      const isLoop = e.kind === 'loop';
      const isBranch = e.kind === 'branch';
      return baseLink(idToNodeName.get(e.from), idToNodeName.get(e.to), e.label || '', {
        color: isLoop ? '#5A6E8C' : (isBranch ? '#B08034' : '#B3B0A6'),
        type: isLoop || isBranch ? 'dashed' : 'solid',
        c: isLoop ? 0.35 : (isBranch ? 0.16 : 0.06),
        labelColor: isLoop ? '#5A6E8C' : (isBranch ? '#B08034' : '#83827D'),
        showLabel: !!e.label
      });
    });

  return { nodes, links };
}
