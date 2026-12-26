/**
 * dsh-bili-bg —— 宿主半边。
 *
 * 让「B 站视频当背景边工作边看」成立的三件事：
 *   ① 给 `webserver/index-inject` 贡献两行结构化注入（样式 + 运行时脚本），
 *      页面加载时把全屏视频背景层与一个控制面板挂上去；
 *   ② 用几个路由把 B 站接口的解析（BV→播放源、热门/排行榜队列）和播放流**代理由本地**：
 *      浏览器 <video> 只认同源 URL，而 B 站 CDN 需要 Referer 且分 Range，所以由宿主抓流转发；
 *   ③ 把用户状态（当前来源/上次播放/静音/专注）落盘到 $DSH_HOME/dsh-bili-bg.json。
 *
 * 与 dsh-video-skin 同样的容错原则：**这块背景是装饰品**，任何一步失败都只 warn 并跳过，
 * 绝不能让索引渲染或应用启动失败。所以 inject 是空数组，apply 立刻跑并先注册订阅；
 * 不 import 任何 DSH 包（只用 node: 内建），避免"依赖解析不到 ⇒ fiber FAILED"。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  ROUTE_PREFIX,
  fetchQueue,
  fetchPgcList,
  openMediaStream,
  openDashMedia,
  openPgcMedia,
  openPgcSingle,
  resolveDashUrls,
  resolvePgcDashUrls,
  parseBiliInput,
  resolveBvid,
  resolveBvidHd,
  resolvePgcHd,
  friendlyError,
} from './lib/bili.js'
import {
  generateQr,
  pollQr,
  confirmLogin,
  ensureNav,
  getLoginStatus,
  logout,
  buildCookieHeader,
} from './lib/auth.js'
import { qrPng } from './lib/qr.js'
import { createDownloader } from './lib/download.js'
import { listDirs } from './lib/browse.js'
import { pickSavePath } from './lib/save-dialog.js'
import { describeFfmpeg, installFfmpeg, getInstallState, cancelInstall } from './lib/ffmpeg.js'
import { fetchDanmaku } from './lib/danmaku.js'
import { reportHeartbeat } from './lib/report.js'
import { checkUpdate, REPO_URL, REPO_OWNER, REPO_NAME, safeExternalUrl } from './lib/update.js'
import { BOOTSTRAP_GLOBAL, buildInjectionRows } from './lib/injections.js'
import { openParallelRange } from './lib/rangestream.js'

export { BOOTSTRAP_GLOBAL, ROUTE_PREFIX }

/** Cordis 诊断用插件名。 */
export const name = 'dsh-bili-bg'
/** 没有必需服务：webServer 用 ctx.inject 迟到接入，不阻塞 apply。 */
export const inject = []

/** 与 package.json 的 version 保持一致。 */
export const VERSION = '0.18.0'

const CONFIG_ROUTE = `${ROUTE_PREFIX}/config.json`
const PLAY_ROUTE = `${ROUTE_PREFIX}/play`
const MEDIA_ROUTE = `${ROUTE_PREFIX}/media`
const QUEUE_ROUTE = `${ROUTE_PREFIX}/queue`
const PGC_ROUTE = `${ROUTE_PREFIX}/pgc`
const STATE_ROUTE = `${ROUTE_PREFIX}/state`
const REPORT_ROUTE = `${ROUTE_PREFIX}/report`
const AUTH_QR_ROUTE = `${ROUTE_PREFIX}/auth/qr`
const AUTH_POLL_ROUTE = `${ROUTE_PREFIX}/auth/poll`
const AUTH_STATUS_ROUTE = `${ROUTE_PREFIX}/auth/status`
const AUTH_LOGOUT_ROUTE = `${ROUTE_PREFIX}/auth/logout`
const DOWNLOAD_ROUTE = `${ROUTE_PREFIX}/download`
const DOWNLOADS_ROUTE = `${ROUTE_PREFIX}/downloads`
const BROWSE_ROUTE = `${ROUTE_PREFIX}/browse`
const FFMPEG_ROUTE = `${ROUTE_PREFIX}/ffmpeg`
const FFMPEG_INSTALL_ROUTE = `${ROUTE_PREFIX}/ffmpeg/install`
const OPEN_ROUTE = `${ROUTE_PREFIX}/open`
const OPEN_URL_ROUTE = `${ROUTE_PREFIX}/open-url`
const UPDATE_ROUTE = `${ROUTE_PREFIX}/update`
const DM_ROUTE = `${ROUTE_PREFIX}/dm`

/** 已生成、尚未扫码/未过期的二维码内容（按 qrcode_key 索引，仅内存，随扫码/过期清理）。 */
const pendingQrs = new Map()

const STATE_FILE = 'dsh-bili-bg.json'
const STATE_BODY_LIMIT = 64 * 1024
const DOWNLOAD_BODY_LIMIT = 16 * 1024
const RUNTIME_DIR = 'runtime'

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 用系统默认浏览器打开一个 URL（不经过 shell 拼接，避免命令注入）。 */
function openExternal(url) {
  try {
    const child =
      process.platform === 'win32'
        ? spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true })
        : process.platform === 'darwin'
          ? spawn('open', [url], { detached: true, stdio: 'ignore' })
          : spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

function resolveDshHome() {
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.trim()) return home.trim()
  try {
    return path.join(os.homedir(), '.dsh')
  } catch {
    return path.join(os.tmpdir(), '.dsh')
  }
}

