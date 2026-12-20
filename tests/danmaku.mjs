/**
 * 弹幕计时模型回归测试（不依赖真浏览器）：
 * 用一个带「假时钟 + 假 rAF + 假 rVFC + 假 WAAPI」的极简 DOM 环境跑 runtime/skin.js，
 * 验证根治后的不变量：
 *   1. 位置是唯一媒体时钟 τ 的纯函数：x_i(τ) = W − v·(τ − t_i)，v 同一时刻全屏唯一；
 *   2. 提前排程的弹幕在 τ < t_i 时停在屏外首帧（不会抢跑 140ms）；
 *   3. 正常播放时所有滚动动画的 playbackRate 恒等于视频倍速（没有逐条 ±6% 纠偏）；
 *   4. 改速度档 / 暂停恢复 / 改倍速后，全体弹幕仍用同一个速度、位置连续。
 *
 * 运行：node tests/danmaku.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const code = fs.readFileSync(path.join(here, '..', 'runtime', 'skin.js'), 'utf8')

let failed = 0
let passed = 0
function ok(name, cond, extra) {
  if (cond) {
    passed += 1
    console.log('PASS ' + name)
  } else {
    failed += 1
    console.log('FAIL ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''))
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeList() {
  const list = []
  let i = 0
  for (let t = 0.2; t < 40; t += 0.12) {
    const text = 'D' + String(i).padStart(3, '0')
    list.push({ t: Math.round(t * 1000) / 1000, mode: 1, color: 16777215, text })
    i += 1
  }
  list.push({ t: 2.2, mode: 5, color: 16711680, text: 'TOP1' })
  list.push({ t: 2.25, mode: 5, color: 16711680, text: 'TOP2' })
  // 宿主下发的列表是按时间排序的；这里也保持同样的前提
  list.sort((a, b) => a.t - b.t)
  return list
}

/** 建一个测试场景。waapi=false 时走 canvas 兜底路径。 */
async function createHarness(opts = {}) {
  const useWaapi = opts.waapi !== false
  const dmList = opts.dmList || makeList()
  const W = 1280
  const H = 720
  const rect = { w: W, h: H } // 可变：模拟窗口尺寸变化
  let now = 0 // performance.now()（真实毫秒）
  const anims = []
  const rafQueue = []
  let rafSeq = 1
  let rafScheduled = 0
  let rvfcCb = null
  let rvfcSeq = 1
  let drawLog = []

  function makeCtx(canvas) {
    return {
      font: '',
      textBaseline: '',
      lineJoin: '',
      lineWidth: 0,
      strokeStyle: '',
      fillStyle: '',
      measureText(text) {
        const m = /(\d+(?:\.\d+)?)px/.exec(this.font || '')
        return { width: String(text).length * (m ? Number(m[1]) : 16) }
      },
      strokeText() {},
      fillText(text) {
        if (canvas) canvas.__text = String(text)
      },
      clearRect() {},
      drawImage(img, x, y) {
        drawLog.push({ text: img && img.__text, x: Number(x), y: Number(y) })
      },
    }
  }

  function makeFakeAnim(el, frames, options) {
    const xs = frames.map((f) => {
      const m = /translate3?d?\((-?[\d.]+)px/.exec(String(f.transform))
      return m ? Number(m[1]) : 0
    })
    const a = {
      el,
      fromX: xs[0],
      toX: xs[xs.length - 1],
      delay: Number(options.delay || 0),
      duration: Number(options.duration || 0),
      playbackRate: 1,
      _ct: 0,
      playing: true,
      cancelled: false,
      finished: { catch() {} },
      get currentTime() {
        return this._ct
      },
      set currentTime(v) {
        this._ct = Number(v) || 0
      },
      pause() {
        this.playing = false
      },
      play() {
        this.playing = true
      },
      cancel() {
        this.cancelled = true
        this.playing = false
      },
      advance(dt) {
        if (this.playing && !this.cancelled) {
          this._ct = Math.min(this.delay + this.duration, this._ct + dt * this.playbackRate)
        }
      },
      get x() {
        const p = Math.max(0, Math.min(1, (this._ct - this.delay) / (this.duration || 1)))
        return this.fromX + (this.toX - this.fromX) * p
      },
    }
    anims.push(a)
    el._anim = a
    return a
  }

  function makeNode(tag) {
    const node = {
      tagName: tag,
      nodeType: 1,
      children: [],
      parentNode: null,
      className: '',
      id: '',
      value: '',
      type: '',
      placeholder: '',
      disabled: false,
      min: '',
      max: '',
      muted: false,
      paused: true,
      volume: 1,
      currentTime: 0,
      duration: NaN,
      readyState: 0,
      playbackRate: 1,
      loop: false,
      src: '',
      playsInline: false,
      autoplay: false,
      preload: '',
      error: null,
      width: 300,
      height: 150,
      style: {
        _p: {},
        setProperty(k, v) {
          this._p[k] = v
        },
        removeProperty(k) {
          delete this._p[k]
        },
        getPropertyValue(k) {
          return this._p[k]
        },
      },
      _attrs: {},
      _listeners: {},
      _text: '',
      setAttribute(k, v) {
        this._attrs[k] = String(v)
      },
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null
      },
      removeAttribute(k) {
        delete this._attrs[k]
      },
      hasAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this._attrs, k)
      },
      appendChild(c) {
        c.parentNode = this
        this.children.push(c)
        return c
      },
      insertBefore(c, ref) {
        c.parentNode = this
        const i = this.children.indexOf(ref)
        if (i < 0) this.children.push(c)
        else this.children.splice(i, 0, c)
        return c
      },
      removeChild(c) {
        const i = this.children.indexOf(c)
        if (i >= 0) this.children.splice(i, 1)
        c.parentNode = null
        return c
      },
      addEventListener(type, fn) {
        this._listeners[type] = this._listeners[type] || []
        this._listeners[type].push(fn)
      },
      removeEventListener(type, fn) {
        const a = this._listeners[type]
        if (a) {
          const i = a.indexOf(fn)
          if (i >= 0) a.splice(i, 1)
        }
      },
      emit(type, ev) {
        const a = this._listeners[type]
        if (a) for (const fn of a.slice()) fn(ev || { type })
      },
      querySelectorAll() {
        return []
      },
      getContext(kind) {
        if (tag !== 'canvas' || kind !== '2d') return null
        if (!node._ctx) node._ctx = makeCtx(node)
        return node._ctx
      },
      play() {
        this.paused = false
        return Promise.resolve()
      },
      pause() {
        this.paused = true
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: rect.w, height: rect.h, right: rect.w, bottom: rect.h }
      },
      requestVideoFrameCallback(cb) {
        rvfcCb = cb
        rvfcSeq += 1
        return rvfcSeq
      },
      cancelVideoFrameCallback() {
        rvfcCb = null
      },
    }
    if (useWaapi) node.animate = (frames, options) => makeFakeAnim(node, frames, options)
    Object.defineProperty(node, 'textContent', {
      get() {
        return node._text
      },
      set(v) {
        node._text = String(v === null || v === undefined ? '' : v)
        node.children = []
      },
    })
    return node
  }

  const doc = {
    createElement(tag) {
      return makeNode(tag)
    },
    getElementById() {
      return null
    },
    documentElement: makeNode('html'),
    body: makeNode('body'),
    hidden: false,
    addEventListener() {},
  }

  function json(payload) {
    return Promise.resolve({ json: () => Promise.resolve(payload) })
  }
  function stubFetch(url, o) {
    const u = String(url)
    const method = o && o.method
    if (u.indexOf('/dm') !== -1) return json({ ok: true, list: dmList })
    if (u.indexOf('/state') !== -1) return json(method === 'POST' ? { ok: true } : { ok: true, state: {} })
    if (u.indexOf('/play') !== -1) {
      return json({
        ok: true,
        bvid: 'BV1DM',
        title: '弹幕计时测试',
        cid: 777,
        duration: 60,
        quality: 64,
        owner: 'o',
        src: '/dsh-bili/media?bvid=BV1DM&cid=777',
      })
    }
    if (u.indexOf('/queue') !== -1) return json({ ok: true, list: [] })
    if (u.indexOf('/auth/status') !== -1) return json({ ok: true, loggedIn: false })
    if (u.indexOf('/downloads') !== -1) return json({ ok: true, list: [] })
    if (u.indexOf('/ffmpeg') !== -1) return json({ ok: true, found: false })
    return json({ ok: true })
  }

  const win = {
    document: doc,
    fetch: stubFetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance: { now: () => now },
    requestAnimationFrame(cb) {
      const id = rafSeq
      rafSeq += 1
      rafScheduled += 1
      rafQueue.push({ id, cb })
      return id
    },
    cancelAnimationFrame(id) {
      const i = rafQueue.findIndex((x) => x.id === id)
      if (i >= 0) rafQueue.splice(i, 1)
    },
    MutationObserver: undefined,
    _listeners: {},
    addEventListener(type, fn) {
      ;(win._listeners[type] = win._listeners[type] || []).push(fn)
    },
    console,
    location: { search: '' },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0 Safari/537.36' },
    open() {
      return {}
    },
    __DSH_BILI_BG__: {
      version: '0.16.1',
      config: '/dsh-bili/config.json',
      play: '/dsh-bili/play',
      media: '/dsh-bili/media',
      queue: '/dsh-bili/queue',
      state: '/dsh-bili/state',
      report: '/dsh-bili/report',
      dm: '/dsh-bili/dm',
      auth: {
        create: '/dsh-bili/auth/qr',
        image: '/dsh-bili/auth/qr',
        poll: '/dsh-bili/auth/poll',
        status: '/dsh-bili/auth/status',
        logout: '/dsh-bili/auth/logout',
      },
      download: { create: '/dsh-bili/download', status: '/dsh-bili/download', list: '/dsh-bili/downloads' },
      ffmpeg: { status: '/dsh-bili/ffmpeg', install: '/dsh-bili/ffmpeg/install' },
      open: '/dsh-bili/open',
      defaults: { source: 'popular', count: 12, volume: 0.8, veil: 0.32, veillight: 0.3 },
    },
  }
  win.window = win
  win.globalThis = win

  const runner = new Function(
    'window',
    'document',
    'fetch',
    'setTimeout',
    'clearTimeout',
    'console',
    code + '\nreturn window.__DSH_BILI_BG_API__;',
  )
  const api = runner(win, doc, stubFetch, setTimeout, clearTimeout, console)
  await sleep(60)
  if (!api) throw new Error('api 未暴露')
  await api.play('BV1DM')
  await sleep(40)

  function findById(root, id) {
    if (!root) return null
    if (root.id === id) return root
    for (const c of root.children || []) {
      const hit = findById(c, id)
      if (hit) return hit
    }
    return null
  }
  const video = findById(doc.body, 'dsbili-video')
  const layer = findById(doc.body, 'dsbili-dmlayer')
  if (!video) throw new Error('找不到 video')
  video.paused = false
  video.readyState = 2
  video.currentTime = 0
  api.danmaku()
  await sleep(20)

  /** 推进一帧：真实时间、媒体时间、假 WAAPI 动画一起走；然后触发 rVFC 与 rAF。 */
  function step(dt) {
    drawLog = []
    now += dt
    if (!video.paused) video.currentTime += (dt / 1000) * video.playbackRate
    for (const a of anims) a.advance(dt)
    if (!video.paused && rvfcCb) {
      const cb = rvfcCb
      rvfcCb = null
      cb(now, { mediaTime: video.currentTime, presentationTime: now })
    }
    const q = rafQueue.splice(0)
    for (const it of q) it.cb(now)
  }

  function spans() {
    return (layer ? layer.children : []).filter((n) => n && n._anim && !n._anim.cancelled)
  }
  return {
    api,
    win,
    doc,
    video,
    layer,
    step,
    spans,
    drawLog: () => drawLog,
    W,
    H,
    rect,
    setRect(w, h) {
      rect.w = w
      rect.h = h
      for (const fn of win._listeners.resize || []) fn({ type: 'resize' })
    },
    dmList,
    rafCount: () => rafScheduled,
    getNow: () => now,
  }
}

