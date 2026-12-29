<script setup>
import { computed, ref, watch } from 'vue';
import TaskActivity from './TaskActivity.vue';
import DeliveryPanel from './DeliveryPanel.vue';
import VerificationPanel from './VerificationPanel.vue';
import TaskDiff from './TaskDiff.vue';
import TaskDiagnosis from './TaskDiagnosis.vue';
import {
  activeSession, currentTasks, currentImplement, setStage, implementationBlockReason,
  startImplementation, implementationRun, implementing, cancelRun, cancelImplementationTask,
  stageStaleness, copyText, canReconfirmImplementation, reconfirmImplementation,
} from '../../store.js';
import { buildTaskExecutionPlan } from '../../task-execution.js';
import { askConfirm } from '../../ui/confirm.js';
import { useSlidingIndicator } from '../../ui/sliding-indicator.js';
import '../../styles/implement.css';

const data = computed(() => currentImplement());
const review = ref(null);
const recovery = ref(null);
function openDiagnosisRecovery(task, { files = [], notes = '' } = {}) {
  recovery.value = { id:task.id, files:files.join('\n'), notes, check:'maven' };
}
async function installDependencies(task, check) {
  if (!['build','test','maven'].includes(check)) return;
  const ok = await askConfirm({
    title: '安装依赖并验证',
    message: '确认在可信项目中安装依赖并执行所选验证命令？已有改动时，验证成功后将采纳改动。没有改动时由 AI 重试。后续任务可能产生模型费用。',
    confirmText: '确认执行',
  });
  if (!ok) return;
  startImplementation({retryTaskId:task.id,recovery:{mode:'install',check,extraFiles:[],notes:''}});
}
function locateTask(id) {
  const card = [...document.querySelectorAll('[data-task-id]')].find(element => element.dataset.taskId === id);
  card?.scrollIntoView({ behavior:'smooth', block:'center' });
  card?.focus({ preventScroll:true });
}
async function recover(task,mode) {
  const {files,notes,check} = recovery.value;
  const extraFiles = files.split('\n').map(f=>f.trim().replaceAll('\\','/')).filter(Boolean);
  if (extraFiles.some(f=>/[:*?]/.test(f) || f.split('/').some(x=>['','.','..','.git','.mailuo-worktrees'].includes(x.toLowerCase())))) {
    recovery.value.error='请填写项目内的相对文件路径，每行一个。';
    return;
  }
  const action = mode==='adopt' ? '请确认已完成其他人工验收。将执行所选项目命令，成功后采纳改动' : '将补充说明与上次失败摘要交给 AI 继续修改';
  const ok = await askConfirm({
    title: mode === 'adopt' ? '验证并采纳改动' : '继续修复任务',
    message: [action+'，并继续后续任务。',...extraFiles.map(f=>'批准追加文件 '+f),'仅对可信项目执行，后续任务可能产生模型费用。'].join('\n'),
    confirmText: '确认继续',
  });
  if (!ok) return;
  recovery.value=null;
  startImplementation({retryTaskId:task.id,recovery:{mode,extraFiles,notes,check}});
}
const tab = ref('work');
const tabsRef = ref(null);
const query = ref('');
const verifying = ref(false);
const running = computed(() => implementing());
const now = ref(Date.now());
watch(running, (active, _, cleanup) => {
  if (!active) return;
  now.value = Date.now();
  const timer = setInterval(() => { now.value = Date.now(); }, 1000);
  cleanup(() => clearInterval(timer));
}, { immediate: true });
const canceling = computed(() => implementationRun()?.status === 'canceling');
const stale = computed(() => stageStaleness('implement').status === 'stale');
const canReconfirm = computed(() => stale.value && canReconfirmImplementation());
async function confirmExistingResult() {
  const ok = await askConfirm({
    title: '沿用现有实现结果',
    message: '请确认已核对需求与表设计的变更，现有实现仍满足全部验收条件。沿用结果不会重新执行任务或测试。',
    confirmText: '确认沿用',
  });
  if (ok) {
    reconfirmImplementation();
  }
}
const queue = computed(() => !stale.value && data.value?.queue);
const records = computed(() => new Map((queue.value?.tasks || []).map(t => [t.taskId, t])));
const plan = computed(() => buildTaskExecutionPlan(currentTasks(),
  queue.value?.tasks || (!stale.value && data.value?.results) || []));
