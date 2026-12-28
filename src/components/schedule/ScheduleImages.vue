<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { IMAGE_TYPES, MAX_IMAGES, MAX_IMAGE_BYTES } from '../../../shared/schedule-images.mjs';

const props = defineProps({ root: String, taskId: Number, images: Array, busy: Boolean });
const emit = defineEmits(['change', 'processing']);

const input = ref(null);
const dialog = ref(null);
const preview = ref(null);
const processing = ref(false);
const dragging = ref(false);
const error = ref('');
const locked = computed(() => props.busy || processing.value);
const maxMB = MAX_IMAGE_BYTES / (1024 * 1024);
let nextKey = 0;
let disposed = false;
const items = ref((props.images || []).map(({ id, name, type }) => ({ id, name, type, key: nextKey++ })));

function notifyChange() {
  // IPC only needs the retained IDs and new file contents. Keep Vue state and URLs local.
  emit('change', items.value.map(({ id, name, type, bytes }) => bytes ? { name, type, bytes } : { id }));
}

function release(item) {
  if (item.url) URL.revokeObjectURL(item.url);
  item.url = '';
}

function loadFailed(item) {
  release(item);
  item.failed = true;
}

async function loadImage(item) {
  try {
    const bytes = await window.api.schedule({ type: 'image', root: props.root, id: props.taskId, imageId: item.id });
    if (disposed || !items.value.includes(item)) return;
    item.url = URL.createObjectURL(new Blob([bytes], { type: item.type }));
  } catch {
    loadFailed(item);
  }
}

onMounted(() => items.value.forEach(loadImage));
onBeforeUnmount(() => {
  disposed = true;
  items.value.forEach(release);
  if (processing.value) emit('processing', false);
});

async function addFiles(files) {
  if (locked.value || preview.value || disposed) return;
  error.value = '';
  processing.value = true;
  emit('processing', true);
  const additions = [];
  try {
    if (!files) {
      // 只有用户主动点击「粘贴图片」才读取系统剪贴板。
      try {
        files = [];
        for (const entry of await navigator.clipboard.read()) {
          const type = entry.types.find(t => IMAGE_TYPES.includes(t));
          if (!type) continue;
          const blob = await entry.getType(type);
          files.push(new File([blob], `截图-${Date.now()}.${type.split('/')[1]}`, { type }));
        }
      } catch {
        throw new Error('无法读取剪贴板，请在任务详情中按 Ctrl+V 粘贴。');
      }
      if (disposed) return;
      if (!files.length) throw new Error('剪贴板中没有可粘贴的图片。');
    }
    if (items.value.length + files.length > MAX_IMAGES) {
      throw new Error(`最多添加 ${MAX_IMAGES} 张图片，当前还可添加 ${MAX_IMAGES - items.value.length} 张。`);
    }
    for (const file of files) {
      const { name, type, size } = file;
      if (!IMAGE_TYPES.includes(type)) throw new Error(`“${name}”格式不支持，请选择 PNG、JPEG 或 WebP 图片。`);
      if (size > MAX_IMAGE_BYTES) throw new Error(`“${name}”超过单张 ${maxMB} MB 的限制。`);
      const url = URL.createObjectURL(file);
      const item = { key: nextKey++, name, type, url };
      additions.push(item);
      try {
        const image = new Image();
        image.src = url;
        await image.decode();
        if (disposed) return;
        item.bytes = new Uint8Array(await file.arrayBuffer());
        if (disposed) return;
      } catch {
        throw new Error(`无法读取“${name}”，请检查文件是否损坏或格式是否受支持。`);
      }
    }
    items.value.push(...additions);
    additions.length = 0;
    notifyChange();
  } catch (err) {
    error.value = `本次未添加图片。${err.message}`;
  } finally {
    additions.forEach(release);
    processing.value = false;
    if (!disposed) emit('processing', false);
  }
}

function onSelect(event) {
  const files = Array.from(event.target.files);
  event.target.value = '';
  if (files.length) addFiles(files);
}

function onDrop(event) {
  dragging.value = false;
  if (event.dataTransfer.files.length) addFiles(Array.from(event.dataTransfer.files));
}

function onPaste(event) {
  const files = Array.from(event.clipboardData?.files || []).filter(file => file.type.startsWith('image/'));
  if (!files.length || preview.value) return;
  event.preventDefault();
  addFiles(files);
}

function remove(item) {
  if (locked.value) return;
  if (preview.value === item) closePreview();
  items.value = items.value.filter(entry => entry !== item);
  release(item);
  error.value = '';
  notifyChange();
}

function openPreview(item) {
  preview.value = item;
  dialog.value.showModal();
}

function closePreview() {
  if (!preview.value) return false;
  dialog.value.close();
  preview.value = null;
  return true;
}

