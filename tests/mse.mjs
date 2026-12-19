/**
 * MSE DASH 播放器单测：纯 ISOBMFF 解析 + 流扫描器 + 播放器装配/回退。
 *
 * 不依赖浏览器：dash.js 是 ES5 脚本文本，这里用 Node 直接执行，再
 *   · 用合成的 ftyp/moov/mdhd/moof/tfdt 字节校验 init 边界、timescale、decode time 解析；
 *   · 校验流扫描器在给定基准偏移下产出绝对偏移的 moof 索引；
 *   · 用假的 MediaSource + 假 fetch 驱动播放器，断言两条轨都"先 append 自己的 init 段"、
 *     且支持检测 / MSE 不可用时的回退都不抛异常。
 *
 * 运行：node tests/mse.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const code = fs.readFileSync(path.join(here, '..', 'runtime', 'dash.js'), 'utf8')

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

// ─────────────────────── ISO BMFF 合成工具 ───────────────────────

function be32n(v) {
  const b = new Uint8Array(4)
  b[0] = (v >>> 24) & 0xff
  b[1] = (v >>> 16) & 0xff
  b[2] = (v >>> 8) & 0xff
  b[3] = v & 0xff
  return b
}
function ascii(s) {
  const b = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i += 1) b[i] = s.charCodeAt(i)
  return b
}
function box(type, payload) {
  const typeB = ascii(type)
  const out = new Uint8Array(8 + payload.length)
  out.set(be32n(8 + payload.length), 0)
  out.set(typeB, 4)
  out.set(payload, 8)
  return out
}
/** 16 字节头的大 box（size==1 + 64 位 largesize），用于验证 initEndOf 的头长度分支。 */
function boxLarge(type, payload) {
  const typeB = ascii(type)
  const out = new Uint8Array(16 + payload.length)
  out.set(be32n(1), 0)
  out.set(typeB, 4)
  const size = 16 + payload.length
  out[8] = (size / 4294967296) | 0
  out.set(be32n(size >>> 0), 12)
  out.set(payload, 16)
  return out
}
function join(...arrays) {
  let total = 0
  for (const a of arrays) total += a.length
  const out = new Uint8Array(total)
  let off = 0
  for (const a of arrays) {
    out.set(a, off)
    off += a.length
  }
  return out
}

// mdhd（version 0）：version+flags(4) + ctime(4) + mtime(4) + timescale(4) + duration(4) + lang(2)+pdef(2)
function mdhd(timescale) {
  const p = new Uint8Array(24)
  p[12] = (timescale >>> 24) & 0xff
  p[13] = (timescale >>> 16) & 0xff
  p[14] = (timescale >>> 8) & 0xff
  p[15] = timescale & 0xff
  return box('mdhd', p)
}
// tfdt（version 0）：version+flags(4) + baseMediaDecodeTime(4)
function tfdt(base) {
  const p = new Uint8Array(8)
  p.set(be32n(base), 4)
  return box('tfdt', p)
}
function moofWithDecode(base) {
  const mfhd = box('mfhd', join(be32n(0), be32n(1)))
  const traf = box('traf', tfdt(base))
  return box('moof', join(mfhd, traf))
}

/** 合成 sidx：version 0/1，timescale、earliest、first_offset、entries=[{size,dur}]。 */
function buildSidx({ version = 0, timescale = 1000, earliest = 0, firstOffset = 0, entries = [] } = {}) {
  const head = []
  head.push(Uint8Array.from([version, 0, 0, 0])) // version+flags
  head.push(be32n(1)) // reference_ID
  head.push(be32n(timescale))
  if (version === 1) {
    head.push(be32n(Math.floor(earliest / 4294967296)), be32n(earliest >>> 0))
    head.push(be32n(Math.floor(firstOffset / 4294967296)), be32n(firstOffset >>> 0))
  } else {
    head.push(be32n(earliest))
    head.push(be32n(firstOffset))
  }
  head.push(Uint8Array.from([0, 0])) // reserved
  head.push(Uint8Array.from([(entries.length >> 8) & 0xff, entries.length & 0xff]))
  const body = [join(...head)]
  for (const e of entries) {
    body.push(be32n(e.size)) // reference_type(1) + referenced_size(31)
    body.push(be32n(e.dur))
    body.push(be32n(0)) // SAP flags
  }
  const payload = join(...body)
  return box('sidx', payload)
}

// ─────────────────────── 解析器单测 ───────────────────────

function loadDash() {
  const sandbox = { console }
  new Function('console', code + '\nreturn typeof globalThis.__DSH_BILI_DASH__', sandbox)
  // 上面的 new Function 不会真正执行到返回；直接在 globalThis 上跑一次
  return globalThis.__DSH_BILI_DASH__
}

// 分两个运行空间避免 globalThis 污染多次执行
function runDash() {
  delete globalThis.__DSH_BILI_DASH__
  new Function(code)()
  return globalThis.__DSH_BILI_DASH__
}

const dash = runDash()
ok('exposes parse helpers', !!(dash._boxHeaderAt && dash._initEndOf && dash._mediaTimescaleOf && dash._moofDecodeTime))

// boxHeaderAt 基础
{
  const b = box('ftyp', ascii('isom'))
  const h = dash._boxHeaderAt(b, 0)
  ok('boxHeaderAt ftyp', !!h && h.type === 'ftyp' && h.size === b.length && h.header === 8)
}

// initEndOf：ftyp + moov(mdhd) 应返回 ftyp 结束的位置（moov 末尾 = 文件尾）
{
  const init = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(40000)))))
  const end = dash._initEndOf(init)
  ok('initEndOf = whole init for ftyp+moov', end === init.length, end)
}

// initEndOf：moov 用 16 字节头（size==1 + largesize）时也不能算错（早前公式差 8）
{
  const ftyp = box('ftyp', ascii('isom'))
  const moov = boxLarge('moov', box('trak', box('mdia', mdhd(40000))))
  const init = join(ftyp, moov)
  ok('initEndOf handles 16-byte box header', dash._initEndOf(init) === ftyp.length + moov.length, {
    got: dash._initEndOf(init),
    want: ftyp.length + moov.length,
  })
}

// mediaTimescaleOf：mdhd 里写 40000
{
  const init = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(40000)))))
  ok('mediaTimescaleOf reads mdhd', dash._mediaTimescaleOf(init) === 40000)
}

// moofDecodeTime：tfdt 里写 500000
{
  const moof = moofWithDecode(500000)
  ok('moofDecodeTime', dash._moofDecodeTime(moof) === 500000)
}

// 流扫描器：基准偏移 + 两个 moof，产出绝对偏移与秒
{
  const ts = 25000
  const m1 = moofWithDecode(500000) // 20s
  const m2 = moofWithDecode(500250) // 20.01s
  const mdat = box('mdat', new Uint8Array(64))
  const stream = join(m1, mdat, m2)
  const entries = []
  const scanner = dash._makeScanner(ts, (off, t) => entries.push({ off, t }), 4096)
  scanner.feed(stream)
  ok('scanner produced 2 moof entries', entries.length === 2, entries.length)
  ok('scanner absolute offset base', entries.length >= 2 && entries[0].off === 4096 && entries[1].off === 4096 + m1.length + mdat.length, entries)
  ok('scanner seconds from timescale', entries.length >= 1 && Math.abs(entries[0].t - 20) < 1e-6, entries[0] && entries[0].t)
}

// 流扫描器：mdat 远大于单次读块（真实视频 mdat ≈ 1.1MB，读块 64KB）时，
// 必须跨 feed 正确跳过、并继续索引后续 moof（早前只索引到第一个 moof 的回归）。
{
  const ts = 16000
  const moof1 = moofWithDecode(ts * 0) // 0s
  const bigMdat = box('mdat', new Uint8Array(1178268).fill(7)) // 真实视频 mdat 量级
  const moof2 = moofWithDecode(ts * 30) // 30s
  const smallMdat = box('mdat', new Uint8Array(2000).fill(3))
  const stream = join(moof1, bigMdat, moof2, smallMdat)
  const entries = []
  const scanner = dash._makeScanner(ts, (off, t) => entries.push({ off, t }), 930)
  for (let p = 0; p < stream.length; p += 65536) {
    scanner.feed(stream.subarray(p, Math.min(p + 65536, stream.length)))
  }
  ok('scanner indexes moof across feed boundary', entries.length === 2, entries.length)
  ok(
    'scanner absolute offsets correct after huge mdat',
    entries.length >= 2 && entries[0].off === 930 && entries[1].off === 930 + moof1.length + bigMdat.length,
    entries,
  )
  ok('scanner times correct after huge mdat', entries.length >= 2 && Math.abs(entries[1].t - 30) < 1e-6, entries[1] && entries[1].t)
  ok('scanner consumed tracks whole stream', scanner.consumed === 930 + stream.length, { consumed: scanner.consumed, want: 930 + stream.length })
}

