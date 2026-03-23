const { spawn } = require('node:child_process')
const { constants } = require('node:fs')
const { access, mkdir } = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')
const { app } = require('electron')

const BINARY_FILE_BY_PLATFORM = {
  win32: 'yt-dlp.exe',
  darwin: 'yt-dlp_macos',
  linux: 'yt-dlp_linux',
}

/** ffmpeg 各平台可执行文件名 */
const FFMPEG_FILE_BY_PLATFORM = {
  win32: 'ffmpeg.exe',
  darwin: 'ffmpeg',
  linux: 'ffmpeg',
}

let ensuredBinaryPath = ''
let ensureBinaryPromise = null
let cachedFfmpegPath = null

function getBinaryFileName() {
  const fileName = BINARY_FILE_BY_PLATFORM[process.platform]
  if (!fileName) {
    throw new Error(`当前平台暂不支持内置 yt-dlp：${process.platform}`)
  }
  return fileName
}

function getBundledBinaryPath() {
  const binaryName = getBinaryFileName()
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'bin', binaryName)
  }
  return path.join(__dirname, '..', 'bin', binaryName)
}

/**
 * 获取内置 ffmpeg 可执行文件的路径。
 * - 打包后：resources/bin/ffmpeg.exe（Windows）等
 * - 开发时：bin/ffmpeg.exe
 */
function getBundledFfmpegPath() {
  const ffmpegName = FFMPEG_FILE_BY_PLATFORM[process.platform] || 'ffmpeg'
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'bin', ffmpegName)
  }
  return path.join(__dirname, '..', 'bin', ffmpegName)
}

/**
 * 检测可用的 ffmpeg 路径：
 * 1. 优先使用 bin/ 内置版本
 * 2. 找不到则返回空字符串，由 yt-dlp 自行从 PATH 搜索
 *
 * 不抛出错误——缺少 ffmpeg 时 yt-dlp 会在运行时给出明确提示。
 */
async function ensureFfmpegBinary() {
  if (cachedFfmpegPath !== null) {
    return cachedFfmpegPath
  }
  const bundledPath = getBundledFfmpegPath()
  if (await fileExists(bundledPath)) {
    cachedFfmpegPath = bundledPath
    return bundledPath
  }
  // 未找到内置版本，返回空字符串，依赖系统 PATH 中的 ffmpeg
  cachedFfmpegPath = ''
  return ''
}

