/**
 * v1.1 暗色模式（FR-4/FR-5）：纯 UI 偏好层，独立于 store.js 的业务状态，
 * 不经过 IPC、不随 sessions/config 持久化，只用 localStorage 记录用户选择。
 * 与 store.js、session-key.js 等业务逻辑文件完全解耦，升级/回退都不影响数据模型。
 */
import { nextTick, reactive } from 'vue';

const THEME_KEY = 'mailuo.theme';

export const themeState = reactive({ mode: 'light' });

export function applyTheme(mode) {
  const next = mode === 'dark' ? 'dark' : 'light';
  themeState.mode = next;
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* 隐私模式等场景下静默忽略 */ }
}

export function initTheme() {
  let saved = 'light';
  try { saved = localStorage.getItem(THEME_KEY) || 'light'; } catch (e) { /* 忽略 */ }
  applyTheme(saved);
}

let activeTransition = null;

export async function toggleTheme() {
  if (activeTransition) return;
  const next = themeState.mode === 'dark' ? 'light' : 'dark';
  if (typeof document.startViewTransition !== 'function') {
    applyTheme(next);
    return;
  }

  const root = document.documentElement;
  root.classList.add('theme-transition');
  try {
    activeTransition = document.startViewTransition(async () => {
      applyTheme(next);
      // 主题令牌与 Vue 图标在同一张新快照中更新，避免动画结束时再闪一下。
      await nextTick();
    });
    activeTransition.ready.catch(() => {});
    await activeTransition.finished;
  } catch (e) {
    // 不支持截图过渡或窗口失去可见性时，仍正常切换并保存主题。
    applyTheme(next);
  } finally {
    activeTransition = null;
    root.classList.remove('theme-transition');
  }
}