/** 按 mtime+size 缓存运行时文本（改完 runtime/*.js 刷新页面即生效）。 */
function makeRuntimeReader(packageRoot) {
  const cache = new Map()
  return (file) => {
    const target = path.join(packageRoot, RUNTIME_DIR, file)
    const stat = fs.statSync(target)
    const hit = cache.get(file)
    if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.text
    const text = fs.readFileSync(target, 'utf8')
    cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, text })
    return text
  }
}

function readJsonFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (e) => {
      if (!done) {
        done = true
        reject(e)
      }
    })
  })
}

function sendJson(res, status, value) {
  const text = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

function parseUrl(req) {
  try {
    return new URL(String(req.url ?? '/'), 'http://127.0.0.1')
  } catch {
    return new URL('http://127.0.0.1/')
  }
}

/**
 * 插件主体。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const packageRoot = fileURLToPath(new URL('.', import.meta.url))
  const homeDir = resolveDshHome()
  const downloader = createDownloader(homeDir, {
    // 按播放画质下载需要带登录 Cookie 解析 DASH 分轨。
    getCookie: () => buildCookieHeader(homeDir),
  })
  const stateFile = path.join(homeDir, STATE_FILE)
  const readRuntime = makeRuntimeReader(packageRoot)

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(`[${name}] ${message}`)
    } catch {
      /* 日志不该成为失败原因 */
    }
  }
  const info = (message) => {
    try {
      ctx.logger?.info?.(`[${name}] ${message}`)
    } catch {
      /* 同上 */
    }
  }

  const current = () => ({
    version: VERSION,
    name,
    config: CONFIG_ROUTE,
    play: PLAY_ROUTE,
    media: MEDIA_ROUTE,
    queue: QUEUE_ROUTE,
    // 列表页「番剧」来源：正在追 / 最近更新 / 索引
    pgc: PGC_ROUTE,
    state: STATE_ROUTE,
    report: REPORT_ROUTE,
    auth: {
      create: AUTH_QR_ROUTE,
      image: AUTH_QR_ROUTE,
      poll: AUTH_POLL_ROUTE,
      status: AUTH_STATUS_ROUTE,
      logout: AUTH_LOGOUT_ROUTE,
    },
    download: {
      create: DOWNLOAD_ROUTE,
      status: DOWNLOAD_ROUTE,
      list: DOWNLOADS_ROUTE,
      // 目录树（面板里「选择目录」用）：GET ?path=<绝对路径>，空 → 返回浏览起点
      browse: BROWSE_ROUTE,
    },
    ffmpeg: {
      status: FFMPEG_ROUTE,
      install: FFMPEG_INSTALL_ROUTE,
    },
    open: OPEN_ROUTE,
    dm: DM_ROUTE,
    openUrl: OPEN_URL_ROUTE,
    update: UPDATE_ROUTE,
    repo: { owner: REPO_OWNER, name: REPO_NAME, url: REPO_URL },
    defaults: {
      source: 'popular',
      count: 12,
      volume: 0.8,
      veillight: 0.3,
      veil: 0.32,
      autostart: false,
    },
  })

  // ── ① 注入行：必须同步注册，且不能等任何服务就绪 ──
  ctx.on('webserver/index-inject', (table) => {
    if (!Array.isArray(table)) return
    try {
      const cssText = readRuntime('skin.css')
      const jsText = readRuntime('skin.js')
      const dashText = readRuntime('dash.js')
      table.push(...buildInjectionRows({ clientConfig: current(), cssText, jsText, dashText }))
    } catch (error) {
      warn(`注入行生成失败，页面将没有 B 站背景面板：${describe(error)}`)
    }
  })

  // ── ② 路由：webServer 是可选能力，晚到就晚接 ──
  ctx.inject(['webServer'], (child) => {
    child.effect(() => {
      const disposers = []

      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: CONFIG_ROUTE,
          handler: (req, res) => {
            let payload
            try {
              payload = current()
            } catch (error) {
              payload = { error: describe(error) }
            }
            sendJson(res, 200, payload)
          },
        }),
      )

      // 解析一个 BV/链接 → 元数据 + 播放地址。
      // ?hd=1 → 带登录 Cookie 走 DASH 分轨（高清，>720p，url 里可再带 qn=80/112/116 指定清晰度）；
      // 否则走现有单文件 mp4（无登录 ~360p~720p）。DASH 拿不到会由宿主自动回退 720p 单文件。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: PLAY_ROUTE,
          handler: (req, res) => {
            const url = parseUrl(req)
            const input = url.searchParams.get('bvid') || url.searchParams.get('aid') || ''
            // PGC：ep=单集 / ss=整季 / md=季（bangumi/media/md…）。老客户端把整条番剧链接
            // 当 bvid 传进来时，这里也会用 parseBiliInput 兜住，避免只能播 BV。
            const epParam = (url.searchParams.get('ep') || '').trim()
            const ssParam = (url.searchParams.get('ss') || '').trim()
            const mdParam = (url.searchParams.get('md') || '').trim()
            let pgcRef = null
            if (/^\d+$/.test(epParam)) pgcRef = { kind: 'ep', type: 'ep', id: epParam }
            else if (/^\d+$/.test(ssParam)) pgcRef = { kind: 'season', type: 'ss', id: ssParam }
            else if (/^\d+$/.test(mdParam)) pgcRef = { kind: 'season', type: 'md', id: mdParam }
            else if (input) {
              const parsed = parseBiliInput(input)
              if (parsed.kind !== 'video') pgcRef = parsed
            }
            if (!input && !pgcRef) {
              sendJson(res, 400, { ok: false, error: '需要 bvid / aid，或 ep / ss / md 参数' })
              return
            }
            // 附带一个"直连本机 HTTP"的 mediaBase：页面经过 dsh-app:// 的转发层会丢掉
            // 响应的 Content-Length，导致 <video> 无法建立可 seek 的时长/范围（表现为
            // 能顺序播放、但一拖进度条就回 0）。让媒体直连 127.0.0.1:<port> 可拿到完整
            // 的 206/Content-Range，拖动就正常了。客户端失败时会自动回退到相对代理地址。
            const mediaBase = (() => {
              try {
                const ws = child.webServer
                if (!ws || !ws.port) return ''
                const proto = String(ws.protocol || 'http')
                return (proto.indexOf(':') >= 0 ? proto : proto + ':') + '//127.0.0.1:' + String(ws.port)
              } catch {
                return ''
              }
            })()
            const hdParam = url.searchParams.get('hd')
            const hd = hdParam === '1'
            const qn = parseInt(url.searchParams.get('qn') || '0', 10)
            const pid = parseInt(url.searchParams.get('p') || '0', 10)
            // PGC 的季/集接口和 playurl 都要登录态（会员完整播放靠它）；hd=0 表示前端
            // 明确要单文件（MSE 回退/720p），此时仍带 Cookie（试看判定不需要，但一致更稳）。
            const cookie = hd || pgcRef ? buildCookieHeader(homeDir) : ''
            // 普通视频：只有「恢复上次观看」才让账号断点参与选 P + 选秒。?resume=1 由前端在
            // 恢复时带上；读不到账号进度后前端会去掉这个标记，用本机 pid 重试。
            // 手动选片、点分P、切画质、列表连播不带这个参数，带 cookie 也只按明确给的 P 解析。
            // 匿名请求不查询账号。
            const resumeWanted = url.searchParams.get('resume') === '1'
            const prevAuth = buildCookieHeader(homeDir)
            const bvResume = !pgcRef && resumeWanted && prevAuth !== ''
            const task = pgcRef
              ? resolvePgcHd(pgcRef, cookie, qn || undefined, pid || undefined, { forceSingle: hdParam === '0' })
              : bvResume
                // 把本机记着的 pid 一并交给解析器：账号读取失败时它会原样保留该 P，
                // 便于前端直接按本机集/秒完整回退；账号给了有效断点时以账号的 P 为准。
                ? resolveBvidHd(input, prevAuth, hd ? qn || undefined : 64, pid || 1, { accountResume: true })
                : hd
                  ? resolveBvidHd(input, cookie, qn || undefined, pid || undefined)
                  : resolveBvid(input, pid || undefined)
            task
              .then((result) => {
                // 直连本机 HTTP 时，把 mediaBase 挂到结果上（单文件 src 与 DASH 各轨的 media 都是相对路径）。
                if (mediaBase !== '' && result && typeof result.src === 'string' && result.src.charAt(0) === '/') {
                  result.mediaBase = mediaBase
                }
                // 普通视频的账号续播状态：found 按账号选好的 P+秒；unavailable 由前端按本机
                // bvid/pid/time 回退；none 是账号明确无记录，从 P1 开头。不返回任何 Cookie。
                if (bvResume && result && result.ok === true) {
                  result.resumeVia = 'account'
                  if (result.accountState === 'unavailable') {
                    result.resumeFallback = {
                      bvid: input,
                      pid: Math.max(1, Math.floor(Number(pid) || 1)),
                    }
                  }
                }
                sendJson(res, result.ok ? 200 : 422, result)
              })
              .catch((error) => sendJson(res, 500, { ok: false, error: friendlyError(error) }))
          },
        }),
      )

      // 播放流代理：带 Range 转发，供 <video> 加载/拖进度。
      // ?kind=video|audio&idx=N → 代理 DASH 分轨（MSE 用）；否则代理单文件 mp4。
      //
      // auth:'anonymous' 是**必须的**：DSH 桌面端把 Host 鉴权 Cookie 收在主进程里
      // （dsh-app:// 转发层转发时才注入），webview 页面自己的 Cookie 库里没有、也不允许有
      // （启动时 removeLegacyHostCookies 会主动清掉 dsh-auth-*）。页面直连
      // http://127.0.0.1:<port> 的 mediaBase 请求（<video> src 与 MSE fetch 的首选路径）
      // 因此拿不到 Cookie。路由默认 auth:'required' 时这些请求一律 401：
      //   · 720p 单文件 → error → 回退相对代理 → 转发层扣掉 Content-Length →
      //     video.seekable 恒为空 → **能播但拖不动进度条**；
      //   · MSE fetch → 直连失败走相对代理 → 三跳链路（页面→转发层→Host→CDN），
      //     任何一跳断开都算整条流失败，直接触发降级。
      // 放行匿名后页面可直连，拿到完整 206/Content-Length（可 seek），链路也少两跳。
      // 该路由只代理 B 站 CDN 内容，监听器本来就只绑 loopback，匿名风险可接受；
      // 其余路由（play/state/download…）仍走默认 required。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: MEDIA_ROUTE,
          auth: 'anonymous',
          handler: (req, res) => {
            // CORS 预检：MSE 用 fetch 从页面直连 127.0.0.1 拉分轨（跨源），且带了 Range
            // 这个非「简单请求」头，浏览器一定先发 OPTIONS。**必须在这里直接答，绝不能
            // 当成媒体 GET 去代理**——否则会去上游拉整条 m4s（可达 2GB+）并一直挂着，
            // 浏览器的 fetch 永远不 resolve，表现就是「提示高清播放中但画面永远不出来」。
            if (String(req.method ?? '').toUpperCase() === 'OPTIONS') {
              try {
                res.writeHead(204, {
                  'Access-Control-Allow-Origin': '*',
                  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
                  'Access-Control-Allow-Headers': 'Range, Content-Type, If-Range',
                  // PNA（Private Network Access）：dsh-app:// 页面（自定义协议源）直连
                  // 127.0.0.1 属于「非本地源访问本地网络」，Chromium 会发带
                  // Access-Control-Request-Private-Network 的预检；不答这个头预检就失败，
                  // 页面侧 fetch 直接 TypeError（这正是 hdDiag 里 fetch-fallback-rel
                  // reason=TypeError 的来源），<video> 直连也会被同样拦下。
                  'Access-Control-Allow-Private-Network': 'true',
                  'Access-Control-Max-Age': '600',
                  'Content-Length': '0',
                })
                res.end()
              } catch {
                /* connection gone */
              }
              return
            }
            // 跨站防护(与 DSH Host/Origin 围栏同策略):匿名 + ACAO:* 意味着任何
            // 网页都能借本机端口和用户 Cookie 代拉 B 站内容(含登录才可见的高清晰度)。
            // 浏览器对跨站子资源/预检一定带 Sec-Fetch-Site: cross-site(本 GUI 页面的
            // 同源请求是 same-origin,经 dsh-app 转发层的内部请求则没有该头)——
            // 只挡 cross-site,不影响任何合法通路,又封掉「恶意网页当跳板」这条路。
            if (typeof req.headers['sec-fetch-site'] === 'string' && req.headers['sec-fetch-site'] === 'cross-site') {
              try {
                res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
                res.end('media: cross-site forbidden')
              } catch {
                /* connection gone */
              }
              return
            }
            const url = parseUrl(req)
            // PGC 媒体：ep=<epId>&cid=&kind=video|audio&idx=&qn=；单文件/试看则不带 kind。
            const ep = (url.searchParams.get('ep') || '').trim()
            const bvid = url.searchParams.get('bvid') || ''
            const cid = url.searchParams.get('cid') || ''
            if (ep) {
              if (!/^\d+$/.test(ep) || !cid) {
                res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
                res.end('media: need ep and cid')
                return
              }
            } else if (!bvid || !cid) {
              res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
              res.end('media: need bvid and cid')
              return
            }
            // dsh-app 转发层可能丢掉请求的 Range 头：客户端额外把范围放进 `_br` 查询参数，
            // 两者都认，保证 MSE 的 init/分片请求仍能拿到 206（否则整条 m4s 被代理缓冲，
            // 20s 内等不到首字节 → 高清初始化超时 → 回退不可 seek 的单文件）。
            const br = (url.searchParams.get('_br') || '').trim()
            const range =
              typeof req.headers.range === 'string'
                ? req.headers.range
                : /^\d*-\d*$/.test(br)
                  ? `bytes=${br}`
                  : undefined
            const kind = url.searchParams.get('kind') || ''
            const idx = url.searchParams.get('idx')
            const qn = parseInt(url.searchParams.get('qn') || '0', 10)
            // DASH 分轨的播放地址已带登录态签名，但解析分轨需 cookie 才能拿到该清晰度，
            // 所以这里仍带 cookie 重解析一次（有 90s 缓存兜底）；CDN 本身靠 Referer。
            // PGC 单文件（会员试看）也要 cookie：平台按登录态决定给不给试看片段。
            const cookie = kind || ep ? buildCookieHeader(homeDir) : ''
            const isTrack = !!kind && idx !== null
            const singleTrack = () =>
              ep
                ? openPgcMedia(ep, cid, kind, idx, range, cookie, qn || undefined)
                : openDashMedia(bvid, cid, kind, idx, range, cookie, qn || undefined)
            let task
            if (isTrack) {
              // B 站对单条连接限速（4K HDR 单连接 ~12Mbps，低于 15.6Mbps 码率 → 拖完进度缓冲
              // 长不起来；HDR 轨的 baseUrl 还会被 302 到 0.1~2Mbps 的 PCDN）。官方网页靠 P2P/
              // 多连接加速绕开；宿主这边把剩余字节拆成有界 Range 分块、用 3 条连接并行拉再按序
              // 拼回同一条流。init/sidx 探针这类有界小请求也走这里，主要是为了跳过 PCDN 慢线。
              const hasByteRange = /^bytes=\d+-\d*$/i.test(String(range || '').trim())
              if (hasByteRange && process.env.DSH_BILI_NO_PARALLEL !== '1') {
                const pick = ep
                  ? resolvePgcDashUrls(ep, cid, kind, idx, cookie, qn || undefined)
                  : resolveDashUrls(bvid, cid, kind, idx, cookie, qn || undefined)
                task = pick
                  .then((src) =>
                    src && src.urls && src.urls.length
                      ? openParallelRange(src.urls, range, { concurrency: 3, chunkSize: 2 * 1024 * 1024 })
                      : null,
                  )
                  .catch(() => null)
                  .then((parallel) => parallel || singleTrack())
              } else {
                task = singleTrack()
              }
            } else {
              task = ep ? openPgcSingle(ep, cid, range, cookie, qn || undefined) : openMediaStream(bvid, cid, range)
            }
            task
              .then((upstream) => {
                if (!upstream || upstream.error) {
                  const message = upstream?.error || 'no playable source'
                  res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
                  res.end(`media: ${message}`)
                  return
                }
                const status = upstream.status || 200
                const headers = {
                  'Content-Type': upstream.headers['content-type'] || 'video/mp4',
                  'Accept-Ranges': upstream.headers['accept-ranges'] || 'bytes',
                  // 允许短时缓存：720p 单文件的 moov 可能巨大（长视频动辄 5~10MB），
                  // 切高清前预热、切回时可直接命中缓存，避免每次都重新下 moov 等好几秒。
                  'Cache-Control': 'private, max-age=600',
                  // MSE 用 fetch 从页面直连 127.0.0.1 拉分轨（不同源），必须有 CORS 头。
                  'Access-Control-Allow-Origin': '*',
                  // PNA：非预检请求（如 <video> no-cors 媒体加载）被拦时同样要看到放行。
                  'Access-Control-Allow-Private-Network': 'true',
                }
                if (upstream.headers['content-length']) headers['Content-Length'] = upstream.headers['content-length']
                if (upstream.headers['content-range']) headers['Content-Range'] = upstream.headers['content-range']
                if (upstream.headers.etag) headers.ETag = upstream.headers.etag
                res.writeHead(status, headers)
                if (req.method === 'HEAD') {
                  upstream.stream.destroy()
                  res.end()
                  return
                }
                let closed = false
                const close = () => {
                  if (closed) return
                  closed = true
                  try {
                    upstream.stream.destroy()
                  } catch {
                    /* ignore */
                  }
                }
                req.on('close', close)
                upstream.stream.on('error', () => {
                  try {
                    res.destroy()
                  } catch {
                    /* ignore */
                  }
                })
                upstream.stream.pipe(res)
              })
              .catch((error) => {
                try {
                  res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
                  res.end(`media: ${describe(error)}`)
                } catch {
                  /* connection gone */
                }
              })
          },
        }),
      )

      // 热门 / 排行榜队列。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: QUEUE_ROUTE,
          handler: (req, res) => {
            const url = parseUrl(req)
            const source = url.searchParams.get('source') || 'popular'
            const count = url.searchParams.get('count') || '12'
            const order = url.searchParams.get('order') || ''
            // 舞蹈UP主来源可按最新/最热排序；feed 需要登录态 Cookie。
            const cookie =
              source === 'feed' || source === 'danceup' ? buildCookieHeader(homeDir) : ''
            fetchQueue(source, count, cookie, order)
              .then((result) => sendJson(res, 200, { ok: true, ...result }))
              .catch((error) => sendJson(res, 502, { ok: false, error: friendlyError(error) }))
          },
        }),
      )

      // 列表页「番剧」来源：正在追 / 最近更新 / 索引。
      // mode=follow 需要登录态（mid 从 nav 懒取）；update/index 匿名可用。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: PGC_ROUTE,
          handler: async (req, res) => {
            const url = parseUrl(req)
            const mode = url.searchParams.get('mode') || 'index'
            const followType = parseInt(url.searchParams.get('type') || '1', 10) || 1
            const seasonType = parseInt(url.searchParams.get('seasonType') || '1', 10) || 1
            const order = parseInt(url.searchParams.get('order') || '0', 10) || 0
            const page = parseInt(url.searchParams.get('page') || '1', 10) || 1
            const count = parseInt(url.searchParams.get('count') || '12', 10) || 12
            try {
              let mid = 0
              if (mode === 'follow') {
                const status = await ensureNav(homeDir)
                mid = Number(status && status.account && status.account.mid) || 0
              }
              const result = await fetchPgcList({
                mode,
                cookie: buildCookieHeader(homeDir),
                mid,
                followType,
                seasonType,
                order,
                page,
                count,
              })
              sendJson(res, 200, result)
            } catch (error) {
              sendJson(res, 502, { ok: false, error: friendlyError(error), list: [] })
            }
          },
        }),
      )

      // 下载当前视频：POST 发起（body {bvid}），GET 按 ?id= 查任务状态。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: DOWNLOAD_ROUTE,
          handler: (req, res) => {
            const method = String(req.method ?? 'GET').toUpperCase()
            if (method === 'POST') {
              readBody(req, DOWNLOAD_BODY_LIMIT)
                .then((text) => {
                  let body
                  try {
                    body = JSON.parse(text)
                  } catch (error) {
                    sendJson(res, 400, { ok: false, error: `无效的 JSON：${describe(error)}` })
                    return
                  }
                  if (!body || typeof body !== 'object') {
                    sendJson(res, 400, { ok: false, error: '需要 JSON body（bvid 或 ep 字段）' })
                    return
                  }
                  const bvidRaw = typeof body.bvid === 'string' ? body.bvid.trim() : ''
                  // PGC：body.ep 是当前集的 ep_id；宿主内部用 'ep<id>' 走统一输入解析。
                  const epRaw =
                    body.ep !== undefined && body.ep !== null && String(body.ep).trim() !== ''
                      ? String(body.ep).trim()
                      : ''
                  if (epRaw && !/^\d+$/.test(epRaw)) {
                    sendJson(res, 400, { ok: false, error: 'ep 字段必须是数字 ep_id' })
                    return
                  }
                  if (!bvidRaw && !epRaw) {
                    sendJson(res, 400, { ok: false, error: '需要 bvid 或 ep 字段（当前播放视频/番剧集）' })
                    return
                  }
                  // 保存位置：body 带了显式 dir+filename（如测试/自动化）就直接用；
                  // 否则弹 Windows「另存为」对话框（默认目录=注册表 KnownFolder 系统下载目录）。
                  // 对话框开着时请求会挂住——这是有意的：用户确认/取消后才继续。
                  // 客户端页面关掉（req close）→ kill 对话框进程，不留僵尸窗口。
                  const explicitDir = typeof body.dir === 'string' ? body.dir.trim() : ''
                  const explicitName = typeof body.filename === 'string' ? body.filename.trim() : ''
                  const noDialog = process.env.DSH_BILI_NO_DIALOG === '1' || (explicitDir && explicitName)
                  let dialogChild = null
                  const onReqClose = () => {
                    try {
                      if (dialogChild && dialogChild.exitCode === null) dialogChild.kill()
                    } catch {
                      /* ignore */
                    }
                  }
                  req.on('close', onReqClose)
                  // 按「当前正在播放的画质」下载：客户端在 body.quality 里带
                  // {mode:'hd'|'single', videoIndex, audioIndex, height, qn}。
                  // hd → DASH 分轨（有 ffmpeg 合轨成单 mp4，没有就分别存视频/音频轨）。
                  const quality =
                    body.quality && typeof body.quality === 'object'
                      ? {
                          mode: typeof body.quality.mode === 'string' ? body.quality.mode : '',
                          videoIndex: Number(body.quality.videoIndex),
                          audioIndex: Number(body.quality.audioIndex),
                          height: Number(body.quality.height),
                          qn: Number(body.quality.qn),
                        }
                      : undefined
                  downloader
                    .startDownload(epRaw ? `ep${epRaw}` : bvidRaw, {
                      pid: Number(body.pid) || undefined,
                      quality,
                      // 只下音频（m4a）：宿主直接取 DASH 音频轨，拿不到就用 ffmpeg 从整段 mp4 抽
                      mode: typeof body.mode === 'string' ? body.mode : '',
                      // 面板里记住的保存目录：有这个就直接落盘，不弹「另存为」
                      //（Web 模式 / Linux 无头环境看不到对话框，只能靠它）。
                      dir: typeof body.dir === 'string' ? body.dir.trim() : '',
                      decide: async (info) => {
                        if (explicitDir && explicitName) return path.join(explicitDir, explicitName)
                        if (noDialog) return ''
                        const picked = await pickSavePath(
                          info.defaultDir,
                          info.filename,
                          (child) => {
                            dialogChild = child
                          },
                          { audio: info.audio === true },
                        )
                        if (picked === null) return '' // 弹不出保存框 → 回退默认目录自动保存
                        if (picked === '') return 'cancelled' // 用户点了取消
                        return picked
                      },
                    })
                    .then((result) => {
                      req.off?.('close', onReqClose)
                      if (result && result.cancelled) {
                        sendJson(res, 200, { ok: true, cancelled: true })
                        return
                      }
                      sendJson(res, 200, { ok: true, id: result.id, task: result.task })
                    })
                    // 解析失败 / 无播放源：422 + 可读错误，任务不落地。
                    .catch((error) => {
                      req.off?.('close', onReqClose)
                      sendJson(res, 422, { ok: false, error: describe(error) })
                    })
                })
                .catch((error) => sendJson(res, 400, { ok: false, error: describe(error) }))
              return
            }
            if (method !== 'GET' && method !== 'DELETE') {
              sendJson(res, 405, { ok: false, error: 'use GET/DELETE' })
              return
            }
            const url = parseUrl(req)
            const id = url.searchParams.get('id') || ''
            if (!id) {
              sendJson(res, 400, { ok: false, error: '需要 id 参数' })
              return
            }
            // DELETE ?id= → 中途取消（下载中断开 HTTP，排队中直接出队），并清理 .part 半成品。
            if (method === 'DELETE') {
              const cancelled = downloader.cancelDownload(id)
              if (!cancelled) {
                sendJson(res, 404, { ok: false, error: '任务不存在或已结束' })
                return
              }
              sendJson(res, 200, { ok: true, task: cancelled })
              return
            }
            const task = downloader.getDownload(id)
            if (!task) {
              sendJson(res, 404, { ok: false, error: '下载任务不存在' })
              return
            }
            sendJson(res, 200, { ok: true, task })
          },
        }),
      )

      // 全部下载任务列表 + 保存目录。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: DOWNLOADS_ROUTE,
          handler: (req, res) => {
            try {
              sendJson(res, 200, {
                ok: true,
                list: downloader.listDownloads(),
                dir: downloader.getDownloadDir(),
                // 宿主会不会弹系统「另存为」：客户端据此决定文案（不会弹时别让用户干等一个窗口）。
                dialog: process.platform === 'win32' && String(process.env.DSH_BILI_NO_DIALOG || '') !== '1',
              })
            } catch (error) {
              sendJson(res, 500, { ok: false, error: describe(error) })
            }
          },
        }),
      )

      // 目录树：面板里「选择目录」用（Web/Linux 无头环境没有系统保存框，只能页面里挑）。
      // 只列目录、只读；按 media 路由同款策略挡 cross-site（别让任意网页借本机端口扫盘）。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: BROWSE_ROUTE,
          handler: (req, res) => {
            if (typeof req.headers['sec-fetch-site'] === 'string' && req.headers['sec-fetch-site'] === 'cross-site') {
              sendJson(res, 403, { ok: false, error: 'browse: cross-site forbidden' })
              return
            }
            try {
              const url = parseUrl(req)
              const wanted = url.searchParams.get('path') || ''
              sendJson(res, 200, listDirs(wanted))
            } catch (error) {
              sendJson(res, 500, { ok: false, error: describe(error) })
            }
          },
        }),
      )

      // ffmpeg 状态：供下载区块显示「已就绪 / 未检测到」，并给出一键下载地址。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: FFMPEG_ROUTE,
          handler: (req, res) => {
            try {
              sendJson(res, 200, { ok: true, ...describeFfmpeg(homeDir) })
            } catch (error) {
              sendJson(res, 500, { ok: false, error: describe(error) })
            }
          },
        }),
      )

      // 一键下载单文件 ffmpeg：
      //   POST → 后台开始下载（立即返回当前状态，进度用 GET 轮询）
      //   GET  → 当前安装状态
      //   DELETE → 取消下载
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: FFMPEG_INSTALL_ROUTE,
          handler: (req, res) => {
            const method = String(req.method ?? 'GET').toUpperCase()
            if (method === 'GET') {
              sendJson(res, 200, { ok: true, ...getInstallState() })
              return
            }
            if (method === 'DELETE') {
              const cancelled = cancelInstall()
              sendJson(res, 200, { ok: true, cancelled, ...getInstallState() })
              return
            }
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'use GET/POST/DELETE' })
              return
            }
            // 可选 body {url}：允许用户手动指定下载地址（默认用内置源）。
            readBody(req, 4096)
              .then((text) => {
                let url
                try {
                  const parsed = JSON.parse(text || '{}')
                  if (parsed && typeof parsed.url === 'string' && /^https?:\/\//i.test(parsed.url.trim())) {
                    url = parsed.url.trim()
                  }
                } catch {
                  /* 忽略无效 body，用默认源 */
                }
                // 后台跑，别阻塞 HTTP；状态通过 GET 查询。
                installFfmpeg({ homeDir, url }).catch(() => {
                  /* installFfmpeg 内部已把错误写进状态 */
                })
                sendJson(res, 200, { ok: true, ...getInstallState() })
              })
              .catch((error) => sendJson(res, 400, { ok: false, error: describe(error) }))
          },
        }),
      )

      // 在系统默认浏览器打开当前视频（客户端点「视频详情」时调用）。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: OPEN_ROUTE,
          handler: (req, res) => {
            const url = parseUrl(req)
            const ep = String(url.searchParams.get('ep') || '').trim()
            // PGC 集：只接受纯数字 ep_id，拼 bangumi/play/ep…。
            if (ep) {
              if (!/^\d{1,12}$/.test(ep)) {
                sendJson(res, 400, { ok: false, error: '需要合法的 ep_id' })
                return
              }
              const target = `https://www.bilibili.com/bangumi/play/ep${ep}`
              const opened = openExternal(target)
              sendJson(res, opened ? 200 : 500, opened ? { ok: true, url: target } : { ok: false, error: '无法调起浏览器', url: target })
              return
            }
            const bvid = String(url.searchParams.get('bvid') || '').trim()
            // 严格校验 BV 号，杜绝把任意字符串拼进命令/URL。
            if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) {
              sendJson(res, 400, { ok: false, error: '需要合法的 bvid 或 ep' })
              return
            }
            const target = `https://www.bilibili.com/video/${bvid}`
            const opened = openExternal(target)
            sendJson(res, opened ? 200 : 500, opened ? { ok: true, url: target } : { ok: false, error: '无法调起浏览器', url: target })
          },
        }),
      )

      // 打开任意白名单站点（GitHub 插件主页等）。只允许 https/http + 指定域名，
      // 绝不把用户输入直接拼进系统命令。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: OPEN_URL_ROUTE,
          handler: (req, res) => {
            const url = parseUrl(req)
            let target = safeExternalUrl(url.searchParams.get('url') || '')
            if (!target) {
              // 缺省打开插件主页（方便前端只调一次）。
              target = url.searchParams.get('url') ? '' : REPO_URL
            }
            if (!target) {
              sendJson(res, 400, { ok: false, error: 'URL 不在允许的站点白名单内' })
              return
            }
            const opened = openExternal(target)
            sendJson(res, opened ? 200 : 500, opened ? { ok: true, url: target } : { ok: false, error: '无法调起浏览器', url: target })
          },
        }),
      )

      // 检查更新：对比 master 的 package.json 版本（5 分钟缓存）。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: UPDATE_ROUTE,
          handler: async (req, res) => {
            try {
              sendJson(res, 200, await checkUpdate(VERSION))
            } catch (error) {
              sendJson(res, 502, { ok: false, error: describe(error), current: VERSION, url: REPO_URL })
            }
          },
        }),
      )

      // 弹幕：按 cid 拉取 gzip XML 并解析成前端可渲染的数组（带短时缓存）。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: DM_ROUTE,
          handler: async (req, res) => {
            const url = parseUrl(req)
            const cid = String(url.searchParams.get('cid') || '').trim()
            if (!cid || !/^\d+$/.test(cid)) {
              sendJson(res, 400, { ok: false, error: '需要 cid 参数' })
              return
            }
            try {
              let cookie = ''
              try {
                cookie = buildCookieHeader(homeDir)
              } catch {
                cookie = ''
              }
              // dur（秒）：登录态走官方 seg.so 分段完整池时用来估算段数
              const durParam = Number(url.searchParams.get('dur')) || 0
              sendJson(res, 200, await fetchDanmaku(cid, { cookie, duration: durParam }))
            } catch (error) {
              sendJson(res, 502, { ok: false, error: describe(error), list: [] })
            }
          },
        }),
      )

      // 用户状态持久化。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: STATE_ROUTE,
          handler: (req, res) => {
            const method = String(req.method ?? 'GET').toUpperCase()
            if (method === 'GET') {
              sendJson(res, 200, { ok: true, state: readJsonFile(stateFile) })
              return
            }
            if (method === 'DELETE') {
              try {
                fs.rmSync(stateFile, { force: true })
              } catch {
                /* ignore */
              }
              sendJson(res, 200, { ok: true, state: {} })
              return
            }
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'use GET/POST/DELETE' })
              return
            }
            readBody(req, STATE_BODY_LIMIT)
              .then((text) => {
                let patch
                try {
                  patch = JSON.parse(text)
                } catch (error) {
                  sendJson(res, 400, { ok: false, error: `invalid json: ${describe(error)}` })
                  return
                }
                if (!patch || typeof patch !== 'object') {
                  sendJson(res, 400, { ok: false, error: 'body must be a json object' })
                  return
                }
                const merged = { ...readJsonFile(stateFile), ...patch }
                writeJsonFile(stateFile, merged)
                sendJson(res, 200, { ok: true, state: merged })
              })
              .catch((error) => sendJson(res, 400, { ok: false, error: describe(error) }))
          },
        }),
      )

      // 播放进度上报：把本地播放进度写进 B 站账号的观看历史（心跳接口）。
      // POST JSON：{bvid, aid, cid, epId, seasonId, seasonType, playedTime, duration}
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: REPORT_ROUTE,
          handler: (req, res) => {
            const method = String(req.method ?? 'GET').toUpperCase()
            if (method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'POST only' })
              return
            }
            readBody(req, 16 * 1024)
              .then((text) => {
                let body
                try {
                  body = JSON.parse(text || '{}')
                } catch (error) {
                  sendJson(res, 400, { ok: false, error: `invalid json: ${describe(error)}` })
                  return undefined
                }
                if (!body || typeof body !== 'object') {
                  sendJson(res, 400, { ok: false, error: 'body must be a json object' })
                  return undefined
                }
                return reportHeartbeat(homeDir, body).then((out) => sendJson(res, 200, out))
              })
              .catch((error) => {
                try {
                  sendJson(res, 200, { ok: false, error: describe(error) })
                } catch {
                  /* ignore */
                }
              })
          },
        }),
      )

      // 二维码登录 / 账号 / 退出。
      // POST /dsh-bili/auth/qr → 生成新二维码（返回 key 与图片路由）；GET ?key= → 返回 QR PNG。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: AUTH_QR_ROUTE,
          handler: async (req, res) => {
            const method = String(req.method ?? 'GET').toUpperCase()
            if (method === 'POST') {
              try {
                // 顺手清理过期的旧二维码，避免内存无限增长。
                const now = Date.now()
                for (const [k, v] of pendingQrs) if (now - v.createdAt > 180000) pendingQrs.delete(k)
                const qr = await generateQr()
                pendingQrs.set(qr.key, { url: qr.url, createdAt: Date.now() })
                sendJson(res, 200, {
                  ok: true,
                  key: qr.key,
                  image: `${AUTH_QR_ROUTE}?key=${encodeURIComponent(qr.key)}`,
                })
              } catch (error) {
                sendJson(res, 502, { ok: false, error: describe(error) })
              }
              return
            }
            // GET：渲染已生成二维码的 PNG。
            const url = parseUrl(req)
            const key = url.searchParams.get('key') || ''
            const pending = key ? pendingQrs.get(key) : undefined
            if (!pending || !pending.url) {
              sendJson(res, 410, { ok: false, error: '二维码不存在或已过期，请重新生成' })
              return
            }
            try {
              const body = qrPng(pending.url)
              res.writeHead(200, {
                'Content-Type': 'image/png',
                'Content-Length': body.length,
                'Cache-Control': 'no-store',
              })
              res.end(body)
            } catch (error) {
              sendJson(res, 500, { ok: false, error: `二维码渲染失败：${describe(error)}` })
            }
          },
        }),
      )

      // 轮询扫码状态。status: wait(未扫码) | scanned(已扫码待确认) | expired(失效) | ok(成功，已落盘)。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: AUTH_POLL_ROUTE,
          handler: async (req, res) => {
            const url = parseUrl(req)
            const key = url.searchParams.get('key') || ''
            if (!key) {
              sendJson(res, 400, { ok: false, error: '需要 key 参数' })
              return
            }
            try {
              const result = await pollQr(key)
              if (result.status === 'ok') {
                const pending = pendingQrs.get(key)
                pendingQrs.delete(key)
                const confirmed = await confirmLogin(homeDir, {
                  url: result.url || (pending && pending.url) || '',
                  setCookie: Array.isArray(result.setCookie) ? result.setCookie : [],
                })
                sendJson(res, 200, { ok: true, status: 'ok', account: confirmed.account })
                return
              }
              sendJson(res, 200, { ok: true, status: result.status, message: result.message })
            } catch (error) {
              sendJson(res, 502, { ok: false, error: describe(error) })
            }
          },
        }),
      )

      // 登录态（只回传昵称/头像/mid，绝不回显 Cookie）。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: AUTH_STATUS_ROUTE,
          handler: async (req, res) => {
            try {
              sendJson(res, 200, { ok: true, ...(await ensureNav(homeDir)) })
            } catch (error) {
              sendJson(res, 200, { ok: true, ...getLoginStatus(homeDir) })
            }
          },
        }),
      )

      // 退出登录：清本地 Cookie 文件。
      disposers.push(
        child.webServer.register({
          kind: 'exact',
          path: AUTH_LOGOUT_ROUTE,
          handler: (req, res) => {
            sendJson(res, 200, { ok: true, ...logout(homeDir), loggedIn: false })
          },
        }),
      )

      return () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* already removed */
          }
        }
      }
    })
  })

  info(
    `已就绪：B 站背景（步进解析 + 本地代理）。状态文件：${stateFile}` +
      `（无登录画质约 360p~720p；接口异常时面板会提示，不影响 DSH）`,
  )
}