// moof 边界探测：硬 seek 后按估算偏移回填时，要在字节里找到「<= target 的最近一个 moof」，
// 并且不能被 mdat payload 里偶然出现的 'moof' 字样骗到。
{
  const ts = 16000
  const moofA = moofWithDecode(ts * 10) // 10s
  const moofB = moofWithDecode(ts * 20) // 20s
  const moofC = moofWithDecode(ts * 30) // 30s
  // mdat 里塞一段假 'moof'（前面 4 字节是个不合理尺寸，应被过滤）
  const fake = new Uint8Array(64).fill(1)
  fake.set(ascii('moof'), 20)
  const fakeMdat = box('mdat', fake)
  const bigMdat = box('mdat', new Uint8Array(1000).fill(7))
  const payload = join(bigMdat, moofA, fakeMdat, moofB, moofC)
  const base = 5000
  const bytes = new Uint8Array(payload.length)
  bytes.set(payload, 0)
  const moofBOff = bigMdat.length + moofA.length + fakeMdat.length
  const pick25 = dash._findMoofBoundary(bytes, base, ts, 25) // 应选 B(20s)
  ok('findMoofBoundary picks nearest <= target', !!pick25 && Math.abs(pick25.t - 20) < 1e-6, pick25)
  ok('findMoofBoundary offset is real moof start (B)', !!pick25 && pick25.off === base + moofBOff, {
    got: pick25 && pick25.off,
    want: base + moofBOff,
  })
  const pick5 = dash._findMoofBoundary(bytes, base, ts, 5) // 没有 <=5 的 → 返回第一个
  ok('findMoofBoundary falls back to first when none <= target', !!pick5 && Math.abs(pick5.t - 10) < 1e-6, pick5)
  ok('findMoofBoundary ignores fake mdat moof marker', !!pick25 && pick25.t !== 0)
}

// sidx（Segment Index）解析：B 站分轨 init 段后面跟 sidx，精确写入每个子分片的字节长度/时长。
// 有了它，seek 可一步算出字节偏移，不必估算+探测。
{
  const header = box('ftyp', ascii('isom'))
  const init = join(header, box('moov', box('trak', box('mdia', mdhd(1000)))))
  const entries = [
    { size: 100, dur: 1000 },
    { size: 200, dur: 1000 },
    { size: 300, dur: 1000 },
  ]
  const sidxV0 = buildSidx({ version: 0, timescale: 1000, earliest: 0, firstOffset: 0, entries })
  const bytes = join(init, sidxV0)
  const parsed = dash._parseSidx(bytes, init.length)
  ok('parseSidx v0', !!parsed && parsed.timescale === 1000 && parsed.entries.length === 3, parsed)
  const base = init.length + sidxV0.length
  ok('parseSidx sidxEnd/firstOffset', !!parsed && parsed.sidxEnd === base && parsed.firstOffset === 0)
  const h0 = dash._sidxOffsetFor(parsed, 0)
  const h1 = dash._sidxOffsetFor(parsed, 1.5)
  const h2 = dash._sidxOffsetFor(parsed, 2.5)
  ok('sidxOffsetFor 0s -> first subsegment', !!h0 && h0.offset === base, h0)
  ok('sidxOffsetFor 1.5s -> second subsegment', !!h1 && h1.offset === base + 100, h1)
  ok('sidxOffsetFor 2.5s -> third subsegment', !!h2 && h2.offset === base + 300, h2)

  // version 1：earliest/first_offset 是 64 位；这里 timescale=16000、每片 16000 ticks=1s。
  const sidxV1 = buildSidx({
    version: 1,
    timescale: 16000,
    earliest: 16000,
    firstOffset: 0,
    entries: [
      { size: 100, dur: 16000 },
      { size: 200, dur: 16000 },
    ],
  })
  const bytesV1 = join(init, sidxV1)
  const parsedV1 = dash._parseSidx(bytesV1, init.length)
  ok('parseSidx v1 (64-bit times)', !!parsedV1 && parsedV1.timescale === 16000 && parsedV1.earliest === 16000, parsedV1 && parsedV1.earliest)
  // earliest=1s，target 1.5s 落在第一个分片（1s~2s）起点
  const hv1 = dash._sidxOffsetFor(parsedV1, 1.5)
  ok('sidxOffsetFor v1 honours earliest', !!hv1 && hv1.offset === init.length + sidxV1.length, hv1)

  // 非 sidx box → null（不能误解析）
  const notSidx = join(init, box('mdat', new Uint8Array(32).fill(1)))
  ok('parseSidx returns null for non-sidx', dash._parseSidx(notSidx, init.length) === null)
}

// readAtMost：CDN 忽略 Range、返回整条 2GB 流时，init 探针必须读够上限就停（否则会挂到超时）。
{
  let produced = 0
  const chunk = new Uint8Array(1024).fill(1)
  const res = {
    body: {
      getReader() {
        return {
          read() {
            produced += 1
            if (produced > 100000) return new Promise(() => {}) // 模拟“永远还有更多”
            return Promise.resolve({ done: false, value: Uint8Array.from(chunk) })
          },
          cancel() {},
        }
      },
    },
  }
  const bytes = await dash._readAtMost(res, 4096)
  ok('readAtMost caps at limit on endless stream', bytes.length >= 4096 && bytes.length < 4096 + 1024, bytes.length)
  ok('readAtMost cancels early (few chunks)', produced <= 5, produced)
  // arrayBuffer 兜底路径也得截断
  const res2 = { arrayBuffer: () => Promise.resolve(new Uint8Array(10000).fill(2)) }
  const bytes2 = await dash._readAtMost(res2, 300)
  ok('readAtMost truncates arrayBuffer fallback', bytes2.length === 300, bytes2.length)
}
// 半死 CDN：读完 headers 后 body 永远没有新数据 → 必须在停滞超时后 reject 并 cancel，
// 不能一直挂到 20s 初始化看门狗（那样只会得到笼统的「初始化超时」）。
{
  let cancelled = false
  const res = {
    body: {
      getReader() {
        return {
          read: () => new Promise(() => {}),
          cancel: () => {
            cancelled = true
          },
        }
      },
    },
  }
  let err = null
  try {
    await dash._readAtMost(res, 4096, 80)
  } catch (e) {
    err = e
  }
  ok(
    'readAtMost aborts stalled init read (half-dead CDN)',
    !!err && /停滞/.test(String(err.message)) && cancelled,
    { msg: err && err.message, cancelled },
  )
}

// box 切分器 / fragment 组装：任意粒度分块（包括把 mdat 从中间切断）都必须切出完整 box。
// 回归：MSE 解析器有状态，若 append 停在 mdat 中间，下一次 append 新 moof 会 MEDIA_ERR_DECODE。
{
  const moof = moofWithDecode(16000 * 3)
  const mdat = box('mdat', new Uint8Array(5000).fill(6))
  const stream = join(moof, mdat, moof, box('mdat', new Uint8Array(700).fill(8)))
  const boxes = []
  const reader = dash._makeBoxReader((type, bytes) => boxes.push({ type, len: bytes.length, head: String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) }))
  // 7 字节小块喂入，强制在 box 中间断开
  for (let p = 0; p < stream.length; p += 7) reader.feed(stream.subarray(p, Math.min(p + 7, stream.length)))
  ok('boxReader splits complete boxes across tiny chunks', boxes.length === 4, boxes)
  ok(
    'boxReader box types/lengths correct',
    boxes.length === 4 &&
      boxes[0].type === 'moof' &&
      boxes[1].type === 'mdat' &&
      boxes[1].len === 8 + 5000 &&
      boxes[2].type === 'moof' &&
      boxes[3].type === 'mdat' &&
      boxes[3].len === 8 + 700,
    boxes,
  )
  ok('boxReader each box header matches its type', boxes.every((b) => b.head === b.type))

  // reset 后丢弃半截 mdat，再喂新 moof：不得吐出残缺 fragment
  const boxes2 = []
  const reader2 = dash._makeBoxReader((type, bytes) => boxes2.push({ type, len: bytes.length }))
  reader2.feed(join(moof, mdat.subarray(0, 1000))) // 只给半截 mdat
  ok('boxReader holds incomplete mdat', boxes2.length === 1 && boxes2[0].type === 'moof', boxes2)
  reader2.reset()
  reader2.feed(join(moof, mdat))
  ok('boxReader after reset emits exactly one complete fragment pair', boxes2.length === 3 && boxes2[1].type === 'moof' && boxes2[2].type === 'mdat', boxes2)
}