const ready = computed(() => !!queue.value?.workspace && !running.value && plan.value.counts.done > 0);
function hasPending(file) {
  return file.assessment?.findings.some(item=>!item.ignored &&
    !(item.side==='new' && file.fix?.line===item.line && file.fix.title===item.title));
}
watch(()=>queue.value?.runId,()=>{ query.value=''; });
const groups = computed(() => plan.value.waves.flat().map(task => ({
  task, record:records.value.get(task.id),
  files:(outcome(task.id)?.review?.files || []).map((file,index)=>({file,index})),
})).filter(group=>group.files.length));
const filtered = computed(()=>{
  const term = query.value.trim().toLowerCase();
  return groups.value.map(group=>({...group, files:group.files.filter(({file})=>
    [group.task.id,group.task.title,file.name].join(' ').toLowerCase().includes(term))}))
    .filter(group=>group.files.length);
});
const tabs = computed(()=>[
  ['work','执行工作台',plan.value.counts.done+' / '+plan.value.counts.total],
  ['review','代码审查',groups.value.reduce((count,g)=>count+g.files.length,0)],
  ['verify','验证中心',verifying.value ? '运行中' : ''],
  ['delivery','交付中心',queue.value?.delivery ? '已交付' : ''],
]);
function selectTab(id) {
  tab.value = id;
}
function moveTab(e,index) {
  const n = tabs.value.length;
  const target = {ArrowLeft:(index+n-1)%n,ArrowRight:(index+1)%n,Home:0,End:n-1}[e.key];
  if (target == null) return;
  e.preventDefault();
  selectTab(tabs.value[target][0]);
  e.currentTarget.parentElement.children[target].focus();
}
watch(()=>activeSession()?.id,()=>{
  tab.value='work';
  query.value='';
  review.value=null;
});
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
  if (canReconfirm.value) return '需求或表设计已更新';
  if (stale.value) return '任务蓝图已更新';
  if (finished.value) return '全部任务已完成';
  if (data.value?.error) return '执行已中断';
  return data.value ? '仍有任务未完成' : '准备执行';
}
useSlidingIndicator(tabsRef, '[aria-selected="true"]', () => [tab.value, tabs.value.length, plan.value.counts.done]);
</script>

