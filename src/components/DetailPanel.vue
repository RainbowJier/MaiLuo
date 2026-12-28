<template>
  <main class="detail-panel">
    <TitleBar>
      <button class="btn-icon menu-btn" :inert="history.open" :class="{ active: S.sidebarOpen }" :aria-expanded="S.sidebarOpen" title="切换侧栏 (Ctrl+\)" @click="S.sidebarOpen = !S.sidebarOpen">
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
          <rect x="2" y="3" width="16" height="14" rx="2.5"/><path d="M7.5 3v14"/>
        </svg>
      </button>
      <div class="crumb" :inert="history.open">
        <template v-if="session">
          <span v-if="projectName" class="crumb-proj" :title="S.config.root">{{ projectName }}</span>
          <span v-if="projectName" class="crumb-sep" aria-hidden="true">/</span>
          <strong class="crumb-title" :title="session.name">{{ session.name }}</strong>
          <span v-if="crumbTag.text" class="crumb-tag" :class="crumbTag.cls">{{ crumbTag.text }}</span>
        </template>
        <strong v-else class="crumb-title">{{ projectName || 'MaiLuo 工作台' }}</strong>
      </div>
      <div v-if="!session?.freeChat" class="detail-actions" :inert="history.open">
        <button v-if="session" type="button" class="btn-ghost btn-sm" data-testid="rollback-open"
                :disabled="rollbackBlocked(session)" title="选择历史版本，一起回滚当前需求的文档与代码" @click="openHistory">
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 8a7 7 0 1 1 1 6M3 3v5h5M10 6v4l3 2" />
          </svg>历史节点
        </button>
        <button type="button" class="btn-icon" title="清空当前需求全部内容" aria-label="清空当前需求全部内容" :disabled="S.analyzing || !session" @click="onReset">
          <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
            <path d="M16.5 8A6.5 6.5 0 1 0 17 12"/><path d="M17 4v4h-4"/>
          </svg>
        </button>
      </div>
      <span v-else style="flex: 1"></span>
    </TitleBar>

    <ClaudeTerminal v-for="chat in openChats" :key="chat.id" :chat="chat"
                    v-show="chat.id === S.activeId" :data-chat-id="chat.id" />
    <div v-if="!session?.freeChat" class="detail-body" :inert="history.open" :key="session?.restoreEpoch"
         :class="{ 'discuss-body': session && stage === 'discuss', 'db-body': session && stage === 'dbDesign', 'code-design-body': session && stage === 'codeDesign', 'tasks-body': session && stage === 'tasks', 'implement-body': session && stage === 'implement' }">
      <RunProgressBar />

      <!-- 未配置项目 / 未选中需求 -->
      <div v-if="!session" class="pending-hero" :class="S.config.root ? 'empty-no-session' : 'empty-no-project'">
        <div class="empty-illustration" aria-hidden="true">
          <svg v-if="!S.config.root" viewBox="0 0 120 96" fill="none" stroke-linecap="round" stroke-linejoin="round">
            <rect x="16" y="24" width="88" height="56" rx="10" stroke="var(--border)" stroke-width="1.5" />
            <path d="M16 36h30l8-12H26a10 10 0 0 0-10 10v2Z" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.4" />
            <path d="M36 52h48M36 62h30" stroke="var(--border)" stroke-width="2" />
            <circle cx="84" cy="62" r="4" fill="var(--accent)" />
          </svg>
          <svg v-else viewBox="0 0 120 96" fill="none" stroke-linecap="round" stroke-linejoin="round">
            <rect x="20" y="16" width="80" height="64" rx="10" stroke="var(--border)" stroke-width="1.5" />
            <path d="M20 34h80M52 34v46" stroke="var(--border)" stroke-width="1.2" />
            <rect x="28" y="44" width="16" height="6" rx="3" fill="var(--bg-hover)" />
            <rect x="28" y="56" width="16" height="6" rx="3" fill="var(--bg-hover)" />
            <rect x="62" y="44" width="28" height="8" rx="4" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.3" />
            <path d="M62 62h24M62 70h16" stroke="var(--border)" stroke-width="2" />
          </svg>
        </div>
        <template v-if="!S.config.root">
          <p class="empty-title">未配置项目</p>
          <p class="empty-desc">点击左上角项目卡片，配置项目根路径后即可开始需求讨论。</p>
          <button class="btn-primary" @click="S.configOpen = true">配置项目</button>
        </template>
        <template v-else>
          <p class="empty-title">暂无需求</p>
          <p class="empty-desc">新建一个需求，和 MaiLuo 一起完善想法。</p>
          <p class="hint">在左侧讨论业务选择，右侧随时查看和编辑需求文档。</p>
          <button class="btn-primary" @click="S.createOpen = true">+ 新建需求</button>
        </template>
      </div>

      <!-- 阶段 1：需求讨论（双栏工作台：左侧自由讨论，右侧需求文档） -->
      <template v-else-if="stage === 'discuss'">
        <DiscussWorkbench :key="`${session.id}:${session.claudeId}`" />
      </template>

      <!-- 阶段 2：数据库表设计（v1.2，第二个 Tab） -->
      <template v-else-if="stage === 'dbDesign'">
        <div v-if="dbStale.status === 'stale'" class="stale-banner" role="status">
          <span class="stale-dot" aria-hidden="true"></span>
          <span class="stale-text">需求文档已更新，当前表设计可能过时</span>
          <div class="stale-actions">
            <button type="button" class="btn-ghost btn-sm" @click="markStageFresh('dbDesign')">忽略并标记最新</button>
            <button type="button" class="btn-primary btn-sm" :disabled="S.analyzing" @click="onRegenerateStaleDb">按变更重新生成</button>
          </div>
        </div>
        <DbDesignPanel ref="dbPanel" :key="`${session.id}:${session.claudeId}`" />
      </template>

      <!-- 阶段 3：功能代码设计 -->
      <template v-else-if="stage === 'codeDesign'">
        <CodeDesignPanel :key="`${session.id}:${session.claudeId}`" />
      </template>

      <!-- 业务流程（暂未开放，不渲染） -->
      <!-- 接口节点流程图 -->
      <template v-else-if="stage === 'apiFlow'">
        <div v-if="!apiFlow" class="pending-hero">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
            <path d="M4 6h16M4 12h10M4 18h13"/>
          </svg>
          <template v-if="S.analyzing">
            <span class="file-badge">{{ session.name }}</span>
            <p>Pi 正在生成每个接口的前后端节点流程图，实时输出见底部终端</p>
            <button class="btn-ghost" @click="cancelAnalysis">取消生成</button>
          </template>
          <template v-else>
            <span class="file-badge">{{ session.name }}</span>
            <p>基于已确认的业务流程，拆解每个接口的 Vue → API → HTTP → 后端逻辑链路</p>
            <p v-if="!bizFlow" class="hint">建议先生成并确认「业务流程」，再生成接口节点流程图</p>
            <div class="hero-btns">
              <button class="btn-ghost" @click="backToDiscussion">← 返回讨论</button>
              <button class="btn-primary" :disabled="!canRun" @click="runStage('apiFlow')">生成接口流程图</button>
            </div>
          </template>
          <p v-if="session.claudeError" class="status-line" style="color:var(--red)">{{ session.claudeError }}</p>
        </div>

        <template v-else>
          <div class="gate-bar">
            <div class="gate-info">
              <span class="gate-badge" :class="session.stages.apiFlow.confirmed ? 'confirmed' : 'pending'">
                {{ session.stages.apiFlow.confirmed ? '✓ 接口设计已确认' : '待确认接口流程图' }}
              </span>
              <span class="gate-summary">共 {{ functions.length }} 个接口链路</span>
            </div>
            <div class="gate-actions">
              <button class="btn-ghost" :disabled="S.analyzing" @click="backToDiscussion">💬 返回讨论</button>
              <button class="btn-ghost" :disabled="S.analyzing" @click="runStage('apiFlow')">↻ 重新生成</button>
              <button class="btn-primary" :disabled="S.analyzing" @click="confirmAndAdvance('apiFlow')">
                ✓ 确认接口，拆分任务 →
              </button>
            </div>
          </div>

          <div class="fn-tabs">
            <button class="fn-tab" :class="{ active: S.currentFn === 'all' }" @click="selectFn('all')">
              全部 <span class="cnt">{{ functions.length }}</span>
            </button>
            <button v-for="f in functions" :key="f.id" class="fn-tab"
                    :class="{ active: S.currentFn === f.id }" @click="selectFn(f.id)">
              <span class="m" :class="f.method">{{ f.method.toUpperCase() }}</span>{{ f.name }}
            </button>
          </div>

          <section class="result-section" style="position:relative">
            <div class="section-header">
              <h2>
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
                  <circle cx="4" cy="10" r="2.2"/><circle cx="10" cy="10" r="2.2"/><circle cx="16" cy="10" r="2.2"/>
                  <path d="M6.2 10h1.6M12.2 10h1.6"/>
                </svg>
                接口链路可视化 <span class="sub">{{ graphSubtitle }}</span>
              </h2>
              <div class="section-actions">
                <button type="button" class="btn-icon-small" title="恢复默认布局" :disabled="!(S.layoutDirty || S.layoutHasSaved)" @click="$refs.graph?.resetLayout?.()">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M13.5 6.5A5.5 5.5 0 1 0 14 10"/><path d="M14 3.5v3h-3"/></svg>
                </button>
                <button type="button" class="btn-icon-small" title="保存当前布局" :disabled="!S.layoutDirty" @click="$refs.graph?.saveLayout?.()">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 2.5h8l2.5 2.5v8.5H3z"/><path d="M5.5 2.5V6h5V2.5"/><path d="M5.5 13.5V9.5h5v4"/></svg>
                </button>
              </div>
            </div>
            <div class="graph-legend">
              <span class="legend-item"><span class="legend-dot" style="background:#fff;border:2px solid #D97757"></span>Vue 事件</span>
              <span class="legend-item"><span class="legend-dot" style="background:#C99B7A"></span>API 封装</span>
              <span class="legend-item"><span class="legend-dot" style="background:#5F7D58"></span>HTTP 请求</span>
              <span class="legend-item"><span class="legend-dot" style="background:#B08034"></span>参数校验</span>
              <span class="legend-item"><span class="legend-dot" style="background:#D97757"></span>业务逻辑</span>
              <span class="legend-item"><span class="legend-dot" style="background:#5A6E8C"></span>数据读写</span>
              <span class="legend-item"><span class="legend-dot" style="background:#B54A35"></span>异常分支</span>
            </div>
            <ChainGraph ref="graph" mode="apiFlow" :key="graphKey" />
          </section>

          <section class="result-section">
            <div class="section-header">
              <h2>
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
                  <path d="M4 4h12v12H4z"/><path d="M4 8h12M8 8v8"/>
                </svg>
                接口详情 <span class="sub">每个接口一条完整链路 · 点击卡片头部可聚焦</span>
              </h2>
              <div class="stats">
                <span class="stat-item"><span class="stat-label">接口</span><span class="stat-value">{{ stats.fn }}</span></span>
                <span class="stat-item"><span class="stat-label">逻辑步骤</span><span class="stat-value">{{ stats.logic }}</span></span>
                <span class="stat-item"><span class="stat-label">涉及类</span><span class="stat-value">{{ stats.cls }}</span></span>
              </div>
            </div>
            <div class="chain-list">
              <ChainCard v-for="f in visibleFunctions" :key="f.id" :fn="f" />
            </div>
          </section>
        </template>
      </template>

      <!-- 阶段 4：拆分任务 -->
      <template v-else-if="stage === 'tasks'">
        <div v-if="tasksStale.status === 'stale'" class="stale-banner" role="status">
          <span class="stale-dot" aria-hidden="true"></span>
          <span class="stale-text">上游需求、表设计或功能代码设计已更新，当前任务拆分可能过时</span>
          <div class="stale-actions">
            <button type="button" class="btn-ghost btn-sm" @click="markStageFresh('tasks')">忽略并标记最新</button>
            <button type="button" class="btn-primary btn-sm" :disabled="S.analyzing" @click="onRegenerateStaleTasks">按变更重新拆分</button>
          </div>
        </div>
        <TasksPanel ref="tasksPanel" :key="`${session.id}:${session.claudeId}`" />
      </template>

      <!-- 阶段 5：功能实现 -->
      <template v-else-if="stage === 'implement'">
        <ImplementPanel :key="`${session.id}:${session.claudeId}`" />
      </template>
    </div>

    <!-- 底部居中悬浮「阶段星轨 Dock」（共享滑行胶囊 + 唯一阶段主动作） -->
    <div v-if="session && !session.freeChat && STEPS.length > 1" class="stage-dock-wrap" :inert="history.open">
      <div class="stage-dock">
        <div ref="stepperRef" class="workflow-stepper dock-steps" aria-label="需求阶段" role="navigation">
          <span class="wf-indicator" :class="{ 'is-ready': stepIndicatorReady }" :style="stepIndicatorStyle" aria-hidden="true" />
          <button v-for="(st, i) in STEPS" :key="st.key"
                  class="wf-step" :aria-current="stage === st.key ? 'step' : undefined"
                  :class="{
                    active: stage === st.key,
                    done: isStepDone(st.key),
                    running: isStepRunning(st.key),
                    locked: isStepLocked(st.key)
                  }"
                  :title="stepLockTitle(st.key)"
                  :disabled="isStepLocked(st.key)"
                  @click="setStage(st.key)">
            <!-- 等待 AI 回复时徽标换成 …，完成态展示 ✓，其余展示 01~05 -->
            <span class="wf-num">{{ isStepRunning(st.key) ? '…' : (isStepDone(st.key) && stage !== st.key ? '✓' : String(i + 1).padStart(2, '0')) }}</span>
            <span class="wf-label">{{ st.label }}</span>
            <span v-if="st.key === 'discuss'" class="wf-count">{{ discussionBadge.text }}</span>
            <span v-else-if="st.key === 'tasks' && tasksBadge.text" class="wf-count">{{ tasksBadge.text }}</span>
          </button>
        </div>
        <template v-if="dockPrimary.visible">
          <span class="dock-divider" aria-hidden="true" />
          <button type="button" class="btn-primary dock-cta" :disabled="dockPrimary.disabled" @click="dockPrimary.onClick">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path v-if="S.analyzing" d="M4 4l8 8M12 4l-8 8"/>
              <path v-else-if="dockPrimary.advance" d="M3.5 8h9M9 4.5 12.5 8 9 11.5"/>
              <path v-else d="M4 3l9 5-9 5z"/>
            </svg>
            {{ dockPrimary.label }}
          </button>
        </template>
      </div>
    </div>

    <PreflightDialog />
    <Teleport to="body">
      <RequirementRollback v-if="session && history.open" :key="session.id" :session="session" v-bind="history"
        @close="closeHistory" @create="loadHistory('create')" @preview="id => loadHistory('preview', {id})"
        @restore="p => loadHistory('restore',p)" />
    </Teleport>
  </main>