async function fileExists(filePath) {
  try {
    await access(filePath, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/**
 * 确保输出目录存在，避免 spawn 因 cwd 不存在而触发 ENOENT。
 */
async function ensureOutputDirectory(outputDir) {
  const normalized = String(outputDir || '').trim()
  if (!normalized) {
    throw new Error('下载目录不能为空')
  }

  await mkdir(path.resolve(normalized), { recursive: true })
}

async function ensureYtDlpBinary() {
  if (ensuredBinaryPath && (await fileExists(ensuredBinaryPath))) {
    return ensuredBinaryPath
  }

  if (ensureBinaryPromise) {
    return ensureBinaryPromise
  }

  ensureBinaryPromise = (async () => {
    const bundledBinaryPath = getBundledBinaryPath()
    if (await fileExists(bundledBinaryPath)) {
      ensuredBinaryPath = bundledBinaryPath
      return bundledBinaryPath
    }

    /**
     * 开发阶段允许使用系统 PATH 中的 yt-dlp，便于本地调试。
     * 打包产物请将可执行文件放入 resources/bin。
     */
    const pathBinaryName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
    if (!app.isPackaged) {
      ensuredBinaryPath = pathBinaryName
      return pathBinaryName
    }

    throw new Error(
      `未找到内置 yt-dlp 可执行文件。请确认存在：${bundledBinaryPath}`,
    )
  })().finally(() => {
    ensureBinaryPromise = null
  })

  return ensureBinaryPromise
}

function parseProgressLine(line) {
  // 示例： [download]  54.8% of 14.20MiB at 1.10MiB/s ETA 00:06
  const regex = /\[download\]\s+(\d+(?:\.\d+)?)%/
  const match = line.match(regex)
  if (!match) {
    return null
  }

  return Number(match[1])
}

/**
 * 归一化命令行输出，去除 ANSI 颜色控制符，便于日志展示与错误识别。
 */
function normalizeCliText(text) {
  return String(text || '')
    .replaceAll('\u001b', '')
    .trim()
}

/**
 * 裁剪错误详情，避免一次性抛出超长日志影响渲染层展示。
 */
function buildDetailSnippet(stderrText, stdoutText) {
  const source = normalizeCliText(stderrText) || normalizeCliText(stdoutText)
  if (!source) {
    return ''
  }

  const lines = source.split(/\r?\n/).filter(Boolean)
  return lines.slice(-20).join('\n')
}

/**
 * 识别 ffmpeg 缺失场景，给出更明确的错误提示。
 */
function isFfmpegMissing(stderrText, stdoutText) {
  const text = `${normalizeCliText(stderrText)}\n${normalizeCliText(stdoutText)}`
  const hasFfmpegKeyword = /(ffmpeg|ffprobe)/i.test(text)
  const hasMissingHint =
    /(not found|is not recognized|No such file or directory|not installed|找不到|未安装|无法识别)/i.test(
      text,
    )
  return hasFfmpegKeyword && hasMissingHint
}

function classifyFailure(stderrText, stdoutText) {
  const text = `${normalizeCliText(stderrText)}\n${normalizeCliText(stdoutText)}`

  // 网络错误优先，避免被 yt-dlp 打印的 Cookie 相关日志行（如
  // "[Cookies] Loading cookies from browser: firefox"）误匹配为权限错误。
  if (/ConnectionResetError\(10054\)|Connection aborted/i.test(text)) {
    return 'B 站 CDN 重置了连接（10054）。建议稍后重试，或更换网络/代理，也可尝试降低清晰度。'
  }

  if (/Unable to download API page|Connection to .+ timed out/i.test(text)) {
    return '访问接口超时。请检查代理/网络连通性，或提高超时后重试。'
  }

  if (/Giving up after \d+ retries/i.test(text)) {
    return '多次重试后仍失败。建议检查网络或稍后重试。'
  }

  if (/CERTIFICATE_VERIFY_FAILED/i.test(text)) {
    return 'SSL 证书验证失败。请检查系统时间，或更换代理后重试。'
  }

  if (/Could not copy Chrome cookie database/i.test(text)) {
    return '读取 Chromium Cookie 失败。请先完全关闭浏览器后台进程，或改用 Firefox / cookies.txt。'
  }

  if (/Requested format is not available/i.test(text)) {
    return '所选格式在当前视频（或分 P）不可用。建议清空"格式代码"，改用表达式或重新拉取格式。'
  }

  // 仅匹配 yt-dlp 明确报出的鉴权拒绝信息，避免把正常的 Cookie 加载日志误判为权限问题。
  if (/premium.*required|login.*required|This video is only available.*member/i.test(text)) {
    return '当前清晰度需要登录态或会员权限。请使用浏览器 Cookie，或切换到更低清晰度。'
  }

  if (/authentication required|Sign in to confirm your age/i.test(text)) {
    return '当前视频需要登录后才能观看。请提供已登录账号的浏览器 Cookie 或 cookies.txt。'
  }

  return ''
}
function isRequestedFormatUnavailable(stderrText, stdoutText) {
  const text = `${normalizeCliText(stderrText)}\n${normalizeCliText(stdoutText)}`
  return /Requested format is not available/i.test(text)
}

function isFatalNetworkLine(line) {
  const text = normalizeCliText(line)
  return (
    /Unable to download API page/i.test(text) ||
    /Connection to .+ timed out/i.test(text) ||
    /Giving up after \d+ retries/i.test(text) ||
    /CERTIFICATE_VERIFY_FAILED/i.test(text) ||
    /Failed to resolve .+getaddrinfo failed/i.test(text)
  )
}

/**
 * 组合失败消息：
 * - 优先给出可执行的中文提示
 * - 同时附带 stderr / stdout 片段，便于定位真实报错
 */
function buildFailedMessage(code, stderrText, stdoutText) {
  const detail = buildDetailSnippet(stderrText, stdoutText)
  const classified = classifyFailure(stderrText, stdoutText)
  const prefix =
    classified ||
    (isFfmpegMissing(stderrText, stdoutText)
      ? '检测到 ffmpeg/ffprobe 不可用。若下载的是分离音视频格式，请先安装 ffmpeg 并加入 PATH。'
      : `任务异常结束，退出码 ${code}`)

  if (!detail) {
    return prefix
  }

  return `${prefix}\n--- 详细信息 ---\n${detail}`
}

function buildArgs(payload) {
  const {
    url,
    outputDir,
    format = 'bestvideo+bestaudio/best',
    formatCode = '',
    audioOnly = false,
    noPlaylist = false,
    cookiesFromBrowser = '',
    cookieFilePath = '',
    proxy = '',
    socketTimeout = 20,
    forceIpv4 = false,
    writeSubtitles = false,
    writeAutoSubtitles = false,
    embedSubtitles = false,
    subtitleLanguages = 'zh-Hans,zh,en',
    subtitleFormat = 'srt',
    // 每次网络请求之间的等待时间（秒），B 站等 CDN 拦截时可设为 1~3
    sleepRequests = 0,
    // 最大重试次数（yt-dlp 默认 10）
    retries = 10,
    // ffmpeg 可执行文件路径（由 ensureFfmpegBinary 传入，非用户配置项）
    ffmpegLocation = '',
    // 播放列表条目范围，如 "1-5" "1,3,5"，空字符串表示全部（需 noPlaylist=false）
    playlistItems = '',
    // 嵌入封面缩略图（--embed-thumbnail，需 ffmpeg）
    embedThumbnail = false,
    // 写入视频元数据（标题/作者/上传日期等，--embed-metadata）
    embedMetadata = false,
  } = payload

  if (!url || !url.trim()) {
    throw new Error('URL 不能为空')
  }

  if (!outputDir || !outputDir.trim()) {
    throw new Error('下载目录不能为空')
  }

  const args = [
    '--newline',
    '--progress',
    '--no-warnings',
    '-P',
    outputDir,
    '-o',
    '%(title)s.%(ext)s',
  ]

  // 仅下载当前页面对应的视频，避免在 B 站自动展开整组/多 P。
  if (noPlaylist) {
    args.push('--no-playlist')
  }

  // 播放列表模式下可指定条目范围（如 "1-10"），空时下载全部。
  const normalizedPlaylistItems = String(playlistItems || '').trim()
  if (!noPlaylist && normalizedPlaylistItems) {
    args.push('--playlist-items', normalizedPlaylistItems)
  }

  // 优先使用 cookies 文件，规避浏览器数据库复制/DPAPI 解密失败问题。
  const normalizedCookieFilePath = String(cookieFilePath || '').trim()
  if (normalizedCookieFilePath) {
    args.push('--cookies', normalizedCookieFilePath)
  }

  // 未指定 cookies 文件时，回退读取浏览器登录态。
  const cookieBrowser = String(cookiesFromBrowser || '').trim()
  if (!normalizedCookieFilePath && cookieBrowser) {
    args.push('--cookies-from-browser', cookieBrowser)
  }

  const normalizedProxy = String(proxy || '').trim()
  if (normalizedProxy) {
    args.push('--proxy', normalizedProxy)
  }

  const timeoutNumber = Number(socketTimeout)
  if (!Number.isNaN(timeoutNumber) && timeoutNumber > 0) {
    args.push('--socket-timeout', String(timeoutNumber))
  }

  if (forceIpv4) {
    args.push('--force-ipv4')
  }

  // B 站 CDN 会校验 Referer，缺失时概率触发 ConnectionResetError(10054)。
  // 自动识别 bilibili 链接并注入，无需用户手动配置。
  const isBilibili = /bilibili\.com/i.test(String(url || ''))
  if (isBilibili) {
    args.push('--add-header', 'Referer:https://www.bilibili.com')
  }

  // 每次网络请求之间的最小等待时间（秒），有助于绕过 CDN 频率限制。
  const sleepRequestsNumber = Number(sleepRequests)
  if (!Number.isNaN(sleepRequestsNumber) && sleepRequestsNumber > 0) {
    args.push('--sleep-requests', String(sleepRequestsNumber))
  }

  // 自定义最大重试次数（默认 10）。
  const retriesNumber = Number(retries)
  if (!Number.isNaN(retriesNumber) && retriesNumber > 0) {
    args.push('--retries', String(retriesNumber))
  }

  /**
   * 字幕参数：
   * - 可选普通字幕 / 自动字幕
   * - 支持语言与字幕格式
   * - 可选嵌入视频（仅视频下载场景）
   */
  const enableSubtitleDownload =
    Boolean(writeSubtitles) || Boolean(writeAutoSubtitles) || Boolean(embedSubtitles)
  if (enableSubtitleDownload) {
    if (writeSubtitles || embedSubtitles) {
      args.push('--write-subs')
    }
    if (writeAutoSubtitles) {
      args.push('--write-auto-subs')
    }

    const normalizedSubtitleLanguages = String(subtitleLanguages || '').trim()
    if (normalizedSubtitleLanguages) {
      args.push('--sub-langs', normalizedSubtitleLanguages)
    }

    const normalizedSubtitleFormat = String(subtitleFormat || '').trim()
    if (normalizedSubtitleFormat) {
      args.push('--sub-format', normalizedSubtitleFormat)
    }

    if (!audioOnly && embedSubtitles) {
      args.push('--embed-subs')
    }
  }

  // 若检测到内置 ffmpeg，显式指定路径，避免 yt-dlp 在 PATH 中找不到而报错。
  const normalizedFfmpegLocation = String(ffmpegLocation || '').trim()
  if (normalizedFfmpegLocation) {
    args.push('--ffmpeg-location', normalizedFfmpegLocation)
  }

  // 嵌入封面缩略图（仅视频格式，需要 ffmpeg；音频模式下 yt-dlp 也支持但效果因格式而异）。
  if (embedThumbnail) {
    args.push('--embed-thumbnail')
  }

  // 写入视频元数据（标题、作者、上传日期、描述、章节等）。
  if (embedMetadata) {
    args.push('--embed-metadata')
  }

  if (audioOnly) {
    args.push('-x', '--audio-format', 'mp3')
  } else {
    args.push('-f', formatCode || format)
  }

  args.push(url)
  return args
}

async function getYtDlpVersion() {
  const command = await ensureYtDlpBinary()
  return new Promise((resolve, reject) => {
    const child = spawn(command, ['--version'], { windowsHide: true })

    let output = ''
    let errOutput = ''

    child.stdout.on('data', (chunk) => {
      output += chunk.toString()
    })

    child.stderr.on('data', (chunk) => {
      errOutput += chunk.toString()
    })

    child.on('error', (error) => {
      reject(
        new Error(
          `无法执行内置 yt-dlp。详细信息：${error.message}`,
        ),
      )
    })

    child.on('close', (code) => {
      if (code === 0) {
        resolve(output.trim())
      } else {
        reject(new Error(errOutput || '获取 yt-dlp 版本失败'))
      }
    })
  })
}

function parseFormatLine(line) {
  // 常见行格式：
  // 137          mp4        1920x1080   ...   video only
  // 我们只做保守解析，避免格式变化导致崩溃。
  const cleaned = line.trim()
  if (!cleaned) {
    return null
  }

  // 排除标题行、分隔线等非数据行。
  if (
    cleaned.startsWith('ID ') ||
    cleaned.startsWith('format code') ||
    cleaned.startsWith('[') ||
    cleaned.startsWith('WARNING:') ||
    cleaned.startsWith('ERROR:') ||
    /^-+$/.test(cleaned)
  ) {
    return null
  }

  /**
   * 只匹配真实格式行，避免把类似
   * [BiliBili] ... / WARNING: ... 这类日志行误判为格式项。
   * code 允许数字、字母、下划线、横杠。
   */
  const match = cleaned.match(/^([A-Za-z0-9_-]+)\s+(\S+)\s+(.+)$/)
  if (!match) {
    return null
  }

  return {
    code: match[1],
    ext: match[2],
    note: match[3],
    raw: cleaned,
  }
}

async function getYtDlpFormats(url) {
  if (!url || !url.trim()) {
    throw new Error('URL 不能为空')
  }

  const command = await ensureYtDlpBinary()
  const args = ['-F', '--no-warnings', url]

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true })

    let output = ''
    let errOutput = ''

    child.stdout.on('data', (chunk) => {
      output += chunk.toString()
    })

    child.stderr.on('data', (chunk) => {
      errOutput += chunk.toString()
    })

    child.on('error', (error) => {
      reject(
        new Error(
          `无法执行内置 yt-dlp。详细信息：${error.message}`,
        ),
      )
    })

    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(errOutput || '读取格式失败'))
        return
      }

      const lines = output.split(/\r?\n/)
      const formats = lines.map(parseFormatLine).filter(Boolean)

      if (!formats.length) {
        reject(new Error('未解析到可用格式，请确认链接有效'))
        return
      }

      resolve(formats)
    })
  })
}

