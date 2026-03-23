const path = require('node:path')
const { access, readdir, stat } = require('node:fs/promises')
const { app, BrowserWindow, dialog, ipcMain, shell, Tray, Menu, nativeImage } = require('electron')
const {
  createYtDlpTask,
  getYtDlpVersion,
  getYtDlpFormats,
  testBrowserCookies,
} = require('./ytdlpService.js')
const isDev = !app.isPackaged

/**
 * 内存任务池：
 * - key: taskId
 * - value: { stop: Function }
 */
const taskMap = new Map()

/** 主窗口引用，供托盘菜单操作 */
let mainWindowRef = null
/** 系统托盘实例 */
let tray = null
/**
 * 退出标志：为 true 时允许窗口真正关闭。
 * 平时点关闭按钮仅隐藏窗口（最小化到托盘），只有通过托盘"退出"才真正退出。
 */
let isQuitting = false

/**
 * 解析图标文件路径：
 * - 开发模式：public/icon.png
 * - 打包后：extraResources 中的 icon.png
 */
function resolveIconPath() {
  return isDev
    ? path.join(__dirname, '..', 'public', 'icon.png')
    : path.join(process.resourcesPath, 'icon.png')
}

/**
 * 加载应用图标，文件不存在时返回空图像（不崩溃）。
 */
function loadAppIcon() {
  try {
    const img = nativeImage.createFromPath(resolveIconPath())
    return img.isEmpty() ? nativeImage.createEmpty() : img
  } catch {
    return nativeImage.createEmpty()
  }
}