const FRAME = 1000 / 60

// ══════════════════ 场景 1：DOM / WAAPI 路径 ══════════════════
{
  const h = await createHarness()
  const { video, step, spans, W, dmList, layer } = h
  let sawFixedVisible = 0
  let fixedEarly = 0
  const timeOf = new Map()
  for (const d of dmList) timeOf.set(d.text, d.t)
  const state = h.api.state
  ok('dm on', state.dm === true)
  const oldV = (W / 10) * 1 // 速度档 100
  let sawSpan = 0
  let rateViolations = 0
  let posViolations = 0
  let leadViolations = 0
  let pendingMoved = 0
  const firstMove = new Map()
  const worst = { pos: 0, lead: 0 }
  let samples = 0
  let frames = 0

  function expectedX(t, w, v, tau) {
    return Math.max(-w, W - v * Math.max(0, tau - t))
  }

  function checkFrame() {
    frames += 1
    const tau = video.currentTime
    const list = spans()
    if (list.length) sawSpan += 1
    for (const s of list) {
      const a = s._anim
      const t = timeOf.get(s.textContent)
      if (t === undefined) continue
      samples += 1
      if (Math.abs(a.playbackRate - video.playbackRate) > 1e-9) rateViolations += 1
      const w = -a.toX
      const ex = expectedX(t, w, oldV, tau)
      const diff = Math.abs(a.x - ex)
      if (diff > worst.pos) worst.pos = diff
      if (diff > 0.75) posViolations += 1
      if (tau < t - 1e-6 && a.x < W - 0.01) pendingMoved += 1
      if (a.x < W - 0.01 && !firstMove.has(s.textContent)) firstMove.set(s.textContent, tau)
    }
    // 顶部固定弹幕：必须在自己的时间戳之后才可见
    for (const n of layer.children) {
      if (String(n.className || '').indexOf('dsbili-dm-fixed') === -1) continue
      const shown = !(n.style && n.style.visibility === 'hidden')
      const t = timeOf.get(n.textContent)
      if (shown && t !== undefined && tau >= t - 1e-6) sawFixedVisible += 1
      if (shown && t !== undefined && tau < t - 1e-6) fixedEarly += 1
    }
  }

  // 1) 正常播放 5.5s，速度档 100
  for (let i = 0; i < 330; i += 1) {
    step(FRAME)
    checkFrame()
  }
  ok('DOM: 观察到滚动弹幕并采样', sawSpan > 50 && samples > 500, { sawSpan, samples, frames })
  ok('DOM: 正常播放无 playbackRate 偏离视频倍速（无逐条纠偏）', rateViolations === 0, { rateViolations })
  ok('DOM: x(τ) = W − v·max(0, τ−t)（与位置函数一致）', posViolations === 0, { posViolations, worst: worst.pos })
  ok('DOM: 提前排程的弹幕在 τ < t 时不移动（停在屏外 x=W）', pendingMoved === 0, { pendingMoved })
  // early = 时间戳 − 首次移动的 τ；> 0 表示抢跑，≤ 0（最多一帧）表示准点或稍晚
  let maxEarly = -Infinity
  let worstText = ''
  for (const [text, tauMove] of firstMove) {
    const early = timeOf.get(text) - tauMove
    if (early > maxEarly) {
      maxEarly = early
      worstText = text
    }
  }
  ok('DOM: 没有任何弹幕早于自己的时间戳出发', maxEarly <= 0.0001, {
    maxEarly,
    worstText,
    t: timeOf.get(worstText),
    firstMove: firstMove.get(worstText),
    observed: firstMove.size,
  })

  // 2) 速度档切到 160（直接改 st.dmSpeed，等价于点「快」按钮；渲染帧检测到几何变化后整层重排）
  const newV = (W / 10) * 1.6
  const tauBefore = video.currentTime
  const prevX = new Map(spans().map((s) => [s.textContent, s._anim.x]))
  state.dmSpeed = 160
  step(FRAME)
  const tauAfter = video.currentTime
  let continuityMax = 0
  let continuityBad = 0
  let changed = 0
  for (const s of spans()) {
    const before = prevX.get(s.textContent)
    if (before === undefined) continue
    const a = s._anim
    const inFlight = before > a.toX + 1 && before < W - 1
    if (!inFlight) continue
    changed += 1
    // 这一帧动画仍按旧速度推进，随后整层在同一个 τ 重排：位置应连续 = 旧位置 + 旧速度·dt
    const want = before - oldV * ((tauAfter - tauBefore))
    const err = Math.abs(a.x - want)
    if (err > continuityMax) continuityMax = err
    if (err > 0.75) continuityBad += 1
  }
  ok('DOM: 切换速度档时在屏弹幕整层重排且位置连续', changed > 20 && continuityBad === 0, { changed, continuityBad, continuityMax })

  // 切换后：再走 2.2s，检查所有在屏滚动弹幕每一帧位移都等于同一个新速度
  const track = new Map()
  let speedMismatch = 0
  let speedSamples = 0
  const tauChange = video.currentTime
  for (let i = 0; i < 140; i += 1) {
    step(FRAME)
    const tau = video.currentTime
    for (const s of spans()) {
      const a = s._anim
      const t = timeOf.get(s.textContent)
      if (t === undefined) continue
      const last = track.get(s.textContent)
      if (last !== undefined && last.tau !== tau) {
        const moved = last.x - a.x
        const want = newV * (tau - last.tau)
        const free = last.x < W - 0.5 && a.x > a.toX + 0.5
        if (free) {
          speedSamples += 1
          if (Math.abs(moved - want) > 0.75) speedMismatch += 1
        }
      }
      if (last === undefined || last.tau !== tau) track.set(s.textContent, { x: a.x, tau })
      if (Math.abs(a.playbackRate - video.playbackRate) > 1e-9) rateViolations += 1
      // 切换后新出场的弹幕：用新 v 验证 x(τ)
      if (t > tauChange + 0.01) {
        const w = -a.toX
        const ex = expectedX(t, w, newV, tau)
        if (Math.abs(a.x - ex) > 0.75) posViolations += 1
      }
    }
  }
  ok('DOM: 切速后所有在屏弹幕位移相同且等于新全局速度', speedSamples > 500 && speedMismatch === 0, { speedSamples, speedMismatch })
  ok('DOM: 切速后新出场弹幕按新 v 的 x(τ) 运动', posViolations === 0, { posViolations })

  // 3) 暂停 → 冻结 → 恢复（含提前排程中的弹幕）
  //    选一个「有弹幕处在预排程窗口」的时刻
  let guard = 0
  while (guard < 200 && !spans().some((s) => timeOf.get(s.textContent) > video.currentTime + 0.02)) {
    step(FRAME)
    guard += 1
  }
  video.paused = true
  step(0) // 让 rAF 执行 pause，但不推进任何时钟
  const rafAtPause = h.rafCount()
  const frozen = new Map(spans().map((s) => [s.textContent, s._anim.x]))
  const tauPause = video.currentTime
  const pendingAtPause = spans().filter((s) => timeOf.get(s.textContent) > tauPause + 0.02).length
  for (let i = 0; i < 40; i += 1) {
    step(FRAME) // 真实时间在走，媒体时间不动（video.paused），动画也不应走
  }
  let frozenMoved = 0
  for (const s of spans()) {
    const x0 = frozen.get(s.textContent)
    if (x0 !== undefined && Math.abs(s._anim.x - x0) > 0.01) frozenMoved += 1
  }
  ok('DOM: 暂停时所有平面位置冻结', frozenMoved === 0, { frozenMoved })
  // 冻结期间 rAF 循环已停（不再空转）；恢复播放由真实浏览器里的 play/playing 事件叫醒
  const rafWhilePaused = h.rafCount() - rafAtPause
  video.paused = false
  video.emit('playing')
  const rafBeforeWakeFrame = h.rafCount()
  step(FRAME)
  ok('DOM: 暂停时 rAF 不再空转（由 playing 事件重新拉起）', rafWhilePaused === 0 && h.rafCount() > rafBeforeWakeFrame, {
    rafWhilePaused,
    woke: h.rafCount() - rafBeforeWakeFrame,
  })
  const tauResume = video.currentTime
  let resumeBad = 0
  let resumeChecked = 0
  for (const s of spans()) {
    const x0 = frozen.get(s.textContent)
    if (x0 === undefined) continue
    const a = s._anim
    const t = timeOf.get(s.textContent)
    if (x0 >= W - 0.01 || x0 <= a.toX + 0.01) continue // 屏外等待 / 已到终点的不算
    resumeChecked += 1
    const want = x0 - newV * (tauResume - tauPause)
    if (Math.abs(a.x - want) > 0.75) resumeBad += 1
  }
  ok('DOM: 恢复播放后按媒体时钟从冻结点连续前进', resumeChecked > 10 && resumeBad === 0, { resumeChecked, resumeBad, pendingAtPause })
  // 暂停前还在预排程的弹幕，恢复后不得突然跳进画面
  let pendingAfterResumeMoved = 0
  for (const s of spans()) {
    const t = timeOf.get(s.textContent)
    if (t !== undefined && t > tauResume + 0.02 && s._anim.x < W - 0.01) pendingAfterResumeMoved += 1
  }
  ok('DOM: 恢复后尚未到点的弹幕仍停在屏外', pendingAfterResumeMoved === 0, { pendingAfterResumeMoved })

  // 4) 倍速 2×：playbackRate 全体跟随视频倍速（ratechange 事件立即整层对齐），运动也按媒体时间加速
  step(FRAME)
  video.playbackRate = 2
  video.emit('ratechange')
  step(FRAME)
  let prBad = 0
  let prCheck = 0
  let moveBad = 0
  let moveCheck = 0
  let tauPrev = video.currentTime
  let lastX = new Map(spans().map((s) => [s.textContent, s._anim.x]))
  for (let i = 0; i < 60; i += 1) {
    step(FRAME)
    const tau = video.currentTime
    for (const s of spans()) {
      const a = s._anim
      prCheck += 1
      if (Math.abs(a.playbackRate - video.playbackRate) > 1e-9) prBad += 1
      const x0 = lastX.get(s.textContent)
      if (x0 !== undefined && x0 < W - 0.5 && a.x > a.toX + 0.5) {
        moveCheck += 1
        if (Math.abs(x0 - a.x - newV * (tau - tauPrev)) > 1.0) moveBad += 1
      }
    }
    tauPrev = tau
    lastX = new Map(spans().map((s) => [s.textContent, s._anim.x]))
  }
  ok('DOM: 视频 2× 时所有滚动动画 playbackRate = 2（整层同一个值）', prCheck > 100 && prBad === 0, { prCheck, prBad })
  ok('DOM: 视频 2× 时位移 = v·Δτ（媒体时间），全体一致', moveCheck > 100 && moveBad === 0, { moveCheck, moveBad })
  ok('DOM: 正常/切换/暂停/倍速全程无逐条 playbackRate 偏差', rateViolations === 0, { rateViolations })

  ok('DOM: 固定弹幕到点才可见', sawFixedVisible > 10 && fixedEarly === 0, { sawFixedVisible, fixedEarly })
}

