<template>
  <main class="detail-panel">
    <div class="detail-header">
      <button class="btn-icon menu-btn" :class="{ active: S.sidebarOpen }" title="需求列表" @click="S.sidebarOpen = !S.sidebarOpen">
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
          <path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h13"/>
        </svg>
      </button>
      <div class="detail-title">
        <h1>{{ title }}</h1>
        <span class="detail-path">{{ subtitlePath }}</span>
      </div>
      <div class="detail-actions">
        <button class="btn-icon" :class="{ active: S.terminalOpen }" title="终端抽屉" @click="S.terminalOpen = !S.terminalOpen">
          <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
            <rect x="2.5" y="3.5" width="15" height="13" rx="2"/><path d="M5.5 8l2.5 2.5L5.5 13M10 13.5h4.5"/>
          </svg>
        </button>
        <button class="btn-icon" title="清空当前需求全部内容" :disabled="S.analyzing || !session" @click="onReset">
          <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
            <path d="M16.5 8A6.5 6.5 0 1 0 17 12"/><path d="M17 4v4h-4"/>
          </svg>
        </button>
        <button v-if="session && STEPS.length > 1" class="btn-primary" :disabled="!S.analyzing && !canRun" @click="S.analyzing ? cancelAnalysis() : runPrimary()">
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
      <button v-for="(st, i) in STEPS" :key="st.key"
              class="wf-step"
              :class="{
                active: stage === st.key,
                done: isStepDone(st.key),
                running: S.analyzing && (session.runningStage || stage) === st.key
              }"
              @click="setStage(st.key)">
        <span class="wf-num">{{ isStepDone(st.key) && stage !== st.key ? '✓' : i + 1 }}</span>
        <span class="wf-label">{{ st.label }}</span>
      </button>
    </div>

    <div class="detail-body"
         :class="{ 'discuss-body': session && stage === 'discuss', 'drawer-open': feedbackOpen }">
      <!-- 未配置项目 / 未选中需求 -->
      <div v-if="!session" class="pending-hero">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
          <path d="M4 6h16M4 12h10M4 18h13"/>
        </svg>
        <template v-if="!S.config.root">
          <p>请先配置项目根目录（点击左上角项目卡片）</p>
          <button class="btn-primary" @click="S.configOpen = true">配置项目</button>
        </template>
        <template v-else>
          <p>从左侧选择一个需求，或新建一个需求开始引导式讨论</p>
          <p class="hint">按 7 步引导把需求聊清楚 · AI 自动沉淀结构化画像</p>
          <button class="btn-primary" @click="createRequirement()">+ 新建需求</button>
        </template>
      </div>

      <!-- 阶段 1：需求讨论（问答时间线 + 右侧 AI 回复抽屉） -->
      <template v-else-if="stage === 'discuss'">
        <div class="discuss-scroll">
          <InterviewTimeline />
        </div>
        <Transition name="fd-slide">
          <FeedbackDrawer v-if="feedbackOpen" :step-key="S.feedbackKey" />
        </Transition>
      </template>

      <!-- 阶段 2：业务流程 -->
      <template v-else-if="stage === 'bizFlow'">
        <div v-if="!bizFlow" class="pending-hero">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
            <rect x="3" y="4" width="6" height="5" rx="1"/><rect x="15" y="4" width="6" height="5" rx="1"/><rect x="9" y="15" width="6" height="5" rx="1"/>
            <path d="M9 6.5h6M6 9v3.5h6V15M18 9v3.5h-6"/>
          </svg>
          <template v-if="S.analyzing">
            <span class="file-badge">{{ session.name }}</span>
            <p>Claude Code 正在根据讨论整理业务流程（只读模式），实时输出见右侧终端</p>
            <button class="btn-ghost" @click="cancelAnalysis">取消生成</button>
          </template>
          <template v-else>
            <span class="file-badge">{{ session.name }}</span>
            <p>结合需求讨论内容与当前项目源码，梳理端到端业务流程图</p>
            <div class="hero-btns">
              <button class="btn-ghost" @click="backToDiscussion">← 返回讨论</button>
              <button class="btn-primary" :disabled="!canRun" @click="runStage('bizFlow')">生成业务流程</button>
            </div>
          </template>
          <p v-if="session.claudeError" class="status-line" style="color:var(--red)">{{ session.claudeError }}</p>
        </div>

        <template v-else>
          <div class="gate-bar">
            <div class="gate-info">
              <span class="gate-badge" :class="session.stages.bizFlow.confirmed ? 'confirmed' : 'pending'">
                {{ session.stages.bizFlow.confirmed ? '✓ 需求已确认' : '待确认业务流程' }}
              </span>
              <span class="gate-summary">{{ bizFlow.summary || bizFlow.title }}</span>
            </div>
            <div class="gate-actions">
              <button class="btn-ghost" :disabled="S.analyzing" @click="backToDiscussion">💬 返回讨论</button>
              <button class="btn-ghost" :disabled="S.analyzing" @click="runStage('bizFlow')">↻ 重新生成</button>
              <button class="btn-primary" :disabled="S.analyzing" @click="confirmAndAdvance('bizFlow')">
                ✓ 确认需求，生成接口流程图 →
              </button>
            </div>
          </div>

          <section class="result-section" style="position:relative">
            <div class="section-header">
              <h2>
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
                  <circle cx="4" cy="10" r="2.2"/><circle cx="10" cy="6" r="2.2"/><circle cx="16" cy="10" r="2.2"/><circle cx="10" cy="14" r="2.2"/>
                </svg>
                {{ bizFlow.title }} <span class="sub">{{ bizFlow.nodes.length }} 个节点 · {{ bizFlow.edges.length }} 条流转</span>
              </h2>
              <div class="section-actions">
                <button class="btn-icon-small" title="恢复默认布局" :disabled="!(S.layoutDirty || S.layoutHasSaved)" @click="$refs.graph.resetLayout()">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M13.5 6.5A5.5 5.5 0 1 0 14 10"/><path d="M14 3.5v3h-3"/></svg>
                </button>
                <button class="btn-icon-small" title="保存当前布局" :disabled="!S.layoutDirty" @click="$refs.graph.saveLayout()">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 2.5h8l2.5 2.5v8.5H3z"/><path d="M5.5 2.5V6h5V2.5"/><path d="M5.5 13.5V9.5h5v4"/></svg>
                </button>
              </div>
            </div>
            <div class="graph-legend">
              <span class="legend-item"><span class="legend-dot" style="background:#5F7D58"></span>开始</span>
              <span class="legend-item"><span class="legend-dot" style="background:#D97757"></span>业务步骤</span>
              <span class="legend-item"><span class="legend-dot" style="background:#B08034"></span>条件分支</span>
              <span class="legend-item"><span class="legend-dot" style="background:#5A6E8C"></span>结束 / 回环讨论</span>
              <span v-for="actor in bizFlow.actors" :key="actor" class="actor-chip">{{ actor }}</span>
            </div>
            <ChainGraph ref="graph" mode="bizFlow" :key="graphKey" />
          </section>

          <section class="result-section">
            <div class="section-header">
              <h2>流程节点说明</h2>
            </div>
            <div class="biz-nodes-grid">
              <div v-for="n in bizFlow.nodes" :key="n.id" class="biz-node-card">
                <div class="biz-node-top">
                  <span class="biz-type" :class="n.type">{{ bizTypeLabel(n.type) }}</span>
                  <strong>{{ n.label }}</strong>
                  <span v-if="n.actor" class="biz-actor">{{ n.actor }}</span>
                </div>
                <p v-if="n.desc" class="biz-node-desc">{{ n.desc }}</p>
              </div>
            </div>
          </section>
        </template>
      </template>

      <!-- 阶段 3：接口节点流程图 -->
      <template v-else-if="stage === 'apiFlow'">
        <div v-if="!apiFlow" class="pending-hero">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
            <path d="M4 6h16M4 12h10M4 18h13"/>
          </svg>
          <template v-if="S.analyzing">
            <span class="file-badge">{{ session.name }}</span>
            <p>Claude Code 正在生成每个接口的前后端节点流程图，实时输出见右侧终端</p>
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
                <button class="btn-icon-small" title="恢复默认布局" :disabled="!(S.layoutDirty || S.layoutHasSaved)" @click="$refs.graph.resetLayout()">
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M13.5 6.5A5.5 5.5 0 1 0 14 10"/><path d="M14 3.5v3h-3"/></svg>
                </button>
                <button class="btn-icon-small" title="保存当前布局" :disabled="!S.layoutDirty" @click="$refs.graph.saveLayout()">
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
            <p>Claude Code 正在按接口设计拆分可并行子任务，实时输出见右侧终端</p>
            <button class="btn-ghost" @click="cancelAnalysis">取消拆分</button>
          </template>
          <template v-else>
            <span class="file-badge">{{ session.name }}</span>
            <p>将已确认的接口流程图拆分为文件归属清晰、可由子代理并行实现的任务清单</p>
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
                ▶ 确认任务，子代理并行实现
              </button>
            </div>
          </div>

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
            <p>Claude Code 正在主终端中调度原生子代理并行实现各任务，实时过程见右侧终端面板</p>
            <button class="btn-ghost" @click="cancelAnalysis">中止实现</button>
          </template>
          <template v-else>
            <span class="file-badge">{{ session.name }}</span>
            <p>由 Claude Code 主会话调度原生子代理并行落地代码，并输出变更汇总</p>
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
import { ref, computed } from 'vue';
import {
  S, activeSession, currentStage, currentBizFlow, currentApiFlow, currentFunctions,
  currentTasks, currentImplement, stats, graphSubtitle,
  createRequirement, setStage, backToDiscussion, confirmAndAdvance,
  runStage, cancelAnalysis, resetWorkflow, selectFn, persistSessions
} from '../store.js';
import { STAGE_LABELS, ENABLED_STAGES } from '../session-key.js';
import InterviewTimeline from './InterviewTimeline.vue';
import FeedbackDrawer from './FeedbackDrawer.vue';
import ChainGraph from './ChainGraph.vue';
import ChainCard from './ChainCard.vue';

