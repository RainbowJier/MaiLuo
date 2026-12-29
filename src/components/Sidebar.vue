<template>
  <aside class="sidebar" :class="{ closed: !S.sidebarOpen }" :inert="!S.sidebarOpen">
    <header class="sidebar-brand">
      <div class="brand-seal" aria-hidden="true">
        <svg class="brand-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4.5 17.5V8.3a2 2 0 0 1 3.62-1.18L12 13.4l3.88-6.28A2 2 0 0 1 19.5 8.3v9.2"/>
          <circle cx="4.5" cy="17.5" r="1.35" fill="currentColor" stroke="none"/>
          <circle cx="12" cy="13.4" r="1.35" fill="currentColor" stroke="none"/>
          <circle cx="19.5" cy="17.5" r="1.35" fill="currentColor" stroke="none"/>
        </svg>
      </div>
      <span class="logo-name">MaiLuo</span>
      <span class="brand-ver">2.0</span>
      <button type="button" class="g-btn project-card" aria-label="配置项目" :title="`配置项目 · ${S.config.root || '未配置项目'}`" @click="S.configOpen = true">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M2.5 5.5c0-.6.4-1 1-1h4l1.5 2h7.5c.6 0 1 .4 1 1v7c0 .6-.4 1-1 1h-13c-.6 0-1-.4-1-1v-9z"/>
        </svg>
      </button>
    </header>

    <button type="button" class="rail-search" data-testid="open-palette" aria-label="快捷命令 (Ctrl+K)" title="搜索需求、阶段或快捷命令 (Ctrl+K)" @click="openPalette">
      <svg viewBox="0 0 18 18" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="8" cy="8" r="5"/><path d="m11.8 11.8 3.2 3.2"/>
      </svg>
      <span class="rail-search-text">搜索或跳转…</span>
      <kbd class="rail-search-kbd">Ctrl K</kbd>
    </button>

    <button class="schedule-entry" data-testid="schedule-open" :aria-pressed="S.scheduleOpen" @click="toggleSchedule">
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
        <path d="M2 5h16M2 10h8M7 15h11M5 3v4m3 1v4m6 1v4"/>
      </svg>
      <span>任务排期</span>
    </button>
    <button class="schedule-entry" data-testid="server-open" :aria-pressed="S.serverOpen" @click="toggleServer">
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
        <rect x="2.5" y="3" width="15" height="6" rx="1.5"/>
        <rect x="2.5" y="11" width="15" height="6" rx="1.5"/>
        <path d="M5.5 6h.1M5.5 14h.1M9 6h5M9 14h5"/>
      </svg>
      <span>服务器连接</span>
    </button>
    <div class="sidebar-divider" aria-hidden="true"></div>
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
                  <TransitionGroup v-else name="list-flip" tag="div" class="req-list-group">
                    <div v-for="s in bucket.items" :key="s.id"
                         class="req-card" tabindex="0" @keydown.enter.self="onSelect(s)" @keydown.space.self.prevent="onSelect(s)"
                         :class="{ active: !S.scheduleOpen && !S.serverOpen && s.id === S.activeId, 'is-chat': group.chat }"
                         @click="onSelect(s)">
                      <div class="req-card-top">
                        <span v-if="group.chat || dotClass(s) === 'running' || dotClass(s) === 'error'" class="req-dot" :class="dotClass(s)" :title="group.chat ? group.title : stageLabel(s)"></span>
                        <svg v-else class="req-ring" viewBox="0 0 16 16" aria-hidden="true" :title="stageLabel(s)">
                          <circle cx="8" cy="8" r="5.5" fill="none" stroke="var(--border)" stroke-width="1.8"/>
                          <circle cx="8" cy="8" r="5.5" fill="none" :stroke="stageDoneCount(s) >= 5 ? 'var(--green)' : 'var(--accent)'" stroke-width="1.9"
                                  stroke-linecap="round" :stroke-dasharray="`${(stageDoneCount(s) / 5) * 34.56} 34.56`" transform="rotate(-90 8 8)"/>
                        </svg>
                        <input v-if="renaming === s.id" :ref="setRenameInput" v-model="renameText" class="g-rename" maxlength="60"
                               @click.stop @keydown.enter="onRenameEnter($event, s.id)" @keydown.esc="renaming = null"
                               @blur="commitRename(s.id)" />
                        <span v-else class="req-name" :title="s.name" @dblclick.stop="beginRename(s)">{{ s.name }}</span>
                        <span v-if="!group.chat && renaming !== s.id" class="req-progress mono" :title="stageLabel(s)">{{ stageDoneCount(s) }}/5</span>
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
                      <span v-if="!group.chat && (dotClass(s) === 'running' || dotClass(s) === 'error')" class="req-stage">{{ stageLabel(s) }}</span>
                    </div>
                  </TransitionGroup>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </nav>

    <div class="sidebar-footer">
      <button ref="envBtn" type="button" class="user-info user-info-btn" popovertarget="env-status-pop"
              aria-label="查看工作区与环境状态" title="点击查看工作区与 Pi 状态">
        <div class="avatar">{{ projectInitial }}</div>
        <div class="user-meta">
          <p class="user-name" :title="S.config.root || 'MaiLuo Studio'">{{ projectName }}</p>
          <p class="user-status" :class="{ bad: !S.claudeOk }">
            {{ S.claudeOk ? `Pi ${S.claudeVersion.split(' ')[0]} 就绪` : 'Pi 未检测到' }}
          </p>
        </div>
      </button>
      <div id="env-status-pop" ref="envPop" popover="auto" class="env-popover" role="region" aria-label="工作区与运行环境" @beforetoggle="onEnvBeforeToggle">
        <div class="env-pop-head">
          <strong>运行环境</strong>
          <span class="env-pop-badge" :class="S.claudeOk ? 'ok' : 'bad'">{{ S.claudeOk ? 'Pi 已就绪' : 'Pi 未检测到' }}</span>
        </div>
        <div class="env-pop-row">
          <span class="env-pop-label">当前项目</span>
          <span class="env-pop-value mono" :title="S.config.root || '未配置'">{{ S.config.root || '未配置项目目录' }}</span>
        </div>
        <div class="env-pop-row">
          <span class="env-pop-label">Pi CLI</span>
          <span class="env-pop-value">{{ S.claudeOk ? S.claudeVersion : '未检测到可执行文件，请检查 PATH' }}</span>
        </div>
        <div class="env-pop-actions">
          <button type="button" class="btn-secondary btn-sm" @click="openConfigFromPop">切换项目</button>
          <button type="button" class="btn-tertiary btn-sm" @click="openPaletteFromPop">快捷命令 <kbd>Ctrl K</kbd></button>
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
  <Transition name="confirm-pop">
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
            <input id="create-req-name" ref="createInput" v-model="newName" type="text" :placeholder="editingGroup ? '例如：用户与权限' : '例如：下单叠加优惠券'"
                   :maxlength="editingGroup ? 30 : 60" @input="error = ''" @keydown.enter="onCreateEnter" />
            <p v-if="error" class="create-hint error">{{ error }}</p>
            <p v-else-if="!editingGroup" class="create-hint">创建后可以自由讨论，也可以让 MaiLuo 根据名称起草文档。</p>
          </div>
          <div v-if="!editingGroup && S.requirementGroups.length" class="config-group">
            <label for="req-folder-select">所属分组</label>
            <AppSelect id="req-folder-select" ref="folderSelect" v-model="folderId" block aria-label="所属分组" :options="folderOptions" />
          </div>
        </div>
        <div class="modal-footer">
          <button v-if="editingGroup?.id" type="button" class="btn-tertiary remove-folder" @click="removeGroup">删除分组</button>
          <button type="button" class="btn-secondary" @click="cancelCreate">取消</button>
          <button type="button" class="btn-primary" style="padding:9px 22px" @click="confirmCreate">{{ moving ? '移动' : editingGroup ? (editingGroup.id ? '保存' : '创建分组') : '创建需求' }}</button>
        </div>
      </div>
    </div>
  </Transition>