// ══════════════════ 场景 2：canvas 兜底路径 ══════════════════
{
  const h = await createHarness({ waapi: false })
  const { video, step, W, dmList, drawLog } = h
  const timeOf = new Map()
  for (const d of dmList) if (d.mode === 1) timeOf.set(d.text, d.t)
  const state = h.api.state
  let bad = 0
  let checked = 0
  const v1 = W / 10
  for (let i = 0; i < 180; i += 1) {
    step(FRAME)
    const tau = video.currentTime
    for (const d of drawLog()) {
      const t = timeOf.get(d.text)
      if (t === undefined) continue
      const x = d.x + 3 // sprite pad = 3
      const ex = W - v1 * (tau - t)
      if (x < -1 || x > W + 1) continue
      checked += 1
      if (Math.abs(x - ex) > 1.0) bad += 1
    }
  }
  ok('canvas: 位置来自 x(τ) = W − v·(τ − t)', checked > 200 && bad === 0, { checked, bad })

  // 切速度档：整层按当前 τ 重排（位置连续），之后全体都用新的全局速度 v2
  const v2 = (W / 10) * 1.6
  const prev = new Map()
  for (const d of drawLog()) {
    if (timeOf.has(d.text)) prev.set(d.text, d.x + 3)
  }
  const tauPrev = video.currentTime
  state.dmSpeed = 160
  step(FRAME)
  const tauNow = video.currentTime
  let contBad = 0
  let contChecked = 0
  const last = new Map()
  for (const d of drawLog()) {
    if (!timeOf.has(d.text)) continue
    const x = d.x + 3
    const x0 = prev.get(d.text)
    if (x0 !== undefined && x0 > 0 && x0 < W - 1) {
      contChecked += 1
      // 与旧速度本帧应走的距离一致：x0 − v1·Δτ
      if (Math.abs(x - (x0 - v1 * (tauNow - tauPrev))) > 1.0) contBad += 1
    }
    if (x > 0 && x < W - 1) last.set(d.text, x)
  }
  ok('canvas: 切换速度档时位置连续（按当前 τ 重排）', contChecked > 20 && contBad === 0, { contChecked, contBad })

  let spBad = 0
  let spChecked = 0
  let tauA = tauNow
  for (let i = 0; i < 90; i += 1) {
    step(FRAME)
    const tauB = video.currentTime
    for (const d of drawLog()) {
      if (!timeOf.has(d.text)) continue
      const x = d.x + 3
      const inFlight = x > 0 && x < W - 1
      const x0 = last.get(d.text)
      if (inFlight && x0 !== undefined) {
        spChecked += 1
        if (Math.abs((x0 - x) - v2 * (tauB - tauA)) > 1.0) spBad += 1
      }
      if (inFlight) last.set(d.text, x)
      else last.delete(d.text)
    }
    tauA = tauB
  }
  ok('canvas: 切速后所有在屏弹幕位移相同且等于新全局速度 v2', spChecked > 500 && spBad === 0, { spChecked, spBad })
}

