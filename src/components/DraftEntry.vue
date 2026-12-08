<template>
  <div ref="root" class="dr-entry" :class="{ 'dr-st-revise': revising, 'dr-st-open': openIndex !== null }"
       :data-entry-id="entry.id" :data-no="no">
    <span class="dr-no" aria-hidden="true">{{ no }}</span>
    <div class="dr-stmain">
      <!-- 改写对照：原文划掉，MaiLuo 的新写法在下面，等你认可或还原 -->
      <template v-if="revising">
        <p class="dr-text dr-old"><DraftParts :parts="entry.parts" frozen /></p>
        <div class="dr-new"><DraftParts :parts="proposal.parts" frozen /></div>
        <div class="dr-ra">
          <button type="button" class="btn-primary btn-xs" data-act="accept" @click="emit('accept')">认可</button>
          <button type="button" class="btn-ghost btn-xs" data-act="reject" @click="emit('reject')">还原</button>
        </div>
      </template>

      <div v-else-if="rewriting" class="dr-busy dr-busy-in" role="status" aria-busy="true">
        <span class="dr-busy-line"><i class="dr-breathe" aria-hidden="true"></i>MaiLuo 正在改写第 {{ no }} 条…</span>
      </div>

      <template v-else>
        <p class="dr-text">
          <DraftParts :parts="entry.parts" :open-index="openIndex" :just-set-index="justSetIndex" @slot="emit('toggle-slot', $event)" />
        </p>
        <div v-if="mode" class="dr-inline">
          <label class="dr-inline-label" :for="taId">{{ LABEL[mode] }}</label>
          <textarea :id="taId" ref="ta" v-model="buffer" class="dr-ta" rows="3" :placeholder="PLACEHOLDER[mode]"
                    :aria-label="LABEL[mode]" @keydown.esc="emit('inline', null)" @keydown.enter.exact="onEnter" />
          <div class="dr-inline-actions">
            <button type="button" class="btn-primary btn-xs" :data-act="`send-${mode}`" @click="submit">{{ SUBMIT[mode] }}</button>
            <button type="button" class="btn-ghost btn-xs" data-act="cancel-inline" @click="emit('inline', null)">取消</button>
          </div>
        </div>
      </template>
    </div>

    <!-- 改写对照期间只留标签；改写进行中整行是一句状态 -->
    <div v-if="revising" class="dr-meta">
      <span class="dr-tag is-revise">AI 改写 · 待你确认</span>
    </div>
    <div v-else-if="!rewriting" class="dr-meta">
      <span class="dr-tag" :class="'is-' + tag.kind">{{ tag.label }}</span>
      <span class="dr-acts">
        <button type="button" class="dr-act" data-act="wrong" :disabled="locked"
                :title="locked ? 'MaiLuo 正在处理其他请求，稍后再说哪里不对' : '写下哪里不对，让 MaiLuo 改写这一条'"
                @click="emit('inline', 'wrong')">不对</button>
        <button type="button" class="dr-act" data-act="add" title="在这一条后面补一条自己写的" @click="emit('inline', 'add')">补充</button>
        <button v-if="canOk" type="button" class="dr-act" data-act="ok" title="这条写得没问题，认可它" @click="emit('ok')">没问题</button>
        <button v-if="!hasSlot" type="button" class="dr-act" data-act="edit" title="修改这一条的措辞" @click="emit('inline', 'edit')">编辑</button>
        <button type="button" class="dr-act dr-act-del" data-act="delete" title="删除这一条（可撤销）" @click="emit('remove')">删除</button>
      </span>
    </div>

    <!-- key 跟着槽位走：换一个方框就重开浮层，不把上一个槽位里填的内容带过来 -->
    <SlotPopover v-if="!revising && !rewriting && openIndex !== null" :key="openIndex" :slot="entry.parts[openIndex].slot" :arrow-x="arrowX"
                 @confirm="answer => emit('confirm-slot', openIndex, answer)" @close="emit('toggle-slot', null)" />
  </div>
</template>

<script setup>
/**
 * 一句草稿。句子由文字片段和槽位（方框）组成：没确认的槽位是虚线方框，点开浮层来定；确认后读起来就是一句话。
 * 这一条可以进入三种行内编辑：wrong（哪里不对，发给 MaiLuo 改写）、add（在它后面补一条）、edit（改措辞，仅限没有方框的条目）。
 */
import { computed, nextTick, ref, watch } from 'vue';
import { entryTag } from '../draft.js';
import DraftParts from './DraftParts.vue';
import SlotPopover from './SlotPopover.vue';

const props = defineProps({
  entry: { type: Object, required: true },
  step: { type: Object, required: true },        // 这一步的草稿，用来查这一条的改写建议
  no: { type: Number, required: true },          // 在这一步里的序号
  mode: { type: String, default: null },         // 'wrong' | 'add' | 'edit' | null
  rewriting: { type: Boolean, default: false },  // MaiLuo 正在改写这一条
  locked: { type: Boolean, default: false },     // 有请求在跑，「不对」暂不可用
  openIndex: { type: Number, default: null },    // 打开着浮层的槽位下标
  justSetIndex: { type: Number, default: null }, // 刚确认的槽位，闪一下
});
const emit = defineEmits([
  'toggle-slot', 'inline', 'confirm-slot', 'wrong', 'add', 'edit', 'remove', 'ok', 'accept', 'reject',
]);

const LABEL = { wrong: '哪里不对？', add: '补充一条', edit: '修改这一条' };
const PLACEHOLDER = { wrong: '例如：停用还是要的，只是不替代删除', add: '写下要补充的结论', edit: '' };
const SUBMIT = { wrong: '发给 MaiLuo', add: '加入草稿', edit: '保存' };

const proposal = computed(() => props.step.proposals?.[props.entry.id] || null);
const revising = computed(() => !!proposal.value && !props.rewriting);
const tag = computed(() => entryTag(props.entry, props.step));
const canOk = computed(() => tag.value.kind === 'new');
const hasSlot = computed(() => props.entry.parts.some(part => part.slot));

/* ---------- 槽位浮层的箭头：指向句子里那个方框（按浮层自己的左缘算，窄栏里浮层撑满整行也对） ---------- */
const root = ref(null);
const arrowX = ref(20);
watch(() => props.openIndex, async index => {
  if (index === null) return;
  await nextTick();
  const btn = root.value?.querySelector(`.dr-slot[data-index="${index}"]`);
  const pop = root.value?.querySelector('.dr-pop');
  if (!btn || !pop) return;
  const b = btn.getBoundingClientRect(), p = pop.getBoundingClientRect();
  arrowX.value = Math.max(14, Math.min(b.left - p.left + b.width / 2 - 5, p.width - 14));
});

/* ---------- 行内编辑 ---------- */
const taId = `dr-ta-${Math.random().toString(36).slice(2, 8)}`;
const ta = ref(null);
const buffer = ref('');
watch(() => props.mode, async mode => {
  if (!mode) return;
  buffer.value = mode === 'edit' ? props.entry.parts.map(part => part.text ?? '').join('') : '';
  await nextTick();
  ta.value?.focus();
});
function submit() {
  const text = buffer.value.trim();
  if (!text) return;
  emit(props.mode, text);
}
/** 回车提交。输入法组字时的回车是「上屏」，不能当成提交：这时 key 多半是 Process，个别输入法仍是 Enter，所以再看 isComposing。 */
function onEnter(event) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  submit();
}
</script>
