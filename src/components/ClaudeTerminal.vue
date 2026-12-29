<template>
  <div class="ct-wrap" @click="focusTerminal">
    <div ref="hostEl" class="ct-host"></div>
    <div v-if="error" class="ct-banner" role="alert">{{ error }}</div>
    <div v-else-if="starting" class="ct-overlay"><span>正在启动 pi…</span></div>
    <div v-else-if="ended && !alive" class="ct-overlay">
      <span>会话已结束</span>
      <button @click.stop="restart">重新打开</button>
    </div>
  </div>
</template>

<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { S, activeSession, setTerminalState, recoverTerminalRequest, ensureSessionUuid } from '../store.js';

const hostEl = ref(null);
const alive = ref(false);
const starting = ref(false);
const ended = ref(false);      // 终端起来过之后又退出了，才显示「会话已结束」
const error = ref('');
let term = null, fit = null, unsubscribe = null, observer = null, fitTimer = null, refitTimer = null, startSeq = 0, activeSessionKey = '';

const props = defineProps({ chat: { type: Object, default: null } });
const session = () => props.chat || (activeSession()?.freeChat ? null : activeSession());
const visible = () => !!session() && session().id === S.activeId;
let boundId = '';
function publishState(state) {
  if (visible()) setTerminalState(state);
}

async function start(s = session()) {
  if (!term || !s || !s.projectRoot) return;
  // 用序号而不是「正在启动就直接忽略」：连着切两个需求（或启动时归并了重复会话）时，
  // 后一次切换不能被前一次还没返回的 IPC 吞掉——否则终端停在旧会话上，而界面已经是新需求，
  // 之后的提问会注入到别的需求的对话里。
  const seq = ++startSeq;
  const sessionId = ensureSessionUuid(s);
  boundId = sessionId;
  const nextKey = `${s.projectRoot}|${sessionId}`;
  // 切换到不同的会话时清掉旧缓冲，避免上一个需求的屏幕输出留在新需求的终端里。
  if (activeSessionKey && activeSessionKey !== nextKey) {
    try { term.reset(); } catch { /* disposed */ }
  }
  activeSessionKey = nextKey;
  starting.value = true;
  ended.value = false;
  alive.value = false;
  error.value = '';
  // 上一个终端的 alive / error 不能带进新会话：请求必须等「这个会话的终端有了输出」才注入，
  // 否则刚切需求就点「AI 提问」会把整段提示词粘进一个还没就绪的 TUI。
  publishState({ alive: false, error: '' });
  try {
    const result = await window.api.terminalStart({
      root: s.projectRoot, sessionId, freeChat: !!props.chat, cols: term.cols, rows: term.rows
    });
    if (seq !== startSeq || !term) return;   // 期间又切了会话或已卸载：以最新一次为准
    if (!result?.ok) {
      error.value = result?.error || '无法启动原生 pi 终端';
      publishState({ alive: false, error: error.value });
      return;
    }
    await recoverTerminalRequest(s.claudeId, result.busy);
    if (seq !== startSeq || !term) return;
    alive.value = true;
    if (props.chat && visible()) focusTerminal();
    // 复用 PTY 时的用量回填由宿主通过 terminal:usage 事件发来。
    // 复用的 PTY 不一定再输出启动消息，不能依赖下一次 data 才恢复可发送状态。
    if (result.restarted === false) publishState({ alive: true, error: '' });
  } catch (e) {
    if (seq !== startSeq || !term) return;
    error.value = e?.message || '无法重新连接原生 pi 终端';
    publishState({ alive: false, error: error.value });
  } finally {
    if (seq === startSeq) starting.value = false;
  }
}

function restart() {
  const id = boundId;
  void window.api.terminalStop(id).finally(() => {
    if (id === session()?.claudeId) void start();
  });
}

function focusTerminal() { try { term?.focus(); } catch { /* disposed */ } }

/**
 * 容器显示前的隐藏态会让 fit 静默失效（测量为 0），而面板显示的瞬间
 * ResizeObserver 只触发一次，可能早于 xterm 字宽测量完成；之后容器尺寸
 * 不再变化就没有人重试，终端会一直卡在默认 80×24。双 rAF + 延迟兜底。
 */
function refit() {
  requestAnimationFrame(() => requestAnimationFrame(() => { if (term && fit) try { fit.fit(); } catch { /* disposed */ } }));
  clearTimeout(refitTimer);
  refitTimer = setTimeout(() => { if (term && fit) try { fit.fit(); } catch { /* disposed */ } }, 400);
}

