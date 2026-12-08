<template>
  <div ref="root" class="dr-col" :data-step="stepKey">
    <header class="dr-head">
      <p class="dr-crumb">{{ title }} / {{ drafted ? '草稿' : '未起草' }}</p>
      <div class="dr-hrow">
        <h2 class="dr-h2">{{ title }}</h2>
        <span v-if="drafted && step.version" class="dr-tag dr-ver">草稿 v{{ step.version }}</span>
        <span class="dr-hspace"></span>
        <span v-if="otherBusy" class="dr-busy-line dr-head-busy" role="status"><i class="dr-breathe" aria-hidden="true"></i>{{ otherBusyLabel }}</span>
        <button v-if="running || otherBusy" type="button" class="btn-ghost btn-xs dr-write" data-mode="stop"
                title="停止等待，草稿保持原样" @click="cancelAnalysis">
          <svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" /></svg>
          停止等待
        </button>
        <button v-else-if="drafted" type="button" class="btn-secondary btn-xs dr-write" data-mode="continue"
                :disabled="!canRun || full" :title="writeTitle" @click="continueDraft">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8l1.5 4.1 4.1 1.5-4.1 1.5L8 13l-1.5-4.1-4.1-1.5 4.1-1.5z" /></svg>
          让 MaiLuo 续写
        </button>
      </div>
      <p v-if="drafted" class="dr-head-hint">由 MaiLuo 起草、你定稿。带方框的是还没确认的地方，点开就能定。</p>
    </header>

    <!-- 出错条：草稿不变，可以按原样重试，也可以取消 -->
    <div v-if="failure" class="dr-error" role="alert" data-mode="failure">
      <svg class="dr-error-ic" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2l6.2 11H1.8z" /><path d="M8 6.4v3.1M8 11.6h.01" /></svg>
      <div class="dr-error-body">
        <p class="dr-error-title">{{ failureTitle }}</p>
        <p class="dr-error-msg">{{ failure.message }}</p>
      </div>
      <div class="dr-error-actions">
        <button type="button" class="btn-primary btn-xs" data-erract="retry" :disabled="S.analyzing" @click="retryDraft">重试</button>
        <button type="button" class="btn-ghost btn-xs" data-erract="cancel" @click="dismissDraftError">取消</button>
      </div>
    </div>

    <div class="dr-scroll">
      <div class="dr-doc">
        <!-- 起草进行中：呼吸灯加骨架 -->
        <div v-if="seeding" class="dr-busy" role="status" aria-busy="true">
          <span class="dr-busy-line"><i class="dr-breathe" aria-hidden="true"></i>MaiLuo 正在起草…</span>
          <span class="sk-line dr-sk"></span>
          <span class="sk-line w60 dr-sk"></span>
        </div>

        <!-- 空步骤 · 自己写 -->
        <form v-else-if="!drafted && selfWrite" class="dr-card dr-selfwrite" @submit.prevent="saveSelf">
          <label class="dr-inline-label" for="dr-self">自己写（一行一条）</label>
          <textarea id="dr-self" ref="selfTa" v-model="selfText" class="dr-ta" rows="4" placeholder="用自己的话写下这条结论，保存后进入草稿"
                    @keydown.esc="selfWrite = false" />
          <div class="dr-inline-actions">
            <button type="submit" class="btn-primary btn-xs" data-act="save-self">保存为草稿</button>
            <button type="button" class="btn-ghost btn-xs" data-act="cancel-self" @click="selfWrite = false">取消</button>
          </div>
        </form>

        <!-- 空步骤 · 还没开始 -->
        <div v-else-if="!drafted" class="dr-empty">
          <h3>「{{ title }}」还没有草稿</h3>
          <p class="dr-empty-q">这一步要回答：{{ question }}</p>
          <p class="dr-empty-sub">{{ emptyHint }}</p>
          <div class="dr-empty-actions">
            <button type="button" class="btn-primary" data-act="draft" :disabled="!canRun" :title="seedTitle" @click="seed">
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8l1.5 4.1 4.1 1.5-4.1 1.5L8 13l-1.5-4.1-4.1-1.5 4.1-1.5z" /></svg>
              让 MaiLuo 先起草
            </button>
            <button type="button" class="btn-secondary" data-act="self" @click="startSelf">
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.3 2.6l2.1 2.1L6 12.1l-3 .9.9-3z" /></svg>
              自己写
            </button>
          </div>
        </div>

        <!-- 草稿条目 -->
        <template v-else>
          <DraftEntry v-for="{ entry, no } in visible" :key="entry.id" :entry="entry" :step="step" :no="no"
                      :mode="inline?.entryId === entry.id ? inline.mode : null" :rewriting="rewriteId === entry.id"
                      :locked="!canRun" :open-index="openSlot?.entryId === entry.id ? openSlot.index : null"
                      :just-set-index="justSet?.entryId === entry.id ? justSet.index : null"
                      @toggle-slot="index => toggleSlot(entry.id, index)" @inline="mode => setInline(entry.id, mode)"
                      @confirm-slot="(index, answer) => confirmSlot(entry.id, index, answer)" @wrong="reason => wrong(entry.id, reason)"
                      @add="text => add(text, entry.id)" @edit="text => edit(entry.id, text)" @remove="() => remove(entry.id)"
                      @ok="() => confirmDraftEntry(stepKey, entry.id)" @accept="() => acceptDraftRewrite(stepKey, entry.id)"
                      @reject="() => rejectDraftRewrite(stepKey, entry.id)" />
          <p v-if="!visible.length" class="dr-nopending">这一步没有待确认的条目了，切回「全部」看完整草稿。</p>

          <!-- 续写进行中：条目仍在，末尾是呼吸灯加骨架 -->
          <div v-if="continuing" class="dr-busy" role="status" aria-busy="true">
            <span class="dr-busy-line"><i class="dr-breathe" aria-hidden="true"></i>MaiLuo 正在续写草稿…</span>
            <span class="sk-line dr-sk"></span>
            <span class="sk-line w60 dr-sk"></span>
          </div>
          <template v-else-if="filter === 'all'">
            <form v-if="addOpen" class="dr-card dr-add" @submit.prevent="saveAdd">
              <label class="dr-inline-label" for="dr-add">补充一条</label>
              <textarea id="dr-add" ref="addTa" v-model="addText" class="dr-ta" rows="3" placeholder="写下要补充的结论"
                        @keydown.esc="addOpen = false" @keydown.enter.exact="onAddEnter" />
              <div class="dr-inline-actions">
                <button type="submit" class="btn-primary btn-xs" data-act="send-add">加入草稿</button>
                <button type="button" class="btn-ghost btn-xs" data-act="cancel-inline" @click="addOpen = false">取消</button>
              </div>
            </form>
            <button v-else type="button" class="dr-addbtn" data-act="append" @click="startAdd">＋ 补充一条</button>
          </template>

          <details v-if="step.log.length" class="dr-log">
            <summary>修订记录（{{ step.version }} 版）</summary>
            <ul>
              <li v-for="(item, i) in step.log" :key="i">
                <span class="dr-v">v{{ item.v }}</span><span class="dr-time">{{ clock(item.at) }}</span><span>{{ item.text }}</span>
              </li>
            </ul>
          </details>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup>
