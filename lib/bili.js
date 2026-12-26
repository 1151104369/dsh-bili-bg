/**
 * dsh-bili-bg — B 站接口客户端 + 播放流代理（宿主侧）。
 *
 * 只用 node: 内建模块（无任何外部依赖）。三个事实决定实现：
 *   - 元数据（view）、热门（popular）、排行榜（ranking）**无需登录、无需签名**即可取；
 *   - playurl（platform=html5&fnval=16）**无需登录**即可拿到"音视频合一"的单文件 mp4（durl）；
 *   - 播放流 CDN 支持 Range（206 Partial Content），所以它能被本地代理以 <video>
 *     需要的语义喂给浏览器（可拖进度），代理时带上 Referer 头规避 CDN 防盗链。
 *
 * 清晰度取舍：不登录多数视频只能拿到 360p~720p（qn=64 优先，取不到自动降级）。
 * 登录拿高清留作二期；接口若日后变动，所有失败都抛结构化错误，由路由转成可读 JSON。
 */
import https from 'node:https'
import http from 'node:http'
import { signWbi } from './wbi.js'

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'
export const REFERER = 'https://www.bilibili.com/'

const API = {
  view: 'https://api.bilibili.com/x/web-interface/view',
  playurl: 'https://api.bilibili.com/x/player/playurl',
  // 登录账号在这个普通视频上的断点：last_play_time(毫秒) / last_play_cid(上次看的 P 的 cid)。
  // Web 端用 WBI 签名访问（不签名的 x/player/v2 实测容易被 412 风控）。
  playerWbi: 'https://api.bilibili.com/x/player/wbi/v2',
  popular: 'https://api.bilibili.com/x/web-interface/popular',
  ranking: 'https://api.bilibili.com/x/web-interface/ranking/v2',
  pgcIndex: 'https://api.bilibili.com/pgc/season/index/result',
  pgcFollow: 'https://api.bilibili.com/x/space/bangumi/follow/list',
}

/** 单文件 mp4 的解析结果缓一缓，避免每个 Range 请求都重打接口。 */
const cache = new Map()
function cacheGet(key) {
  const hit = cache.get(key)
  if (hit && hit.expires > Date.now()) return hit.value
  if (hit) cache.delete(key)
  return undefined
}
function cacheSet(key, value, ttlMs) {
  cache.set(key, { value, expires: Date.now() + ttlMs })
  if (cache.size > 64) {
    const now = Date.now()
    for (const [k, v] of cache) if (v.expires <= now) cache.delete(k)
  }
}

// ── playurl 解析结果：TTL 到点后先返回旧值，后台刷新（stale-while-revalidate）──────────
// 单文件 60s / DASH 90s 的缓存过期后，若播放中的 Range/seek 请求恰好来取，旧实现要同步等
// 一次 playurl 往返（被风控重试时更久）。这里把成功结果额外保留 10 分钟：TTL 过期后先返回
// 旧 URL（仍在平台有效期内），同时后台刷新写回缓存——下一次请求或下一次 seek 就是新的。
const stalePlay = new Map()
const refreshingPlay = new Set()
const STALE_PLAY_MS = 10 * 60_000
function stalePlaySet(key, value) {
  stalePlay.set(key, { value, at: Date.now() })
  if (stalePlay.size > 32) {
    const now = Date.now()
    for (const [k, v] of stalePlay) if (now - v.at > STALE_PLAY_MS) stalePlay.delete(k)
  }
}
function stalePlayLive(key) {
  const s = stalePlay.get(key)
  return s && Date.now() - s.at < STALE_PLAY_MS ? s : null
}
function refreshPlayInBackground(key, work) {
  if (refreshingPlay.has(key)) return
  refreshingPlay.add(key)
  Promise.resolve()
    .then(work)
    .catch(() => {})
    .then(() => {
      refreshingPlay.delete(key)
    })
}

/** 简单的 GET，自动跟随重定向（最多 5 跳），返回 {status, headers, body:Buffer}。 */
export async function get(url, headers = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u
    try {
      u = new URL(url)
    } catch (e) {
      reject(new Error(`invalid url: ${String(e?.message ?? e)}`))
      return
    }
    const mod = u.protocol === 'https:' ? https : http
    const outHeaders = { 'User-Agent': UA, Referer: REFERER, ...headers }
    if (process.env.DSH_BILI_DEBUG) {
      try {
        // 调试日志绝不输出凭证：Cookie 等敏感头一律打码
        const safeHeaders = {}
        for (const name of Object.keys(outHeaders)) {
          safeHeaders[name] = /cookie|authorization|token/i.test(name) ? '[redacted]' : outHeaders[name]
        }
        console.error('[bili-debug]', u.href, JSON.stringify(safeHeaders))
      } catch {
        /* ignore */
      }
    }
    const req = mod.request(
      u,
      {
        method: 'GET',
        headers: outHeaders,
      },
      (res) => {
        const status = res.statusCode ?? 0
        const location = res.headers?.location
        if (status >= 300 && status < 400 && location) {
          res.resume()
          if (redirects >= 5) {
            res.destroy()
            reject(new Error(`too many redirects: ${url}`))
            return
          }
          let next
          try {
            next = new URL(location, url).toString()
          } catch (e) {
            reject(new Error(`bad redirect location: ${String(e?.message ?? e)}`))
            return
          }
          resolve(get(next, headers, redirects + 1))
          return
        }
        const chunks = []
        let size = 0
        res.on('data', (c) => {
          size += c.length
          if (size > 64 * 1024 * 1024) {
            res.destroy()
            reject(new Error('response too large'))
            return
          }
          chunks.push(c)
        })
        res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }))
        res.on('error', (e) => reject(e))
      },
    )
    // API 调用不能无限悬挂：连接/响应 15s 没有任何数据就中止，避免 /media 路由
    // 因为一次卡死的 playurl 请求把浏览器端拖到初始化超时。
    req.setTimeout(15000, () => {
      try {
        req.destroy(new Error('请求超时（15s 无响应）'))
      } catch {
        /* ignore */
      }
    })
    req.on('error', (e) => reject(e))
    req.end()
  })
}

/** B 站风控/限流类错误码：值得隔一会儿重试一次（62012/-352 等都是瞬时风控）。 */
const RETRYABLE_CODES = new Set([62012, -412, -799, -504, -509, -352])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 风控类错误面向用户的友好文案，避免把原始 JSON 甩到面板上。 */
const FRIENDLY_ERRORS = {
  '-352': 'B 站风控/请求过快（-352），请稍后重试',
  '-412': 'B 站请求被拦截（-412），请稍后重试或先登录',
  '-799': 'B 站请求过于频繁（-799），请稍后重试',
}

function apiError(code, message, snippet) {
  const err = new Error(`bilibili api error ${code}: ${message} :: ${snippet}`)
  err.code = code
  if (RETRYABLE_CODES.has(code)) err.retryable = true
  return err
}

/** 把内部错误转成面板可读文案（风控类给友好提示，其余保留原 message）。 */
export function friendlyError(error) {
  // PGC 错误（会员/地区/付费）自带人话文案，优先用它，别把「bilibili api error」甩给用户。
  if (error && typeof error.friendly === 'string' && error.friendly) return error.friendly
  const code = error && error.code
  if (code !== undefined && FRIENDLY_ERRORS[String(code)]) return FRIENDLY_ERRORS[String(code)]
  if (error && typeof error.message === 'string' && error.message) return error.message
  return String(error)
}

/** 拿 JSON，非 2xx 或 code!==0 时抛结构化错误；风控类错误自动重试一次。 */
export async function apiJson(url, headers = {}) {
  let lastErr
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await apiJsonOnce(url, headers)
    } catch (e) {
      lastErr = e
      if (attempt === 0 && e && e.retryable) {
        // -352 风控通常 ttl 1s 左右，多等一会儿再试，别 450ms 就撞上去。
        await sleep(e.code === -352 ? 1300 : 450)
        continue
      }
      throw e
    }
  }
  throw lastErr
}

async function apiJsonOnce(url, headers = {}) {
  const res = await get(url, headers)
  let parsed
  const text = res.body.toString('utf8')
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`bilibili api returned non-json (http ${res.status}): ${url} :: ${text.slice(0, 120)}`)
  }
  if (res.status < 200 || res.status >= 300) {
    const msg = parsed?.message || `http ${res.status}`
    const err = new Error(`bilibili api http ${res.status}: ${msg}`)
    if (res.status === 412 || res.status === 503) err.retryable = true
    throw err
  }
  if (parsed?.code !== 0) {
    const msg = parsed?.message || `code ${parsed?.code}`
    throw apiError(parsed?.code, msg, text.slice(0, 300))
  }
  return parsed.data
}

function bvidFromInput(input) {
  const s = String(input ?? '').trim()
  if (!s) return ''
  // 兼容完整链接 / 纯 BV 号 / 带 query。注意：**BV 号区分大小写**，后面 10 位必须原样保留，
  // 只把前缀 "bv" 规整成 "BV"（早先误把整串 toUpperCase ⇒ BV1GJ411X7H7 ⇒ code 62012）。
  const m = s.match(/[bB][vV][0-9A-Za-z]+/)
  if (m) return 'BV' + m[0].slice(2)
  return ''
}

/** 让解析结果的 src 走同一个路由（避免散落的魔数）。单文件 = media?bvid&cid。 */
function singleFileSrc(bvid, cid) {
  return `/dsh-bili/media?bvid=${encodeURIComponent(bvid)}&cid=${cid}`
}

