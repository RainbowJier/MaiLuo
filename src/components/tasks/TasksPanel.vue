<template>
  <div class="tab-tasks" data-testid="tasks-panel">
    <!-- 1. 空状态 -->
    <div v-if="!tasksData && !generating" class="tk-empty" data-testid="tasks-empty">
      <div class="tk-empty-ill" aria-hidden="true">
        <svg viewBox="0 0 170 112" fill="none" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <rect class="ill-node" x="14" y="18" width="46" height="24" rx="6"/>
          <rect class="ill-node" x="14" y="64" width="46" height="24" rx="6"/>
          <rect class="ill-node-alt" x="108" y="40" width="48" height="26" rx="6"/>
          <path class="ill-edge" d="M60 30C84 30 84 48 108 48"/>
          <path class="ill-edge" d="M60 76C84 76 84 58 108 58"/>
        </svg>
      </div>
      <p class="empty-title">任务拆分与执行蓝图</p>
      <p class="empty-desc">
        基于已确认的「需求文档」「数据库表设计」与「功能代码设计」（保持只读），自动拆分出可并行执行的任务批次、关键路径、负责文件与验收清单，并检测并行文件冲突。
      </p>
      <div class="tk-prereqs">
        <span class="tk-prereq" :class="discussionOk ? 'ok' : 'missing'">
          {{ discussionOk ? '✓ 需求文档已确认' : '○ 需求文档未确认' }}
        </span>
        <span class="tk-prereq" :class="dbOk ? 'ok' : 'missing'">
          {{ dbOk ? `✓ 表设计已确认（${dbTableCount} 张表）` : '○ 表设计未确认' }}
        </span>
        <span class="tk-prereq" :class="codeDesignOk ? 'ok' : 'missing'">
          {{ codeDesignOk ? (codeDesign ? '✓ 功能代码设计已确认' : '✓ 兼容已有任务') : '○ 功能代码设计未确认' }}
        </span>
      </div>
      <div class="tk-empty-actions">
        <button type="button" class="btn-ghost" @click="setStage('codeDesign')">← 返回功能代码设计</button>
        <button
          type="button"
          class="btn-primary"
          data-testid="tasks-generate-btn"
          :disabled="!canGenerate"
          @click="generate"
        >拆分任务</button>
      </div>
      <p v-if="session?.claudeError" class="status-line" style="color:var(--red)">{{ session.claudeError }}</p>
    </div>

    <!-- 2. 生成中骨架 -->
    <div v-else-if="generating" class="tk-skeleton" :class="{ 'is-revealed': showSkeleton }" data-testid="tasks-skeleton" aria-busy="true">
      <div class="gate-bar">
        <div class="gate-info">
          <span class="gate-badge pending">正在拆分任务…</span>
          <span class="gate-summary">Pi 正在分析需求文档、表设计与功能代码设计，实时输出见底部终端</span>
        </div>
        <div class="gate-actions">
          <button type="button" class="btn-secondary" @click="cancelAnalysis">取消拆分</button>
        </div>
      </div>
      <div class="sk-block sk-graph">
        <div class="sk-line w-35"></div>
        <div class="sk-line w-70"></div>
        <div class="sk-line w-55"></div>
        <div class="sk-line w-85"></div>
      </div>
      <div class="sk-row">
        <div class="sk-block sk-card"><div class="sk-line w-45"></div><div class="sk-line w-85"></div><div class="sk-line w-65"></div></div>
        <div class="sk-block sk-card"><div class="sk-line w-50"></div><div class="sk-line w-80"></div><div class="sk-line w-60"></div></div>
      </div>
    </div>

    <!-- 3. 任务蓝图主视图 -->
    <div v-else class="tk-result" data-testid="tasks-result">
      <!-- 门禁栏 -->
      <div class="gate-bar">
        <div class="gate-info">
          <span class="gate-badge" :class="confirmed ? 'confirmed' : (manual ? 'manual' : 'pending')" data-testid="tasks-gate-badge">
            {{ confirmed ? '✓ 任务已确认' : (manual ? '已手动调整 · 待确认' : '待确认执行蓝图') }}
          </span>
          <span class="gate-summary">{{ gateSummary }}</span>
        </div>
        <div class="gate-actions">
          <button type="button" class="btn-ghost" :disabled="S.analyzing" @click="setStage('codeDesign')">← 返回功能代码设计</button>
          <button type="button" class="btn-ghost" data-testid="tasks-copy-btn" @click="onCopyMarkdown">复制蓝图</button>
          <button type="button" class="btn-ghost" data-testid="tasks-export-btn" @click="onExportMarkdown">导出 .md</button>
          <button type="button" class="btn-ghost" :disabled="!canGenerate" @click="regenerate">↻ 重新拆分</button>
          <button
            type="button"
            class="btn-primary"
            data-testid="tasks-confirm-btn"
            :disabled="confirmed || S.analyzing || !canConfirmTasks || stageStaleness('tasks').status === 'stale'"
            :title="!canConfirmTasks ? '请先通过依赖与文件冲突检查再确认' : ''"
            @click="confirmAndAdvance('tasks')"
          >{{ confirmed ? '✓ 已确认' : '✓ 确认任务' }}</button>
        </div>
      </div>

      <!-- 工具栏 & 自然语言调整 -->
      <section class="card tk-toolbar">
        <div class="tk-toolbar-row">
          <div class="tk-toolbar-title">
            <h2>执行蓝图</h2>
            <div class="tk-stats">
              <span class="tk-stat">{{ plan.stats.total }} 个任务</span>
              <span class="tk-stat">{{ plan.stats.waves }} 个执行批次</span>
              <span class="tk-stat">关键路径 {{ plan.stats.criticalLen }} 步</span>
              <span class="tk-stat">{{ plan.stats.totalFiles }} 个文件</span>
              <span v-if="plan.stats.issueCount > 0" class="tk-stat err" data-testid="tasks-dep-issue-count">
                {{ plan.stats.issueCount }} 处依赖错误
              </span>
              <span v-else-if="plan.stats.conflictCount > 0" class="tk-stat warn" data-testid="tasks-conflict-count">
                {{ plan.stats.conflictCount }} 处文件冲突
              </span>
              <span v-else class="tk-stat ok">无并行冲突</span>
            </div>
          </div>
          <div ref="switchRef" class="tk-switch has-pill" role="tablist" aria-label="视图切换">
            <span class="tk-switch-pill" aria-hidden="true"></span>
            <button type="button" :class="{ active: viewMode === 'board' }" role="tab" :aria-selected="viewMode === 'board'" @click="viewMode = 'board'">执行看板</button>
            <button type="button" :class="{ active: viewMode === 'map' }" role="tab" :aria-selected="viewMode === 'map'" @click="viewMode = 'map'">依赖地图</button>
            <button type="button" :class="{ active: viewMode === 'list' }" role="tab" :aria-selected="viewMode === 'list'" @click="viewMode = 'list'">任务清单</button>
          </div>
        </div>
        <div class="tk-adjust-row">
          <input
            v-model="adjustText"
            class="tk-adjust-input"
            data-testid="tasks-adjust-input"
            placeholder="告诉 AI 如何调整拆分，例如：把数据库迁移与实体类拆成两个独立任务，或补充前端表单校验任务"
            aria-label="调整拆分指令"
            @keydown.enter="onAdjustEnter"
          >
          <button
            type="button"
            class="btn-primary"
            data-testid="tasks-adjust-btn"
            :disabled="!canGenerate || !adjustText.trim()"
            @click="onAdjust"
          >调整拆分</button>
        </div>
      </section>

      <!-- 静态冲突与依赖检查 -->
      <section v-if="plan.depIssues.length || plan.fileConflicts.length" class="tk-alerts" data-testid="tasks-alerts" role="alert">
        <div class="tk-alerts-head">
          <span>检测到 {{ plan.depIssues.length + plan.fileConflicts.length }} 项风险，建议在并行实现前处理</span>
        </div>
        <ul>
          <li v-for="(iss, idx) in plan.depIssues" :key="`dep-${idx}`">{{ iss.message }}</li>
          <li v-for="(c, idx) in plan.fileConflicts" :key="`fc-${idx}`">
            并行文件冲突：<code>{{ c.file }}</code> 同时出现在 {{ c.taskIds.join('、') }} 中（建议添加 <code>deps</code> 依赖顺序或拆分责任文件）
          </li>
        </ul>
      </section>

      <details class="tk-readiness card" data-testid="tasks-readiness" aria-label="执行前检查">
        <summary class="tk-readiness-head">
          <strong>执行前检查</strong>
          <span class="tk-readiness-badge" :class="canConfirmTasks ? 'ready' : 'blocked'">
            {{ !canConfirmTasks ? '需要处理风险' : readinessChecks.some(item => item.tone === 'warn') ? '有待补充项' : '全部通过' }}
          </span>
        </summary>
        <div class="tk-readiness-grid">
          <div v-for="item in readinessChecks" :key="item.key" class="tk-readiness-item" :class="item.tone">
            <span class="tk-readiness-icon">{{ item.tone === 'pass' ? '✓' : item.tone === 'warn' ? '!' : '×' }}</span>
            <div>
              <strong>{{ item.label }}</strong>
              <span>{{ item.detail }}</span>
            </div>
          </div>
        </div>
      </details>

      <!-- 依赖地图。使用分列布局表达执行顺序，避免自动连线造成交叉。 -->
      <section v-if="viewMode === 'map' && tasksData.tasks.length > 0" class="card tk-graph-card" data-testid="tasks-graph-section">
        <div class="tk-graph-head">
          <div>
            <h3>依赖地图</h3>
            <p class="tk-graph-subtitle">从左到右表示执行先后，同一列表示可以并行推进</p>
          </div>
          <div class="tk-graph-legend">
            <span class="tk-map-legend-item critical"><i></i>关键路径</span>
            <span class="tk-map-legend-item"><i></i>普通任务</span>
          </div>
        </div>
        <div class="tk-dependency-map" :style="{ '--wave-count': Math.max(plan.waves.length, 1) }">
          <section v-for="(wave, wi) in plan.waves" :key="`map-wave-${wi}`" class="tk-map-column" :data-wave="wi + 1">
            <header class="tk-map-column-head">
              <span>第 {{ wi + 1 }} 批</span>
              <small>{{ wave.length > 1 ? '可并行' : '串行' }}</small>
            </header>
            <div class="tk-map-column-body">
              <article
                v-for="t in wave"
                :key="`map-${t.id}`"
                class="tk-map-task"
                :class="{ critical: plan.criticalSet.has(t.id), conflict: !!plan.conflictFilesByTask[t.id]?.length }"
                :data-task-id="`map-${t.id}`"
              >
                <div class="tk-map-task-top">
                  <span class="task-id">{{ t.id }}</span>
                  <span v-if="plan.criticalSet.has(t.id)" class="tk-cp-badge">关键</span>
                </div>
                <strong>{{ t.title }}</strong>
                <div class="tk-map-links" v-if="t.deps.length || dependentsOf(t.id).length">
                  <span v-if="t.deps.length">← {{ t.deps.join('、') }}</span>
                  <span v-if="dependentsOf(t.id).length">→ {{ dependentsOf(t.id).join('、') }}</span>
                </div>
              </article>
            </div>
          </section>
        </div>
      </section>

      <div v-if="viewMode !== 'map'" class="tk-board-nav">
        <span class="tk-chain" :title="plan.criticalPath.join(' → ')">关键路径　{{ plan.criticalPath.join(' → ') }}</span>
        <template v-if="viewMode === 'board' && page.size < plan.waves.length">
          <span aria-live="polite">第 {{ page.first + 1 }}{{ page.size > 1 ? '–' + (page.first + page.size) : '' }} 批 / 共 {{ plan.waves.length }} 批</span>
          <button type="button" class="btn-ghost btn-sm" data-testid="wave-prev" :disabled="!page.first" @click="moveBoard(-1)">← 上一批</button>
          <button type="button" class="btn-ghost btn-sm" data-testid="wave-next" :disabled="page.first + page.size >= plan.waves.length" @click="moveBoard(1)">下一批 →</button>
        </template>
      </div>
      <div v-if="viewMode !== 'map'" ref="board" class="tk-waves" :class="viewMode" data-testid="tasks-waves"
           :style="{ '--wave-count': Math.max(1, plan.waves.length) }" @scroll.passive="measureBoard">
        <section v-for="(wave, wi) in plan.waves" :key="wi" class="tk-wave" :data-wave="wi + 1">
          <div class="tk-wave-head">
            <span class="tk-wave-title">第 {{ wi + 1 }} 批</span>
            <span class="tk-wave-badge" :class="{ serial: wave.length <= 1 }">
              {{ wave.length > 1 ? `${wave.length} 项并行` : '1 项任务' }}
            </span>
          </div>
          <div class="tk-wave-grid">
            <article
              v-for="t in wave"
              :key="t.id"
              class="tk-card"
              :class="{
                'is-critical': plan.criticalSet.has(t.id),
                'has-conflict': !!plan.conflictFilesByTask[t.id]?.length,
                'is-editing': editingId === t.id,
              }"
              :data-task-id="t.id"
            >
              <!-- 展示态 -->
              <template v-if="editingId !== t.id">
                <div class="tk-card-head">
                  <div class="tk-card-title-wrap">
                    <span class="task-id">{{ t.id }}</span>
                    <span v-if="plan.criticalSet.has(t.id)" class="tk-cp-badge">关键路径</span>
                  </div>
                  <div class="tk-card-ops">
                    <button type="button" class="tk-icon-btn" :data-testid="`task-edit-${t.id}`" @click.stop="startEdit(t)">编辑</button>
                    <button type="button" class="tk-icon-btn danger" :data-testid="`task-del-${t.id}`" @click.stop="onRemoveTask(t)">删除</button>
                  </div>
                </div>

                <strong class="tk-card-title">{{ t.title }}</strong>
                <div v-if="t.deps.length" class="tk-meta-row">
                  <span class="task-sub-label">前置任务</span>
                  <span v-for="d in t.deps" :key="d" class="task-dep">{{ d }}</span>
                </div>
                <p v-if="t.desc" class="tk-desc">{{ t.desc }}</p>
                <details v-if="t.files.length || t.apiIds.length || t.accept.length" class="tk-more" :open="viewMode === 'list'">
                  <summary>
                    <span v-if="t.files.length">{{ t.files.length }} 个文件</span>
                    <span v-if="t.apiIds.length">{{ t.apiIds.length }} 个接口</span>
                    <span v-if="t.accept.length">{{ t.accept.length }} 条验收标准</span>
                    <span v-if="plan.conflictFilesByTask[t.id]?.length" class="tk-risk">文件冲突</span>
                  </summary>
                  <div v-if="t.files.length" class="tk-files">
                    <code v-for="f in t.files" :key="f" class="tk-file-chip"
                      :class="{ conflict: isFileConflict(t.id, f) }" :title="f">{{ f }}</code>
                  </div>
                  <div v-if="t.apiIds.length" class="tk-meta-row">
                    <span v-for="a in t.apiIds" :key="a" class="task-api">{{ a }}</span>
                  </div>
                  <ul v-if="t.accept.length" class="tk-accept">
                    <li v-for="(ac, ai) in t.accept" :key="ai">{{ ac }}</li>
                  </ul>
                </details>
              </template>

              <!-- 内联编辑态 -->
              <div v-else class="tk-editor" data-testid="task-editor">
                <div class="tk-field">
                  <label>任务标题（{{ t.id }}）</label>
                  <input v-model="draft.title" class="tk-input" data-testid="task-edit-title" placeholder="简短描述任务目标">
                </div>
                <div class="tk-field">
                  <label>实现说明</label>
                  <textarea v-model="draft.desc" class="tk-textarea" placeholder="实现要点与技术约束"></textarea>
                </div>
                <div class="tk-field">
                  <label>负责文件（每行一个相对路径）</label>
                  <textarea v-model="draft.filesText" class="tk-textarea mono" data-testid="task-edit-files" placeholder="src/main/java/.../OrderService.java"></textarea>
                </div>
                <div v-if="otherTaskOptions(t.id).length" class="tk-field">
                  <label>前置依赖</label>
                  <div class="tk-dep-checks">
                    <label
                      v-for="opt in otherTaskOptions(t.id)"
                      :key="opt.id"
                      class="tk-dep-check"
                      :class="{ checked: draft.deps.includes(opt.id) }"
                    >
                      <input type="checkbox" :value="opt.id" v-model="draft.deps">
                      <span>{{ opt.id }} · {{ opt.title }}</span>
                    </label>
                  </div>
                </div>
                <div class="tk-field">
                  <label>验收标准（每行一条）</label>
                  <textarea v-model="draft.acceptText" class="tk-textarea" placeholder="可验证的验收条件"></textarea>
                </div>
                <div class="tk-editor-actions">
                  <button type="button" class="btn-ghost btn-sm" @click="cancelEdit">取消</button>
                  <button type="button" class="btn-primary btn-sm" data-testid="task-edit-save" @click="saveEdit(t.id)">保存</button>
                </div>
              </div>
            </article>
          </div>
        </section>
      </div>

      <!-- 底部操作 -->
      <div class="tk-add-bar">
        <button type="button" class="btn-ghost" data-testid="tasks-add-btn" @click="onAddTask">+ 新增任务</button>
        <span class="db-muted">导出蓝图可直接交给团队或作为后续代码实现阶段输入</span>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick } from 'vue';
