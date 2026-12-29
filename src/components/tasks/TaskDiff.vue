<script setup>
import { computed, onMounted, onBeforeUnmount, ref, shallowRef, watch, nextTick } from 'vue';
import { activeSession, persistSessions } from '../../store.js';
import { parseTaskDiff } from '../../task-diff.js';

const props = defineProps({ record: Object, title: String, initial: Number });
const emit = defineEmits(['close']);
const dialog = ref(null);
const selected = ref(props.initial);
const files = props.record.result.review.files;
const kinds = { added: '新增', modified: '修改', deleted: '删除' };
const file = computed(() => files[selected.value]);
const sideBySide = ref(window.innerWidth >= 1100);
const diff = shallowRef(null);
const message = ref('');
const session = activeSession();
const sessionId = session.id;
const state = computed(() => session.stages.implement.data);
const report = computed(() => file.value.assessment);
const draft = ref(null);
const writing = ref(false);
const fixing = ref(false);
const change = computed(() => draft.value?.preview || file.value.fix);
const busy = ref('');
const reviewError = ref('');
const focus = ref(null);
const ignored = ref(false);
const visible = computed(() => report.value?.findings.filter(f => ignored.value || !f.ignored) || []);
const reviewable = computed(() => !state.value?.pending && !message.value && diff.value &&
  !file.value.outside && session.discussion?.confirmed && window.api?.reviewTask);
function cancel() {
  if (!busy.value) return;
  const id = busy.value;
  busy.value = '';
  window.api.cancelReview(id).catch(() => {});
}
onBeforeUnmount(cancel);
watch(selected, () => {
  cancel();
  draft.value = null;
  reviewError.value = '';
  focus.value = null;
  ignored.value = false;
});
function locate(item) {
  focus.value = item;
  nextTick(() => dialog.value?.querySelector('.cell.marked')?.scrollIntoView({block:'center'}));
}
watch(sideBySide, () => { if (focus.value) locate(focus.value); });
function matches(cell) {
  const item = focus.value;
  return item && (item.side === 'old' ? cell?.sign === '-' && cell.old === item.line
    : cell?.sign === '+' && cell.next === item.line);
}
function toggle(item) {
  item.ignored = !item.ignored;
  if (item.ignored && focus.value === item) focus.value = null;
  persistSessions(true);
}
async function commitFix(action) {
  if (writing.value) return;
  writing.value = true;
  reviewError.value = '';
  try {
    await persistSessions(true);
    const result = await window.api.changeFix({ sessionId,runId:props.record.runId,
      fileIndex:selected.value,action,token:draft.value?.token });
    if (result.error) reviewError.value = result.error;
    else {
      file.value.fix = result.fix;
      delete state.value.queue.verification;
      await persistSessions(true);
    }
    draft.value = null;
  } catch {
    reviewError.value = '操作未能确认，请检查计划目录。';
  } finally {
    writing.value = false;
  }
}
async function review(item = null) {
  if (!reviewable.value || busy.value) return;
  const requestId = crypto.randomUUID();
  const fileIndex = selected.value;
  const target = file.value;
  fixing.value = !!item;
  busy.value = requestId;
  reviewError.value = '';
  try {
    await saved;
    if (item) await persistSessions(true);
    if (busy.value !== requestId) return;
    const response = await window.api.reviewTask({sessionId,runId:props.record.runId,fileIndex,requestId,fixIndex:item ? report.value.findings.indexOf(item) : undefined});
    if (busy.value !== requestId || target !== file.value) return;
    if (response.error) { reviewError.value = response.error; return; }
    if (item) { draft.value = response; return; }
    const prior = target.assessment?.findings || [];
    for (const f of response.findings) {
      f.ignored = prior.some(p => p.ignored && p.side === f.side && p.line === f.line && p.quote === f.quote && p.title === f.title);
    }
    target.assessment = response;
    ignored.value = false;
    focus.value = null;
    if (visible.value.length) locate(visible.value[0]);
    persistSessions(true);
  } catch {
    if (busy.value === requestId) reviewError.value = '审查请求失败，请重试。';
  } finally {
    if (busy.value === requestId) busy.value = '';
  }
}
const saved = persistSessions(true);
onMounted(() => dialog.value.showModal());
watch(selected, async (fileIndex, _, cleanup) => {
  let expired = false;
  cleanup(() => { expired = true; });
  diff.value = null;
  message.value = '正在加载变更…';
  try {
    await saved;
    const result = await window.api.taskDiff({ sessionId, runId: props.record.runId, fileIndex });
    if (expired) return;
    if (result.error) message.value = result.error;
    else if (result.binary) message.value = '二进制文件或非 UTF-8 文本，无法显示行对比。';
    else if (result.large) message.value = '差异超过 512 KiB 或 4,000 行，请在任务目录中查看。';
    else {
      diff.value = parseTaskDiff(result.patch);
      message.value = diff.value.inline.length ? '' : '文件属性变更或空文件，无文本行差异。';
    }
  } catch {
    if (!expired) message.value = '无法读取变更，请确认应用和后台服务已更新。';
  }
}, { immediate: true });
</script>

