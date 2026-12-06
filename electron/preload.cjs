'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel) {
  return (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('desk', {
  // 应用
  getState: () => ipcRenderer.invoke('app:get-state'),
  saveSettings: (patch) => ipcRenderer.invoke('app:save-settings', patch),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  pickDirectory: () => ipcRenderer.invoke('dialog:pick-directory'),
  pickAttachments: () => ipcRenderer.invoke('dialog:pick-attachments'),
  describeFile: (path) => ipcRenderer.invoke('file:describe', { path }),
  pathForFile: (file) => webUtils.getPathForFile(file),
  saveText: (options) => ipcRenderer.invoke('dialog:save-text', options),
  openDir: (dir) => ipcRenderer.invoke('app:open-dir', { dir }),

  // 快速窗口
  quickSubmit: (text) => ipcRenderer.invoke('quick:submit', { text }),
  hideQuick: () => ipcRenderer.invoke('quick:hide'),

  // 会话
  listSessions: (options) => ipcRenderer.invoke('session:list', options),
  getHistory: (options) => ipcRenderer.invoke('session:history', options),
  getFileChanges: (options) => ipcRenderer.invoke('session:file-changes', options),
  getPreCompactHistory: (options) => ipcRenderer.invoke('session:history-precompact', options),
  deleteSession: (options) => ipcRenderer.invoke('session:delete', options),
  forkSession: (options) => ipcRenderer.invoke('session:fork', options),
  rewindFiles: (options) => ipcRenderer.invoke('session:rewind', options),
  listMcp: () => ipcRenderer.invoke('mcp:list'),
  addMcp: (payload) => ipcRenderer.invoke('mcp:add', payload),
  removeMcp: (name) => ipcRenderer.invoke('mcp:remove', { name }),
  listSkills: () => ipcRenderer.invoke('skills:list'),
  addSkill: (payload) => ipcRenderer.invoke('skills:add', payload),
  inspectLocalSkill: (payload) => ipcRenderer.invoke('skills:inspect', payload),
  installLocalSkill: (token) => ipcRenderer.invoke('skills:install-local', { token }),
  pickSkillDir: () => ipcRenderer.invoke('dialog:pick-skill-dir'),
  pickSkillArchive: () => ipcRenderer.invoke('dialog:pick-skill-archive'),
  removeSkill: (name) => ipcRenderer.invoke('skills:remove', { name }),
  listWorktrees: () => ipcRenderer.invoke('worktree:list'),
  getWorktreeSummary: (id) => ipcRenderer.invoke('worktree:summary', { id }),
  applyWorktree: (id) => ipcRenderer.invoke('worktree:apply', { id }),
  removeWorktree: (id, force) => ipcRenderer.invoke('worktree:remove', { id, force }),
  listExperts: () => ipcRenderer.invoke('experts:list'),
  saveExpert: (payload) => ipcRenderer.invoke('experts:save', payload),
  removeExpert: (id) => ipcRenderer.invoke('experts:remove', { id }),
  getLastTurn: (sessionId) => ipcRenderer.invoke('usage:last-turn', { sessionId }),
  envStatus: () => ipcRenderer.invoke('env:status'),
  envAction: (actionId) => ipcRenderer.invoke('env:action', { actionId }),
  getGlobalRules: () => ipcRenderer.invoke('global-rules:get'),
  saveGlobalRules: (content) => ipcRenderer.invoke('global-rules:save', { content }),
  getProjectRules: (cwd, kind) => ipcRenderer.invoke('project-rules:get', { cwd, kind }),
  saveProjectRules: (cwd, kind, content) =>
    ipcRenderer.invoke('project-rules:save', { cwd, kind, content }),
  listProjectRules: (cwd) => ipcRenderer.invoke('project-rules:list', { cwd }),
  listProviders: () => ipcRenderer.invoke('provider:list'),
  saveProvider: (payload) => ipcRenderer.invoke('provider:save', payload),
  removeProvider: (id) => ipcRenderer.invoke('provider:remove', { id }),
  activateProvider: (id) => ipcRenderer.invoke('provider:activate', { id }),
  pricingStatus: () => ipcRenderer.invoke('pricing:status'),
  syncPricing: () => ipcRenderer.invoke('pricing:sync'),
  usageStats: (options) =>
    ipcRenderer.invoke(
      'usage:stats',
      typeof options === 'string' ? { range: options } : options
    ),
  startSession: (options) => ipcRenderer.invoke('session:start', options),
  resumeSession: (options) => ipcRenderer.invoke('session:resume', options),
  send: (text, options = {}) => ipcRenderer.invoke('session:send', { text, ...options }),
  interrupt: (options = {}) => ipcRenderer.invoke('session:interrupt', options),
  configureSession: (options = {}) => ipcRenderer.invoke('session:configure', options),
  stopTask: (options = {}) => ipcRenderer.invoke('session:stop-task', options),
  getContextUsage: (options = {}) => ipcRenderer.invoke('session:context-usage', options),
  setPermissionMode: (options) => ipcRenderer.invoke('session:set-permission-mode', options),
  closeSession: (options = {}) => ipcRenderer.invoke('session:close', options),
  focusSession: (options = {}) => ipcRenderer.invoke('session:focus', options),
  respondPermission: (payload = {}) => ipcRenderer.invoke('permission:respond', payload),
  respondQuestion: (payload = {}) => ipcRenderer.invoke('question:respond', payload),
  respondPlan: (payload = {}) => ipcRenderer.invoke('plan:respond', payload),

  // 定时计划
  listSchedules: () => ipcRenderer.invoke('schedule:list'),
  saveSchedule: (payload) => ipcRenderer.invoke('schedule:save', payload),
  removeSchedule: (id) => ipcRenderer.invoke('schedule:remove', { id }),
  toggleSchedule: (id, enabled) => ipcRenderer.invoke('schedule:toggle', { id, enabled }),
  runScheduleNow: (id) => ipcRenderer.invoke('schedule:run-now', { id }),
  getScheduleRuns: (options = {}) => ipcRenderer.invoke('schedule:runs', options),

  // 事件
  onEvent: subscribe('session:event'),
  onState: subscribe('session:state'),
  onPermission: subscribe('session:permission'),
  onQuestion: subscribe('session:question'),
  onPlan: subscribe('session:plan'),
  onCommands: subscribe('session:commands'),
  onError: subscribe('session:error'),
  onStderr: subscribe('session:stderr'),
  onSessionReleased: subscribe('session:released'),
  onScheduleChanged: subscribe('schedule:changed'),
  onScheduleRunFinished: subscribe('schedule:run-finished'),
  onScheduleOpenRuns: subscribe('schedule:open-runs'),
  onNewSession: subscribe('menu:new-session'),
  onPickDirectory: subscribe('menu:pick-directory'),
  onMenuExport: subscribe('menu:export'),
  onMenuFind: subscribe('menu:find'),
  onQuickFocus: subscribe('quick:focus'),
  onQuickTheme: subscribe('quick:theme'),
  onQuickSend: subscribe('quick:send'),
});
