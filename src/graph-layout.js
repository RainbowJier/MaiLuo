/**
 * 零依赖分层 DAG / 泳道布局与贝塞尔边路由引擎（纯 JS，可在 node:test 中直接单测）。
 *
 * 提供：
 * - `layoutLayeredGraph(opts)`：回环破环 + 最长路径拓扑分层 + 重心法降交叉（或按 actor 泳道分组）+ 边路由。
 * - `routeEdgePath(src, dst, isLoop)`：平滑三次贝塞尔 / 回环拱形 SVG 路径与标签中点计算。
 * - `buildTaskDagGraph(tasksData, width)`：将 tasks 阶段契约转为带关键路径高亮的有向图数据。
 */

const round1 = n => Math.round(Number(n || 0) * 10) / 10;

function cutLabel(text, max = 18) {
  const s = String(text ?? '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function nodeIdOf(n, fallbackIndex = 0) {
  const id = n?.id ?? n?.name;
  return id != null && String(id).trim() ? String(id) : `n${fallbackIndex + 1}`;
}

function edgeFromOf(e) {
  const v = e?.from ?? e?.source;
  return v != null ? String(v) : '';
}

function edgeToOf(e) {
  const v = e?.to ?? e?.target;
  return v != null ? String(v) : '';
}

function toBox(node) {
  const x = Number(node?.x) || 0;
  const y = Number(node?.y) || 0;
  const w = Number(node?.w ?? node?.width) || 0;
  const h = Number(node?.h ?? node?.height) || 0;
  if (w > 0 && h > 0) {
    return { x, y, w, h, cx: x + w / 2, cy: y + h / 2, isBox: true };
  }
  const r = Number(node?.r ?? (node?.symbolSize ? node.symbolSize / 2 : 0)) || 0;
  return { x: x - r, y: y - r, w: r * 2, h: r * 2, cx: x, cy: y, r, isBox: false };
}

function cubicMidpoint(p0, p1, p2, p3) {
  return {
    x: round1((p0.x + 3 * p1.x + 3 * p2.x + p3.x) / 8),
    y: round1((p0.y + 3 * p1.y + 3 * p2.y + p3.y) / 8),
  };
}

/**
 * 为两个节点生成平滑的 SVG 路径（三次贝塞尔 / 回环拱形）与中点坐标。
 * @param {{ x: number, y: number, w?: number, h?: number, r?: number, symbolSize?: number, id?: string }} src
 * @param {{ x: number, y: number, w?: number, h?: number, r?: number, symbolSize?: number, id?: string }} dst
 * @param {boolean} [isLoop=false]
 * @param {{ archOffset?: number }} [opts]
 * @returns {{ path: string, d: string, points: Array<{x:number,y:number}>, mid: {x:number,y:number}, labelX: number, labelY: number }}
 */
export function routeEdgePath(src, dst, isLoop = false, opts = {}) {
  const a = toBox(src);
  const b = toBox(dst);
  const sameNode = (src && dst && src === dst)
    || (src?.id != null && dst?.id != null && String(src.id) === String(dst.id))
    || (Math.abs(a.cx - b.cx) < 0.5 && Math.abs(a.cy - b.cy) < 0.5 && Math.abs(a.w - b.w) < 0.5 && Math.abs(a.h - b.h) < 0.5);

  let p0, p1, p2, p3;

  if (sameNode) {
    const span = Math.max(18, a.w * 0.24);
    const lift = Math.max(48, a.h * 0.9 + 16);
    p0 = { x: round1(a.cx + span), y: round1(a.y) };
    p3 = { x: round1(a.cx - span), y: round1(a.y) };
    p1 = { x: round1(a.cx + span * 2.1), y: round1(a.y - lift) };
    p2 = { x: round1(a.cx - span * 2.1), y: round1(a.y - lift) };
  } else if (isLoop || b.cx < a.cx - 4) {
    // 回环边 / 反向边：从两节点底边向下绕弧，避免穿过主流程节点
    const sx = round1(a.cx);
    const sy = round1(a.y + a.h);
    const tx = round1(b.cx);
    const ty = round1(b.y + b.h);
    const baseBottom = Math.max(sy, ty);
    const arch = Math.min(128, Math.max(42, (opts.archOffset || 44) + Math.abs(sx - tx) * 0.14));
    p0 = { x: sx, y: sy };
    p1 = { x: sx, y: round1(baseBottom + arch) };
    p2 = { x: tx, y: round1(baseBottom + arch) };
    p3 = { x: tx, y: ty };
  } else if (b.x >= a.x + a.w - 4) {
    // 标准左 -> 右前向边
    const sx = round1(a.x + a.w);
    const sy = round1(a.cy);
    const tx = round1(b.x);
    const ty = round1(b.cy);
    const dx = Math.max(24, (tx - sx) * 0.45);
    const lift = Number(opts.archOffset) || 0;
    p0 = { x: sx, y: sy };
    p1 = { x: round1(sx + dx), y: round1(sy + lift) };
    p2 = { x: round1(tx - dx), y: round1(ty + lift) };
    p3 = { x: tx, y: ty };
  } else if (b.y >= a.y + a.h - 4 || a.y >= b.y + b.h - 4) {
    // 同列上下边（如异常分支）
    const down = b.cy >= a.cy;
    const sx = round1(a.cx);
    const sy = round1(down ? a.y + a.h : a.y);
    const tx = round1(b.cx);
    const ty = round1(down ? b.y : b.y + b.h);
    const dy = Math.max(20, Math.abs(ty - sy) * 0.45);
    p0 = { x: sx, y: sy };
    p1 = { x: sx, y: round1(sy + (down ? dy : -dy)) };
    p2 = { x: tx, y: round1(ty + (down ? -dy : dy)) };
    p3 = { x: tx, y: ty };
  } else {
    // 重叠或极近节点的兜底平滑曲线
    const sx = round1(a.x + a.w);
    const sy = round1(a.cy);
    const tx = round1(b.x);
    const ty = round1(b.cy);
    const lift = opts.archOffset || -36;
    p0 = { x: sx, y: sy };
    p1 = { x: round1(sx + 32), y: round1(sy + lift) };
    p2 = { x: round1(tx - 32), y: round1(ty + lift) };
    p3 = { x: tx, y: ty };
  }

  const path = `M ${p0.x} ${p0.y} C ${p1.x} ${p1.y}, ${p2.x} ${p2.y}, ${p3.x} ${p3.y}`;
  const mid = cubicMidpoint(p0, p1, p2, p3);
  return {
    path,
    d: path,
    points: [p0, p1, p2, p3],
    mid,
    labelX: mid.x,
    labelY: mid.y,
  };
}

/**
 * 分层 DAG + 泳道布局算法：
 * 1. DFS 检测并断开所有隐式/显式回环边（标记 `isLoop: true`）。
 * 2. 最长路径拓扑分层，保证全部前向边严格满足 `layer(from) < layer(to)`。
 * 3. 层内排序：默认多轮前后向重心法（barycenter）减少边交叉；`swimlanes: true` 时按 `actor` 分泳道。
 * 4. 计算每个节点的 `(x, y, w, h, layer)` 与每条边的 SVG 路径及中点。
 */
export function layoutLayeredGraph({
  nodes: rawNodes = [],
  edges: rawEdges = [],
  width = 900,
  nodeWidth = 172,
  nodeHeight = 52,
  layerGap = 88,
  nodeGap = 28,
  swimlanes = false,
} = {}) {
  const inputNodes = Array.isArray(rawNodes) ? rawNodes : [];
  const inputEdges = Array.isArray(rawEdges) ? rawEdges : [];
  if (!inputNodes.length) {
    return { nodes: [], edges: [], width: Math.max(320, width), height: 240, lanes: [] };
  }

  // 1. 节点归一化并去重
  const seenIds = new Set();
  const nodeList = [];
  const indexById = new Map();
  for (let i = 0; i < inputNodes.length; i += 1) {
    const raw = inputNodes[i];
    if (!raw || typeof raw !== 'object') continue;
    const id = nodeIdOf(raw, i);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const w = Math.max(40, Number(raw.w ?? raw.width) || nodeWidth);
    const h = Math.max(24, Number(raw.h ?? raw.height) || nodeHeight);
    indexById.set(id, nodeList.length);
    nodeList.push({ ...raw, id, w, h });
  }

  // 2. 过滤悬空边，区分显式回环 / 自环与候选前向边
  const normalizedEdges = [];
  const candidateOut = new Map(nodeList.map(n => [n.id, []]));
  const rawInDeg = new Map(nodeList.map(n => [n.id, 0]));

  for (let i = 0; i < inputEdges.length; i += 1) {
    const raw = inputEdges[i];
    if (!raw || typeof raw !== 'object') continue;
    const from = edgeFromOf(raw);
    const to = edgeToOf(raw);
    if (!seenIds.has(from) || !seenIds.has(to)) continue;
    const explicitLoop = raw.isLoop === true || raw.kind === 'loop' || from === to;
    const rec = {
      raw,
      index: i,
      from,
      to,
      isLoop: explicitLoop,
    };
    normalizedEdges.push(rec);
    if (!explicitLoop) {
      candidateOut.get(from).push(rec);
      rawInDeg.set(to, (rawInDeg.get(to) || 0) + 1);
    }
  }

  // 3. DFS 破环：先从入度为 0 的起点出发，保证自然流向不被误判为回边
  const state = new Map(); // 0/undef = unvisited, 1 = visiting, 2 = visited
  const dfsStartOrder = [
    ...nodeList.filter(n => (rawInDeg.get(n.id) || 0) === 0).map(n => n.id),
    ...nodeList.filter(n => (rawInDeg.get(n.id) || 0) > 0).map(n => n.id),
  ];

  function dfs(u) {
    state.set(u, 1);
    for (const rec of candidateOut.get(u) || []) {
      if (rec.isLoop) continue;
      const vState = state.get(rec.to) || 0;
      if (vState === 1) {
        rec.isLoop = true; // 发现回边，断开环路
      } else if (vState === 0) {
        dfs(rec.to);
      }
    }
    state.set(u, 2);
  }
  for (const id of dfsStartOrder) {
    if (!state.get(id)) dfs(id);
  }

  // 4. 在无环 DAG 上构建邻接表并做最长路径拓扑分层
  const dagOut = new Map(nodeList.map(n => [n.id, []]));
  const dagIn = new Map(nodeList.map(n => [n.id, []]));
  const inDeg = new Map(nodeList.map(n => [n.id, 0]));

  for (const rec of normalizedEdges) {
    if (rec.isLoop) continue;
    dagOut.get(rec.from).push(rec.to);
    dagIn.get(rec.to).push(rec.from);
    inDeg.set(rec.to, (inDeg.get(rec.to) || 0) + 1);
  }

  const layerOf = new Map();
  const queue = [];
  for (const n of nodeList) {
    if ((inDeg.get(n.id) || 0) === 0) {
      layerOf.set(n.id, 0);
      queue.push(n.id);
    }
  }

  while (queue.length) {
    const u = queue.shift();
    const lu = layerOf.get(u) ?? 0;
    for (const v of dagOut.get(u) || []) {
      const nextLayer = lu + 1;
      if ((layerOf.get(v) ?? -1) < nextLayer) layerOf.set(v, nextLayer);
      const rem = (inDeg.get(v) || 1) - 1;
      inDeg.set(v, rem);
      if (rem === 0) queue.push(v);
    }
  }
  for (const n of nodeList) {
    if (!layerOf.has(n.id)) layerOf.set(n.id, 0);
  }

  // 防御检查：任何前向边如出现 layer(from) >= layer(to) 一律标为回环
  for (const rec of normalizedEdges) {
    if (!rec.isLoop && (layerOf.get(rec.from) ?? 0) >= (layerOf.get(rec.to) ?? 0)) {
      rec.isLoop = true;
    }
  }

  // 按层分桶
  const maxLayer = Math.max(0, ...layerOf.values());
  const layers = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of nodeList) {
    layers[layerOf.get(n.id) ?? 0].push(n);
  }

  // 5. 层内排序：多轮前后向重心法（barycenter）减少边交叉
  function buildPosMap() {
    const pos = new Map();
    for (const col of layers) {
      const len = Math.max(1, col.length);
      col.forEach((n, idx) => pos.set(n.id, (idx + 0.5) / len));
    }
    return pos;
  }

  function sortLayerByNeighbors(layerIdx, neighborMap) {
    const col = layers[layerIdx];
    if (col.length <= 1) return;
    const pos = buildPosMap();
    const score = new Map();
    for (const n of col) {
      const neighbors = (neighborMap.get(n.id) || []).filter(id => pos.has(id));
      if (neighbors.length) {
        const sum = neighbors.reduce((acc, id) => acc + pos.get(id), 0);
        score.set(n.id, sum / neighbors.length);
      } else {
        score.set(n.id, pos.get(n.id));
      }
    }
    col.sort((a, b) => {
      const diff = score.get(a.id) - score.get(b.id);
      if (Math.abs(diff) > 1e-6) return diff;
      return (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0);
    });
  }

  const SWEEPS = 4;
  for (let pass = 0; pass < SWEEPS; pass += 1) {
    for (let l = 1; l < layers.length; l += 1) sortLayerByNeighbors(l, dagIn);
    for (let l = layers.length - 2; l >= 0; l -= 1) sortLayerByNeighbors(l, dagOut);
  }

  // 6. 坐标分配（普通分层 vs 泳道模式）
  const padX = swimlanes ? 136 : 48;
  const padY = 40;
  const colWidths = layers.map(col => (col.length ? Math.max(...col.map(n => n.w)) : nodeWidth));
  const colX = [];
  let cursorX = padX;
  for (let l = 0; l < layers.length; l += 1) {
    colX.push(cursorX);
    cursorX += colWidths[l] + layerGap;
  }
  const contentRight = layers.length ? colX[layers.length - 1] + colWidths[layers.length - 1] : padX;
  const totalWidth = Math.max(width, Math.round(contentRight + 48));

  const placedById = new Map();
  const lanes = [];
  let totalHeight = 240;

  if (swimlanes) {
    // 收集泳道（按节点出现顺序）
    const actorOf = n => String(n.actor ?? '').trim() || '默认';
    const actorOrder = [];
    const actorSeen = new Set();
    for (const n of nodeList) {
      const a = actorOf(n);
      if (!actorSeen.has(a)) { actorSeen.add(a); actorOrder.push(a); }
    }

    const lanePadY = 18;
    let laneY = padY;
    for (const actor of actorOrder) {
      // 计算该泳道在所有层中最多堆叠高度
      let maxLaneContentH = nodeHeight;
      const cellNodesByLayer = layers.map(col => col.filter(n => actorOf(n) === actor));
      for (const cell of cellNodesByLayer) {
        if (!cell.length) continue;
        const h = cell.reduce((acc, n) => acc + n.h, 0) + (cell.length - 1) * nodeGap;
        if (h > maxLaneContentH) maxLaneContentH = h;
      }
      const laneH = Math.round(maxLaneContentH + lanePadY * 2);
      lanes.push({ actor, y: laneY, height: laneH });

      for (let l = 0; l < layers.length; l += 1) {
        const cell = cellNodesByLayer[l];
        if (!cell.length) continue;
        const cellH = cell.reduce((acc, n) => acc + n.h, 0) + (cell.length - 1) * nodeGap;
        let y = laneY + (laneH - cellH) / 2;
        for (const n of cell) {
          const x = Math.round(colX[l] + (colWidths[l] - n.w) / 2);
          placedById.set(n.id, { ...n, x, y: Math.round(y), layer: l });
          y += n.h + nodeGap;
        }
      }
      laneY += laneH;
    }
    totalHeight = Math.max(240, Math.round(laneY + padY));
  } else {
    const colHeights = layers.map(col => (
      col.length ? col.reduce((acc, n) => acc + n.h, 0) + (col.length - 1) * nodeGap : 0
    ));
    const maxColH = Math.max(nodeHeight, ...colHeights);
    totalHeight = Math.max(240, Math.round(maxColH + padY * 2));

    for (let l = 0; l < layers.length; l += 1) {
      const col = layers[l];
      if (!col.length) continue;
      let y = (totalHeight - colHeights[l]) / 2;
      for (const n of col) {
        const x = Math.round(colX[l] + (colWidths[l] - n.w) / 2);
        placedById.set(n.id, { ...n, x, y: Math.round(y), layer: l });
        y += n.h + nodeGap;
      }
    }
  }

  // 保持与输入一致的顺序输出节点，附带完整几何与层级信息
  const placedNodes = nodeList.map(n => placedById.get(n.id));

  // 7. 边路由：跨层且近似水平的边若可能穿过中间节点，轻微上拱绕行
  const placedEdges = normalizedEdges.map(rec => {
    const src = placedById.get(rec.from);
    const dst = placedById.get(rec.to);
    let archOffset = Number(rec.raw?.archOffset) || 0;
    if (!archOffset && !rec.isLoop && dst.layer - src.layer > 1) {
      const midY = (src.y + src.h / 2 + dst.y + dst.h / 2) / 2;
      const blocks = placedNodes.some(n =>
        n.layer > src.layer && n.layer < dst.layer
        && midY >= n.y - 10 && midY <= n.y + n.h + 10
      );
      if (blocks) archOffset = -42;
    }
    const routed = routeEdgePath(src, dst, rec.isLoop, { archOffset });
    return {
      ...rec.raw,
      from: rec.from,
      to: rec.to,
      source: rec.from,
      target: rec.to,
      isLoop: rec.isLoop,
      archOffset: archOffset || 0,
      points: routed.points,
      path: routed.path,
      d: routed.d,
      mid: routed.mid,
      labelX: routed.labelX,
      labelY: routed.labelY,
    };
  });

  // 若存在回环拱线超出底部，适当扩展画布高度避免被裁切
  let maxBottom = totalHeight;
  for (const e of placedEdges) {
    for (const pt of e.points) {
      if (pt.y + 24 > maxBottom) maxBottom = Math.round(pt.y + 24);
    }
  }

  return {
    nodes: placedNodes,
    edges: placedEdges,
    width: totalWidth,
    height: maxBottom,
    lanes,
  };
}

