/**
 * 宿主侧多连接并行 Range 流的单测：用本地 mock CDN 验证
 *   · 分块乱序到达也能按字节顺序拼成完整原文（Content-Length/Content-Range 正确）；
 *   · 确实用了多条连接并行（服务端看到的并发数 >= 2）；
 *   · 被 302 到 PCDN（非 bilivideo 域名）的候选线会被跳过，优先用直连镜像；
 *   · 单个分块失败会重试，不丢字节；
 *   · 有界 Range（bytes=a-b）不归并行流管，返回 null 让调用方走原路径。
 *
 * 运行：node tests/rangestream.mjs
 */
import http from 'node:http'
import { openParallelRange, parseByteRange, isBiliCdnHost } from '../lib/rangestream.js'

let pass = 0
function ok(name, cond, extra) {
  if (cond) {
    pass += 1
    console.log('PASS', name, extra === undefined ? '' : JSON.stringify(extra))
  } else {
    console.error('FAIL', name, extra === undefined ? '' : JSON.stringify(extra))
    process.exitCode = 1
  }
}

const K = 1024
function makeFile(size) {
  const b = Buffer.alloc(size)
  let x = 12345
  for (let i = 0; i < size; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    b[i] = (x >>> 16) & 0xff
  }
  return b
}

/** 支持有界 Range 的 mock CDN；可配置首字节延迟、分片写出速度、对某块首次请求返回 500。 */
function startCdn(file, opts = {}) {
  const stats = { requests: [], active: 0, maxActive: 0, failedOnce: new Set() }
  const server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''))
    if (!m) {
      res.writeHead(400)
      res.end()
      return
    }
    const a = Number(m[1])
    const b = m[2] === '' ? file.length - 1 : Math.min(Number(m[2]), file.length - 1)
    stats.requests.push([a, b])
    stats.active += 1
    if (stats.active > stats.maxActive) stats.maxActive = stats.active
    let released = false
    res.on('close', () => {
      if (!released) {
        released = true
        stats.active -= 1
      }
    })
    // failOnce 只对「非首块」（a > 0）生效：首块是候选线路的探测请求，探测失败会直接换线/回退，
    // 测不到分块级的重试逻辑。
    if (opts.failOnce && a > 0) {
      const key = a + '-' + b
      if (!stats.failedOnce.has(key)) {
        stats.failedOnce.add(key)
        setTimeout(() => {
          res.writeHead(500)
          res.end('fail once')
        }, 5)
        return
      }
    }
    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Range': `bytes ${a}-${b}/${file.length}`,
      'Content-Length': String(b - a + 1),
      'Accept-Ranges': 'bytes',
    })
    const slice = file.subarray(a, b + 1)
    const piece = opts.piece || 16 * K
    let off = 0
    const writeMore = () => {
      if (res.destroyed) return
      const end = Math.min(slice.length, off + piece)
      res.write(slice.subarray(off, end))
      off = end
      if (off >= slice.length) res.end()
      else setTimeout(writeMore, opts.delayMs || 0)
    }
    setTimeout(writeMore, opts.firstDelayMs || 0)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, stats, port: server.address().port }))
  })
}

function startRedirect(to) {
  const stats = { requests: 0 }
  const server = http.createServer((req, res) => {
    stats.requests += 1
    res.writeHead(302, { Location: to + req.url })
    res.end()
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, stats, port: server.address().port }))
  })
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = []
    stream.on('data', (c) => chunks.push(c))
    stream.on('end', () => resolve(Buffer.concat(chunks)))
    stream.on('error', reject)
  })
}

const close = (s) => new Promise((r) => s.close(() => r()))

// ── 1) 基本解析函数 ──
ok('parseByteRange open-ended', JSON.stringify(parseByteRange('bytes=123-')) === '{"start":123,"end":null}')
ok('parseByteRange bounded', JSON.stringify(parseByteRange('bytes=0-99')) === '{"start":0,"end":99}')
ok('parseByteRange rejects garbage', parseByteRange('bytes=abc') === null && parseByteRange('') === null)
ok('isBiliCdnHost only trusts bilivideo.com', isBiliCdnHost('upos-sz-mirrorhwb.bilivideo.com') && !isBiliCdnHost('zz12.yirujs.com'))