/** 把 view.ugc_season（UP 主合集/播放列表）映射成可点播的扁平列表。 */
function mapUgcSeason(ugc) {
  if (!ugc || !Array.isArray(ugc.sections)) return null
  const episodes = []
  for (const section of ugc.sections) {
    const eps = Array.isArray(section?.episodes) ? section.episodes : []
    for (const e of eps) {
      if (!e || !e.bvid) continue
      episodes.push({
        bvid: String(e.bvid),
        aid: Number(e.aid) || 0,
        cid: Number(e.cid) || 0,
        title: String(e.title || e.arc?.title || ''),
        // 合集封面也是 http，页面是安全上下文，转 https 防混合内容。
        pic: String(e.arc?.pic || '').replace(/^http:\/\//i, 'https://'),
        duration: Number(e.arc?.duration) || 0,
        page: Math.max(1, Number(e.page) || 1),
        sectionTitle: String(section.title || ''),
      })
    }
  }
  if (!episodes.length) return null
  return {
    id: Number(ugc.id) || 0,
    title: String(ugc.title || ''),
    count: Number(ugc.ep_count) || episodes.length,
    episodes,
  }
}

/** 解析一个视频的元数据（view）。接受 bvid 或 aid。返回 {ok, ...meta}，含分P列表。 */
async function resolveView(input) {
  const bvid = bvidFromInput(input)
  let view
  if (bvid) {
    view = await apiJson(`${API.view}?bvid=${bvid}`)
  } else if (/^\d+$/.test(String(input).trim())) {
    view = await apiJson(`${API.view}?aid=${String(input).trim()}`)
  } else {
    return { ok: false, error: '未能从输入中识别出 BV 号或视频链接' }
  }
  const pages = Array.isArray(view.pages) && view.pages.length
    ? view.pages.map((p, i) => ({
        page: Number(p.page) || i + 1,
        cid: Number(p.cid) || 0,
        part: p.part || '',
        duration: p.duration || 0,
      }))
    : []
  return {
    ok: true,
    bvid: view.bvid || bvid,
    aid: view.aid,
    cid: view.cid,
    title: view.title || '',
    pic: view.pic || '',
    duration: view.duration || 0,
    owner: view.owner?.name || '',
    tname: view.tname || '',
    pages,
    season: mapUgcSeason(view.ugc_season),
    // 充电专属且当前账号只看得到预览片段（playurl 只回 durl 单文件、没有 DASH 分轨）。
    previewOnly: view.is_upower_preview === true && view.is_upower_exclusive === true,
    // 只代表平台标注的充电专属属性；是否预览另由 previewOnly 决定。
    chargingExclusive: view.is_upower_exclusive === true,
  }
}

/** 按分P序号（1-based）取该 P 的 cid；越界或没有 pages 时回退到整片默认 cid。 */
function pickPageCid(view, pid) {
  const n = Math.floor(Number(pid) || 0)
  if (n >= 1 && Array.isArray(view.pages) && view.pages[n - 1] && view.pages[n - 1].cid) {
    return view.pages[n - 1].cid
  }
  return view.cid || 0
}

/**
 * 指定分P 的时长（秒）。
 * 注意：B 站 view.duration 返回的是**整部各P 之和**，拿它当分P 进度条的总长会显示错误
 * 的「总时长」——切到 P2 时间也不变（这正是「进度时间不对」的根因）。
 */
function pageDuration(view, pid) {
  const n = Math.floor(Number(pid) || 0)
  const pages = Array.isArray(view.pages) ? view.pages : []
  if (n >= 1 && pages[n - 1] && Number(pages[n - 1].duration) > 0) return Number(pages[n - 1].duration)
  return Number(view.duration) || 0
}

/**
 * 把 B 站账号在普通视频上的断点映射成「上次看的是哪一个 P、该 P 内第几秒」。
 * 输入是 view 里的 pages 和 x/player/wbi/v2 的 data（last_play_time 单位毫秒；
 * last_play_cid 是上次看的那个分P的 cid）。没有任何观看记录、或账号给的分P不在本视频里时
 * 返回 null，由调用方回落本机记录。
 *
 * 约定与番剧账号进度一致：已经看完（last_play_time<0，例如 -1000）时时间归 0，仍定位到
 * 那个 P 的开头；远小于 1 秒的进度也归到整秒 0。
 */
export function mapAccountVideoProgress(view, data) {
  const raw = Number(data && data.last_play_time)
  const lastCid = Number(data && data.last_play_cid) || 0
  if (!Number.isFinite(raw) || lastCid <= 0) return null
  const pages = Array.isArray(view && view.pages) ? view.pages : []
  let page = null
  let pageNumber = 1
  if (pages.length) {
    page = pages.find((p) => p && Number(p.cid) === lastCid) || null
    if (!page) return null
    pageNumber = Number(page.page) || pages.indexOf(page) + 1
  } else if (Number(view && view.cid) !== lastCid) {
    return null
  }
  return {
    page: pageNumber,
    cid: lastCid,
    duration: page ? Number(page.duration) || 0 : Number(view && view.duration) || 0,
    time: raw > 0 ? Math.floor(raw / 1000) : 0,
    finished: raw < 0,
  }
}

/**
 * 读当前登录账号在该普通视频上的断点（带 cookie 的签名接口）。
 * 仅用于首次续播查询；任何失败（限流/风控/字段变化）都静默返回 null，不能拖垮播放。
 */
async function readAccountVideoProgress(view, cookie) {
  if (!cookie || !view || !view.bvid) return { ok: false }
  const cid =
    Number(view.cid) || (Array.isArray(view.pages) && view.pages[0] && Number(view.pages[0].cid)) || 0
  if (!cid) return { ok: false }
  const work = (async () => {
    try {
      const headers = { Cookie: cookie }
      // 先确认 cookie 在这个接口上仍是登录态（本地缓存的登录信息可能已过期）。
      // 不是登录态时不能把匿名返回的 0/0 当成「账号没看过」，而要回退本机记录。
      // nav 的 wbi_img 与 isLogin 一起给，省一次往返；判断失败时宁可不查账号，回退本机。
      const wbiInfo = await readWbiKeysStatus(headers)
      if (!wbiInfo || !wbiInfo.loggedIn) return { ok: false }
      const wbi = wbiInfo.wbi_img
      if (!wbi || !wbi.img_url || !wbi.sub_url) return { ok: false }
      const signed = signWbi({ bvid: view.bvid, cid }, wbi.img_url, wbi.sub_url)
      const data = await apiJson(`${API.playerWbi}?${signed.query}`, headers)
      // 「明确没有记录」(last_play_time=0,last_play_cid=0) 与「字段缺失/无法映射」要分开：
      // 前者是账号的权威回答（从头播），后者是读取失败（回落本机记录）。
      if (
        !data ||
        typeof data !== 'object' ||
        !Object.prototype.hasOwnProperty.call(data, 'last_play_time') ||
        !Object.prototype.hasOwnProperty.call(data, 'last_play_cid')
      ) {
        return { ok: false }
      }
      const progress = mapAccountVideoProgress(view, data)
      if (!progress && Number(data.last_play_cid) > 0) return { ok: false }
      return { ok: true, progress: progress || null }
    } catch {
      return { ok: false }
    }
  })()
  // 账号进度只是锦上添花：不能因为一个读进度接口卡住，让「打开工具恢复视频」无限等待。
  // 最多等 2.5 秒，超时就按读取失败处理（前端立即回落本机进度），后台请求自行结束/忽略。
  let timer = null
  try {
    return await Promise.race([
      work,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false }), 2500)
        if (timer && typeof timer.unref === 'function') timer.unref()
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/** 取两个播放源的公共可读描述；失败时 meta 兜底给前端展示用。 */
function playFailure(error, v, cid) {
  return { ok: false, error, meta: { bvid: v.bvid, title: v.title, cid } }
}

/** 解析一个视频：元数据 + 单文件 mp4 播放源。接受 bvid/aid，`pid` 为分P序号（1-based）。 */
export async function resolveBvid(input, pid) {
  const v = await resolveView(input)
  if (!v.ok) return v
  const chosenPage = Math.max(1, Math.floor(Number(pid) || 1))
  const cid = pickPageCid(v, chosenPage)
  let play
  try {
    play = await resolvePlay(v.bvid, cid)
  } catch (e) {
    return playFailure(`获取播放源失败：${e?.message ?? e}`, v, cid)
  }
  if (!play.url) {
    return playFailure(play.error || '该视频没有可用的 HTML5 播放源（可能需要登录）', v, cid)
  }

  return {
    ok: true,
    bvid: v.bvid,
    aid: v.aid,
    cid,
    pid: chosenPage,
    title: v.title,
    pic: v.pic,
    duration: pageDuration(v, pid),
    owner: v.owner,
    quality: play.quality,
    format: play.format || 'mp4',
    tname: v.tname,
    pages: v.pages,
    season: v.season,
    previewOnly: v.previewOnly === true,
    chargingExclusive: v.chargingExclusive === true,
    src: singleFileSrc(v.bvid, cid),
  }
}

/** 取播放源：playurl(platform=html5&fnval=16) → durl[0].url。qn 从高到低降级。 */
export async function resolvePlay(bvid, cid) {
  const key = `${bvid}|${cid}`
  const hit = cacheGet(key)
  if (hit) return hit
  const stale = stalePlayLive(key)
  if (stale) {
    refreshPlayInBackground(key, () => fetchPlayUrl(bvid, cid))
    return stale.value
  }
  return fetchPlayUrl(bvid, cid)
}

async function fetchPlayUrl(bvid, cid) {
  const key = `${bvid}|${cid}`
  const qns = [64, 32, 16]
  let lastErr = null
  for (const qn of qns) {
    const url = `${API.playurl}?bvid=${bvid}&cid=${cid}&qn=${qn}&fnval=16&platform=html5&high_quality=1`
    try {
      const data = await apiJson(url)
      const durl = data?.durl
      if (Array.isArray(durl) && durl.length > 0 && durl[0].url) {
        const result = { url: durl[0].url, quality: data.quality ?? qn, format: data.format || 'mp4' }
        cacheSet(key, result, 60_000)
        stalePlaySet(key, result)
        return result
      }
      if (data?.dash && Array.isArray(data.dash.video) && data.dash.video.length > 0) {
        // 说明该视频在当前登录态下只给 DASH 分轨 —— 无登录下我们不做 MSE 混流，
        // 但可退回最低 qn 再试一次；仍不行就明确报"需登录/仅 DASH"。
        lastErr = new Error('该视频当前仅提供 DASH 分轨（通常需登录），暂不支持无登录播放')
      }
    } catch (e) {
      lastErr = e
    }
  }
  const err = lastErr ?? new Error('no playable source')
  return { url: '', quality: 0, error: err.message }
}

/**
 * 代理播放流：本路由带着 bvid/cid 解析出 CDN mp4，再按 Range 语义转发，
 * 让浏览器 <video> 能正常加载/拖进度。每次请求独立解析（有 60s 缓存兜底）。
 * @returns {Promise<{status:number, headers:Record<string,string>, stream:import('node:stream').Readable} | {error:string}>}
 */
export async function openMediaStream(bvid, cid, range) {
  const play = await resolvePlay(bvid, cid)
  if (!play.url) return { error: play.error || 'no playable source' }
  return requestStream(play.url, range, 0)
}

/** 带 Range 的流请求；跟随一到两跳 CDN 重定向。 */
function requestStream(url, range, redirects) {
  return new Promise((resolve, reject) => {
    if (redirects > 2) {
      reject(new Error('too many media redirects'))
      return
    }
    let u
    try {
      u = new URL(url)
    } catch (e) {
      reject(e)
      return
    }
    const mod = u.protocol === 'https:' ? https : http
    const headers = { 'User-Agent': UA, Referer: REFERER }
    if (range) headers.Range = range
    const req = mod.request(u, { method: 'GET', headers }, (res) => {
      const status = res.statusCode ?? 0
      const location = res.headers?.location
      if (status >= 300 && status < 400 && location) {
        res.resume()
        let next
        try {
          next = new URL(location, url).toString()
        } catch (e) {
          reject(e)
          return
        }
        resolve(requestStream(next, range, redirects + 1))
        return
      }
      // 注意：**绝不能在这里挂 'data' 监听做空闲看门狗**（2026-12-02 血的教训）：
      // 挂上 data 监听会让响应流提前进入 flowing 模式，本地速度的 CDN 第一个数据块
      // 会在消费者 pipe 挂上来之前被同步派发掉——首块丢失 → 实收 < Content-Length →
      // 浏览器判 "response ended prematurely"/network error → MSE 初始化失败、
      // 降级后的单文件也拿不到数据。半死连接的兜底由页面侧的停滞看门狗
      //（dash.js checkStreamStall，20s 无字节自动从分片边界重连）负责。
      resolve({ status, headers: res.headers, stream: res })
    })
    req.on('error', reject)
    req.end()
  })
}

// ────────────────────────────── 登录后高清（DASH 分轨）──────────────────────────────
//
// >720p 走 DASH（fnval=4048 的 fMP4），视频/音频是两条 m4s 各自带 init 段，
// 由浏览器端 MSE 挂两个 SourceBuffer 混流。这里只负责：带登录 Cookie 请求 playurl、
// 把 mp4 / m4s 的 baseUrl 归一化成一致的 track 数组、按 Range 代理某一条轨。
// 归一化用同一个函数，保证「play 路由给客户的 index」和「media 路由按 index 取轨」对齐。

/** 请求 DASH 用到的 qn（从高到低优先取），qn 越大画质越高。80=1080P，112=1080P高码率，116=1080P60。 */
export const DASH_QN = [80, 112, 116]

/** DASH playurl 的 fnval：启用 fMP4 分轨（视频/音频分离）。 */
const FNVAL_DASH = 4048

/**
 * 把 B 站 playurl 的 data.dash 归整成「有 baseUrl 的轨」数组，并保持**稳定顺序**：
 * video / audio 各自按原数组序给出；两端（resolveDash 与 openDashMedia）都用这份，
 * 因此 index 一定对齐。丢掉 baseUrl 为空的轨（CIP 只给防盗链地址等情况）。
 */
export function normalizeDash(dash) {
  if (!dash) return null
  const pick = (u) => (typeof u === 'string' && u ? u : '')
  const video = (Array.isArray(dash.video) ? dash.video : [])
    .map((v) => ({
      id: v.id || 0,
      baseUrl: pick(v.baseUrl),
      backupUrl: (Array.isArray(v.backupUrl) ? v.backupUrl : []).map(pick).filter(Boolean),
      codecs: v.codecs || '',
      mimeType: v.mimeType || '',
      width: v.width || 0,
      height: v.height || 0,
      bandwidth: v.bandwidth || 0,
      frameRate: v.frameRate || '',
      sar: v.sar || '',
    }))
    .filter((t) => t.baseUrl)
  const audio = (Array.isArray(dash.audio) ? dash.audio : [])
    .map((a) => ({
      id: a.id || 0,
      baseUrl: pick(a.baseUrl),
      backupUrl: (Array.isArray(a.backupUrl) ? a.backupUrl : []).map(pick).filter(Boolean),
      codecs: a.codecs || '',
      mimeType: a.mimeType || '',
      bandwidth: a.bandwidth || 0,
    }))
    .filter((t) => t.baseUrl)
  return { duration: dash.duration || 0, video, audio }
}

/**
 * 带登录 Cookie 请求 playurl(DASH)，归一化分轨。不复用 fnval=16 的单文件缓存的 key。
 * 任何非 0 code / 无 dash 都返回 ok:false / hasDash:false，由上层决定回退。
 */
export async function resolveDash(bvid, cid, cookie, qn) {
  // 缓存 key 必须带「是否登录」：未登录拿不到高清，若不区分会把失败结果缓存下来，
  // 让紧接着的登录态请求也误判失败（15s）。cookie 本身不放进 key（敏感）。
  const key = `${bvid}|${cid}|dash|${qn}|${cookie ? 'auth' : 'anon'}`
  const stale = stalePlayLive(key)
  const hit = cacheGet(key)
  // 短 TTL 的失败缓存不能盖掉仍在有效期内的成功 stale（后台刷新失败时尤其重要）
  if (hit && !(hit.ok !== true && stale)) return hit
  if (stale) {
    refreshPlayInBackground(key, () => fetchDashPlayurl(key, bvid, cid, cookie, qn))
    return stale.value
  }
  return fetchDashPlayurl(key, bvid, cid, cookie, qn)
}

async function fetchDashPlayurl(key, bvid, cid, cookie, qn) {
  const qns = Array.from(new Set([Number(qn) || DASH_QN[0], ...DASH_QN])).filter(Number.isFinite)
  const headers = cookie ? { Cookie: cookie } : {}
  let lastErr = null
  for (const q of qns) {
    const url =
      `${API.playurl}?bvid=${bvid}&cid=${cid}&qn=${q}&fnval=${FNVAL_DASH}&fnver=0&fourk=1` +
      `&platform=html5&high_quality=1`
    try {
      const data = await apiJson(url, headers)
      const dash = normalizeDash(data && data.dash)
      const supportFormats = Array.isArray(data?.support_formats) ? data.support_formats : []
      if (dash && dash.video.length > 0 && dash.audio.length > 0) {
        const result = {
          ok: true,
          hasDash: true,
          quality: data.quality || q,
          supportFormats,
          dash,
        }
        cacheSet(key, result, 90_000)
        stalePlaySet(key, result)
        return result
      }
      lastErr = new Error('该视频当前无 DASH 分轨（或该清晰度不可用）')
    } catch (e) {
      lastErr = e
    }
  }
  const err = lastErr || new Error('no dash source')
  const result = { ok: false, hasDash: false, error: err.message, retryable: err.retryable === true }
  // 有仍有效的成功 stale 时不要把失败写进短缓存（否则下一次 Range 请求会拿到失败、正在播的流被打断）
  if (!stalePlayLive(key)) cacheSet(key, result, 15_000)
  return result
}

/** 带 Range 代理一条 DASH 分轨（video[0..] 或 audio[0..]），baseUrl → backupUrl 逐个试。 */
export async function openDashMedia(bvid, cid, kind, idx, range, cookie, qn) {
  const dash = await resolveDash(bvid, cid, cookie, Number(qn) || DASH_QN[0])
  if (!dash || !dash.ok || !dash.hasDash) return { error: (dash && dash.error) || 'no dash source' }
  const list = dash.dash && dash.dash[kind]
  const track = list && list[Number(idx)]
  if (!track) return { error: `dash ${kind}[${Number(idx)}] 不存在` }
  const urls = [track.baseUrl].concat(track.backupUrl || [])
  let lastErr = null
  for (const u of urls) {
    try {
      const stream = await requestStream(u, range, 0)
      if (stream && !stream.error && stream.status >= 200 && stream.status < 300) return stream
      if (stream && stream.stream) {
        try {
          stream.stream.destroy()
        } catch {
          /* ignore */
        }
      }
      lastErr = stream && stream.error ? stream.error : new Error(`http ${stream && stream.status}`)
    } catch (e) {
      lastErr = e
    }
  }
  return { error: 'DASH 分轨所有地址都不通：' + (lastErr ? lastErr.message : '') }
}

/**
 * 取一条 DASH 分轨的候选直链（baseUrl + backupUrl，去重、保持优先级），供宿主的多连接
 * 并行 Range 拉流（lib/rangestream.js）使用。不发起媒体请求。
 */
export async function resolveDashUrls(bvid, cid, kind, idx, cookie, qn) {
  const dash = await resolveDash(bvid, cid, cookie, Number(qn) || DASH_QN[0])
  if (!dash || !dash.ok || !dash.hasDash) return { error: (dash && dash.error) || 'no dash source' }
  const list = dash.dash && dash.dash[kind]
  const track = list && list[Number(idx)]
  if (!track) return { error: `dash ${kind}[${Number(idx)}] 不存在` }
  const urls = Array.from(new Set([track.baseUrl].concat(track.backupUrl || []).filter(Boolean)))
  if (!urls.length) return { error: '分轨没有可用地址' }
  return { urls }
}

/**
 * 登录后高清解析：元数据 + DASH 分轨。返回 hd:true 带完整分轨描述；拿不到 DASH（未登录 /
 * 该清晰度无分轨 / 接口失败）时**自动回退单文件 mp4**，并用 fallback 字段告知前端，
 * 保证前端永远有得播、不白屏。qn 给客户端想要的清晰度，取不到自动降级。
 */
export async function resolveBvidHd(input, cookie, qn, pid, options = {}) {
  const v = await resolveView(input)
  if (!v.ok) return v
  const requestedQn = Number(qn) || DASH_QN[0]
  // 登录账号在这个普通视频上的最新断点：只有调用方明确标了 options.accountResume（前端
  // 启动恢复/专注冷启动恢复）才查询并采用；点 P1/P2、手动粘贴、切画质、自动下一支等
  // 已经明确要播哪一P的请求不会让账号断点覆盖用户选择。
  const wantAccount = !!(options && options.accountResume === true && cookie)
  const accountRead = wantAccount ? await readAccountVideoProgress(v, cookie) : { ok: false, progress: null }
  // 三态：found=账号给了有效断点；none=账号明确无记录（从头播，不用本机旧进度）；
  // unavailable=读取失败/结构异常（调用方回落到本机记录）。
  const accountState = !wantAccount ? '' : !accountRead.ok ? 'unavailable' : accountRead.progress ? 'found' : 'none'
  const account = accountRead.ok ? accountRead.progress : null
  let chosenPage = Math.max(1, Math.floor(Number(pid) || 1))
  let cid = pickPageCid(v, chosenPage)
  let resumedFromAccount = false
  if (account) {
    cid = account.cid
    chosenPage = account.page
    resumedFromAccount = true
  } else if (accountState === 'none') {
    // 账号成功返回但没有观看记录：视频从头（第 1 P）开始，而不是继续本机旧进度。
    chosenPage = 1
    cid = pickPageCid(v, 1)
  }
  // 账号读取失败、但本机记着的 pid 越界/失效时回到 P1，不能让下面的解析越界。
  if (Array.isArray(v.pages) && v.pages.length && chosenPage > v.pages.length) {
    chosenPage = 1
    cid = pickPageCid(v, 1)
  }
  // 本P 的时长（不是整部各P之和），进度条总长要用它
  const pageDur = account ? account.duration : pageDuration(v, chosenPage)
  const accountResumeFields = wantAccount
    ? {
        accountState,
        accountResume: resumedFromAccount,
        // 账号在这个 P 内的秒数（已看完的归 0，让前端从头；秒数是否适合续播由前端按时长钳制）。
        resumeTime: account ? account.time : 0,
        accountFinished: account ? account.finished === true : false,
        accountPage: resumedFromAccount ? chosenPage : 0,
      }
    : {}
  const base = singleFileSrc(v.bvid, cid)
  const previewOnly = v.previewOnly === true
  // 回退：单文件 mp4（无需登录，低清但一定能播）。
  const fallbackSingle = (why) => resolvePlay(v.bvid, cid).then(
    (play) =>
      play.url
        ? {
            ok: true,
            hd: false,
            // 充电专属视频平台只给预览单文件：原因说清楚，别笼统报成「高清不可用」。
            fallback: previewOnly
              ? '该视频是充电专属预览片段，平台只提供单文件（没有 DASH 分轨）'
              : why,
            previewOnly,
            chargingExclusive: v.chargingExclusive === true,
            pid: chosenPage,
            ...accountResumeFields,
            bvid: v.bvid,
            aid: v.aid,
            cid,
            title: v.title,
            pic: v.pic,
            duration: pageDur,
            owner: v.owner,
            tname: v.tname,
            quality: play.quality,
            format: play.format || 'mp4',
            pages: v.pages,
            season: v.season,
            height: qualityHeight(play.quality),
            src: base,
          }
        : playFailure(play.error || '无可用播放源', v, cid),
    (e) => playFailure(`获取播放源失败：${e?.message ?? e}`, v, cid),
  )
  if (!cookie) return fallbackSingle('高清（1080p+）需登录，已回退 720p 单文件')

  let dash
  try {
    dash = await resolveDash(v.bvid, cid, cookie, Number(qn) || DASH_QN[0])
  } catch (e) {
    return fallbackSingle(`DASH 解析失败（${e?.message ?? e}），已回退 720p`)
  }
  if (!dash.ok || !dash.hasDash) {
    return fallbackSingle(`此时拿不到高清分轨${dash && dash.error ? '：' + dash.error : ''}，已回退 720p`)
  }

  const videoTracks = dash.dash.video.map((t, index) => ({
    index,
    id: t.id,
    height: t.height,
    width: t.width,
    codecs: t.codecs,
    mimeType: t.mimeType,
    frameRate: t.frameRate,
    bandwidth: t.bandwidth,
    // 直连 mediaBase 会由前端拼上，qn 保持一致才能让 media 路由用同一份 dash 取绪索引。
    media: `${base}&kind=video&idx=${index}&qn=${requestedQn}`,
  }))
  const audioTracks = dash.dash.audio.map((t, index) => ({
    index,
    id: t.id,
    codecs: t.codecs,
    mimeType: t.mimeType,
    bandwidth: t.bandwidth,
    media: `${base}&kind=audio&idx=${index}&qn=${requestedQn}`,
  }))
  // 默认清晰度：≤1080p 里最高；没有就取最高的那条（可能 720p，作为尽力而为）。
  const byHeightDesc = videoTracks.slice().sort((a, b) => (b.height || 0) - (a.height || 0))
  const chosen = (videoTracks.find((t) => t.height <= 1080) || videoTracks[0]) || null

  return {
    ok: true,
    hd: true,
    pid: chosenPage,
    ...accountResumeFields,
    bvid: v.bvid,
    aid: v.aid,
    cid,
    title: v.title,
    pic: v.pic,
    duration: pageDur,
    owner: v.owner,
    tname: v.tname,
    pages: v.pages,
    season: v.season,
    quality: chosen ? chosen.id : 0,
    height: chosen ? chosen.height : 0,
    codecs: chosen ? chosen.codecs : '',
    format: 'dash',
    qn: requestedQn,
    previewOnly,
    chargingExclusive: v.chargingExclusive === true,
    src: base,
    videoTracks,
    audioTracks,
    dash: {
      // B 站 dash.duration 也是整部时长，分P 要用本P 的（前端只拿它兜底，主要看顶层 duration）
      duration: pageDur,
      defaultVideoIndex: chosen ? chosen.index : videoTracks.length ? videoTracks[0].index : 0,
      defaultAudioIndex: audioTracks.length ? audioTracks[0].index : 0,
    },
    supportFormats: dash.supportFormats,
  }
}

// ────────────────────────────── PGC（番剧/电影/纪录片/国创/电视剧）──────────────────────────────
//
// PGC 和普通 BV 视频是两套接口：
//   · 元数据用 pgc/view/web/season（?season_id / ?ep_id；md 先经 review/user 换成 season_id），
//     返回字段在 result 里，且 episodes[].duration 是**毫秒**（view API 是秒，别混）；
//   · 播放源用 pgc/player/web/playurl?ep_id=&cid=（版权/地区校验按 ep_id 判，只给 cid 不认）。
//     免费集/大会员给 dash 分轨；会员集无大会员时 code 仍是 0，但**没有 dash**、只给一段
//     durl（平台试看片段）。所以「试看」只能靠**流时长 << 集时长**自己判断，不能等错误码。
// 这里把 PGC 的「集」映射成现有 pages 模型，播放结果结构尽量与 resolveBvidHd 同构，
// 让 index.js / download.js / 前端都可以复用同一套 DASH / 下载逻辑。

const PGC_API = {
  season: 'https://api.bilibili.com/pgc/view/web/season',
  epPage: 'https://api.bilibili.com/pgc/view/web/ep/page',
  playurl: 'https://api.bilibili.com/pgc/player/web/playurl',
  review: 'https://api.bilibili.com/pgc/review/user',
}

/** PGC 常见错误码 → 人话（面板直接显示，不甩原始 JSON）。 */
const PGC_ERROR_TEXT = {
  '-10403': '本地区不可看',
  '-404': '该集暂不可用',
  '-10404': '该集暂不可用',
  '600200': '付费内容',
  '87007': '需要大会员',
  '87008': '需要大会员',
}

export function pgcFriendlyMessage(code, message) {
  const text = PGC_ERROR_TEXT[String(code)]
  if (text) return text
  const msg = String(message ?? '').trim()
  if (msg && !/^(success|ok|0)$/i.test(msg)) return msg
  return '该集暂不可用'
}

function pgcError(code, message, snippet) {
  const err = new Error(`bilibili pgc error ${code}: ${message ?? ''} :: ${snippet ?? ''}`)
  err.code = code
  err.friendly = pgcFriendlyMessage(code, message)
  if (RETRYABLE_CODES.has(Number(code))) err.retryable = true
  return err
}

/** PGC 接口把业务数据放在 result（不是 data），非 0 code 抛结构化错误。 */
async function pgcJsonOnce(url, headers = {}) {
  const res = await get(url, headers)
  const text = res.body.toString('utf8')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`bilibili pgc returned non-json (http ${res.status}): ${url} :: ${text.slice(0, 120)}`)
  }
  if (res.status < 200 || res.status >= 300) {
    const msg = parsed?.message || `http ${res.status}`
    const err = new Error(`bilibili pgc http ${res.status}: ${msg}`)
    if (res.status === 412 || res.status === 503) err.retryable = true
    throw err
  }
  if (Number(parsed?.code) !== 0) {
    throw pgcError(parsed?.code, parsed?.message, text.slice(0, 300))
  }
  return parsed?.result ?? parsed?.data ?? {}
}