</template>

<script setup>
import { computed, defineAsyncComponent, reactive, ref, watch } from 'vue';
import {
  S, activeSession, currentStage, currentBizFlow, currentApiFlow, currentFunctions,
  currentTasks, currentImplement, currentDbDesign, stats, graphSubtitle,
  isDbDesignConfirmed, isCodeDesignConfirmed, isTasksConfirmed, implementing, adjustTasks,
  setStage, backToDiscussion, confirmAndAdvance,
  runStage, cancelAnalysis, resetWorkflow, selectFn, requirementHistory, rollbackBlocked, showToast,
  adjustDbDesign, stageStaleness, markStageFresh
} from '../store.js';
import { WORKFLOW_STAGES, STAGE_LABELS, ENABLED_STAGES, isDiscussionComplete } from '../session-key.js';
import { getStagePlugin } from '../stores/stage-plugins.js';
import ClaudeTerminal from './ClaudeTerminal.vue';
import TitleBar from './TitleBar.vue';
import DiscussWorkbench from './DiscussWorkbench.vue';
import ChainCard from './ChainCard.vue';
import DbDesignPanel from './db/DbDesignPanel.vue';
import CodeDesignPanel from './CodeDesignPanel.vue';
import TasksPanel from './tasks/TasksPanel.vue';
import ImplementPanel from './tasks/ImplementPanel.vue';
import PreflightDialog from './tasks/PreflightDialog.vue';
import RequirementRollback from './RequirementRollback.vue';
import RunProgressBar from './RunProgressBar.vue';
import { askConfirm } from '../ui/confirm.js';
import { useSlidingIndicator } from '../ui/sliding-indicator.js';

