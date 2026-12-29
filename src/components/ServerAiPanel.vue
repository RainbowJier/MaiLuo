<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { MAX_GOAL_LENGTH } from '../../shared/server-ai.mjs';
import { useDelayedBusy } from '../ui/waiting.js';

const props = defineProps({
  server: { type: Object, default: null },
  servers: { type: Array, default: () => [] },
  active: { type: Boolean, default: true },
  root: { type: String, default: '' },
  workspaceRoot: { type: String, default: '' },
});
const emit = defineEmits(['status-change']);

const MAX_CONVERSATIONS = 100;
const SUGGESTIONS = [
  '检查服务器磁盘空间，定位占用较大的目录',
  '检查服务运行状态和最近的错误日志',
  '查看系统负载、内存和 CPU 使用情况',
];

const buckets = reactive({});
const forgottenServers = new Set();
const unconfirmedServers = reactive(new Set());
const approvalEl = ref(null);
const scopeDialogEl = ref(null);
const scopeCancelBtn = ref(null);
const renamingId = ref('');
const renameDraft = ref('');
const deferredPlanId = ref('');
let lastFocusedEl = null;
let unsubscribe = null;
let unsubscribeBeforeClose = null;
let disposed = false;

function makeConversation(data = {}) {
  const now = Date.now();
  return {
    id: typeof data.id === 'string' && data.id ? data.id : crypto.randomUUID(),
    title: typeof data.title === 'string' && data.title.trim() ? data.title : '新会话',
    createdAt: Number.isFinite(data.createdAt) ? data.createdAt : now,
    updatedAt: Number.isFinite(data.updatedAt) ? data.updatedAt : now,
    goal: typeof data.goal === 'string' ? data.goal : '',
    events: Array.isArray(data.messages) ? data.messages.filter(e => e && typeof e === 'object').map(e => e.state === 'running' ? { ...e, state: 'stopped', message: '上次执行状态未恢复，请核对服务器。' } : { ...e }) : [],
    status: 'idle', statusText: '等待任务', error: '', planRequestId: '', pendingPlan: null,
    runId: '', pendingApproval: null, stopping: false, remoteExitUnconfirmed: false, serverId: '', disconnected: false,
  };
}
function historySnapshot(bucket) {
  return bucket.conversations.map(c => ({
    id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt,
    goal: c.goal, messages: c.events.map(e => ({ ...e })),
  }));
}
function bucketKey(root, server) {
  let project = root.trim();
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(project)) {
    project = project.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  }
  return JSON.stringify([project, String(server.username).trim(), String(server.host).trim().toLowerCase().replace(/\.$/, ''), Number(server.port)]);
}
function saveBucket(bucket) {
  clearTimeout(bucket.timer);
  bucket.timer = null;
  if (bucket.savePromise) return bucket.savePromise;
  if (!bucket.dirty) return Promise.resolve(true);
  if (bucket.loading || bucket.conflict || !bucket.root || !window.api?.serverAiHistorySave) return Promise.resolve(false);
  const snapshot = JSON.parse(JSON.stringify(historySnapshot(bucket)));
  const version = bucket.version;
  const serverId = bucket.historyServerId;
  bucket.saving = true;
  const task = (async () => window.api.serverAiHistorySave({
    root: bucket.root, serverId, conversations: snapshot, revision: bucket.revision,
  }))().then(res => {
    if (res?.ok === false) {
      if (res.code === 'CONFLICT') bucket.conflict = true;
      throw new Error(res.error || '保存失败');
    }
    if (!res || res.revision == null) throw new Error('历史保存响应无效');
    bucket.revision = res.revision;
    bucket.notice = '';
    if (bucket.version === version) bucket.dirty = false;
    return true;
  }).catch(err => {
    bucket.notice = bucket.conflict
      ? '历史已在其他位置修改，本地内容仍保留在内存中，请重新打开项目后处理冲突。'
      : `历史保存失败，本地内容仍保留在内存中：${cleanError(err)}`;
    return false;
  }).finally(() => {
    bucket.saving = false;
    bucket.savePromise = null;
    if (bucket.dirty && bucket.version !== version && !bucket.conflict) saveBucket(bucket);
  });
  bucket.savePromise = task;
  return task;
}
function markDirty(bucket) {
  bucket.version++;
  bucket.dirty = true;
  if (!bucket.root || !window.api?.serverAiHistoryLoad || !window.api?.serverAiHistorySave) return;
  clearTimeout(bucket.timer);
  bucket.timer = setTimeout(() => saveBucket(bucket), 250);
}
function ensureBucket(root, server) {
  const key = bucketKey(root, server);
  if (buckets[key]) {
    buckets[key].historyServerId = server.id;
    return buckets[key];
  }
  buckets[key] = {
    root, historyServerId: server.id, conversations: [], selectedId: '', selectedByServer: {}, loading: true,
    revision: null, dirty: false, version: 0, saving: false, conflict: false, notice: '', timer: null,
  };
  const bucket = buckets[key];
  const ready = () => {
    if (!bucket.conversations.length) bucket.conversations.push(makeConversation());
    bucket.selectedId = bucket.conversations[0].id;
    bucket.loading = false;
  };
  if (!root || !window.api?.serverAiHistoryLoad || !window.api?.serverAiHistorySave) {
    bucket.notice = !root ? '未选择项目，会话仅保存在内存中。' : '历史接口不可用，会话仅保存在内存中。';
    ready();
  } else {
    bucket.loadPromise = (async () => window.api.serverAiHistoryLoad({ root, serverId: server.id }))().then(res => {
      if (res?.ok === false || !Array.isArray(res?.conversations) || res.revision == null) throw new Error(res?.error || '历史加载响应无效');
      bucket.revision = res.revision;
      bucket.conversations = res.conversations.map(makeConversation);
      ready();
    }).catch(err => {
      bucket.conflict = true;
      bucket.notice = `历史加载失败，会话仅保存在内存中：${cleanError(err)}`;
      ready();
    });
  }
  return bucket;
}
const currentBucket = computed(() => {
  const server = props.server;
  if (!server?.id || forgottenServers.has(server.id)) return null;
  const root = props.root.trim();
  if (server.status !== 'connected' && !buckets[bucketKey(root, server)]) return null;
  return ensureBucket(root, server);
});
const selectedId = computed(() => currentBucket.value?.selectedByServer[props.server?.id] || currentBucket.value?.selectedId || '');
const current = computed(() => currentBucket.value?.conversations.find(c => c.id === selectedId.value) || null);
const ownsCurrent = computed(() => !isOperation(current.value || {}) || current.value.serverId === props.server?.id);
const otherHistoryErrors = computed(() => Object.values(buckets).filter(b => b !== currentBucket.value && b.dirty && b.notice));
function allConversations() { return Object.values(buckets).flatMap(b => b.conversations); }
function ownerBucket(st) { return Object.values(buckets).find(b => b.conversations.includes(st)); }
function isOperation(st) { return ['planning', 'awaiting-scope', 'running', 'approval', 'summarizing'].includes(st.status); }
function serverOperation(serverId) { return allConversations().find(st => st.serverId === serverId && isOperation(st)); }
function touch(st) {
  const bucket = ownerBucket(st);
  if (!bucket) return;
  st.updatedAt = Date.now();
  markDirty(bucket);
}
function newConversation() {
  const b = currentBucket.value;
  if (!b || b.loading || b.conversations.length >= MAX_CONVERSATIONS) return;
  const c = makeConversation();
  b.conversations.push(c); b.selectedByServer[props.server.id] = c.id; markDirty(b);
}
function selectConversation(id) {
  if (currentBucket.value && props.server?.id) currentBucket.value.selectedByServer[props.server.id] = id;
  renamingId.value = '';
  deferredPlanId.value = '';
}
function beginRename(c) { renamingId.value = c.id; renameDraft.value = c.title; }
function finishRename(c) {
  if (renamingId.value !== c.id) return;
  const title = renameDraft.value.trim();
  renamingId.value = '';
  if (title && title !== c.title) { c.title = title; touch(c); }
}
function deleteConversation(c) {
  const b = currentBucket.value;
  if (!b || isOperation(c) || c.runId || !window.confirm(`删除会话“${c.title}”？`)) return;
  const index = b.conversations.indexOf(c);
  if (index < 0) return;
  b.conversations.splice(index, 1);
  if (!b.conversations.length) b.conversations.push(makeConversation());
  const fallback = b.conversations[Math.min(index, b.conversations.length - 1)].id;
  if (b.selectedId === c.id) b.selectedId = fallback;
  for (const id of Object.keys(b.selectedByServer)) if (b.selectedByServer[id] === c.id) b.selectedByServer[id] = fallback;
  markDirty(b);
}
const scopeDialog = computed(() => {
  const plan = current.value?.pendingPlan;
  return props.active && ownsCurrent.value && plan && plan.planId !== deferredPlanId.value ? plan : null;
});
const isConnected = computed(() => props.server?.status === 'connected');
const isPlanning = computed(() => current.value?.status === 'planning');
const isRunning = computed(() => ['running', 'approval', 'summarizing'].includes(current.value?.status));
const isBusy = computed(() => !!serverOperation(props.server?.id) || !!current.value?.runId || !!(current.value && isOperation(current.value)) || !!currentBucket.value?.loading);
const serverWarning = computed(() => !!props.server?.id && unconfirmedServers.has(props.server.id));
const showPlanSpinner = useDelayedBusy(isPlanning, { delayMs: 250, minShowMs: 400 });
const serverLabel = computed(() => {
  if (!props.server) return '未选择服务器';
  const endpoint = `${props.server.username} @ ${props.server.host}:${props.server.port}`;
  return props.server.name ? `${props.server.name} (${endpoint})` : endpoint;
});

