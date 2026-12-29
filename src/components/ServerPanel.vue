<template>
  <section class="server-panel" data-testid="server-panel">
    <TitleBar>
      <button class="btn-icon menu-btn" title="切换侧栏 (Ctrl+\)" :aria-expanded="S.sidebarOpen" @click="S.sidebarOpen = !S.sidebarOpen">
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="2" y="3" width="16" height="14" rx="2.5"/><path d="M7.5 3v14"/></svg>
      </button>
      <div class="crumb">
        <span v-if="projectName" class="crumb-proj" :title="S.config.root">{{ projectName }}</span>
        <span v-if="projectName" class="crumb-sep" aria-hidden="true">/</span>
        <strong class="crumb-title">服务器连接</strong>
        <span class="crumb-tag">SSH</span>
      </div>
      <div class="detail-actions">
        <button class="btn-icon" title="关闭服务器面板" aria-label="关闭服务器面板" @click="emit('close')">
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 4l12 12M4 16 16 4"/></svg>
        </button>
      </div>
    </TitleBar>

    <div class="server-tabs-bar">
      <div class="server-tabs" role="tablist" aria-label="服务器工作区" @keydown="onTablistKeydown">
        <span v-if="!sessions.length" class="server-tabs-empty">还没有服务器连接</span>
        <div
          v-for="(session, idx) in sessions"
          :key="session.key"
          class="server-tab-wrap"
          :class="{ active: activeKey === session.key }"
        >
          <button
            :ref="el => setTabRef(session.key, el)"
            type="button"
            class="server-tab"
            role="tab"
            :aria-selected="activeKey === session.key"
            :tabindex="activeKey === session.key ? 0 : -1"
            :title="session.label"
            data-testid="server-tab"
            @click="selectSession(session, { focusTerminal: true })"
          >
            <span class="server-status-dot" :class="session.status" aria-hidden="true" />
            <span class="server-tab-label">{{ session.label }}</span>
            <span v-if="session.aiStatus === 'approval'" class="server-tab-ai is-approval">待确认</span>
            <span v-else-if="session.aiStatus === 'awaiting-scope'" class="server-tab-ai">待授权</span>
            <span v-else-if="session.aiBusy" class="server-tab-ai">AI 执行中</span>
          </button>
          <button
            type="button"
            class="server-tab-close"
            :aria-label="`断开 ${session.label}`"
            title="断开此服务器"
            data-testid="server-tab-close"
            @click="removeSession(session)"
          >×</button>
        </div>
      </div>
      <button type="button" class="btn-secondary server-add" data-testid="server-add" @click="openDialog">
        ＋ 连接服务器
      </button>
    </div>

    <div class="server-content">
      <aside class="server-assistant">
        <ServerAiPanel
          ref="aiPanel"
          :server="activeServer"
          :servers="serverSummaries"
          :active="active"
          @status-change="onAiStatusChange"
        />
      </aside>

      <main class="server-workspace" aria-label="远程终端">
        <div class="server-screens">
          <div v-if="!sessions.length" class="server-empty">
            <svg class="server-empty-svg" width="66" height="56" viewBox="0 0 72 62" fill="none" aria-hidden="true">
              <rect x="5" y="6" width="62" height="48" rx="8" stroke="currentColor" stroke-opacity=".5" stroke-width="1.5"/>
              <path d="M5 19h62" stroke="currentColor" stroke-opacity=".35"/>
              <path d="m19 29 7 6-7 6M32 41h18" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            <h3>准备好连接</h3>
            <p>点击右上角「连接服务器」，填写登录信息。连接后可继续添加其他服务器。</p>
            <button type="button" class="btn-secondary" data-testid="server-empty-connect" @click="openDialog">连接第一台服务器</button>
          </div>
          <div
            v-for="session in sessions"
            v-show="activeKey === session.key"
            :key="session.key"
            class="server-screen"
            role="tabpanel"
          >
            <!-- Keep disconnect/error banner outside the terminal canvas so scrollback remains selectable. -->
            <div v-if="session.status === 'closed' || session.status === 'error'" class="server-terminal-banner" :class="session.status" role="status">
              <span>{{ session.error || statusText(session.status) }}（可继续滚屏或复制上方历史输出）</span>
              <button type="button" class="btn-secondary btn-sm" @click="removeSession(session, true)">关闭标签</button>
            </div>
            <div v-if="session.terminalNotice" class="server-terminal-banner error" role="alert">
              <span>{{ session.terminalNotice }}</span>
              <button type="button" class="btn-secondary btn-sm" @click="session.terminalNotice = ''">知道了</button>
            </div>
            <div :ref="el => setTerminalElement(session, el)" class="server-terminal" @click="session.terminal?.focus()" />
            <div v-if="!['connected', 'closed', 'error'].includes(session.status)" class="server-terminal-message" role="status">
              <span>{{ session.error || statusText(session.status) }}</span>
            </div>
          </div>
        </div>
        <div class="server-terminal-foot">
          <span v-if="activeSession" class="server-foot-status">
            <span class="server-status-dot" :class="activeSession.status" aria-hidden="true" />
            <span>{{ statusText(activeSession.status) }}</span>
            <span class="server-foot-sep">·</span>
            <span>{{ activeSession.label }}</span>
          </span>
          <span v-else>未连接服务器</span>
          <span>密码经系统加密保存 · 不发送给 AI</span>
        </div>
      </main>
    </div>

    <Teleport to="body">
      <div v-if="props.active && dialog" class="server-dialog-backdrop" @click.self="cancelDialog">
        <section
          v-if="dialog === 'connect'"
          ref="dialogEl"
          class="server-dialog server-connect-dialog"
          data-testid="server-connect-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="server-connect-title"
          @keydown="onDialogTabTrap"
        >
          <div class="server-eyebrow">SSH CONNECTION</div>
          <h2 id="server-connect-title">连接服务器</h2>
          <p>填写登录信息或选择项目内已保存的服务器。连接前需要核对服务器指纹，确认后才会发送密码。</p>

          <div v-if="savedProfiles.length" class="server-saved" data-testid="server-saved-list">
            <div class="server-saved-head">
              <span>已保存服务器（当前项目）</span>
              <button v-if="selectedProfileId" type="button" class="server-saved-reset" @click="clearSelectedProfile">改为新连接</button>
            </div>
            <div class="server-saved-items">
              <div
                v-for="item in savedProfiles"
                :key="item.id"
                class="server-saved-row"
                :class="{ selected: selectedProfileId === item.id }"
                data-testid="server-saved-item"
              >
                <button
                  type="button"
                  class="server-saved-select"
                  :disabled="!!pending"
                  @click="pickProfile(item)"
                >
                  <strong>{{ item.username }} @ {{ item.host }}:{{ item.port }}</strong>
                  <span class="server-saved-badge" :class="{ ok: item.hasPassword }">{{ item.hasPassword ? '已存密码' : '未存密码' }}</span>
                </button>
                <button
                  v-if="item.hasPassword"
                  type="button"
                  class="btn-secondary btn-sm server-saved-go"
                  data-testid="server-saved-connect"
                  :disabled="!!pending"
                  @click="quickConnectProfile(item)"
                >连接</button>
                <button
                  type="button"
                  class="server-saved-del"
                  :aria-label="`删除已保存的 ${item.username} @ ${item.host}:${item.port}`"
                  title="删除已保存配置"
                  data-testid="server-saved-delete"
                  :disabled="!!pending"
                  @click="deleteProfile(item)"
                >×</button>
              </div>
            </div>
          </div>

          <form class="server-form" @submit.prevent="connect()">
            <div class="server-form-pair">
              <label>
                主机地址
                <input ref="hostInput" v-model.trim="form.host" required autocomplete="off" placeholder="例如 192.168.1.10" data-testid="server-host" :disabled="!!pending" @input="onEndpointInput">
              </label>
              <label>
                端口
                <input v-model.number="form.port" required type="number" min="1" max="65535" data-testid="server-port" :disabled="!!pending" @input="onEndpointInput">
              </label>
            </div>
            <label>
              用户名
              <input v-model.trim="form.username" required autocomplete="off" placeholder="例如 root 或 deploy" data-testid="server-username" :disabled="!!pending" @input="onEndpointInput">
            </label>
            <label>
              登录密码
              <div class="server-pw">
                <input
                  ref="passwordInput"
                  v-model="form.password"
                  :required="!usingSavedPassword"
                  :type="showPassword ? 'text' : 'password'"
                  autocomplete="new-password"
                  :placeholder="usingSavedPassword ? '已加密保存，留空直接使用（输入可更新）' : '输入服务器密码'"
                  data-testid="server-password"
                  :disabled="!!pending"
                >
                <button type="button" class="server-reveal" :aria-label="showPassword ? '隐藏密码' : '显示密码'" @click="showPassword = !showPassword">
                  {{ showPassword ? '隐藏' : '显示' }}
                </button>
              </div>
            </label>
            <label class="server-save-check" :class="{ disabled: !canSaveToProject || !!pending }">
              <input
                v-model="saveToProject"
                type="checkbox"
                data-testid="server-save-project"
                :disabled="!canSaveToProject || !!pending"
              >
              <span>保存连接和密码到当前项目（系统加密）</span>
            </label>
            <p class="server-hint">{{ passwordHint }}</p>
            <p v-if="profilesError" class="server-error" role="alert">{{ profilesError }}</p>
            <p v-if="dialogError" class="server-error" role="alert">{{ dialogError }}</p>
            <div class="server-dialog-actions">
              <button type="button" class="btn-secondary" @click="cancelDialog">取消</button>
              <button type="submit" class="btn-primary" data-testid="server-connect-submit" :disabled="!!pending">
                {{ pending ? '正在获取指纹…' : '连接' }}
              </button>
            </div>
          </form>
        </section>

        <section
          v-else
          ref="dialogEl"
          class="server-dialog"
          data-testid="server-fingerprint-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="server-fingerprint-title"
          @keydown="onDialogTabTrap"
        >
          <div class="server-eyebrow">{{ pending?.changed ? 'HOST KEY CHANGED' : 'VERIFY HOST' }}</div>
          <h2 id="server-fingerprint-title">{{ pending?.changed ? '服务器指纹已变更' : '确认服务器指纹' }}</h2>
          <p v-if="pending?.changed" class="server-fingerprint-warn" role="alert">
            警告：{{ pending?.label }} 返回的指纹与之前信任的记录不一致，可能存在中间人攻击或服务器重装。请通过可信渠道确认后再继续！
          </p>
          <p v-else>请通过可信渠道核对 {{ pending?.label }} 的指纹。确认后才会发送密码并继续连接。</p>
          <div v-if="pending?.changed" class="server-fp-compare">
            <small>原指纹</small>
            <code class="server-fingerprint old" dir="ltr">{{ escapeText(pending?.previousFingerprint) }}</code>
            <small>新指纹</small>
          </div>
          <code class="server-fingerprint" dir="ltr">{{ escapeText(pending?.fingerprint) }}</code>
          <p v-if="dialogError" class="server-error" role="alert">{{ dialogError }}</p>
          <div class="server-dialog-actions">
            <button ref="fingerprintCancelBtn" type="button" class="btn-secondary" @click="cancelDialog">取消连接</button>
            <button
              type="button"
              class="btn-primary"
              data-testid="server-fingerprint-accept"
              :disabled="pending?.status === 'confirming'"
              @click="confirmFingerprint"
            >
              {{ pending?.status === 'confirming' ? '正在确认…' : (pending?.changed ? '确认新指纹并继续' : '指纹一致，继续') }}
            </button>
          </div>
        </section>
      </div>
    </Teleport>
  </section>
