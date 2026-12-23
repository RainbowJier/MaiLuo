<template>
  <aside class="sidebar" :class="{ closed: !S.sidebarOpen }" :inert="!S.sidebarOpen">
    <header class="sidebar-brand">
      <svg class="brand-mark" viewBox="0 0 24 24" fill="none" stroke="var(--brand)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M3.5 17V8.1a2.1 2.1 0 0 1 3.8-1.25L12 13.7l4.7-6.85a2.1 2.1 0 0 1 3.8 1.25V17"/>
        <path d="M3.5 17h4.2M16.3 17h3.2"/>
        <circle cx="3.5" cy="17" r="1.35" fill="var(--brand)" stroke="none"/>
        <circle cx="12" cy="13.7" r="1.35" fill="var(--brand)" stroke="none"/>
        <circle cx="20.5" cy="17" r="1.35" fill="var(--brand)" stroke="none"/>
      </svg>
      <span class="logo-name">MaiLuo</span>
      <button type="button" class="g-btn project-card" aria-label="配置项目" :title="`配置项目 · ${S.config.root || '未配置项目'}`" @click="S.configOpen = true">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M2.5 5.5c0-.6.4-1 1-1h4l1.5 2h7.5c.6 0 1 .4 1 1v7c0 .6-.4 1-1 1h-13c-.6 0-1-.4-1-1v-9z"/>
        </svg>
      </button>
    </header>

    <button class="schedule-entry" data-testid="schedule-open" :aria-pressed="S.scheduleOpen" @click="S.scheduleOpen = !S.scheduleOpen">
      <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
        <path d="M2 5h16M2 10h8M7 15h11M5 3v4m3 1v4m6 1v4"/>
      </svg>任务排期
    </button>
    <nav class="nav groups" aria-label="会话导航">
      <section v-for="group in groups" :key="group.title" :aria-label="group.title">
        <div class="groups-head">
          <button type="button" class="groups-title" :aria-expanded="!collapsed[group.key]"
                  @click="setCollapsed(group.key, !collapsed[group.key])">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m4 6 4 4 4-4"/>
            </svg>
            {{ group.title }}
          </button>
          <button v-if="!group.chat" type="button" class="g-btn add-folder" title="新建分组" aria-label="新建分组" @click="editGroup()">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M2 15V5a1 1 0 0 1 1-1h5l2 2h7a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z M8 11h4m-2-2v4"/>
            </svg>
          </button>
          <button type="button" class="g-btn" :title="group.add" :aria-label="group.add" @click="onCreate(group.chat)">
            <svg v-if="group.chat" viewBox="0 0 24 24" style="width:16px;height:16px" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M7 20.1 2.5 21.5 3.9 17A9.5 9.5 0 1 1 7 20.1Z"/>
              <path d="M12 8v8M8 12h8"/>
            </svg>
            <svg v-else viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>
          </button>
        </div>
        <div class="sidebar-fold" :inert="collapsed[group.key]">
          <div>
            <div v-for="bucket in group.buckets" :key="bucket.folder?.id || 'root'" :class="{ 'req-folder': bucket.folder }">
              <div v-if="bucket.folder" class="folder-row">
                <button class="folder-toggle" type="button" :aria-expanded="!bucket.folder.collapsed" :title="bucket.folder.name" @click="toggleGroup(bucket.folder)">
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="m6 4 4 4-4 4"/></svg>
                  <span>{{ bucket.folder.name }}</span><small>{{ bucket.items.length }}</small>
                </button>
                <button type="button" class="g-btn folder-edit" aria-label="管理分组" title="管理分组" @click="editGroup(bucket.folder)">···</button>
                <button type="button" class="g-btn folder-add" :aria-label="`在${bucket.folder.name}下新建需求`" title="在分组下新建需求" @click="onCreate(false, bucket.folder.id)">
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>
                </button>
              </div>
              <div v-else-if="!group.chat && S.requirementGroups.length" class="ungrouped-title">未分组</div>
              <div class="sidebar-fold" :inert="!!bucket.folder?.collapsed">
                <div class="folder-items">
                  <div v-if="!bucket.items.length" class="empty-hint">{{ group.chat ? '暂无自由会话' : '暂无需求' }}</div>
                  <div v-for="s in bucket.items" :key="s.id"
                       class="req-card" tabindex="0" @keydown.enter.self="onSelect(s)" @keydown.space.self.prevent="onSelect(s)"
                       :class="{ active: !S.scheduleOpen && s.id === S.activeId }"
                       @click="onSelect(s)">
                    <div class="req-card-top">
                      <span class="req-dot" :class="dotClass(s)" :title="group.chat ? group.title : stageLabel(s)"></span>
                      <input v-if="renaming === s.id" :ref="setRenameInput" v-model="renameText" class="g-rename" maxlength="60"
                             @click.stop @keydown.enter="onRenameEnter($event, s.id)" @keydown.esc="renaming = null"
                             @blur="commitRename(s.id)" />
                      <span v-else class="req-name" :title="s.name" @dblclick.stop="beginRename(s)">{{ s.name }}</span>
                      <span class="req-actions" @click.stop>
                        <button v-if="!group.chat && S.requirementGroups.length" type="button" class="g-btn" title="移动到分组" aria-label="移动到分组" @click="openMove(s)">
                          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M2 4h6l2 2h8v10H2Z M7 11h6m-3-3 3 3-3 3"/></svg>
                        </button>
                        <button type="button" class="g-btn" title="重命名" aria-label="重命名" @click="beginRename(s)">
                          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11.3 2.7l2 2-8 8-2.9.9.9-2.9 8-8z"/></svg>
                        </button>
                        <button type="button" class="g-btn danger" :title="group.remove" :aria-label="group.remove" @click="onDelete(s)">
                          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>
                        </button>
                      </span>
                    </div>
                    <span v-if="!group.chat" class="req-stage">{{ stageLabel(s) }}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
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
        <svg width="17" height="17" viewBox="0 0 20 20" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none" aria-hidden="true">
          <path v-if="themeState.mode === 'dark'" d="M17 12A7.5 7.5 0 0 1 8 3a7.5 7.5 0 1 0 9 9Z"/>
          <g v-else><circle cx="10" cy="10" r="3.5"/><path d="M10 1v2m0 14v2M1 10h2m14 0h2M3.6 3.6 5 5m10 10 1.4 1.4M3.6 16.4 5 15M15 5l1.4-1.4"/></g>
        </svg>
        <span class="tt-track"><span class="tt-knob"></span></span>
      </div>
    </div>
  </aside>

  <!-- 需求与分组共用命名弹窗。 -->
  <div v-if="S.createOpen" class="modal-overlay" @click.self="cancelCreate">
    <div class="modal modal-create" role="dialog" aria-modal="true" aria-labelledby="create-modal-title" @keydown.esc.stop.prevent="cancelCreate">
      <div class="modal-header">
        <h2 id="create-modal-title">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <path d="M10 4v12M4 10h12"/>
          </svg>
          {{ dialogTitle }}
        </h2>
        <button type="button" class="modal-close" title="取消 (Esc)" aria-label="关闭" @click="cancelCreate">✕</button>
      </div>
      <div class="modal-body">
        <div v-if="!moving" class="config-group">
          <label for="create-req-name">{{ editingGroup ? '分组名称' : '需求名称' }}</label>
          <input id="create-req-name" ref="createInput" v-model="newName" type="text" :placeholder="editingGroup ? '例如：订单管理' : '例如：下单叠加优惠券'"
                 maxlength="60" @keydown.enter="onCreateEnter" />
          <p v-if="error" class="create-hint" role="alert" style="color:var(--red)">{{ error }}</p>
          <p v-else-if="!editingGroup" class="create-hint">创建后可以自由讨论，也可以让 MaiLuo 根据名称起草文档。</p>
        </div>
        <div v-if="!editingGroup && S.requirementGroups.length" class="config-group">
          <label for="req-folder-select">所属分组</label>
          <select id="req-folder-select" ref="folderSelect" v-model="folderId">
            <option value="">未分组</option>
            <option v-for="folder in S.requirementGroups" :key="folder.id" :value="folder.id">{{ folder.name }}</option>
          </select>
        </div>
      </div>
      <div class="modal-footer">
        <button v-if="editingGroup?.id" type="button" class="btn-ghost remove-folder" @click="removeGroup">删除分组</button>
        <button type="button" class="btn-ghost" @click="cancelCreate">取消</button>
        <button type="button" class="btn-primary" style="padding:9px 22px" @click="confirmCreate">{{ moving ? '移动' : editingGroup ? (editingGroup.id ? '保存' : '创建分组') : '创建需求' }}</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, nextTick, watch } from 'vue';