const goalText = computed({
  get: () => current.value?.goal || '',
  set: (val) => {
    if (current.value && current.value.goal !== val) {
      current.value.goal = val;
      touch(current.value);
    }
  },
});

const statusClass = computed(() => {
  const s = current.value?.status || 'idle';
  if (s === 'done') return 'done';
  if (s === 'error') return 'error';
  if (s === 'approval') return 'approval';
  if (['planning', 'running', 'summarizing'].includes(s)) return 'running';
  return '';
});

function reportStatus(serverId, state) {
  emit('status-change', {
    serverId,
    status: state.status,
    busy: isOperation(state),
  });
}

function discardPendingPlan(st) {
  if (!st?.pendingPlan) return;
  const { planId } = st.pendingPlan;
  clearTimeout(st.planExpiryTimer);
  st.planExpiryTimer = null;
  st.pendingPlan = null;
  if (planId) {
    try { Promise.resolve(window.api?.serverAiPlanDiscard?.(planId)).catch(() => {}); } catch {}
  }
}

function handleAiEvent(ev) {
  if (disposed || !ev?.serverId || !ev.runId) return;
  const st = allConversations().find(item => item.serverId === ev.serverId && item.runId === ev.runId);
  if (!st) return;
  if (st.disconnected && !['step-done', 'step-error', 'done', 'stopped', 'error'].includes(ev.type)) return;

  if (ev.type === 'started') {
    st.status = 'running';
    st.stopping = false;
    st.remoteExitUnconfirmed = false;
    st.statusText = `正在执行（共 ${ev.total} 步）`;
    st.pendingApproval = null;
    st.events.push({
      key: `${ev.runId}:start`,
      kind: 'auth',
      title: '已获得本次任务授权',
      detail: ev.goal,
    });
  } else if (ev.type === 'step-approval') {
    st.status = 'approval';
    st.statusText = '等待确认高危命令';
    st.events.push({ key: `${ev.runId}:approval:${ev.stepIndex}`, kind: 'auth', title: `等待确认：${ev.title}`, command: ev.command || '', detail: ev.riskReason || ev.reason || '' });
    st.pendingApproval = {
      runId: ev.runId,
      stepIndex: ev.stepIndex,
      title: ev.title,
      command: ev.command,
      reason: ev.reason,
      risk: ev.risk,
      riskLabel: ev.riskLabel,
      riskReason: ev.riskReason,
      submitting: false,
    };
  } else if (ev.type === 'step-start') {
    st.status = 'running';
    st.statusText = `正在执行第 ${ev.stepIndex + 1} 步`;
    st.pendingApproval = null;
    st.events.push({
      key: `${ev.runId}:step:${ev.stepIndex}`,
      kind: 'step',
      state: 'running',
      stepIndex: ev.stepIndex,
      title: ev.title,
      command: ev.command,
      risk: ev.risk,
      riskLabel: ev.riskLabel,
      stdout: '',
      stderr: '',
      exitCode: null,
      durationMs: null,
      truncated: false,
      remoteExitUnconfirmed: false,
      message: '',
    });
  } else if (ev.type === 'step-skipped') {
    st.pendingApproval = null;
    st.status = 'running';
    st.statusText = '已跳过该步骤';
    st.events.push({
      key: `${ev.runId}:skip:${ev.stepIndex}`,
      kind: 'skipped',
      title: `已跳过：${ev.title}`,
      command: ev.command,
    });
  } else if (ev.type === 'step-done' || ev.type === 'step-error') {
    if (ev.remoteExitUnconfirmed) st.remoteExitUnconfirmed = true;
    const existing = st.events.find(item => item.key === `${ev.runId}:step:${ev.stepIndex}`);
    const patch = {
      state: ev.type === 'step-done' ? 'done' : 'error',
      stdout: ev.stdout || '',
      stderr: ev.stderr || '',
      exitCode: ev.exitCode ?? null,
      durationMs: ev.durationMs ?? null,
      truncated: !!ev.truncated,
      remoteExitUnconfirmed: !!ev.remoteExitUnconfirmed,
      message: ev.message || '',
    };
    if (existing) Object.assign(existing, patch);
    else {
      st.events.push({
        key: `${ev.runId}:step:${ev.stepIndex}`,
        kind: 'step',
        stepIndex: ev.stepIndex,
        title: ev.title,
        command: ev.command,
        ...patch,
      });
    }
  } else if (ev.type === 'summarizing') {
    st.status = 'summarizing';
    st.statusText = '正在分析结果';
    st.pendingApproval = null;
  } else if (ev.type === 'done') {
    st.status = ev.failedStepIndex >= 0 ? 'error' : 'done';
    st.statusText = ev.remoteExitUnconfirmed
      ? '已中断（远端退出未确认）'
      : ev.failedStepIndex >= 0 ? '部分步骤失败' : '已完成';
    st.stopping = false;
    st.pendingApproval = null;
    st.runId = '';
    if (ev.remoteExitUnconfirmed) st.remoteExitUnconfirmed = true;
    st.events.push({
      key: `${ev.runId}:done`,
      kind: 'summary',
      title: ev.failedStepIndex >= 0 ? '执行中断 · 结果汇总' : '执行完成 · 结果汇总',
      detail: ev.summary || '',
      findings: Array.isArray(ev.findings) ? ev.findings : [],
      nextGoals: Array.isArray(ev.nextGoals) ? ev.nextGoals : [],
      failed: ev.failedStepIndex >= 0,
      remoteExitUnconfirmed: !!ev.remoteExitUnconfirmed,
    });
  } else if (ev.type === 'stopped') {
    st.status = 'stopped';
    st.statusText = ev.remoteExitUnconfirmed ? '已停止（远端退出未确认）' : '已停止';
    st.stopping = false;
    st.pendingApproval = null;
    st.runId = '';
    if (ev.remoteExitUnconfirmed) st.remoteExitUnconfirmed = true;
    st.events.push({
      key: `${ev.runId}:stopped:${st.events.length}`,
      kind: 'stopped',
      title: ev.remoteExitUnconfirmed ? '操作已停止 · 需核对远端' : '操作已停止',
      detail: ev.message || '不会继续执行后续步骤。',
      remoteExitUnconfirmed: !!ev.remoteExitUnconfirmed,
    });
  } else if (ev.type === 'error') {
    st.status = 'error';
    st.statusText = '执行出错';
    st.stopping = false;
    st.pendingApproval = null;
    st.runId = '';
    st.error = ev.message || 'AI 执行过程中出现错误。';
    st.events.push({
      key: `${ev.runId}:error:${st.events.length}`,
      kind: 'error',
      title: '执行失败',
      detail: st.error,
    });
  }
  if (ev.remoteExitUnconfirmed) unconfirmedServers.add(ev.serverId);
  if (st.disconnected && st.runId) { st.status = 'stopped'; st.statusText = '连接已断开，等待最终结果'; }
  touch(st);
  reportStatus(ev.serverId, st);
}

