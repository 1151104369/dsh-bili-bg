/**
 * dsh-bili-bg — 弹幕获取（宿主侧）。
 *
 * 两个来源：
 *  1. **官方网页播放器同款**：`x/v2/dm/web/seg.so`（protobuf，按 6 分钟一段）。
 *     带登录 Cookie 时才是完整弹幕池（实测某集 4 段共 5.4 万条；匿名只给 838 条）。
 *  2. 老接口 `x/v1/dm/list.so?oid=<cid>`（XML，gzip/raw-deflate）：匿名也能拿到约 3600 条
 *     （该接口有 3600 条上限）。登录态拿不到分段的才回退到这里。
 * 前端用的数组：[{ t: 秒, mode, size, color, text }]
 * 解析失败 / 接口异常一律降级为 ok:false，前端据此隐藏弹幕层（绝不影响播放）。
 */

import zlib from 'node:zlib'
import { get } from './bili.js'

const DM_URL = 'https://api.bilibili.com/x/v1/dm/list.so'
const SEG_URL = 'https://api.bilibili.com/x/v2/dm/web/seg.so'
const SEG_SECONDS = 360

/** 短时缓存（按 cid），避免 seek/重进反复拉：90s，和 playurl 一致。 */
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

/**
 * 兜底上限：超过这个数量就**按时间均匀抽样**（注意不是只留前 N 条，
 * 否则长剧/热门番只看得到前几分钟的弹幕，后面「像没有弹幕」）。
 */
const MAX_DANMAKU = 6000