/**
 * 需求草稿的右栏：一步的草稿。MaiLuo 起草、续写、改写，用户定稿。
 * 这里只管界面状态（打开着哪个方框、哪一条在行内编辑）；草稿内容、请求和版本都在 store 里。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import {
  S, activeSession, cancelAnalysis, showToast, requestBlockReason,
  draftStep, retryDraft, dismissDraftError, confirmDraftSlot, addDraftEntries, editDraftEntry, removeDraftEntry,
  confirmDraftEntry, acceptDraftRewrite, rejectDraftRewrite,
} from '../store.js';
import { GUIDE_STEPS } from '../session-key.js';
import { MAX_DRAFT_ENTRIES, isPending } from '../draft.js';
import DraftEntry from './DraftEntry.vue';

const props = defineProps({
  stepKey: { type: String, required: true },
  filter: { type: String, default: 'all' },   // 'all' | 'open'
});

const session = computed(() => activeSession());
const def = computed(() => GUIDE_STEPS.find(st => st.key === props.stepKey) || GUIDE_STEPS[0]);
const step = computed(() => session.value?.draft?.[props.stepKey] || { version: 0, entries: [], proposals: {}, objections: [], log: [] });
const title = computed(() => def.value.title);
const question = computed(() => def.value.question);
const drafted = computed(() => step.value.entries.length > 0);
const full = computed(() => step.value.entries.length >= MAX_DRAFT_ENTRIES);

/** 这一步正在进行的草稿请求（起草 / 续写 / 改写）；别的步骤或别的阶段的请求不算。 */
const running = computed(() => (S.analyzing && session.value?.runningDraft?.key === props.stepKey ? session.value.runningDraft : null));
const seeding = computed(() => running.value?.mode === 'seed');
const continuing = computed(() => running.value?.mode === 'continue');
const rewriteId = computed(() => (running.value?.mode === 'rewrite' ? running.value.entryId : null));
/** 别处有请求在跑（提炼画像、表设计或别的步骤的草稿）：这里显示它在等什么，并提供停止。 */
const otherBusy = computed(() => S.analyzing && !running.value);
const otherBusyLabel = computed(() => {
  if (session.value?.runningStage === 'digest') return '正在提炼画像…';
  const st = GUIDE_STEPS.find(item => item.key === session.value?.runningDraft?.key);
  return st ? `等待「${st.title}」回复…` : '等待 MaiLuo 回复…';
});
const whyNot = computed(() => requestBlockReason(session.value));
const canRun = computed(() => !whyNot.value);
const writeTitle = computed(() => {
  if (full.value) return `一步最多 ${MAX_DRAFT_ENTRIES} 条，先删除或合并几条再续写`;
  return whyNot.value || '让 MaiLuo 只补这一步还没有的结论';
});
const seedTitle = computed(() => whyNot.value || `让 MaiLuo 起草「${title.value}」，你再逐条定稿`);
const emptyHint = computed(() => (def.value.key === GUIDE_STEPS[0].key
  ? 'MaiLuo 可以先根据需求名称和需求备注起一版，你再改。'
  : 'MaiLuo 可以根据前面步骤已确认的结论先起一版，你再改。'));