// ══════════════════ 场景 3：窗口尺寸变化（W/H 同时变，字号跟着变）══════════════════
{
  const h = await createHarness()
  const { video, step, spans } = h
  const timeOf = new Map(h.dmList.map((d) => [d.text, d.t]))
  const Wold = h.W
  const vOld = Wold / 10
  for (let i = 0; i < 360; i += 1) step(FRAME) // 6s 正常播放（此时有一批在屏弹幕）
  const prev = new Map(spans().map((s) => [s.textContent, s._anim.x]))
  const prevTo = new Map(spans().map((s) => [s.textContent, s._anim.toX]))
  const tauPrev = video.currentTime
  const Wnew = 960
  const Hnew = 540
  h.setRect(Wnew, Hnew) // 触发 window resize → dmResize() → 下一帧 dmCheckGeom 检测到 W/H 变化
  step(FRAME)
  const tauNow = video.currentTime
  const vNew = Wnew / 10
  let contChecked = 0
  let contBad = 0
  for (const s of spans()) {
    const x0 = prev.get(s.textContent)
    if (x0 === undefined) continue
    const a = s._anim
    if (x0 > (prevTo.get(s.textContent) || 0) + 1 && x0 < Wold - 1) {
      const want = x0 - vOld * (tauNow - tauPrev)
      // 变窄后被推到新右边界外的弹幕应被移出在屏集合（不会出现在新画面内）
      if (want >= Wnew - 1) continue
      contChecked += 1
      if (Math.abs(a.x - want) > 0.75) contBad += 1
    }
  }
  ok('DOM: 窗口尺寸变化时在屏弹幕按 τ 重排且位置连续', contChecked > 15 && contBad === 0, {
    contChecked,
    contBad,
    before: prev.size,
    after: spans().length,
  })

  const last = new Map(shifts())
  let spChecked = 0
  let spBad = 0
  let nvChecked = 0
  let nvBad = 0
  function shifts() {
    return spans().map((s) => [s.textContent, { x: s._anim.x, tau: tauNow }])
  }
  for (let i = 0; i < 120; i += 1) {
    step(FRAME)
    const tauB = video.currentTime
    for (const s of spans()) {
      const a = s._anim
      const x = a.x
      const l = last.get(s.textContent)
      if (l && l.x > a.toX + 0.5 && l.x < Wnew - 0.5 && x > a.toX + 0.5 && x < Wnew - 0.5) {
        spChecked += 1
        if (Math.abs(l.x - x - vNew * (tauB - l.tau)) > 0.75) spBad += 1
      }
      const t = timeOf.get(s.textContent)
      if (t !== undefined && t > tauNow + 0.01) {
        const ex = Math.max(a.toX, Wnew - vNew * Math.max(0, tauB - t))
        nvChecked += 1
        if (Math.abs(x - ex) > 0.75) nvBad += 1
      }
      last.set(s.textContent, { x, tau: tauB })
    }
  }
  ok('DOM: resize 后所有在屏弹幕位移相同且等于新全局速度', spChecked > 500 && spBad === 0, { spChecked, spBad })
  ok('DOM: resize 后新出场弹幕按新 W / 新 v 的 x(τ) 运动', nvChecked > 100 && nvBad === 0, { nvChecked, nvBad })
}