defineExpose({ onPaste, closePreview });
</script>

<template>
  <section class="images" aria-label="任务图片" :class="{ dragging }"
    @dragover.prevent.stop="dragging = !locked" @dragleave="dragging = $event.currentTarget.contains($event.relatedTarget) && !locked" @drop.prevent.stop="onDrop">
    <div class="heading">
      <span>图片 {{ items.length }}/{{ MAX_IMAGES }}</span>
      <small>每张最多 {{ maxMB }} MB</small>
      <button type="button" class="paste-image" data-testid="schedule-image-paste" :disabled="locked || items.length >= MAX_IMAGES"
              @click="addFiles()">粘贴图片 <kbd>Ctrl+V</kbd></button>
    </div>
    <input ref="input" hidden type="file" multiple :accept="IMAGE_TYPES.join(',')" data-testid="schedule-image-input"
      :disabled="locked" @change="onSelect">
    <div v-if="items.length" class="strip">
      <div v-for="item in items" :key="item.key" class="tile">
        <button type="button" class="thumb" data-testid="schedule-image-thumb" :disabled="!item.url"
          :aria-label="`预览 ${item.name}`" :title="item.name" @click="openPreview(item)">
          <img v-if="item.url" :src="item.url" :alt="item.name" draggable="false" @error="loadFailed(item)">
          <span v-else>{{ item.failed ? '加载失败' : '加载中' }}</span>
        </button>
        <button type="button" class="remove" data-testid="schedule-image-remove" :disabled="locked"
          :aria-label="`移除 ${item.name}`" title="移除图片" @click="remove(item)">×</button>
      </div>
    </div>
    <button type="button" class="pick" :disabled="locked || items.length >= MAX_IMAGES" @click="input.click()">
      {{ processing ? '正在读取图片…' : items.length >= MAX_IMAGES ? '已达图片数量上限' : '选择图片或拖放到此处' }}
    </button>
    <div v-for="item in items.filter(entry => entry.failed)" :key="item.key" class="error" role="alert">
      无法加载“{{ item.name }}”，保存时仍会保留这张图片。
    </div>
    <div v-if="error" class="error" role="alert">{{ error }}</div>
    <dialog ref="dialog" class="preview" aria-label="图片预览" @cancel.prevent="closePreview" @click.self="closePreview">
      <template v-if="preview">
        <img data-testid="schedule-image-preview" :src="preview.url" :alt="preview.name" @click="closePreview">
        <button type="button" aria-label="关闭预览" @click="closePreview">×</button>
      </template>
    </dialog>
  </section>
</template>

<style scoped>
.images { display: grid; gap: 8px; min-width: 0; color: var(--text-secondary); font-size: 13px; }
.heading { display: flex; align-items: baseline; justify-content: space-between; }
.heading small { font-size: 12px; margin: 0 auto 0 8px; }
.strip { display: flex; flex-wrap: wrap; gap: 9px; }
.tile { position: relative; }
.images button { padding: 0; font: inherit; cursor: pointer; }
.images button:disabled { cursor: default; opacity: .6; }
.images .paste-image { padding: 4px 7px; color: var(--accent-dark); background: var(--accent-soft); border: 1px solid transparent; border-radius: 6px; font-size: 12px; }
.paste-image kbd { margin-left: 3px; font-size: 11px; }
.paste-image:enabled:hover { border-color: var(--accent); }
.paste-image:enabled:active { background: var(--selected); }
.thumb, .pick { background: var(--bg-main); color: var(--text-secondary); border: 1px solid var(--border); border-radius: var(--radius-control); }
.images .thumb { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); place-items: center; width: 56px; height: 56px; overflow: hidden; font-size: 11px; }
.thumb img { width: 100%; height: 100%; object-fit: cover; cursor: zoom-in; }
.images .remove, .preview button { position: absolute; top: -5px; right: -5px; width: 18px; height: 18px; border: 0; border-radius: 50%; background: rgb(0 0 0 / 70%); color: white; font-size: 15px; line-height: 1; }
.remove:enabled:hover { background: var(--red); }
.images .pick { padding: 9px; border-style: dashed; font-size: 12px; }
.pick:enabled:hover, .dragging .pick, .thumb:enabled:hover { color: var(--accent-dark); border-color: var(--accent); background: var(--accent-soft); }
.error { color: var(--red); font-size: 12px; overflow-wrap: anywhere; }
.preview { margin: auto; border: 0; padding: 0; background: transparent; }
.preview::backdrop { background: rgb(0 0 0 / 75%); }
.preview img { display: block; max-width: 92vw; max-height: 90vh; cursor: zoom-out; }
.preview button { position: fixed; top: 18px; right: 18px; width: 32px; height: 32px; font-size: 22px; }
</style>
