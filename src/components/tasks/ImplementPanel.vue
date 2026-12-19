<script setup>
import { computed } from 'vue';
import {
  activeSession, currentTasks, currentImplement, setStage, implementationBlockReason,
  startImplementation, implementationRun, implementing, cancelRun, cancelImplementationTask,
  stageStaleness, copyText,
} from '../../store.js';
import { buildTaskExecutionPlan } from '../../task-execution.js';
import '../../styles/implement.css';

const data = computed(() => currentImplement());
const running = computed(() => implementing());
const canceling = computed(() => implementationRun()?.status === 'canceling');
const stale = computed(() => stageStaleness('implement').status === 'stale');
const queue = computed(() => !stale.value && data.value?.queue);
const records = computed(() => new Map((queue.value?.tasks || []).map(t => [t.taskId, t])));
const plan = computed(() => buildTaskExecutionPlan(currentTasks(),
  queue.value?.tasks || (!stale.value && data.value?.results) || []));
const reason = computed(() => implementationBlockReason(activeSession()));
const finished = computed(() => plan.value.counts.total > 0 && plan.value.counts.total === plan.value.counts.done);
const resumable = computed(() => !!queue.value && !finished.value);
const labels = { running: '执行中', queued: '等待前置', ready: '可执行', blocked: '已阻塞',
  done: '已完成', failed: '失败', partial: '部分完成', canceled: '已取消' };

function status(task) {
  const source = records.value.get(task.id)?.status;
  return source === 'running' && !running.value ? 'canceled' : source === 'queued' ? task.status : source || task.status;
}
function outcome(id) {
  const record = records.value.get(id);
  return record?.result || (!stale.value && data.value?.results?.find(t => t.taskId === id));
}
function headline() {
  if (canceling.value) return '正在停止队列';
  if (running.value) return '正在执行任务';
  if (stale.value) return '任务蓝图已更新';
  if (finished.value) return '全部任务已完成';
  if (data.value?.error) return '执行已中断';
  return data.value ? '仍有任务未完成' : '准备执行';
}
</script>

<template>
  <div class="tab-implement" data-testid="implement-panel">
    <div v-if="!plan.stats.total" class="im-empty" data-testid="implement-empty-no-tasks">
      <h2>还没有可执行的任务</h2>
      <button class="btn-ghost" @click="setStage('tasks')">返回任务拆分</button>
    </div>
    <template v-else>
      <section class="im-hero card">
        <div class="im-hero-copy">
          <h2 aria-live="polite">{{ headline() }}</h2>
          <p>从 Git 已提交版本创建独立工作目录。同批任务可并行，前置任务全部成功后继续。改动保留在独立分支，供你审查。</p>
          <p v-if="stale">上次结果仅供参考，新计划将从 HEAD 重新开始。</p>
          <p v-if="reason || data?.error" class="im-error" role="alert">{{ reason || data.error }}</p>
        </div>
        <div class="im-hero-actions">
          <button v-if="running" class="btn-ghost" data-testid="implement-cancel-btn" :disabled="canceling"
            @click="cancelRun(implementationRun().requestId)">取消队列</button>
          <template v-else>
            <button class="btn-ghost" @click="setStage('tasks')">返回任务蓝图</button>
            <button v-if="resumable" class="btn-ghost" :disabled="!!reason" @click="startImplementation()">从头运行</button>
            <button class="btn-primary" data-testid="implement-start-btn" :disabled="!!reason"
              @click="startImplementation({ resume: resumable })">{{ resumable ? '继续未完成任务' : data ? '重新运行' : '开始实现' }}</button>
          </template>
        </div>
      </section>
      <section class="im-readiness card" data-testid="implement-readiness">
        <div class="im-section-head">
          <h3>执行进度　{{ plan.counts.done }} / {{ plan.counts.total }}</h3>
          <span class="im-count">{{ plan.stats.waves }} 个批次 · {{ plan.progressPercent }}%</span>
        </div>
        <progress class="im-meter" aria-label="执行进度" :max="plan.counts.total" :value="plan.counts.done"></progress>
        <div v-if="data?.queue?.workspace" class="im-workspace">
          <span>{{ stale ? '上次汇总分支' : '汇总分支' }}</span>
          <code>{{ data.queue.workspace.branch }}</code>
          <button class="btn-ghost btn-sm" @click="copyText(data.queue.workspace.worktreePath)">复制目录</button>
        </div>
        <p v-if="data?.summary && !running" class="im-count">{{ data.summary }}</p>
      </section>
      <section class="im-queue" data-testid="implement-queue">
        <div v-for="(wave, wi) in plan.waves" :key="wi" class="im-wave" :data-wave="wi + 1">
          <div class="im-wave-head">
            <strong>第 {{ wi + 1 }} 批</strong>
            <span class="im-wave-state">{{ wave.filter(t => t.status === 'done').length }} / {{ wave.length }} 已完成</span>
          </div>
          <div class="im-task-grid">
            <article v-for="task in wave" :key="task.id" class="im-task-card" :data-task-id="task.id"
              :class="{ critical: plan.criticalSet.has(task.id) }" :data-status="status(task)">
              <div class="im-task-card-head">
                <span class="task-id">{{ task.id }}</span>
                <span class="im-status" :class="status(task)">{{ labels[status(task)] }}</span>
              </div>
              <h4>{{ task.title }}</h4>
              <p v-if="task.desc">{{ task.desc }}</p>
              <div class="im-task-meta">
                <span v-if="task.deps.length">前置 {{ task.deps.join('、') }}</span>
                <span v-if="plan.criticalSet.has(task.id)" class="critical-text">关键路径</span>
                <span v-if="records.get(task.id)?.attempt">第 {{ records.get(task.id).attempt }} 次</span>
              </div>
              <p v-if="records.get(task.id)?.error || outcome(task.id)?.notes"
                :class="{ 'im-error': records.get(task.id)?.error }">{{ records.get(task.id)?.error || outcome(task.id)?.notes }}</p>
              <details>
                <summary>负责文件 {{ task.files.length }} · 验收标准 {{ task.accept.length }}</summary>
                <div class="im-files"><code v-for="f in task.files" :key="f">{{ f }}</code></div>
                <p v-for="item in task.accept" :key="item">{{ item }}</p>
                <p v-if="records.get(task.id)?.runId">运行 ID　{{ records.get(task.id).runId }}</p>
                <p v-if="outcome(task.id)?.worktreePath">任务目录　{{ outcome(task.id).worktreePath }}</p>
                <p v-if="outcome(task.id)?.filesChanged?.length">变更文件　{{ outcome(task.id).filesChanged.join('、') }}</p>
              </details>
              <button v-if="running && !canceling && ['running','ready','queued'].includes(status(task)) && queue"
                class="btn-ghost btn-sm" :data-testid="'cancel-' + task.id" @click="cancelImplementationTask(task.id)">取消任务</button>
              <button v-if="!running && resumable && ['failed','partial','canceled'].includes(status(task))"
                class="btn-ghost btn-sm" :disabled="!!reason" :data-testid="'retry-' + task.id"
                @click="startImplementation({ retryTaskId: task.id })">重试并继续后续任务</button>
            </article>
          </div>
        </div>
      </section>
      <section v-if="data?.nextSteps?.length && !stale" class="im-next card">
        <strong>后续验证</strong>
        <ul><li v-for="step in data.nextSteps" :key="step">{{ step }}</li></ul>
      </section>
    </template>
  </div>
</template>