const ALL_STEPS = [
  { key: 'discuss',   label: '需求讨论' },
  { key: 'bizFlow',   label: '业务流程' },
  { key: 'apiFlow',   label: '接口流程图' },
  { key: 'tasks',     label: '拆分任务' },
  { key: 'implement', label: '功能实现' },
];
/** 只渲染已开放的阶段；当前仅「需求讨论」 */
const STEPS = ALL_STEPS.filter(s => ENABLED_STAGES.includes(s.key));

const graph = ref(null);
const session = computed(() => activeSession());
/** 未开放的阶段一律按需求讨论渲染（历史数据留在槽位里，不展示） */
const stage = computed(() => ENABLED_STAGES.includes(currentStage()) ? currentStage() : 'discuss');

/* ---- 引导式需求访谈的状态已迁到 InterviewTimeline.vue ---- */

/** 右侧 AI 回复抽屉：只在该步确实有回复时打开 */
const feedbackOpen = computed(() =>
  !!(stage.value === 'discuss' && S.feedbackKey && session.value?.replies?.[S.feedbackKey]));

const bizFlow = computed(() => currentBizFlow());
const apiFlow = computed(() => currentApiFlow());
const functions = computed(() => currentFunctions());
const tasksData = computed(() => currentTasks());
const implementData = computed(() => currentImplement());

