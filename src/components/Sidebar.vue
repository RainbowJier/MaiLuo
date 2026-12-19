<template>
  <aside class="sidebar" :class="{ closed: !S.sidebarOpen }">
    <div class="project-card" role="button" tabindex="0" title="点击配置项目"
         @click="S.configOpen = true" @keydown.enter.prevent="S.configOpen = true" @keydown.space.prevent="S.configOpen = true">
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M2.5 5.5c0-.6.4-1 1-1h4l1.5 2h7.5c.6 0 1 .4 1 1v7c0 .6-.4 1-1 1h-13c-.6 0-1-.4-1-1v-9z"/>
      </svg>
      <div style="min-width:0">
        <p class="project-name">{{ projectName }}</p>
        <p class="project-path">{{ S.config.root || '未配置项目' }}</p>
      </div>
    </div>

    <div class="groups-head">
      <span class="groups-title">需求工作流</span>
      <button type="button" class="g-btn" title="新建需求" aria-label="新建需求" @click="onCreate">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>
      </button>
    </div>

    <nav class="nav groups">
      <div v-if="!S.config.root" class="empty-hint">请先点击上方项目卡片<br/>配置项目根路径</div>
      <div v-else-if="!S.sessions.length" class="empty-hint">暂无需求<br/>点击右上 + 新建需求<br/>和 MaiLuo 讨论需求</div>
      <template v-else>
        <div v-for="s in S.sessions" :key="s.id"
             class="req-card"
             :class="{ active: s.id === S.activeId }"
             @click="onSelect(s)">
          <div class="req-card-top">
            <span class="req-dot" :class="dotClass(s)" :title="stageLabel(s)"></span>
            <input v-if="renaming === s.id" :ref="setRenameInput" v-model="renameText" class="g-rename" maxlength="60"
                   @click.stop @keydown.enter="onRenameEnter($event, s.id)" @keydown.esc="renaming = null"
                   @blur="commitRename(s.id)" />
            <span v-else class="req-name" :title="s.name" @dblclick.stop="beginRename(s)">{{ s.name }}</span>
            <span class="req-actions" @click.stop>
              <button type="button" class="g-btn" title="重命名" aria-label="重命名" @click="beginRename(s)">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11.3 2.7l2 2-8 8-2.9.9.9-2.9 8-8z"/></svg>
              </button>
              <button type="button" class="g-btn danger" title="删除需求" aria-label="删除需求" @click="onDelete(s)">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>
              </button>
            </span>
          </div>
          <span class="req-stage">{{ stageLabel(s) }}</span>
        </div>
      </template>
    </nav>

    <div class="sidebar-footer">
      <div class="user-info">
        <div class="avatar">M</div>
        <div>
          <p class="user-name">MaiLuo Studio</p>
          <p class="user-status" :class="{ bad: !S.claudeOk }">
            {{ S.claudeOk ? `Pi ${S.claudeVersion.split(' ')[0]}` : 'Pi 未检测到' }}
          </p>
        </div>
      </div>
      <div class="theme-toggle" role="button" tabindex="0" :aria-label="themeState.mode === 'dark' ? '切换为浅色主题' : '切换为暗色主题'"
           title="切换主题" @click="toggleTheme" @keydown.enter.prevent="toggleTheme" @keydown.space.prevent="toggleTheme">
        <span class="tt-icon">{{ themeState.mode === 'dark' ? '🌙' : '☀️' }}</span>
        <span class="tt-track"><span class="tt-knob"></span></span>
      </div>
    </div>
  </aside>

  <!-- 新建需求弹窗：先命名再创建，不再自动生成「需求 N」后进入行内改名 -->
  <div v-if="S.createOpen" class="modal-overlay" @click.self="cancelCreate">
    <div class="modal modal-create" role="dialog" aria-modal="true" aria-labelledby="create-modal-title" @keydown.esc.stop.prevent="cancelCreate">
      <div class="modal-header">
        <h2 id="create-modal-title">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <path d="M10 4v12M4 10h12"/>
          </svg>
          新建需求
        </h2>
        <button type="button" class="modal-close" title="取消 (Esc)" aria-label="关闭" @click="cancelCreate">✕</button>
      </div>
      <div class="modal-body">
        <div class="config-group">
          <label for="create-req-name">需求名称</label>
          <input id="create-req-name" ref="createInput" v-model="newName" type="text" placeholder="例如：下单叠加优惠券"
                 maxlength="60" @keydown.enter="onCreateEnter" />
          <p class="create-hint">创建后可以自由讨论，也可以让 MaiLuo 根据名称起草文档。</p>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn-ghost" @click="cancelCreate">取消</button>
        <button type="button" class="btn-primary" style="padding:9px 22px" @click="confirmCreate">创建需求</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, nextTick, watch } from 'vue';
