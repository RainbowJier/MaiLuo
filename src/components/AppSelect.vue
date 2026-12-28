<script setup>
/**
 * 统一自定义下拉框：替代各处原生 <select>，避免 Windows 默认蓝底直角弹层，
 * 与工作台暖中性 / 学术风格（亮暗双色）保持一致。
 * - 使用 Teleport 渲染浮层到 body，避免被父容器 overflow 裁剪；自动翻转上下/左右贴边。
 * - 完整键盘交互：关闭态支持 ArrowUp/ArrowDown/Home/End 直接切换（兼容原生 select 习惯），
 *   Enter/Space 展开；展开态支持上下键、Home/End、Enter/Space 确认、Esc 仅关闭浮层。
 */
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue';

defineOptions({ inheritAttrs: false });

const props = defineProps({
  modelValue: { type: [String, Number, Boolean], default: '' },
  options: { type: Array, default: () => [] }, // [{ value, label, desc?, disabled? }]
  placeholder: { type: String, default: '请选择' },
  ariaLabel: { type: String, default: '' },
  size: { type: String, default: 'md' }, // 'md' | 'sm'
  placement: { type: String, default: 'bottom-start' }, // 'bottom-start' | 'bottom-end'
  disabled: { type: Boolean, default: false },
  testId: { type: String, default: '' },
  title: { type: String, default: '' },
  block: { type: Boolean, default: false },
  menuMinWidth: { type: Number, default: 0 },
});

const emit = defineEmits(['update:modelValue', 'change']);

const triggerRef = ref(null);
const menuRef = ref(null);
const open = ref(false);
const activeIndex = ref(-1);
const menuStyle = ref({});
const menuPlacement = ref('bottom');

const normalizedOptions = computed(() => props.options.map(opt => ({
  value: opt.value,
  label: String(opt.label ?? opt.value ?? ''),
  desc: opt.desc ? String(opt.desc) : '',
  disabled: !!opt.disabled,
})));

const isSameValue = (a, b) => a === b || (a != null && b != null && String(a) === String(b));

const selectedIndex = computed(() => normalizedOptions.value.findIndex(o => isSameValue(o.value, props.modelValue)));
const selectedOption = computed(() => (selectedIndex.value >= 0 ? normalizedOptions.value[selectedIndex.value] : null));
const displayLabel = computed(() => selectedOption.value?.label || props.placeholder);
const domValue = computed(() => (props.modelValue == null ? '' : String(props.modelValue)));
const listboxId = `app-select-${Math.random().toString(36).slice(2, 9)}`;

function firstEnabledIndex() {
  return normalizedOptions.value.findIndex(o => !o.disabled);
}

function lastEnabledIndex() {
  for (let i = normalizedOptions.value.length - 1; i >= 0; i -= 1) {
    if (!normalizedOptions.value[i].disabled) return i;
  }
  return -1;
}

function stepEnabledIndex(from, delta) {
  const list = normalizedOptions.value;
  if (!list.length) return -1;
  let idx = from;
  for (let i = 0; i < list.length; i += 1) {
    idx = (idx + delta + list.length) % list.length;
    if (!list[idx].disabled) return idx;
  }
  return -1;
}