function handleEvent(event) {
  if (!event) return;
  // IPC 队列里可能残留上一个需求的尾包 data / exit：按 sessionId 过滤，避免污染新会话状态或输出。
  if (event.sessionId ? event.sessionId !== boundId : !visible()) return;
  if (event.type === 'data' && term) {
    alive.value = true;
    publishState({ alive: true, error: '' });
    term.write(event.chunk);
  } else if (event.type === 'exit') {
    alive.value = false;
    ended.value = true;
    publishState({ alive: false, error: '' });
  }
}

onMounted(() => {
  term = new Terminal({
    convertEol: false, cursorBlink: true, scrollback: 5000, fontSize: 12, lineHeight: 1.15,
    fontFamily: "'Cascadia Code', Consolas, 'Courier New', monospace",
    theme: {
      background: '#28252f', foreground: '#f6efe6', cursor: '#f1ab84', cursorAccent: '#28252f',
      selectionBackground: '#f1ab8455', selectionInactiveBackground: '#f1ab8429',
      black: '#28252f', red: '#cf756d', green: '#8ea992', yellow: '#d8ae61',
      blue: '#99a9be', magenta: '#b19bb0', cyan: '#7da5a4', white: '#f6efe6',
      scrollbarSliderBackground: '#786e82cc', scrollbarSliderHoverBackground: '#897f93cc',
      scrollbarSliderActiveBackground: '#9d93a7dd'
    }
  });
  fit = new FitAddon();
  term.loadAddon(fit);
  term.open(hostEl.value);
  term.onData(data => { if (boundId) void window.api.terminalWrite(data, boundId); });
  term.onResize(({ cols, rows }) => { if (boundId) void window.api.terminalResize(cols, rows, boundId); });
  unsubscribe = window.api.onTerminalEvent(handleEvent);
  observer = new ResizeObserver(refit);
  observer.observe(hostEl.value);
  // 字体加载会改变字宽度量，容器尺寸不变时 ResizeObserver 不会触发，需显式重排
  document.fonts?.ready?.then(refit);
  // IME 组合等场景容器尺寸会经历异常变化且结束后不再触发任何事件，
  // 画布可能停在旧列数；每 2s 校对一次期望行列数，不一致就重排
  fitTimer = setInterval(() => {
    if (!term || !alive.value || !visible()) return;
    const dims = fit.proposeDimensions();
    if (dims && (dims.cols !== term.cols || dims.rows !== term.rows)) refit();
  }, 2000);
  publishState({ alive: false, error: '' });
  void start();
});

watch([() => session()?.claudeId, () => session()?.projectRoot], () => {
  if (!session()?.projectRoot) {
    startSeq += 1;
    alive.value = false;
    publishState({ alive: false, error: '' });
    return;
  }
  void start();
});
watch(visible, active => {
  if (!props.chat || !active) return;
  publishState({ alive: alive.value, error: error.value });
  refit();
  focusTerminal();
}, { flush: 'post' });
watch(() => S.terminalFocusNonce, () => { if (visible() && S.terminalOpen) focusTerminal(); });
watch(alive, v => { if (v) refit(); });

onBeforeUnmount(() => {
  startSeq += 1;
  if (!props.chat && boundId && activeSession()?.freeChat) void window.api.terminalStop(boundId);
  unsubscribe?.();
  observer?.disconnect();
  clearInterval(fitTimer);
  clearTimeout(refitTimer);
  try { term?.dispose(); } catch { /* already gone */ }
  term = null;
  fit = null;
});
</script>

<style scoped>
.ct-wrap { position: relative; flex: 1; min-width: 0; min-height: 0; display: flex; padding: 12px 16px; background: var(--terminal-bg); }
.ct-host { flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
/* xterm.css 给视口硬编码了纯黑底色；主题内联色未生效时四周就会露黑边，这里按终端主题钉死 */
.ct-wrap :deep(.xterm) { padding: 0; background: var(--terminal-bg); }
.ct-wrap :deep(.xterm-viewport) { background-color: var(--terminal-bg) !important; scrollbar-color: #786e82cc transparent; }
.ct-banner { position: absolute; inset: auto 10px 10px 10px; padding: 8px 10px; color: #f0a184; background: #352522; border: 1px solid #67463d; border-radius: 7px; font-size: 12px; }
.ct-overlay { position: absolute; inset: 0; display: flex; flex-direction: column; gap: 8px; align-items: center; justify-content: center; background: rgba(40, 37, 47, 0.86); color: #bfb6c1; font-size: 12px; }
.ct-overlay button { padding: 6px 14px; border: 1px solid #75665c; border-radius: 6px; background: #332d28; color: #f1ece5; cursor: pointer; }
.ct-overlay button:hover { background: #f1ab84; border-color: #f1ab84; color: #fff; }
</style>
