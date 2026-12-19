<template>
  <main class="detail-panel">
    <div class="detail-header">
      <button class="btn-icon menu-btn" :class="{ active: S.sidebarOpen }" title="需求列表" @click="S.sidebarOpen = !S.sidebarOpen">
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
          <path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h13"/>
        </svg>
      </button>
      <div class="detail-title">
        <h1 :key="title" class="title-fade">{{ title }}</h1>
        <span class="detail-path">{{ subtitlePath }}</span>
      </div>
      <div class="detail-actions">
        <button type="button" class="btn-icon" title="清空当前需求全部内容" aria-label="清空当前需求全部内容" :disabled="S.analyzing || !session" @click="onReset">
          <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
            <path d="M16.5 8A6.5 6.5 0 1 0 17 12"/><path d="M17 4v4h-4"/>
          </svg>
        </button>
        <button v-if="session && STEPS.length > 1 && (stage !== 'discuss' || S.analyzing)" type="button" class="btn-primary" :disabled="(!S.analyzing && !canRun) || (stage === 'dbDesign' && !discussionComplete)" @click="S.analyzing ? cancelAnalysis() : runPrimary()">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
            <path v-if="S.analyzing" d="M4 4l8 8M12 4l-8 8"/>
            <path v-else d="M4 3l9 5-9 5z"/>
          </svg>
          {{ primaryLabel }}
        </button>
      </div>
    </div>

    <!-- 阶段流程条（仅当开放多个阶段时展示） -->
    <div v-if="session && STEPS.length > 1" class="workflow-stepper">
      <template v-for="(st, i) in STEPS" :key="st.key">
        <button class="wf-step"
                :class="{
                  active: stage === st.key,
                  done: isStepDone(st.key),
                  running: isStepRunning(st.key),
                  locked: st.key === 'dbDesign' && !discussionComplete
                }"
                :title="st.key === 'dbDesign' && !discussionComplete ? '确认需求文档后即可进入数据库表设计' : ''"
                :disabled="st.key === 'dbDesign' && !discussionComplete"
                @click="setStage(st.key)">
          <!-- 等待 AI 回复时徽标换成 …（与 release/v1.2/ui 的 running 态一致），其余时候显示序号 / ✓ -->
          <span class="wf-num">{{ isStepRunning(st.key) ? '…' : (isStepDone(st.key) && stage !== st.key ? '✓' : i + 1) }}</span>
          <span class="wf-label">{{ st.label }}</span>
          <span v-if="st.key === 'discuss'" class="wf-count">{{ discussionBadge.text }}</span>
        </button>
        <span v-if="i < STEPS.length - 1" class="wf-arrow" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 8h10M9.5 4.5L13 8l-3.5 3.5"/></svg>
        </span>
      </template>
    </div>

    <div class="detail-body"
         :class="{ 'discuss-body': session && stage === 'discuss', 'db-body': session && stage === 'dbDesign' }">
      <RunProgressBar />

      <!-- 未配置项目 / 未选中需求 -->
      <div v-if="!session" class="pending-hero" :class="S.config.root ? 'empty-no-session' : 'empty-no-project'">
        <div class="empty-illustration" aria-hidden="true">
          <span class="shape s1"></span><span class="shape s2"></span><span class="shape s3"></span>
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

      <!-- 阶段 3：业务流程（暂未开放，不渲染） -->
      <!-- 阶段 3：接口节点流程图 -->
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
        <div v-if="!tasksData" class="pending-hero">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
            <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>
          </svg>
          <template v-if="S.analyzing">
            <span class="file-badge">{{ session.name }}</span>
            <p>Pi 正在按接口设计拆分可并行子任务，实时输出见底部终端</p>
            <button class="btn-ghost" @click="cancelAnalysis">取消拆分</button>
          </template>
          <template v-else>
            <span class="file-badge">{{ session.name }}</span>
            <p>将已确认的接口流程图拆分为文件归属清晰、依赖关系明确的任务清单</p>
            <div class="hero-btns">
              <button class="btn-ghost" @click="setStage('apiFlow')">← 返回接口图</button>
              <button class="btn-primary" :disabled="!canRun" @click="runStage('tasks')">拆分任务</button>
            </div>
          </template>
          <p v-if="session.claudeError" class="status-line" style="color:var(--red)">{{ session.claudeError }}</p>
        </div>

        <template v-else>
          <div class="gate-bar">
            <div class="gate-info">
              <span class="gate-badge" :class="session.stages.tasks.confirmed ? 'confirmed' : 'pending'">
                {{ session.stages.tasks.confirmed ? '✓ 任务已确认' : '待确认并行任务' }}
              </span>
              <span class="gate-summary">{{ tasksData.summary || `共 ${tasksData.tasks.length} 个子任务` }}</span>
            </div>
            <div class="gate-actions">
              <button class="btn-ghost" :disabled="S.analyzing" @click="setStage('apiFlow')">← 返回接口图</button>
              <button class="btn-ghost" :disabled="S.analyzing" @click="runStage('tasks')">↻ 重新拆分</button>
              <button class="btn-primary" :disabled="S.analyzing" @click="confirmAndAdvance('tasks')">
                ▶ 确认任务，开始实现
              </button>
            </div>
          </div>

          <ChainGraph v-if="tasksData.tasks?.length > 1" mode="tasks" :key="`tasks|${S.dataRev}`" />

          <div class="tasks-grid">
            <div v-for="t in tasksData.tasks" :key="t.id" class="task-card">
              <div class="task-head">
                <span class="task-id">{{ t.id }}</span>
                <strong class="task-title">{{ t.title }}</strong>
                <span v-for="d in t.deps" :key="d" class="task-dep">依赖 {{ d }}</span>
                <span v-for="a in t.apiIds" :key="a" class="task-api">{{ a }}</span>
              </div>
              <p v-if="t.desc" class="task-desc">{{ t.desc }}</p>
              <div v-if="t.files.length" class="task-files">
                <span class="task-sub-label">负责文件：</span>
                <code v-for="f in t.files" :key="f" class="file-chip">{{ f }}</code>
              </div>
              <ul v-if="t.accept.length" class="task-accept">
                <li v-for="(ac, i) in t.accept" :key="i">{{ ac }}</li>
              </ul>
            </div>
          </div>
        </template>
      </template>

      <!-- 阶段 5：功能实现 -->
      <template v-else-if="stage === 'implement'">
        <div v-if="!implementData" class="pending-hero">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
            <path d="M8 9l3 3-3 3M13 15h3"/><rect x="3" y="4" width="18" height="16" rx="2"/>
          </svg>
          <template v-if="S.analyzing">
            <span class="file-badge">{{ session.name }}</span>
            <p>Pi 正在按任务清单实现代码，实时过程见底部终端</p>
            <button class="btn-ghost" @click="cancelAnalysis">中止实现</button>
          </template>
          <template v-else>
            <span class="file-badge">{{ session.name }}</span>
            <p>由 Pi 按依赖顺序实现任务，并输出变更汇总</p>
            <div class="hero-btns">
              <button class="btn-ghost" @click="setStage('tasks')">← 返回任务清单</button>
              <button class="btn-primary" :disabled="!canRun" @click="runStage('implement')">开始并行实现</button>
            </div>
          </template>
          <p v-if="session.claudeError" class="status-line" style="color:var(--red)">{{ session.claudeError }}</p>
        </div>

        <template v-else>
          <div class="gate-bar">
            <div class="gate-info">
              <span class="gate-badge confirmed">✓ 实现已汇总</span>
              <span class="gate-summary">{{ implementData.summary }}</span>
            </div>
            <div class="gate-actions">
              <button class="btn-ghost" :disabled="S.analyzing" @click="setStage('tasks')">← 查看任务清单</button>
              <button class="btn-primary" :disabled="S.analyzing" @click="runStage('implement')">↻ 重新 / 补充实现</button>
            </div>
          </div>

          <div class="tasks-grid">
            <div v-for="r in implementData.results" :key="r.taskId" class="task-card">
              <div class="task-head">
                <span class="task-id">{{ r.taskId }}</span>
                <span class="impl-status" :class="r.status">{{ implStatusLabel(r.status) }}</span>
              </div>
              <p v-if="r.notes" class="task-desc">{{ r.notes }}</p>
              <div v-if="r.filesChanged.length" class="task-files">
                <span class="task-sub-label">变更文件：</span>
                <code v-for="f in r.filesChanged" :key="f" class="file-chip">{{ f }}</code>
              </div>
            </div>
          </div>

          <section v-if="implementData.nextSteps.length" class="result-section">
            <div class="section-header"><h2>建议后续验证</h2></div>
            <ul class="next-steps-list">
              <li v-for="(step, i) in implementData.nextSteps" :key="i">{{ step }}</li>
            </ul>
          </section>
        </template>
      </template>
    </div>
  </main>
