<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { MAX_GOAL_LENGTH } from '../../shared/server-ai.mjs';
import { useDelayedBusy } from '../ui/waiting.js';

const props = defineProps({
  server: { type: Object, default: null },
  servers: { type: Array, default: () => [] },
  active: { type: Boolean, default: true },
});
const emit = defineEmits(['status-change']);

const SUGGESTIONS = [
  '检查服务器磁盘空间，定位占用较大的目录',
  '检查服务运行状态和最近的错误日志',
  '查看系统负载、内存和 CPU 使用情况',
];

const serverStates = reactive({});
const forgottenServers = new Set();
const approvalEl = ref(null);
const scopeDialogEl = ref(null);
const scopeCancelBtn = ref(null);
let lastFocusedEl = null;
let unsubscribe = null;
let disposed = false;

function ensureState(serverId) {
  if (!serverStates[serverId]) {
    serverStates[serverId] = {
      goal: '',
      status: 'idle', // idle | planning | awaiting-scope | running | approval | summarizing | done | stopped | error
      statusText: '等待任务',
      error: '',
      planRequestId: '',
      pendingPlan: null, // { planId, serverId, serverLabel, goal, plan, allowOutputSummary }
      runId: '',
      events: [],
      pendingApproval: null,
      stopping: false,
      remoteExitUnconfirmed: false,
    };
  }
  return serverStates[serverId];
}

const liveServerIds = computed(() => new Set(props.servers.map(s => s.id).filter(Boolean)));
const current = computed(() => (props.server?.id && !forgottenServers.has(props.server.id) ? ensureState(props.server.id) : null));
const scopeDialog = computed(() => (props.active ? (current.value?.pendingPlan || null) : null));
const isConnected = computed(() => props.server?.status === 'connected');
const isPlanning = computed(() => current.value?.status === 'planning');
const isRunning = computed(() => ['running', 'approval', 'summarizing'].includes(current.value?.status));
const isBusy = computed(() => isPlanning.value || isRunning.value);
const showPlanSpinner = useDelayedBusy(isPlanning, { delayMs: 250, minShowMs: 400 });
const serverLabel = computed(() => (
  props.server ? `${props.server.username} @ ${props.server.host}:${props.server.port}` : '未选择服务器'
));

const goalText = computed({
  get: () => current.value?.goal || '',
  set: (val) => {
    if (current.value) current.value.goal = val;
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
    busy: ['planning', 'running', 'approval', 'summarizing'].includes(state.status),
  });
}

function discardPendingPlan(st) {
  if (!st?.pendingPlan) return;
  const { planId } = st.pendingPlan;
  st.pendingPlan = null;
  if (planId) {
    try { Promise.resolve(window.api?.serverAiPlanDiscard?.(planId)).catch(() => {}); } catch {}
  }
}

function handleAiEvent(ev) {
  if (disposed || !ev?.serverId) return;
  if (forgottenServers.has(ev.serverId) || (props.servers.length && !liveServerIds.value.has(ev.serverId))) return;
  const st = ensureState(ev.serverId);
  if (ev.runId && st.runId && ev.runId !== st.runId) return;
  if (!st.runId && ev.runId && ev.type !== 'started') return;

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
  reportStatus(ev.serverId, st);
}

// Cancel plans/approvals for background tabs too whenever a server disconnects or fails.
watch(
  () => props.servers.map(s => `${s.id}:${s.status}`),
  () => {
    for (const srv of props.servers) {
      if (srv.status !== 'closed' && srv.status !== 'error') continue;
      if (forgottenServers.has(srv.id) || !serverStates[srv.id]) continue;
      const st = serverStates[srv.id];
      if (st.planRequestId) {
        try { Promise.resolve(window.api?.serverAiPlanCancel?.(st.planRequestId)).catch(() => {}); } catch {}
        st.planRequestId = '';
      }
      discardPendingPlan(st);
      if (['planning', 'awaiting-scope', 'running', 'approval', 'summarizing'].includes(st.status)) {
        st.status = 'stopped';
        st.statusText = '连接已断开';
        st.stopping = false;
        st.pendingApproval = null;
        st.runId = '';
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
  const st = ensureState(serverId);
  const goal = st.goal.trim();
  if (!goal || ['planning', 'running', 'approval', 'summarizing'].includes(st.status)) return;
  if (!window.api?.serverAiPlan || !window.api?.serverAiRun) {
    st.error = 'AI 服务器操作接口不可用，请重启应用后再试。';
    return;
  }

  discardPendingPlan(st);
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
    reportStatus(serverId, st);
  } catch (err) {
    if (disposed || forgottenServers.has(serverId) || st.planRequestId !== requestId) return;
    st.planRequestId = '';
    st.status = 'error';
    st.statusText = '规划失败';
    st.error = cleanError(err);
    reportStatus(serverId, st);
  }
}

function closeScopeDialog() {
  const activeSt = current.value;
  if (!activeSt?.pendingPlan) return false;
  discardPendingPlan(activeSt);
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
  const st = ensureState(serverId);
  const live = props.servers.find(s => s.id === serverId);
  if (!live || live.status !== 'connected') {
    discardPendingPlan(st);
    st.status = 'stopped';
    st.statusText = '连接已断开';
    st.error = '目标服务器已断开，无法执行该计划。';
    reportStatus(serverId, st);
    return;
  }

  st.pendingPlan = null;
  const runId = crypto.randomUUID();
  st.runId = runId;
  st.error = '';
  st.events = [];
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
      reportStatus(serverId, st);
    }
  }
}