// 阶段图谱按需懒加载（任务 DAG / 接口 / 业务流程），避免启动首屏解析整包渲染引擎
const ChainGraph = defineAsyncComponent(() => import('./ChainGraph.vue'));

/** 阶段流程条只列出已开放的阶段 */
const STEPS = WORKFLOW_STAGES.filter(key => ENABLED_STAGES.includes(key))
  .map(key => ({ key, label: STAGE_LABELS[key] }));

const session = computed(() => activeSession());
// 只挂载访问过的会话，保留后台终端的屏幕和滚动记录，删除时一起卸载。
const visitedChats = reactive(new Set());
watch(session, current => {
  if (current?.freeChat) visitedChats.add(current.id);
}, { immediate: true });
const openChats = computed(() => S.sessions.filter(s => s.freeChat && visitedChats.has(s.id)));
const history = reactive({open:false, busy:false, nodes:[], preview:null, error:''});
let historyRequest = 0;
function closeHistory() {
  historyRequest++;
  Object.assign(history,{open:false,busy:false,nodes:[],preview:null,error:''});
}
watch(() => S.activeId, closeHistory, { flush:'sync' });
function openHistory() {
  history.open = true;
  loadHistory('list');
}
async function loadHistory(action, options = {}) {
  if (!history.open || history.busy) return;
  const request = ++historyRequest;
  const target = session.value;
  history.busy = true;
  history.error = '';
  if (action !== 'restore') history.preview = null;
  try {
    let result = await requirementHistory(action, options, target);
    if (request !== historyRequest) return;
    if (action === 'restore') {
      if (!result.canceled) closeHistory();
      return;
    }
    if (action === 'create') {
      result = await requirementHistory('list', {}, target);
      if (request !== historyRequest) return;
      showToast('已保存当前需求的完整历史节点');
    }
    if (result.nodes) history.nodes = result.nodes;
    if (result.preview) history.preview = result.preview;
  } catch (error) {
    if (request === historyRequest) history.error = error.message;
  } finally {
    if (request === historyRequest) history.busy = false;
  }
}
/** 未开放的阶段一律按需求讨论渲染（历史数据留在槽位里，不展示） */
const stage = computed(() => ENABLED_STAGES.includes(currentStage()) ? currentStage() : 'discuss');
const discussionBadge = computed(() => getStagePlugin('discuss').badge(session.value));
const tasksBadge = computed(() => getStagePlugin('tasks').badge(session.value));
const stepperRef = ref(null);
const { indicatorStyle: stepIndicatorStyle, indicatorReady: stepIndicatorReady } = useSlidingIndicator(
  stepperRef,
  '.wf-step.active',
  () => [stage.value, session.value?.id, session.value?.freeChat, discussionBadge.value.text, tasksBadge.value.text],
);