</template>

<script setup>
import { computed, defineAsyncComponent, ref } from 'vue';
import {
  S, activeSession, currentStage, currentBizFlow, currentApiFlow, currentFunctions,
  currentTasks, currentImplement, currentDbDesign, stats, graphSubtitle,
  setStage, backToDiscussion, confirmAndAdvance,
  runStage, cancelAnalysis, resetWorkflow, selectFn,
  adjustDbDesign, stageStaleness, markStageFresh
} from '../store.js';
import { WORKFLOW_STAGES, STAGE_LABELS, ENABLED_STAGES, isDiscussionComplete } from '../session-key.js';
import { getStagePlugin } from '../stores/stage-plugins.js';
import DiscussWorkbench from './DiscussWorkbench.vue';
import ChainCard from './ChainCard.vue';
import DbDesignPanel from './db/DbDesignPanel.vue';
import RunProgressBar from './RunProgressBar.vue';

// 阶段图谱按需懒加载（任务 DAG / 接口 / 业务流程），避免启动首屏解析整包渲染引擎
const ChainGraph = defineAsyncComponent(() => import('./ChainGraph.vue'));

/** 阶段流程条只列出已开放的阶段 */
const STEPS = WORKFLOW_STAGES.filter(key => ENABLED_STAGES.includes(key))
  .map(key => ({ key, label: STAGE_LABELS[key] }));