<template>
  <div class="tab-implement" data-testid="implement-panel">
    <div v-if="!plan.stats.total" class="im-empty" data-testid="implement-empty-no-tasks">
      <h2>还没有可执行的任务</h2>
      <button class="btn-ghost" @click="setStage('tasks')">返回任务拆分</button>
    </div>
    <template v-else>
      <div ref="tabsRef" class="im-tabs" role="tablist" aria-label="功能实现视图">
        <button v-for="([id,title,badge],index) in tabs" :key="id" role="tab" :id="'im-tab-'+id"
          :data-testid="'im-tab-'+id" :aria-selected="tab===id" :aria-controls="'im-view-'+id"
          :tabindex="tab===id ? 0 : -1" @keydown="moveTab($event,index)" @click="selectTab(id)">
          {{ title }} <span v-if="badge">{{ badge }}</span>
        </button>
        <span class="im-tabs-indicator" aria-hidden="true"></span>
      </div>
      <div v-show="tab==='work'" class="im-view" id="im-view-work" role="tabpanel" aria-labelledby="im-tab-work">
        <section class="im-hero card">
          <div class="im-hero-copy">
            <h2 aria-live="polite">{{ headline() }}</h2>
            <p>从 Git 已提交版本创建独立工作目录。同批任务可并行，前置任务全部成功后继续。改动保留在独立分支，供你审查。</p>
            <p v-if="canReconfirm">任务蓝图未变，上一轮已全部完成。核对变更后可沿用上次结果。</p>
            <p v-else-if="stale">上次结果仅供参考，新计划将从 HEAD 重新开始。</p>
            <p v-if="reason || data?.error" class="im-error" role="alert">{{ reason || data.error }}</p>
          </div>
          <div class="im-hero-actions">
            <button v-if="running" class="btn-ghost" data-testid="implement-cancel-btn" :disabled="canceling"
              @click="cancelRun(implementationRun().requestId)">取消队列</button>
            <template v-else>
              <button class="btn-ghost" @click="setStage('tasks')">返回任务蓝图</button>
              <button v-if="canReconfirm" class="btn-ghost" data-testid="implement-reconfirm" :disabled="verifying" @click="confirmExistingResult">核对后沿用结果</button>
              <button v-if="resumable" class="btn-ghost" :disabled="!!reason || verifying" @click="startImplementation()">从头运行</button>
              <button class="btn-primary" data-testid="implement-start-btn" :disabled="!!reason || verifying"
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
              <article v-for="task in wave" :key="task.id" class="im-task-card" :data-task-id="task.id" tabindex="-1"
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
                <TaskActivity v-if="records.get(task.id)?.startedAt || records.get(task.id)?.history?.length"
                  :task="records.get(task.id)" :now="now" :live="status(task) === 'running'" />
                <p v-if="!['failed','partial','blocked'].includes(status(task)) && (records.get(task.id)?.error || outcome(task.id)?.notes)"
                  :class="{ 'im-error': records.get(task.id)?.error }">{{ records.get(task.id)?.error || outcome(task.id)?.notes }}</p>
                <TaskDiagnosis :task="task" :status="status(task)" :record="records.get(task.id)"
                  :result="outcome(task.id)" :status-by-id="plan.statusById" :disabled="running || !!reason || verifying || !resumable" :navigation-disabled="running || verifying"
                  :can-recover="resumable && ['failed','partial'].includes(status(task)) && !!outcome(task.id)?.worktreePath"
                  @recover="openDiagnosisRecovery(task, $event)" @retry="startImplementation({ retryTaskId: task.id })"
                  @discuss="setStage('discuss')" @locate="locateTask" @install="installDependencies(task, $event)" />
                <button v-if="outcome(task.id)?.review?.files?.length" class="btn-ghost btn-sm" :data-testid="'im-files-'+task.id"
                  @click="query=task.id+' '+task.title; selectTab('review')">
                  查看 {{ outcome(task.id).review.files.length }} 个变更文件 ›
                </button>
                <details>
                  <summary>负责文件 {{ task.files.length }} · 验收标准 {{ task.accept.length }}</summary>
                  <div class="im-files"><code v-for="f in task.files" :key="f">{{ f }}</code></div>
                  <p v-for="item in task.accept" :key="item">{{ item }}</p>
                  <p v-if="records.get(task.id)?.runId">运行 ID　{{ records.get(task.id).runId }}</p>
                  <p v-if="outcome(task.id)?.worktreePath">任务目录　{{ outcome(task.id).worktreePath }}</p>
                  <p v-if="!outcome(task.id)?.review && outcome(task.id)?.filesChanged?.length">历史记录无对比快照　{{ outcome(task.id).filesChanged.join('、') }}</p>
                </details>
                <button v-if="running && !canceling && ['running','ready','queued'].includes(status(task)) && queue"
                  class="btn-ghost btn-sm" :data-testid="'cancel-' + task.id" @click="cancelImplementationTask(task.id)">取消任务</button>
                <template v-if="!running && resumable && ['failed','partial'].includes(status(task)) && outcome(task.id)?.worktreePath">
                  <button class="btn-ghost btn-sm" :data-testid="'recover-'+task.id" :disabled="!!reason || verifying"
                    @click="recovery=recovery?.id===task.id ? null : {id:task.id,files:'',notes:'',check:'maven'}">人工介入</button>
                  <div v-if="recovery?.id===task.id" class="im-recovery">
                    <p>先在原任务目录修复。验证并采纳会将已批准的变更带入新目录，命令成功后继续后续任务。人工验收需自行确认。</p>
                    <button class="btn-ghost btn-sm" @click="copyText(outcome(task.id).worktreePath)">复制原任务目录</button>
                    <textarea v-model="recovery.files" aria-label="批准追加文件" placeholder="批准追加文件（相对路径，每行一个，可留空）" />
                    <p v-if="recovery.error" class="im-error">{{ recovery.error }}</p>
                    <label v-for="(label,key) in {maven:'mvn verify',build:'npm run build',test:'npm test'}" :key="key">
                      <input type="radio" v-model="recovery.check" :value="key" /> {{ label }}
                    </label>
                    <button class="btn-primary btn-sm" :disabled="verifying || !!reason" @click="recover(task,'adopt')">验证并采纳</button>
                    <textarea v-model="recovery.notes" maxlength="4000" aria-label="AI 补充说明" placeholder="补充给 AI 的修复说明" />
                    <button class="btn-ghost btn-sm" :disabled="verifying || !!reason" @click="recover(task,'retry')">保留改动让 AI 接续（不自动运行命令）</button>
                  </div>
                </template>
                <button v-if="!running && resumable && ['failed','partial','canceled'].includes(status(task))"
                  class="btn-ghost btn-sm" :disabled="!!reason || verifying" :data-testid="'retry-' + task.id"
                  @click="startImplementation({ retryTaskId: task.id })">重试并继续后续任务</button>
              </article>
            </div>
          </div>
        </section>
      </div>
      <div v-show="tab==='review'" class="im-view" id="im-view-review" role="tabpanel" aria-labelledby="im-tab-review">
        <div class="im-section-head im-search">
          <h3>变更文件 · {{ filtered.length }} 项任务</h3>
          <input v-model="query" data-testid="im-search" type="search" placeholder="搜索任务、文件名或路径" aria-label="搜索变更文件" />
        </div>
        <p v-if="verifying" class="im-count">验证进行中，结束后可打开文件审查。</p>
        <section v-for="{task,record,files} in filtered" :key="task.id" class="im-review-group card">
          <div class="im-section-head">
            <strong>{{ task.id }}　{{ task.title }}</strong>
            <small>{{ record.status==='done' ? '已汇总' : '未汇总' }} · {{ files.length }} 个文件</small>
          </div>
          <button v-for="{file,index} in files" :key="file.key" :data-testid="'review-'+task.id+'-'+index"
            :disabled="verifying" @click="review={record,title:task.title,initial:index}">
            <span :class="file.kind">{{ {added:'新增',deleted:'删除',modified:'修改'}[file.kind] }}</span>
            <code>{{ file.name }}</code>
            <small v-if="file.outside" class="deleted">越界</small>
            <small v-else-if="hasPending(file)" class="deleted">待核对</small>
            <small v-else-if="file.fix" class="added">已应用修复</small>
            <small v-else>{{ file.assessment ? '已审查' : '查看差异' }}</small> ›
          </button>
        </section>
        <div v-if="!filtered.length" class="im-empty">
          <h2>{{ groups.length ? '没有匹配的变更文件' : '暂无可审查的文件快照' }}</h2>
          <button v-if="query" class="btn-ghost" @click="query=''">清空搜索</button>
          <button v-else class="btn-ghost" @click="selectTab('work')">返回执行工作台</button>
        </div>
      </div>
      <div v-for="id in ['verify','delivery']" v-show="tab===id" :key="id" class="im-view"
        :id="'im-view-'+id" role="tabpanel" :aria-labelledby="'im-tab-'+id">
        <div v-if="!ready" class="im-empty">
          <h2>{{ running ? '等待任务队列结束' : '尚无可用的汇总分支' }}</h2>
          <p>队列结束且至少一项任务已汇总后，即可验证和交付。</p>
          <button class="btn-ghost" @click="selectTab('work')">返回执行工作台</button>
        </div>
        <VerificationPanel v-else-if="id==='verify'" :key="queue.runId" :active="tab===id"
          :queue="queue" :tasks="currentTasks().tasks" @busy="verifying=$event" />
        <DeliveryPanel v-else :key="'delivery-'+queue.runId" :active="tab===id" :queue="queue" :disabled="verifying || !!review" />
      <section v-if="id==='verify' && data?.nextSteps?.length && !stale" class="im-next card">
        <strong>后续验证</strong>
        <ul><li v-for="step in data.nextSteps" :key="step">{{ step }}</li></ul>
      </section>
      </div>
    </template>
    <TaskDiff v-if="review" v-bind="review" @close="review = null" />
  </div>