import {
  S,
  activeSession,
  currentDbDesign,
  currentTasks,
  isDbDesignConfirmed, isCodeDesignConfirmed, currentCodeDesign, stageStaleness,
  setStage,
  runStage,
  cancelAnalysis,
  confirmAndAdvance,
  adjustTasks,
  addTask,
  updateTask,
  removeTask,
  copyText,
  saveTextFile,
  showToast,
} from '../../store.js';
import { isDiscussionComplete } from '../../session-key.js';
import { analyzeTaskPlan, normalizeTaskFilePath, tasksToMarkdown } from '../../tasks.js';
import { askConfirm } from '../../ui/confirm.js';
import { useDelayedBusy } from '../../ui/waiting.js';
import { useSlidingIndicator } from '../../ui/sliding-indicator.js';
import '../../styles/tasks.css';

const session = computed(() => activeSession());
const tasksData = computed(() => currentTasks());
const dbDesign = computed(() => currentDbDesign());
const dbTableCount = computed(() => Array.isArray(dbDesign.value?.tables) ? dbDesign.value.tables.length : 0);
const discussionOk = computed(() => isDiscussionComplete(session.value));
const dbOk = computed(() => isDbDesignConfirmed(session.value));
const codeDesign = computed(() => currentCodeDesign());
const codeDesignOk = computed(() => isCodeDesignConfirmed(session.value));
const confirmed = computed(() => !!session.value?.stages?.tasks?.confirmed);
const manual = computed(() => !!session.value?.stages?.tasks?.manual);
const generating = computed(() => S.analyzing && session.value?.runningStage === 'tasks' && !tasksData.value);
const showSkeleton = useDelayedBusy(() => generating.value, { delay: 220, minShow: 450 });
const canGenerate = computed(() => !S.analyzing && discussionOk.value && dbOk.value && !!codeDesign.value && codeDesignOk.value && !!S.config.root);