const bizFlow = computed(() => currentBizFlow());
const apiFlow = computed(() => currentApiFlow());
const functions = computed(() => currentFunctions());
const tasksData = computed(() => currentTasks());
const implementData = computed(() => currentImplement());
const dbDesign = computed(() => currentDbDesign());
const dbPanel = ref(null);
const tasksPanel = ref(null);
const dbStale = computed(() => (stage.value === 'dbDesign' ? stageStaleness('dbDesign') : { status: 'missing', reasons: [] }));
const tasksStale = computed(() => (stage.value === 'tasks' ? stageStaleness('tasks') : { status: 'missing', reasons: [] }));

function onRegenerateStaleDb() {
  if (S.analyzing) return;
  if (dbDesign.value) {
    return adjustDbDesign('需求文档已更新，请对照最新需求描述同步更新数据库表设计');
  }
  return runStage('dbDesign');
}

function onRegenerateStaleTasks() {
  if (S.analyzing) return;
  if (tasksData.value) {
    return adjustTasks('上游需求文档、数据库表设计或功能代码设计已更新，请同步调整任务拆分与文件归属');
  }
  return runStage('tasks');
}

const canRun = computed(() =>
  !S.analyzing && !!session.value && !!S.config.root &&
  (!session.value.projectRoot || session.value.projectRoot === S.config.root)
);