// ══════════════════ 场景 4：视频真的没有弹幕（ok:true + 空 list）══════════════════
{
  const h = await createHarness({ dmList: [] })
  await new Promise((r) => setTimeout(r, 20))
  const statusNodes = []
  ;(function walk(n) {
    if (!n) return
    if (String(n.className || '') === 'dsbili-status') statusNodes.push(n)
    for (const c of n.children || []) walk(c)
  })(h.doc.body)
  const mainStatus = statusNodes.find((n) => n.textContent === '这个视频没有弹幕') || null
  const rafBefore = h.rafCount()
  let lateText = ''
  for (let i = 0; i < 30; i += 1) {
    h.step(FRAME)
    if (!lateText && statusNodes.some((n) => n.textContent === '弹幕接口返回的不是预期 XML')) lateText = 'XML 错误提示'
  }
  ok('empty danmaku: shown as no-danmaku info, not an error', !!mainStatus && (mainStatus.getAttribute('data-level') || '') === '' && !lateText, {
    found: !!mainStatus,
    level: mainStatus && mainStatus.getAttribute('data-level'),
    all: statusNodes.map((n) => n.textContent),
  })
  ok('empty danmaku: no rAF loop scheduled and no spans', h.rafCount() === rafBefore && h.spans().length === 0, { rafDelta: h.rafCount() - rafBefore })
}