</template>

<script setup>
import { ref, computed, nextTick, watch } from 'vue';
import { S, createRequirement, createFreeChat, renameRequirement, deleteRequirement, switchSession, implementing,
  persistSessions, saveRequirementGroup, removeRequirementGroup, moveRequirement } from '../store.js';
import { STAGE_LABELS, isDiscussionComplete } from '../session-key.js';
import { themeState, toggleTheme } from '../theme.js';
import { askConfirm } from '../ui/confirm.js';
import AppSelect from './AppSelect.vue';

const envBtn = ref(null);
const envPop = ref(null);

const projectName = computed(() => {
  const root = String(S.config.root || '').replace(/[\\/]+$/, '');
  return root.split(/[\\/]/).filter(Boolean).pop() || 'MaiLuo Studio';
});
const projectInitial = computed(() => (projectName.value[0] || 'M').toUpperCase());

function stageDoneCount(s) {
  if (!s || s.freeChat) return 0;
  let n = 0;
  if (isDiscussionComplete(s)) n++;
  if (s.stages?.dbDesign?.confirmed) n++;
  if (s.stages?.codeDesign?.confirmed) n++;
  if (s.stages?.tasks?.confirmed) n++;
  if (s.stages?.implement?.confirmed) n++;
  return n;
}

function openPalette() {
  window.dispatchEvent(new CustomEvent('mailuo:open-palette'));
}
function openConfigFromPop() {
  envPop.value?.hidePopover?.();
  S.configOpen = true;
}
function openPaletteFromPop() {
  envPop.value?.hidePopover?.();
  openPalette();
}
function onEnvBeforeToggle(ev) {
  if (ev.newState !== 'open') return;
  nextTick(() => {
    const btn = envBtn.value;
    const pop = envPop.value;
    if (!btn || !pop) return;
    const r = btn.getBoundingClientRect();
    const w = pop.offsetWidth || 264;
    const h = pop.offsetHeight || 160;
    const left = Math.max(10, Math.min(window.innerWidth - w - 10, r.left));
    const top = Math.max(10, r.top - h - 10);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  });
}