</template>

<script setup>
import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import '../styles/server.css';
import { S } from '../store.js';
import { askConfirm, confirmState } from '../ui/confirm.js';
import TitleBar from './TitleBar.vue';
import ServerAiPanel from './ServerAiPanel.vue';

const props = defineProps({ active: { type: Boolean, default: false } });
const emit = defineEmits(['close']);

const projectName = computed(() => S.config.root?.split(/[\\/]/).filter(Boolean).pop() || S.config.root || '');
const sessions = ref([]);
const activeKey = ref(null);
const activeSession = computed(() => sessions.value.find(s => s.key === activeKey.value) || null);
const serverSummaries = computed(() => sessions.value.filter(s => s.id).map(s => ({
  id: s.id,
  host: s.host,
  port: s.port,
  username: s.username,
  status: s.status,
})));
const activeServer = computed(() => activeSession.value && activeSession.value.id
  ? {
      id: activeSession.value.id,
      host: activeSession.value.host,
      port: activeSession.value.port,
      username: activeSession.value.username,
      status: activeSession.value.status,
    }
  : null);

const aiPanel = ref(null);
const hostInput = ref(null);
const passwordInput = ref(null);
const dialogEl = ref(null);
const fingerprintCancelBtn = ref(null);
const tabRefs = new Map();
const form = reactive({ host: '', port: 22, username: '', password: '' });
const savedProfiles = ref([]);
const selectedProfileId = ref('');
const encryptionAvailable = ref(true);
const saveToProject = ref(false);
const profilesError = ref('');
const showPassword = ref(false);
const dialog = ref('');
const dialogError = ref('');
const pending = shallowRef(null);
const MAX_BUFFER = 1024 * 1024;
const MAX_WRITE_CHARS = 1048576;
let sequence = 0;
let profilesReqSeq = 0;
let disposed = false;
let unsubscribe = null;
let themeObserver = null;
let lastFocusedEl = null;