import { S, createRequirement, createFreeChat, renameRequirement, deleteRequirement, switchSession, implementing,
  persistSessions, saveRequirementGroup, removeRequirementGroup, moveRequirement } from '../store.js';
import { STAGE_LABELS } from '../session-key.js';
import { themeState, toggleTheme } from '../theme.js';

const collapsed = ref({
  requirements: localStorage.getItem('mailuo.sidebar.requirements') === 'collapsed',
  chats: localStorage.getItem('mailuo.sidebar.chats') === 'collapsed',
});

function setCollapsed(key, value) {
  collapsed.value[key] = value;
  localStorage.setItem(`mailuo.sidebar.${key}`, value ? 'collapsed' : 'expanded');
}

const groups = computed(() => {
  const folders = S.requirementGroups.map(folder => ({ folder, items: [] }));
  const byId = new Map(folders.map(bucket => [bucket.folder.id, bucket]));
  const ungrouped = { items: [] };
  const chats = { items: [] };
  for (const session of S.sessions) {
    const bucket = session.freeChat ? chats : byId.get(session.groupId) || ungrouped;
    bucket.items.push(session);
  }
  if (!folders.length || ungrouped.items.length) folders.push(ungrouped);
  return [
    { key: 'requirements', title: '需求列表', add: '新建需求', remove: '删除需求', chat: false, buckets: folders },
    { key: 'chats', title: '自由会话', add: '新建自由会话', remove: '删除会话', chat: true, buckets: [chats] },
  ];
});