function updatePosition() {
  const el = triggerRef.value;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const gap = 6;
  const pad = 8;
  const minFloor = props.menuMinWidth || (props.size === 'sm' ? 76 : 120);
  const width = Math.min(Math.max(Math.round(rect.width), minFloor), vw - pad * 2);
  const menuHeight = menuRef.value ? Math.min(menuRef.value.scrollHeight + 8, 280) : Math.min(normalizedOptions.value.length * 36 + 12, 280);

  const spaceBelow = vh - rect.bottom - gap - pad;
  const spaceAbove = rect.top - gap - pad;
  const flipUp = spaceBelow < Math.min(menuHeight, 160) && spaceAbove > spaceBelow;
  const maxHeight = Math.max(96, Math.min(280, flipUp ? spaceAbove : spaceBelow));

  let left = props.placement === 'bottom-end' ? rect.right - width : rect.left;
  if (left + width > vw - pad) left = vw - pad - width;
  if (left < pad) left = pad;

  menuPlacement.value = flipUp ? 'top' : 'bottom';
  menuStyle.value = flipUp
    ? { left: `${Math.round(left)}px`, bottom: `${Math.round(vh - rect.top + gap)}px`, minWidth: `${width}px`, maxWidth: `${Math.min(360, vw - pad * 2)}px`, maxHeight: `${Math.round(maxHeight)}px` }
    : { left: `${Math.round(left)}px`, top: `${Math.round(rect.bottom + gap)}px`, minWidth: `${width}px`, maxWidth: `${Math.min(360, vw - pad * 2)}px`, maxHeight: `${Math.round(maxHeight)}px` };
}

function scrollActiveIntoView() {
  const menu = menuRef.value;
  if (!menu || activeIndex.value < 0) return;
  const optEl = menu.querySelectorAll('.app-select-option')[activeIndex.value];
  optEl?.scrollIntoView({ block: 'nearest' });
}

function commitIndex(idx, closeAfter = true) {
  const opt = normalizedOptions.value[idx];
  if (!opt || opt.disabled) return;
  if (!isSameValue(opt.value, props.modelValue)) {
    emit('update:modelValue', opt.value);
    emit('change', opt.value);
  }
  if (closeAfter) {
    closeMenu(true);
  }
}

async function openMenu() {
  if (props.disabled || !normalizedOptions.value.length) return;
  open.value = true;
  activeIndex.value = selectedIndex.value >= 0 ? selectedIndex.value : firstEnabledIndex();
  await nextTick();
  updatePosition();
  scrollActiveIntoView();
}

function closeMenu(restoreFocus = false) {
  if (!open.value) return;
  open.value = false;
  if (restoreFocus) triggerRef.value?.focus();
}

function toggle() {
  if (props.disabled) return;
  if (open.value) closeMenu(false);
  else openMenu();
}

function onTriggerKeydown(ev) {
  if (props.disabled) return;
  const k = ev.key;
  if (!open.value) {
    if (k === 'Enter' || k === ' ') {
      ev.preventDefault();
      openMenu();
    } else if (k === 'ArrowDown') {
      ev.preventDefault();
      const idx = selectedIndex.value >= 0 ? stepEnabledIndex(selectedIndex.value, 1) : firstEnabledIndex();
      if (idx >= 0) commitIndex(idx, false);
    } else if (k === 'ArrowUp') {
      ev.preventDefault();
      const idx = selectedIndex.value >= 0 ? stepEnabledIndex(selectedIndex.value, -1) : lastEnabledIndex();
      if (idx >= 0) commitIndex(idx, false);
    } else if (k === 'Home') {
      ev.preventDefault();
      const idx = firstEnabledIndex();
      if (idx >= 0) commitIndex(idx, false);
    } else if (k === 'End') {
      ev.preventDefault();
      const idx = lastEnabledIndex();
      if (idx >= 0) commitIndex(idx, false);
    }
    return;
  }

  if (k === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    closeMenu(true);
  } else if (k === 'ArrowDown') {
    ev.preventDefault();
    activeIndex.value = stepEnabledIndex(activeIndex.value < 0 ? -1 : activeIndex.value, 1);
    scrollActiveIntoView();
  } else if (k === 'ArrowUp') {
    ev.preventDefault();
    activeIndex.value = stepEnabledIndex(activeIndex.value < 0 ? 0 : activeIndex.value, -1);
    scrollActiveIntoView();
  } else if (k === 'Home') {
    ev.preventDefault();
    activeIndex.value = firstEnabledIndex();
    scrollActiveIntoView();
  } else if (k === 'End') {
    ev.preventDefault();
    activeIndex.value = lastEnabledIndex();
    scrollActiveIntoView();
  } else if (k === 'Enter' || k === ' ') {
    ev.preventDefault();
    if (activeIndex.value >= 0) commitIndex(activeIndex.value, true);
    else closeMenu(true);
  } else if (k === 'Tab') {
    closeMenu(false);
  }
}

