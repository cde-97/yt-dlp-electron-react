import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  Card,
  Checkbox,
  Col,
  Collapse,
  Drawer,
  Input,
  Progress,
  Row,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd'
import TitleBar from './components/TitleBar.jsx'

const HISTORY_KEY = 'ytdlp.download.history'
const COOKIE_HELP_URL = 'https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp'

/** 状态 → Tag 颜色映射 */
const STATUS_TAG_COLOR = {
  queued: 'default',
  starting: 'processing',
  running: 'processing',
  stopping: 'warning',
  finished: 'success',
  skipped: 'cyan',
  failed: 'error',
  stopped: 'default',
}

/** 状态 → 中文标签 */
const STATUS_LABEL = {
  queued: '排队中',
  starting: '启动中',
  running: '下载中',
  stopping: '停止中',
  finished: '已完成',
  skipped: '已跳过',
  failed: '已失败',
  stopped: '已停止',
}

/**
 * 对已知平台的特殊 URL 格式做规范化处理，返回 yt-dlp 可识别的标准链接。
 * 目前处理的场景：
 *   - 抖音精选/推荐页：?modal_id=xxx → /video/xxx
 */
function normalizeUrl(raw) {
  const trimmed = (raw || '').trim()
  try {
    const parsed = new URL(trimmed)
    // 抖音：https://www.douyin.com/xxx?modal_id=7xxxxxxx
    if (/douyin\.com$/i.test(parsed.hostname)) {
      const modalId = parsed.searchParams.get('modal_id')
      if (modalId) {
        return `https://www.douyin.com/video/${modalId}`
      }
    }
  } catch {
    // URL 解析失败，原样返回
  }
  return trimmed
}

/**
 * 根据文件修改时间返回 Cookie 新鲜度描述。
 * 抖音的 msToken 等短效字段约 1 小时失效，故以此为阈值。
 */
function getCookieFreshness(mtimeMs) {
  if (!mtimeMs) return null
  const ageMinutes = (Date.now() - mtimeMs) / 60000
  if (ageMinutes < 60) {
    return { status: 'success', label: `新鲜（${Math.round(ageMinutes)} 分钟前导出）` }
  }
  if (ageMinutes < 180) {
    const h = Math.floor(ageMinutes / 60), m = Math.round(ageMinutes % 60)
    return { status: 'warning', label: `可能失效（${h} 小时 ${m} 分钟前导出）` }
  }
  const hours = (ageMinutes / 60).toFixed(1)
  return { status: 'error', label: `已过期（${hours} 小时前导出，建议重新导出）` }
}

const QUALITY_PRESETS = [
  { key: 'best', label: '自动最佳（默认）', format: 'bestvideo+bestaudio/best' },
  { key: '1080', label: '1080P 及以下', format: 'bv*[height<=1080]+ba/b[height<=1080]/best[height<=1080]' },
  { key: '720', label: '720P 及以下', format: 'bv*[height<=720]+ba/b[height<=720]/best[height<=720]' },
  { key: '480', label: '480P 及以下', format: 'bv*[height<=480]+ba/b[height<=480]/best[height<=480]' },
]

