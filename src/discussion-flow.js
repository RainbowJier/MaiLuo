export const FLOW_NODE_WIDTH = 224;
const ROW_GAP = 112;
const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' ? value.trim() : '';

export function readBusinessFlow(markdown) {
  let fence = '';
  let level = 0;
  const steps = [];
  const codeFence = String.fromCharCode(96).repeat(3);
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const value = line.trim();
    if (fence) { if (value.startsWith(fence)) fence = ''; continue; }
    if (value.startsWith('~~~') || value.startsWith(codeFence)) { fence = value.slice(0, 3); continue; }
    const heading = /^(#{1,6})\s+(.+)$/.exec(value);
    if (heading) {
      if (level && heading[1].length <= level) break;
      if (!level && /^[\d.、\s]*(?:核心业务流程|核心流程|主流程|业务流程|操作流程|用户流程|主路径)(?:$|[：:（( ])/u.test(heading[2])) level = heading[1].length;
      continue;
    }
    if (!level || !value) continue;
    const branch = /^\s+[-*+]\s+(.+?)\s*(?:→|->|：|:)\s*(.+)$/.exec(line);
    if (branch && steps.length) { steps.at(-1).branches.push({ condition: text(branch[1]), result: text(branch[2]) }); continue; }
    const step = /^(?:\d+[.)、]|[-*+])\s+(.+)$/.exec(value);
    if (step) steps.push({ label: text(step[1]), branches: [] });
    else if (!steps.length && /→|->/.test(value)) for (const label of value.split(/\s*(?:→|->)\s*/).filter(Boolean)) steps.push({ label: text(label), branches: [] });
  }
  return steps.length >= 2 ? steps : [];
}

