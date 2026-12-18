/**
 * dsh-bili-bg — 把本插件的播放进度回报给 B 站账号（观看历史 / 继续播放）。
 *
 * 走的是 Web 播放器自己的心跳接口：
 *   POST https://api.bilibili.com/x/click-interface/web/heartbeat
 * 需要登录 Cookie 里的 bili_jct 作为 csrf。
 *
 * 只在宿主侧发（Cookie 不出本机进程）；未登录直接 {ok:false,needLogin:true}。
 * 失败一律优雅返回，绝不影响播放。
 */
import https from 'node:https'
import http from 'node:http'
import { UA, REFERER } from './bili.js'
import { buildCookieHeader, getLoginStatus } from './auth.js'

export const HEARTBEAT_URL = 'https://api.bilibili.com/x/click-interface/web/heartbeat'

/** 从 Cookie 串里取某个字段的值（不打印、不外传）。 */
function cookieValue(cookie, name) {
  const parts = String(cookie || '').split(';')
  for (const p of parts) {
    const i = p.indexOf('=')
    if (i > 0 && p.slice(0, i).trim() === name) return p.slice(i + 1).trim()
  }
  return ''
}

function postForm(url, cookie, params) {
  return new Promise((resolve, reject) => {
    let u
    try {
      u = new URL(url)
    } catch (e) {
      reject(e)
      return
    }
    const body = Buffer.from(new URLSearchParams(params).toString(), 'utf8')
    const mod = u.protocol === 'https:' ? https : http
    const req = mod.request(
      u,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': body.length,
          'User-Agent': UA,
          Referer: REFERER,
          Origin: 'https://www.bilibili.com',
          Cookie: cookie,
        },
      },
      (res) => {
        const chunks = []
        let size = 0
        res.on('data', (c) => {
          size += c.length
          if (size > 1024 * 1024) {
            res.destroy()
            reject(new Error('heartbeat response too large'))
            return
          }
          chunks.push(c)
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', reject)
      },
    )
    req.setTimeout(12000, () => {
      try {
        req.destroy(new Error('heartbeat request timeout'))
      } catch {
        /* ignore */
      }
    })
    req.on('error', reject)
    req.end(body)
  })
}

/** 番剧季类型 → heartbeat 的 sub_type（1 番剧 2 电影 3 纪录片 4 国创 5 电视剧）。 */
function pgcSubType(seasonType) {
  const t = Number(seasonType) || 0
  return t >= 1 && t <= 5 ? t : 1
}

/**
 * 上报一次播放进度。
 * payload: { bvid?, aid?, cid, epId?, seasonId?, seasonType?, playedTime, duration }
 * playedTime = -1 表示看完（B 站约定）。
 */
export async function reportHeartbeat(homeDir, payload) {
  const cookie = buildCookieHeader(homeDir)
  if (!cookie) return { ok: false, needLogin: true, error: '未登录，无法同步账号播放进度' }
  const csrf = cookieValue(cookie, 'bili_jct')
  if (!csrf) return { ok: false, error: '登录凭据缺少 bili_jct，请重新扫码登录后再同步' }
  const cid = Number(payload && payload.cid) || 0
  const epId = Number(payload && payload.epId) || 0
  const seasonId = Number(payload && payload.seasonId) || 0
  if (!cid) return { ok: false, error: '缺少 cid' }
  const rawPlayed = Number(payload && payload.playedTime)
  const played = rawPlayed === -1 ? -1 : Math.max(0, Math.round(rawPlayed) || 0)
  const duration = Math.max(0, Math.round(Number(payload && payload.duration) || 0))

  const params = {
    csrf,
    dt: '2',
    play_type: '0',
    played_time: String(played),
    video_duration: String(duration),
    last_play_progress_time: String(played),
    max_play_progress_time: String(played),
  }
  if (epId) {
    params.epid = String(epId)
    params.sid = String(seasonId)
    params.cid = String(cid)
    params.type = '4'
    params.sub_type = String(pgcSubType(payload && payload.seasonType))
    const aid = Number(payload && payload.aid) || 0
    if (aid > 0) params.aid = String(aid)
    params.from_spmid = '333.999.0.0'
  } else {
    const bvid = String((payload && payload.bvid) || '')
    const aid = Number(payload && payload.aid) || 0
    if (bvid) params.bvid = bvid
    if (aid > 0) params.aid = String(aid)
    params.cid = String(cid)
    params.type = '3'
  }
  try {
    const st = getLoginStatus(homeDir)
    if (st && st.account && st.account.mid) params.mid = String(st.account.mid)
  } catch {
    /* mid 非必需 */
  }

  try {
    const res = await postForm(HEARTBEAT_URL, cookie, params)
    let parsed = null
    try {
      parsed = JSON.parse(res.text)
    } catch {
      /* ignore */
    }
    if (res.status >= 200 && res.status < 300 && parsed && parsed.code === 0) {
      return { ok: true, playedTime: played }
    }
    return {
      ok: false,
      code: parsed ? parsed.code : undefined,
      error: parsed && parsed.message ? String(parsed.message) : `heartbeat http ${res.status}`,
    }
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) }
  }
}
