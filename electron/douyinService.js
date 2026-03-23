'use strict'

const https = require('node:https')
const http = require('node:http')
const zlib = require('node:zlib')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')

// ─── 常量 ─────────────────────────────────────────────────────────────────────

const DOUYIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/**
 * 调用 aweme/detail API 时携带的固定参数，模拟 PC 浏览器行为。
 * aid=6383 是抖音 Web 的 app_id，channel_pc_web 对应 PC 端渠道。
 */
const API_FIXED_PARAMS = {
  device_platform: 'webapp',
  aid: '6383',
  channel: 'channel_pc_web',
  pc_client_type: '1',
  version_code: '190600',
  version_name: '19.6.0',
  cookie_enabled: 'true',
  screen_width: '1536',
  screen_height: '864',
  browser_language: 'zh-CN',
  browser_platform: 'Win32',
  browser_name: 'Chrome',
  browser_version: '131.0.0.0',
  browser_online: 'true',
  engine_name: 'Blink',
  engine_version: '131.0.0.0',
  os_name: 'Windows',
  os_version: '10',
  cpu_core_num: '12',
  device_memory: '8',
  platform: 'PC',
}

// ─── Cookie 工具 ───────────────────────────────────────────────────────────────

/**
 * 将 Netscape HTTP Cookie 文件转换为 "key=value; key=value" 格式的字符串。
 * 去掉域名字段，使 bytedance.com 域的 msToken 等也能随请求发送到 douyin.com。
 */
function parseCookieFileToString(content) {
  const cookies = new Map()
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const parts = trimmed.split('\t')
    // Netscape 格式：domain flag path secure expires name value（7 列）
    if (parts.length >= 7 && parts[5]) {
      cookies.set(parts[5], parts[6] || '')
    }
  }
  return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

// ─── URL 工具 ─────────────────────────────────────────────────────────────────

/**
 * 从抖音 URL 中提取视频 ID（aweme_id）。
 * 支持格式：
 *   - https://www.douyin.com/video/7601040950945157489
 *   - https://www.douyin.com/jingxuan?modal_id=7601040950945157489
 *   - https://www.douyin.com/xxx?aweme_id=7601040950945157489
 */
function extractVideoId(url) {
  const patterns = [
    /\/video\/(\d+)/,       // 标准视频页
    /modal_id=(\d+)/,       // 精选/推荐页
    /aweme_id=(\d+)/,       // API 直链
  ]
  for (const pattern of patterns) {
    const match = url.match(pattern)
    if (match) return match[1]
  }
  return null
}

/**
 * 将压缩的 Buffer 解压为 UTF-8 字符串。
 * 支持 gzip、deflate、br（brotli）三种编码。
 * 遇到未知编码或解压失败时，直接按 UTF-8 字符串返回原始数据。
 */
function decompressBuffer(buffer, encoding) {
  const enc = (encoding || '').toLowerCase()
  return new Promise((resolve) => {
    if (enc === 'gzip' || enc === 'x-gzip') {
      zlib.gunzip(buffer, (err, decoded) =>
        resolve(err ? buffer.toString('utf-8') : decoded.toString('utf-8')),
      )
    } else if (enc === 'deflate') {
      zlib.inflate(buffer, (err, decoded) =>
        resolve(err ? buffer.toString('utf-8') : decoded.toString('utf-8')),
      )
    } else if (enc === 'br') {
      zlib.brotliDecompress(buffer, (err, decoded) =>
        resolve(err ? buffer.toString('utf-8') : decoded.toString('utf-8')),
      )
    } else {
      resolve(buffer.toString('utf-8'))
    }
  })
}

/**
 * 发起 HTTP/HTTPS GET 请求，返回响应头、状态码和 body 字符串。
 * - 修复：将 headers 从 options 中单独提取，避免展开时覆盖已合并的 User-Agent。
 * - 支持 gzip / deflate / br 响应体解压。
 * - 超时（默认 15s）后拒绝 Promise。
 */
function httpGet(targetUrl, options = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl)
    const lib = parsed.protocol === 'https:' ? https : http

    // 单独提取 headers，其余选项保留，避免 ...options 覆盖已合并的 headers 对象
    const { headers: extraHeaders = {}, ...restOptions } = options

    const req = lib.get(
      targetUrl,
      {
        ...restOptions,
        headers: {
          'User-Agent': DOUYIN_UA,
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', async () => {
          const buffer = Buffer.concat(chunks)
          const body = await decompressBuffer(buffer, res.headers['content-encoding'])
          resolve({ statusCode: res.statusCode, headers: res.headers, body })
        })
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`请求超时（${timeoutMs}ms）`)))
  })
}

/**
 * 跟踪 HTTP 重定向，最多跟 maxRedirects 次。
 * 主要用于解析 v.douyin.com 短链接。
 */
