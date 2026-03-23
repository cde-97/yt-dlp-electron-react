const { contextBridge, ipcRenderer } = require('electron')

/**
 * 通过 preload 暴露最小 API 面，避免渲染层直接调用 Node 能力。
 */
contextBridge.exposeInMainWorld('ytdlpApi', {
  getVersion: () => ipcRenderer.invoke('ytdlp:get-version'),
  getFormats: (url) => ipcRenderer.invoke('ytdlp:get-formats', url),
  startTask: (payload) => ipcRenderer.invoke('ytdlp:start-task', payload),
  stopTask: (taskId) => ipcRenderer.invoke('ytdlp:stop-task', taskId),
  pickDirectory: () => ipcRenderer.invoke('dialog:pick-directory'),
  pickCookieFile: () => ipcRenderer.invoke('dialog:pick-cookie-file'),
  autoDetectCookieFile: () => ipcRenderer.invoke('dialog:auto-detect-cookie-file'),
  openDirectory: (targetPath) => ipcRenderer.invoke('shell:open-directory', targetPath),
  openExternal: (targetUrl) => ipcRenderer.invoke('shell:open-external', targetUrl),
  getFileMtime: (filePath) => ipcRenderer.invoke('fs:get-file-mtime', filePath),
  testCookie: (url, cookieBrowser) => ipcRenderer.invoke('ytdlp:test-cookie', { url, cookieBrowser }),
  onTaskUpdate: (handler) => {
    const listener = (_event, data) => handler(data)
    ipcRenderer.on('ytdlp:task-update', listener)
    return () => ipcRenderer.removeListener('ytdlp:task-update', listener)
  },
  /** 自定义窗口控制 API */
  windowControl: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    maximize: () => ipcRenderer.invoke('window:maximize'),
    close: () => ipcRenderer.invoke('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
    /** 订阅最大化/还原变化，返回取消订阅函数 */
    onMaximizeChange: (cb) => {
      const fn = (_event, val) => cb(val)
      ipcRenderer.on('window:maximize-changed', fn)
      return () => ipcRenderer.removeListener('window:maximize-changed', fn)
    },
  },
})