async function stopAction() {
  if (!props.server?.id) return;
  const serverId = props.server.id;
  const st = ensureState(serverId);
  if (st.planRequestId) {
    const reqId = st.planRequestId;
    st.stopping = true;
    try {
      await window.api?.serverAiPlanCancel?.(reqId);
      if (st.planRequestId === reqId) {
        st.planRequestId = '';
        st.status = 'stopped';
        st.statusText = '已取消规划';
        reportStatus(serverId, st);
      }
    } catch (err) {
      st.error = cleanError(err);
    } finally {
      st.stopping = false;
    }
    return;
  }
  if (['running', 'approval', 'summarizing'].includes(st.status)) {
    const approval = st.pendingApproval;
    st.stopping = true;
    st.error = '';
    if (approval) approval.submitting = true;
    try {
      await window.api?.serverAiStop?.(serverId);
    } catch (err) {
      st.stopping = false;
      if (approval && st.pendingApproval === approval) approval.submitting = false;
      st.error = cleanError(err) || '停止任务失败，请重试。';
    }
  }
}

async function decideStep(decision) {
  const serverId = props.server?.id;
  const st = current.value;
  const approval = st?.pendingApproval;
  if (!serverId || !approval || approval.submitting) return;
  approval.submitting = true;
  st.error = '';
  try {
    await window.api.serverAiConfirmStep({
      serverId,
      runId: approval.runId,
      stepIndex: approval.stepIndex,
      decision,
    });
  } catch (err) {
    approval.submitting = false;
    st.error = cleanError(err);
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
  const st = serverStates[serverId];
  if (st) {
    if (st.planRequestId) {
      try { Promise.resolve(window.api?.serverAiPlanCancel?.(st.planRequestId)).catch(() => {}); } catch {}
      st.planRequestId = '';
    }
    discardPendingPlan(st);
  }
  delete serverStates[serverId];
}

defineExpose({ closeScopeDialog, forgetServer });

onMounted(() => {
  unsubscribe = window.api?.onServerAiEvent?.(handleAiEvent) || null;
});
onBeforeUnmount(() => {
  disposed = true;
  for (const st of Object.values(serverStates)) {
    if (st.planRequestId) {
      try { Promise.resolve(window.api?.serverAiPlanCancel?.(st.planRequestId)).catch(() => {}); } catch {}
    }
    discardPendingPlan(st);
  }
  unsubscribe?.();
});
</script>

<template>
  <section class="server-ai" aria-label="AI 自动操作">
    <div class="server-ai-head">
      <div class="server-ai-title">
        <span class="server-ai-mark" aria-hidden="true">
          <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round">
            <path d="m10 2 1.8 5.8L17.5 10l-5.7 1.8L10 17.5l-1.8-5.7L2.5 10l5.7-2.2L10 2Z"/>
          </svg>
        </span>
        <div>
          <h2>AI 自动操作</h2>
          <p>描述目标，确认范围后自动执行</p>
        </div>
      </div>
    </div>

    <div class="server-ai-target" :class="{ live: isConnected }">
      <span class="server-ai-target-dot" aria-hidden="true" />
      <span class="server-ai-target-label">当前服务器</span>
      <strong :title="serverLabel">{{ serverLabel }}</strong>
    </div>

    <div v-if="current?.remoteExitUnconfirmed" class="server-ai-unconfirmed" role="alert">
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

      <div v-if="current?.pendingApproval" ref="approvalEl" class="server-ai-approval" data-testid="server-ai-approval" role="alertdialog" aria-label="确认高危命令">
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
          {{ current?.statusText || '等待任务' }}
        </span>
        <button type="button" class="btn-secondary btn-sm" :disabled="!isBusy || current?.stopping" data-testid="server-ai-stop" @click="stopAction">
          {{ current?.stopping ? '正在停止…' : '停止' }}
        </button>
        <button type="submit" class="btn-primary btn-sm" :disabled="!isConnected || isBusy || !goalText.trim()" data-testid="server-ai-submit">
          {{ isPlanning ? '规划中…' : '确认范围' }}
        </button>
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