async function pgcJson(url, headers = {}) {
  let lastErr
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await pgcJsonOnce(url, headers)
    } catch (e) {
      lastErr = e
      if (attempt === 0 && e && e.retryable) {
        await sleep(e.code === -352 ? 1300 : 450)
        continue
      }
      throw e
    }
  }
  throw lastErr
}

/** 登录态标识：PGC 缓存键必须带它，否则「刚开通会员仍命中试看缓存」。不落盘、不打印。 */
function authTag(cookie) {
  const s = String(cookie ?? '')
  if (!s) return 'anon'
  let h = 5381
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  return `a${h.toString(36)}`
}

/**
 * 统一识别用户输入：BV 号/视频链接 → video；ep/ss/md 及其链接 → 番剧。
 * 保留 bvidFromInput 的行为不变（BV 号大小写规则、链接内提取）。
 * @returns {{kind:'video'|'ep'|'season', id:string, type:'bvid'|'aid'|'ep'|'ss'|'md'|'unknown'}}
 */
export function parseBiliInput(input) {
  const s = String(input ?? '').trim()
  const bvid = bvidFromInput(s)
  if (bvid) return { kind: 'video', id: bvid, type: 'bvid' }
  let m = /(?:^|[/?&#=])(ep|ss|md)(\d+)/i.exec(s)
  let type = m ? m[1].toLowerCase() : ''
  let id = m ? m[2] : ''
  if (!m) {
    // 也接受 ?ep_id= / ?season_id= / ?media_id= 这类查询参数
    m = /[?&#](ep|season|media)_id=(\d+)/i.exec(s)
    if (m) {
      const key = m[1].toLowerCase()
      type = key === 'ep' ? 'ep' : key === 'media' ? 'md' : 'ss'
      id = m[2]
    }
  }
  if (type && id) return { kind: type === 'ep' ? 'ep' : 'season', id, type }
  if (/^\d+$/.test(s)) return { kind: 'video', id: s, type: 'aid' }
  return { kind: 'video', id: s, type: 'unknown' }
}

/** 毫秒 → 秒（四舍五入）。episodes[].duration 是毫秒，view.duration 是秒。 */
export function episodeDurationSeconds(ms) {
  const n = Number(ms)
  return n > 0 ? Math.round(n / 1000) : 0
}

/**
 * 试看判定（纯函数，便于离线单测）：
 * `streamMs` 是平台实际给的流时长（durl[].length 之和，毫秒），`episodeMs` 是元数据里该集
 * 的完整时长（毫秒）。相差超过 5% 就是试看；元数据缺失时用「会员/付费」标记兜底。
 * @returns {{trial:boolean, trialSeconds:number, fullSeconds:number}}
 */
export function computePgcTrial(streamMs, episodeMs, badge) {
  const stream = Number(streamMs) || 0
  const full = Number(episodeMs) || 0
  const fullSeconds = episodeDurationSeconds(full)
  if (stream <= 0) return { trial: false, trialSeconds: 0, fullSeconds }
  const trialSeconds = Math.round(stream / 1000)
  const restricted = /会员|专享|付费/.test(String(badge ?? ''))
  if (full > 0) {
    // 容忍 5% 的编码/取整误差；明显更短才算试看。
    if (stream / full < 0.95) {
      return { trial: true, trialSeconds, fullSeconds: Math.max(fullSeconds, trialSeconds) }
    }
    return { trial: false, trialSeconds, fullSeconds }
  }
  if (restricted) return { trial: true, trialSeconds, fullSeconds: 0 }
  return { trial: false, trialSeconds, fullSeconds: 0 }
}

/** qn → 高度（下载文件名里的「-1080p」用；拿不到分轨时兜底）。 */
const QN_HEIGHT = { 6: 240, 16: 360, 32: 480, 64: 720, 74: 720, 80: 1080, 112: 1080, 116: 1080, 120: 2160, 125: 2160, 126: 2160, 127: 2160 }
export function qualityHeight(qn) {
  return QN_HEIGHT[Number(qn) || 0] || 0
}

/** 季信息（带缓存；season 5 分钟内复用，key 带登录态标识）。 */
async function resolvePgcSeason(ref, cookie, fresh) {
  const key = `pgc|season|${ref.type}|${ref.id}|${authTag(cookie)}`
  const hit = cacheGet(key)
  if (hit && fresh !== true) return hit
  const headers = cookie ? { Cookie: cookie } : {}
  let seasonId = Number(ref.id) || 0
  let data
  if (ref.type === 'md') {
    const review = await pgcJson(`${PGC_API.review}?media_id=${encodeURIComponent(ref.id)}`, headers)
    seasonId = Number(review?.media?.season_id) || 0
    if (!seasonId) throw pgcError(-404, '该番剧暂不可用')
    data = await pgcJson(`${PGC_API.season}?season_id=${seasonId}`, headers)
  } else if (ref.type === 'ep') {
    data = await pgcJson(`${PGC_API.season}?ep_id=${encodeURIComponent(ref.id)}`, headers)
  } else {
    data = await pgcJson(`${PGC_API.season}?season_id=${encodeURIComponent(ref.id)}`, headers)
  }
  const hasEpisodes = Array.isArray(data?.episodes) && data.episodes.length > 0
  const hasSections = Array.isArray(data?.section) && data.section.some((s) => Array.isArray(s?.episodes) && s.episodes.length > 0)
  if (!data || (!hasEpisodes && !hasSections)) {
    throw pgcError(-404, '该番剧暂无可播放集数')
  }
  cacheSet(key, data, 5 * 60_000)
  return data
}

/**
 * 官方「跳过片头片尾」的区间：season 里每集都带 skip: { op:{start,end}, ed:{start,end} }（秒）。
 * op = 片头（opening），ed = 片尾（ending）；都为 0 表示这集没有官方标记。
 */
function normalizeSkip(raw) {
  const sec = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) / 1000 : 0
  }
  const opS = sec(raw && raw.op && raw.op.start)
  const opE = sec(raw && raw.op && raw.op.end)
  const edS = sec(raw && raw.ed && raw.ed.start)
  const edE = sec(raw && raw.ed && raw.ed.end)
  if (!(opE > opS) && !(edE > edS)) return null
  return { op: { start: opS, end: opE }, ed: { start: edS, end: edE } }
}

/** 单条 PGC 剧集 → 与 view.pages 同构；index 是正片全局序号（从 0 开始）。 */
function mapPgcEpisode(e, index) {
  const title = String(e.title || '').trim()
  const longTitle = String(e.long_title || '').trim()
  // 番剧标题常是 "1"/"第1话"；电影/纪录片常是 "全片"。数字序号统一成「第N话」，
  // 有实际文字标题（如「全片」）就原样用，别把电影写成「第1话」。
  const epLabel =
    title && /^第.+[话集]$/.test(title) ? title : title && !/^\d+$/.test(title) ? title : `第${index + 1}话`
  return {
    page: index + 1,
    epId: Number(e.id) || 0,
    cid: Number(e.cid) || 0,
    title,
    longTitle,
    epLabel,
    part: [epLabel, longTitle].filter(Boolean).join(' '),
    aid: Number(e.aid) || 0,
    bvid: String(e.bvid || ''),
    skip: normalizeSkip(e.skip),
    duration: episodeDurationSeconds(e.duration),
    durationMs: Number(e.duration) || 0,
    badge: String(e.badge || ''),
    badgeText: String(e.badge_info?.text || e.badge || ''),
    pubTime: Number(e.pub_time) || 0,
  }
}

/** 把 season.episodes 映射成与 view.pages 同构的列表（含 epId / 毫秒时长）。 */
function mapPgcEpisodes(season) {
  const raw = (Array.isArray(season?.episodes) ? season.episodes : []).filter((e) => e && e.id && e.cid)
  return raw.map((e, i) => mapPgcEpisode(e, i))
}

/**
 * 把官方 `pgc/view/web/ep/page` 正片分组的 pages 整理成「正片列表 + 篇章」。
 *
 * 该接口的 pages[].episodes 同时混有已播正片和未播/回看的「预告」占位条目（badge=预告），
 * 直接展示会出现重复集号，因此这里按 badge 过滤。`pages_meta[].arc_title` 是 B 站维护的
 * 篇章名（如 风起天南/燕家堡之战）；没有 arc_title 的普通番剧不生成篇章，仍是一份正片列表。
 *
 * @returns {{episodes:Array, arcs:Array<{index:number,title:string,label:string,pageIndex:number,start:number,end:number,count:number}>}}
 */
export function mapPgcArcPages(section) {
  const rawPages = Array.isArray(section?.pages) ? section.pages : []
  const rawMeta = Array.isArray(section?.pages_meta) ? section.pages_meta : []
  const metas = (
    rawMeta.length
      ? rawMeta.slice()
      : rawPages.slice().map((p) => ({ page_index: p?.page_index, title: '', arc_title: '' }))
  ).sort((a, b) => Number(a?.page_index) - Number(b?.page_index))
  const pageByIndex = new Map()
  for (const p of rawPages) {
    if (!p) continue
    pageByIndex.set(Number(p.page_index), p)
  }
  const hasArcs = metas.some((m) => String(m?.arc_title || '').trim())
  const episodes = []
  const arcs = []
  for (const meta of metas) {
    const page = pageByIndex.get(Number(meta?.page_index))
    if (!page) continue
    const raw = (Array.isArray(page.episodes) ? page.episodes : []).filter(
      (e) => e && e.id && e.cid && String(e.badge || '').trim() !== '预告',
    )
    const start = episodes.length + 1
    for (const e of raw) episodes.push(mapPgcEpisode(e, episodes.length))
    const end = episodes.length
    if (end < start || !hasArcs) continue
    const title = String(meta.arc_title || meta.title || `篇章${arcs.length + 1}`).trim()
    arcs.push({
      index: arcs.length,
      title,
      label: String(meta.title || meta.arc_title || title).trim(),
      pageIndex: Number(meta.page_index) || 0,
      start,
      end,
      count: end - start + 1,
    })
  }
  return { episodes, arcs }
}

/**
 * 取整季正片的篇章 + 干净剧集列表（官方 ep/page，两段请求：先拿 pages_meta，再补齐缺的页）。
 * 失败时返回 null，由调用方回落到 season.episodes。
 */
async function resolvePgcArcs(seasonId, cookie) {
  const sid = Number(seasonId) || 0
  if (!sid) return null
  const key = `pgc|arcs|${sid}|${authTag(cookie)}`
  const hit = cacheGet(key)
  if (hit) return hit
  const headers = cookie ? { Cookie: cookie } : {}
  const first = await pgcJson(`${PGC_API.epPage}?season_id=${encodeURIComponent(sid)}`, headers)
  const locator = first?.locator || {}
  const sections = Array.isArray(first?.sections) ? first.sections : []
  const main =
    sections.find((s) => s && Number(s.section_id) === Number(locator.section_id)) ||
    sections.find((s) => s && Array.isArray(s.pages_meta) && s.pages_meta.length > 0) ||
    sections[0]
  if (!main || !Array.isArray(main.pages_meta) || !main.pages_meta.length) return null
  const pageMap = new Map()
  for (const p of Array.isArray(main.pages) ? main.pages : []) {
    if (p) pageMap.set(Number(p.page_index), p)
  }
  const missing = main.pages_meta
    .map((m) => Number(m?.page_index))
    .filter((n) => Number.isFinite(n) && !pageMap.has(n))
  if (missing.length) {
    const more = await pgcJson(
      `${PGC_API.epPage}?season_id=${encodeURIComponent(sid)}&section_id=${encodeURIComponent(main.section_id)}` +
        `&page_index=${missing.join(',')}`,
      headers,
    )
    const section = (Array.isArray(more?.sections) ? more.sections : []).find(
      (s) => s && Number(s.section_id) === Number(main.section_id),
    )
    for (const p of Array.isArray(section?.pages) ? section.pages : []) {
      if (p) pageMap.set(Number(p.page_index), p)
    }
  }
  // 缺页时不拿半份正片糊弄：直接返回 null 让上层沿用 season.episodes 的完整列表。
  if (main.pages_meta.some((m) => !pageMap.has(Number(m?.page_index)))) return null
  const mapped = mapPgcArcPages({
    section_id: main.section_id,
    page_mode: main.page_mode,
    pages_meta: main.pages_meta,
    pages: Array.from(pageMap.values()),
  })
  if (!mapped.episodes.length) return null
  cacheSet(key, mapped, 5 * 60_000)
  return mapped
}

/** 平台分组标题有时只叫「其他/花絮」，看不出是预告；统一成更明确的人话。 */
function sectionDisplayTitle(title) {
  const t = String(title || '预告').trim()
  return /^(其他|花絮|PV|预告|预告片)$/.test(t) ? '预告/花絮' : t
}

/**
 * 把 season.section（特别花絮/预告/UP论道/虚天战纪/…）映射成可单独点播的分组列表。
 * 普通分组是 ep（有 id+cid，走 PGC 播放）；「UP论道」这类 type=5 的条目只有 BV 链接、
 * cid=0，标记 external=true 并把 bvid 交给前端按普通 BV 播放。
 */
export function mapPgcSections(season) {
  const groups = Array.isArray(season?.section) ? season.section : []
  return groups
    .map((g, gi) => {
      const rawTitle = String(g?.title || '预告').trim()
      const title = sectionDisplayTitle(rawTitle)
      const raw = (Array.isArray(g?.episodes) ? g.episodes : []).filter((e) => {
        if (!e) return false
        if (Number(e.id) > 0 && Number(e.cid) > 0) return true
        // UP论道等外链分组：没有 ep/cid，只有 BV / AV 链接。
        if (Number(e.cid) > 0) return false
        return !!(
          String(e.bvid || '').trim() ||
          bvidFromInput(String(e.link || '')) ||
          Number(e.aid) > 0 ||
          /\/av(\d+)/i.test(String(e.link || ''))
        )
      })
      const episodes = raw
        .map((e, i) => {
          const epTitle = String(e.title || '').trim()
          const longTitle = String(e.long_title || '').trim()
          const external = !(Number(e.id) > 0 && Number(e.cid) > 0)
          const link = String(e.link || '')
          const bvid = String(e.bvid || '').trim() || bvidFromInput(link)
          const aid =
            Number(e.aid) > 0
              ? Number(e.aid)
              : Number((/\/av(\d+)/i.exec(link) || [])[1]) || 0
          if (external && !bvid && !aid) return null
          const epLabel = epTitle || `预告${i + 1}`
          return {
            page: 0, // 花絮/预告不参与「第N话」正片序号与自动续播
            epId: external ? 0 : Number(e.id) || 0,
            cid: external ? 0 : Number(e.cid) || 0,
            title: epTitle,
            longTitle,
            epLabel,
            part: [epLabel, longTitle].filter(Boolean).join(' '),
            aid,
            bvid,
            external, // true = UP论道等 BV/AV 外链条目（按普通视频播放）
            skip: normalizeSkip(e.skip),
            duration: episodeDurationSeconds(e.duration),
            durationMs: Number(e.duration) || 0,
            badge: String(e.badge || ''),
            badgeText: String(e.badge_info?.text || e.badge || ''),
            pubTime: Number(e.pub_time) || 0,
            section: true,
            sectionTitle: title,
            sectionType: Number(g?.type) || 0,
            sectionIndex: gi,
          }
        })
        .filter(Boolean)
      return { title, rawTitle, type: Number(g?.type) || 0, episodes }
    })
    .filter((g) => g.episodes.length > 0)
}

/**
 * 解析季/集元数据。`input` 可以是 ep/ss/md 字符串、链接，或 {kind,id,type}。
 * @returns {Promise<{ok:boolean, error?:string, pgc?:boolean, seasonId?:number, mediaId?:number,
 *   seasonType?:number, title?:string, cover?:string, episodes?:Array, sections?:Array, requestedEpId?:number}>}
 */
export async function resolvePgc(input, cookie, options = {}) {
  let ref
  if (typeof input === 'string') {
    ref = parseBiliInput(input)
  } else if (input && typeof input === 'object') {
    ref = {
      kind: input.kind || 'ep',
      type: input.type || (input.kind === 'ep' ? 'ep' : 'ss'),
      id: String(input.id ?? input.seasonId ?? input.epId ?? ''),
    }
  }
  if (!ref || !ref.id || ref.type === 'bvid' || ref.type === 'aid' || ref.type === 'unknown') {
    return { ok: false, error: '未能识别出番剧 ep / ss / md 号' }
  }
  if (!/^\d+$/.test(ref.id)) return { ok: false, error: '番剧编号无效' }
  try {
    const season = await resolvePgcSeason(ref, cookie, options.fresh === true)
    const sections = mapPgcSections(season)
    let episodes = mapPgcEpisodes(season)
    let arcs = []
    // 官方篇章 + 干净正片（season.episodes 在长番里会混入「预告」占位，不能直接当正片）。
    // ep/page 失败不影响播放：回落到 season.episodes，仅过滤掉明确的预告占位。
    try {
      const arcData = await resolvePgcArcs(Number(season.season_id) || 0, cookie)
      if (arcData && Array.isArray(arcData.episodes) && arcData.episodes.length) {
        episodes = arcData.episodes
        arcs = Array.isArray(arcData.arcs) ? arcData.arcs : []
      } else {
        const real = (Array.isArray(season.episodes) ? season.episodes : []).filter(
          (e) => e && String(e.badge || '').trim() !== '预告',
        )
        if (real.length) episodes = mapPgcEpisodes({ ...season, episodes: real })
      }
    } catch {
      const real = (Array.isArray(season.episodes) ? season.episodes : []).filter(
        (e) => e && String(e.badge || '').trim() !== '预告',
      )
      if (real.length) episodes = mapPgcEpisodes({ ...season, episodes: real })
    }
    if (!episodes.length && !sections.length) return { ok: false, error: '该番剧暂无可播放集数' }
    const requested = ref.type === 'ep' ? Number(ref.id) : 0
    const sectionEps = sections.reduce((all, g) => all.concat(g.episodes), [])
    const requestedFound =
      requested > 0 && (episodes.some((e) => e.epId === requested) || sectionEps.some((e) => e.epId === requested))
    const requestedEpId = requestedFound ? requested : 0
    // 登录账号在这部番剧里的观看进度（season.user_status.progress：上次看的集 + 集内时间秒）。
    // 未登录时 user_status 里没有 progress → null。
    const rawProgress = season.user_status && season.user_status.progress
    const accountProgress =
      rawProgress && Number(rawProgress.last_ep_id) > 0
        ? {
            epId: Number(rawProgress.last_ep_id) || 0,
            index: Number(rawProgress.last_ep_index) || 0,
            time: Math.max(0, Number(rawProgress.last_time) || 0),
          }
        : null
    return {
      ok: true,
      pgc: true,
      bvid: '',
      seasonId: Number(season.season_id) || 0,
      mediaId: Number(season.media_id) || 0,
      seasonType: Number(season.type || season.show_season_type) || 0,
      title: String(season.title || ''),
      cover: String(season.cover || season.square_cover || ''),
      total: Number(season.total) || episodes.length,
      newEpDesc: String(season.new_ep?.desc || ''),
      status: Number(season.status) || 0,
      episodes,
      sections,
      arcs,
      requestedEpId,
      accountProgress,
    }
  } catch (e) {
    return { ok: false, error: friendlyError(e), code: e && e.code }
  }
}

function pgcPlayUrl(epId, cid, qn, fnval) {
  return (
    `${PGC_API.playurl}?ep_id=${encodeURIComponent(epId)}&cid=${encodeURIComponent(cid)}` +
    `&qn=${qn}&fnval=${fnval}&fnver=0&fourk=1&platform=html5&high_quality=1`
  )
}

/** PGC DASH 分轨（带登录 Cookie；缓存 key 带登录态标识）。 */
async function resolvePgcDash(epId, cid, cookie, qn) {
  const key = `pgc|dash|${epId}|${cid}|${qn}|${authTag(cookie)}`
  const hit = cacheGet(key)
  if (hit) return hit
  const stale = stalePlayLive(key)
  if (stale) {
    refreshPlayInBackground(key, () => fetchPgcDash(key, epId, cid, cookie, qn))
    return stale.value
  }
  return fetchPgcDash(key, epId, cid, cookie, qn)
}

async function fetchPgcDash(key, epId, cid, cookie, qn) {
  const headers = cookie ? { Cookie: cookie } : {}
  const qns = Array.from(new Set([Number(qn) || DASH_QN[0], ...DASH_QN])).filter(Number.isFinite)
  let lastErr = null
  for (const q of qns) {
    try {
      const data = await pgcJson(pgcPlayUrl(epId, cid, q, FNVAL_DASH), headers)
      const dash = normalizeDash(data && data.dash)
      if (dash && dash.video.length > 0 && dash.audio.length > 0) {
        const result = {
          ok: true,
          mode: 'dash',
          quality: Number(data.quality) || q,
          supportFormats: Array.isArray(data?.support_formats) ? data.support_formats : [],
          dash,
          trial: false,
        }
        cacheSet(key, result, 90_000)
        stalePlaySet(key, result)
        return result
      }
      // code=0 但没有 dash：会员集无大会员（只有试看 durl）就是这种形态，换 qn 也不会
      // 变出分轨，直接结束，别把一个「没有 dash」放大成 3 次接口请求。
      lastErr = new Error('该集当前无 DASH 分轨（可能只有单文件/试看）')
      break
    } catch (e) {
      lastErr = e
    }
  }
  const result = {
    ok: false,
    mode: 'dash',
    error: friendlyError(lastErr || new Error('no pgc dash source')),
    code: lastErr && lastErr.code,
  }
  // 有仍有效的成功 stale 时不要用短 TTL 的失败结果盖掉它（否则下一步 Range 会拿到失败）
  if (!stalePlayLive(key)) cacheSet(key, result, 15_000)
  return result
}

/**
 * PGC 单文件 / 试看源（fnval=1）：会员集在无大会员时只会给这一段。
 * 试看判定用 durl[].length（毫秒）合计 vs 元数据时长，不依赖错误码。
 */
async function resolvePgcDurl(epId, cid, cookie, qn, epMeta) {
  // 试看判定依赖「该集元数据时长 + 会员标记」：media 路由只代理片段、不带 epMeta，
  // 不能让它把 trial=false 的 DURL 结果缓存给 /play 或下载复用（否则试看被静默当正片）。
  // 所以把元数据指纹也放进缓存键；没有元数据的那条只服务纯代理。
  const metaTag = epMeta ? `${Number(epMeta.durationMs) || 0}|${String(epMeta.badge || '')}` : 'noep'
  const key = `pgc|durl|${epId}|${cid}|${qn}|${authTag(cookie)}|${metaTag}`
  const hit = cacheGet(key)
  if (hit) return hit
  const stale = stalePlayLive(key)
  if (stale) {
    refreshPlayInBackground(key, () => fetchPgcDurl(key, epId, cid, cookie, qn, epMeta))
    return stale.value
  }
  return fetchPgcDurl(key, epId, cid, cookie, qn, epMeta)
}

async function fetchPgcDurl(key, epId, cid, cookie, qn, epMeta) {
  const headers = cookie ? { Cookie: cookie } : {}
  const qns = Array.from(new Set([Number(qn) || DASH_QN[0], 80, 64, 32, 16])).filter(Number.isFinite)
  let lastErr = null
  for (const q of qns) {
    try {
      const data = await pgcJson(pgcPlayUrl(epId, cid, q, 1), headers)
      const durl = (Array.isArray(data?.durl) ? data.durl : []).filter((x) => x && x.url)
      if (!durl.length) {
        lastErr = new Error('该集没有可用的播放地址')
        continue
      }
      const streamMs = durl.reduce((sum, x) => sum + (Number(x.length) || 0), 0)
      const trialInfo = computePgcTrial(streamMs, epMeta && epMeta.durationMs, epMeta && epMeta.badge)
      const result = {
        ok: true,
        mode: 'durl',
        quality: Number(data.quality) || q,
        format: String(data.format || 'mp4'),
        durlUrl: durl[0].url,
        durlLengthMs: streamMs,
        ...trialInfo,
      }
      // 试看结果短缓存：用户开完会员立刻重试时不该等 90 秒；而且 key 本身也带登录态。
      cacheSet(key, result, trialInfo.trial ? 30_000 : 60_000)
      stalePlaySet(key, result)
      return result
    } catch (e) {
      lastErr = e
    }
  }
  const result = {
    ok: false,
    mode: 'durl',
    error: friendlyError(lastErr || new Error('no pgc durl source')),
    code: lastErr && lastErr.code,
  }
  if (!stalePlayLive(key)) cacheSet(key, result, 15_000)
  return result
}

/**
 * 取一集的播放源：优先 DASH，只有拿不到 DASH 时才用 durl（单文件/试看）。
 * @returns {Promise<object>} dash 结果含 dash/quality；durl 结果含 durlUrl/trial/trialSeconds。
 */
export async function resolvePgcPlay(epId, cid, cookie, qn, epMeta) {
  const dash = await resolvePgcDash(epId, cid, cookie, qn)
  if (dash.ok) return dash
  const durl = await resolvePgcDurl(epId, cid, cookie, qn, epMeta)
  if (durl.ok) return durl
  // 两个都失败：优先返回带明确业务码（会员/地区/付费）的那条。
  const pick = durl.code !== undefined && durl.code !== null ? durl : dash
  return { ok: false, error: pick.error || '该集暂不可用', code: pick.code }
}

/** 按 ep 解析一集并组装成与 resolveBvidHd 同构的播放结果（供 /play、/media、下载共用）。 */
export async function resolvePgcHd(input, cookie, qn, pid, options = {}) {
  let meta = await resolvePgc(input, cookie)
  if (!meta.ok) return meta
  // 季入口（ss/md，没有指定具体某一集）且已登录：季信息里带着账号观看进度，但缓存 5 分钟，
  // 刚看完一集再切回来时进度会过期 → 重拉一次季信息拿最新进度（仅季入口，点选集走 ep 链接不受影响）。
  if (!meta.requestedEpId && cookie) {
    try {
      const freshMeta = await resolvePgc(input, cookie, { fresh: true })
      if (freshMeta && freshMeta.ok) meta = freshMeta
    } catch {
      /* 拉不到最新的就沿用缓存里的进度 */
    }
  }
  const pages = meta.episodes
  const sections = meta.sections || []
  let ep = null
  if (meta.requestedEpId) {
    ep = pages.find((p) => p.epId === meta.requestedEpId) || null
    if (!ep) {
      // 预告/花絮/PV 等 section 里的 ep 也能直接播（用户可能粘贴它们的 ep 链接）。
      for (const group of sections) {
        const hit = (group.episodes || []).find((p) => p.epId === meta.requestedEpId)
        if (hit) {
          ep = hit
          break
        }
      }
    }
  }
  let resumedFromAccount = false
  if (!ep) {
    // 季入口：登录账号在这部番剧有观看记录 → 从上次看到的那一集继续（对齐 B 站「继续观看」）。
    // 明确点选集 / 上一集 / 下一集 走的都是 ep 链接，在 requestedEpId 分支已选好，不会到这里。
    const acc = meta.accountProgress
    if (acc && acc.epId) {
      let lastEp = pages.find((p) => p.epId === acc.epId) || null
      if (!lastEp) {
        // 观看记录也可能是预告 / 花絮 / PV（例如「还没有正片、只有前瞻 PV」的季，如 ep8037459）。
        // 这类季的 pages 是空的，之前只在 pages 里找就会漏掉 → 只能回落到第一个 PV 从 0 播。
        for (const group of sections) {
          const hit = (group.episodes || []).find((p) => p && p.epId === acc.epId)
          if (hit) {
            lastEp = hit
            break
          }
        }
      }
      if (lastEp) {
        ep = lastEp
        resumedFromAccount = true
      }
    }
  }
  if (!ep) {
    const n = Math.floor(Number(pid) || 1)
    ep = pages[Math.min(Math.max(n, 1), pages.length) - 1]
  }
  // 季链接（ss/md）还没正片、但有 PV/花絮时，和 B 站网页一样先播第一个预告/PV，
  // 而不是报错后让连播跳到列表里的随机一支。
  var sectionFallback = false
  if (!ep && !meta.requestedEpId) {
    const sectionEps = sections.reduce((all, g) => all.concat(Array.isArray(g.episodes) ? g.episodes : []), [])
    const first = sectionEps.find((p) => p && p.cid)
    if (first) {
      ep = first
      sectionFallback = true
    }
  }
  if (!ep) {
    const reason = meta.newEpDesc || '敬请期待'
    return {
      ok: false,
      error: '该番剧暂无可播放正片（' + reason + '）',
      meta: { ok: false, pgc: true, title: meta.title, cover: meta.cover, sections: meta.sections || [] },
    }
  }

  const requestedQn = Number(qn) || DASH_QN[0]
  const forceSingle = options && options.forceSingle === true
  const play = forceSingle
    ? await resolvePgcDurl(ep.epId, ep.cid, cookie, requestedQn, ep)
    : await resolvePgcPlay(ep.epId, ep.cid, cookie, requestedQn, ep)

  const isSection = ep.section === true
  const common = {
    ok: true,
    pgc: true,
    bvid: '',
    aid: Number(ep.aid) || 0,
    seasonId: meta.seasonId,
    mediaId: meta.mediaId,
    seasonType: meta.seasonType,
    epId: ep.epId,
    cid: ep.cid,
    // 花絮/预告没有「第N话」序号：pid=0，前端据此不高亮正片选集、也不自动续播。
    pid: isSection ? 0 : ep.page,
    epIndex: isSection ? 0 : ep.page,
    epTitle: isSection ? [ep.sectionTitle, ep.part].filter(Boolean).join(' · ') : ep.part,
    epLabel: ep.epLabel,
    longTitle: ep.longTitle,
    section: isSection,
    sectionTitle: isSection ? ep.sectionTitle || '' : '',
    sectionFallback,
    // 宿主按「账号观看进度」选回了上次看的集：客户端可用 resumeTime 续播到那一集内的秒数
    accountResume: resumedFromAccount,
    resumeTime: resumedFromAccount && meta.accountProgress ? Number(meta.accountProgress.time) || 0 : 0,
    // 官方片头/片尾标记（秒），没有就 null → 客户端回退到手动设置秒数
    skip: ep.skip || null,
    title: meta.title,
    pic: meta.cover,
    pages,
    sections,
    arcs: Array.isArray(meta.arcs) ? meta.arcs : [],
    owner: '',
    tname: '番剧',
  }
  if (!play.ok) {
    return { ok: false, error: play.error || '该集暂不可用', meta: { ...common, ok: false } }
  }

  const trialReasonOf = () =>
    /会员|专享/.test(String(ep.badgeText || '')) ? '需要大会员' : '仅提供试看片段'

  // 单文件（会员试看 / 该集只有 durl）
  if (play.mode === 'durl') {
    const trial = play.trial === true
    return {
      ...common,
      hd: false,
      fallback: trial || forceSingle ? '' : '该集只有单文件来源，已用单文件播放',
      duration: trial ? play.trialSeconds : ep.duration || play.trialSeconds || 0,
      fullDuration: trial ? play.fullSeconds || ep.duration : ep.duration || play.trialSeconds || 0,
      trial,
      trialSeconds: play.trialSeconds || 0,
      trialReason: trial ? trialReasonOf() : '',
      quality: play.quality,
      height: qualityHeight(play.quality),
      format: play.format || 'mp4',
      src: `/dsh-bili/media?ep=${ep.epId}&cid=${ep.cid}`,
    }
  }

  const dashDuration = Number(play.dash.duration) || 0
  const dashTrial = computePgcTrial(Math.round(dashDuration * 1000), ep.durationMs, ep.badge)
  const trial = dashTrial.trial === true
  const base = `/dsh-bili/media?ep=${ep.epId}&cid=${ep.cid}`
  const videoTracks = play.dash.video.map((t, index) => ({
    index,
    id: t.id,
    height: t.height,
    width: t.width,
    codecs: t.codecs,
    mimeType: t.mimeType,
    frameRate: t.frameRate,
    bandwidth: t.bandwidth,
    media: `${base}&kind=video&idx=${index}&qn=${requestedQn}`,
  }))
  const audioTracks = play.dash.audio.map((t, index) => ({
    index,
    id: t.id,
    codecs: t.codecs,
    mimeType: t.mimeType,
    bandwidth: t.bandwidth,
    media: `${base}&kind=audio&idx=${index}&qn=${requestedQn}`,
  }))
  const byHeightDesc = videoTracks.slice().sort((a, b) => (b.height || 0) - (a.height || 0))
  const chosen = (videoTracks.find((t) => t.height <= 1080) || byHeightDesc[0]) || null
  return {
    ...common,
    hd: true,
    duration: trial ? dashTrial.trialSeconds : ep.duration || dashDuration || 0,
    fullDuration: trial ? dashTrial.fullSeconds || ep.duration : ep.duration || dashDuration || 0,
    trial,
    trialSeconds: dashTrial.trialSeconds || 0,
    trialReason: trial ? trialReasonOf() : '',
    quality: chosen ? chosen.id : play.quality,
    height: chosen ? chosen.height : 0,
    codecs: chosen ? chosen.codecs : '',
    format: 'dash',
    qn: requestedQn,
    src: base,
    videoTracks,
    audioTracks,
    dash: {
      duration: trial ? dashTrial.trialSeconds : ep.duration || dashDuration || 0,
      defaultVideoIndex: chosen ? chosen.index : videoTracks.length ? videoTracks[0].index : 0,
      defaultAudioIndex: audioTracks.length ? audioTracks[0].index : 0,
    },
    supportFormats: play.supportFormats,
  }
}

/** 带 Range 代理一条 PGC DASH 分轨；baseUrl → backupUrl 逐个试。 */
export async function openPgcMedia(epId, cid, kind, idx, range, cookie, qn) {
  const play = await resolvePgcPlay(epId, cid, cookie, Number(qn) || DASH_QN[0])
  if (!play.ok) return { error: play.error || 'no pgc source' }
  if (play.mode !== 'dash') return { error: '该内容只有单文件来源，无法按分轨代理' }
  const list = play.dash && play.dash[kind]
  const track = list && list[Number(idx)]
  if (!track) return { error: `dash ${kind}[${Number(idx)}] 不存在` }
  const urls = [track.baseUrl].concat(track.backupUrl || [])
  let lastErr = null
  for (const u of urls) {
    try {
      const stream = await requestStream(u, range, 0)
      if (stream && !stream.error && stream.status >= 200 && stream.status < 300) return stream
      if (stream && stream.stream) {
        try {
          stream.stream.destroy()
        } catch {
          /* ignore */
        }
      }
      lastErr = stream && stream.error ? stream.error : new Error(`http ${stream && stream.status}`)
    } catch (e) {
      lastErr = e
    }
  }
  return { error: 'DASH 分轨所有地址都不通：' + (lastErr ? lastErr.message : '') }
}

/**
 * 取 PGC DASH 分轨的候选直链（baseUrl + backupUrl，去重、保持优先级），供宿主的多连接
 * 并行 Range 拉流（lib/rangestream.js）使用。不发起媒体请求。
 */
export async function resolvePgcDashUrls(epId, cid, kind, idx, cookie, qn) {
  const play = await resolvePgcPlay(epId, cid, cookie, Number(qn) || DASH_QN[0])
  if (!play.ok) return { error: play.error || 'no pgc source' }
  if (play.mode !== 'dash') return { error: '该内容只有单文件来源，无法按分轨拉取' }
  const list = play.dash && play.dash[kind]
  const track = list && list[Number(idx)]
  if (!track) return { error: `dash ${kind}[${Number(idx)}] 不存在` }
  const urls = Array.from(new Set([track.baseUrl].concat(track.backupUrl || []).filter(Boolean)))
  if (!urls.length) return { error: '分轨没有可用地址' }
  return { urls }
}

/** 带 Range 代理 PGC 单文件/试看片段（fnval=1 的 durl）。 */
export async function openPgcSingle(epId, cid, range, cookie, qn) {
  const play = await resolvePgcDurl(epId, cid, cookie, Number(qn) || DASH_QN[0])
  if (!play.ok) return { error: play.error || 'no pgc single source' }
  return requestStream(play.durlUrl, range, 0)
}

/** 热门/排行榜最近一次成功结果（失败回退用）。 */
const queueCache = new Map()

/**
 * 播放队列：source=popular(热门) | ranking(全站排行榜)
 * | danceup(宅舞区：专挑完整舞蹈投稿) | feed(首页推荐，需登录)。
 */
export async function fetchQueue(source, count, cookie, order) {
  const n = Math.min(Math.max(parseInt(count, 10) || 12, 1), 30)
  if (source === 'feed') {
    return fetchFeed(n, cookie)
  }
  if (source === 'danceup') {
    return fetchDanceUp(n, cookie, order)
  }
  let pick = 'popular'
  let url = `${API.popular}?ps=${n}&pn=1`
  if (source === 'ranking') {
    pick = 'ranking'
    url = `${API.ranking}?rid=0&type=all`
  }
  const cacheKey = pick + '|' + n
  try {
    const data = await apiJson(url)
    const list = Array.isArray(data?.list) ? data.list : []
    const out = []
    for (const it of list.slice(0, n)) {
      out.push({
        bvid: it.bvid || '',
        aid: it.aid,
        title: it.title || '',
        tname: it.tname || '',
        duration: it.duration || 0,
        pic: it.pic || '',
        owner: it.owner?.name || '',
      })
    }
    const result = { source: pick, list: out }
    if (out.length) {
      queueCache.set(cacheKey, { at: Date.now(), value: result })
      if (queueCache.size > 32) {
        const now = Date.now()
        for (const [k, v] of queueCache) if (now - v.at > 10 * 60 * 1000) queueCache.delete(k)
      }
    }
    return result
  } catch (error) {
    // 瞬时风控（-352/-412 等）可能把重试也打掉：回退到最近一次成功结果，别把列表清空。
    const hit = queueCache.get(cacheKey)
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.value
    throw error
  }
}

/** 封面 http → https（dsh-app 是 secure context，混合内容会被拦）。 */
function pgcCover(url) {
  return String(url || '').replace(/^http:\/\//i, 'https://')
}

/**
 * 从「看到第181话 / 更新至第204话」里取集号；全片/无编号返回 0。
 * 纯函数，供离线测试与客户端/宿主共用。
 */
export function parsePgcEpisodeNumber(text) {
  const m = String(text || '').match(/(\d+)\s*[话集]/)
  return m ? Number(m[1]) || 0 : 0
}

export function mapPgcFollowItem(it, followType) {
  const progress = String(it?.progress || '').trim()
  const newEp = it?.new_ep || {}
  const p = parsePgcEpisodeNumber(progress)
  return {
    kind: 'pgc',
    seasonId: Number(it?.season_id) || 0,
    title: String(it?.title || ''),
    cover: pgcCover(it?.cover),
    subtitle: progress,
    updateText: String(newEp.index_show || ''),
    // 正在追默认按「看到第N话」续看；没有进度就第 1 集。
    pid: p || 1,
    epId: 0,
    badge: String(it?.badge || ''),
    seasonType: followType === 2 ? 2 : 1,
    followType,
  }
}

export function mapPgcIndexItem(it, mode) {
  const indexShow = String(it?.index_show || '')
  const p = parsePgcEpisodeNumber(indexShow)
  const extras = []
  if (it?.order) extras.push(String(it.order))
  if (it?.score) extras.push('评分 ' + String(it.score))
  return {
    kind: 'pgc',
    seasonId: Number(it?.season_id) || 0,
    title: String(it?.title || ''),
    cover: pgcCover(it?.cover),
    subtitle: indexShow,
    updateText: indexShow,
    // 最近更新直接播平台显示的「第N话」；索引模式从第 1 集开始。
    pid: mode === 'update' ? p || 1 : 1,
    epId: 0,
    badge: String(it?.badge || ''),
    orderText: extras.join(' · '),
    score: String(it?.score || ''),
    seasonType: Number(it?.season_type) || 0,
  }
}

/**
 * 列表页「番剧」来源：
 *   mode=follow 正在追（需要登录 + vmid，type 1 番剧 / 2 影视）
 *   mode=update 最近更新（season 索引 order=2）
 *   mode=index  索引（season 索引 + 排序）
 * 返回统一列表项（kind:'pgc'），客户端复用现有队列渲染与 ss/ep 播放。
 */
export async function fetchPgcList(options = {}) {
  const mode = options.mode === 'follow' || options.mode === 'update' ? options.mode : 'index'
  const page = Math.max(1, parseInt(options.page, 10) || 1)
  const count = Math.min(Math.max(parseInt(options.count, 10) || 12, 1), 20)
  const cookie = String(options.cookie || '')
  const mid = Number(options.mid) || 0
  const seasonType = [1, 2, 3, 4, 5].includes(Number(options.seasonType)) ? Number(options.seasonType) : 1
  const requestedOrder = [0, 1, 2, 3].includes(Number(options.order)) ? Number(options.order) : 0
  const order = mode === 'update' ? 2 : requestedOrder
  const followType = Number(options.followType) === 2 ? 2 : 1

  if (mode === 'follow' && (!cookie || !mid)) {
    return { ok: true, mode, needAuth: true, page, hasMore: false, total: 0, list: [] }
  }
  const key = `pgc|list|${mode}|${mid}|${followType}|${seasonType}|${order}|${page}|${count}`
  const hit = cacheGet(key)
  if (hit) return hit

  if (mode === 'follow') {
    const url =
      `${API.pgcFollow}?type=${followType}&follow_status=0&pn=${page}&ps=${count}` +
      `&vmid=${encodeURIComponent(String(mid))}`
    const data = await apiJson(url, { Cookie: cookie })
    const raw = Array.isArray(data?.list) ? data.list : []
    const total = Number(data?.total) || 0
    const result = {
      ok: true,
      mode,
      followType,
      page,
      total,
      hasMore: total > page * count,
      list: raw.map((it) => mapPgcFollowItem(it, followType)),
    }
    cacheSet(key, result, 60_000)
    return result
  }

  const url =
    `${API.pgcIndex}?season_type=${seasonType}&st=1&order=${order}&sort=0` +
    `&page=${page}&pagesize=${count}&type=1`
  const data = await apiJson(url)
  const raw = Array.isArray(data?.list) ? data.list : []
  const hasMore = typeof data?.has_next === 'boolean' ? data.has_next : raw.length >= count
  const result = {
    ok: true,
    mode,
    seasonType,
    order,
    page,
    total: Number(data?.total) || 0,
    hasMore,
    list: raw.map((it) => mapPgcIndexItem(it, mode)),
  }
  cacheSet(key, result, 5 * 60_000)
  return result
}


//
// 用户反馈：舞蹈区综合榜常混入官方/游戏 PV、十几秒切片，不是「专门跳舞的 UP主 的
// 完整一段舞」。B 站没有公开的「舞蹈 UP主排行榜」接口，UP主 space 接口匿名又被风控
// （-352），所以这里用**视频搜索**（可匿名 + wbi 签名，实测 code=0）按关键词取高点击
// 结果，再做三件事贴近需求：
//   · 只保留时长 ≥ 45s（完整一段，排除短切片）；
//   · 每个作者最多 2 条（避免整屏同一人，保证“多个 UP主”）；
//   · 关键词覆盖 宅舞/翻跳/街舞/舞蹈，合并去重。
const DANCEUP_KEYWORDS = ['宅舞', '翻跳']
const DANCEUP_MIN_SECONDS = 45
const DANCEUP_MAX_SECONDS = 1200
const DANCEUP_PER_AUTHOR = 2
/** 排序选项，对齐 B 站搜索原版：综合排序/最多播放/最新发布/最多弹幕/最多收藏。 */
const DANCEUP_ORDERS = ['totalrank', 'click', 'pubdate', 'dm', 'stow']
/** 舞区相关的分区名（typename）：宅舞/街舞/明星舞蹈/舞蹈综合…都含「舞」；搞笑/篮球/MMD/日常 会被排除。 */
function isDanceTypename(name) {
  return String(name || '').indexOf('舞') >= 0
}
/** 短时缓存：搜索接口有风控（连续请求会回 HTML），同一来源 60s 内复用，刷新/轮播不会反复打。 */
const danceUpCache = { at: 0, n: 0, order: '', list: null }

/** 取 nav 的 wbi_img：匿名时 code=-101，但 data.wbi_img 仍在，不能用 apiJson（它会抛错）。 */
async function fetchWbiKeys(headers) {
  try {
    const info = await readWbiKeysStatus(headers)
    if (info && info.wbi_img && info.wbi_img.img_url && info.wbi_img.sub_url) return info.wbi_img
  } catch {
    /* ignore */
  }
  return null
}

/** 一次 nav 请求同时取 WBI 的 img/sub 和「当前是否真的登录」（匿名时 img 可能仍存在）。 */
async function readWbiKeysStatus(headers) {
  const res = await get('https://api.bilibili.com/x/web-interface/nav', headers)
  let parsed = null
  try {
    parsed = JSON.parse(res.body.toString('utf8'))
  } catch {
    return null
  }
  const d = parsed && parsed.data
  const img = d && d.wbi_img
  if (!img || !img.img_url || !img.sub_url) return null
  return { wbi_img: img, loggedIn: !!(d && d.isLogin === true) }
}

/** 搜索结果的 title 带 <em class="keyword"> 高亮标签和 HTML 实体，清洗成纯文本。 */
function stripSearchTitle(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 搜索返回时长形如 "3:46" / "1:02:03"，转秒；无法解析返回 0。 */
function searchDurationToSeconds(s) {
  const t = String(s || '').trim()
  if (/^\d+$/.test(t)) return Number(t)
  const parts = t.split(':').map((x) => Number(x))
  if (parts.some((x) => !isFinite(x))) return 0
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  return 0
}

/** 搜索被风控/失败时的兜底：用舞蹈区排行榜，按同一套「完整+舞区+作者去重」规则过滤。 */
async function appendDanceRegionFallback(out, seen, perAuthor, n) {
  let data
  try {
    data = await apiJson(`${API.ranking}?rid=129&type=all`)
  } catch {
    return
  }
  const list = Array.isArray(data && data.list) ? data.list : []
  for (const it of list) {
    if (out.length >= n) break
    if (!it || !it.bvid || seen.has(it.bvid)) continue
    if (!isDanceTypename(it.tname)) continue
    const sec = Number(it.duration) || 0
    if (sec > 0 && (sec < DANCEUP_MIN_SECONDS || sec > DANCEUP_MAX_SECONDS)) continue
    const author = it.owner?.name || ''
    const authorKey = author || 'mid:' + String(it.owner?.mid || '')
    const count = perAuthor.get(authorKey) || 0
    if (count >= DANCEUP_PER_AUTHOR) continue
    seen.add(it.bvid)
    perAuthor.set(authorKey, count + 1)
    out.push({
      bvid: it.bvid,
      aid: it.aid,
      title: it.title || '',
      tname: it.tname || '舞蹈',
      duration: sec,
      pic: it.pic || '',
      owner: author,
    })
  }
}

async function fetchDanceUp(n, cookie, order) {
  // 排序：对齐 B 站搜索（综合/最多播放/最新发布/最多弹幕/最多收藏），默认最新发布。
  const sortOrder = DANCEUP_ORDERS.indexOf(order) >= 0 ? order : 'pubdate'
  // 60s 内复用，避免刷新/轮播时把搜索接口打到风控。排序不同不共用缓存。
  if (
    danceUpCache.list &&
    danceUpCache.n === n &&
    danceUpCache.order === sortOrder &&
    Date.now() - danceUpCache.at < 60_000
  ) {
    return { source: 'danceup', list: danceUpCache.list.slice(0, n) }
  }
  const headers = cookie ? { Cookie: cookie } : {}
  const wbi = await fetchWbiKeys(headers)
  const out = []
  const seen = new Set()
  const perAuthor = new Map()
  for (let i = 0; i < DANCEUP_KEYWORDS.length && out.length < n; i += 1) {
    if (i > 0) await sleep(450) // 关键词之间留间隔，降低风控概率
    let data
    try {
      const signed = signWbi(
        { search_type: 'video', keyword: DANCEUP_KEYWORDS[i], order: sortOrder, page: 1 },
        wbi ? wbi.img_url : '',
        wbi ? wbi.sub_url : '',
      )
      data = await apiJson('https://api.bilibili.com/x/web-interface/search/type?' + signed.query, headers)
    } catch {
      continue // 某个关键词失败（含风控回 HTML）不影响其它关键词
    }
    const list = Array.isArray(data && data.result) ? data.result : []
    for (const it of list) {
      if (out.length >= n) break
      if (!it || !it.bvid || seen.has(it.bvid)) continue
      // 只要「跳舞」类分区，过滤掉搞笑/篮球/MMD/日常等噪声。
      if (!isDanceTypename(it.typename)) continue
      const sec = searchDurationToSeconds(it.duration)
      if (sec > 0 && (sec < DANCEUP_MIN_SECONDS || sec > DANCEUP_MAX_SECONDS)) continue
      const author = String(it.author || '')
      const authorKey = author || 'mid:' + String(it.mid || '')
      const count = perAuthor.get(authorKey) || 0
      if (count >= DANCEUP_PER_AUTHOR) continue
      seen.add(it.bvid)
      perAuthor.set(authorKey, count + 1)
      const pic = typeof it.pic === 'string' && it.pic ? (it.pic.charAt(0) === '/' ? 'https:' + it.pic : it.pic) : ''
      out.push({
        bvid: it.bvid,
        aid: it.aid,
        title: stripSearchTitle(it.title) || it.bvid,
        tname: it.typename || '舞蹈',
        duration: sec,
        pic,
        owner: author,
        mid: it.mid || 0,
      })
    }
  }
  // 搜索被风控/结果不足时，用舞蹈区排行榜补齐（仍然只取完整 + 舞区 + 每作者≤2）。
  if (out.length < n) await appendDanceRegionFallback(out, seen, perAuthor, n)
  if (out.length) {
    danceUpCache.at = Date.now()
    danceUpCache.n = n
    danceUpCache.order = sortOrder
    danceUpCache.list = out.slice()
  }
  return { source: 'danceup', list: out }
}

/**
 * 登录后的账号首页推荐（来源 source=feed）。
 *
 * 需要带 Cookie 请求 nav 拿 wbi_img，再用 wbi 签名请求首页推荐接口（data.item 列表）。
 * 未登录（无 cookie）时**不发起网络请求**，直接返回 needAuth，让面板提示"登录后可用"。
 * 接口结构以实际返回为准：把所有有 bvid 的条目规整成与热门/排行榜相同的队列项。
 */
export async function fetchFeed(count, cookie) {
  if (!cookie) return { source: 'feed', needAuth: true, list: [] }
  const n = Math.min(Math.max(parseInt(count, 10) || 12, 1), 30)
  const headers = { Cookie: cookie }
  // 拿当前 wbi_img（img_key/sub_key 会周期性轮换，现取现签最稳）。
  const nav = await apiJson('https://api.bilibili.com/x/web-interface/nav', headers)
  const wbi = nav && nav.wbi_img ? nav.wbi_img : {}
  const signed = signWbi(
    { ps: String(n), fresh_type: '4', fresh_idx: '1', brush: '0', homepage_ver: '1', y_num: '5' },
    wbi.img_url || '',
    wbi.sub_url || '',
  )
  const url = 'https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd?' + signed.query
  const data = await apiJson(url, headers)
  const list = Array.isArray(data?.item) ? data.item : []
  const out = []
  for (const it of list.slice(0, n)) {
    if (!it || !it.bvid) continue
    out.push({
      bvid: it.bvid,
      aid: it.aid,
      title: it.title || '',
      tname: it.tname || '',
      duration: it.duration || 0,
      pic: it.pic || '',
      owner: it.owner?.name || '',
    })
  }
  return { source: 'feed', list: out }
}

/** 常见字符转义，供注入行的 toInlineJson 用（与 video-skin 的 route.js 同语义）。 */
export function toInlineJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

export const ROUTE_PREFIX = '/dsh-bili'