const plan = computed(() => analyzeTaskPlan(tasksData.value));
const canConfirmTasks = computed(() => plan.value.stats.total > 0 && plan.value.stats.issueCount === 0 && plan.value.stats.conflictCount === 0);
const readinessChecks = computed(() => {
  const tasks = tasksData.value?.tasks || [];
  const missingFiles = tasks.filter(t => !t.files?.length).length;
  const missingAccept = tasks.filter(t => !t.accept?.length).length;
  return [
    {
      key: 'deps',
      tone: plan.value.stats.issueCount ? 'fail' : 'pass',
      label: '依赖关系',
      detail: plan.value.stats.issueCount ? `${plan.value.stats.issueCount} 处依赖错误` : '依赖完整且无循环',
    },
    {
      key: 'files',
      tone: plan.value.stats.conflictCount ? 'fail' : missingFiles ? 'warn' : 'pass',
      label: '文件归属',
      detail: plan.value.stats.conflictCount ? `${plan.value.stats.conflictCount} 处并行文件冲突` : missingFiles ? `${missingFiles} 个任务还未填写负责文件` : '并行任务没有文件冲突',
    },
    {
      key: 'accept',
      tone: missingAccept ? 'warn' : 'pass',
      label: '验收标准',
      detail: missingAccept ? `${missingAccept} 个任务建议补充验收标准` : '每个任务都有可检查的验收标准',
    },
  ];
});