async function resolveRedirectUrl(url, maxRedirects = 5) {
  let current = url
  for (let i = 0; i < maxRedirects; i++) {
    let res
    try {
      res = await httpGet(current, {}, 10000)
    } catch {
      break
    }
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      current = new URL(res.headers.location, current).href
    } else {
      break
    }
  }
  return current
}

// ─── 抖音 API ─────────────────────────────────────────────────────────────────

/**
 * 调用 aweme/detail API 获取视频详情。
 *
 * 返回的 JSON 结构（核心字段）：
 * {
 *   aweme_detail: {
 *     desc: string,
 *     author: { nickname: string },
 *     video: {
 *       play_addr: { url_list: string[] },        // 带水印
 *       download_addr: { url_list: string[] },    // 无水印（需登录）
 *     }
 *   }
 * }
 */
/**
 * 尝试从响应 body 解析 JSON，失败时抛出包含响应前 200 字符的诊断信息。
 */
function parseJsonOrThrow(body) {
  try {
    return JSON.parse(body)
  } catch {
    // 截取前 200 字符辅助诊断（通常是 HTML 登录跳转页）
    const preview = String(body || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    throw new Error(
      `API 响应不是合法 JSON（可能是登录跳转页）。\n` +
      `响应预览：${preview || '（空）'}`,
    )
  }
}

/**
 * 主 API：aweme/detail（需要 Cookie）
 */
async function fetchByAwemeApi(videoId, cookieStr) {
  const params = new URLSearchParams({ aweme_id: videoId, ...API_FIXED_PARAMS })
  const apiUrl = `https://www.douyin.com/aweme/v1/web/aweme/detail/?${params}`

  const res = await httpGet(apiUrl, {
    headers: {
      Referer: 'https://www.douyin.com/',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Cookie: cookieStr || '',
    },
  })

  if (res.statusCode !== 200) {
    throw new Error(`主 API 返回 HTTP ${res.statusCode}`)
  }

  const json = parseJsonOrThrow(res.body)

  if (json.status_code !== 0 && json.status_code != null) {
    throw new Error(`主 API 错误码 ${json.status_code}：${json.status_msg || '未知'}`)
  }

  return json
}

/**
 * 备用 API：iesdouyin（对公开视频无需登录态，但不保证稳定）
 */
async function fetchByFallbackApi(videoId, cookieStr) {
  const apiUrl = `https://www.iesdouyin.com/web/api/v2/aweme/iteminfo/?item_ids=${videoId}&reflow_source=reflow_page`

  const res = await httpGet(apiUrl, {
    headers: {
      Referer: 'https://www.douyin.com/',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Cookie: cookieStr || '',
    },
  })

  if (res.statusCode !== 200) {
    throw new Error(`备用 API 返回 HTTP ${res.statusCode}`)
  }

  const json = parseJsonOrThrow(res.body)

  // 将备用 API 格式规范化为与主 API 一致的结构
  const item = json?.item_list?.[0]
  if (!item) {
    throw new Error('备用 API 未返回视频信息')
  }

  return { aweme_detail: item }
}

/**
 * 获取视频详情：先尝试主 API，失败时自动切换到备用 API。
 * @param {string} videoId
 * @param {string} cookieStr
 * @param {Function} onLog  (line: string) => void，用于输出诊断日志
 */
async function fetchVideoInfo(videoId, cookieStr, onLog) {
  // ── 主 API ────────────────────────────────────────────────────────────────
  try {
    const result = await fetchByAwemeApi(videoId, cookieStr)
    return result
  } catch (err) {
    onLog(`主 API 失败：${err.message}`)
    onLog('尝试备用 API（iesdouyin）...')
  }

  // ── 备用 API ──────────────────────────────────────────────────────────────
  try {
    const result = await fetchByFallbackApi(videoId, cookieStr)
    onLog('备用 API 成功')
    return result
  } catch (err) {
    throw new Error(
      `主 API 与备用 API 均失败。\n` +
      `最后错误：${err.message}\n` +
      `建议：填写 msToken + ttwid 后重试，或检查网络连接`,
    )
  }
}

// ─── 文件下载 ─────────────────────────────────────────────────────────────────

/**
 * 将文件名中不允许在 Windows/macOS/Linux 路径中出现的字符替换为下划线。
 */
function sanitizeFilename(name) {
  return (name || 'video')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
}

/**
 * 使用 Node.js Streams 下载文件，实时上报下载进度（0~100）。
 * 支持跟踪一次 HTTP 重定向（CDN 场景常见）。
 * 返回一个 AbortController 兼容的取消句柄。
 *
 * @param {string}   downloadUrl  目标 URL
 * @param {string}   destPath     本地保存路径
 * @param {Function} onProgress   (percent: number) => void
 * @returns {Promise<void>}
 */
function downloadFile(downloadUrl, destPath, onProgress) {
  let activeReq = null
  let activeRes = null

  const promise = new Promise((resolve, reject) => {
    function doRequest(url, redirectsLeft = 3) {
      const parsed = new URL(url)
      const lib = parsed.protocol === 'https:' ? https : http

      const req = lib.get(
        url,
        {
          headers: {
            'User-Agent': DOUYIN_UA,
            Referer: 'https://www.douyin.com/',
          },
        },
        (res) => {
          activeRes = res

          // 跟踪重定向（CDN 回源跳转）
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume()
            if (redirectsLeft > 0) {
              doRequest(new URL(res.headers.location, url).href, redirectsLeft - 1)
            } else {
              reject(new Error('重定向次数过多，下载中止'))
            }
            return
          }

          if (res.statusCode !== 200) {
            res.resume()
            reject(new Error(`下载响应 HTTP ${res.statusCode}`))
            return
          }

          const totalSize = parseInt(res.headers['content-length'] || '0', 10)
          let downloaded = 0
          const fileStream = fs.createWriteStream(destPath)

          res.on('data', (chunk) => {
            downloaded += chunk.length
            if (totalSize > 0) {
              onProgress(Math.min(99, Math.round((downloaded / totalSize) * 100)))
            }
          })

          res.pipe(fileStream)
          fileStream.on('finish', resolve)
          fileStream.on('error', reject)
          res.on('error', reject)
        },
      )

      activeReq = req
      req.on('error', reject)
      req.setTimeout(60000, () => req.destroy(new Error('下载超时（60s）')))
    }

    doRequest(downloadUrl)
  })

  // 暴露中止方法，供 stop() 调用
  promise.abort = () => {
    try { activeReq?.destroy() } catch {}
    try { activeRes?.destroy() } catch {}
  }

  return promise
}