const folderOptions = computed(() => [
  { value: '', label: '未分组' },
  ...S.requirementGroups.map(folder => ({ value: folder.id, label: folder.name })),
]);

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

async function confirmSwitchIfBusy(targetId) {
  if (!S.analyzing || targetId === S.activeId) return true;
  return askConfirm({
    title: '切换需求',
    message: '当前需求正在执行阶段任务，切换会中止正在运行的终端进程。确认切换吗？',
    confirmText: '确认切换',
    danger: true,
  });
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

async function removeGroup() {
  const folder = editingGroup.value;
  const ok = await askConfirm({
    title: '删除分组',
    message: `删除分组「${folder.name}」？其中的需求将保留并移至未分组。`,
    confirmText: '确认删除',
    danger: true,
  });
  if (!ok) return;
  removeRequirementGroup(folder.id);
  cancelCreate();
}

function openMove(session) {
  moving.value = session;
  folderId.value = session.groupId || '';
  S.createOpen = true;
}

function toggleSchedule() {
  const next = !S.scheduleOpen;
  S.scheduleOpen = next;
  if (next) S.serverOpen = false;
}

function toggleServer() {
  const next = !S.serverOpen;
  S.serverOpen = next;
  if (next) S.scheduleOpen = false;
}

async function onCreate(chat, id = '') {
  if (!S.config.root) { S.configOpen = true; return; }
  if (!(await confirmSwitchIfBusy(-1))) return;
  if (chat) {
    if (createFreeChat()) { S.scheduleOpen = false; S.serverOpen = false; setCollapsed('chats', false); }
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
    if (createRequirement(newName.value, '', folderId.value)) { S.scheduleOpen = false; S.serverOpen = false; setCollapsed('requirements', false); }
  }
  cancelCreate();
}

/** 输入法组字时的回车是上屏，不能当成提交。 */
function onCreateEnter(event) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  confirmCreate();
}

async function onSelect(s) {
  if (!(await confirmSwitchIfBusy(s.id))) return;
  S.scheduleOpen = false;
  S.serverOpen = false;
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

async function onDelete(s) {
  if (s.freeChat) {
    const ok = await askConfirm({
      title: '删除自由会话',
      message: `确定从列表中删除自由会话「${s.name}」吗？`,
      confirmText: '确认删除',
      danger: true,
    });
    if (!ok) return;
  } else if (s.id === S.activeId && S.analyzing) {
    const ok = await askConfirm({
      title: '删除执行中的需求',
      message: `需求「${s.name}」正在执行中，确定删除吗？`,
      confirmText: '确认删除',
      danger: true,
    });
    if (!ok) return;
  } else if (hasSessionContent(s)) {
    const ok = await askConfirm({
      title: '删除需求',
      message: `确定删除需求「${s.name}」及其讨论记录、文档和阶段产物吗？`,
      confirmText: '确认删除',
      danger: true,
    });
    if (!ok) return;
  }
  deleteRequirement(s.id);
}
</script>
