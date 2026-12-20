/**
 * 宿主侧「多连接并行 Range」流：B 站 CDN 对单条 HTTP 连接限速（实测 4K HDR qn125 的
 * 一条连接到备用直连镜像 ~12Mbps，低于 15.59Mbps 码率 → 缓冲只会慢慢耗光；官方网页
 * 播放器是 P2P 多连接加速 + 线路健康切换，所以官网拖进度不卡）。
 *
 * 这里把浏览器要的连续字节流（`bytes=O-`）拆成有界 Range 分块，用 concurrency 条连接
 * 并行拉，再严格按字节顺序拼回**同一条流**返回。浏览器侧 dash.js 完全不用改，它看到的
 * 仍是同一条 206 流；实测 2 条连接 ~26Mbps、3 条 ~38Mbps，足够 4K HDR。
 *
 * 也处理 DASH 分轨的有界 Range（`bytes=O-E`）：init/sidx 探针这类小请求虽然只走一块，
 * 但同样享受「探测候选线路、跳过被 302 到 PCDN 的慢线」这一步（4K HDR 的 baseUrl 会被
 * 302 到 yirujs 这类 0.1~2Mbps 的 PCDN，备用直连镜像快得多）。
 * 任何一步不满足（无候选、上游不守 206、首块被截短…）都返回 null，调用方回退到原来的
 * 单连接 openPgcMedia/openDashMedia。
 */
import http from 'node:http'
import https from 'node:https'
import { PassThrough } from 'node:stream'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'
const REFERER = 'https://www.bilibili.com/'
const DEFAULT_CHUNK = 2 * 1024 * 1024
const DEFAULT_CONCURRENCY = 3
const MAX_REDIRECTS = 4
const CHUNK_TIMEOUT_MS = 15000
const CHUNK_ATTEMPTS = 3

/** 只认 B 站官方 CDN 域名（bilivideo.com 及其子域）为「直连快线」。 */
export function isBiliCdnHost(hostname) {
  return /(^|\.)bilivideo\.com$/i.test(String(hostname || ''))
}

/** 解析 `bytes=start-end` / `bytes=start-`；不是字节 Range 返回 null。 */
export function parseByteRange(range) {
  const m = /^bytes=(\d+)-(\d*)$/i.exec(String(range || '').trim())
  if (!m) return null
  const start = Number(m[1])
  const end = m[2] === '' ? null : Number(m[2])
  if (!(start >= 0) || (end !== null && end < start)) return null
  return { start, end }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function abortAll(state) {
  state.aborted = true
  for (const req of state.reqs) {
    try {
      req.destroy()
    } catch {
      /* ignore */
    }
  }
  state.reqs.clear()
}

/**
 * 发一次 Range GET，解析到响应头就 resolve（不读 body）。跟随 3xx，记录是否被导到了
 * 非 B 站 CDN 的 PCDN 域名（这类线路实测只有 0.1~2Mbps，候选里有别的线路时跳过）。
 */
function openRange(url, rangeHeader, state, trustedHost) {
  return new Promise((resolve, reject) => {
    let u
    try {
      u = new URL(url)
    } catch (e) {
      reject(e)
      return
    }
    const mod = u.protocol === 'https:' ? https : http
    let settled = false
    const req = mod.request(
      u,
      {
        method: 'GET',
        headers: { Referer: REFERER, 'User-Agent': UA, Origin: 'https://www.bilibili.com', Range: rangeHeader },
      },
      (res) => {
        settled = true
        resolve({ req, res, url, status: res.statusCode || 0, location: res.headers.location || '' })
      },
    )
    state.reqs.add(req)
    req.on('close', () => state.reqs.delete(req))
    req.setTimeout(CHUNK_TIMEOUT_MS, () => {
      try {
        req.destroy(new Error('upstream timeout'))
      } catch {
        /* ignore */
      }
    })
    req.on('error', (e) => {
      if (!settled) {
        settled = true
        state.reqs.delete(req)
        reject(e)
      }
    })
    req.end()
    void trustedHost
  })
}

/** 沿 3xx 跟随到最终响应；返回 { req, res, status, finalUrl, pcdn }。 */
async function openFollowing(url, rangeHeader, state, trustedHost) {
  let cur = String(url)
  let pcdn = false
  const chain = []
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const r = await openRange(cur, rangeHeader, state)
    if (r.status >= 300 && r.status < 400 && r.location) {
      r.res.resume()
      try {
        r.req.destroy()
      } catch {
        /* ignore */
      }
      if (hop === MAX_REDIRECTS) break
      let next
      try {
        next = new URL(r.location, cur).toString()
      } catch {
        break
      }
      chain.push(new URL(cur).hostname)
      if (!trustedHost(new URL(next).hostname)) pcdn = true
      cur = next
      continue
    }
    return { req: r.req, res: r.res, status: r.status, finalUrl: cur, pcdn, chain }
  }
  throw new Error('too many redirects')
}