const selectedProfile = computed(() => savedProfiles.value.find(p => p.id === selectedProfileId.value) || null);
const usingSavedPassword = computed(() => !!selectedProfile.value?.hasPassword);
const canSaveToProject = computed(() => !!S.config.root && encryptionAvailable.value);
const passwordHint = computed(() => {
  if (!S.config.root) return '请先在左侧选择项目目录；未选择时密码仅用于本次连接，不会保存或发送给 AI。';
  if (!encryptionAvailable.value) return '当前系统不支持安全加密存储，密码仅用于本次连接，不会保存或发送给 AI。';
  if (saveToProject.value) return '连接成功后将使用系统加密保存至项目 .MaiLuo/servers.json（自动写入 .gitignore），绝不发送给 AI。';
  return usingSavedPassword.value
    ? '当前将使用项目内已加密保存的密码连接；勾选上方选项并输入新密码可更新。'
    : '本次不保存密码；密码不会写入项目或发送给 AI。';
});

function setTabRef(key, el) {
  if (el) tabRefs.set(key, el);
  else tabRefs.delete(key);
}

function escapeText(value) {
  return String(value || '').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function cleanError(err) {
  return String(err?.message || '').replace(/^Error invoking remote method .*?: (?:\w*Error: )?/, '');
}

const statusText = status => ({
  connecting: '正在连接',
  fingerprint: '等待确认指纹',
  confirming: '正在确认指纹',
  waiting: '正在建立终端',
  connected: '已连接',
  closed: '连接已断开',
  error: '连接失败',
})[status] || '未连接';

function getTerminalTheme() {
  const isDark = document.documentElement.dataset.theme === 'dark';
  return isDark
    ? { background: '#24212b', foreground: '#f6efe6', cursor: '#f1ab84', selectionBackground: '#f1ab8455' }
    : { background: '#f8f7f3', foreground: '#302d29', cursor: '#b45233', selectionBackground: '#b452332e' };
}

function ignoreFailure(promise) { Promise.resolve(promise).catch(() => {}); }
function disconnectId(id) { try { ignoreFailure(window.api?.serverDisconnect?.(id)); } catch {} }
function stop(session) {
  if (!session || session.stopped) return;
  session.stopped = true;
  if (session.id != null) {
    if (!session.accepted) {
      try { ignoreFailure(window.api?.serverConfirm?.({ id: session.id, accept: false })); } catch {}
    }
    disconnectId(session.id);
  } else if (session.requestId) {
    try { ignoreFailure(window.api?.serverCancel?.(session.requestId)); } catch {}
  }
}

function restoreDialogFocus() {
  if (lastFocusedEl && typeof lastFocusedEl.focus === 'function' && props.active) {
    const target = lastFocusedEl;
    lastFocusedEl = null;
    nextTick(() => target.focus());
  } else {
    lastFocusedEl = null;
  }
}

function onDialogTabTrap(event) {
  if (event.key !== 'Tab' || !dialogEl.value) return;
  const focusable = [...dialogEl.value.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')];
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

async function loadProfiles() {
  if (!window.api?.serverProfilesList) return;
  const seq = ++profilesReqSeq;
  profilesError.value = '';
  try {
    const res = await window.api.serverProfilesList(S.config.root || '');
    if (disposed || seq !== profilesReqSeq) return;
    encryptionAvailable.value = res?.encryptionAvailable !== false;
    savedProfiles.value = Array.isArray(res?.profiles) ? res.profiles : [];
    if (selectedProfileId.value && !savedProfiles.value.some(p => p.id === selectedProfileId.value)) {
      selectedProfileId.value = '';
    }
    if (!canSaveToProject.value) saveToProject.value = false;
  } catch (err) {
    if (disposed || seq !== profilesReqSeq) return;
    savedProfiles.value = [];
    profilesError.value = cleanError(err) || '无法读取项目内保存的服务器配置。';
  }
}

function pickProfile(item) {
  selectedProfileId.value = item.id;
  form.host = item.host;
  form.port = item.port;
  form.username = item.username;
  form.password = '';
  showPassword.value = false;
  saveToProject.value = false;
  dialogError.value = '';
  if (!item.hasPassword) nextTick(() => passwordInput.value?.focus());
}

function clearSelectedProfile() {
  selectedProfileId.value = '';
  form.password = '';
  showPassword.value = false;
  dialogError.value = '';
  nextTick(() => hostInput.value?.focus());
}

function onEndpointInput() {
  const sel = selectedProfile.value;
  if (!sel) return;
  if (form.host !== sel.host || Number(form.port) !== sel.port || form.username !== sel.username) {
    selectedProfileId.value = '';
  }
}

async function deleteProfile(item) {
  const ok = await askConfirm({
    title: '删除已保存服务器',
    message: `确定从当前项目中删除「${item.username} @ ${item.host}:${item.port}」及其已保存的密码吗？`,
    confirmText: '确认删除',
    danger: true,
  });
  if (!ok) return;
  profilesError.value = '';
  try {
    const res = await window.api.serverProfilesDelete({ root: S.config.root, id: item.id });
    savedProfiles.value = Array.isArray(res?.profiles) ? res.profiles : [];
    if (selectedProfileId.value === item.id) selectedProfileId.value = '';
  } catch (err) {
    profilesError.value = cleanError(err) || '删除已保存服务器失败。';
  }
}

function quickConnectProfile(item) {
  pickProfile(item);
  connect(item);
}

function openDialog() {
  if (!dialog.value) lastFocusedEl = document.activeElement;
  dialogError.value = '';
  profilesError.value = '';
  form.password = '';
  showPassword.value = false;
  selectedProfileId.value = '';
  saveToProject.value = false;
  dialog.value = 'connect';
  loadProfiles();
  nextTick(() => hostInput.value?.focus());
}

function cancelDialog() {
  const current = pending.value;
  pending.value = null;
  stop(current);
  form.password = '';
  showPassword.value = false;
  selectedProfileId.value = '';
  saveToProject.value = false;
  dialogError.value = '';
  profilesError.value = '';
  dialog.value = '';
  restoreDialogFocus();
}

function fail(session, message) {
  if (session.stopped || disposed) return;
  stop(session);
  session.error = message;
  session.status = 'error';
  if (pending.value === session) {
    pending.value = null;
    dialog.value = 'connect';
    dialogError.value = message;
    form.password = '';
    if (message.includes('无法解密') || message.includes('尚未保存密码')) {
      selectedProfileId.value = '';
      nextTick(() => passwordInput.value?.focus());
    } else {
      nextTick(() => hostInput.value?.focus());
    }
  }
}

function queue(session, event) {
  session.bufferSize += typeof event.data === 'string' ? event.data.length : 1;
  if (session.bufferSize > MAX_BUFFER || session.events.length >= 4096) {
    return fail(session, '连接事件过多，请重新连接。');
  }
  session.events.push(event);
}

function handleEvent(event) {
  if (!event) return;
  if (event.type === 'profile-saved') {
    if (Array.isArray(event.profiles)) savedProfiles.value = event.profiles;
    else loadProfiles();
    return;
  }
  if (event.type === 'profile-save-error') {
    const target = sessions.value.find(s => s.id === event.id);
    if (target) target.terminalNotice = event.message || '未能将服务器密码保存到当前项目。';
    else profilesError.value = event.message || '未能将服务器密码保存到当前项目。';
    return;
  }
  if (event.id == null) return;
  const session = sessions.value.find(s => s.id === event.id) || (pending.value?.id === event.id ? pending.value : null);
  if (session) processEvent(session, event);
  else if (pending.value && pending.value.id == null) queue(pending.value, event);
}

function processEvent(session, event) {
  if (session.stopped) return;
  if (event.type === 'error') {
    fail(session, event.message || '服务器连接出错，请检查连接信息后重试。');
  } else if (event.type === 'closed') {
    if (pending.value === session) fail(session, '服务器连接已断开，请重试。');
    else {
      session.stopped = true;
      session.status = 'closed';
    }
  } else if (event.type === 'connected') {
    session.connected = true;
    activate(session);
  } else if (event.type === 'data' && typeof event.data === 'string') {
    if (session.accepted && session.connected && session.terminal) session.terminal.write(event.data);
    else queue(session, event);
  }
}

function flush(session) {
  const events = session.events;
  session.events = [];
  session.bufferSize = 0;
  for (const event of events) {
    if (session.stopped) break;
    if (event.id === session.id) processEvent(session, event);
  }
}

function activate(session) {
  if (session.stopped || !session.accepted || !session.connected) return;
  session.status = 'connected';
  if (session.terminal) {
    flush(session);
    refit(session);
    sendResize(session);
  }
}

async function connect(quickProfile = null) {
  if (pending.value || disposed) return;
  const profile = quickProfile || selectedProfile.value;
  const typedPassword = quickProfile ? '' : form.password;
  const useProfile = profile && (quickProfile || (!typedPassword && profile.hasPassword));
  const host = useProfile ? profile.host : form.host;
  const port = useProfile ? profile.port : Number(form.port);
  const username = useProfile ? profile.username : form.username;
  const requestId = crypto.randomUUID();
  const current = reactive({
    key: ++sequence,
    requestId,
    id: null,
    host,
    port,
    username,
    label: `${username} @ ${host}:${port}`,
    status: 'connecting',
    fingerprint: '',
    previousFingerprint: null,
    changed: false,
    error: '',
    terminalNotice: '',
    stopped: false,
    accepted: false,
    connected: false,
    aiBusy: false,
    aiStatus: 'idle',
    events: [],
    bufferSize: 0,
    terminal: null,
    fit: null,
    element: null,
    observer: null,
    frame: 0,
  });
  pending.value = current;
  dialogError.value = '';
  const credentials = {
    host,
    port,
    username,
    requestId,
    ...(useProfile ? { root: S.config.root, profileId: profile.id } : {}),
    ...(typedPassword ? { password: typedPassword } : {}),
    ...(saveToProject.value && canSaveToProject.value && typedPassword
      ? { root: S.config.root, saveToProject: true, ...(profile ? { profileId: profile.id } : {}) }
      : {}),
  };
  form.password = '';
  try {
    if (!window.api?.serverConnect || !window.api?.onServerEvent || !window.api?.serverConfirm || !window.api?.serverDisconnect || !window.api?.serverWrite || !window.api?.serverResize || !unsubscribe) {
      throw new Error('unavailable');
    }
    const result = await window.api.serverConnect(credentials);
    if (pending.value !== current || disposed || current.stopped) {
      if (result?.id != null) disconnectId(result.id);
      return;
    }
    if (result?.id == null || typeof result.fingerprint !== 'string' || !result.fingerprint.trim()) {
      if (result?.id != null) disconnectId(result.id);
      fail(current, '未能获取有效的服务器指纹，请重试。');
      return;
    }
    current.id = result.id;
    current.fingerprint = result.fingerprint;
    current.previousFingerprint = result.previousFingerprint || null;
    current.changed = !!result.changed;
    current.status = 'fingerprint';
    flush(current);
    if (!current.stopped) {
      dialog.value = 'fingerprint';
      nextTick(() => fingerprintCancelBtn.value?.focus());
    }
  } catch (err) {
    if (pending.value === current && !current.stopped) {
      const msg = cleanError(err);
      fail(current, msg && !msg.includes('unavailable') ? msg : '无法连接服务器，请检查连接信息后重试。');
    }
  } finally {
    delete credentials.password;
  }
}

async function confirmFingerprint() {
  const current = pending.value;
  if (!current || current.status !== 'fingerprint') return;
  current.status = 'confirming';
  dialogError.value = '';
  try {
    await window.api.serverConfirm({ id: current.id, accept: true });
    if (pending.value !== current || current.stopped || disposed) return;
    current.accepted = true;
    current.status = 'waiting';
    sessions.value.push(current);
    activeKey.value = current.key;
    pending.value = null;
    selectedProfileId.value = '';
    saveToProject.value = false;
    dialog.value = '';
    lastFocusedEl = null;
    activate(current);
    await nextTick();
    if (!current.stopped) {
      initTerminal(current);
      activate(current);
      refit(current);
      if (props.active) current.terminal?.focus();
    }
  } catch (err) {
    fail(current, cleanError(err) || '指纹确认失败，请重新连接。');
  }
}

function setTerminalElement(session, element) {
  session.element = element ? markRaw(element) : null;
}

function initTerminal(session) {
  if (!session.element || session.terminal || disposed) return;
  const terminal = markRaw(new Terminal({
    cursorBlink: true,
    scrollback: 5000,
    fontSize: 12.5,
    lineHeight: 1.25,
    fontFamily: "'Cascadia Code', Consolas, 'Courier New', monospace",
    theme: getTerminalTheme(),
  }));
  // Let global app shortcuts (Ctrl+K command palette, Ctrl+\ sidebar toggle) bypass xterm
  // instead of forwarding control bytes (like SIGQUIT) to the remote SSH shell.
  terminal.attachCustomKeyEventHandler(ev => {
    if (ev.type === 'keydown' && (ev.ctrlKey || ev.metaKey) && !ev.altKey) {
      const k = ev.key.toLowerCase();
      if (k === 'k' || ev.key === '\\') return false;
    }
    return true;
  });
  const fit = markRaw(new FitAddon());
  session.terminal = terminal;
  session.fit = fit;
  terminal.loadAddon(fit);
  terminal.open(session.element);
  terminal.onData(data => {
    if (session.stopped || session.status !== 'connected') return;
    if (data.length > MAX_WRITE_CHARS) {
      session.terminalNotice = '单次输入或粘贴内容超过 1 MB 上限，未发送。';
      return;
    }
    try {
      Promise.resolve(window.api.serverWrite({ id: session.id, data })).catch(err => {
        if (!session.stopped) {
          session.terminalNotice = cleanError(err) || '终端输入发送失败，请检查连接状态。';
        }
      });
    } catch (err) {
      session.terminalNotice = cleanError(err) || '终端输入发送失败。';
    }
  });
  terminal.onResize(() => sendResize(session));
  session.observer = markRaw(new ResizeObserver(() => refit(session)));
  session.observer.observe(session.element);
  document.fonts?.ready?.then(() => { if (!disposed && !session.stopped) refit(session); });
}

function sendResize(session) {
  if (session.stopped || session.status !== 'connected' || !session.terminal || !props.active || activeKey.value !== session.key) return;
  try { ignoreFailure(window.api.serverResize({ id: session.id, cols: session.terminal.cols, rows: session.terminal.rows })); } catch {}
}

function refit(session) {
  cancelAnimationFrame(session.frame);
  session.frame = requestAnimationFrame(() => {
    if (disposed || !props.active || activeKey.value !== session.key || !session.element?.clientWidth || !session.element?.clientHeight || !session.fit) return;
    try {
      session.fit.fit();
      sendResize(session);
    } catch {}
  });
}

async function selectSession(session, { focusTerminal = false } = {}) {
  activeKey.value = session.key;
  await nextTick();
  refit(session);
  if (focusTerminal && props.active) session.terminal?.focus();
}

function onTablistKeydown(event) {
  const list = sessions.value;
  if (!list.length) return;
  const idx = list.findIndex(s => s.key === activeKey.value);
  if (idx < 0) return;
  let nextIdx = -1;
  if (event.key === 'ArrowRight') nextIdx = (idx + 1) % list.length;
  else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + list.length) % list.length;
  else if (event.key === 'Home') nextIdx = 0;
  else if (event.key === 'End') nextIdx = list.length - 1;
  if (nextIdx < 0) return;
  event.preventDefault();
  const next = list[nextIdx];
  selectSession(next, { focusTerminal: false });
  nextTick(() => tabRefs.get(next.key)?.focus());
}

function onAiStatusChange({ serverId, status, busy }) {
  const session = sessions.value.find(s => s.id === serverId);
  if (!session) return;
  session.aiStatus = status;
  session.aiBusy = busy;
}

async function removeSession(session, skipConfirm = false) {
  if (!skipConfirm && session.aiBusy) {
    const ok = await askConfirm({
      title: '断开服务器',
      message: `AI 正在操作「${session.label}」，断开将停止此任务。确定断开吗？`,
      confirmText: '确认断开',
      danger: true,
    });
    if (!ok) return;
  }
  const index = sessions.value.indexOf(session);
  if (index < 0) return;
  stop(session);
  if (session.id) {
    try { ignoreFailure(window.api?.serverAiStop?.(session.id)); } catch {}
    aiPanel.value?.forgetServer?.(session.id);
  }
  session.observer?.disconnect();
  cancelAnimationFrame(session.frame);
  session.terminal?.dispose();
  tabRefs.delete(session.key);
  sessions.value.splice(index, 1);
  if (activeKey.value === session.key) {
    const next = sessions.value[Math.min(index, sessions.value.length - 1)];
    activeKey.value = next?.key ?? null;
    if (next) nextTick(() => refit(next));
  }
}

function onWindowKeydown(event) {
  if (!props.active || confirmState.open || event.defaultPrevented || event.key !== 'Escape') return;
  if (document.querySelector('[data-testid="command-palette"]')) return;
  if (aiPanel.value?.closeScopeDialog?.()) {
    event.preventDefault();
    return;
  }
  if (dialog.value) {
    event.preventDefault();
    cancelDialog();
  }
}

watch(() => S.config.root, () => {
  selectedProfileId.value = '';
  saveToProject.value = false;
  loadProfiles();
});

watch(() => props.active, (isActive) => {
  if (!isActive) return;
  loadProfiles();
  if (!activeSession.value) return;
  nextTick(() => {
    refit(activeSession.value);
    if (!dialog.value) activeSession.value?.terminal?.focus();
  });
});

onMounted(() => {
  try {
    unsubscribe = window.api?.onServerEvent?.(handleEvent) || null;
  } catch {
    dialogError.value = '服务器连接功能不可用。';
  }
  loadProfiles();
  themeObserver = new MutationObserver(() => {
    const theme = getTerminalTheme();
    for (const s of sessions.value) {
      if (s.terminal) s.terminal.options.theme = theme;
    }
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  window.addEventListener('keydown', onWindowKeydown);
});

onBeforeUnmount(() => {
  disposed = true;
  themeObserver?.disconnect();
  window.removeEventListener('keydown', onWindowKeydown);
  stop(pending.value);
  pending.value = null;
  form.password = '';
  for (const session of [...sessions.value]) {
    if (session.id) {
      try { ignoreFailure(window.api?.serverAiStop?.(session.id)); } catch {}
    }
    stop(session);
    session.observer?.disconnect();
    cancelAnimationFrame(session.frame);
    session.terminal?.dispose();
  }
  sessions.value = [];
  if (typeof unsubscribe === 'function') unsubscribe();
});
</script>
