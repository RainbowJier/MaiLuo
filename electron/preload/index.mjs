import { contextBridge, ipcRenderer } from 'electron';

const closeHandlers = new Set();
ipcRenderer.on('server:ai-history-before-close', async (_event, requestId) => {
  const handlers = [...closeHandlers];
  const results = await Promise.all(handlers.map(async handler => {
    try {
      const result = await handler();
      if (result?.ok === true) return { ok: true };
      return { ok: false, error: typeof result?.error === 'string' ? result.error.slice(0, 300) : '' };
    } catch { return { ok: false }; }
  }));
  const failure = results.find(result => !result.ok);
  ipcRenderer.send('server:ai-history-close-result', requestId, failure || { ok: handlers.length > 0 });
});

const api = {
  onServerAiHistoryBeforeClose: handler => {
    if (typeof handler !== 'function') throw new TypeError('关闭前保存回调无效');
    closeHandlers.add(handler);
    ipcRenderer.send('server:ai-history-close-listening', true);
    return () => {
      if (closeHandlers.delete(handler) && !closeHandlers.size) ipcRenderer.send('server:ai-history-close-listening', false);
    };
  },
  selectFolder: () => ipcRenderer.invoke('dialog:selectFolder'),
  detectProjects: (root) => ipcRenderer.invoke('project:detect', root),
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (cfg) => ipcRenderer.invoke('config:save', cfg),
  requirementHistory: p => ipcRenderer.invoke('requirement:history', p),
  loadSessions: () => ipcRenderer.invoke('sessions:load'),
  saveSessions: (data) => ipcRenderer.invoke('sessions:save', data),
  saveSessionsSync: (data) => ipcRenderer.sendSync('sessions:save-sync', data),
  schedule: action => ipcRenderer.invoke('schedule:request', action),
  scheduleAiImport: p => ipcRenderer.invoke('schedule:ai-import', p),
  cancelScheduleAiImport: id => ipcRenderer.invoke('schedule:ai-import-cancel', id),
  loadLayouts: () => ipcRenderer.invoke('layouts:load'),
  saveLayouts: (data) => ipcRenderer.invoke('layouts:save', data),
  saveLayoutsSync: (data) => ipcRenderer.sendSync('layouts:save-sync', data),
  /* v1.2 FR-25：库表设计 DDL / Markdown 导出到指定文件 */
  saveExport: (p) => ipcRenderer.invoke('dbd:export', p),
  claudeCheck: () => ipcRenderer.invoke('claude:check'),

  /* 原生 pi 终端（PTY 宿主在主进程）；claude:check 等通道名是历史命名 */
  serverConnect: p => ipcRenderer.invoke('server:connect', p),
  serverConfirm: p => ipcRenderer.invoke('server:confirm', p),
  serverCancel: requestId => ipcRenderer.invoke('server:cancel', requestId),
  serverWrite: p => ipcRenderer.invoke('server:write', p),
  serverResize: p => ipcRenderer.invoke('server:resize', p),
  serverDisconnect: id => ipcRenderer.invoke('server:disconnect', id),
  serverProfilesList: root => ipcRenderer.invoke('server:profiles-list', root),
  serverProfilesRename: p => ipcRenderer.invoke('server:profiles-rename', p),
  serverProfilesDelete: p => ipcRenderer.invoke('server:profiles-delete', p),
  onServerEvent: cb => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('server:event', listener);
    return () => ipcRenderer.removeListener('server:event', listener);
  },
  serverAiHistoryLoad: p => ipcRenderer.invoke('server:ai-history-load', p),
  serverAiHistorySave: p => ipcRenderer.invoke('server:ai-history-save', p),
  serverAiPlan: p => ipcRenderer.invoke('server:ai-plan', p),
  serverAiPlanCancel: requestId => ipcRenderer.invoke('server:ai-plan-cancel', requestId),
  serverAiPlanDiscard: planId => ipcRenderer.invoke('server:ai-plan-discard', planId),
  serverAiRun: p => ipcRenderer.invoke('server:ai-run', p),
  serverAiConfirmStep: p => ipcRenderer.invoke('server:ai-confirm-step', p),
  serverAiStop: serverId => ipcRenderer.invoke('server:ai-stop', serverId),
  onServerAiEvent: cb => {
    const listener = (_event, payload) => cb(payload);
    ipcRenderer.on('server:ai-event', listener);
    return () => ipcRenderer.removeListener('server:ai-event', listener);
  },

  terminalStart: (p) => ipcRenderer.invoke('terminal:start', p),
  terminalWrite: (data, sessionId) => ipcRenderer.invoke('terminal:write', { data, sessionId }),
  terminalResize: (cols, rows, sessionId) => ipcRenderer.invoke('terminal:resize', { cols, rows, sessionId }),
  terminalStop: sessionId => ipcRenderer.invoke('terminal:stop', { sessionId }),
  terminalAnalyze: (p) => ipcRenderer.invoke('terminal:analyze', p),
  terminalCancel: (p) => ipcRenderer.invoke('terminal:cancel', p),
  terminalInject: (p) => ipcRenderer.invoke('terminal:inject', p),
  onTerminalEvent: (cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('terminal:event', listener);
    return () => ipcRenderer.removeListener('terminal:event', listener);
  },

  /* 窗口控制 */
  windowMinimize: () => ipcRenderer.invoke('window:minimize'),
  windowMaximize: () => ipcRenderer.invoke('window:maximize'),
  windowClose: () => ipcRenderer.invoke('window:close'),
  windowIsMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  windowToggleDevTools: () => ipcRenderer.invoke('window:toggleDevTools'),
  onWindowState: (cb) => {
    const listener = (_e, state) => cb(state);
    ipcRenderer.on('window:state', listener);
    return () => ipcRenderer.removeListener('window:state', listener);
  },

  /* v2 架构前向兼容 IPC（后台任务、修订回滚、工作区索引、外部终端、诊断导出与守护状态） */
  supportsTaskRecovery: true,
  runPreflight: (p) => ipcRenderer.invoke('run:preflight', p),
  runStart: (p) => ipcRenderer.invoke('run:start', p),
  runCancel: (p) => ipcRenderer.invoke('run:cancel', p),
  runList: (p) => ipcRenderer.invoke('run:list', p),
  runEvents: (p) => ipcRenderer.invoke('run:events', p),
  taskDiff: (p) => ipcRenderer.invoke('task:diff', p),
  deliverTask: p => ipcRenderer.invoke('task:delivery', p),
  verifyTask: p => ipcRenderer.invoke('task:verify', p),
  cancelVerify: id => ipcRenderer.invoke('task:verify-cancel', id),
  changeFix: p => ipcRenderer.invoke('task:fix', p),
  reviewTask: p => ipcRenderer.invoke('task:review', p),
  cancelReview: id => ipcRenderer.invoke('task:review-cancel', id),
  onRunEvent: (cb) => {
    const fn = (_e, d) => cb(d);
    ipcRenderer.on('run:event', fn);
    return () => ipcRenderer.removeListener('run:event', fn);
  },
  revisionsList: (p) => ipcRenderer.invoke('revision:list', p),
  revisionRollback: (p) => ipcRenderer.invoke('revision:rollback', p),
  workspaceIndex: (root) => ipcRenderer.invoke('workspace:index', root),
  repoExport: (p) => ipcRenderer.invoke('repo:export', p),
  openExternalTerminal: (p) => ipcRenderer.invoke('terminal:openExternal', p),
  exportDiagnostics: (options) => ipcRenderer.invoke('app:exportDiagnostics', options),
  daemonStatus: () => ipcRenderer.invoke('daemon:status')
};

contextBridge.exposeInMainWorld('api', api);