const discussionComplete = computed(() => isDiscussionComplete(session.value));
const dbDesignConfirmed = computed(() => isDbDesignConfirmed(session.value));
const codeDesignConfirmed = computed(() => isCodeDesignConfirmed(session.value));

function isStepLocked(key) {
  return !!stepLockTitle(key);
}

function stepLockTitle(key) {
  if (implementing() && key !== 'implement') return '请等待执行结束或取消队列';
  if (key === 'dbDesign' && !discussionComplete.value) return '确认需求文档后即可进入数据库表设计';
  if (key === 'codeDesign' && !discussionComplete.value) return '确认需求文档后即可进入功能代码设计';
  if (key === 'codeDesign' && !dbDesignConfirmed.value) return '确认数据库表设计后即可进入功能代码设计';
  if ((key === 'tasks' || key === 'implement') && !discussionComplete.value) return '请先确认需求文档和数据库表设计';
  if ((key === 'tasks' || key === 'implement') && !dbDesignConfirmed.value) return '确认数据库表设计后即可进入后续阶段';
  if ((key === 'tasks' || key === 'implement') && !codeDesignConfirmed.value) return '确认功能代码设计后即可进入后续阶段';
  if (key === 'implement' && !isTasksConfirmed(session.value)) return '确认任务拆分后即可进入功能实现';
  return '';
}