<template>
  <dialog ref="dialog" class="review" aria-labelledby="review-title" data-testid="task-diff" @cancel="writing && $event.preventDefault()" @close="emit('close')">
    <header>
      <div>
        <small>{{ record.taskId }}　·　{{ record.status === 'done' ? '已汇总' : '未汇总' }}　·　任务快照</small>
        <h2 id="review-title">{{ title }}</h2>
      </div>
      <button v-if="busy" class="btn-ghost" data-testid="review-cancel" @click="cancel">{{ fixing ? '取消生成' : '取消审查' }}</button>
      <button v-else-if="reviewable && !change" class="btn-primary" data-testid="review-start" @click="review()">
        {{ report ? '重新审查' : 'AI 审查此文件' }}
      </button>
      <button class="btn-ghost" :disabled="writing" data-testid="diff-close" @click="dialog.close()">关闭</button>
    </header>
    <div class="workspace">
      <nav aria-label="变更文件">
        <strong>变更文件　{{ files.length }}</strong>
        <button v-for="(item,i) in files" :key="item.key" :aria-pressed="i === selected"
          :disabled="writing" :title="item.key" :data-testid="'diff-file-' + i" @click="selected = i">
          <span :class="item.kind">{{ kinds[item.kind] }}</span>
          <code>{{ item.name.split('/').at(-1) }}<small v-if="item.name.includes('/')">{{ item.name.slice(0, item.name.lastIndexOf('/')) }}</small></code>
          <b v-if="item.outside">越界</b>
          <span v-else-if="item.fix" class="added">已应用</span>
          <b v-else-if="item.assessment?.findings.some(f => !f.ignored)" title="有待处理意见">●</b>
        </button>
      </nav>
      <section>
        <div class="tools">
          <code :title="file.key">{{ file.name }}</code>
          <span v-if="diff"><b class="added">+{{ diff.added }}</b>　<b class="deleted">−{{ diff.removed }}</b></span>
          <div class="tk-switch">
            <button :class="{active: sideBySide}" :aria-pressed="sideBySide" @click="sideBySide = true">左右对比</button>
            <button :class="{active: !sideBySide}" :aria-pressed="!sideBySide" data-testid="diff-inline" @click="sideBySide = false">行内对比</button>
          </div>
        </div>
        <p v-if="file.outside" class="warning" role="alert">此文件超出任务负责范围，改动未汇入计划分支。仅供人工查看。</p>
        <p v-else-if="busy" role="status">{{ fixing ? 'Pi 正在生成单行补丁，尚未写入…' : 'Pi 正在逐项核对需求与代码变更…' }}</p>
        <p v-else-if="reviewError" class="warning" role="alert">{{ reviewError }}</p>
        <p v-else-if="reviewable && !report" class="scope">点击审查后，Pi 将收到需求正文、任务说明与当前文件差异。仅生成意见，不修改代码。</p>
        <p v-if="message" role="status">{{ message }}</p>
        <div v-else :key="selected" class="patch" tabindex="0" aria-label="代码差异">
          <div v-if="sideBySide" class="headings"><span>修改前</span><span>修改后</span></div>
          <template v-for="(row,i) in (sideBySide ? diff.split : diff.inline)" :key="i">
            <div v-if="row.header" class="hunk">{{ row.header }}</div>
            <div v-else class="line" :class="{paired:sideBySide}">
              <div v-for="(cell,j) in (sideBySide ? [row.left,row.right] : [row])" :key="j"
                class="cell" :class="{empty: !cell, add:cell?.sign === '+', del:cell?.sign === '-', marked:matches(cell)}">
                <template v-if="cell">
                  <em v-if="!sideBySide || !j">{{ cell.old }}</em>
                  <em v-if="!sideBySide || j">{{ cell.next }}</em>
                  <i>{{ cell.sign }}</i>
                  <code>{{ cell.text }}<small v-if="cell.noNewline">　末尾无换行</small></code>
                </template>
              </div>
            </div>
          </template>
        </div>
        <aside v-if="change && !message" class="fix" data-testid="fix-panel">
          <div class="summary">
            <strong>{{ draft ? '修复预览' : '已应用到计划目录' }} · L{{ change.line }}　{{ change.title }}</strong>
            <button v-if="draft" class="btn-ghost btn-sm" :disabled="writing" data-testid="fix-discard" @click="draft = null">放弃</button>
            <button v-if="draft" class="btn-primary btn-sm" :disabled="writing" data-testid="fix-apply" @click="commitFix('apply')">确认应用</button>
            <button v-else class="btn-ghost btn-sm" :disabled="writing" data-testid="fix-undo" @click="commitFix('undo')">撤销修复</button>
          </div>
          <code class="del">− {{ change.before }}</code>
          <code class="add">+ {{ change.after }}</code>
          <p>上方为原任务快照。修复只写入 {{ state.queue.workspace.branch }} 工作目录，未提交。重试任务不会继承未提交的修改。</p>
        </aside>
        <aside v-else-if="report && !message" data-testid="review-report">
          <div class="summary">
            <strong>需求一致性 · {{ report.findings.filter(f => !f.ignored).length }} 项待核对</strong>
            <small>{{ new Date(report.at).toLocaleString('zh-CN') }} · 仅限本文件差异</small>
            <button v-if="report.findings.some(f => f.ignored)" class="btn-ghost btn-sm" data-testid="review-ignored" @click="ignored = !ignored">{{ ignored ? '隐藏已忽略' : '显示已忽略' }}</button>
          </div>
          <p v-if="!report.findings.length">本次差异中未发现明确偏差。仍需运行验收测试。</p>
          <p v-else-if="!visible.length">当前意见均已忽略，可随时恢复。</p>
          <article v-for="item in visible" :key="report.findings.indexOf(item)" :class="{chosen:focus === item}">
            <div class="summary">
              <button class="anchor" data-testid="review-locate" @click="locate(item)">{{ item.side === 'old' ? '修改前' : '修改后' }} L{{ item.line }}</button>
              <strong :class="item.kind === 'mismatch' ? 'deleted' : 'modified'">{{ item.kind === 'mismatch' ? '疑似不符' : '需要核对' }}</strong>
              <strong>{{ item.title }}</strong>
              <button v-if="reviewable && record.status === 'done' && item.side === 'new' && !item.ignored"
                class="anchor" :disabled="!!busy" data-testid="fix-start" title="发送需求、任务、差异与此意见给 Pi，预览单行修复" @click="locate(item); review(item)">AI 修复</button>
              <button :disabled="!!busy" class="btn-ghost btn-sm" data-testid="review-ignore" @click="toggle(item)">{{ item.ignored ? '恢复' : '忽略' }}</button>
            </div>
            <blockquote>需求原文 · 第 {{ item.docLine }} 行　{{ item.quote }}</blockquote>
            <div>{{ item.reason }}</div>
            <div class="advice">建议　{{ item.suggestion }}</div>
          </article>
        </aside>
      </section>
    </div>
  </dialog>