export function flowTextHash(value) {
  let hash = 2166136261;
  for (const char of String(value || '')) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function emptyFlow() {
  return { version: 1, sourceHash: '', stale: false, dirty: false, updatedAt: '', nodes: [], edges: [] };
}

export function normalizeFlow(raw, markdown = '') {
  const source = raw && typeof raw === 'object' ? raw : {};
  const ids = new Set();
  const nodes = list(source.nodes).slice(0, 80).map(item => ({
    id: text(item?.id), label: text(item?.label).slice(0, 120), type: text(item?.type) || 'action',
    status: text(item?.status) || 'confirmed', x: Number(item?.x) || 0, y: Number(item?.y) || 0,
    condition: text(item?.condition), questionKey: text(item?.questionKey),
  })).filter(item => item.id && item.label && !ids.has(item.id) && ids.add(item.id));
  const edges = list(source.edges).map(item => ({
    id: text(item?.id), from: text(item?.from), to: text(item?.to), type: item?.type === 'exception' ? 'exception' : 'next', label: text(item?.label),
  })).filter(item => item.id && ids.has(item.from) && ids.has(item.to) && item.from !== item.to);
  return { version: 1, sourceHash: text(source.sourceHash) || flowTextHash(markdown), stale: source.stale === true, dirty: source.dirty === true, updatedAt: text(source.updatedAt), nodes, edges };
}

function decisionRank(item) {
  if (item.conflict) return 0;
  if (item.status === 'open') return 1;
  if (item.syncStatus === 'stale') return 2;
  if (item.status === 'confirmed') return 3;
  if (item.status === 'deferred') return 4;
  if (item.status === 'excluded') return 5;
  return 6;
}

function decisionFlowStatus(item) {
  if (item.conflict) return 'conflict';
  if (item.syncStatus === 'stale') return 'stale';
  return item.status || 'suggested';
}

export function decisionForFlowNode(node, decisions) {
  if (!node || !Array.isArray(decisions) || !decisions.length) return null;
  const key = text(node.questionKey);
  if (key) {
    const byKey = decisions.find(item => text(item?.key) === key);
    if (byKey) return byKey;
  }
  const label = text(node.label);
  const condition = text(node.condition);
  const matches = decisions.filter(item => {
    const anchor = text(item?.anchor);
    if (!anchor) return false;
    if (anchor === label || (condition && anchor === condition)) return true;
    const shortest = Math.min(anchor.length, label.length);
    return shortest >= 4 && (label.includes(anchor) || anchor.includes(label));
  });
  if (!matches.length) return null;
  return matches.sort((a, b) => decisionRank(a) - decisionRank(b))[0];
}

export function syncFlowNodeStatus(raw, decisions = []) {
  const flow = normalizeFlow(raw);
  if (!flow.nodes.length || !Array.isArray(decisions) || !decisions.length) return flow;
  let changed = false;
  const nodes = flow.nodes.map(node => {
    const match = decisionForFlowNode(node, decisions);
    if (!match) return node;
    const nextKey = node.questionKey || text(match.key);
    const nextStatus = decisionFlowStatus(match);
    if (nextKey === node.questionKey && nextStatus === node.status) return node;
    changed = true;
    return { ...node, questionKey: nextKey, status: nextStatus };
  });
  return changed ? { ...flow, nodes } : flow;
}

export function markFlowStale(raw, markdown) {
  const flow = normalizeFlow(raw, markdown);
  flow.stale = !!flow.nodes.length && flow.sourceHash !== flowTextHash(markdown);
  return flow;
}

export function updateFlowNode(raw, id, changes) {
  const flow = normalizeFlow(raw);
  const nodes = flow.nodes.map(node => node.id === id ? { ...node, ...changes, label: text(changes.label ?? node.label).slice(0, 120), x: Number(changes.x ?? node.x), y: Number(changes.y ?? node.y) } : node);
  return { ...flow, nodes, dirty: true, updatedAt: new Date().toISOString() };
}

export function removeFlowNode(raw, id) {
  const flow = normalizeFlow(raw);
  const incoming = flow.edges.filter(edge => edge.to === id);
  const outgoing = flow.edges.filter(edge => edge.from === id);
  const edges = flow.edges.filter(edge => edge.from !== id && edge.to !== id);
  for (const from of incoming) for (const to of outgoing) edges.push({ id: `edge-${from.from}-${to.to}`, from: from.from, to: to.to, type: from.type, label: to.label });
  return { ...flow, nodes: flow.nodes.filter(node => node.id !== id), edges, dirty: true, updatedAt: new Date().toISOString() };
}

export function addFlowNode(raw, { afterId = '', label = '新步骤', type = 'action' } = {}) {
  const flow = normalizeFlow(raw);
  const used = new Set(flow.nodes.map(node => node.id));
  let id = `flow-${flowTextHash(label)}`;
  let suffix = 2;
  while (used.has(id)) id = `flow-${flowTextHash(label)}-${suffix++}`;
  const after = flow.nodes.find(node => node.id === afterId);
  const next = { id, label: text(label).slice(0, 120) || '新步骤', type, status: 'suggested', x: after?.x ?? 60, y: after ? after.y + ROW_GAP : 54, condition: '', questionKey: '' };
  // 插入时保留已拖动的坐标，下一行被占用就向旁边找空位。
  while (flow.nodes.some(n => Math.abs(n.x - next.x) < FLOW_NODE_WIDTH + 16 && Math.abs(n.y - next.y) < ROW_GAP)) {
    next.x -= FLOW_NODE_WIDTH + 48;
  }
  const index = after ? flow.nodes.findIndex(node => node.id === after.id) + 1 : flow.nodes.length;
  const outgoing = after && flow.edges.find(edge => edge.from === after.id && edge.type === 'next');
  const edges = flow.edges.filter(edge => !outgoing || edge.id !== outgoing.id);
  if (after) {
    edges.push({ id: `edge-${after.id}-${id}`, from: after.id, to: id, type: 'next', label: '' });
    if (outgoing) edges.push({ id: `edge-${id}-${outgoing.to}`, from: id, to: outgoing.to, type: 'next', label: '' });
  }
  return { ...flow, nodes: [...flow.nodes.slice(0, index), next, ...flow.nodes.slice(index)], edges, dirty: true, updatedAt: new Date().toISOString() };
}

function flowId(label, used) {
  const base = `flow-${flowTextHash(label)}`;
  let id = base;
  let n = 2;
  while (used.has(id)) id = `${base}-${n++}`;
  used.add(id);
  return id;
}

export function createFlowFromMarkdown(markdown, previous = null, decisions = []) {
  const old = list(previous?.nodes);
  const oldByLabel = new Map(old.map(node => [node.label, node]));
  const used = new Set();
  const nodes = [];
  const mainNodes = [];
  const edges = [];
  const steps = readBusinessFlow(markdown);
  let row = 0;
  for (const [index, step] of steps.entries()) {
    const saved = oldByLabel.get(step.label);
    const id = saved?.id || flowId(step.label, used);
    used.add(id);
    const mainNode = { id, label: step.label, type: index === 0 ? 'start' : index === steps.length - 1 ? 'end' : 'action', status: saved?.status || 'confirmed', x: saved?.x ?? 60, y: saved?.y ?? 54 + row * ROW_GAP, questionKey: saved?.questionKey || '' };
    nodes.push(mainNode);
    mainNodes.push(mainNode);
    if (index) edges.push({ id: `edge-${mainNodes[index - 1].id}-${id}`, from: mainNodes[index - 1].id, to: id, type: 'next', label: '' });
    for (const [offset, branch] of step.branches.entries()) {
      const branchSaved = old.find(node => node.label === branch.result);
      const branchId = branchSaved?.id || flowId(`${step.label}-${branch.result}`, used);
      nodes.push({ id: branchId, label: branch.result, type: 'branch', status: branchSaved?.status || 'suggested', condition: branch.condition, x: branchSaved?.x ?? 390, y: branchSaved?.y ?? 54 + (row + offset) * ROW_GAP, questionKey: branchSaved?.questionKey || '' });
      edges.push({ id: `edge-${id}-${branchId}`, from: id, to: branchId, type: 'exception', label: branch.condition });
    }
    row += Math.max(1, step.branches.length);
  }
  const built = normalizeFlow({ ...previous, nodes, edges, sourceHash: flowTextHash(markdown), stale: false, dirty: false, updatedAt: previous?.updatedAt || new Date().toISOString() }, markdown);
  return syncFlowNodeStatus(built, decisions);
}

export function flowForDiscussion(raw, markdown, decisions = []) {
  const flow = normalizeFlow(raw, markdown);
  const built = flow.nodes.length || !readBusinessFlow(markdown).length ? flow : createFlowFromMarkdown(markdown, flow, decisions);
  return syncFlowNodeStatus(built, decisions);
}