const viewMode = ref('board');
const switchRef = ref(null);
useSlidingIndicator(switchRef, 'button.active', () => [viewMode.value, !!tasksData.value]);
const board = ref(null);
const page = ref({ first: 0, size: 1 });
function measureBoard() {
  const el = board.value;
  if (!el || viewMode.value !== 'board' || !el.firstElementChild) return;
  const stride = el.firstElementChild.getBoundingClientRect().width + parseFloat(getComputedStyle(el).columnGap);
  const size = Math.max(1, Math.round(el.clientWidth / stride));
  const first = Math.min(Math.max(0, plan.value.waves.length - size), Math.round(el.scrollLeft / stride));
  page.value = { first, size };
}
watch([board, viewMode, () => plan.value.waves.length], ([el, mode], _, cleanup) => {
  if (!el || mode !== 'board') return;
  const observer = new ResizeObserver(measureBoard);
  observer.observe(el);
  cleanup(() => observer.disconnect());
  measureBoard();
}, { flush: 'post' });
function moveBoard(delta) {
  const el = board.value;
  const target = el.children[page.value.first + delta];
  if (target) el.scrollTo({ left: target.offsetLeft - el.firstElementChild.offsetLeft,
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}
const adjustText = ref('');
const editingId = ref('');
const draft = ref({ title: '', desc: '', filesText: '', deps: [], acceptText: '' });

const gateSummary = computed(() => {
  if (!tasksData.value) return '';
  const s = tasksData.value.summary?.trim();
  if (s) return s;
  return `共 ${plan.value.stats.total} 个任务 · ${plan.value.stats.waves} 个执行批次 · 关键路径 ${plan.value.stats.criticalLen} 步`;
});

function isFileConflict(taskId, file) {
  const list = plan.value.conflictFilesByTask[taskId];
  if (!list || !list.length) return false;
  return list.includes(normalizeTaskFilePath(file));
}

function otherTaskOptions(currentId) {
  return (tasksData.value?.tasks || []).filter(t => t.id !== currentId);
}

function dependentsOf(taskId) {
  const id = String(taskId || '');
  return (tasksData.value?.tasks || [])
    .filter(t => Array.isArray(t.deps) && t.deps.includes(id))
    .map(t => t.id);
}

function generate() {
  if (!canGenerate.value) return;
  return runStage('tasks');
}

async function regenerate() {
  if (!canGenerate.value) return;
  if (manual.value || confirmed.value) {
    const ok = await askConfirm({
      title: '重新拆分任务',
      message: '重新拆分将覆盖当前任务清单（含手动修改），继续？',
      confirmText: '确认重新拆分',
      danger: true,
    });
    if (!ok) return;
  }
  editingId.value = '';
  return runStage('tasks');
}

async function onAdjust() {
  if (S.analyzing) return;
  if (!canGenerate.value) return;
  const text = adjustText.value.trim();
  if (!text) return;
  const ok = await adjustTasks(text);
  if (ok && adjustText.value.trim() === text) adjustText.value = '';
}

function onAdjustEnter(e) {
  if (e.isComposing) return;
  onAdjust();
}

function startEdit(task) {
  editingId.value = task.id;
  nextTick(() => board.value?.querySelector('.tk-editor input')?.focus());
  draft.value = {
    title: task.title || '',
    desc: task.desc || '',
    filesText: (task.files || []).join('\n'),
    deps: [...(task.deps || [])],
    acceptText: (task.accept || []).join('\n'),
  };
}

function cancelEdit() {
  editingId.value = '';
}

function parseLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
}

function saveEdit(taskId) {
  const title = draft.value.title.trim();
  if (!title) {
    showToast('任务标题不能为空', 2200);
    return;
  }
  updateTask(taskId, {
    title,
    desc: draft.value.desc.trim(),
    files: parseLines(draft.value.filesText),
    deps: [...draft.value.deps],
    accept: parseLines(draft.value.acceptText),
  });
  editingId.value = '';
}

function onAddTask() {
  if (viewMode.value === 'map') viewMode.value = 'board';
  const ok = addTask({ title: '新任务', desc: '', files: [], deps: [], accept: [] });
  if (!ok) return;
  const list = tasksData.value?.tasks || [];
  const added = list[list.length - 1];
  if (added) startEdit(added);
}

async function onRemoveTask(task) {
  const ok = await askConfirm({
    title: '删除任务',
    message: `确定删除任务 ${task.id}「${task.title}」吗？相关前置依赖引用会自动清理。`,
    confirmText: '确认删除',
    danger: true,
  });
  if (!ok) return;
  if (editingId.value === task.id) editingId.value = '';
  removeTask(task.id);
}

async function onCopyMarkdown() {
  const md = tasksToMarkdown(tasksData.value, {
    requirementName: session.value?.name || '',
    confirmed: confirmed.value,
  });
  if (!md) return;
  await copyText(md, '已复制任务执行蓝图 Markdown');
}

async function onExportMarkdown() {
  const md = tasksToMarkdown(tasksData.value, {
    requirementName: session.value?.name || '',
    confirmed: confirmed.value,
  });
  if (!md) return;
  const slug = String(session.value?.name || 'tasks').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 48) || 'tasks';
  const ok = await saveTextFile({
    name: `${slug}-tasks.md`,
    content: md,
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (ok) showToast(`已导出 ${slug}-tasks.md`, 2400);
}

defineExpose({ regenerate });
</script>
