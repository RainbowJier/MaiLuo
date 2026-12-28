import { reactive } from 'vue';

export const confirmState = reactive({
  open: false,
  title: '确认操作',
  message: '',
  confirmText: '确定',
  cancelText: '取消',
  danger: false,
});

let pendingResolve = null;

/**
 * 统一确认弹窗，替代浏览器原生 window.confirm。
 * 兼容自动化 UI 回归夹具中对 window.__uiConfirmCalls 的拦截。
 */
export function askConfirm(options) {
  const opts = typeof options === 'string' ? { message: options } : (options || {});
  const message = String(opts.message || '');
  if (typeof window !== 'undefined' && Array.isArray(window.__uiConfirmCalls) && !window.__useConfirmDialog) {
    return Promise.resolve(!!window.confirm(message));
  }
  if (pendingResolve) {
    pendingResolve(false);
    pendingResolve = null;
  }
  confirmState.title = opts.title || (opts.danger ? '确认删除' : '确认操作');
  confirmState.message = message;
  confirmState.confirmText = opts.confirmText || (opts.danger ? '确认删除' : '确定');
  confirmState.cancelText = opts.cancelText || '取消';
  confirmState.danger = !!opts.danger;
  confirmState.open = true;
  return new Promise((resolve) => {
    pendingResolve = resolve;
  });
}

export function resolveConfirm(result) {
  confirmState.open = false;
  const done = pendingResolve;
  pendingResolve = null;
  done?.(!!result);
}