async function fileExists(filePath) {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

async function findLatestCookieFile() {
  const searchDirs = [
    app.getPath('downloads'),
    app.getPath('desktop'),
    app.getPath('documents'),
    process.cwd(),
  ].filter(Boolean)

  let matched = []
  for (const dirPath of searchDirs) {
    if (!(await fileExists(dirPath))) {
      continue
    }
    let entries = []
    try {
      entries = await readdir(dirPath)
    } catch {
      continue
    }

    const candidates = entries
      .filter((name) => /\.(txt|cookies)$/i.test(name) && /cookie/i.test(name))
      .map((name) => path.join(dirPath, name))

    for (const filePath of candidates) {
      try {
        const fileStat = await stat(filePath)
        if (fileStat.isFile()) {
          matched.push({ filePath, mtimeMs: fileStat.mtimeMs })
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  matched = matched.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return matched[0]?.filePath || ''
}

function createMainWindow() {
  const icon = loadAppIcon()

  mainWindowRef = new BrowserWindow({
    width: 1080,
    height: 770,
    minWidth: 980,
    minHeight: 700,
    frame: false, // 隐藏系统原生标题栏，使用自定义 TitleBar 组件
    icon: icon.isEmpty() ? undefined : icon,
    webPreferences: {
      // 使用 preload 暴露白名单 API，避免渲染层直接访问 Node 能力。
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  })

  // 点击关闭按钮时隐藏到托盘，而非真正退出（isQuitting=true 时才真正关闭）
  mainWindowRef.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault()
      mainWindowRef.hide()
    }
  })

  // 监听最大化/还原事件，通知渲染进程更新按钮图标
  mainWindowRef.on('maximize', () => mainWindowRef.webContents.send('window:maximize-changed', true))
  mainWindowRef.on('unmaximize', () => mainWindowRef.webContents.send('window:maximize-changed', false))

  if (isDev) {
    mainWindowRef.loadURL('http://localhost:5173')
    mainWindowRef.webContents.openDevTools({ mode: 'detach' })
    return
  }

  const htmlPath = path.join(__dirname, '..', 'dist', 'index.html')
  mainWindowRef.loadFile(htmlPath)
}

/**
 * 根据当前窗口状态动态构建托盘右键菜单。
 * 每次右键弹出前调用，确保"显示/隐藏"文案与实际状态一致。
 */
function buildTrayMenu() {
  const isVisible = mainWindowRef?.isVisible() ?? true

  return Menu.buildFromTemplate([
    {
      label: isVisible ? '隐藏主窗口' : '显示主窗口',
      click: () => {
        if (!mainWindowRef) return
        if (isVisible) {
          mainWindowRef.hide()
        } else {
          mainWindowRef.show()
          mainWindowRef.focus()
        }
      },
    },
    {
      label: '退出',
      click: () => {
        isQuitting = true
        app.quit()
      },
    },
  ])
}

/**
 * 创建系统托盘图标并绑定交互事件。
 */
function createTray() {
  const appIcon = loadAppIcon()
  // Windows 系统托盘图标推荐 16×16
  const trayIcon = process.platform === 'win32'
    ? appIcon.resize({ width: 16, height: 16 })
    : appIcon

  tray = new Tray(trayIcon)
  tray.setToolTip('可视化下载器')

  // macOS 通过 setContextMenu 挂载菜单；Windows/Linux 用 right-click + popUpContextMenu 实现动态菜单
  if (process.platform === 'darwin') {
    tray.setContextMenu(buildTrayMenu())
  } else {
    // 每次右键弹出前重新构建，确保显示/隐藏文案实时
    tray.on('right-click', () => {
      tray.popUpContextMenu(buildTrayMenu())
    })
  }

  // 单击图标：切换窗口显示/聚焦
  tray.on('click', () => {
    if (!mainWindowRef) return
    if (mainWindowRef.isVisible()) {
      mainWindowRef.focus()
    } else {
      mainWindowRef.show()
      mainWindowRef.focus()
    }
  })
}

app.whenReady().then(() => {
  createMainWindow()
  createTray()

  app.on('activate', () => {
    // macOS：点击 Dock 图标时若无窗口则重新创建
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow()
    }
  })
})

// 标记真正退出，确保 close 事件不再阻止关闭
app.on('before-quit', () => {
  isQuitting = true
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

/**
 * 获取当前可用的 yt-dlp 版本信息。
 */
ipcMain.handle('ytdlp:get-version', async () => {
  try {
    const version = await getYtDlpVersion()
    return { ok: true, version }
  } catch (error) {
    return { ok: false, message: error.message || '获取版本失败' }
  }
})

/**
 * 启动下载任务（统一使用 yt-dlp）。
 * 事件回传：ytdlp:task-update
 */
ipcMain.handle('ytdlp:start-task', async (event, payload) => {
  try {
    const task = await createYtDlpTask(payload, (data) => {
      event.sender.send('ytdlp:task-update', data)
      if (['finished', 'failed', 'stopped'].includes(data.type)) {
        taskMap.delete(task.taskId)
      }
    })

    taskMap.set(task.taskId, task)
    return { ok: true, taskId: task.taskId }
  } catch (error) {
    return { ok: false, message: error.message || '任务启动失败' }
  }
})

/**
 * 停止下载任务。
 */
ipcMain.handle('ytdlp:stop-task', async (_event, taskId) => {
  const task = taskMap.get(taskId)
  if (!task) {
    return { ok: false, message: '任务不存在或已结束' }
  }

  task.stop()
  return { ok: true }
})

/**
 * 打开目录选择器。
 */
ipcMain.handle('dialog:pick-directory', async () => {
  const focusedWindow = BrowserWindow.getFocusedWindow()
  const result = await dialog.showOpenDialog(focusedWindow, {
    title: '选择下载目录',
    properties: ['openDirectory', 'createDirectory'],
  })

  if (result.canceled || !result.filePaths?.length) {
    return { ok: false, message: '用户取消选择' }
  }

  return { ok: true, path: result.filePaths[0] }
})

/**
 * 选择 cookies.txt 文件。
 */
ipcMain.handle('dialog:pick-cookie-file', async () => {
  const focusedWindow = BrowserWindow.getFocusedWindow()
  const result = await dialog.showOpenDialog(focusedWindow, {
    title: '选择 cookies.txt 文件',
    properties: ['openFile'],
    filters: [
      { name: 'Cookie 文件', extensions: ['txt', 'cookies'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  })

  if (result.canceled || !result.filePaths?.length) {
    return { ok: false, message: '用户取消选择' }
  }

  return { ok: true, path: result.filePaths[0] }
})

/**
 * 自动检测最近的 cookies 文件。
 */
ipcMain.handle('dialog:auto-detect-cookie-file', async () => {
  try {
    const filePath = await findLatestCookieFile()
    if (!filePath) {
      return { ok: false, message: '未在常见目录找到 cookies 文件，请手动选择。' }
    }
    return { ok: true, path: filePath }
  } catch (error) {
    return { ok: false, message: error.message || '自动检测 cookies 文件失败' }
  }
})

/**
 * 打开指定目录。
 */
ipcMain.handle('shell:open-directory', async (_event, targetPath) => {
  try {
    const normalized = String(targetPath || '').trim()
    if (!normalized) {
      return { ok: false, message: '目录路径不能为空' }
    }
    const errorMessage = await shell.openPath(normalized)
    if (errorMessage) {
      return { ok: false, message: errorMessage }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error.message || '打开目录失败' }
  }
})

/**
 * 打开外部链接（例如 Cookie 导出教程）。
 */
ipcMain.handle('shell:open-external', async (_event, targetUrl) => {
  try {
    const normalized = String(targetUrl || '').trim()
    if (!normalized) {
      return { ok: false, message: '链接不能为空' }
    }
    await shell.openExternal(normalized)
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error.message || '打开外部链接失败' }
  }
})

/**
 * 窗口控制：最小化
 */
ipcMain.handle('window:minimize', (event) => {
  BrowserWindow.fromWebContents(event.sender)?.minimize()
})

/**
 * 窗口控制：最大化/还原切换
 */
ipcMain.handle('window:maximize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (win?.isMaximized()) {
    win.unmaximize()
  } else {
    win?.maximize()
  }
})

/**
 * 窗口控制：关闭
 */
ipcMain.handle('window:close', (event) => {
  BrowserWindow.fromWebContents(event.sender)?.close()
})

/**
 * 窗口控制：查询当前是否最大化
 */
ipcMain.handle('window:is-maximized', (event) => {
  return BrowserWindow.fromWebContents(event.sender)?.isMaximized() || false
})

/**
 * 获取文件最后修改时间（毫秒时间戳），用于判断 cookies.txt 新鲜度。
 */
ipcMain.handle('fs:get-file-mtime', async (_event, filePath) => {
  try {
    const normalized = String(filePath || '').trim()
    if (!normalized) {
      return { ok: false, message: '路径不能为空' }
    }
    const fileStat = await stat(normalized)
    return { ok: true, mtimeMs: fileStat.mtimeMs }
  } catch (error) {
    return { ok: false, message: error.message || '读取文件信息失败' }
  }
})

/**
 * 拉取可用格式列表（yt-dlp -F）。
 */
ipcMain.handle('ytdlp:get-formats', async (_event, url) => {
  try {
    const formats = await getYtDlpFormats(url)
    return { ok: true, formats }
  } catch (error) {
    return { ok: false, message: error.message || '读取格式失败' }
  }
})

/**
 * 验证指定浏览器的 Cookie 是否可被 yt-dlp 正常读取。
 * 使用 --print title 快速测试，不实际下载文件。
 */
ipcMain.handle('ytdlp:test-cookie', async (_event, { url, cookieBrowser }) => {
  try {
    const result = await testBrowserCookies(url, cookieBrowser)
    return result
  } catch (error) {
    return { ok: false, message: error.message || 'Cookie 验证失败' }
  }
})