</template>

<style scoped>
.im-recovery {
  display: grid; gap: 8px; min-width: 0; padding: 11px 12px;
  background: var(--surface-subtle); border: 1px solid var(--border-hairline);
  border-radius: var(--radius-control); font-size: 12.5px;
}
.im-recovery textarea {
  width: 100%; min-width: 0; resize: vertical; padding: 8px 10px;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  color: var(--text-primary); background: var(--bg-main);
  font: 12px/1.55 var(--font-mono);
}
.im-recovery textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 2.5px var(--focus-ring); }
.im-recovery input { accent-color: var(--accent); }
.tab-implement { overflow: hidden; padding-top: 0; padding-bottom: 0; }
.im-tabs { position: relative; display: flex; flex: none; gap: clamp(14px, 2.5vw, 36px); overflow-x: auto; border-bottom: 1px solid var(--border-soft); }
.im-tabs button {
  position: relative; display: flex; align-items: center; gap: 7px; padding: 13px 2px 11px;
  background: none; color: var(--text-secondary); border: 0; cursor: pointer;
  font-size: 13px; font-weight: 550; white-space: nowrap; transition: color var(--dur-fast) var(--ease-out);
}
.im-tabs button:focus-visible { outline-offset: -3px; border-radius: var(--radius-sm); }
.im-tabs button:hover { color: var(--text-primary); }
.im-tabs button[aria-selected=true] { color: var(--text-primary); font-weight: 600; }
.im-tabs span {
  background: var(--surface-muted); border-radius: var(--radius-xs); padding: 1px 6px;
  font-size: 11px; font-variant-numeric: tabular-nums; color: var(--text-secondary);
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.im-tabs [aria-selected=true] span { background: var(--accent-soft); color: var(--accent-dark); }
.im-tabs .im-tabs-indicator {
  position: absolute; left: 0; bottom: 0; height: 2px; padding: 0; border-radius: 2px 2px 0 0;
  background: var(--accent); pointer-events: none;
  width: var(--ind-w, 0px); opacity: var(--ind-o, 0);
  transform: translateX(var(--ind-x, 0px));
  transition: transform var(--dur-base) var(--ease-spring), width var(--dur-base) var(--ease-spring), opacity var(--dur-fast);
}
.im-view { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 14px; padding: 12px 2px 28px; }
.im-view > * { flex: none; }
.im-search { flex-wrap: wrap; }
.im-search input {
  width: min(320px, 100%); color: var(--text-primary); background: var(--bg-main);
  padding: 7px 11px; border: 1px solid var(--border); border-radius: var(--radius-control); font-size: 12.5px;
  transition: border-color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out);
}
.im-search input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 2.5px var(--focus-ring); }
.im-review-group { padding: 0 16px; font-size: 13px; box-shadow: none; }
.im-review-group .im-section-head { padding: 13px 0; overflow-wrap: anywhere; }
.im-review-group small { color: var(--text-tertiary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.im-review-group button {
  width: 100%; display: flex; gap: 12px; align-items: center; text-align: left;
  padding: 10px 6px; border: 0; border-top: 1px solid var(--border-soft);
  color: inherit; background: none; cursor: pointer; border-radius: var(--radius-sm);
  transition: background var(--dur-fast) var(--ease-out);
}
.im-review-group button:hover { background: var(--bg-hover); }
.im-review-group code { flex: 1; min-width: 0; overflow-wrap: anywhere; font-family: var(--font-mono); font-size: 12px; }
.im-review-group .added { color: var(--green); }
.im-review-group .deleted { color: var(--red); }
.im-review-group .modified { color: var(--blue); }
</style>