const session = computed(() => activeSession());
/** 未开放的阶段一律按需求讨论渲染（历史数据留在槽位里，不展示） */
const stage = computed(() => ENABLED_STAGES.includes(currentStage()) ? currentStage() : 'discuss');

const discussionBadge = computed(() => getStagePlugin('discuss').badge(session.value));

const bizFlow = computed(() => currentBizFlow());
const apiFlow = computed(() => currentApiFlow());
const functions = computed(() => currentFunctions());
const tasksData = computed(() => currentTasks());
const implementData = computed(() => currentImplement());
const dbDesign = computed(() => currentDbDesign());
const dbPanel = ref(null);
const dbStale = computed(() => (stage.value === 'dbDesign' ? stageStaleness('dbDesign') : { status: 'missing', reasons: [] }));

function onRegenerateStaleDb() {
  if (S.analyzing) return;
  if (dbDesign.value) {
    return adjustDbDesign('需求文档已更新，请对照最新需求描述同步更新数据库表设计');
  }
  return runStage('dbDesign');
}

const title = computed(() => session.value?.name || '需求工作流');
const subtitlePath = computed(() => {
  if (!session.value) return S.config.root || '未配置项目';
  return `${session.value.projectRoot || S.config.root} · ${STAGE_LABELS[stage.value] || ''}`;
});

const canRun = computed(() =>
  !S.analyzing && !!session.value && !!S.config.root &&
  (!session.value.projectRoot || session.value.projectRoot === S.config.root)
);

const discussionComplete = computed(() => isDiscussionComplete(session.value));

/** 头部主按钮 */
const primaryLabel = computed(() => {
  if (S.analyzing) return '取消执行';
  if (stage.value === 'bizFlow') return bizFlow.value ? '重新生成流程' : '生成业务流程';
  if (stage.value === 'apiFlow') return apiFlow.value ? '重新生成接口' : '生成接口流程图';
  if (stage.value === 'tasks') return tasksData.value ? '重新拆分任务' : '拆分任务';
  if (stage.value === 'dbDesign') return dbDesign.value ? '↻ 重新生成表设计' : '⚙ 生成表设计';
  return implementData.value ? '补充实现' : '开始实现';
});

function runPrimary() {
  // 库表设计 Tab：讨论未完成时主按钮已置灰，这里防御式再拦一次（FR-4a）
  if (stage.value === 'dbDesign' && !discussionComplete.value) return;
  // 库表设计 Tab：交给面板处理（regenerate() 返回 void，不能用 ?? 否则取消确认后仍会落入 runStage）
  if (stage.value === 'dbDesign') return dbPanel.value ? dbPanel.value.regenerate() : runStage('dbDesign');
  return runStage(stage.value);
}

function isStepDone(key) {
  const s = session.value;
  if (!s) return false;
  if (key === 'discuss') return isDiscussionComplete(s);
  if (key === 'implement') return !!s.stages?.implement?.data;
  return !!s.stages?.[key]?.confirmed;
}

/** 这一步是否正在等待 AI 回复（跑到别的阶段页时 runningStage 仍指向真正在跑的那一步） */
function isStepRunning(key) {
  return S.analyzing && (session.value?.runningStage || stage.value) === key;
}

function implStatusLabel(st) {
  return { done: '已完成', partial: '部分完成', failed: '未完成' }[st] || st;
}

const visibleFunctions = computed(() =>
  S.currentFn === 'all' ? functions.value : functions.value.filter(f => f.id === S.currentFn));

const graphKey = computed(() => `${S.activeId}|${stage.value}|${S.currentFn}|${S.dataRev}`);

function onReset() {
  if (window.confirm(`确定清空当前需求的全部内容吗？\n\n将清除讨论消息、业务决定、需求文档、版本历史和所有阶段产物，并开启一个全新的 pi 会话。此操作不可撤销。`)) {
    resetWorkflow();
  }
}
</script>