const projectName = computed(() => {
  const root = String(S.config.root || '').replace(/[\\/]+$/, '');
  return root.split(/[\\/]/).filter(Boolean).pop() || '';
});

const crumbTag = computed(() => {
  const s = session.value;
  if (!s) return { text: '', cls: '' };
  if (s.freeChat) return { text: '自由会话', cls: '' };
  const idx = STEPS.findIndex(item => item.key === stage.value);
  const num = idx >= 0 ? String(idx + 1).padStart(2, '0') : '';
  const name = STAGE_LABELS[stage.value] || '需求讨论';
  const prefix = num ? `${num} ${name}` : name;
  if (isStepRunning(stage.value)) return { text: `${prefix} · 执行中`, cls: 'live' };
  if (isStepDone(stage.value)) return { text: `${prefix} · 已确认`, cls: 'ok' };
  return { text: prefix, cls: '' };
});

/** 底部星轨 Dock 右侧唯一主动作 */
const dockPrimary = computed(() => {
  if (!session.value || STEPS.length <= 1) return { visible: false };
  if (S.analyzing) {
    return { visible: true, label: '取消执行', disabled: false, advance: false, onClick: cancelAnalysis };
  }
  if (stage.value === 'discuss' && discussionComplete.value) {
    return { visible: true, label: '进入数据库表', disabled: isStepLocked('dbDesign'), advance: true, onClick: () => setStage('dbDesign') };
  }
  if (stage.value === 'codeDesign' && codeDesignConfirmed.value) {
    return { visible: true, label: '进入拆分任务', disabled: isStepLocked('tasks'), advance: true, onClick: () => setStage('tasks') };
  }
  if (stage.value === 'implement' || stage.value === 'discuss' || stage.value === 'codeDesign') {
    return { visible: false };
  }
  const disabled = !canRun.value
    || (stage.value === 'dbDesign' && !discussionComplete.value)
    || (stage.value === 'tasks' && (!dbDesignConfirmed.value || !codeDesignConfirmed.value || !session.value.stages.codeDesign?.data));
  return { visible: true, label: primaryLabel.value, disabled, advance: false, onClick: runPrimary };
});