</template>

<style scoped>
.review { margin:auto; width:94vw; height:82vh; max-width:1600px; padding:0; border:1px solid var(--border); border-radius:var(--radius-card); background:var(--bg-card); color:var(--text-primary); box-shadow:var(--shadow-panel); overflow:hidden; font-size:13px; }
.review code { font-family:var(--font-mono); }
.review[open] { display:flex; flex-direction:column; }
.review::backdrop { background:var(--backdrop); }
header, .tools { display:flex; align-items:center; gap:16px; justify-content:space-between; padding:13px 18px; border-bottom:1px solid var(--border-soft); }
header div,.tools > code { min-width:0; }
header div { flex:1; }
header button { flex-shrink:0; }
.scope { font-size:12px; background:var(--surface-subtle); }
.patch { flex:1; }
.cell.marked { box-shadow:inset 2.5px 0 var(--accent); background:var(--amber-soft); }
aside { max-height:43%; overflow:auto; flex:none; border-top:1px solid var(--border-soft); background:var(--bg-card); overflow-wrap:anywhere; }
.summary { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
aside > .summary { position:sticky; top:0; padding:10px 16px; border-bottom:1px solid var(--border-soft); background:var(--surface-subtle); }
.summary .btn-ghost { margin-left:auto; }
article { padding:12px 16px; line-height:1.6; border-bottom:1px solid var(--border-soft); }
article.chosen { background:var(--surface-subtle); }
.anchor { background:var(--accent-soft); color:var(--accent-dark); border:0; padding:3px 8px; border-radius:var(--radius-xs); font-weight:600; font-size:12px; cursor:pointer; }
blockquote { padding-left:10px; margin:8px 0; border-left:2px solid var(--accent); color:var(--text-secondary); white-space:pre-wrap; }
.fix code { display:block; white-space:pre-wrap; padding:6px 16px; }
.fix p { font-size:12px; }
.fix strong { flex:1; }
.advice { color:var(--green); margin-top:4px; }
small, p, nav strong, .headings { color:var(--text-secondary); }
h2 { font-size:15.5px; letter-spacing:-0.01em; margin-top:3px; }
h2, .tools > code { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.tools > code { flex:1; }
.workspace { display:grid; grid-template-columns:clamp(205px,22vw,310px) minmax(0,1fr); flex:1; min-height:0; }
nav { overflow:auto; padding:12px 10px; background:var(--surface-subtle); border-right:1px solid var(--border-soft); }
nav strong { display:block; padding:4px 8px 10px; font-size:12px; color:var(--text-tertiary); }
nav button { width:100%; display:flex; align-items:baseline; padding:8px 8px; gap:8px; text-align:left; background:transparent; color:inherit; border:0; border-radius:var(--radius-control); cursor:pointer; line-height:1.55; font-size:12px; transition:background var(--dur-fast) var(--ease-out); }
nav button:hover { background:var(--bg-hover); }
nav button[aria-pressed=true] { background:var(--accent-soft); }
nav span, nav b, .tools span { white-space:nowrap; }
nav code { min-width:0; overflow-wrap:anywhere; }
nav code small { display:block; font-size:11px; color:var(--text-tertiary); }
.added { color:var(--green); }
.modified { color:var(--blue); }
.deleted, nav b, .warning { color:var(--red); }
.warning { background:var(--red-soft); }
section { display:flex; flex-direction:column; min-height:0; }
.tools, p { padding:11px 16px; }
.patch { overflow:auto; min-height:0; font:12px/1.75 var(--font-mono); font-variant-numeric:tabular-nums; }
.headings,.paired { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); }
.headings { position:sticky; top:0; background:var(--surface-subtle); border-bottom:1px solid var(--border-soft); font-size:11.5px; }
.headings span,.hunk { padding:5px 14px; overflow-wrap:anywhere; }
.hunk { background:var(--blue-soft); color:var(--blue); }
.cell { display:flex; min-height:1.75em; padding-right:8px; }
.cell + .cell, .headings span + span { border-left:1px solid var(--border-soft); }
.cell code { white-space:pre-wrap; overflow-wrap:anywhere; tab-size:2; }
.cell em,.cell i { flex:0 0 5ch; text-align:right; font-style:normal; color:var(--text-secondary); user-select:none; }
.cell i { flex-basis:3ch; text-align:center; }
.empty { background:var(--bg-main); }
.add { background:var(--green-soft); }
.del { background:var(--red-soft); }
.add i { color:var(--green); }
.del i { color:var(--red); }
</style>