function onGlobalPointerDown(ev) {
  if (!open.value) return;
  const target = ev.target;
  if (triggerRef.value?.contains(target) || menuRef.value?.contains(target)) return;
  closeMenu(false);
}

function onGlobalScroll(ev) {
  if (!open.value) return;
  if (menuRef.value?.contains(ev.target)) return;
  const el = triggerRef.value;
  if (el) {
    const rect = el.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
      closeMenu(false);
      return;
    }
  }
  updatePosition();
}

function onGlobalResize() {
  if (open.value) updatePosition();
}

watch(open, (isOpen) => {
  if (isOpen) {
    window.addEventListener('pointerdown', onGlobalPointerDown, true);
    window.addEventListener('scroll', onGlobalScroll, true);
    window.addEventListener('resize', onGlobalResize);
  } else {
    window.removeEventListener('pointerdown', onGlobalPointerDown, true);
    window.removeEventListener('scroll', onGlobalScroll, true);
    window.removeEventListener('resize', onGlobalResize);
  }
});

watch(() => props.disabled, (d) => { if (d) closeMenu(false); });

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onGlobalPointerDown, true);
  window.removeEventListener('scroll', onGlobalScroll, true);
  window.removeEventListener('resize', onGlobalResize);
});

defineExpose({ focus: () => triggerRef.value?.focus() });
</script>

<template>
  <button
    ref="triggerRef"
    type="button"
    class="app-select-trigger"
    :class="[`is-${size}`, { 'is-open': open, 'is-block': block, 'is-placeholder': !selectedOption }]"
    v-bind="$attrs"
    role="combobox"
    :value="domValue"
    :data-testid="testId || undefined"
    :data-value="domValue"
    :aria-label="ariaLabel || undefined"
    :aria-expanded="open"
    :aria-controls="open ? listboxId : undefined"
    aria-haspopup="listbox"
    :disabled="disabled"
    :title="title || displayLabel"
    @click="toggle"
    @keydown="onTriggerKeydown"
  >
    <span class="app-select-label">{{ displayLabel }}</span>
    <svg class="app-select-chevron" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.2 6.2 8 10l3.8-3.8" />
    </svg>
  </button>

  <Teleport to="body">
    <Transition name="app-select-pop">
      <div
        v-if="open"
        :id="listboxId"
        ref="menuRef"
        class="app-select-menu"
        :class="[`is-${size}`, `from-${menuPlacement}`]"
        :style="menuStyle"
        role="listbox"
        :aria-label="ariaLabel || undefined"
        @mousedown.prevent
      >
        <button
          v-for="(opt, idx) in normalizedOptions"
          :key="String(opt.value)"
          type="button"
          role="option"
          class="app-select-option"
          :class="{ 'is-selected': idx === selectedIndex, 'is-active': idx === activeIndex }"
          :data-value="String(opt.value)"
          :aria-selected="idx === selectedIndex"
          :disabled="opt.disabled"
          @mouseenter="activeIndex = idx"
          @click="commitIndex(idx, true)"
        >
          <span class="app-select-option-body">
            <span class="app-select-option-label">{{ opt.label }}</span>
            <span v-if="opt.desc" class="app-select-option-desc">{{ opt.desc }}</span>
          </span>
          <svg v-if="idx === selectedIndex" class="app-select-check" viewBox="0 0 16 16" aria-hidden="true">
            <path d="m3.5 8.2 3 3 6-6.2" />
          </svg>
        </button>
      </div>
    </Transition>
  </Teleport>
</template>