/** 请求一次弹幕 XML（带上登录 Cookie 更不容易被 WAF 拦）。 */
async function requestOnce(id, cookie) {
  const headers = {}
  if (cookie) headers.Cookie = cookie
  return get(`${DM_URL}?oid=${encodeURIComponent(id)}`, headers)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ── seg.so protobuf 解析（DmSegMobileReply；只要有时间/模式/字号/颜色/文本）──
function readVarint(buf, pos) {
  let value = 0
  let shift = 0
  let p = pos
  while (p < buf.length) {
    const b = buf[p++]
    if (shift < 28) value += (b & 0x7f) * Math.pow(2, shift)
    if ((b & 0x80) === 0) return [value, p]
    shift += 7
    if (shift > 70) break
  }
  return [-1, p]
}

function skipField(buf, pos, wire) {
  if (wire === 0) return readVarint(buf, pos)[1]
  if (wire === 1) return pos + 8
  if (wire === 5) return pos + 4
  if (wire === 2) {
    const len = readVarint(buf, pos)[0]
    return len < 0 ? -1 : pos + readVarint(buf, pos)[1] + len
  }
  return -1
}

function decodeElem(b) {
  let p = 0
  let progress = -1
  let mode = 1
  let fontSize = 25
  let color = 16777215
  let text = ''
  while (p < b.length) {
    const tagPair = readVarint(b, p)
    const tag = tagPair[0]
    p = tagPair[1]
    if (tag < 0) break
    const f = Math.floor(tag / 8)
    const w = tag & 7
    if (w === 0) {
      const vPair = readVarint(b, p)
      const v = vPair[0]
      p = vPair[1]
      if (v < 0) break
      if (f === 2) progress = v
      else if (f === 3) mode = v
      else if (f === 4) fontSize = v
      else if (f === 5) color = v
    } else if (w === 2) {
      const lenPair = readVarint(b, p)
      const len = lenPair[0]
      p = lenPair[1]
      if (len < 0 || p + len > b.length) break
      if (f === 7) text = b.subarray(p, p + len).toString('utf8')
      p += len
    } else if (w === 1) p += 8
    else if (w === 5) p += 4
    else break
  }
  if (!(progress >= 0) || !text) return null
  return { t: Math.round(progress) / 1000, mode: mode || 1, size: fontSize || 25, color: color || 16777215, text }
}

/** 解析一段 DmSegMobileReply → 弹幕数组。 */
export function parseDanmakuSeg(buf) {
  const out = []
  let p = 0
  while (p < buf.length) {
    const tagPair = readVarint(buf, p)
    const tag = tagPair[0]
    p = tagPair[1]
    if (tag < 0) break
    const field = Math.floor(tag / 8)
    const wire = tag & 7
    if (wire === 2) {
      const lenPair = readVarint(buf, p)
      const len = lenPair[0]
      p = lenPair[1]
      if (len < 0 || p + len > buf.length) break
      if (field === 1) {
        const item = decodeElem(buf.subarray(p, p + len))
        if (item) out.push(item)
      }
      p += len
    } else if (wire === 0) {
      p = readVarint(buf, p)[1]
    } else if (wire === 1) {
      p += 8
    } else if (wire === 5) {
      p += 4
    } else break
  }
  return out
}

/**
 * 拉取官方同款的完整弹幕池（seg.so 分段，需要登录 Cookie）。
 * duration 已知时只拉 ceil(duration/360)+1 段，否则最多 12 段；空段/非 200 即停。
 */
async function fetchSegments(id, cookie, duration) {
  const known = Number(duration) > 0
  const maxSeg = known ? Math.min(80, Math.ceil(Number(duration) / SEG_SECONDS) + 1) : 12
  const out = []
  let got = 0
  for (let seg = 1; seg <= maxSeg; seg += 1) {
    let res
    try {
      res = await get(`${SEG_URL}?type=1&oid=${encodeURIComponent(id)}&segment_index=${seg}`, { Cookie: cookie })
    } catch {
      break
    }
    if (!res || res.status !== 200 || !res.body || res.body.length === 0) break
    let list
    try {
      list = parseDanmakuSeg(res.body)
    } catch {
      break
    }
    if (!list.length) break
    for (let i = 0; i < list.length; i += 1) out.push(list[i])
    got += 1
  }
  if (!out.length) return null
  out.sort((a, b) => a.t - b.t)
  return { list: out, segments: got }
}

/**
 * 取一支视频（cid）的弹幕池。返回 {ok, count, list} 或 {ok:false, error}。
 * opts.cookie：登录 Cookie（登录态走官方 seg.so 完整池；匿名走 list.so）。
 * opts.duration：视频时长（秒），用于估算分段数。
 */
export async function fetchDanmaku(cid, opts = {}) {
  const id = String(cid || '').trim()
  if (!id) return { ok: false, error: '缺少 cid' }
  const cookie = typeof opts.cookie === 'string' ? opts.cookie : ''
  const duration = Number(opts.duration) || 0
  const segKey = 'seg:' + id
  const xmlKey = 'xml:' + id
  if (cookie) {
    const cachedSeg = cacheGet(segKey)
    if (cachedSeg) return cachedSeg
    try {
      const seg = await fetchSegments(id, cookie, duration)
      if (seg && seg.list.length) {
        const result = { ok: true, count: seg.list.length, list: seg.list, source: 'seg', segments: seg.segments }
        cacheSet(segKey, result, 5 * 60_000)
        return result
      }
    } catch {
      /* 分段接口失败 → 回退 XML */
    }
  }
  const cachedXml = cacheGet(xmlKey)
  if (cachedXml) return cachedXml
  let res
  try {
    res = await requestOnce(id, cookie)
  } catch (e) {
    return fail(`弹幕请求失败：${e?.message ?? e}`, id)
  }
  // 412 = B 站 WAF 风控（多半是短时间请求太多/匿名请求被拦）：等一会重试一次
  if (res.status === 412) {
    await delay(800)
    try {
      res = await requestOnce(id, cookie)
    } catch (e) {
      return fail(`弹幕请求失败：${e?.message ?? e}`, id)
    }
  }
  if (res.status < 200 || res.status >= 300) {
    const hint = res.status === 412 ? '（B 站限流/风控，稍后自动或手动重试）' : ''
    return fail(`弹幕接口 http ${res.status}${hint}`, id)
  }
  let xml
  try {
    xml = decompressToXml(res.body, res.headers['content-encoding'])
  } catch {
    xml = res.body.toString('utf8')
  }
  if (!/\<d\b/i.test(xml)) {
    return fail('弹幕接口返回的不是预期 XML', id)
  }
  const list = parseDanmakuXml(xml, MAX_DANMAKU)
  const result = { ok: true, count: list.length, list, source: 'xml' }
  cacheSet(xmlKey, result, 5 * 60_000)
  return result
}

function fail(error, cid) {
  const result = { ok: false, error, count: 0, list: [] }
  // 限流类失败只缓存 20s：用户过一会重新开一下就能拿到
  cacheSet('xml:' + cid, result, 20_000)
  return result
}

/**
 * 把接口返回的字节解成弹幕 XML。不同节点/时期会用 gzip 或 deflate（含 raw deflate）压缩，
 * 统一按「gzip → zlib-deflate → raw-deflate → brotli → 原文」的顺序逐个试，取第一个能解出 XML 的。
 */
function decompressToXml(body, encoding) {
  if (body.length < 2) throw new Error('empty body')
  const tries = [zlib.gunzipSync, zlib.inflateSync, zlib.inflateRawSync, zlib.brotliDecompressSync]
  for (const fn of tries) {
    let out
    try {
      out = fn(body)
    } catch {
      continue
    }
    const text = out.toString('utf8')
    if (/\<d\b/i.test(text)) return text
  }
  // 没压缩（或压缩形似但解不出 XML）：直接当明文返回，让调用方判断。
  if (!/^[\s\S]*</i.test(body.toString('latin1'))) throw new Error('not xml')
  return body.toString('utf8')
}

/** 解析 `<d p="...">text</d>`，p 的第 0 项是时间（秒），第 3 项是颜色。 */
export function parseDanmakuXml(xml, cap) {
  const out = []
  const re = /<d\s+p="([^"]*)"[^>]*>([\s\S]*?)<\/d>/g
  let m
  while ((m = re.exec(xml)) !== null) {
    const p = String(m[1] || '').split(',')
    const t = parseFloat(p[0])
    if (!isFinite(t)) continue
    out.push({
      t,
      mode: parseInt(p[1], 10) || 1,
      size: parseInt(p[2], 10) || 25,
      color: parseInt(p[3], 10) || 16777215,
      text: decodeEntities(m[2]),
    })
  }
  out.sort((a, b) => a.t - b.t)
  const limit = Number(cap) > 0 ? Math.floor(Number(cap)) : 0
  if (!limit || out.length <= limit) return out
  // 均匀抽样：整段时间轴都保留弹幕，而不是把后段整段丢掉
  const step = out.length / limit
  const sampled = []
  for (let i = 0; i < limit; i += 1) sampled.push(out[Math.floor(i * step)])
  return sampled
}

function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => {
      const code = parseInt(n, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

export const DM_ROUTE_SUFFIX = '/dm'