async function createYtDlpTask(payload, onUpdate) {
  const taskId = crypto.randomUUID()
  const clientJobId = String(payload?.clientJobId || '').trim()
  const command = await ensureYtDlpBinary()
  const ffmpegLocation = await ensureFfmpegBinary()
  const args = buildArgs({ ...payload, ffmpegLocation })
  await ensureOutputDirectory(payload.outputDir)
  const shouldFallbackToBest = Boolean(payload?.fallbackToBest) && !payload?.audioOnly
  let currentChild = null
  let stopRequested = false

  const publish = (data) => {
    onUpdate({ taskId, clientJobId, ...data })
  }

  /**
   * 尝试终止当前下载进程树：
   * - Windows 使用 taskkill /T /F，避免仅父进程退出而子进程残留
   * - 其他平台回落为 SIGTERM
   */
  const stopProcessTree = (child) =>
    new Promise((resolve) => {
      if (!child || typeof child.pid !== 'number') {
        resolve(false)
        return
      }

      if (process.platform === 'win32') {
        const killer = spawn(
          'taskkill',
          ['/pid', String(child.pid), '/t', '/f'],
          { windowsHide: true },
        )
        killer.on('error', () => {
          try {
            child.kill()
            resolve(true)
          } catch {
            resolve(false)
          }
        })
        killer.on('close', (code) => {
          if (code === 0) {
            resolve(true)
            return
          }
          try {
            child.kill()
            resolve(true)
          } catch {
            resolve(false)
          }
        })
        return
      }

      try {
        child.kill('SIGTERM')
        resolve(true)
      } catch {
        resolve(false)
      }
    })

  const runOnce = (runArgs) =>
    new Promise((resolve) => {
      if (stopRequested) {
        resolve({
          ok: false,
          code: -2,
          stdout: '',
          stderr: '',
          error: '',
        })
        return
      }

      const child = spawn(command, runArgs, {
        windowsHide: true,
        // 强制 Python（yt-dlp）使用 UTF-8 输出，避免 Windows 中文环境下出现乱码。
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      })
      currentChild = child

      let stdoutBuffer = ''
      let stderrBuffer = ''
      let fatalAbortTriggered = false
      let settled = false

      const finishOnce = (result) => {
        if (settled) {
          return
        }
        settled = true
        resolve(result)
      }

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString()
        stdoutBuffer += text
        const lines = text.split(/\r?\n/).filter(Boolean)

        lines.forEach((line) => {
          const progress = parseProgressLine(line)
          if (typeof progress === 'number') {
            publish({ type: 'progress', progress, line })
          } else {
            publish({ type: 'log', line })
          }
        })
      })

      child.stderr.on('data', (chunk) => {
        const text = chunk.toString()
        stderrBuffer += text
        const lines = text.split(/\r?\n/).filter(Boolean)
        lines.forEach((line) => {
          // B 站 extractor 会对「需要大会员的格式」输出非致命 WARNING，
          // 用 info-log 类型区分，避免 UI 将其渲染为错误样式混淆用户。
          const isBilibiliPremiumHint =
            /you have to become a premium member to download/i.test(line)
          publish({ type: isBilibiliPremiumHint ? 'info-log' : 'error-log', line })
          if (!stopRequested && !fatalAbortTriggered && isFatalNetworkLine(line)) {
            fatalAbortTriggered = true
            publish({
              type: 'log',
              line: '检测到致命网络错误，正在提前终止当前任务。',
            })
            stopProcessTree(child).finally(() => {
              finishOnce({
                ok: false,
                code: -3,
                stdout: stdoutBuffer,
                stderr: stderrBuffer,
                error: '',
              })
            })
          }
        })
      })

      child.on('error', (error) => {
        finishOnce({
          ok: false,
          code: -1,
          stdout: stdoutBuffer,
          stderr: stderrBuffer,
          error: error.message,
        })
      })

      child.on('close', (code) => {
        finishOnce({
          ok: code === 0,
          code,
          stdout: stdoutBuffer,
          stderr: stderrBuffer,
          error: '',
        })
      })
    })

  /**
   * 启动一次 yt-dlp 子进程并等待结束。
   * 这里封装成 Promise，方便在失败后按策略执行二次降级重试。
   */
  ;(async () => {
    if (stopRequested) {
      publish({ type: 'stopped', message: '任务已停止' })
      return
    }

    const primary = await runOnce(args)

    if (stopRequested) {
      publish({ type: 'stopped', message: '任务已停止' })
      return
    }

    if (primary.ok) {
      publish({ type: 'finished', message: '下载完成' })
      return
    }

    if (primary.error) {
      publish({
        type: 'failed',
        message: `任务启动失败：${primary.error}`,
      })
      return
    }

    const canFallback =
      shouldFallbackToBest &&
      !stopRequested &&
      isRequestedFormatUnavailable(primary.stderr, primary.stdout) &&
      (Boolean(payload?.formatCode) || String(payload?.format || '').trim() !== 'best')

    if (canFallback) {
      publish({
        type: 'log',
        line: '检测到任务失败，尝试降级到 -f best 重试一次。',
      })

      const fallbackArgs = buildArgs({
        ...payload,
        formatCode: '',
        format: 'best',
        ffmpegLocation,
      })

      const fallback = await runOnce(fallbackArgs)
      if (stopRequested) {
        publish({ type: 'stopped', message: '任务已停止' })
        return
      }

      if (fallback.ok) {
        publish({ type: 'finished', message: '下载完成（已自动降级为 best）' })
      } else if (fallback.error) {
        publish({
          type: 'failed',
          message: `任务启动失败：${fallback.error}`,
        })
      } else {
        publish({
          type: 'failed',
          message: buildFailedMessage(fallback.code, fallback.stderr, fallback.stdout),
        })
      }
      return
    }

    publish({
      type: 'failed',
      message: buildFailedMessage(primary.code, primary.stderr, primary.stdout),
    })
  })()

  return {
    taskId,
    stop: async () => {
      if (stopRequested) {
        return
      }
      stopRequested = true
      const killed = await stopProcessTree(currentChild)
      if (!currentChild || !killed) {
        // 若尚未启动或未能发送终止信号，直接下发 stopped，避免前端卡在 running。
        publish({ type: 'stopped', message: '任务已停止' })
      }
    },
  }
}