// ── 2) 并行拼流：原文完整、头正确、并发 >= 2 ──
{
  const file = makeFile(8 * 64 * K + 300) // 非整块倍数，最后一块要截短
  const { server, stats, port } = await startCdn(file, { firstDelayMs: 30, delayMs: 8, piece: 16 * K })
  const res = await openParallelRange([`http://127.0.0.1:${port}/v.m4s?token=x`], 'bytes=0-', {
    chunkSize: 64 * K,
    concurrency: 3,
    trustedHost: () => true,
  })
  ok('parallel stream opens with 206', !!res && res.status === 206, res && res.status)
  ok(
    'headers describe the whole remaining range',
    !!res && res.headers['content-length'] === String(file.length) && res.headers['content-range'] === `bytes 0-${file.length - 1}/${file.length}`,
    res && res.headers,
  )
  const got = await readAll(res.stream)
  ok('assembled bytes match the original file exactly', got.equals(file), { got: got.length, want: file.length })
  ok('multiple upstream connections were used concurrently', stats.maxActive >= 2, { maxActive: stats.maxActive, requests: stats.requests.length })
  ok('chunk requests are bounded ranges', stats.requests.length > 1 && stats.requests.every(([a, b]) => b - a + 1 <= 64 * K), stats.requests.slice(0, 4))
  ok('last chunk is clamped to EOF', stats.requests.some(([, b]) => b === file.length - 1), stats.requests.slice(-1))
  await new Promise((r) => setTimeout(r, 40))
  // 回归：循环里曾无条件 startChunk(i + concurrency)，收尾会多发 concurrency 个起点大于终点的非法 Range
  ok(
    'no out-of-bounds chunk request after the last chunk',
    stats.requests.length === Math.ceil(file.length / (64 * K)) && stats.requests.every(([a, b]) => a <= b && b < file.length),
    { requests: stats.requests.length, want: Math.ceil(file.length / (64 * K)), tail: stats.requests.slice(-4) },
  )
  await close(server)
}

// ── 2b) 长流不能累积背压监听器（曾触发 MaxListenersExceededWarning）──
{
  const warnings = []
  const onWarn = (w) => warnings.push(String((w && w.name) || w))
  process.on('warning', onWarn)
  const file = makeFile(14 * 32 * K + 123)
  const { server, stats, port } = await startCdn(file, { delayMs: 1, piece: 16 * K })
  const res = await openParallelRange([`http://127.0.0.1:${port}/v.m4s`], 'bytes=0-', {
    chunkSize: 32 * K,
    concurrency: 3,
    trustedHost: () => true,
  })
  const got = await readAll(res.stream)
  await new Promise((r) => setTimeout(r, 40))
  process.removeListener('warning', onWarn)
  ok(
    'long stream does not accumulate backpressure listeners',
    got.equals(file) && !warnings.includes('MaxListenersExceededWarning') && warnings.length === 0,
    { warnings, chunks: Math.ceil(file.length / (32 * K)) },
  )
  ok(
    'long stream sends exactly one bounded request per chunk',
    stats.requests.length === Math.ceil(file.length / (32 * K)) && stats.requests.every(([a, b]) => a <= b && b < file.length),
    { requests: stats.requests.length, chunks: Math.ceil(file.length / (32 * K)) },
  )
  await close(server)
}

// ── 3) 从非零偏移开始的开放式 Range（seek 回填的形态）──
{
  const file = makeFile(400 * K)
  const { server, stats, port } = await startCdn(file, { delayMs: 5, piece: 16 * K })
  const O = 123456
  const res = await openParallelRange([`http://127.0.0.1:${port}/v.m4s`], `bytes=${O}-`, {
    chunkSize: 64 * K,
    concurrency: 3,
    trustedHost: () => true,
  })
  const got = await readAll(res.stream)
  ok('offset stream starts at the requested byte', got.equals(file.subarray(O)), { got: got.length, want: file.length - O })
  ok('offset stream first request starts at O', stats.requests[0][0] === O, stats.requests[0])
  ok('offset stream Content-Range starts at O', res.headers['content-range'] === `bytes ${O}-${file.length - 1}/${file.length}`, res.headers['content-range'])
  await close(server)
}

