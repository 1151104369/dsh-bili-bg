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

/**
 * 短时缓存（按 cid），避免 seek/重进反复拉：5 分钟。
 * 注意：一份完整弹幕池可以有几万条（约 10MB 级内存），所以这里必须有**硬上限**：
 * 旧实现只在条目数 > 64 时清「已过期」的，5 分钟内连续切很多视频、条目都没过期时就一直涨。
 * 现在同时按「条目数 + 弹幕总条数」封顶，超了先清过期项、再从最老的开始淘汰。
 */
const cache = new Map()
let cacheWeight = 0
const CACHE_MAX_ENTRIES = 24
const CACHE_MAX_ITEMS = 200000
function cacheWeightOf(value) {
  return value && Array.isArray(value.list) ? Math.max(1, value.list.length) : 1
}
function cacheGet(key) {
  const hit = cache.get(key)
  if (hit && hit.expires > Date.now()) return hit.value
  if (hit) {
    cache.delete(key)
    cacheWeight -= hit.weight
  }
  return undefined
}
function cacheSet(key, value, ttlMs) {
  const prev = cache.get(key)
  if (prev) {
    cacheWeight -= prev.weight
    cache.delete(key)
  }
  const weight = cacheWeightOf(value)
  cache.set(key, { value, expires: Date.now() + ttlMs, weight })
  cacheWeight += weight
  if (cache.size <= CACHE_MAX_ENTRIES && cacheWeight <= CACHE_MAX_ITEMS) return
  const now = Date.now()
  for (const [k, v] of cache) {
    if (v.expires <= now) {
      cache.delete(k)
      cacheWeight -= v.weight
    }
  }
  if (cache.size <= CACHE_MAX_ENTRIES && cacheWeight <= CACHE_MAX_ITEMS) return
  // Map 的迭代顺序 = 插入顺序：从最老的开始淘汰（刚写入的 key 永远保留）
  for (const [k, v] of cache) {
    if (cache.size <= CACHE_MAX_ENTRIES && cacheWeight <= CACHE_MAX_ITEMS) break
    if (k === key) continue
    cache.delete(k)
    cacheWeight -= v.weight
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

/**
 * 是否为 B 站弹幕 XML 文档：`<i>…</i>` 根（里面可以一个 <d> 都没有）或直接含 <d>。
 * 没有 <d> 的合法文档表示“这支视频没有弹幕”，不是接口异常。
 */
export function isDanmakuXml(xml) {
  return /<i(?:\s|>)/i.test(String(xml)) || /\<d\b/i.test(String(xml))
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
 * 粗校验一段 DmSegMobileReply：顶层字节能完整按 protobuf wire 格式走完就算合法。
 * 合法回复**可以一条弹幕都没有**（只有 text / dmSegConfig 这类元信息字段 4、5）——
 * 实测 BV1S7UJzGEsF（stat.danmaku=0）的 seg.so 就返回 193 字节、field 1（elems）为 0 的回复。
 * 不能把“解析出 0 条”当成“接口坏了/不是弹幕接口”。
 */
export function isDanmakuSegReply(buf) {
  if (!buf || !buf.length) return false
  let p = 0
  let fields = 0
  while (p < buf.length) {
    const tp = readVarint(buf, p)
    const tag = tp[0]
    p = tp[1]
    if (!(tag > 0)) return false
    const wire = tag & 7
    if (wire === 0) {
      const vp = readVarint(buf, p)
      if (vp[0] < 0) return false
      p = vp[1]
    } else if (wire === 1) {
      p += 8
    } else if (wire === 5) {
      p += 4
    } else if (wire === 2) {
      const lp = readVarint(buf, p)
      const len = lp[0]
      p = lp[1]
      if (len < 0 || p + len > buf.length) return false
      p += len
    } else {
      return false
    }
    if (p > buf.length) return false
    fields += 1
  }
  return p === buf.length && fields > 0
}

/**
 * 拉取官方同款的完整弹幕池（seg.so 分段，需要登录 Cookie）。
 * duration 已知时最多拉 ceil(duration/360)+1 段，否则最多 12 段。
 *
 * 重要：**某一段没有弹幕 ≠ 接口失败**。真实响应有几种“空段”：
 *   - HTTP 200 + 只有元信息的 protobuf（parseDanmakuSeg 得到 []）；
 *   - HTTP 304 + 空 body（没有弹幕的分段，服务端常常直接这么回）。
 * 旧实现把这两种都当失败提前 break，于是「整支视频 0 条弹幕」会去回退老的 list.so XML；
 * 该接口现在很容易被 WAF 412 / 返回非 XML → 前端误报“弹幕接口返回的不是预期 XML”。
 * 现在：空段继续往后拉（后面段可能还有弹幕）；只要每段都是有效响应（200/304，200 的 body 是
 * 合法 protobuf）就认为官方接口成功——即使整个池子是空的。只有网络错误 / 非 200·304 /
 * 200 却不是 protobuf 才算不完整：有数据就返回部分数据，没数据才回退 XML。
 */
async function fetchSegments(id, cookie, duration) {
  const known = Number(duration) > 0
  const maxSeg = known ? Math.min(80, Math.ceil(Number(duration) / SEG_SECONDS) + 1) : 12
  const out = []
  let valid = 0
  let completed = true
  for (let seg = 1; seg <= maxSeg; seg += 1) {
    let res
    try {
      res = await get(`${SEG_URL}?type=1&oid=${encodeURIComponent(id)}&segment_index=${seg}`, { Cookie: cookie })
    } catch {
      completed = false
      break
    }
    if (!res) {
      completed = false
      break
    }
    // 304（没有弹幕的分段）/ 200 + 空 body：这一段是空的，不是失败
    if (res.status === 304 || (res.status === 200 && (!res.body || res.body.length === 0))) {
      valid += 1
      continue
    }
    if (res.status !== 200) {
      completed = false
      break
    }
    // 200 但不是合法 protobuf（WAF 的 HTML/JSON 之类）→ 不能算空，交给 XML 路径处理
    if (!isDanmakuSegReply(res.body)) {
      completed = false
      break
    }
    let list
    try {
      list = parseDanmakuSeg(res.body)
    } catch {
      completed = false
      break
    }
    valid += 1
    for (let i = 0; i < list.length; i += 1) out.push(list[i])
  }
  if (!valid) return null
  // 空池且中途失败：不敢断定“没有弹幕”，回退 XML 再确认
  if (!out.length && !completed) return null
  out.sort((a, b) => a.t - b.t)
  // partial：中途有分段没拿到（网络/412/非 protobuf）。有数据时先用着，但缓存只留 20 秒，
  // 让下一次装载能尽快重试拿全，避免残缺池子被缓存 5 分钟、放到后面就“没弹幕了”。
  return { list: out, segments: valid, empty: out.length === 0, partial: !completed }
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
      if (seg) {
        // seg 为有效结果：可能 list 为空（视频真的没有弹幕）——同样算成功并缓存，
        // 不能再落到 XML 回退（那会撞上 list.so 的 412/非 XML，把“没弹幕”误报成接口异常）。
        const result = {
          ok: true,
          count: seg.list.length,
          list: seg.list,
          source: 'seg',
          segments: seg.segments,
          empty: seg.list.length === 0,
          partial: seg.partial === true,
        }
        cacheSet(segKey, result, seg.partial ? 20_000 : 5 * 60_000)
        return result
      }
    } catch {
      /* 分段接口异常 → 回退 XML */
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
  // 合法弹幕文档 = <i>…</i>（里面可有 <d>）。一个 <d> 都没有只是说明这支视频（或这一集）
  // 真的没有弹幕，是正常结果（ok:true, count:0, empty:true），不是“返回的不是预期 XML”。
  // 只有连弹幕文档的根标记都没有（WAF 拦截页 / 其它接口的响应）才按异常处理。
  if (!isDanmakuXml(xml)) {
    return fail('弹幕接口返回的不是预期 XML', id)
  }
  const list = parseDanmakuXml(xml, MAX_DANMAKU)
  const result = { ok: true, count: list.length, list, source: 'xml', empty: list.length === 0 }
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