/**
 * 将 tasks 阶段契约（`{ summary?, tasks: [{ id, title, desc?, deps, files, apiIds?, accept? }] }`）
 * 转换为分层 DAG 图数据，并自动计算与高亮关键路径（最长依赖链）。
 */
export function buildTaskDagGraph(tasksData, width = 900) {
  const rawTasks = Array.isArray(tasksData?.tasks) ? tasksData.tasks : [];
  if (!rawTasks.length) {
    return { nodes: [], links: [], edges: [], criticalPath: [], width: Math.max(320, width), height: 240, lanes: [] };
  }

  const taskIds = new Set(rawTasks.map((t, i) => String(t?.id || `T${i + 1}`)));
  const rawNodes = rawTasks.map((t, i) => {
    const id = String(t?.id || `T${i + 1}`);
    const title = String(t?.title || id);
    const deps = (Array.isArray(t?.deps) ? t.deps : []).map(String).filter(d => taskIds.has(d) && d !== id);
    const files = (Array.isArray(t?.files) ? t.files : []).map(String).filter(Boolean);
    const desc = String(t?.desc || '').trim();
    const tipLines = [`${id} · ${title}`];
    if (desc) tipLines.push(desc);
    if (deps.length) tipLines.push(`前置依赖：${deps.join(', ')}`);
    if (files.length) tipLines.push(`涉及文件（${files.length}）：${files.slice(0, 4).join(', ')}${files.length > 4 ? '…' : ''}`);
    return {
      id,
      name: id,
      label: title,
      short: cutLabel(title, 18),
      subtitle: files.length ? `${files.length} 个文件` : (deps.length ? `依赖 ${deps.length} 项` : '可并行起步'),
      type: 'task',
      deps,
      files,
      desc,
      tip: tipLines.join('\n'),
    };
  });

  const rawEdges = [];
  for (const n of rawNodes) {
    for (const dep of n.deps) {
      rawEdges.push({
        from: dep,
        to: n.id,
        source: dep,
        target: n.id,
        label: '',
        value: '',
        kind: 'normal',
      });
    }
  }

  const laid = layoutLayeredGraph({
    nodes: rawNodes,
    edges: rawEdges,
    width,
    nodeWidth: 196,
    nodeHeight: 62,
    layerGap: 88,
    nodeGap: 28,
    swimlanes: false,
  });

  // 在无环前向边上计算最长依赖链（关键路径）
  const forwardPreds = new Map(laid.nodes.map(n => [n.id, []]));
  for (const e of laid.edges) {
    if (!e.isLoop) forwardPreds.get(e.to).push(e.from);
  }
  const byLayer = [...laid.nodes].sort((a, b) => a.layer - b.layer);
  const dist = new Map();
  const prev = new Map();
  let bestEnd = null;
  let bestDist = 0;

  for (const n of byLayer) {
    let bestP = null;
    let bestD = 0;
    for (const p of forwardPreds.get(n.id) || []) {
      const d = dist.get(p) || 0;
      if (d > bestD) {
        bestD = d;
        bestP = p;
      }
    }
    const curD = bestD + 1;
    dist.set(n.id, curD);
    prev.set(n.id, bestP);
    if (curD > bestDist) {
      bestDist = curD;
      bestEnd = n.id;
    }
  }

  const criticalPath = [];
  for (let cur = bestEnd; cur != null; cur = prev.get(cur) ?? null) {
    criticalPath.push(cur);
  }
  criticalPath.reverse();

  const criticalNodeSet = new Set(criticalPath);
  const criticalEdgeSet = new Set();
  for (let i = 0; i < criticalPath.length - 1; i += 1) {
    criticalEdgeSet.add(`${criticalPath[i]}->${criticalPath[i + 1]}`);
  }

  const nodes = laid.nodes.map(n => {
    const isCritical = criticalNodeSet.has(n.id);
    return {
      ...n,
      isCritical,
      badge: isCritical ? '关键路径' : '',
      accent: isCritical ? 'var(--accent)' : 'var(--blue)',
    };
  });

  const edges = laid.edges.map(e => {
    const isCritical = !e.isLoop && criticalEdgeSet.has(`${e.from}->${e.to}`);
    return {
      ...e,
      isCritical,
      kind: e.isLoop ? 'loop' : (isCritical ? 'critical' : 'normal'),
    };
  });

  return {
    nodes,
    links: edges,
    edges,
    criticalPath,
    width: laid.width,
    height: laid.height,
    lanes: laid.lanes,
  };
}
