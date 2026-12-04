import { contextBridge, ipcRenderer } from 'electron';

const api = {
  selectFolder: () => ipcRenderer.invoke('dialog:selectFolder'),
  detectProjects: (root) => ipcRenderer.invoke('project:detect', root),
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (cfg) => ipcRenderer.invoke('config:save', cfg),
  loadSessions: () => ipcRenderer.invoke('sessions:load'),
  saveSessions: (data) => ipcRenderer.invoke('sessions:save', data),
  loadLayouts: () => ipcRenderer.invoke('layouts:load'),
  saveLayouts: (data) => ipcRenderer.invoke('layouts:save', data),
  claudeCheck: () => ipcRenderer.invoke('claude:check'),

  /* 原生 Claude Code 终端（PTY 宿主在主进程） */
  terminalStart: (p) => ipcRenderer.invoke('terminal:start', p),
  terminalWrite: (data) => ipcRenderer.invoke('terminal:write', { data }),
  terminalResize: (cols, rows) => ipcRenderer.invoke('terminal:resize', { cols, rows }),
  terminalStop: () => ipcRenderer.invoke('terminal:stop'),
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
  onWindowState: (cb) => {
    const listener = (_e, state) => cb(state);
    ipcRenderer.on('window:state', listener);
    return () => ipcRenderer.removeListener('window:state', listener);
  }
};

contextBridge.exposeInMainWorld('api', api);