/** 把响应体读成 Buffer（至多 maxBytes+1，超过即视为上游没按 Range 返回）。 */
function readBody(r, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = (err) => {
      if (done) return
      done = true
      if (err) reject(err)
      else resolve(Buffer.concat(chunks, size))
    }
    r.res.on('data', (c) => {
      size += c.length
      if (size > maxBytes) {
        try {
          r.req.destroy()
        } catch {
          /* ignore */
        }
        finish(new Error('chunk larger than requested'))
        return
      }
      chunks.push(c)
    })
    r.res.on('end', () => finish())
    r.res.on('error', (e) => finish(e))
    r.res.on('aborted', () => finish(new Error('aborted')))
    r.res.on('close', () => {
      if (!done) finish(new Error('closed before complete'))
    })
    r.req.on('error', (e) => finish(e))
  })
}

/** 拉一个有界分块并校验字节范围完全一致；失败重试（同一最终 URL）。 */
async function fetchChunkBuffer(url, start, end, state, trustedHost) {
  let lastErr = null
  for (let attempt = 0; attempt < CHUNK_ATTEMPTS; attempt += 1) {
    if (state.aborted) throw new Error('aborted')
    let r = null
    try {
      r = await openFollowing(url, `bytes=${start}-${end}`, state, trustedHost)
      if (r.status !== 206) {
        r.res.resume()
        try {
          r.req.destroy()
        } catch {
          /* ignore */
        }
        throw new Error('http ' + r.status)
      }
      const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(r.res.headers['content-range'] || ''))
      if (!m || Number(m[1]) !== start || Number(m[2]) !== end) {
        r.res.resume()
        try {
          r.req.destroy()
        } catch {
          /* ignore */
        }
        throw new Error('unexpected content-range')
      }
      const buf = await readBody(r, end - start + 1)
      if (buf.length !== end - start + 1) throw new Error('short chunk')
      return buf
    } catch (e) {
      lastErr = e
      if (state.aborted) throw e
      await sleep(150 * (attempt + 1))
    }
  }
  throw lastErr || new Error('chunk failed')
}

/**
 * 打开一个多连接并行的连续字节流。
 *
 * @param {string[]} urls  候选 URL（baseUrl + backupUrl，按优先级）
 * @param {string} range   浏览器请求的 Range（`bytes=O-` 或 `bytes=O-E`）
 * @param {object} [opts]  chunkSize(默认 2MiB) / concurrency(默认 3) / trustedHost(默认 isBiliCdnHost)
 * @returns {Promise<{status:number, headers:object, stream:import('node:stream').PassThrough}|null>}
 *          返回 null 表示「不适用于并行」或探测阶段失败，调用方应走原来的单连接路径。
 */