// ══════════════════ 场景 5：官方弹幕特效（高级弹幕/字号/底部固定/脚本弹幕）══════════════════
{
  const fx = [
    { t: 0.3, mode: 4, color: 16646914, text: 'BOT4' },
    { t: 0.3, mode: 5, color: 16646914, text: 'TOP5' },
    { t: 0.3, mode: 1, color: 16777215, text: 'NORM' },
    { t: 0.3, mode: 1, color: 16777215, size: 100, text: 'BIG' },
    { t: 0.4, mode: 7, size: 37, color: 16646914, text: '["47","49","1-1",4.5,"《  专   业  》",0,0,"939","55","1400","200",1,"SimHei",1]' },
    { t: 0.4, mode: 7, size: 100, color: 10197915, text: '[0,0,"1-1","5","专",0,0,0,0,500,0,1,"SimHei",1,"M305,198L365,249L575,353"]' },
    { t: 0.45, mode: 8, color: 16777215, text: '{"code":1}' },
    { t: 0.45, mode: 9, color: 16777215, text: 'BAS_SCRIPT' },
  ]
  const h = await createHarness({ dmList: fx })
  for (let i = 0; i < 75; i += 1) h.step(FRAME) // τ ≈ 1.25s：高级弹幕在飞行中
  const kids = h.layer.children.slice()
  const byText = (t) => kids.find((n) => n.textContent === t) || null
  const bot = byText('BOT4')
  const top = byText('TOP5')
  ok(
    'FX: mode 4 is bottom-fixed, mode 5 is top-fixed',
    !!bot && /dsbili-dm-fixed/.test(bot.className) && parseFloat(bot.style.top) > h.H * 0.5 && !!top && /dsbili-dm-fixed/.test(top.className) && parseFloat(top.style.top) < h.H * 0.5,
    { botTop: bot && bot.style.top, topTop: top && top.style.top },
  )
  const norm = byText('NORM')
  const big = byText('BIG')
  ok(
    'FX: per-danmaku font size honoured (size 100 = 4x size 25)',
    !!norm && !!big && parseFloat(big.style.fontSize) === parseFloat(norm.style.fontSize) * 4,
    { norm: norm && norm.style.fontSize, big: big && big.style.fontSize },
  )
  const advs = kids.filter((n) => /dsbili-dm-adv/.test(n.className))
  const advA = advs.find((n) => n.textContent === '《  专   业  》') || null
  const advB = advs.find((n) => n.textContent === '专') || null
  ok('FX: mode 7 advanced danmaku rendered as effects (not raw JSON)', advs.length === 2 && !!advA && !!advB, { advs: advs.map((n) => n.textContent) })
  ok(
    'FX: advanced danmaku keeps official raw font size + linear duration',
    !!advA && advA.style.fontSize === '37px' && !!advB && advB.style.fontSize === '100px' && !!advA._anim && advA._anim.duration === 4500 && !!advB._anim && advB._anim.duration === 5000,
    { a: advA && advA.style.fontSize, b: advB && advB.style.fontSize, durA: advA && advA._anim && advA._anim.duration, durB: advB && advB._anim && advB._anim.duration },
  )
  ok(
    'FX: mode 8/9 (code/BAS) are skipped, never shown as text',
    !kids.some((n) => /BAS_SCRIPT|"code"|"1-1"/.test(n.textContent || '')),
    { texts: kids.map((n) => n.textContent).slice(0, 12) },
  )
  for (let i = 0; i < 300; i += 1) h.step(FRAME) // τ≈6.25s：最先的 adv 已过 5.6s 寿命
  ok(
    'FX: advanced danmaku expires after its own duration',
    !h.layer.children.some((n) => /dsbili-dm-adv/.test(n.className)),
    { left: h.layer.children.map((n) => n.textContent).slice(0, 12) },
  )
}

console.log('\n' + passed + ' checks passed' + (failed ? ', ' + failed + ' FAILED' : ''))
process.exit(failed ? 1 : 0)