function App() {
  const [url, setUrl] = useState('')
  const [outputDir, setOutputDir] = useState('D:/Downloads')
  const [audioOnly, setAudioOnly] = useState(false)
  const [fallbackToBest, setFallbackToBest] = useState(true)
  const [openDirAfterFinish, setOpenDirAfterFinish] = useState(false)
  const [noPlaylist, setNoPlaylist] = useState(true)
  const [cookiesFromBrowser, setCookiesFromBrowser] = useState('')
  const [cookieTestLoading, setCookieTestLoading] = useState(false)
  const [cookieTestResult, setCookieTestResult] = useState(null) // null | { ok, message }
  const [cookieFilePath, setCookieFilePath] = useState('')
  const [cookieFileMtime, setCookieFileMtime] = useState(null)
  const [proxy, setProxy] = useState('')
  const [socketTimeout, setSocketTimeout] = useState(60)
  const [forceIpv4, setForceIpv4] = useState(true)
  const [sleepRequests, setSleepRequests] = useState(0)
  const [retries, setRetries] = useState(10)
  const [playlistItems, setPlaylistItems] = useState('')
  const [embedThumbnail, setEmbedThumbnail] = useState(false)
  const [embedMetadata, setEmbedMetadata] = useState(false)
  const [writeSubtitles, setWriteSubtitles] = useState(false)
  const [writeAutoSubtitles, setWriteAutoSubtitles] = useState(false)
  const [embedSubtitles, setEmbedSubtitles] = useState(false)
  const [subtitleLanguages, setSubtitleLanguages] = useState('zh-Hans,zh,en')
  const [subtitleFormat, setSubtitleFormat] = useState('srt')
  const [qualityPreset, setQualityPreset] = useState('best')
  const [format, setFormat] = useState('bestvideo+bestaudio/best')
  const [formatCode, setFormatCode] = useState('')
  const [formats, setFormats] = useState([])
  const [isLoadingFormats, setIsLoadingFormats] = useState(false)
  const [version, setVersion] = useState('检测中...')
  const [logs, setLogs] = useState([])
  const [showLogs, setShowLogs] = useState(false)
  const [jobs, setJobs] = useState([])
  const [history, setHistory] = useState([])
  const startLockRef = useRef(false)
  const finalizedTaskRef = useRef(new Set())
  // jobsRef 始终与 jobs 状态同步，用于在 setJobs updater 外部查询当前任务信息。
  const jobsRef = useRef([])

  // 保持 jobsRef 与 jobs 状态同步，供事件回调在 setJobs updater 外部查询任务信息。
  useEffect(() => {
    jobsRef.current = jobs
  }, [jobs])

  const runningJob = useMemo(() => {
    return jobs.find(
      (item) =>
        ['running', 'stopping'].includes(item.status) && Boolean(item.taskId),
    )
  }, [jobs])

  const canEnqueue = useMemo(() => {
    return url.trim().length > 0 && outputDir.trim().length > 0
  }, [url, outputDir])

  const hasAdvancedConfig = useMemo(() => {
    return (
      Boolean(formatCode) ||
      Boolean(cookiesFromBrowser) ||
      Boolean(cookieFilePath) ||
      Boolean(proxy) ||
      forceIpv4 !== true ||
      Number(socketTimeout) !== 60 ||
      Number(sleepRequests) !== 0 ||
      Number(retries) !== 10 ||
      writeSubtitles ||
      writeAutoSubtitles ||
      embedSubtitles ||
      subtitleLanguages !== 'zh-Hans,zh,en' ||
      subtitleFormat !== 'srt' ||
      Boolean(playlistItems) ||
      embedThumbnail ||
      embedMetadata
    )
  }, [
    formatCode,
    cookiesFromBrowser,
    cookieFilePath,
    proxy,
    forceIpv4,
    socketTimeout,
    sleepRequests,
    retries,
    writeSubtitles,
    writeAutoSubtitles,
    embedSubtitles,
    subtitleLanguages,
    subtitleFormat,
    playlistItems,
    embedThumbnail,
    embedMetadata,
  ])

  const addLog = useCallback((message) => {
    const text = `[${new Date().toLocaleTimeString()}] ${message}`
    setLogs((prev) => [text, ...prev].slice(0, 200))
  }, [])

  const appendHistory = useCallback((record) => {
    setHistory((prev) => [record, ...prev].slice(0, 50))
  }, [])

  useEffect(() => {
    try {
      const raw = localStorage.getItem(HISTORY_KEY)
      if (!raw) {
        return
      }
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        setHistory(parsed)
      }
    } catch {
      // 历史记录解析失败不影响主流程，直接忽略。
    }
  }, [])

  useEffect(() => {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history))
  }, [history])

  useEffect(() => {
    if (!window.ytdlpApi) {
      setVersion('未检测到 Electron 环境')
      addLog('当前处于浏览器模式，无法直接调用 yt-dlp。')
      return
    }

    let disposed = false
    const dispose = window.ytdlpApi.onTaskUpdate((data) => {
      if (disposed) {
        return
      }

      const FINAL_TYPES = ['finished', 'failed', 'stopped']

      // ─── 日志（非副作用，可在 updater 外安全调用）───────────────────────
      if (data.type === 'log' || data.type === 'error-log' || data.type === 'info-log') {
        // info-log：非致命提示（如 B 站大会员格式跳过），加 [提示] 前缀区分
        const prefix = data.type === 'info-log' ? '[提示] ' : ''
        addLog(`[${data.taskId}] ${prefix}${data.line}`)
      }

      // ─── 终态副作用（必须在 setJobs updater 外执行）─────────────────────
      // React StrictMode 会对 state updater 执行两次以检测副作用。
      // 若把 finalizedTaskRef.add / appendHistory 放在 updater 内，
      // 第二次执行时 finalizedTaskRef.has 已为 true，导致状态被还原成旧值，
      // 从而出现"历史已记录 failed 但队列仍显示 running"的问题。
      if (FINAL_TYPES.includes(data.type) && data.taskId) {
        // 去重：同一 taskId 只处理一次终态
        if (finalizedTaskRef.current.has(data.taskId)) {
          return
        }
        finalizedTaskRef.current.add(data.taskId)

        // 从 jobsRef 中查找对应任务，用于写入历史和打开目录
        const matchingJob = jobsRef.current.find(
          (job) =>
            (Boolean(data.taskId) && job.taskId === data.taskId) ||
            (Boolean(data.clientJobId) && job.id === data.clientJobId),
        )

        if (matchingJob) {
          let finalStatus, finalMessage

          if (data.type === 'finished') {
            finalStatus = matchingJob.alreadyDownloaded ? 'skipped' : 'finished'
            finalMessage = matchingJob.alreadyDownloaded
              ? '文件已存在，已跳过下载'
              : matchingJob.subtitleUnavailable
                ? '下载完成（未找到匹配字幕）'
                : (data.message || '下载完成')

            // 仅在首次完成时触发打开目录，避免重复执行
            if (matchingJob.openDirAfterFinish && matchingJob.status !== 'finished') {
              window.ytdlpApi
                .openDirectory(matchingJob.outputDir)
                .then((result) => {
                  if (!result?.ok) {
                    addLog(`[${data.taskId}] 打开目录失败：${result?.message || '未知错误'}`)
                  }
                })
                .catch((error) => {
                  addLog(`[${data.taskId}] 打开目录失败：${error.message || '未知错误'}`)
                })
            }
          } else if (data.type === 'failed') {
            finalStatus = 'failed'
            finalMessage = data.message || '任务失败'
          } else {
            finalStatus = 'stopped'
            finalMessage = data.message || '任务已停止'
          }

          addLog(`[${data.taskId}] ${finalMessage}`)
          appendHistory({
            time: new Date().toISOString(),
            url: matchingJob.url,
            outputDir: matchingJob.outputDir,
            status: finalStatus,
            message: finalMessage,
          })
        }
      }

      // ─── 纯 state 更新（updater 内不含任何副作用）───────────────────────
      setJobs((prev) =>
        prev.map((job) => {
          const matchedByTaskId = Boolean(data.taskId) && job.taskId === data.taskId
          const matchedByClientJobId = Boolean(data.clientJobId) && job.id === data.clientJobId
          if (!matchedByTaskId && !matchedByClientJobId) {
            return job
          }

          // 若后端事件携带了 taskId 而前端 job 尚未记录，先补全
          const currentJob =
            !job.taskId && data.taskId ? { ...job, taskId: data.taskId } : job

          if (data.type === 'log' || data.type === 'error-log' || data.type === 'info-log') {
            const lineText = String(data.line || '')
            const alreadyDownloaded = /has already been downloaded/i.test(lineText)
            const subtitleUnavailable =
              /There are no subtitles for the requested languages/i.test(lineText)
            if (alreadyDownloaded || subtitleUnavailable) {
              return {
                ...currentJob,
                alreadyDownloaded: currentJob.alreadyDownloaded || alreadyDownloaded,
                subtitleUnavailable: currentJob.subtitleUnavailable || subtitleUnavailable,
              }
            }
            return currentJob
          }

          if (data.type === 'progress') {
            return { ...currentJob, progress: data.progress || 0 }
          }

          if (data.type === 'finished') {
            const finalStatus = currentJob.alreadyDownloaded ? 'skipped' : 'finished'
            const finalMessage = currentJob.alreadyDownloaded
              ? '文件已存在，已跳过下载'
              : currentJob.subtitleUnavailable
                ? '下载完成（未找到匹配字幕）'
                : (data.message || '下载完成')
            return { ...currentJob, status: finalStatus, progress: 100, message: finalMessage }
          }

          if (data.type === 'failed') {
            return { ...currentJob, status: 'failed', message: data.message || '任务失败' }
          }

          if (data.type === 'stopped') {
            return { ...currentJob, status: 'stopped', message: data.message || '任务已停止' }
          }

          return currentJob
        }),
      )
    })

    const initVersion = async () => {
      try {
        const res = await window.ytdlpApi.getVersion()
        if (disposed) {
          return
        }
        if (res.ok) {
          setVersion(res.version)
          addLog(`yt-dlp 版本：${res.version}`)
        } else {
          setVersion('检测失败')
          addLog(res.message || '版本检测失败')
        }
      } catch (error) {
        if (disposed) {
          return
        }
        setVersion('检测失败')
        addLog(error.message || '版本检测发生异常')
      }
    }

    initVersion()

    return () => {
      disposed = true
      dispose()
    }
  }, [addLog, appendHistory])

  const runQueuedJob = useCallback(async (job) => {
    if (!window.ytdlpApi) {
      addLog('缺少 Electron API，无法执行任务。')
      return
    }

    startLockRef.current = true
    setJobs((prev) => prev.map((item) => (item.id === job.id ? { ...item, status: 'starting' } : item)))

    try {
      const result = await window.ytdlpApi.startTask({
        clientJobId: job.id,
        url: job.url,
        outputDir: job.outputDir,
        audioOnly: job.audioOnly,
        format: job.formatExpr,
        formatCode: job.formatCode,
        fallbackToBest: job.fallbackToBest,
        noPlaylist: job.noPlaylist,
        cookiesFromBrowser: job.cookiesFromBrowser,
        cookieFilePath: job.cookieFilePath,
        proxy: job.proxy,
        socketTimeout: job.socketTimeout,
        forceIpv4: job.forceIpv4,
        sleepRequests: job.sleepRequests,
        retries: job.retries,
        writeSubtitles: job.writeSubtitles,
        writeAutoSubtitles: job.writeAutoSubtitles,
        embedSubtitles: job.embedSubtitles,
        subtitleLanguages: job.subtitleLanguages,
        subtitleFormat: job.subtitleFormat,
        playlistItems: job.playlistItems,
        embedThumbnail: job.embedThumbnail,
        embedMetadata: job.embedMetadata,
      })

      if (!result.ok) {
        setJobs((prev) =>
          prev.map((item) =>
            item.id === job.id
              ? { ...item, status: 'failed', message: result.message || '任务创建失败' }
              : item,
          ),
        )
        appendHistory({
          time: new Date().toISOString(),
          url: job.url,
          outputDir: job.outputDir,
          status: 'failed',
          message: result.message || '任务创建失败',
        })
        addLog(`任务创建失败：${result.message || '未知错误'}`)
      } else {
        setJobs((prev) =>
          prev.map((item) => {
            if (item.id !== job.id) {
              return item
            }
            // 双重防护：
            // 1. item.status 已是终态（React 批处理已更新）
            // 2. finalizedTaskRef 包含此 taskId（failed 事件已处理但 React 尚未提交）
            const alreadyFinalized =
              ['finished', 'failed', 'stopped', 'skipped'].includes(item.status) ||
              finalizedTaskRef.current.has(result.taskId)
            return alreadyFinalized
              ? item
              : { ...item, status: 'running', taskId: result.taskId }
          }),
        )
        addLog(`任务已启动：${result.taskId}`)
      }
    } catch (error) {
      setJobs((prev) =>
        prev.map((item) =>
          item.id === job.id ? { ...item, status: 'failed', message: error.message } : item,
        ),
      )
      appendHistory({
        time: new Date().toISOString(),
        url: job.url,
        outputDir: job.outputDir,
        status: 'failed',
        message: error.message || '任务启动异常',
      })
      addLog(error.message || '任务启动异常')
    } finally {
      startLockRef.current = false
    }
  }, [addLog, appendHistory])

  useEffect(() => {
    if (startLockRef.current) {
      return
    }
    if (jobs.some((item) => ['running', 'starting', 'stopping'].includes(item.status))) {
      return
    }
    const queued = jobs.find((item) => item.status === 'queued')
    if (!queued) {
      return
    }

    runQueuedJob(queued)
  }, [jobs, runQueuedJob])

  const handleFetchFormats = async () => {
    if (!window.ytdlpApi) {
      addLog('缺少 Electron API，无法拉取格式。')
      return
    }
    if (!url.trim()) {
      addLog('请先输入 URL 再拉取格式。')
      return
    }

    setIsLoadingFormats(true)
    try {
      const result = await window.ytdlpApi.getFormats(url)
      if (!result.ok) {
        addLog(result.message || '拉取格式失败')
        return
      }
      setFormats(result.formats || [])
      if (result.formats?.length) {
        setFormatCode(result.formats[0].code)
      }
      addLog(`格式拉取完成，共 ${result.formats?.length || 0} 条`)
    } catch (error) {
      addLog(error.message || '拉取格式异常')
    } finally {
      setIsLoadingFormats(false)
    }
  }

  const handlePickDirectory = async () => {
    if (!window.ytdlpApi) {
      addLog('缺少 Electron API，无法打开目录选择器。')
      return
    }
    try {
      const result = await window.ytdlpApi.pickDirectory()
      if (result.ok && result.path) {
        setOutputDir(result.path)
      }
    } catch (error) {
      addLog(error.message || '目录选择失败')
    }
  }

  const handlePickCookieFile = async () => {
    if (!window.ytdlpApi) {
      addLog('缺少 Electron API，无法选择 cookies 文件。')
      return
    }
    try {
      const result = await window.ytdlpApi.pickCookieFile()
      if (result.ok && result.path) {
        setCookieFilePath(result.path)
        addLog(`已选择 cookies 文件：${result.path}`)
        // 同步读取文件修改时间，用于新鲜度提示
        const mtimeResult = await window.ytdlpApi.getFileMtime(result.path)
        setCookieFileMtime(mtimeResult.ok ? mtimeResult.mtimeMs : null)
      }
    } catch (error) {
      addLog(error.message || '选择 cookies 文件失败')
    }
  }

  /**
   * 手动输入路径后失焦时检查文件修改时间。
   */
  const handleCookieFilePathBlur = async (path) => {
    if (!path || !window.ytdlpApi) {
      setCookieFileMtime(null)
      return
    }
    try {
      const result = await window.ytdlpApi.getFileMtime(path)
      setCookieFileMtime(result.ok ? result.mtimeMs : null)
    } catch {
      setCookieFileMtime(null)
    }
  }

  const handleOpenCookieHelp = async () => {
    if (!window.ytdlpApi) {
      addLog('缺少 Electron API，无法打开 Cookie 教程。')
      return
    }
    try {
      const result = await window.ytdlpApi.openExternal(COOKIE_HELP_URL)
      if (!result?.ok) {
        addLog(result?.message || '打开 Cookie 教程失败')
      }
    } catch (error) {
      addLog(error.message || '打开 Cookie 教程失败')
    }
  }

  const handleAutoDetectCookieFile = async () => {
    if (!window.ytdlpApi) {
      addLog('缺少 Electron API，无法自动检测 cookies 文件。')
      return
    }
    try {
      const result = await window.ytdlpApi.autoDetectCookieFile()
      if (result.ok && result.path) {
        setCookieFilePath(result.path)
        addLog(`已自动检测并填充 cookies 文件：${result.path}`)
      } else {
        addLog(result.message || '未找到可用 cookies 文件，请手动选择。')
      }
    } catch (error) {
      addLog(error.message || '自动检测 cookies 文件失败')
    }
  }

  const handlePresetChange = (presetKey) => {
    setQualityPreset(presetKey)
    setFormatCode('')
    const preset = QUALITY_PRESETS.find((item) => item.key === presetKey)
    if (preset) {
      setFormat(preset.format)
    }
  }

  const handleEnqueue = () => {
    if (!canEnqueue) {
      return
    }
    const normalizedJobUrl = normalizeUrl(url)
    if (normalizedJobUrl !== url.trim()) {
      addLog(`URL 已自动转换：${url.trim()} → ${normalizedJobUrl}`)
    }
    const id = `job_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`
    const newJob = {
      id,
      taskId: '',
      url: normalizedJobUrl,
      outputDir,
      audioOnly,
      formatExpr: format,
      formatCode: audioOnly ? '' : formatCode,
      fallbackToBest,
      openDirAfterFinish,
      noPlaylist,
      cookiesFromBrowser,
      cookieFilePath,
      proxy,
      socketTimeout,
      forceIpv4,
      sleepRequests,
      retries,
      writeSubtitles,
      writeAutoSubtitles,
      embedSubtitles,
      subtitleLanguages,
      subtitleFormat,
      playlistItems,
      embedThumbnail,
      embedMetadata,
      alreadyDownloaded: false,
      subtitleUnavailable: false,
      status: 'queued',
      progress: 0,
      message: '',
      createdAt: new Date().toISOString(),
    }
    if (newJob.taskId) {
      finalizedTaskRef.current.delete(newJob.taskId)
    }
    setJobs((prev) => [newJob, ...prev])
    addLog(`已加入队列：${url}`)
  }

  const handleRetryJob = (jobId) => {
    const sourceJob = jobs.find((item) => item.id === jobId)
    if (!sourceJob) {
      addLog('未找到可重试任务')
      return
    }
    if (!['failed', 'stopped'].includes(sourceJob.status)) {
      addLog('仅失败或已停止任务可重试')
      return
    }

    const retryJob = {
      ...sourceJob,
      id: `job_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      taskId: '',
      alreadyDownloaded: false,
      subtitleUnavailable: false,
      status: 'queued',
      progress: 0,
      message: '',
      createdAt: new Date().toISOString(),
    }
    finalizedTaskRef.current.delete(sourceJob.taskId)
    setJobs((prev) => [retryJob, ...prev])
    addLog(`任务已重试入队：${sourceJob.url}`)
  }

  const handleStopRunning = async () => {
    if (!window.ytdlpApi || !runningJob?.taskId) {
      return
    }
    const currentTaskId = runningJob.taskId
    setJobs((prev) =>
      prev.map((item) =>
        item.taskId === currentTaskId
          ? { ...item, status: 'stopping', message: '正在停止任务...' }
          : item,
      ),
    )
    try {
      const result = await window.ytdlpApi.stopTask(currentTaskId)
      if (!result?.ok && String(result?.message || '').includes('任务不存在或已结束')) {
        setJobs((prev) =>
          prev.map((item) =>
            item.taskId === currentTaskId
              ? { ...item, status: 'stopped', message: '任务已结束（状态已同步）' }
              : item,
          ),
        )
        return
      }
      if (!result?.ok) {
        addLog(result?.message || '停止任务失败')
        setJobs((prev) =>
          prev.map((item) =>
            item.taskId === currentTaskId ? { ...item, status: 'running', message: '' } : item,
          ),
        )
      }
    } catch (error) {
      addLog(error.message || '停止任务失败')
      setJobs((prev) =>
        prev.map((item) =>
          item.taskId === currentTaskId ? { ...item, status: 'running', message: '' } : item,
        ),
      )
    }
  }

  const handleStopJob = async (job) => {
    if (!window.ytdlpApi || !job?.taskId) {
      return
    }
    const currentTaskId = job.taskId
    setJobs((prev) =>
      prev.map((item) =>
        item.taskId === currentTaskId
          ? { ...item, status: 'stopping', message: '正在停止任务...' }
          : item,
      ),
    )
    try {
      const result = await window.ytdlpApi.stopTask(currentTaskId)
      if (!result?.ok && String(result?.message || '').includes('任务不存在或已结束')) {
        setJobs((prev) =>
          prev.map((item) =>
            item.taskId === currentTaskId
              ? { ...item, status: 'stopped', message: '任务已结束（状态已同步）' }
              : item,
          ),
        )
        return
      }
      if (!result?.ok) {
        addLog(result?.message || '停止任务失败')
        setJobs((prev) =>
          prev.map((item) =>
            item.taskId === currentTaskId ? { ...item, status: 'running', message: '' } : item,
          ),
        )
      }
    } catch (error) {
      addLog(error.message || '停止任务失败')
      setJobs((prev) =>
        prev.map((item) =>
          item.taskId === currentTaskId ? { ...item, status: 'running', message: '' } : item,
        ),
      )
    }
  }

  const handleRemoveQueuedJob = (jobId) => {
    setJobs((prev) => prev.filter((item) => item.id !== jobId))
    addLog(`已移除排队任务：${jobId}`)
  }

  const FINAL_STATUSES = ['finished', 'failed', 'stopped', 'skipped']

  // 清除所有已完成/失败/停止的任务，保留进行中和等待中的任务。
  const handleClearFinishedJobs = () => {
    setJobs((prev) => prev.filter((item) => !FINAL_STATUSES.includes(item.status)))
    addLog('已清除所有终态任务')
  }

  // 清除队列中的全部任务（进行中的任务不受影响，仍继续运行直到完成）。
  const handleClearAllJobs = () => {
    setJobs((prev) => prev.filter((item) => ['running', 'starting', 'stopping'].includes(item.status)))
    addLog('已清除队列（进行中任务保留）')
  }

  const finishedJobCount = jobs.filter((item) => FINAL_STATUSES.includes(item.status)).length

  // ── 队列表格列定义 ────────────────────────────────────────────────────────
  const queueColumns = [
    {
      title: '状态',
      dataIndex: 'status',
      width: 100,
      render: (status) => (
        <Tag color={STATUS_TAG_COLOR[status] || 'default'}>
          {STATUS_LABEL[status] || status}
        </Tag>
      ),
    },
    {
      title: '进度',
      dataIndex: 'progress',
      width: 110,
      render: (progress, record) => {
        const pct = ['finished', 'skipped'].includes(record.status) ? 100 : Math.round(progress || 0)
        const status = record.status === 'failed' ? 'exception' : undefined
        return <Progress percent={pct} size="small" status={status} />
      },
    },
    {
      title: '链接',
      dataIndex: 'url',
      ellipsis: { showTitle: false },
      render: (u) => (
        <Typography.Text ellipsis={{ tooltip: u }}>
          {u}
        </Typography.Text>
      ),
    },
    {
      title: '原因',
      dataIndex: 'message',
      ellipsis: { showTitle: false },
      render: (msg) => (
        <Typography.Text ellipsis={{ tooltip: msg || '-' }} type={msg ? undefined : 'secondary'}>
          {msg || '-'}
        </Typography.Text>
      ),
    },
    {
      title: '操作',
      width: 130,
      render: (_, record) => (
        <Space size={4}>
          {['running', 'starting', 'stopping'].includes(record.status) && (
            <Button
              size="small"
              danger
              onClick={() => handleStopJob(record)}
              disabled={!record.taskId || record.status === 'stopping'}
              loading={record.status === 'stopping'}
            >
              {record.status === 'stopping' ? '停止中' : '停止'}
            </Button>
          )}
          {record.status === 'queued' && (
            <Button size="small" onClick={() => handleRemoveQueuedJob(record.id)}>
              移除
            </Button>
          )}
          {!['running', 'starting', 'queued'].includes(record.status) && (
            <Button
              size="small"
              onClick={() => handleRetryJob(record.id)}
              disabled={!['failed', 'stopped', 'skipped'].includes(record.status)}
            >
              重试
            </Button>
          )}
        </Space>
      ),
    },
  ]

  const handleRemoveHistory = (index) => {
    setHistory((prev) => prev.filter((_, i) => i !== index))
  }

  const handleClearHistory = () => {
    setHistory([])
    addLog('已清空历史记录')
  }

  /**
   * 验证 yt-dlp 是否能从所选浏览器读取到有效 Cookie。
   * 使用当前输入的 URL 进行测试，仅打印视频标题，不实际下载。
   */
  const handleTestCookie = useCallback(async () => {
    const trimmedUrl = url.trim()
    if (!trimmedUrl) {
      setCookieTestResult({ ok: false, message: '请先填写视频 URL' })
      return
    }
    if (!cookiesFromBrowser) {
      setCookieTestResult({ ok: false, message: '请先选择浏览器' })
      return
    }
    setCookieTestLoading(true)
    setCookieTestResult(null)
    try {
      const result = await window.ytdlpApi.testCookie(trimmedUrl, cookiesFromBrowser)
      setCookieTestResult(result)
      addLog(result.ok
        ? `[Cookie验证] ✓ ${result.message}`
        : `[Cookie验证] ✗ ${result.message}`)
    } catch (err) {
      const msg = err?.message || '验证请求失败'
      setCookieTestResult({ ok: false, message: msg })
      addLog(`[Cookie验证] ✗ ${msg}`)
    } finally {
      setCookieTestLoading(false)
    }
  }, [url, cookiesFromBrowser, addLog])

  // ── 历史记录表格列定义 ────────────────────────────────────────────────────
  const historyColumns = [
    {
      title: '状态',
      dataIndex: 'status',
      width: 90,
      render: (status) => (
        <Tag color={STATUS_TAG_COLOR[status] || 'default'}>
          {STATUS_LABEL[status] || status}
        </Tag>
      ),
    },
    {
      title: '时间',
      dataIndex: 'time',
      width: 160,
      render: (time) => new Date(time).toLocaleString(),
    },
    {
      title: '链接',
      dataIndex: 'url',
      ellipsis: { showTitle: false },
      render: (u) => (
        <Typography.Text ellipsis={{ tooltip: u }}>
          {u}
        </Typography.Text>
      ),
    },
    {
      title: '说明',
      dataIndex: 'message',
      ellipsis: { showTitle: false },
      render: (msg) => (
        <Typography.Text ellipsis={{ tooltip: msg || '-' }} type={msg ? undefined : 'secondary'}>
          {msg || '-'}
        </Typography.Text>
      ),
    },
    {
      title: '操作',
      width: 60,
      render: (_, _record, index) => (
        <Button
          size="small"
          danger
          type="text"
          onClick={() => handleRemoveHistory(index)}
        >
          删除
        </Button>
      ),
    },
  ]

  // ── 高级选项面板内容 ──────────────────────────────────────────────────────
  const advancedPanelContent = (
    <div className="advanced-content">
      {/* 格式代码 */}
      <Row gutter={12} style={{ marginBottom: 12 }}>
        <Col flex="auto">
          <div className="form-label">格式代码（优先于表达式）</div>
          <Select
            style={{ width: '100%' }}
            value={formatCode || ''}
            onChange={(v) => setFormatCode(v)}
            disabled={audioOnly}
            options={[
              { label: '使用格式表达式', value: '' },
              ...formats.map((item, index) => ({
                label: `${item.code} | ${item.ext} | ${item.note}`,
                value: item.code,
                key: `${item.code}_${item.ext}_${index}`,
              })),
            ]}
          />
        </Col>
        <Col style={{ display: 'flex', alignItems: 'flex-end' }}>
          <Button onClick={handleFetchFormats} loading={isLoadingFormats} disabled={audioOnly}>
            拉取格式 -F
          </Button>
        </Col>
      </Row>

      {/* cookies.txt */}
      <div style={{ marginBottom: 12 }}>
        <div className="form-label">
          cookies.txt（优先）
          {cookieFilePath && (() => {
            const freshness = getCookieFreshness(cookieFileMtime)
            if (!freshness) return null
            const colorMap = { success: '#16a34a', warning: '#d97706', error: '#dc2626' }
            return (
              <span style={{ marginLeft: 8, fontSize: 12, color: colorMap[freshness.status] }}>
                {freshness.label}
              </span>
            )
          })()}
        </div>
        <Space.Compact style={{ width: '100%' }}>
          <Input
            value={cookieFilePath}
            onChange={(e) => {
              setCookieFilePath(e.target.value)
              setCookieFileMtime(null)
            }}
            onBlur={(e) => handleCookieFilePathBlur(e.target.value)}
            placeholder="例如: D:/cookies.txt"
          />
          <Button onClick={handlePickCookieFile}>选择文件</Button>
        </Space.Compact>
        <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          遇到 B 站 ConnectionResetError 或浏览器 Cookie 读取失败（DPAPI 报错）时，
          <strong>推荐使用 cookies.txt</strong>，比直接读取浏览器数据库更稳定。
          Firefox 用户：安装{' '}
          <Typography.Link
            onClick={() => window.ytdlpApi?.openExternal('https://addons.mozilla.org/en-US/firefox/addon/get-cookies-txt-locally/')}
          >
            Get cookies.txt LOCALLY
          </Typography.Link>
          {' '}扩展后，在目标网页点击扩展图标即可导出。
        </Typography.Text>
        <Space style={{ marginTop: 6 }}>
          <Button size="small" onClick={handleAutoDetectCookieFile}>自动检测</Button>
          <Button size="small" onClick={handleOpenCookieHelp}>打开导出教程</Button>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            无法完全无操作自动导出，受浏览器安全策略限制。
          </Typography.Text>
        </Space>
      </div>

      {/* 浏览器 Cookie */}
      <Row gutter={12} style={{ marginBottom: 12 }}>
        <Col span={12}>
          <div className="form-label">浏览器 Cookie（可选）</div>
          <Space.Compact style={{ width: '100%' }}>
            <Select
              style={{ flex: 1 }}
              value={cookiesFromBrowser}
              onChange={(v) => {
                setCookiesFromBrowser(v)
                // 切换浏览器时清空上次验证结果
                setCookieTestResult(null)
              }}
              disabled={Boolean(cookieFilePath)}
              options={[
                { label: '不使用', value: '' },
                { label: 'Chrome', value: 'chrome' },
                { label: 'Edge', value: 'edge' },
                { label: 'Firefox', value: 'firefox' },
              ]}
            />
            <Button
              loading={cookieTestLoading}
              disabled={!cookiesFromBrowser || Boolean(cookieFilePath)}
              onClick={handleTestCookie}
              title="验证 yt-dlp 是否能读取到该浏览器的 Cookie"
            >
              验证读取
            </Button>
          </Space.Compact>
          {/* 验证结果提示 */}
          {cookieTestResult && (
            <div style={{
              marginTop: 6,
              fontSize: 12,
              padding: '4px 8px',
              borderRadius: 4,
              lineHeight: 1.6,
              whiteSpace: 'pre-wrap',
              background: cookieTestResult.ok ? '#f0fdf4' : '#fef2f2',
              color: cookieTestResult.ok ? '#166534' : '#991b1b',
              border: `1px solid ${cookieTestResult.ok ? '#bbf7d0' : '#fecaca'}`,
            }}>
              {cookieTestResult.ok ? '✓ ' : '✗ '}{cookieTestResult.message}
            </div>
          )}
        </Col>
      </Row>

      {/* 代理、超时、请求间隔 */}
      <Row gutter={12} style={{ marginBottom: 12 }}>
        <Col span={12}>
          <div className="form-label">代理地址（可选）</div>
          <Input
            value={proxy}
            onChange={(e) => setProxy(e.target.value)}
            placeholder="例如: http://127.0.0.1:7890"
          />
        </Col>
        <Col span={6}>
          <div className="form-label">连接超时（秒）</div>
          <Input
            type="number"
            min={1}
            max={300}
            value={socketTimeout}
            onChange={(e) => setSocketTimeout(Number(e.target.value) || 20)}
          />
        </Col>
        <Col span={6}>
          <div className="form-label">请求间隔（秒）</div>
          <Input
            type="number"
            min={0}
            max={30}
            step={0.5}
            value={sleepRequests}
            onChange={(e) => setSleepRequests(Number(e.target.value) || 0)}
          />
        </Col>
      </Row>

      {/* 重试次数 + IPv4 */}
      <Row gutter={12} style={{ marginBottom: 12 }}>
        <Col span={6}>
          <div className="form-label">最大重试次数</div>
          <Input
            type="number"
            min={1}
            max={50}
            value={retries}
            onChange={(e) => setRetries(Number(e.target.value) || 10)}
          />
        </Col>
        <Col span={18} style={{ display: 'flex', alignItems: 'flex-end', paddingBottom: 4 }}>
          <Checkbox checked={forceIpv4} onChange={(e) => setForceIpv4(e.target.checked)}>
            强制 IPv4（YouTube 推荐）
          </Checkbox>
        </Col>
      </Row>

      {/* 字幕复选框 */}
      <Space wrap style={{ marginBottom: 12 }}>
        <Checkbox checked={writeSubtitles} onChange={(e) => setWriteSubtitles(e.target.checked)}>
          下载字幕
        </Checkbox>
        <Checkbox checked={writeAutoSubtitles} onChange={(e) => setWriteAutoSubtitles(e.target.checked)}>
          下载自动字幕
        </Checkbox>
        <Checkbox
          checked={embedSubtitles}
          onChange={(e) => setEmbedSubtitles(e.target.checked)}
          disabled={audioOnly}
        >
          嵌入字幕到视频
        </Checkbox>
      </Space>

      {/* 字幕语言 + 格式 */}
      <Row gutter={12} style={{ marginBottom: 12 }}>
        <Col span={14}>
          <div className="form-label">字幕语言（逗号分隔）</div>
          <Input
            value={subtitleLanguages}
            onChange={(e) => setSubtitleLanguages(e.target.value)}
            placeholder="例如: zh-Hans,zh,en"
          />
        </Col>
        <Col span={10}>
          <div className="form-label">字幕格式</div>
          <Select
            style={{ width: '100%' }}
            value={subtitleFormat}
            onChange={(v) => setSubtitleFormat(v)}
            options={[
              { label: 'srt', value: 'srt' },
              { label: 'vtt', value: 'vtt' },
              { label: 'ass', value: 'ass' },
              { label: 'best', value: 'best' },
            ]}
          />
        </Col>
      </Row>

      {/* 播放列表条目 */}
      <div style={{ marginBottom: 12 }}>
        <div className="form-label">播放列表条目（留空=全部，需关闭"仅下载当前页面"）</div>
        <Input
          value={playlistItems}
          onChange={(e) => setPlaylistItems(e.target.value)}
          placeholder="例如: 1-10  或  1,3,5-8"
          disabled={noPlaylist}
        />
        {noPlaylist && (
          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
            请先取消勾选"仅下载当前页面（--no-playlist）"以启用播放列表模式。
          </Typography.Text>
        )}
      </div>

      {/* 缩略图 & 元数据 */}
      <Space wrap>
        <Checkbox
          checked={embedThumbnail}
          onChange={(e) => setEmbedThumbnail(e.target.checked)}
          disabled={audioOnly}
        >
          嵌入封面缩略图（--embed-thumbnail，需 ffmpeg）
        </Checkbox>
        <Checkbox checked={embedMetadata} onChange={(e) => setEmbedMetadata(e.target.checked)}>
          写入视频元数据（标题/作者/日期/章节等）
        </Checkbox>
      </Space>
    </div>
  )

  return (
    <div className="app-root">
      {/* 自定义标题栏，固定在顶部，可拖拽 */}
      <TitleBar version={version} />

      <div className="app-container">
        {/* ── 配置面板 ─────────────────────────────────────────────────── */}
        <Card size="small" style={{ marginBottom: 12 }}>
          {/* 视频链接 */}
          <div style={{ marginBottom: 12 }}>
            <div className="form-label">视频链接 URL</div>
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="例如: https://www.youtube.com/watch?v=xxxx"
              allowClear
            />
            {normalizeUrl(url) !== url.trim() && url.trim() && (
              <Typography.Text type="secondary" style={{ fontSize: 12, marginTop: 4, display: 'block' }}>
                检测到抖音特殊链接，加入队列时将自动转换为：{normalizeUrl(url)}
              </Typography.Text>
            )}
          </div>

          {/* 输出目录 */}
          <div style={{ marginBottom: 12 }}>
            <div className="form-label">输出目录</div>
            <Space.Compact style={{ width: '100%' }}>
              <Input
                value={outputDir}
                onChange={(e) => setOutputDir(e.target.value)}
                placeholder="例如: D:/Downloads"
              />
              <Button onClick={handlePickDirectory}>选择目录</Button>
            </Space.Compact>
          </div>

          {/* 清晰度预设 + 格式表达式 */}
          <Row gutter={12} style={{ marginBottom: 12 }}>
            <Col span={12}>
              <div className="form-label">清晰度预设</div>
              <Select
                style={{ width: '100%' }}
                value={qualityPreset}
                onChange={handlePresetChange}
                disabled={audioOnly}
                options={[
                  ...QUALITY_PRESETS.map((item) => ({ label: item.label, value: item.key })),
                  { label: '自定义（手动输入表达式）', value: 'custom' },
                ]}
              />
            </Col>
            <Col span={12}>
              <div className="form-label">格式表达式（兜底）</div>
              <Input
                value={format}
                onChange={(e) => {
                  setFormat(e.target.value)
                  setQualityPreset('custom')
                }}
              />
            </Col>
          </Row>

          {/* 基础复选框 */}
          <Space wrap style={{ marginBottom: 12 }}>
            <Checkbox checked={audioOnly} onChange={(e) => setAudioOnly(e.target.checked)}>
              仅下载音频（mp3）
            </Checkbox>
            <Checkbox
              checked={fallbackToBest}
              onChange={(e) => setFallbackToBest(e.target.checked)}
              disabled={audioOnly}
            >
              失败时自动降级到 best 重试一次
            </Checkbox>
            <Checkbox checked={openDirAfterFinish} onChange={(e) => setOpenDirAfterFinish(e.target.checked)}>
              下载完成后自动打开目录
            </Checkbox>
            <Checkbox checked={noPlaylist} onChange={(e) => setNoPlaylist(e.target.checked)}>
              仅下载当前页面（--no-playlist）
            </Checkbox>
          </Space>

          {/* 高级选项折叠面板 */}
          <Collapse
            size="small"
            ghost
            style={{ marginBottom: 12, border: '1px dashed #d9d9d9', borderRadius: 8 }}
            items={[
              {
                key: 'advanced',
                label: hasAdvancedConfig ? '高级选项（已配置）' : '高级选项',
                children: advancedPanelContent,
              },
            ]}
          />

          {/* 操作按钮 */}
          <Space>
            <Button type="primary" onClick={handleEnqueue} disabled={!canEnqueue}>
              加入队列
            </Button>
            <Button danger onClick={handleStopRunning} disabled={!runningJob?.taskId}>
              停止当前任务
            </Button>
          </Space>
        </Card>

        {/* ── 下载队列 ─────────────────────────────────────────────────── */}
        <Card
          size="small"
          style={{ marginBottom: 12 }}
          title="下载队列"
          extra={
            jobs.length > 0 && (
              <Space>
                <Button
                  size="small"
                  onClick={handleClearFinishedJobs}
                  disabled={finishedJobCount === 0}
                >
                  清除已完成{finishedJobCount > 0 ? `（${finishedJobCount}）` : ''}
                </Button>
                <Button size="small" danger onClick={handleClearAllJobs}>
                  清除全部
                </Button>
              </Space>
            )
          }
        >
          <Table
            size="small"
            dataSource={jobs}
            rowKey="id"
            pagination={false}
            locale={{ emptyText: '暂无任务' }}
            columns={queueColumns}
            scroll={{ y: 300 }}
          />
        </Card>

        {/* ── 历史记录 ─────────────────────────────────────────────────── */}
        <Card
          size="small"
          title="历史记录（本地持久化）"
          extra={
            <Space size={4}>
              <Button
                type="link"
                size="small"
                danger
                disabled={history.length === 0}
                onClick={handleClearHistory}
              >
                清空
              </Button>
              <Button type="link" size="small" onClick={() => setShowLogs(true)}>
                运行日志
              </Button>
            </Space>
          }
        >
          <Table
            size="small"
            dataSource={history}
            rowKey={(item, index) => `${item.time}_${index}`}
            pagination={false}
            locale={{ emptyText: '暂无历史' }}
            columns={historyColumns}
            scroll={{ y: 240 }}
          />
        </Card>

        {/* ── 运行日志抽屉 ─────────────────────────────────────────────── */}
        <Drawer
          title="运行日志"
          placement="right"
          width={520}
          open={showLogs}
          onClose={() => setShowLogs(false)}
          extra={
            <Button size="small" danger onClick={() => setLogs([])}>
              清空日志
            </Button>
          }
          styles={{
            wrapper: { top: 36 },
            body: {
              padding: 8,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            },
          }}
        >
          <div className="log-list log-list--drawer">
            {logs.length === 0 && <div className="log-item log-item--muted">暂无日志</div>}
            {logs.map((line, index) => (
              <div className="log-item" key={`${line}_${index}`}>
                {line}
              </div>
            ))}
          </div>
        </Drawer>
      </div>

      <footer className="app-footer">
        本工具基于开源项目 yt-dlp 构建，仅用于个人学习、研究及合法的离线缓存场景，不得用于任何商业用途。
      </footer>
    </div>
  )
}

export default App