const failure = computed(() => (session.value?.draftFailure?.key === props.stepKey ? session.value.draftFailure : null));
const FAILURE_TITLE = { seed: 'MaiLuo 起草失败', continue: 'MaiLuo 续写失败', rewrite: 'MaiLuo 改写失败' };
const failureTitle = computed(() => FAILURE_TITLE[failure.value?.mode] || 'MaiLuo 没有完成');

/** 「只看待确认」：有空槽、AI 写的还没认可，或有一条改写建议等着的条目。序号仍是它们在整步里的序号。 */
const visible = computed(() => step.value.entries
  .map((entry, i) => ({ entry, no: i + 1 }))
  .filter(({ entry }) => props.filter !== 'open' || isPending(entry, step.value)));

/* ---------- 界面状态 ---------- */
const root = ref(null);
const openSlot = ref(null);       // { entryId, index }
const inline = ref(null);         // { entryId, mode }
const justSet = ref(null);        // { entryId, index }
const selfWrite = ref(false);
const selfText = ref('');
const selfTa = ref(null);
const addOpen = ref(false);
const addText = ref('');
const addTa = ref(null);
let justSetT = null;

function flash(entryId, index) {
  justSet.value = { entryId, index };
  clearTimeout(justSetT);
  justSetT = setTimeout(() => { justSet.value = null; }, 900);
}

function toggleSlot(entryId, index) {
  justSet.value = null;
  openSlot.value = (index === null || (openSlot.value?.entryId === entryId && openSlot.value.index === index))
    ? null : { entryId, index };
}
function setInline(entryId, mode) {
  openSlot.value = null;
  addOpen.value = false;
  inline.value = mode ? { entryId, mode } : null;
}

// 点浮层和方框以外的任意位置，或按 Esc，关掉浮层。
function onPointerDown(event) {
  if (event.target?.closest?.('.dr-pop, .dr-slot')) return;
  openSlot.value = null;
}
function onKeydown(event) {
  if (event.key === 'Escape') openSlot.value = null;
}
watch(openSlot, async value => {
  if (!value) {
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeydown);
    return;
  }
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeydown);
  // 浮层压在下面几行上，靠近滚动区底部时把它滚进来。
  await nextTick();
  root.value?.querySelector('.dr-pop')?.scrollIntoView({ block: 'nearest' });
});
// 请求一开始就收起浮层和行内编辑：回来的内容会改变这一步的条目。
watch(running, value => {
  if (!value) return;
  openSlot.value = null; inline.value = null; selfWrite.value = false; addOpen.value = false;
});
watch(() => props.filter, () => { openSlot.value = null; });
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onPointerDown, true);
  document.removeEventListener('keydown', onKeydown);
  clearTimeout(justSetT);
});

/* ---------- 动作 ---------- */
function confirmSlot(entryId, index, answer) {
  if (confirmDraftSlot(props.stepKey, entryId, index, answer)) {
    openSlot.value = null;
    flash(entryId, index);
  }
}
function wrong(entryId, reason) {
  inline.value = null;
  void draftStep(props.stepKey, 'rewrite', { entryId, reason });
}
function add(text, afterId) {
  inline.value = null;
  addOpen.value = false;
  if (addDraftEntries(props.stepKey, text, afterId)) showToast('已加入草稿');
}
function edit(entryId, text) {
  inline.value = null;
  editDraftEntry(props.stepKey, entryId, text);
}
function remove(entryId) {
  if (inline.value?.entryId === entryId) inline.value = null;
  if (openSlot.value?.entryId === entryId) openSlot.value = null;
  removeDraftEntry(props.stepKey, entryId);
}
function seed() {
  if (!canRun.value) return;
  void draftStep(props.stepKey, 'seed');
}
function continueDraft() {
  if (!canRun.value || full.value) return;
  void draftStep(props.stepKey, 'continue');
}
async function startSelf() {
  selfWrite.value = true;
  await nextTick();
  selfTa.value?.focus();
}
function saveSelf() {
  const count = addDraftEntries(props.stepKey, selfText.value);
  if (!count) { selfTa.value?.focus(); return; }
  selfText.value = '';
  selfWrite.value = false;
  showToast(count > 1 ? `已写入 ${count} 条` : '已写入草稿');
}
async function startAdd() {
  addOpen.value = true;
  await nextTick();
  addTa.value?.focus();
}
function saveAdd() {
  if (!addDraftEntries(props.stepKey, addText.value)) { addTa.value?.focus(); return; }
  addText.value = '';
  addOpen.value = false;
  showToast('已加入草稿');
}
/** 「补充一条」里的回车即加入。输入法组字时的回车是上屏，不能当成提交（与 DraftEntry 同一规则）。 */
function onAddEnter(event) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  saveAdd();
}

function clock(at) {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}
</script>