/**
 * 验证 yt-dlp 能否从指定浏览器读取到有效 Cookie。
 *
 * 原理：
 * - 执行 `yt-dlp --cookies-from-browser <browser> --print title --no-warnings URL`
 * - 能正常打印视频标题 → Cookie 读取成功，鉴权通过
 * - 输出包含 Cookie/鉴权相关错误 → Cookie 读取失败
 *
 * 注意：部分网站（如抖音）依赖动态 Cookie（msToken），即使 Cookie 读取成功也可能仍然
 * 无法下载；此函数仅验证"浏览器 Cookie 数据库能否被 yt-dlp 读取"，不保证下载成功。
 *
 * @param {string} url  用于测试的视频 URL
 * @param {string} cookieBrowser  浏览器标识，如 'firefox' 'chrome' 'edge'
 * @returns {Promise<{ ok: boolean, title?: string, message?: string }>}
 */
async function testBrowserCookies(url, cookieBrowser) {
  const command = await ensureYtDlpBinary()
  const normalizedUrl = String(url || '').trim()
  const normalizedBrowser = String(cookieBrowser || '').trim()

  if (!normalizedUrl) throw new Error('URL 不能为空')
  if (!normalizedBrowser) throw new Error('请先选择浏览器')

  return new Promise((resolve) => {
    // 仅打印标题，不下载文件，速度快且无副作用。
    const args = [
      '--cookies-from-browser', normalizedBrowser,
      '--print', 'title',
      '--no-warnings',
      '--socket-timeout', '15',
      normalizedUrl,
    ]

    const child = spawn(command, args, { windowsHide: true })

    let stdout = ''
    let stderr = ''

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })

    child.on('error', (err) => {
      resolve({ ok: false, message: `yt-dlp 启动失败：${err.message}` })
    })

    child.on('close', (code) => {
      const combinedText = normalizeCliText(`${stdout}\n${stderr}`)

      // Chrome 在进程运行时数据库被锁，无法复制。
      if (/Could not copy .+ cookie database/i.test(combinedText)) {
        resolve({
          ok: false,
          message: `无法读取 ${normalizedBrowser} Cookie 数据库，请确保已完全关闭该浏览器（包括后台进程）后重试。`,
        })
        return
      }

      // Windows DPAPI 解密失败（Chrome 加密 Cookie）。
      if (/Failed to decrypt with DPAPI/i.test(combinedText)) {
        resolve({
          ok: false,
          message: 'Cookie 解密失败（DPAPI）。请切换为 Firefox 或使用 cookies.txt 文件。',
        })
        return
      }

      // 鉴权 / 登录相关错误。
      if (/Fresh cookies.*needed|login.*required|Sign in/i.test(combinedText)) {
        resolve({
          ok: false,
          message: `Cookie 读取成功，但网站要求重新登录（Fresh cookies needed）。请确保已在 ${normalizedBrowser} 中登录该网站。`,
        })
        return
      }

      if (code === 0) {
        const title = stdout.trim().split('\n')[0]?.trim()
        resolve({
          ok: true,
          message: title
            ? `Cookie 读取成功，视频标题：《${title}》`
            : 'Cookie 读取成功（无标题返回）',
        })
        return
      }

      // 其他未识别错误，截取最后 5 行 stderr 辅助定位。
      const errLines = stderr.trim().split('\n').filter(Boolean).slice(-5).join('\n')
      resolve({
        ok: false,
        message: `验证失败（退出码 ${code}）${errLines ? `\n${errLines}` : ''}`,
      })
    })
  })
}

module.exports = {
  getYtDlpVersion,
  getYtDlpFormats,
  createYtDlpTask,
  testBrowserCookies,
}