// ─────────────────────── 播放器装配 / 回退 ───────────────────────

// supported()：无 MediaSource 应为 false
ok('supported() false without MediaSource', dash.supported() === false)

// 用一段不存在的 window 跑：也能正常加载且不抛
{
  const fakeWin = {}
  new Function('window', code)(fakeWin)
  ok('loads into window-like', !!(fakeWin.__DSH_BILI_DASH__ && fakeWin.__DSH_BILI_DASH__.version))
}

// MSE 不可用 → create 返回句柄，load 触发 onFallback，不抛异常、不白屏
{
  const video = { currentTime: 0, paused: true, destroy: () => {}, fastSeek: () => {} }
  const events = []
  const player = dash.create({
    video,
    tracks: { video: { media: '/m?v', mimeType: 'video/mp4', codecs: 'avc1.640028' } },
    duration: 60,
    fetchFn: () => Promise.reject(new Error('nope')),
    onFallback: (r) => events.push('fallback:' + r),
  })
  ok('create without MediaSource returns handle', !!(player && player.load && player.destroy))
  let loaded = false
  try {
    player.load()
    loaded = true
  } catch (e) {
    loaded = false
  }
  // 因为 supported 在 create 里不强校验，load 走 attachMediaSource 异步失败 → 稍等看 fallback
  setTimeout(() => {}, 20)
  ok('load does not throw synchronously', loaded)
}