// ─── 主任务 ───────────────────────────────────────────────────────────────────

/**
 * 创建抖音下载任务，接口与 ytdlpService.createYtDlpTask 一致。
 * 内部完全用 Node.js 原生 API 实现，无需 Python 或任何外部工具。
 *
 * 流程：
 *   1. 解析短链（v.douyin.com）→ 提取视频 ID
 *   2. 加载 cookies.txt → 转换为 Cookie 字符串
 *   3. 调用 aweme/detail API → 获取下载地址
 *   4. 下载文件 → 上报进度
 */
async function createDouyinTask(payload, onUpdate) {
  const taskId = crypto.randomUUID()
  const clientJobId = String(payload?.clientJobId || '').trim()
  const publish = (data) => onUpdate({ taskId, clientJobId, ...data })

  let stopRequested = false
  let currentDownload = null

  ;(async () => {
    try {
      // ── 1. 解析 URL ─────────────────────────────────────────────────────
      let resolvedUrl = String(payload.url || '').trim()

      if (/v\.douyin\.com/i.test(resolvedUrl)) {
        publish({ type: 'log', line: '正在解析短链接...' })
        try {
          resolvedUrl = await resolveRedirectUrl(resolvedUrl)
          publish({ type: 'log', line: `短链已解析：${resolvedUrl}` })
        } catch (err) {
          publish({ type: 'log', line: `短链解析失败（使用原始链接继续）：${err.message}` })
        }
      }

      const videoId = extractVideoId(resolvedUrl)
      if (!videoId) {
        publish({
          type: 'failed',
          message: `无法从链接中提取视频 ID。\n链接：${resolvedUrl}\n支持格式：/video/ID、?modal_id=ID`,
        })
        return
      }
      publish({ type: 'log', line: `视频 ID：${videoId}` })

      if (stopRequested) {
        publish({ type: 'stopped', message: '任务已停止' })
        return
      }

      // ── 2. 加载 Cookies ─────────────────────────────────────────────────
      // 优先级：键值对输入（douyinCookieStr）> cookies.txt 文件（cookieFilePath）
      let cookieStr = ''
      const douyinCookieStr = String(payload.douyinCookieStr || '').trim()
      const cookieFilePath = String(payload.cookieFilePath || '').trim()

      if (douyinCookieStr) {
        cookieStr = douyinCookieStr
        publish({ type: 'log', line: 'Cookies 已加载（键值对方式）' })
      } else if (cookieFilePath) {
        try {
          const fileContent = await fsp.readFile(cookieFilePath, 'utf-8')
          cookieStr = parseCookieFileToString(fileContent)
          if (cookieStr) {
            publish({ type: 'log', line: 'Cookies 已加载（cookies.txt，含 bytedance.com 跨域字段）' })
          }
        } catch (err) {
          publish({
            type: 'log',
            line: `读取 Cookies 文件失败（将尝试无 Cookie 下载）：${err.message}`,
          })
        }
      } else {
        publish({ type: 'log', line: '未配置 Cookies，将尝试下载公开视频（仅带水印版本）' })
      }

      if (stopRequested) {
        publish({ type: 'stopped', message: '任务已停止' })
        return
      }

      // ── 3. 获取视频信息 ─────────────────────────────────────────────────
      publish({ type: 'log', line: '正在获取视频信息...' })
      let videoInfo
      try {
        videoInfo = await fetchVideoInfo(
          videoId,
          cookieStr,
          (line) => publish({ type: 'log', line }),
        )
      } catch (err) {
        publish({
          type: 'failed',
          message: [
            `获取视频信息失败：${err.message}`,
            !cookieStr ? '提示：msToken 是必填字段，未填写时 API 会返回登录页面而非视频数据' : '',
          ].filter(Boolean).join('\n'),
        })
        return
      }

      const aweme = videoInfo?.aweme_detail
      if (!aweme) {
        publish({
          type: 'failed',
          message: 'API 未返回视频详情。视频可能已被删除，或账号权限不足。',
        })
        return
      }

      const title = aweme.desc || videoId
      const author = aweme.author?.nickname || '未知作者'
      publish({ type: 'log', line: `标题：${title}（作者：${author}）` })

      // ── 4. 提取下载地址 ─────────────────────────────────────────────────
      // download_addr 为无水印（需登录）；play_addr 为带水印（公开可用）
      const noWatermarkUrls = aweme.video?.download_addr?.url_list || []
      const watermarkUrls = aweme.video?.play_addr?.url_list || []
      const downloadUrl = noWatermarkUrls[0] || watermarkUrls[0]

      if (!downloadUrl) {
        publish({
          type: 'failed',
          message: '未获取到视频下载地址。请提供有效的 Cookie 再试（无水印下载需要登录态）。',
        })
        return
      }

      const isNoWatermark = noWatermarkUrls.length > 0 && downloadUrl === noWatermarkUrls[0]
      publish({ type: 'log', line: `下载模式：${isNoWatermark ? '无水印（已登录）' : '带水印（未登录或无权限）'}` })

      if (stopRequested) {
        publish({ type: 'stopped', message: '任务已停止' })
        return
      }

      // ── 5. 确保输出目录存在 ─────────────────────────────────────────────
      await fsp.mkdir(payload.outputDir, { recursive: true })

      // ── 6. 下载文件 ─────────────────────────────────────────────────────
      const safeTitle = sanitizeFilename(title)
      const fileName = `${safeTitle}.mp4`
      const destPath = path.join(payload.outputDir, fileName)
      publish({ type: 'log', line: `保存路径：${destPath}` })

      // 尝试主 URL，失败后回退到次选 URL
      const urlCandidates = [
        ...noWatermarkUrls,
        ...watermarkUrls,
      ].filter(Boolean)

      let lastError = null
      for (let i = 0; i < Math.min(urlCandidates.length, 3); i++) {
        if (stopRequested) break

        const url = urlCandidates[i]
        if (i > 0) {
          publish({ type: 'log', line: `备用地址 ${i}：重试中...` })
        }

        const dl = downloadFile(url, destPath, (pct) => {
          if (!stopRequested) publish({ type: 'progress', progress: pct })
        })
        currentDownload = dl

        try {
          await dl
          lastError = null
          break
        } catch (err) {
          lastError = err
          publish({ type: 'log', line: `下载地址 ${i + 1} 失败：${err.message}` })
          // 清理不完整文件
          try { await fsp.unlink(destPath) } catch {}
        }
      }

      if (stopRequested) {
        try { await fsp.unlink(destPath) } catch {}
        publish({ type: 'stopped', message: '任务已停止' })
        return
      }

      if (lastError) {
        publish({
          type: 'failed',
          message: `所有下载地址均失败：${lastError.message}`,
        })
        return
      }

      publish({ type: 'finished', message: `下载完成：${fileName}` })
    } catch (err) {
      publish({ type: 'failed', message: `任务异常：${err.message}` })
    }
  })()

  return {
    taskId,
    stop: async () => {
      if (stopRequested) return
      stopRequested = true
      // 终止当前 HTTP 下载流
      currentDownload?.abort?.()
    },
  }
}

/**
 * 检测抖音下载环境。
 * 纯 Node.js 实现无需任何外部依赖，始终返回就绪状态。
 */
async function checkDouyinEnv() {
  return {
    hasPython: true,
    hasDouyinDownloader: true,
    pythonCmd: null,
    pythonVersion: 'Node.js 原生（无需 Python）',
  }
}

module.exports = { checkDouyinEnv, createDouyinTask }