// A project switch can temporarily prevent a save; retry dirty snapshots when it returns.
watch(() => props.workspaceRoot, root => {
  for (const bucket of Object.values(buckets)) {
    if (bucket.root === root && bucket.dirty && !bucket.conflict) markDirty(bucket);
  }
});

function markDisconnected(st) {
  if (st.disconnected) return;
  if (st.planRequestId) {
    try { Promise.resolve(window.api?.serverAiPlanCancel?.(st.planRequestId)).catch(() => {}); } catch {}
    st.planRequestId = '';
  }
  discardPendingPlan(st);
  st.disconnected = true;
  st.status = 'stopped'; st.statusText = '连接已断开'; st.stopping = false; st.pendingApproval = null;
  for (const ev of st.events) {
    if (ev.kind === 'step' && ev.state === 'running') {
      ev.state = 'stopped'; ev.message = '连接已断开，远端退出状态未确认。'; ev.remoteExitUnconfirmed = true;
    }
  }
  st.events.push({ key: `${crypto.randomUUID()}:disconnect`, kind: 'stopped', title: '连接已断开', detail: '操作已中断，正在等待最终结果。' });
  touch(st);
}

// Cancel plans/approvals for background tabs too whenever a server disconnects or fails.
watch(
  () => props.servers.map(s => `${s.id}:${s.status}`),
  () => {
    for (const srv of props.servers) {
      if (srv.status !== 'closed' && srv.status !== 'error') continue;
      if (forgottenServers.has(srv.id)) continue;
      for (const st of allConversations().filter(c => c.serverId === srv.id && isOperation(c))) {
        markDisconnected(st);
        reportStatus(srv.id, st);
      }
    }
  },
  { immediate: true }
);