/** 头部主按钮 */
const primaryLabel = computed(() => {
  if (S.analyzing) return '取消执行';
  if (stage.value === 'bizFlow') return bizFlow.value ? '重新生成流程' : '生成业务流程';
  if (stage.value === 'apiFlow') return apiFlow.value ? '重新生成接口' : '生成接口流程图';
  if (stage.value === 'tasks') return tasksData.value ? '重新拆分任务' : '拆分任务';
  if (stage.value === 'dbDesign') return dbDesign.value ? '重新生成表设计' : '生成表设计';
  return implementData.value ? '补充实现' : '开始实现';
});

function runPrimary() {
  // 库表设计 Tab：讨论未完成时主按钮已置灰，这里防御式再拦一次（FR-4a）
  if (stage.value === 'dbDesign' && !discussionComplete.value) return;
  if (stage.value === 'tasks' && (!dbDesignConfirmed.value || !codeDesignConfirmed.value)) return;
  // 库表设计 Tab：交给面板处理（regenerate() 返回 void，不能用 ?? 否则取消确认后仍会落入 runStage）
  if (stage.value === 'dbDesign') return dbPanel.value ? dbPanel.value.regenerate() : runStage('dbDesign');
  if (stage.value === 'tasks') return tasksPanel.value ? tasksPanel.value.regenerate() : runStage('tasks');
  return runStage(stage.value);
}

function isStepDone(key) {
  const s = session.value;
  if (!s) return false;
  if (key === 'discuss') return isDiscussionComplete(s);
  if (key === 'implement') return !!s.stages?.implement?.confirmed;
  return !!s.stages?.[key]?.confirmed;
}

/** 这一步是否正在等待 AI 回复（跑到别的阶段页时 runningStage 仍指向真正在跑的那一步） */
function isStepRunning(key) {
  if (key === 'implement') return implementing();
  return S.analyzing && (session.value?.runningStage || stage.value) === key;
}

function implStatusLabel(st) {
  return { done: '已完成', partial: '部分完成', failed: '未完成' }[st] || st;
}

const visibleFunctions = computed(() =>
  S.currentFn === 'all' ? functions.value : functions.value.filter(f => f.id === S.currentFn));

const graphKey = computed(() => `${S.activeId}|${stage.value}|${S.currentFn}|${S.dataRev}`);

async function onReset() {
  const ok = await askConfirm({
    title: '清空当前需求',
    message: '确定清空当前需求的全部内容吗？\n\n将清除讨论消息、业务决定、需求文档、版本历史和所有阶段产物，并开启一个全新的 pi 会话。此操作不可撤销。',
    confirmText: '确认清空',
    danger: true,
  });
  if (ok) resetWorkflow();
}
</script>
