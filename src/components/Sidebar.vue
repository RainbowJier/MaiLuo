<template>
  <aside class="sidebar" :class="{ closed: !S.sidebarOpen }">
    <div class="logo">
      <svg viewBox="0 0 24 24" fill="none" stroke="var(--brand)" stroke-width="2.2" stroke-linecap="round">
        <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/>
      </svg>
      <span class="logo-name serif">MaiLuo</span>
    </div>

    <div class="project-card" title="点击配置项目" @click="S.configOpen = true">
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M2.5 5.5c0-.6.4-1 1-1h4l1.5 2h7.5c.6 0 1 .4 1 1v7c0 .6-.4 1-1 1h-13c-.6 0-1-.4-1-1v-9z"/>
      </svg>
      <div style="min-width:0">
        <p class="project-name">{{ projectName }}</p>
        <p class="project-path">{{ S.config.root || '未配置项目' }}</p>
      </div>
    </div>

    <div class="sidebar-divider"></div>

    <div class="groups-head">
      <span class="groups-title">需求工作流</span>
      <button class="g-btn" title="新建需求" @click="onCreate">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>
      </button>
    </div>

    <nav class="nav groups">
      <div v-if="!S.config.root" class="empty-hint">请先点击上方项目卡片<br/>配置项目根路径</div>
      <div v-else-if="!S.sessions.length" class="empty-hint">暂无需求<br/>点击右上 + 新建需求<br/>开始引导式需求讨论</div>
      <template v-else>
        <div v-for="s in S.sessions" :key="s.id"
             class="req-item"
             :class="{ active: s.id === S.activeId }"
             @click="onSelect(s)">
          <span class="req-dot" :class="dotClass(s)" :title="stageLabel(s)"></span>
          <div class="req-main">
            <input v-if="renaming === s.id" :ref="setRenameInput" v-model="renameText" class="g-rename"
                   @click.stop @keydown.enter="commitRename(s.id)" @keydown.esc="renaming = null"
                   @blur="commitRename(s.id)" />
            <span v-else class="req-name" :title="s.name" @dblclick.stop="beginRename(s)">{{ s.name }}</span>
            <span class="req-stage">{{ stageLabel(s) }}</span>
          </div>
          <span class="req-actions" @click.stop>
            <button class="g-btn" title="重命名" @click="beginRename(s)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11.3 2.7l2 2-8 8-2.9.9.9-2.9 8-8z"/></svg>
            </button>
            <button class="g-btn danger" title="删除需求" @click="onDelete(s)">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>
            </button>
          </span>
        </div>
      </template>
    </nav>

    <div class="sidebar-footer">
      <div class="user-info">
        <div class="avatar">M</div>
        <div>
          <p class="user-name">MaiLuo Studio</p>
          <p class="user-status" :class="{ bad: !S.claudeOk }">
            {{ S.claudeOk ? `Claude Code ${S.claudeVersion.split(' ')[0]}` : 'Claude 未检测到' }}
          </p>
        </div>
      </div>
    </div>
  </aside>
</template>

<script setup>
import { ref, computed, nextTick } from 'vue';
import { S, createRequirement, renameRequirement, deleteRequirement, switchSession } from '../store.js';
import { STAGE_LABELS } from '../session-key.js';

const projectName = computed(() =>
  S.config.root ? S.config.root.split(/[\\/]/).filter(Boolean).pop() : '未配置');

const renaming = ref(null);
const renameText = ref('');

function setRenameInput(el) {
  if (el) nextTick(() => { el.focus(); el.select(); });
}

function stageLabel(s) {
  if (s.status === 'running') return `${STAGE_LABELS[s.runningStage || s.stage] || '执行'}中…`;
  return STAGE_LABELS[s.stage] || '需求讨论';
}

function dotClass(s) {
  if (s.status === 'running') return 'running';
  if (s.status === 'error') return 'error';
  if (s.stages?.implement?.data) return 'done';
  if (s.stages?.bizFlow?.data || s.stages?.apiFlow?.data || s.stages?.tasks?.data) return 'progress';
  return '';
}

function confirmSwitchIfBusy(targetId) {
  if (!S.analyzing || targetId === S.activeId) return true;
  return window.confirm('当前需求正在执行阶段任务，切换会中止正在运行的终端进程。确认切换吗？');
}

function onCreate() {
  if (!confirmSwitchIfBusy(-1)) return;
  const s = createRequirement();
  if (s) beginRename(s);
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

function commitRename(id) {
  if (renaming.value !== id) return;
  renameRequirement(id, renameText.value);
  renaming.value = null;
}

function onDelete(s) {
  if (s.id === S.activeId && S.analyzing) {
    if (!window.confirm(`需求「${s.name}」正在执行中，确定删除吗？`)) return;
  } else if ((s.stages?.bizFlow?.data || s.stages?.apiFlow?.data || s.stages?.tasks?.data || s.stages?.implement?.data)
    && !window.confirm(`确定删除需求「${s.name}」及其所有阶段产物吗？`)) {
    return;
  }
  deleteRequirement(s.id);
}
</script>