import { S, createRequirement, renameRequirement, deleteRequirement, switchSession, implementing } from '../store.js';
import { STAGE_LABELS } from '../session-key.js';
import { themeState, toggleTheme } from '../theme.js';

const projectName = computed(() =>
  S.config.root ? S.config.root.split(/[\\/]/).filter(Boolean).pop() : '未配置');

const renaming = ref(null);
const renameText = ref('');
let focusedRenameEl = null;

// Vue 3 函数 ref 在每次重渲染都会触发：只在新挂入输入框时全选聚焦，避免每打一个字就重选覆盖。
function setRenameInput(el) {
  if (!el) { focusedRenameEl = null; return; }
  if (el === focusedRenameEl) return;
  focusedRenameEl = el;
  nextTick(() => { if (focusedRenameEl === el) { el.focus(); el.select(); } });
}

function stageLabel(s) {
  if (implementing(s)) return '功能实现中…';
  if (s.status === 'running') return `${STAGE_LABELS[s.runningStage || s.stage] || '执行'}中…`;
  return STAGE_LABELS[s.stage] || '需求讨论';
}

function dotClass(s) {
  if (implementing(s)) return 'running';
  if (s.status === 'running') return 'running';
  if (s.status === 'error') return 'error';
  if (s.stages?.implement?.confirmed) return 'done';
  if (s.stages?.implement?.data?.error) return 'error';
  // v1.0 只开放需求讨论；历史阶段产物仍在槽位里，有产物就显示进度点
  if (Object.values(s.stages || {}).some(st => st?.data)) return 'progress';
  return '';
}

function confirmSwitchIfBusy(targetId) {
  if (!S.analyzing || targetId === S.activeId) return true;
  return window.confirm('当前需求正在执行阶段任务，切换会中止正在运行的终端进程。确认切换吗？');
}

/* 新建需求：弹窗让用户先命名，确认后才创建（空名称沿用「需求 N」默认） */
const newName = ref('');
const createInput = ref(null);

// 无论从侧栏「+」还是从空状态主按钮打开弹窗，都清空上次残留并聚焦输入框
watch(() => S.createOpen, (open) => {
  if (!open) return;
  newName.value = '';
  nextTick(() => createInput.value?.focus());
});

function onCreate() {
  if (!S.config.root) { S.configOpen = true; return; }
  if (!confirmSwitchIfBusy(-1)) return;
  S.createOpen = true;
}

function cancelCreate() {
  S.createOpen = false;
}

function confirmCreate() {
  createRequirement(newName.value);
  S.createOpen = false;
}

/** 输入法组字时的回车是上屏，不能当成提交。 */
function onCreateEnter(event) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  confirmCreate();
}

function onSelect(s) {
  if (s.id === S.activeId) return;
  if (!confirmSwitchIfBusy(s.id)) return;
  switchSession(s.id);
}

function beginRename(s) {
  renaming.value = s.id;
  renameText.value = s.name;
}

function onRenameEnter(event, id) {
  if (event.isComposing || event.keyCode === 229) return;
  commitRename(id);
}

function commitRename(id) {
  if (renaming.value !== id) return;
  renameRequirement(id, renameText.value);
  renaming.value = null;
}

function hasSessionContent(s) {
  const d = s.discussion;
  if (d?.document || d?.messages.length || d?.input || d?.edit || d?.decisions.length) return true;
  if (Object.values(s.stages || {}).some(st => st?.data)) return true;
  if (Object.values(s.draft || {}).some(step => step?.entries?.length > 0)) return true;
  return !!String(s.notes || '').trim();
}

function onDelete(s) {
  if (s.id === S.activeId && S.analyzing) {
    if (!window.confirm(`需求「${s.name}」正在执行中，确定删除吗？`)) return;
  } else if (hasSessionContent(s)
    && !window.confirm(`确定删除需求「${s.name}」及其讨论记录、文档和阶段产物吗？`)) {
    return;
  }
  deleteRequirement(s.id);
}
</script>