// Keep modal focus trapped and restore focus cleanly when scope dialog opens or closes.
watch(
  () => !!scopeDialog.value,
  (isOpen) => {
    if (isOpen) {
      lastFocusedEl = document.activeElement;
      nextTick(() => scopeCancelBtn.value?.focus());
    } else if (lastFocusedEl && typeof lastFocusedEl.focus === 'function' && props.active) {
      const target = lastFocusedEl;
      lastFocusedEl = null;
      nextTick(() => target.focus());
    }
  }
);

watch(
  () => [props.server?.id, current.value?.pendingApproval?.stepIndex],
  ([, stepIndex]) => {
    if (stepIndex != null && props.active) {
      nextTick(() => approvalEl.value?.scrollIntoView({ block: 'nearest' }));
    }
  }
);

function onDialogTabTrap(event) {
  if (event.key !== 'Tab' || !scopeDialogEl.value) return;
  const focusable = [...scopeDialogEl.value.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')];
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function useSuggestion(text) {
  if (!current.value || isBusy.value) return;
  current.value.goal = text;
  touch(current.value);
}

function cleanError(err) {
  return String(err?.message || '请求失败').replace(/^Error invoking remote method .*?: (?:\w*Error: )?/, '');
}

async function submitPlan() {
  if (!props.server || !isConnected.value) {
    if (current.value) {
      current.value.error = '请先连接服务器，再让 AI 生成操作计划。';
      current.value.statusText = '请先连接服务器';
    }
    return;
  }
  const serverId = props.server.id;
  const initialLabel = `${props.server.username} @ ${props.server.host}:${props.server.port}`;
  const st = current.value;
  if (!st || st.runId || currentBucket.value?.loading || serverOperation(serverId) || isOperation(st)) return;
  const goal = st.goal.trim();
  if (!goal) return;
  if (!window.api?.serverAiPlan || !window.api?.serverAiRun) {
    st.error = 'AI 服务器操作接口不可用，请重启应用后再试。';
    return;
  }

  discardPendingPlan(st);
  st.serverId = serverId;
  st.disconnected = false;
  if (st.title === '新会话') st.title = goal.slice(0, 30);
  st.events.push({ key: `${crypto.randomUUID()}:goal`, kind: 'auth', title: '操作目标', detail: goal });
  touch(st);
  const requestId = crypto.randomUUID();
  st.planRequestId = requestId;
  st.error = '';
  st.status = 'planning';
  st.statusText = '正在规划步骤…';
  reportStatus(serverId, st);
  try {
    const res = await window.api.serverAiPlan({ serverId, goal, requestId });
    if (disposed || forgottenServers.has(serverId) || st.planRequestId !== requestId) {
      if (res?.planId) {
        try { Promise.resolve(window.api?.serverAiPlanDiscard?.(res.planId)).catch(() => {}); } catch {}
      }
      return;
    }
    const stillConnected = props.servers.find(s => s.id === serverId)?.status === 'connected';
    if (!stillConnected) {
      st.planRequestId = '';
      if (res?.planId) {
        try { Promise.resolve(window.api?.serverAiPlanDiscard?.(res.planId)).catch(() => {}); } catch {}
      }
      st.status = 'stopped';
      st.statusText = '连接已断开';
      reportStatus(serverId, st);
      return;
    }
    st.planRequestId = '';
    st.status = 'awaiting-scope';
    st.statusText = '等待授权';
    // Bind label and target strictly to the immutable server snapshot returned by the main process.
    const srvSnap = res.server || null;
    const boundLabel = srvSnap ? `${srvSnap.username} @ ${srvSnap.host}:${srvSnap.port}` : initialLabel;
    st.events.push({
      key: `${requestId}:plan`, kind: 'auth', title: '已生成操作计划',
      detail: [res.plan.summary, res.plan.scope, ...res.plan.steps.map(step => `${step.title}\n${step.command}`), ...(res.plan.warnings || [])].filter(Boolean).join('\n\n'),
    });
    touch(st);
    st.pendingPlan = {
      planId: res.planId,
      serverId: res.serverId || serverId,
      serverLabel: boundLabel,
      goal: res.goal || goal,
      allowOutputSummary: false,
      plan: {
        ...res.plan,
        steps: res.plan.steps.map(step => ({ ...step, enabled: true })),
      },
    };
    st.planExpiryTimer = setTimeout(() => {
      if (st.pendingPlan?.planId !== res.planId) return;
      discardPendingPlan(st);
      st.status = 'stopped'; st.statusText = '计划已过期，请重新规划';
      st.events.push({ key: `${requestId}:expired`, kind: 'stopped', title: '计划已过期，请重新规划' });
      touch(st); reportStatus(serverId, st);
    }, 14 * 60 * 1000);
    reportStatus(serverId, st);
  } catch (err) {
    if (disposed || forgottenServers.has(serverId) || st.planRequestId !== requestId) return;
    st.planRequestId = '';
    st.status = 'error';
    st.statusText = '规划失败';
    st.error = cleanError(err);
    st.events.push({ key: `${requestId}:error`, kind: 'error', title: '规划失败', detail: st.error });
    touch(st);
    reportStatus(serverId, st);
  }
}

function closeScopeDialog() {
  const activeSt = current.value;
  if (!activeSt?.pendingPlan || activeSt.serverId !== props.server?.id) return false;
  discardPendingPlan(activeSt);
  activeSt.events.push({ key: `${crypto.randomUUID()}:discard`, kind: 'stopped', title: '已放弃本次计划' });
  touch(activeSt);
  if (activeSt.status === 'awaiting-scope') {
    activeSt.status = 'idle';
    activeSt.statusText = '等待任务';
    reportStatus(props.server.id, activeSt);
  }
  return true;
}

const enabledSteps = computed(() => (scopeDialog.value?.plan.steps || []).filter(s => s.enabled));

async function authorizeAndRun() {
  const modal = scopeDialog.value;
  if (!modal) return;
  const stepIds = modal.plan.steps.filter(s => s.enabled).map(s => s.id);
  if (!stepIds.length) return;
  const { serverId, planId, allowOutputSummary } = modal;
  const st = current.value;
  if (!st || st.pendingPlan !== modal || st.serverId !== serverId) return;
  const live = props.servers.find(s => s.id === serverId);
  if (!live || live.status !== 'connected') {
    discardPendingPlan(st);
    st.status = 'stopped';
    st.statusText = '连接已断开';
    st.error = '目标服务器已断开，无法执行该计划。';
    reportStatus(serverId, st);
    return;
  }

  clearTimeout(st.planExpiryTimer);
  st.planExpiryTimer = null;
  st.pendingPlan = null;
  const runId = crypto.randomUUID();
  st.events.push({ key: `${runId}:scope`, kind: 'auth', title: '已授权操作范围', detail: modal.plan.steps.filter(s => s.enabled).map(s => `${s.title}\n${s.command}`).join('\n\n') });
  touch(st);
  st.runId = runId;
  st.error = '';
  st.pendingApproval = null;
  st.stopping = false;
  st.status = 'running';
  st.statusText = '正在启动执行…';
  reportStatus(serverId, st);
  try {
    await window.api.serverAiRun({
      serverId,
      planId,
      runId,
      stepIds,
      allowOutputSummary: !!allowOutputSummary,
    });
  } catch (err) {
    if (st.runId === runId) {
      st.runId = '';
      st.status = 'error';
      st.statusText = '启动失败';
      st.error = cleanError(err);
      st.events.push({ key: `${runId}:start-error`, kind: 'error', title: '启动失败', detail: st.error });
      touch(st);
      reportStatus(serverId, st);
    }
  }
}

async function stopAction() {
  const st = current.value;
  const serverId = st?.serverId;
  if (!st || serverId !== props.server?.id || !props.servers.some(s => s.id === serverId && s.status === 'connected')) return;
  if (st.planRequestId) {
    const reqId = st.planRequestId;
    st.stopping = true;
    try {
      await window.api?.serverAiPlanCancel?.(reqId);
      if (st.planRequestId === reqId) {
        st.planRequestId = '';
        st.status = 'stopped';
        st.statusText = '已取消规划';
        st.stopping = false;
        st.events.push({ key: `${reqId}:cancel`, kind: 'stopped', title: '已取消规划' });
        touch(st);
        reportStatus(serverId, st);
      }
    } catch (err) {
      if (st.planRequestId === reqId) {
        st.stopping = false;
        st.error = cleanError(err);
      }
    }
    return;
  }
  if (['running', 'approval', 'summarizing'].includes(st.status)) {
    const runId = st.runId;
    const approval = st.pendingApproval;
    st.stopping = true;
    st.error = '';
    if (approval) approval.submitting = true;
    try {
      await window.api?.serverAiStop?.(serverId);
    } catch (err) {
      if (st.runId === runId) {
        st.stopping = false;
        if (approval && st.pendingApproval === approval) approval.submitting = false;
        st.error = cleanError(err) || '停止任务失败，请重试。';
      }
    }
  }
}

async function decideStep(decision) {
  const st = current.value;
  const serverId = st?.serverId;
  const approval = st?.pendingApproval;
  if (!serverId || serverId !== props.server?.id || !approval || approval.submitting) return;
  approval.submitting = true;
  st.error = '';
  try {
    await window.api.serverAiConfirmStep({
      serverId,
      runId: approval.runId,
      stepIndex: approval.stepIndex,
      decision,
    });
    st.events.push({ key: `${approval.runId}:decision:${approval.stepIndex}`, kind: 'auth', title: `高危命令：${{ approve: '已允许', skip: '已跳过', stop: '已停止' }[decision] || decision}`, command: approval.command || '' });
    touch(st);
  } catch (err) {
    if (st.pendingApproval === approval && st.runId === approval.runId) {
      approval.submitting = false;
      st.error = cleanError(err);
    }
  }
}

function onComposerKeydown(event) {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !isBusy.value && isConnected.value) {
    event.preventDefault();
    submitPlan();
  }
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function forgetServer(serverId) {
  if (!serverId) return;
  forgottenServers.add(serverId);
  unconfirmedServers.delete(serverId);
  for (const st of allConversations().filter(c => c.serverId === serverId && isOperation(c))) markDisconnected(st);
  for (const bucket of Object.values(buckets)) saveBucket(bucket);
}

async function flushAll() {
  const results = await Promise.all(Object.values(buckets).map(async bucket => {
    if (bucket.loadPromise) await bucket.loadPromise;
    while (bucket.dirty || bucket.savePromise) {
      const ok = await saveBucket(bucket);
      if (!ok) return false;
    }
    return true;
  }));
  const ok = results.every(Boolean);
  return ok ? { ok: true } : { ok: false, error: '部分服务器 AI 会话尚未保存，请检查面板中的提示。' };
}
defineExpose({ closeScopeDialog, forgetServer, flushAll });

function flushHistories() {
  for (const bucket of Object.values(buckets)) saveBucket(bucket);
}
onMounted(() => {
  unsubscribe = window.api?.onServerAiEvent?.(handleAiEvent) || null;
  unsubscribeBeforeClose = window.api?.onServerAiHistoryBeforeClose?.(flushAll) || null;
  window.addEventListener('beforeunload', flushHistories);
});
onBeforeUnmount(() => {
  disposed = true;
  for (const st of allConversations()) {
    if (st.planRequestId) {
      try { Promise.resolve(window.api?.serverAiPlanCancel?.(st.planRequestId)).catch(() => {}); } catch {}
    }
    discardPendingPlan(st);
  }
  flushHistories();
  window.removeEventListener('beforeunload', flushHistories);
  unsubscribeBeforeClose?.();
  unsubscribe?.();
});
</script>

<template>
  <section class="server-ai" aria-label="AI 自动操作">
    <div class="server-ai-head">
      <div class="server-ai-title">
        <h2>AI 自动操作</h2>
        <span class="server-ai-subtitle">规划范围 · 授权执行</span>
      </div>
      <div class="server-ai-target" :class="{ live: isConnected }">
        <span class="server-ai-target-dot" aria-hidden="true" />
        <span class="server-ai-target-label">目标</span>
        <strong :title="serverLabel">{{ serverLabel }}</strong>
      </div>
    </div>

    <div v-if="currentBucket" class="server-ai-conversations">
      <p v-if="currentBucket.notice" class="server-ai-history-notice" data-testid="server-ai-history-notice" role="status">{{ currentBucket.notice }} <button v-if="currentBucket.dirty && !currentBucket.conflict && root" type="button" class="btn-ghost btn-sm" @click="saveBucket(currentBucket)">重试保存</button></p>
      <div class="server-ai-conversations-head">
        <strong>AI 会话</strong>
        <button type="button" class="btn-secondary btn-sm" data-testid="server-ai-new-conversation" :disabled="currentBucket.loading || currentBucket.conversations.length >= MAX_CONVERSATIONS" @click="newConversation">＋ 新建</button>
      </div>
      <p v-if="currentBucket.conversations.length >= MAX_CONVERSATIONS" class="server-ai-history-notice" role="status">该服务器最多保存 {{ MAX_CONVERSATIONS }} 个会话，请删除不需要的会话后再新建。</p>
      <div v-if="currentBucket.loading" class="server-ai-history-notice">正在加载会话…</div>
      <div v-else class="server-ai-conversation-list" data-testid="server-ai-conversation-list">
        <div v-for="conversation in currentBucket.conversations" :key="conversation.id" class="server-ai-conversation" :class="{ selected: selectedId === conversation.id }" data-testid="server-ai-conversation" :data-conversation-id="conversation.id">
          <form v-if="renamingId === conversation.id" class="server-ai-conversation-rename" @submit.prevent="finishRename(conversation)">
            <input v-model="renameDraft" aria-label="会话名称" maxlength="100" autofocus @keydown.esc.stop.prevent="renamingId = ''" @blur="finishRename(conversation)">
          </form>
          <button v-else type="button" class="server-ai-conversation-select" :aria-current="selectedId === conversation.id ? 'true' : undefined" :title="conversation.title" @click="selectConversation(conversation.id)">
            <span>{{ conversation.title }}</span><small v-if="isOperation(conversation)">{{ conversation.statusText }}</small>
          </button>
          <button type="button" class="server-ai-conversation-action" data-testid="server-ai-rename-conversation" aria-label="重命名会话" @click="beginRename(conversation)">重命名</button>
          <button type="button" class="server-ai-conversation-action" data-testid="server-ai-delete-conversation" aria-label="删除会话" :disabled="isOperation(conversation) || !!conversation.runId" @click="deleteConversation(conversation)">删除</button>
        </div>
      </div>
      <p v-if="root !== workspaceRoot" class="server-ai-history-notice">此连接的会话属于{{ root ? `原项目 ${root}` : '无项目的临时连接' }}；新建连接可使用当前项目。</p>
    </div>
    <p v-for="bucket in otherHistoryErrors" :key="bucket.root + bucket.historyServerId" class="server-ai-history-notice" role="alert">{{ bucket.root || '临时连接' }}：{{ bucket.notice }}</p>
    <p v-if="current && !ownsCurrent" class="server-ai-history-notice">此会话正在另一个 SSH 连接中操作，请切换到对应连接处理。</p>
    <p v-if="current && serverOperation(server?.id) && serverOperation(server?.id) !== current" class="server-ai-history-notice">此 SSH 连接的另一个会话正在操作，请等待其完成。</p>
    <div v-if="ownsCurrent && current?.pendingPlan && !scopeDialog" class="server-ai-history-notice">
      计划等待授权。<button type="button" class="btn-ghost btn-sm" @click="deferredPlanId = ''">查看计划</button>
    </div>

    <div v-if="serverWarning" class="server-ai-unconfirmed" role="alert">
      上一条命令尚未确认在远端退出，请在右侧终端核对或重连服务器后再启动新任务。
    </div>

    <div class="server-ai-log" role="log" aria-live="polite">
      <div v-if="!current || !current.events.length" class="server-ai-welcome">
        <div class="server-ai-welcome-title">一起完成服务器操作</div>
        <p>连接服务器后，输入你想完成的目标。AI 会先生成操作范围，授权后通过独立命令通道依次执行；遇到高危或变更风险不明确的命令会暂停等待确认。</p>
        <div class="server-ai-suggest">
          <button
            v-for="item in SUGGESTIONS"
            :key="item"
            type="button"
            :disabled="!isConnected || isBusy"
            @click="useSuggestion(item)"
          >
            <span>{{ item }}</span>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M5 11 11 5M6.5 5H11v4.5"/>
            </svg>
          </button>
        </div>
      </div>

      <template v-else>
        <div v-for="ev in current.events" :key="ev.key" class="server-ai-event" :class="[ev.kind, ev.state]">
          <i class="server-ai-dot" aria-hidden="true" />
          <div class="server-ai-event-body">
            <div class="server-ai-event-head">
              <strong>{{ ev.title }}</strong>
              <span v-if="ev.riskLabel" class="server-risk-tag" :class="ev.risk">{{ ev.riskLabel }}</span>
              <small v-if="ev.durationMs != null">{{ formatDuration(ev.durationMs) }}</small>
              <small v-if="ev.exitCode != null" :class="{ 'is-fail': ev.exitCode !== 0 }">exit {{ ev.exitCode }}</small>
            </div>
            <code v-if="ev.command" class="server-ai-cmd">{{ ev.command }}</code>
            <p v-if="ev.detail" class="server-ai-detail">{{ ev.detail }}</p>
            <p v-if="ev.message && ev.state === 'error'" class="server-ai-detail is-fail">{{ ev.message }}</p>
            <p v-if="ev.remoteExitUnconfirmed" class="server-ai-detail is-fail">远端命令退出状态未确认，请在终端中核对。</p>

            <details v-if="ev.stdout || ev.stderr" class="server-ai-output" :open="ev.state === 'error'">
              <summary>{{ ev.truncated ? '查看输出（已截断）' : '查看输出' }}</summary>
              <pre v-if="ev.stdout">{{ ev.stdout }}</pre>
              <pre v-if="ev.stderr" class="is-stderr">{{ ev.stderr }}</pre>
            </details>

            <ul v-if="ev.kind === 'summary' && ev.findings?.length" class="server-ai-findings">
              <li v-for="(f, idx) in ev.findings" :key="idx">{{ f }}</li>
            </ul>
            <div v-if="ev.kind === 'summary' && ev.nextGoals?.length" class="server-ai-next">
              <button
                v-for="(ng, idx) in ev.nextGoals"
                :key="idx"
                type="button"
                :disabled="!isConnected || isBusy"
                @click="useSuggestion(ng)"
              >{{ ng }}</button>
            </div>
          </div>
        </div>
      </template>

      <div v-if="ownsCurrent && current?.pendingApproval" ref="approvalEl" class="server-ai-approval" data-testid="server-ai-approval" role="alertdialog" aria-label="确认高危命令">
        <div class="server-ai-approval-head">
          <span class="server-risk-tag high">高危</span>
          <strong>需二次确认：{{ current.pendingApproval.title }}</strong>
        </div>
        <code class="server-ai-cmd">{{ current.pendingApproval.command }}</code>
        <p>{{ current.pendingApproval.riskReason }}</p>
        <div class="server-ai-approval-actions">
          <button type="button" class="btn-secondary btn-sm" :disabled="current.pendingApproval.submitting" @click="decideStep('skip')">跳过</button>
          <button type="button" class="btn-secondary btn-sm" :disabled="current.pendingApproval.submitting" @click="decideStep('stop')">停止</button>
          <button type="button" class="btn-primary btn-sm" data-testid="server-ai-approve-step" :disabled="current.pendingApproval.submitting" @click="decideStep('approve')">允许执行</button>
        </div>
      </div>
    </div>

    <form class="server-ai-composer" @submit.prevent="submitPlan">
      <div v-if="current?.error" class="server-ai-error" role="alert">{{ current.error }}</div>
      <div class="server-ai-compose-box" :class="{ disabled: !isConnected || isBusy }">
        <label class="sr-only" for="server-ai-goal">操作目标</label>
        <textarea
          id="server-ai-goal"
          v-model="goalText"
          :maxlength="MAX_GOAL_LENGTH"
          :disabled="!isConnected || isBusy"
          data-testid="server-ai-goal"
          placeholder="描述你想完成的服务器操作…"
          @keydown="onComposerKeydown"
        />
        <div class="server-ai-actions">
          <span class="server-ai-status" :class="statusClass" role="status">
            <svg v-if="showPlanSpinner" class="spin-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" />
            </svg>
            <span :class="{ 'ai-shimmer-text': statusClass === 'running' }">{{ current?.statusText || '等待任务' }}</span>
          </span>
          <button type="button" class="btn-ghost btn-sm" :disabled="!ownsCurrent || !current || !(isPlanning || isRunning) || current?.stopping" data-testid="server-ai-stop" @click="stopAction">
            {{ current?.stopping ? '正在停止…' : '停止' }}
          </button>
          <button type="submit" class="btn-primary btn-sm" :disabled="!isConnected || isBusy || !goalText.trim()" data-testid="server-ai-submit">
            {{ isPlanning ? '规划中…' : '确认范围' }}
          </button>
        </div>
      </div>
      <small>Ctrl + Enter 提交 · 默认不向 AI 回传命令输出</small>
    </form>

    <Teleport to="body">
      <div v-if="scopeDialog" class="server-dialog-backdrop" @click.self="closeScopeDialog">
        <section
          ref="scopeDialogEl"
          class="server-dialog server-scope-dialog"
          data-testid="server-ai-scope-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="server-scope-title"
          @keydown="onDialogTabTrap"
        >
          <div class="server-eyebrow">TASK SCOPE</div>
          <h2 id="server-scope-title">确认本次操作范围</h2>
          <p class="server-scope-meta">目标服务器：<strong data-testid="server-ai-scope-target">{{ scopeDialog.serverLabel }}</strong></p>
          <div class="server-scope-box">
            <strong>{{ scopeDialog.plan.summary }}</strong>
            <span>{{ scopeDialog.plan.scope }}</span>
          </div>

          <div class="server-scope-steps">
            <label v-for="step in scopeDialog.plan.steps" :key="step.id" class="server-scope-step" :class="{ disabled: !step.enabled }">
              <input v-model="step.enabled" type="checkbox">
              <div class="server-scope-step-body">
                <div class="server-scope-step-head">
                  <strong>{{ step.title }}</strong>
                  <span class="server-risk-tag" :class="step.risk">{{ step.riskLabel }}</span>
                </div>
                <code class="server-ai-cmd">{{ step.command }}</code>
                <small v-if="step.reason || step.risk !== 'read'">{{ step.reason }}<template v-if="step.reason && step.risk !== 'read'"> · </template><template v-if="step.risk !== 'read'">{{ step.riskReason }}</template></small>
              </div>
            </label>
          </div>

          <label class="server-scope-privacy">
            <input v-model="scopeDialog.allowOutputSummary" type="checkbox" data-testid="server-ai-allow-summary">
            <span>允许将脱敏后的命令输出发送给 AI 生成分析总结（默认关闭）</span>
          </label>

          <ul v-if="scopeDialog.plan.warnings.length" class="server-scope-warnings">
            <li v-for="(w, i) in scopeDialog.plan.warnings" :key="i">{{ w }}</li>
          </ul>

          <div class="server-dialog-actions">
            <button type="button" class="btn-ghost btn-sm" @click="deferredPlanId = scopeDialog.planId">稍后授权</button>
            <button ref="scopeCancelBtn" type="button" class="btn-secondary" @click="closeScopeDialog">返回修改</button>
            <button type="button" class="btn-primary" data-testid="server-ai-authorize" :disabled="!enabledSteps.length" @click="authorizeAndRun">
              授权并开始（{{ enabledSteps.length }} 步）
            </button>
          </div>
        </section>
      </div>
    </Teleport>
  </section>
</template>