function toggleGroup(folder) {
  folder.collapsed = !folder.collapsed;
  persistSessions();
}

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

const newName = ref('');
const createInput = ref(null);
const folderSelect = ref(null);
const folderId = ref('');
const editingGroup = ref(null);
const moving = ref(null);
const error = ref('');
const dialogTitle = computed(() => {
  if (moving.value) return '移动需求';
  if (!editingGroup.value) return '新建需求';
  return editingGroup.value.id ? '管理分组' : '新建分组';
});

watch(() => S.createOpen, open => {
  if (!open) return;
  newName.value = editingGroup.value?.name || '';
  error.value = '';
  nextTick(() => (createInput.value || folderSelect.value)?.focus());
});

function editGroup(folder = {}) {
  editingGroup.value = folder;
  S.createOpen = true;
}

function removeGroup() {
  const folder = editingGroup.value;
  if (!window.confirm(`删除分组「${folder.name}」？其中的需求将保留并移至未分组。`)) return;
  removeRequirementGroup(folder.id);
  cancelCreate();
}

function openMove(session) {
  moving.value = session;
  folderId.value = session.groupId || '';
  S.createOpen = true;
}

function onCreate(chat, id = '') {
  if (!S.config.root) { S.configOpen = true; return; }
  if (!confirmSwitchIfBusy(-1)) return;
  if (chat) {
    if (createFreeChat()) { S.scheduleOpen = false; setCollapsed('chats', false); }
    return;
  }
  folderId.value = id;
  S.createOpen = true;
}

function cancelCreate() {
  S.createOpen = false;
  editingGroup.value = null;
  moving.value = null;
  folderId.value = '';
}

function confirmCreate() {
  if (editingGroup.value) {
    error.value = saveRequirementGroup(newName.value, editingGroup.value.id);
    if (error.value) return;
    setCollapsed('requirements', false);
  } else if (moving.value) {
    moveRequirement(moving.value.id, folderId.value);
  } else {
    if (createRequirement(newName.value, '', folderId.value)) { S.scheduleOpen = false; setCollapsed('requirements', false); }
  }
  cancelCreate();
}

/** 输入法组字时的回车是上屏，不能当成提交。 */
function onCreateEnter(event) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  confirmCreate();
}

function onSelect(s) {
  if (!confirmSwitchIfBusy(s.id)) return;
  S.scheduleOpen = false;
  if (s.id === S.activeId) return;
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
  if (s.freeChat && !window.confirm(`确定从列表中删除自由会话「${s.name}」吗？`)) return;
  if (s.id === S.activeId && S.analyzing) {
    if (!window.confirm(`需求「${s.name}」正在执行中，确定删除吗？`)) return;
  } else if (hasSessionContent(s)
    && !window.confirm(`确定删除需求「${s.name}」及其讨论记录、文档和阶段产物吗？`)) {
    return;
  }
  deleteRequirement(s.id);
}
</script>