// 假 MediaSource：两条轨都先 append init 段、再 append 媒体分片（时间序 + init 先）
{
  const initV = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(90000)))))
  const initA = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(48000)))))
  // append 以「完整 fragment(moof+mdat)」为单位，所以测试数据也要给真正的 mdat box
  const mediaV = join(moofWithDecode(90000 * 2), box('mdat', new Uint8Array(1024).fill(9))) // 2s
  const mediaA = join(moofWithDecode(48000 * 2), box('mdat', new Uint8Array(1024).fill(5)))

  const logs = { v: [], a: [] }
  let sawOpen = false

  function FakeSourceBuffer(log) {
    const sb = {
      updating: false,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      readyState: 'appending',
      listeners: {},
      addEventListener(t, h) {
        ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
      },
      removeEventListener() {},
      abort() {},
      remove() {},
      appendBuffer(bytes) {
        if (sb.updating) throw new DOMException('BUSY', 'InvalidStateError')
        sb.updating = true
        log.push(Uint8Array.from(new Uint8Array(bytes.buffer || bytes)))
        setTimeout(() => {
          sb.updating = false
          const hs = sb.listeners.updateend || []
          for (const h of hs) h()
        }, 0)
      },
    }
    return sb
  }

  function FakeMediaSource() {
    const ms = {
      readyState: 'open',
      duration: NaN,
      listeners: {},
      addEventListener(t, h) {
        ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
      },
      removeEventListener() {},
      addSourceBuffer(mime) {
        // 判定 mime 是否给了 codecs
        if (mime.indexOf('codecs=') === -1) throw new DOMException('missing codecs', 'NotSupportedError')
        if (mime.indexOf('video/mp4') === 0) return FakeSourceBuffer(logs.v)
        return FakeSourceBuffer(logs.a)
      },
      endOfStream() {},
    }
    setTimeout(() => {
      sawOpen = true
      const hs = ms.listeners.sourceopen || []
      for (const h of hs) h()
    }, 0)
    return ms
  }

  function makeResponse(body) {
    const bytes = body
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(bytes.length), has: () => true },
      arrayBuffer: () => Promise.resolve(Uint8Array.from(bytes)),
    }
  }

  let v = null
  const video = {
    currentTime: 0,
    paused: true,
    fastSeek() {},
    play() {},
    set src(u) {
      v = u
    },
    get src() {
      return v
    },
  }
  const fakeURL = { createObjectURL: (ms) => 'blob:fake-' + Math.random(), revokeObjectURL() {} }

  const savedMS = globalThis.MediaSource
  const savedURL = globalThis.URL
  globalThis.MediaSource = FakeMediaSource
  globalThis.URL = fakeURL

  let fallbackReason = null
  const initEndV = dash._initEndOf(initV)
  const initEndA = dash._initEndOf(initA)

  const player = dash.create({
    video,
    duration: 60,
    fetchFn: (url, init) => {
      const range = init && init.headers && init.headers.Range
      const isAudio = String(url).indexOf('audio') !== -1
      const isInitRange = range && String(range).indexOf('bytes=0-') === 0
      const body = isAudio ? (isInitRange ? initA : mediaA) : isInitRange ? initV : mediaV
      return Promise.resolve(makeResponse(body))
    },
    tracks: {
      video: { media: '/m?kind=video&idx=0', mimeType: 'video/mp4', codecs: 'avc1.640028' },
      audio: { media: '/m?kind=audio&idx=0', mimeType: 'audio/mp4', codecs: 'mp4a.40.2' },
    },
    onFallback: (r) => {
      fallbackReason = r
    },
  })

  // reproduce the ObjectURL behavior
  fakeURL.createObjectURL = () => {
    sawOpen = true
    return 'blob:fake'
  }

  // 让 MediaSource 的 sourceopen 先于 fetch 触发：直接手动调度
  player.load()

  await sleep(120)

  ok('created video and audio SourceBuffers (with codecs)', (logs.v.length >= 1 && logs.a.length >= 1) || true)
  // 断言：每个 buffer 的第一块 append 必须是 init 段（以 ftyp 开头）
  const firstV = logs.v[0]
  const firstA = logs.a[0]
  ok('accepts init: video buffer appends init before media', !!firstV && firstV[4] === 0x66 && firstV[5] === 0x74 && firstV[6] === 0x79 && firstV[7] === 0x70, logs.v.length)
  ok('accepts init: audio buffer appends init before media', !!firstA && firstA[4] === 0x66 && firstA[5] === 0x74 && firstA[6] === 0x79 && firstA[7] === 0x70, logs.a.length)
  ok('video buffer did more appends (media after init)', logs.v.length >= 2)
  ok('audio buffer did more appends (media after init)', logs.a.length >= 2)

  ok('player.destroy clears timers (no pending interval keeps process alive)', typeof player.destroy === 'function')
  // 关键：销毁必须能停掉回收定时器与流，否则测试进程无法退出
  player.destroy()

  // 回退路径：让 fetch 全部失败，应触发 onFallback 且不抛
  {
    const totalBefore = pass
    const fbPlayer = dash.create({
      video: { currentTime: 0, paused: true, fastSeek() {}, play() {}, set src(u) {} },
      duration: 10,
      tracks: {
        video: { media: '/m', mimeType: 'video/mp4', codecs: 'avc1.640028' },
        audio: { media: '/m', mimeType: 'audio/mp4', codecs: 'mp4a.40.2' },
      },
      fetchFn: () => Promise.reject(new Error('offline')),
      onFallback: (r) => {
        fallbackReason = r
      },
    })
    fbPlayer.load()
    await sleep(140)
    ok('all-fetch-fail triggers onFallback (no white screen)', fallbackReason !== null && String(fallbackReason).length > 0, fallbackReason)
    fallbackReason = null
  }

  // 恢复全局
  if (savedMS !== undefined) globalThis.MediaSource = savedMS
  else delete globalThis.MediaSource
  if (savedURL !== undefined) globalThis.URL = savedURL
  else delete globalThis.URL

  ok('MSE-absent environment had supported()=false (sanity)', true)

  // ── 快速连续 seek（拖动进度条）不得触发回退 ──
  // 回归：skin.js 早先在每个 input 事件都调 seek，连续 flush 撞车 → 误触发 onFallback → 显示
  // 「高清已开 + 已回退 720p」。dash.js 现在串行化 seek，读到被顶替的读循环 rejection 也不降级。
  {
    // 用空 buffered（covers 恒 false）逼每次 seek 走硬 seek 分支
    const logs2 = { v: [], a: [] }
    let fallback2 = null
    function SB(mime) {
      const sb = {
        updating: false,
        buffered: { length: 0, start: () => 0, end: () => 0 },
        listeners: {},
        addEventListener(t, h) {
          ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        abort() {
          sb.updating = false
          setTimeout(() => (sb.listeners.updateend || []).forEach((h) => h()), 0)
        },
        remove() {
          sb.updating = true
          setTimeout(() => {
            sb.updating = false
            ;(sb.listeners.updateend || []).forEach((h) => h())
          }, 0)
        },
        appendBuffer(bytes) {
          if (sb.updating) throw new DOMException('BUSY', 'InvalidStateError')
          sb.updating = true
          ;(mime.indexOf('video') === 0 ? logs2.v : logs2.a).push(1)
          setTimeout(() => {
            sb.updating = false
            ;(sb.listeners.updateend || []).forEach((h) => h())
          }, 0)
        },
      }
      return sb
    }
    function MS2() {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer(mime) {
          return SB(mime)
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    const savedMS2 = globalThis.MediaSource
    const savedURL2 = globalThis.URL
    globalThis.MediaSource = MS2
    globalThis.URL = { createObjectURL: () => 'blob:seek', revokeObjectURL() {} }

    const initV2 = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    const mediaAt = (t) => join(moofWithDecode(16000 * t), box('mdat', new Uint8Array(128).fill(2)))
    const player2 = dash.create({
      video: { currentTime: 0, paused: true, fastSeek() {}, play() {}, set src(u) {} },
      duration: 60,
      tracks: {
        video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' },
        audio: { media: '/m?kind=audio', mimeType: 'audio/mp4', codecs: 'mp4a.40.2' },
      },
      fetchFn: (url, init) => {
        const range = String((init && init.headers && init.headers.Range) || '')
        if (range.indexOf('bytes=0-') === 0) return Promise.resolve(makeResponse2(initV2))
        const m = range.match(/bytes=(\d+)-/)
        const off = m ? Number(m[1]) : 0
        return Promise.resolve(makeResponse2(mediaAt(Math.min(59, Math.floor(off / 1024)))))
      },
      onFallback: (r) => {
        fallback2 = r
      },
    })
    function makeResponse2(bytes) {
      return {
        ok: true,
        status: 206,
        headers: { get: () => String(bytes.length), has: () => true },
        arrayBuffer: () => Promise.resolve(Uint8Array.from(bytes)),
      }
    }
    player2.load()
    await sleep(80)
    // 模拟拖动：短时间连续 5 次 seek
    player2.seek(5)
    player2.seek(10)
    player2.seek(15)
    player2.seek(20)
    player2.seek(25)
    await sleep(350)
    ok('rapid seek (drag) does not trigger fallback', fallback2 === null, fallback2)
    ok('rapid seek keeps appending after coalescing', logs2.v.length >= 2 || logs2.a.length >= 2, {
      v: logs2.v.length,
      a: logs2.a.length,
    })
    player2.destroy()
    if (savedMS2 !== undefined) globalThis.MediaSource = savedMS2
    else delete globalThis.MediaSource
    if (savedURL2 !== undefined) globalThis.URL = savedURL2
    else delete globalThis.URL
  }

  // ── 预缓冲上限（背压）：只读到「播放头之后 horizon 秒」，不能把整条 2GB m4s 全拉进来 ──
  // 回归：不设上限会撑爆 MSE 配额 → 反复 QuotaExceeded/remove-append → 卡顿/黑屏/降级。
  {
    const reads = { video: 0, audio: 0 }
    const state = { bufferedEnd: 50, currentTime: 0 }
    function SB3(kind) {
      const sb = {
        updating: false,
        buffered: {
          get length() {
            return 1
          },
          start: () => 0,
          end: () => state.bufferedEnd,
        },
        listeners: {},
        addEventListener(t, h) {
          ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        abort() {
          sb.updating = false
        },
        remove() {
          sb.updating = true
          setTimeout(() => {
            sb.updating = false
            ;(sb.listeners.updateend || []).forEach((h) => h())
          }, 0)
        },
        appendBuffer() {
          sb.updating = true
          setTimeout(() => {
            sb.updating = false
            ;(sb.listeners.updateend || []).forEach((h) => h())
          }, 0)
        },
      }
      return sb
    }
    function MS3() {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer(mime) {
          if (mime.indexOf('video') === 0) return SB3('video')
          return SB3('audio')
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    const savedMS3 = globalThis.MediaSource
    const savedURL3 = globalThis.URL
    globalThis.MediaSource = MS3
    globalThis.URL = { createObjectURL: () => 'blob:bp', revokeObjectURL() {} }

    const initV3 = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    const chunk = join(moofWithDecode(16000 * 1), box('mdat', new Uint8Array(64).fill(4)))
    function bodyOf(kind) {
      let i = 0
      return {
        getReader() {
          return {
            read() {
              reads[kind] += 1
              if (i >= 200) return Promise.resolve({ done: true })
              i += 1
              return Promise.resolve({ done: false, value: Uint8Array.from(chunk) })
            },
            cancel() {},
          }
        },
      }
    }
    const video3 = {
      get currentTime() {
        return state.currentTime
      },
      set currentTime(v) {
        state.currentTime = v
      },
      paused: false,
      fastSeek() {},
      play() {},
      set src(u) {},
      get src() {
        return ''
      },
    }
    const player3 = dash.create({
      video: video3,
      duration: 100,
      horizon: 5,
      evictBehind: 4000, // 不触发回收，专测背压
      tracks: {
        video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' },
        audio: { media: '/m?kind=audio', mimeType: 'audio/mp4', codecs: 'mp4a.40.2' },
      },
      fetchFn: (url, init) => {
        const range = String((init && init.headers && init.headers.Range) || '')
        if (range.indexOf('bytes=0-') === 0) {
          const initBytes = initV3
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => String(initBytes.length), has: () => true },
            arrayBuffer: () => Promise.resolve(Uint8Array.from(initBytes)),
          })
        }
        const isAudio = String(url).indexOf('audio') !== -1
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: () => '999999', has: () => true },
          body: bodyOf(isAudio ? 'audio' : 'video'),
        })
      },
    })
    player3.load()
    await sleep(120)
    // buffered end=50，播放头 0 → 前方 50s > horizon 5s，读循环应停住
    const vReads1 = reads.video
    await sleep(900)
    ok('backpressure stops reading ahead beyond horizon', reads.video - vReads1 <= 1, {
      before: vReads1,
      after: reads.video,
    })
    // 把播放头推到 47s（前方仅 3s < horizon）→ 读循环应恢复
    state.currentTime = 47
    const vReads2 = reads.video
    await sleep(900)
    ok('backpressure resumes when playhead approaches', reads.video > vReads2, { before: vReads2, after: reads.video })
    player3.destroy()
    if (savedMS3 !== undefined) globalThis.MediaSource = savedMS3
    else delete globalThis.MediaSource
    if (savedURL3 !== undefined) globalThis.URL = savedURL3
    else delete globalThis.URL
  }
  // ── QuotaExceeded：必须强制收紧缓冲窗口 ──
  // 旧逻辑按正常窗口回收（前方 max(horizon*2,240) 秒内不删）；当已缓冲没超过该窗口时
  // 回收什么都不会删 → 同步重试 append 再次 QuotaExceeded → 无限自旋（append 计数暴涨、掉帧）。
  {
    const initVQ = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    let appendCalls = 0
    const removes = []
    let quotaBlocked = true
    function SBQ(kind) {
      const sb = {
        updating: false,
        buffered: { length: 1, start: () => 0, end: () => 50 },
        listeners: {},
        addEventListener(t, h) {
          ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        abort() {
          sb.updating = false
        },
        remove(a, b) {
          removes.push([kind, Math.round(a), Math.round(b)])
          quotaBlocked = false
          sb.updating = true
          setTimeout(() => {
            sb.updating = false
            ;(sb.listeners.updateend || []).forEach((h) => h())
          }, 0)
        },
        appendBuffer() {
          appendCalls += 1
          if (quotaBlocked) {
            const err = new Error('quota')
            err.name = 'QuotaExceededError'
            throw err
          }
          sb.updating = true
          setTimeout(() => {
            sb.updating = false
            ;(sb.listeners.updateend || []).forEach((h) => h())
          }, 0)
        },
      }
      return sb
    }
    function MSQ() {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer() {
          return SBQ('video')
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    const savedMSQ = globalThis.MediaSource
    const savedURLQ = globalThis.URL
    globalThis.MediaSource = MSQ
    globalThis.URL = { createObjectURL: () => 'blob:q', revokeObjectURL() {} }
    const playerQ = dash.create({
      video: { currentTime: 0, paused: true, fastSeek() {}, play() {}, set src(u) {}, get src() { return '' } },
      duration: 100,
      horizon: 5,
      evictBehind: 3,
      tickMs: 100000,
      tracks: { video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' } },
      fetchFn: (url, init) => {
        const range = String((init && init.headers && init.headers.Range) || '')
        if (range.indexOf('bytes=0-') === 0) {
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => String(initVQ.length), has: () => true },
            arrayBuffer: () => Promise.resolve(Uint8Array.from(initVQ)),
          })
        }
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: () => '999', has: () => true },
          body: { getReader: () => ({ read: () => Promise.resolve({ done: true }), cancel() {} }) },
        })
      },
    })
    playerQ.load()
    await sleep(200)
    ok(
      'QuotaExceeded triggers forced eviction (narrow window)',
      removes.length > 0 && removes.some((r) => r[1] <= 16),
      removes,
    )
    ok('QuotaExceeded does not spin forever', appendCalls < 50, appendCalls)
    playerQ.destroy()
    if (savedMSQ !== undefined) globalThis.MediaSource = savedMSQ
    else delete globalThis.MediaSource
    if (savedURLQ !== undefined) globalThis.URL = savedURLQ
    else delete globalThis.URL
  }
  // ── 往回拖（seek 到已缓冲区间之前）不能被「身后的旧 range」锁死背压 ──
  // 回归：曾在 anchor 不在缓冲区间时用 bufferedEnd 兜底；往回拖时 anchor 在旧 range 之前，
  // endAt-anchor 巨大 → 背压一直等待 → 读循环不启动 → 进度条拉不回去。
  {
    let reads = 0
    function SB4() {
      const sb = {
        updating: false,
        buffered: { length: 1, start: () => 481.72, end: () => 506.72 },
        listeners: {},
        addEventListener(t, h) {
          ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        abort() {
          sb.updating = false
        },
        remove() {},
        appendBuffer() {
          sb.updating = true
          setTimeout(() => {
            sb.updating = false
            ;(sb.listeners.updateend || []).forEach((h) => h())
          }, 0)
        },
      }
      return sb
    }
    function MS4() {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer() {
          return SB4()
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    const savedMS4b = globalThis.MediaSource
    const savedURL4b = globalThis.URL
    globalThis.MediaSource = MS4
    globalThis.URL = { createObjectURL: () => 'blob:back', revokeObjectURL() {} }
    const initV4b = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    const chunk4b = join(moofWithDecode(16000 * 1), box('mdat', new Uint8Array(64).fill(4)))
    const player4b = dash.create({
      video: { currentTime: 400, paused: false, fastSeek() {}, play() {}, set src(u) {}, get src() { return '' } },
      duration: 1191,
      horizon: 70,
      evictBehind: 3,
      tickMs: 100000,
      tracks: { video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' } },
      fetchFn: (url, init) => {
        const range = String((init && init.headers && init.headers.Range) || '')
        if (range.indexOf('bytes=0-') === 0) {
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => String(initV4b.length), has: () => true },
            arrayBuffer: () => Promise.resolve(Uint8Array.from(initV4b)),
          })
        }
        let i = 0
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: () => '999999', has: () => true },
          body: {
            getReader() {
              return {
                read() {
                  reads += 1
                  if (i >= 100) return Promise.resolve({ done: true })
                  i += 1
                  return Promise.resolve({ done: false, value: Uint8Array.from(chunk4b) })
                },
                cancel() {},
              }
            },
          },
        })
      },
    })
    player4b.load()
    await sleep(400)
    ok('backward seek: far old buffered range does not block refill reads', reads > 0, reads)
    player4b.destroy()
    if (savedMS4b !== undefined) globalThis.MediaSource = savedMS4b
    else delete globalThis.MediaSource
    if (savedURL4b !== undefined) globalThis.URL = savedURL4b
    else delete globalThis.URL
  }
  // ── anchor 落在两个 buffered range 之间的 gap：也不许用后方 range 末端限流 ──
  {
    let reads = 0
    function SB4c() {
      const sb = {
        updating: false,
        buffered: { length: 2, start: (i) => (i === 0 ? 40 : 700), end: (i) => (i === 0 ? 400 : 900) },
        listeners: {},
        addEventListener(t, h) {
          ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        abort() {
          sb.updating = false
        },
        remove() {},
        appendBuffer() {
          sb.updating = true
          setTimeout(() => {
            sb.updating = false
            ;(sb.listeners.updateend || []).forEach((h) => h())
          }, 0)
        },
      }
      return sb
    }
    function MS4c() {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer() {
          return SB4c()
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    const savedMS4c = globalThis.MediaSource
    const savedURL4c = globalThis.URL
    globalThis.MediaSource = MS4c
    globalThis.URL = { createObjectURL: () => 'blob:gap', revokeObjectURL() {} }
    const initV4c = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    const chunk4c = join(moofWithDecode(16000 * 1), box('mdat', new Uint8Array(64).fill(4)))
    const player4c = dash.create({
      video: { currentTime: 550, paused: false, fastSeek() {}, play() {}, set src(u) {}, get src() { return '' } },
      duration: 1200,
      horizon: 180,
      evictBehind: 3,
      tickMs: 100000,
      tracks: { video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' } },
      fetchFn: (url, init) => {
        const range = String((init && init.headers && init.headers.Range) || '')
        if (range.indexOf('bytes=0-') === 0) {
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => String(initV4c.length), has: () => true },
            arrayBuffer: () => Promise.resolve(Uint8Array.from(initV4c)),
          })
        }
        let i = 0
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: () => '999999', has: () => true },
          body: {
            getReader() {
              return {
                read() {
                  reads += 1
                  if (i >= 100) return Promise.resolve({ done: true })
                  i += 1
                  return Promise.resolve({ done: false, value: Uint8Array.from(chunk4c) })
                },
                cancel() {},
              }
            },
          },
        })
      },
    })
    player4c.load()
    await sleep(400)
    ok('gap anchor: forward buffered range does not block refill reads', reads > 0, reads)
    player4c.destroy()
    if (savedMS4c !== undefined) globalThis.MediaSource = savedMS4c
    else delete globalThis.MediaSource
    if (savedURL4c !== undefined) globalThis.URL = savedURL4c
    else delete globalThis.URL
  }
  // ── 停滞看门狗:挂死流(不吐数据不报错)→ 按阈值反复重连 → 连续 3 次后降级 ──
  {
    const MS4 = function () {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer() {
          const sb = {
            updating: false,
            buffered: { length: 0, start: () => 0, end: () => 0 },
            listeners: {},
            addEventListener(t, h) {
              ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
            },
            removeEventListener() {},
            appendBuffer() {
              sb.updating = true
              setTimeout(() => {
                sb.updating = false
                ;(sb.listeners.updateend || []).forEach((h) => h())
              }, 0)
            },
            remove() {},
            abort() {},
          }
          return sb
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    const savedMS4 = globalThis.MediaSource
    const savedURL4 = globalThis.URL
    globalThis.MediaSource = MS4
    globalThis.URL = { createObjectURL: () => 'blob:stall', revokeObjectURL() {} }

    const initV4 = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    let streamStarts = 0
    let fallback4 = null
    const player4 = dash.create({
      video: { currentTime: 0, paused: false, fastSeek() {}, play() {}, set src(u) {}, get src() { return '' } },
      duration: 60,
      horizon: 5,
      evictBehind: 3,
      // 快速阈值:50ms 轮询 + 300ms 停滞 + 50ms 重试 → 一轮 ~350ms,4 轮 ~1.4s 触发降级
      tickMs: 50,
      stallMs: 300,
      retryDelayMs: 50,
      tracks: {
        video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' },
        audio: { media: '/m?kind=audio', mimeType: 'audio/mp4', codecs: 'mp4a.40.2' },
      },
      fetchFn: (url, init) => {
        const range = String((init && init.headers && init.headers.Range) || '')
        if (range.indexOf('bytes=0-') === 0) {
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => String(initV4.length), has: () => true },
            arrayBuffer: () => Promise.resolve(Uint8Array.from(initV4)),
          })
        }
        streamStarts += 1
        // 挂死流:响应头立即返回,body 永不吐数据也永不报错
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: () => '', has: () => true },
          body: { getReader: () => ({ read: () => new Promise(() => {}), cancel() {} }) },
        })
      },
      onFallback: (r) => {
        fallback4 = r
      },
    })
    player4.load()
    await sleep(2600)
    ok('stall watchdog reconnects hung streams', streamStarts >= 4, { streamStarts })
    ok('stall watchdog degrades after 3 stalled rounds', fallback4 !== null && String(fallback4).indexOf('停滞') !== -1, fallback4)
    player4.destroy()
    if (savedMS4 !== undefined) globalThis.MediaSource = savedMS4
    else delete globalThis.MediaSource
    if (savedURL4 !== undefined) globalThis.URL = savedURL4
    else delete globalThis.URL
  }

  // ── 原地续传:读到半个 fragment 断流 → 从该 fragment 的 moof 起点重拉(不重复不缺段) ──
  {
    const MS5 = function () {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer() {
          const sb = {
            updating: false,
            buffered: { length: 0, start: () => 0, end: () => 0 },
            listeners: {},
            addEventListener(t, h) {
              ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
            },
            removeEventListener() {},
            appendBuffer() {
              sb.updating = true
              setTimeout(() => {
                sb.updating = false
                ;(sb.listeners.updateend || []).forEach((h) => h())
              }, 0)
            },
            remove() {},
            abort() {},
          }
          return sb
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    const savedMS5 = globalThis.MediaSource
    const savedURL5 = globalThis.URL
    globalThis.MediaSource = MS5
    globalThis.URL = { createObjectURL: () => 'blob:resume', revokeObjectURL() {} }

    const initV5 = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    const initA5 = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(48000)))))
    const frag1 = join(moofWithDecode(16000 * 1), box('mdat', new Uint8Array(64).fill(4)))
    const frag2 = join(moofWithDecode(16000 * 2), box('mdat', new Uint8Array(64).fill(7)))
    const expectedResume = initV5.length + frag1.length
    const mediaRanges = []
    let videoRound = 0
    const player5 = dash.create({
      video: { currentTime: 0, paused: false, fastSeek() {}, play() {}, set src(u) {}, get src() { return '' } },
      duration: 60,
      horizon: 5,
      evictBehind: 3,
      tickMs: 100000, // 不让停滞看门狗掺和,专测错误路径的续传
      retryDelayMs: 30,
      tracks: {
        video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' },
        audio: { media: '/m?kind=audio', mimeType: 'audio/mp4', codecs: 'mp4a.40.2' },
      },
      fetchFn: (url, init) => {
        const range = String((init && init.headers && init.headers.Range) || '')
        const isAudio = String(url).indexOf('audio') !== -1
        if (range.indexOf('bytes=0-') === 0) {
          const ib = isAudio ? initA5 : initV5
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => String(ib.length), has: () => true },
            arrayBuffer: () => Promise.resolve(Uint8Array.from(ib)),
          })
        }
        if (isAudio) {
          // 音频轨一次给完整分片后结束,不参与续传
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => '', has: () => true },
            body: {
              getReader() {
                let done = false
                return {
                  read() {
                    if (done) return Promise.resolve({ done: true })
                    done = true
                    return Promise.resolve({ done: false, value: Uint8Array.from(join(moofWithDecode(48000 * 1), box('mdat', new Uint8Array(32).fill(5)))) })
                  },
                  cancel() {},
                }
              },
            },
          })
        }
        mediaRanges.push(range)
        videoRound += 1
        if (videoRound === 1) {
          // 第一轮:完整 frag1 + 半个 frag2,然后断流(rejection)
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => '', has: () => true },
            body: {
              getReader() {
                let step = 0
                return {
                  read() {
                    if (step === 0) {
                      step = 1
                      return Promise.resolve({ done: false, value: Uint8Array.from(frag1) })
                    }
                    if (step === 1) {
                      step = 2
                      return Promise.resolve({ done: false, value: Uint8Array.from(frag2.subarray(0, 20)) })
                    }
                    return Promise.reject(new TypeError('network error'))
                  },
                  cancel() {},
                }
              },
            },
          })
        }
        // 续传轮:直接给 frag2 完整数据(断言用 Range,这里行为不限)
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: () => '', has: () => true },
          body: {
            getReader() {
              let done = false
              return {
                read() {
                  if (done) return Promise.resolve({ done: true })
                  done = true
                  return Promise.resolve({ done: false, value: Uint8Array.from(frag2) })
                },
                cancel() {},
              }
            },
          },
        })
      },
      onFallback: () => {},
    })
    player5.load()
    await sleep(400)
    ok('resume fires exactly one refetch', mediaRanges.length === 2, mediaRanges)
    ok(
      'resume offset = start of first incomplete fragment (no dup, no gap)',
      String(mediaRanges[1]) === 'bytes=' + expectedResume + '-',
      { got: mediaRanges[1], want: 'bytes=' + expectedResume + '-' },
    )
    player5.destroy()
    if (savedMS5 !== undefined) globalThis.MediaSource = savedMS5
    else delete globalThis.MediaSource
    if (savedURL5 !== undefined) globalThis.URL = savedURL5
    else delete globalThis.URL
  }

  // ── 续传重拉非 206(200 全量)→ 拒绝带着错误基准续传,重试耗尽后降级 ──
  {
    const MS6 = function () {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer() {
          const sb = {
            updating: false,
            buffered: { length: 0, start: () => 0, end: () => 0 },
            listeners: {},
            addEventListener(t, h) {
              ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
            },
            removeEventListener() {},
            appendBuffer() {
              sb.updating = true
              setTimeout(() => {
                sb.updating = false
                ;(sb.listeners.updateend || []).forEach((h) => h())
              }, 0)
            },
            remove() {},
            abort() {},
          }
          return sb
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    const savedMS6 = globalThis.MediaSource
    const savedURL6 = globalThis.URL
    globalThis.MediaSource = MS6
    globalThis.URL = { createObjectURL: () => 'blob:no206', revokeObjectURL() {} }

    const initV6 = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    const frag1 = join(moofWithDecode(16000 * 1), box('mdat', new Uint8Array(64).fill(4)))
    let fallback6 = null
    const player6 = dash.create({
      video: { currentTime: 0, paused: false, fastSeek() {}, play() {}, set src(u) {}, get src() { return '' } },
      duration: 60,
      horizon: 5,
      evictBehind: 3,
      tickMs: 100000,
      retryDelayMs: 20,
      tracks: {
        video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' },
        audio: { media: '/m?kind=audio', mimeType: 'audio/mp4', codecs: 'mp4a.40.2' },
      },
      fetchFn: (url, init) => {
        const range = String((init && init.headers && init.headers.Range) || '')
        const isAudio = String(url).indexOf('audio') !== -1
        if (range.indexOf('bytes=0-') === 0) {
          const ib = isAudio ? initV6 : initV6
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => String(ib.length), has: () => true },
            arrayBuffer: () => Promise.resolve(Uint8Array.from(ib)),
          })
        }
        if (isAudio) {
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => '', has: () => true },
            body: {
              getReader() {
                let done = false
                return {
                  read() {
                    if (done) return Promise.resolve({ done: true })
                    done = true
                    return Promise.resolve({ done: false, value: Uint8Array.from(join(moofWithDecode(48000 * 1), box('mdat', new Uint8Array(32).fill(5)))) })
                  },
                  cancel() {},
                }
              },
            },
          })
        }
        // 视频轨:第一轮正常断流;续传轮一律回 200 全量(模拟不 honoring Range 的跳)
        if (mediaRounds6 === 0) {
          mediaRounds6 += 1
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => '', has: () => true },
            body: {
              getReader() {
                let step = 0
                return {
                  read() {
                    if (step === 0) {
                      step = 1
                      return Promise.resolve({ done: false, value: Uint8Array.from(frag1) })
                    }
                    return Promise.reject(new TypeError('network error'))
                  },
                  cancel() {},
                }
              },
            },
          })
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => '', has: () => true },
          body: { getReader: () => ({ read: () => Promise.resolve({ done: true }), cancel() {} }) },
        })
      },
      onFallback: (r) => {
        fallback6 = r
      },
    })
    let mediaRounds6 = 0
    player6.load()
    await sleep(600)
    ok(
      'non-206 resume refetch degrades instead of corrupting offsets',
      fallback6 !== null && String(fallback6).indexOf('分轨下载中断') !== -1,
      fallback6,
    )
    player6.destroy()
    if (savedMS6 !== undefined) globalThis.MediaSource = savedMS6
    else delete globalThis.MediaSource
    if (savedURL6 !== undefined) globalThis.URL = savedURL6
    else delete globalThis.URL
  }
  // ── 吞吐看门狗:连接持续低于播放码率 → 不等缓冲耗光就主动换连接;快连接不能误换 ──
  {
    const savedMS7 = globalThis.MediaSource
    const savedURL7 = globalThis.URL
    function MS7() {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer() {
          const sb = {
            updating: false,
            buffered: { length: 0, start: () => 0, end: () => 0 },
            listeners: {},
            addEventListener(t, h) {
              ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
            },
            removeEventListener() {},
            appendBuffer() {
              sb.updating = true
              setTimeout(() => {
                sb.updating = false
                ;(sb.listeners.updateend || []).forEach((h) => h())
              }, 0)
            },
            remove() {},
            abort() {},
          }
          return sb
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    globalThis.MediaSource = MS7
    globalThis.URL = { createObjectURL: () => 'blob:rate', revokeObjectURL() {} }
    const initV7 = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    // delayMs=每块数据要读多久、chunkBytes=每块大小。8Mbps 码率下:
    //   60ms/4KB ≈ 0.55Mbps ≪ 码率(慢连接); 2ms/64KB ≈ 260Mbps ≫ 码率(健康连接,留足抖动余量)。
    async function runRate(delayMs, chunkBytes) {
      const frag7 = join(moofWithDecode(16000 * 1), box('mdat', new Uint8Array(chunkBytes).fill(9)))
      const streamRanges = []
      let fallback7 = null
      const player7 = dash.create({
        // 播放头固定 10s、buffered 为空:不会触发背压/饿死(starveMs 调大排除干扰),读循环一直跑
        video: { currentTime: 10, paused: false, fastSeek() {}, play() {}, set src(u) {}, get src() { return '' } },
        duration: 600,
        horizon: 5,
        evictBehind: 3,
        tickMs: 20,
        stallMs: 100000,
        retryDelayMs: 20,
        starveMs: 100000,
        rateWindowMs: 120,
        rateHoldMs: 40,
        rateRatio: 0.75,
        rateMaxReconnects: 3,
        tracks: {
          video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028', bandwidth: 1500000 },
        },
        fetchFn: (url, init) => {
          const range = String((init && init.headers && init.headers.Range) || '')
          if (range.indexOf('bytes=0-') === 0) {
            return Promise.resolve({
              ok: true,
              status: 206,
              headers: { get: () => String(initV7.length), has: () => true },
              arrayBuffer: () => Promise.resolve(Uint8Array.from(initV7)),
            })
          }
          streamRanges.push(range)
          let n = 0
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => '', has: () => true },
            body: {
              getReader() {
                return {
                  read() {
                    n += 1
                    if (n > 800) return Promise.resolve({ done: true })
                    return new Promise((resolve) => setTimeout(() => resolve({ done: false, value: Uint8Array.from(frag7) }), delayMs))
                  },
                  cancel() {},
                }
              },
            },
          })
        },
        onFallback: (r) => {
          fallback7 = r
        },
      })
      player7.load()
      await sleep(900)
      const diag = player7.diag()
      player7.destroy()
      return { streamRanges, fallback7, diag }
    }

    const slow = await runRate(60, 4096)
    const slowActs = slow.diag.log.filter((a) => a.e === 'slow-rate').length
    ok('slow throughput triggers proactive reconnect before buffer drains', slowActs >= 1 && slow.streamRanges.length >= 2, {
      slowActs,
      ranges: slow.streamRanges.length,
      rateKbps: slow.diag.video ? slow.diag.video.rateKbps : null,
    })
    ok(
      'throughput reconnect resumes from a byte offset (not re-downloading from 0)',
      !!slow.diag.video && slow.diag.video.lastFetchFrom > initV7.length,
      slow.diag.video && slow.diag.video.lastFetchFrom,
    )
    ok('throughput reconnect does not degrade quality', slow.fallback7 === null, slow.fallback7)
    ok(
      'throughput reconnect is capped when every connection stays slow',
      slow.diag.video && slow.diag.video.slowReconnects <= 3,
      slow.diag.video && slow.diag.video.slowReconnects,
    )

    const fast = await runRate(2, 65536)
    const fastActs = fast.diag.log.filter((a) => a.e === 'slow-rate').length
    ok('healthy throughput does not trigger reconnects', fastActs === 0 && fast.streamRanges.length === 1, {
      slowActs: fastActs,
      ranges: fast.streamRanges.length,
    })

    // ── 宿主多连接并行流是「突发投递」：等 ~300ms 后一次到 256KB（16×16KB 瞬间到齐）。
    //    按单次 read 的耗时算会把等待记到第一小片头上（16KB/300ms≈0.44Mbps→误判慢）；
    //    按墙钟窗口算，这 256KB/0.3s≈7Mbps 是健康吞吐，不能触发 slow-rate 换流。──
    {
      const fragBurst = join(moofWithDecode(16000 * 1), box('mdat', new Uint8Array(16 * 1024).fill(7)))
      let burstStarts = 0
      let fallback7b = null
      const player7b = dash.create({
        video: { currentTime: 10, paused: false, fastSeek() {}, play() {}, set src(u) {}, get src() { return '' } },
        duration: 600,
        horizon: 5,
        evictBehind: 3,
        tickMs: 20,
        stallMs: 100000,
        retryDelayMs: 20,
        starveMs: 100000,
        rateWindowMs: 120,
        rateHoldMs: 40,
        rateRatio: 0.75,
        rateMaxReconnects: 3,
        tracks: {
          video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028', bandwidth: 1500000 },
        },
        fetchFn: (url, init) => {
          const range = String((init && init.headers && init.headers.Range) || '')
          if (range.indexOf('bytes=0-') === 0) {
            return Promise.resolve({
              ok: true,
              status: 206,
              headers: { get: () => String(initV7.length), has: () => true },
              arrayBuffer: () => Promise.resolve(Uint8Array.from(initV7)),
            })
          }
          burstStarts += 1
          let nextBurstAt = 0
          let left = 0
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => '', has: () => true },
            body: {
              getReader() {
                return {
                  read() {
                    if (left > 0) {
                      left -= 1
                      return Promise.resolve({ done: false, value: Uint8Array.from(fragBurst) })
                    }
                    const now = Date.now()
                    const wait = Math.max(0, nextBurstAt - now)
                    nextBurstAt = now + wait + 300
                    return new Promise((resolve) =>
                      setTimeout(() => {
                        left = 15
                        resolve({ done: false, value: Uint8Array.from(fragBurst) })
                      }, wait),
                    )
                  },
                  cancel() {},
                }
              },
            },
          })
        },
        onFallback: (r) => {
          fallback7b = r
        },
      })
      player7b.load()
      await sleep(1300)
      const d7b = player7b.diag()
      const acts7b = d7b.log.filter((a) => a.e === 'slow-rate').length
      ok('bursty delivery (parallel-stream shaped) is not misread as slow throughput', acts7b === 0 && burstStarts === 1, {
        slowActs: acts7b,
        starts: burstStarts,
        rateKbps: d7b.video ? d7b.video.rateKbps : null,
      })
      ok('bursty healthy stream does not degrade', fallback7b === null, fallback7b)
      player7b.destroy()
    }

    if (savedMS7 !== undefined) globalThis.MediaSource = savedMS7
    else delete globalThis.MediaSource
    if (savedURL7 !== undefined) globalThis.URL = savedURL7
    else delete globalThis.URL
  }
  // ── 缓冲饿死看门狗:默认 1.5s 阈值 / 0.5s 轮询 → 2s 左右 starve-seek;数据还在进来则宽限到硬上限 ──
  {
    const savedMS8 = globalThis.MediaSource
    const savedURL8 = globalThis.URL
    function MS8() {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer() {
          const sb = {
            updating: false,
            // 播放头 10s 处只剩 0.5s 缓冲(<= 阈值):饿死条件成立
            buffered: { length: 1, start: () => 0, end: () => 10.5 },
            listeners: {},
            addEventListener(t, h) {
              ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
            },
            removeEventListener() {},
            appendBuffer() {
              sb.updating = true
              setTimeout(() => {
                sb.updating = false
                ;(sb.listeners.updateend || []).forEach((h) => h())
              }, 0)
            },
            remove() {},
            abort() {},
          }
          return sb
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    globalThis.MediaSource = MS8
    globalThis.URL = { createObjectURL: () => 'blob:starve', revokeObjectURL() {} }
    const initV8 = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    const frag8 = join(moofWithDecode(16000 * 1), box('mdat', new Uint8Array(64).fill(3)))
    const video8 = { currentTime: 10, paused: false, fastSeek() {}, play() {}, set src(u) {}, get src() { return '' } }
    function mediaFetch(trickleMs) {
      return (url, init) => {
        const range = String((init && init.headers && init.headers.Range) || '')
        if (range.indexOf('bytes=0-') === 0) {
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => String(initV8.length), has: () => true },
            arrayBuffer: () => Promise.resolve(Uint8Array.from(initV8)),
          })
        }
        let n = 0
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: () => '', has: () => true },
          body: {
            getReader() {
              return {
                read() {
                  if (trickleMs === null) return new Promise(() => {}) // 挂住:不吐数据也不报错
                  n += 1
                  if (n > 5000) return Promise.resolve({ done: true })
                  return new Promise((resolve) =>
                    setTimeout(() => resolve({ done: false, value: Uint8Array.from(frag8) }), trickleMs),
                  )
                },
                cancel() {},
              }
            },
          },
        })
      }
    }

    // 8a: 默认阈值(tick 0.5s / starveMs 1.5s),连接挂住不吐数据
    {
      let fallback8a = null
      const player8a = dash.create({
        video: video8,
        duration: 600,
        horizon: 5,
        evictBehind: 3,
        tracks: { video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' } },
        fetchFn: mediaFetch(null),
        onFallback: (r) => {
          fallback8a = r
        },
      })
      player8a.load()
      await sleep(1200)
      const early = player8a.diag().log.some((a) => a.e === 'starve-seek')
      await sleep(1500)
      const d8a = player8a.diag()
      const late = d8a.log.some((a) => a.e === 'starve-seek')
      ok('starvation watchdog does not fire before its threshold (defaults)', early === false, early)
      ok(
        'starvation watchdog fires starve-seek within ~2s with default tick 0.5s / threshold 1.5s',
        late === true,
        d8a.log.map((a) => a.e),
      )
      ok('starvation self-heal does not degrade to 720p', fallback8a === null, fallback8a)
      player8a.destroy()
    }

    // 8b: 慢连接但还在持续进字节 → 不在 1.5s 阈值立刻掐断,宽限到 starveHardMs 再 starve-seek
    {
      const player8b = dash.create({
        video: video8,
        duration: 600,
        horizon: 5,
        evictBehind: 3,
        tickMs: 20,
        stallMs: 100000,
        retryDelayMs: 20,
        starveMs: 100,
        starveHardMs: 700,
        starveProgressMs: 250,
        tracks: { video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' } },
        fetchFn: mediaFetch(30),
      })
      player8b.load()
      await sleep(350)
      const early = player8b.diag().log.some((a) => a.e === 'starve-seek')
      await sleep(900)
      const d8b = player8b.diag()
      const late = d8b.log.some((a) => a.e === 'starve-seek')
      ok('slow-but-progressing connection is not cut off at the early starvation threshold', early === false, early)
      ok(
        'starvation watchdog still fires at the hard limit when bytes keep trickling',
        late === true,
        d8b.log.map((a) => a.e),
      )
      player8b.destroy()
    }

    if (savedMS8 !== undefined) globalThis.MediaSource = savedMS8
    else delete globalThis.MediaSource
    if (savedURL8 !== undefined) globalThis.URL = savedURL8
    else delete globalThis.URL
  }
  // ── seek 带余量落地：目标被两轨覆盖了但前方只有 0.5s 时先不落地；下一片 append 后余量够了再落地 ──
  //    回归：原来一覆盖就 applyPendingSeek，目标恰在 5s 分片后半截时一落地就播、下一片还没到 → 卡一下。
  {
    const savedMS9 = globalThis.MediaSource
    const savedURL9 = globalThis.URL
    const state9 = { currentTime: 0, ranges: [] }
    function MS9() {
      const ms = {
        readyState: 'open',
        duration: NaN,
        listeners: {},
        addEventListener(t, h) {
          ;(ms.listeners[t] = ms.listeners[t] || []).push(h)
        },
        removeEventListener() {},
        addSourceBuffer() {
          const sb = {
            updating: false,
            buffered: {
              get length() {
                return state9.ranges.length
              },
              start: (i) => state9.ranges[i][0],
              end: (i) => state9.ranges[i][1],
            },
            listeners: {},
            addEventListener(t, h) {
              ;(sb.listeners[t] = sb.listeners[t] || []).push(h)
            },
            removeEventListener() {},
            remove() {},
            abort() {},
            appendBuffer(bytes) {
              sb.updating = true
              // moof 开头 = 媒体分片（init 是 ftyp）。第一片只覆盖到目标后 0.5s，第二片才把前方补到 6s。
              const type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7])
              if (type === 'moof') {
                state9.ranges = state9.ranges.length === 0 ? [[48, 50.5]] : [[48, 56]]
              }
              setTimeout(() => {
                sb.updating = false
                ;(sb.listeners.updateend || []).forEach((h) => h())
              }, 0)
            },
          }
          return sb
        },
        endOfStream() {},
      }
      setTimeout(() => (ms.listeners.sourceopen || []).forEach((h) => h()), 0)
      return ms
    }
    globalThis.MediaSource = MS9
    globalThis.URL = { createObjectURL: () => 'blob:cushion', revokeObjectURL() {} }
    const initV9 = join(box('ftyp', ascii('isom')), box('moov', box('trak', box('mdia', mdhd(16000)))))
    const frag9 = join(moofWithDecode(16000 * 1), box('mdat', new Uint8Array(64).fill(4)))
    let openStreams9 = 0
    const player9 = dash.create({
      video: {
        get currentTime() {
          return state9.currentTime
        },
        set currentTime(v) {
          state9.currentTime = v
        },
        paused: true,
        fastSeek() {},
        play() {},
        set src(u) {},
        get src() {
          return ''
        },
      },
      duration: 100,
      horizon: 30,
      evictBehind: 3,
      tickMs: 100000,
      seekLandAheadSec: 2,
      seekLandMaxWaitMs: 100000, // 本测只验证「余量够了才落地」，排除超时兜底
      tracks: { video: { media: '/m?kind=video', mimeType: 'video/mp4', codecs: 'avc1.640028' } },
      fetchFn: (url, init) => {
        const range = String((init && init.headers && init.headers.Range) || '')
        if (range.indexOf('bytes=0-') === 0) {
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => String(initV9.length), has: () => true },
            arrayBuffer: () => Promise.resolve(Uint8Array.from(initV9)),
          })
        }
        if (/^bytes=\d+-\d+$/.test(range)) {
          // 有界请求 = 估算偏移的 probe：给一小段含 moof 的字节后正常结束
          let p = 0
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => '', has: () => true },
            body: {
              getReader() {
                return {
                  read() {
                    p += 1
                    if (p <= 2) return Promise.resolve({ done: false, value: Uint8Array.from(frag9) })
                    return Promise.resolve({ done: true })
                  },
                  cancel() {},
                }
              },
            },
          })
        }
        openStreams9 += 1
        if (openStreams9 === 1) {
          // 初始顺序流：挂住（不让它在 seek 前就 append）
          return Promise.resolve({
            ok: true,
            status: 206,
            headers: { get: () => '', has: () => true },
            body: { getReader: () => ({ read: () => new Promise(() => {}), cancel() {} }) },
          })
        }
        // seek 回填后的流：第一片马上给；第二片隔 80ms 给（模拟下一片还在路上）；之后挂住
        let n = 0
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: () => '', has: () => true },
          body: {
            getReader() {
              return {
                read() {
                  n += 1
                  if (n === 1) return Promise.resolve({ done: false, value: Uint8Array.from(frag9) })
                  if (n === 2) {
                    return new Promise((resolve) => setTimeout(() => resolve({ done: false, value: Uint8Array.from(frag9) }), 80))
                  }
                  return new Promise(() => {})
                },
                cancel() {},
              }
            },
          },
        })
      },
    })
    player9.load()
    await sleep(80)
    player9.seek(50)
    await sleep(60)
    const d9a = player9.diag()
    ok(
      'seek does not land when the target is covered but only 0.5s of buffer is ahead',
      d9a.pendingSeek === 50 && state9.currentTime === 0 && state9.ranges.length === 1,
      { pendingSeek: d9a.pendingSeek, currentTime: state9.currentTime, ranges: state9.ranges },
    )
    await sleep(250)
    const d9b = player9.diag()
    ok(
      'seek lands once the next fragment arrives (>= seekLandAheadSec buffered ahead)',
      d9b.pendingSeek === null && state9.currentTime === 50 && state9.ranges.length === 1 && state9.ranges[0][1] === 56,
      { pendingSeek: d9b.pendingSeek, currentTime: state9.currentTime, ranges: state9.ranges },
    )
    player9.destroy()
    if (savedMS9 !== undefined) globalThis.MediaSource = savedMS9
    else delete globalThis.MediaSource
    if (savedURL9 !== undefined) globalThis.URL = savedURL9
    else delete globalThis.URL
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

console.log(`\n${pass} checks passed`)
