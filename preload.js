'use strict';

/**
 * Safe Vision — 预加载脚本（contextBridge）。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // 对话框
  openFileDialog: () => ipcRenderer.invoke('dialog:openFile'),
  openDirectoryDialog: () => ipcRenderer.invoke('dialog:openDirectory'),
  saveDialog: (defaultPath) => ipcRenderer.invoke('dialog:saveFile', defaultPath),
  statPath: (p) => ipcRenderer.invoke('fs:stat', p),
  suggestOutput: (p) => ipcRenderer.invoke('video:suggestOutput', p),
  getInfo: () => ipcRenderer.invoke('app:info'),

  // 处理任务
  process: (config) => ipcRenderer.invoke('video:process', config),
  cancel: () => ipcRenderer.invoke('video:cancel'),

  // 窗口管理（内置标题栏）
  windowControl: {
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
    close: () => ipcRenderer.send('window:close'),
  },

  // 系统资源
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  showItem: (p) => ipcRenderer.invoke('shell:showItem', p),

  // 拖拽文件路径（Electron 32+ 移除了 File.path）
  getPathForFile: (file) => webUtils.getPathForFile(file),

  // 事件
  onLog: (callback) => {
    const listener = (_event, entry) => callback(entry);
    ipcRenderer.on('job:log', listener);
    return () => ipcRenderer.removeListener('job:log', listener);
  },
  onStatus: (callback) => {
    const listener = (_event, entry) => callback(entry);
    ipcRenderer.on('job:status', listener);
    return () => ipcRenderer.removeListener('job:status', listener);
  },
  onMaximizeChange: (callback) => {
    const listener = (_event, maximized) => callback(maximized);
    ipcRenderer.on('window:maximize-changed', listener);
    return () => ipcRenderer.removeListener('window:maximize-changed', listener);
  },
});