// ── 4) 被重定向到 PCDN（非 bilivideo 域名）的候选线要跳过，用下一条直连候选 ──
{
  const file = makeFile(256 * K)
  const pcdn = await startCdn(file, { delayMs: 2 })
  const good = await startCdn(file, { delayMs: 2 })
  const redirect = await startRedirect(`http://localhost:${pcdn.port}`)
  const res = await openParallelRange(
    [`http://127.0.0.1:${redirect.port}/v.m4s`, `http://127.0.0.1:${good.port}/v.m4s`],
    'bytes=0-',
    {
      chunkSize: 64 * K,
      concurrency: 3,
      trustedHost: (h) => h !== 'localhost',
    },
  )
  const got = res ? await readAll(res.stream) : Buffer.alloc(0)
  ok('PCDN-redirected candidate is skipped in favour of a direct mirror', got.equals(file), { got: got.length, want: file.length })
  ok('skipped candidate was only probed once', redirect.stats.requests === 1 && pcdn.stats.requests.length === 1, {
    redirect: redirect.stats.requests,
    pcdn: pcdn.stats.requests.length,
    good: good.stats.requests.length,
  })
  ok('the direct candidate served the parallel chunks', good.stats.requests.length >= 2 && good.stats.maxActive >= 2, {
    requests: good.stats.requests.length,
    maxActive: good.stats.maxActive,
  })
  await close(redirect.server)
  await close(pcdn.server)
  await close(good.server)
}

// ── 5) 单块请求失败会重试（mock：每个范围第一次请求回 500）──
{
  const file = makeFile(5 * 32 * K + 123)
  const { server, stats, port } = await startCdn(file, { failOnce: true, delayMs: 2, piece: 8 * K })
  const res = await openParallelRange([`http://127.0.0.1:${port}/v.m4s`], 'bytes=0-', {
    chunkSize: 32 * K,
    concurrency: 2,
    trustedHost: () => true,
  })
  const got = res ? await readAll(res.stream) : Buffer.alloc(0)
  ok('a chunk that fails once is retried and the stream stays complete', got.equals(file), { got: got.length, want: file.length })
  ok('retry actually happened (more requests than chunks)', stats.requests.length > Math.ceil(file.length / (32 * K)), {
    requests: stats.requests.length,
    chunks: Math.ceil(file.length / (32 * K)),
  })
  await close(server)
}

// ── 6) 有界 Range：小请求走一块原样返回；跨多块的要按请求边界截断 ──
{
  const file = makeFile(256 * K)
  const { server, stats, port } = await startCdn(file, { delayMs: 2 })
  const small = await openParallelRange([`http://127.0.0.1:${port}/v.m4s`], 'bytes=1000-65535', {
    trustedHost: () => true,
  })
  const gotSmall = small ? await readAll(small.stream) : Buffer.alloc(0)
  ok('bounded small range returns exactly the requested bytes', gotSmall.equals(file.subarray(1000, 65536)), {
    got: gotSmall.length,
    want: 65536 - 1000,
  })
  ok(
    'bounded small range keeps the original Content-Range/Length',
    !!small && small.headers['content-range'] === `bytes 1000-65535/${file.length}` && small.headers['content-length'] === String(65536 - 1000),
    small && small.headers,
  )
  const requestsAfterSmall = stats.requests.length
  ok('bounded small range needed only one chunk request', requestsAfterSmall === 1, stats.requests)
  // 跨多块的有界 Range（32KB 一块、要 100KB）
  const big = await openParallelRange([`http://127.0.0.1:${port}/v.m4s`], `bytes=5000-${5000 + 100 * K - 1}`, {
    chunkSize: 32 * K,
    concurrency: 3,
    trustedHost: () => true,
  })
  const gotBig = big ? await readAll(big.stream) : Buffer.alloc(0)
  ok('bounded multi-chunk range returns exactly the requested bytes', gotBig.equals(file.subarray(5000, 5000 + 100 * K)), {
    got: gotBig.length,
    want: 100 * K,
  })
  ok(
    'bounded multi-chunk Content-Range ends at the requested end (not EOF)',
    !!big && big.headers['content-range'] === `bytes 5000-${5000 + 100 * K - 1}/${file.length}`,
    big && big.headers['content-range'],
  )
  await close(server)
}

// ── 7) 首块就覆盖剩余全部（快到头）时直接交回原响应，不额外拆块 ──
{
  const file = makeFile(100 * K)
  const { server, stats, port } = await startCdn(file, { delayMs: 1 })
  const O = file.length - 10 * K
  const res = await openParallelRange([`http://127.0.0.1:${port}/v.m4s`], `bytes=${O}-`, {
    chunkSize: 64 * K,
    concurrency: 3,
    trustedHost: () => true,
  })
  const got = res ? await readAll(res.stream) : Buffer.alloc(0)
  ok('short tail is streamed directly without extra chunk requests', got.equals(file.subarray(O)) && stats.requests.length === 1, {
    got: got.length,
    requests: stats.requests.length,
  })
  await close(server)
}

console.log(`\n${pass} checks passed`)