const title = computed(() => session.value?.name || '需求工作流');
const subtitlePath = computed(() => {
  if (!session.value) return S.config.root || '未配置项目';
  return `${session.value.projectRoot || S.config.root} · ${STAGE_LABELS[stage.value] || ''}`;
});

const canRun = computed(() =>
  !S.analyzing && !!session.value && !!S.config.root &&
  (!session.value.projectRoot || session.value.projectRoot === S.config.root)
);

const primaryLabel = computed(() => {
  if (S.analyzing) return '取消执行';
  if (stage.value === 'discuss') return '生成业务流程 →';
  if (stage.value === 'bizFlow') return bizFlow.value ? '重新生成流程' : '生成业务流程';
  if (stage.value === 'apiFlow') return apiFlow.value ? '重新生成接口' : '生成接口流程图';
  if (stage.value === 'tasks') return tasksData.value ? '重新拆分任务' : '拆分任务';
  return implementData.value ? '补充实现' : '子代理并行实现';
});

function runPrimary() {
  const target = stage.value === 'discuss' ? 'bizFlow' : stage.value;
  return runStage(target);
}

function isStepDone(key) {
  const s = session.value;
  if (!s) return false;
  if (key === 'discuss') return !!(s.stages?.bizFlow?.data || s.stage !== 'discuss');
  if (key === 'implement') return !!s.stages?.implement?.data;
  return !!s.stages?.[key]?.confirmed;
}

function bizTypeLabel(type) {
  return { start: '开始', step: '步骤', decision: '判断', end: '结束' }[type] || '步骤';
}

function implStatusLabel(st) {
  return { done: '已完成', partial: '部分完成', failed: '未完成' }[st] || st;
}

const visibleFunctions = computed(() =>
  S.currentFn === 'all' ? functions.value : functions.value.filter(f => f.id === S.currentFn));

const graphKey = computed(() => `${S.activeId}|${stage.value}|${S.currentFn}|${S.dataRev}`);

function onReset() {
  if (window.confirm('确定清空当前需求的全部内容吗？\n\n将清除：7 步回答、AI 回复、需求画像、未决问题、自由备注和所有阶段产物，并开启一个全新的 Claude 会话。此操作不可撤销。')) {
    resetWorkflow();
  }
}
</script>