export async function openParallelRange(urls, range, opts = {}) {
  const parsed = parseByteRange(range)
  if (!parsed) return null
  const candidates = Array.from(new Set((Array.isArray(urls) ? urls : []).filter(Boolean)))
  if (!candidates.length) return null
  const chunkSize = Number(opts.chunkSize) > 0 ? Math.floor(Number(opts.chunkSize)) : DEFAULT_CHUNK
  const concurrency = Math.max(1, Math.min(8, Number(opts.concurrency) > 0 ? Math.floor(Number(opts.concurrency)) : DEFAULT_CONCURRENCY))
  const trustedHost = typeof opts.trustedHost === 'function' ? opts.trustedHost : isBiliCdnHost
  const state = { aborted: false, reqs: new Set() }
  const O = parsed.start
  const wantEnd = parsed.end
  // 探测/第一块用有界 Range（即使客户端要的是开放式的 bytes=O-），这样才知道总长、也避免探测就拉整条文件
  const probeEnd = wantEnd !== null ? Math.min(O + chunkSize - 1, wantEnd) : O + chunkSize - 1
  const probeRange = `bytes=${O}-${probeEnd}`

  // 1) 用「第一块」探测候选线路：被 302 到非 B 站 CDN（PCDN）的线先跳过，优先用直连镜像。
  let first = null
  for (let i = 0; i < candidates.length; i += 1) {
    let r = null
    try {
      r = await openFollowing(candidates[i], probeRange, state, trustedHost)
    } catch {
      r = null
    }
    if (!r) continue
    if (r.status !== 206) {
      r.res.resume()
      try {
        r.req.destroy()
      } catch {
        /* ignore */
      }
      continue
    }
    if (r.pcdn && i < candidates.length - 1) {
      // 这条线路被导到了慢速 PCDN，后面还有候选 → 放弃它
      r.res.resume()
      try {
        r.req.destroy()
      } catch {
        /* ignore */
      }
      continue
    }
    first = r
    break
  }
  if (!first) {
    abortAll(state)
    return null
  }

  // 2) 解析总长度，决定是否真的需要并行
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(first.res.headers['content-range'] || ''))
  if (!m || Number(m[1]) !== O) {
    first.res.resume()
    try {
      first.req.destroy()
    } catch {
      /* ignore */
    }
    abortAll(state)
    return null
  }
  const total = Number(m[3])
  const end = Math.min(wantEnd !== null ? wantEnd : total - 1, total - 1)
  const length = end - O + 1
  const firstEnd = Number(m[2])
  const firstLen = firstEnd - O + 1
  if (!(total > 0) || !(length > 0)) {
    abortAll(state)
    return null
  }
  if (firstEnd > end || firstLen > chunkSize) {
    abortAll(state)
    return null
  }

  // 第一块就覆盖了请求的全部（小请求 / 快到头了）→ 直接把这一个响应交出去，不额外建流
  if (firstLen >= length) {
    return { status: 206, headers: first.res.headers, stream: first.res }
  }
  // 首块被上游截短（不是因为到头）→ 分块边界会错位，回退单连接
  if (firstLen !== chunkSize) {
    first.res.resume()
    try {
      first.req.destroy()
    } catch {
      /* ignore */
    }
    abortAll(state)
    return null
  }

  const headers = {
    'content-type': first.res.headers['content-type'] || 'video/mp4',
    'content-length': String(length),
    'content-range': `bytes ${O}-${end}/${total}`,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  }

  // 3) 按顺序拼流；保持 concurrency 个分块在途。第一块复用探测响应，后续分块直接打最终直链。
  const baseUrl = first.finalUrl
  const pending = new Map()
  const out = new PassThrough()
  const startChunk = (i) => {
    const s = O + i * chunkSize
    const e = Math.min(s + chunkSize - 1, end)
    const p = i === 0 ? readBody(first, firstLen) : fetchChunkBuffer(baseUrl, s, e, state, trustedHost)
    pending.set(i, p)
    p.catch(() => {})
  }
  const chunkCount = Math.ceil(length / chunkSize)
  startChunk(0)
  for (let i = 1; i < Math.min(concurrency, chunkCount); i += 1) startChunk(i)

  ;(async () => {
    try {
      for (let i = 0; i < chunkCount; i += 1) {
        const buf = await pending.get(i)
        pending.delete(i)
        if (state.aborted || out.destroyed) return
        // 只在还有下一块时才继续预取：否则最后 concurrency 次会发出 end 之后、起点大于终点的
        // 非法 Range（bytes=O- (O-1)），白打 CDN 还可能触发 416/重试。
        if (i + concurrency < chunkCount) startChunk(i + concurrency)
        if (!out.write(buf)) {
          await new Promise((resolve) => {
            // 两个监听器必须成对卸载：否则每遇到一次背压就留下一个 close 监听器/闭包，
            // 长流（2GB / 2MB ≈ 1000 块）会累积到 Node 报 MaxListenersExceededWarning。
            const done = () => {
              out.off('drain', done)
              out.off('close', done)
              resolve()
            }
            out.once('drain', done)
            out.once('close', done)
          })
        }
      }
      if (!state.aborted && !out.destroyed) out.end()
    } catch (e) {
      if (!state.aborted && !out.destroyed) out.destroy(e instanceof Error ? e : new Error(String(e)))
    }
  })()

  out.on('close', () => abortAll(state))
  return { status: 206, headers, stream: out }
}
