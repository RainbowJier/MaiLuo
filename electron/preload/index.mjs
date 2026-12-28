import { contextBridge, ipcRenderer } from 'electron';

const api = {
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
