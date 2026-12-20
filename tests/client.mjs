/**
 * 客户端运行时冒烟测试：用一个极简 DOM stub 执行 runtime/skin.js，
 * 验证 UI 能构建、全局 API 暴露、以及 play 路径不会抛异常。不依赖浏览器。
 *
 * 运行：node tests/client.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseBiliInput,
  computePgcTrial,
  episodeDurationSeconds,
  qualityHeight,
  pgcFriendlyMessage,
  parsePgcEpisodeNumber,
  mapPgcArcPages,
  mapPgcSections,
  mapPgcFollowItem,
  mapPgcIndexItem,
} from '../lib/bili.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const code = fs.readFileSync(path.join(here, '..', 'runtime', 'skin.js'), 'utf8')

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
    loop: false,
    src: '',
    playsInline: false,
    autoplay: false,
    preload: '',
    error: null,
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
    play() {
      this.paused = false
      return Promise.resolve()
    },
    pause() {
      this.paused = true
    },
  }
  Object.defineProperty(node, 'textContent', {
    // 模拟真实 DOM：给 textContent 赋值会清掉所有子节点。
    get() {
      return Object.prototype.hasOwnProperty.call(this, '_text') ? this._text : ''
    },
    set(v) {
      this._text = String(v === null || v === undefined ? '' : v)
      this.children = []
    },
  })
  return node
}

function makeDocument() {
  return {
    createElement(tag) {
      return makeNode(tag)
    },
    getElementById() {
      return null
    },
    documentElement: makeNode('html'),
    body: makeNode('body'),
    hidden: false,
  }
}

const document = makeDocument()
// 记录 POST /download 的 body，用来断言「按当前播放画质下载」请求字段。
const downloadBodies = []
const reportBodies = []
const openedUrls = []
let ffmpegInstallCalls = 0
const openCalls = []

function stubFetch(url, opts) {
  const u = String(url)
  let payload = {}
  if (u.includes('/auth/status')) {
    payload = { ok: true, ...authState }
  } else if (u.includes('/auth/logout')) {
    authState = { loggedIn: false, account: null }
    payload = { ok: true, loggedIn: false }
  } else if (u.includes('/auth/qr')) {
    // 生成二维码（POST /auth/qr）；图片本身通过 <img> 加载，不经过 fetch。
    payload = { ok: true, key: 'k123', image: '/dsh-bili/auth/qr?key=k123' }
  } else if (u.includes('/auth/poll')) {
    payload = { ok: true, status: 'wait', message: '等待扫码' }
  } else if (u.includes('/ffmpeg/install')) {    ffmpegInstallCalls += 1
    payload =
      opts && opts.method === 'POST'
        ? { ok: true, state: 'downloading', received: 0, total: 100 }
        : { ok: true, state: 'downloading', received: 50, total: 100 }
  } else if (u.includes('/ffmpeg')) {
    payload = {
      ok: true,
      found: false,
      source: '',
      path: '',
      managedPath: 'C:/fake/ffmpeg.exe',
      downloadUrl: 'https://example.com/ffmpeg.gz',
      install: { state: 'idle', received: 0, total: 0 },
    }
  } else if (u.includes('/open')) {
    openCalls.push(u)
    payload = { ok: true, url: 'https://www.bilibili.com/video/' }
  } else if (u.includes('/downloads')) {
    payload = { ok: true, list: [], dir: '/Downloads' }
  } else if (u.includes('/download')) {
    // 先按 /download（比 /downloads 靠后判断）——注意 /downloads 在其上方。
    if (opts && opts.method === 'POST') {
      try {
        downloadBodies.push(JSON.parse(String(opts.body || '{}')))
      } catch {
        downloadBodies.push({})
      }
      payload = {
        ok: true,
        id: 'dl_1_x',
        // 带字节数，供「大小 + 速度」显示断言（1.0 MB / 4.0 MB）
        task: { id: 'dl_1_x', status: 'downloading', received: 1048576, total: 4194304, path: '/Downloads/x.mp4' },
      }
    } else {
      // 第二轮轮询收到更大的 received，用来验证速度估算（约 1 MB/s）
      payload = {
        ok: true,
        task: { id: 'dl_1_x', status: 'downloading', received: 2097152, total: 4194304, path: '/Downloads/x.mp4' },
      }
    }
  } else if (u.includes('/state')) {
    if (opts && opts.method === 'POST') payload = { ok: true }
    else payload = { ok: true, state: {} }
  } else if (u.includes('/report')) {
    try {
      reportBodies.push(JSON.parse(String((opts && opts.body) || '{}')))
    } catch {
      reportBodies.push({})
    }
    payload = { ok: true }
  } else if (u.includes('/play')) {
    payload = {
      ok: true,
      bvid: 'BV1GJ411x7h7',
      title: '测试视频',
      src: '/dsh-bili/media?bvid=BV1GJ411x7h7&cid=1',
      duration: 100,
      quality: 64,
      owner: 'o',
      season: {
        id: 99,
        title: '测试合集',
        count: 2,
        episodes: [
          { bvid: 'BV1GJ411x7h7', cid: 1, title: '合集第一集', duration: 100, page: 1 },
          { bvid: 'BV1C2', cid: 2, title: '合集第二集', duration: 120, page: 1 },
        ],
      },
    }
  } else if (u.includes('/queue')) {
    payload = { ok: true, list: [{ bvid: 'BV1', title: 'a' }, { bvid: 'BV2', title: 'b' }] }
  }
  return Promise.resolve({ json: () => Promise.resolve(payload) })
}
let authState = { loggedIn: false, account: null }

const window = {
  document,
  fetch: stubFetch,
  setTimeout,
  clearTimeout,
  MutationObserver: undefined,
    setInterval,
    clearInterval,
  console,
  location: { search: '' },
  navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0 Safari/537.36' },
  open: function (url) {
    openedUrls.push(String(url))
    return {}
  },
  __DSH_BILI_BG__: {
    version: '0.1.0',
    config: '/dsh-bili/config.json',
    play: '/dsh-bili/play',
    media: '/dsh-bili/media',
    queue: '/dsh-bili/queue',
    state: '/dsh-bili/state',
    report: '/dsh-bili/report',
    auth: {
      create: '/dsh-bili/auth/qr',
      image: '/dsh-bili/auth/qr',
      poll: '/dsh-bili/auth/poll',
      status: '/dsh-bili/auth/status',
      logout: '/dsh-bili/auth/logout',
    },
    download: {
      create: '/dsh-bili/download',
      status: '/dsh-bili/download',
      list: '/dsh-bili/downloads',
      browse: '/dsh-bili/browse',
    },
    ffmpeg: {
      status: '/dsh-bili/ffmpeg',
      install: '/dsh-bili/ffmpeg/install',
    },
    open: '/dsh-bili/open',
    defaults: { source: 'popular', count: 12, volume: 0.8, veil: 0.32, veillight: 0.3 },
  },
}
window.window = window
window.globalThis = window

const runner = new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'console', code + '\nreturn window.__DSH_BILI_BG_API__;')
runner(window, document, stubFetch, setTimeout, clearTimeout, console)

const api = window.__DSH_BILI_BG_API__
if (!api) {
  console.error('FAIL: client did not expose __DSH_BILI_BG_API__')
  process.exit(1)
}

// 触发一次播放（异步），确认不抛异常且设置 src
api.play('BV1GJ411x7h7')
await new Promise((r) => setTimeout(r, 50))

const video = findById(document.body, 'dsbili-video')
const panel = findById(document.body, 'dsbili-panel')
const launch = findById(document.body, 'dsbili-launch')

function findById(node, id) {
  if (!node) return null
  if (node.id === id) return node
  for (const c of node.children || []) {
    const hit = findById(c, id)
    if (hit) return hit
  }
  return null
}

function findByClass(node, cls) {
  if (!node) return null
  if (String(node.className || '').split(/\s+/).indexOf(cls) !== -1) return node
  for (const c of node.children || []) {
    const hit = findByClass(c, cls)
    if (hit) return hit
  }
  return null
}

/** 模拟用户在下拉里选择分组：改 value + 派发 change。 */
function chooseEpisodeGroup(root, key) {
  const sel = findByClass(root, 'dsbili-episode-select')
  if (!sel) return null
  sel.value = key
  sel.emit('change')
  return sel
}

function findByText(node, text) {
  if (!node) return null
  if (node.tagName === 'button' && node.textContent === text) return node
  for (const c of node.children || []) {
    const hit = findByText(c, text)
    if (hit) return hit
  }
  return null
}

function hasText(node, text) {
  if (!node) return false
  if (node.textContent === text) return true
  for (const c of node.children || []) if (hasText(c, text)) return true
  return false
}

function hasTextIncluding(node, sub) {
  if (!node) return false
  if (String(node.textContent || '').includes(sub)) return true
  for (const c of node.children || []) if (hasTextIncluding(c, sub)) return true
  return false
}

let pass = 0
function ok(name, cond, extra) {
  if (cond) {
    pass += 1
    console.log('PASS', name)
  } else {
    console.error('FAIL', name, extra === undefined ? '' : JSON.stringify(extra))
    process.exitCode = 1
  }
}

// ── UP 主合集/播放列表（view.ugc_season）：单 P 视频也要显示合集按钮 ──
{
  const collBtns = []
  ;(function walk(n) {
    if (!n) return
    if (String(n.className || '').indexOf('dsbili-collection-btn') !== -1) collBtns.push(n)
    for (const c of n.children || []) walk(c)
  })(document.body)
  const collSummary = findByClass(document.body, 'dsbili-episode-summary')
  ok(
    'BV ugc_season renders collection list',
    collBtns.length === 2 && !!collSummary && String(collSummary.textContent).includes('测试合集'),
    { n: collBtns.length, summary: collSummary && collSummary.textContent },
  )
  ok('collection active item is current video', !!collBtns[0] && collBtns[0].getAttribute('data-on') === '1')
  ok(
    'collection list fills available height',
    findByClass(document.body, 'dsbili-episode-box').getAttribute('data-fill') === '1',
  )
}

// ── PGC 离线纯函数：输入解析 / 毫秒时长 / 试看判定 / 错误码文案 ──
// 番剧 url 里的 ep/ss/md 都要能认出来，同时**不能破坏 BV 号的大小写规则**。
{
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  ok('pgc parse plain BV', eq(parseBiliInput('BV1GJ411X7H7'), { kind: 'video', id: 'BV1GJ411X7H7', type: 'bvid' }))
  ok(
    'pgc parse BV url keeps case',
    parseBiliInput('https://www.bilibili.com/video/BV1GJ411X7H7/?p=2').id === 'BV1GJ411X7H7',
  )
  ok(
    'pgc parse BV wins over ep query',
    parseBiliInput('https://www.bilibili.com/video/BV1GJ411X7H7?ep=999').kind === 'video',
  )
  ok('pgc parse ep number', eq(parseBiliInput('ep123'), { kind: 'ep', id: '123', type: 'ep' }))
  ok(
    'pgc parse ep url',
    eq(parseBiliInput('https://www.bilibili.com/bangumi/play/ep826497?from=search'), { kind: 'ep', id: '826497', type: 'ep' }),
  )
  ok(
    'pgc parse ss url',
    eq(parseBiliInput('https://www.bilibili.com/bangumi/play/ss26801'), { kind: 'season', id: '26801', type: 'ss' }),
  )
  ok(
    'pgc parse md url → season',
    eq(parseBiliInput('https://www.bilibili.com/bangumi/media/md22718131'), { kind: 'season', id: '22718131', type: 'md' }),
  )
  ok('pgc parse ?ep_id=', parseBiliInput('https://x/?ep_id=456').id === '456')
  ok('pgc parse aid stays video', parseBiliInput('12345').kind === 'video')
  ok('pgc parse invalid not pgc', parseBiliInput('not-a-bangumi').kind === 'video')
  ok('pgc episode duration ms→s', episodeDurationSeconds(2938060) === 2938 && episodeDurationSeconds(0) === 0)
  const trial = computePgcTrial(360193, 1426000, '会员')
  ok('pgc trial: 6min stream vs 23:46 episode', trial.trial === true && trial.trialSeconds === 360 && trial.fullSeconds === 1426, trial)
  const full = computePgcTrial(1425213, 1426000, '')
  ok('pgc full-length stream is not trial', full.trial === false && full.fullSeconds === 1426, full)
  const noMeta = computePgcTrial(360000, 0, '会员')
  ok('pgc trial fallback on vip badge without metadata', noMeta.trial === true && noMeta.trialSeconds === 360, noMeta)
  const shortFree = computePgcTrial(360000, 0, '')
  ok('pgc short free clip without badge is not trial', shortFree.trial === false)
  ok('pgc friendly code 87007', pgcFriendlyMessage(87007, '') === '需要大会员')
  ok('pgc friendly code -10403', pgcFriendlyMessage(-10403, '') === '本地区不可看')
  ok('pgc friendly code 600200', pgcFriendlyMessage('600200', '') === '付费内容')
  ok('pgc qn 80 height 1080', qualityHeight(80) === 1080 && qualityHeight(64) === 720)
  ok('pgc parse progress episode', parsePgcEpisodeNumber('看到第181话 2:31') === 181, parsePgcEpisodeNumber('看到第181话 2:31'))
  ok('pgc parse update episode', parsePgcEpisodeNumber('更新至第204话') === 204 && parsePgcEpisodeNumber('全26话') === 26)
  ok('pgc parse movie full has no episode number', parsePgcEpisodeNumber('全片') === 0 && parsePgcEpisodeNumber('2020年3月6日上映') === 0)
  {
    const f = mapPgcFollowItem(
      {
        season_id: 1,
        title: '追番测试',
        cover: 'http://i0.hdslb.com/x.jpg',
        progress: '看到第3话 1:00',
        new_ep: { index_show: '更新至第5话' },
        badge: '会员',
      },
      1,
    )
    ok(
      'pgc follow mapper: progress → pid, https cover, update text',
      f.kind === 'pgc' && f.pid === 3 && f.cover.indexOf('https://') === 0 && f.updateText === '更新至第5话' && f.badge === '会员',
      f,
    )
    const up = mapPgcIndexItem({ season_id: 2, title: '更新测试', index_show: '更新至第9话', order: '1亿播放', score: '9.0', season_type: 1 }, 'update')
    const all = mapPgcIndexItem({ season_id: 2, title: '索引测试', index_show: '全26话', season_type: 1 }, 'index')
    ok('pgc index mapper: update plays latest, index plays first', up.pid === 9 && all.pid === 1 && up.orderText.includes('1亿播放'), { up, all })
    const movie = mapPgcIndexItem({ season_id: 3, title: '电影', index_show: '2020年3月6日上映', season_type: 2 }, 'update')
    ok('pgc index mapper: movie has no episode number → pid 1', movie.pid === 1 && movie.seasonType === 2, movie)
  }
}

ok('panel built', !!panel)
ok('panel header built (fixed bar with close)', !!findByClass(document.body, 'dsbili-head') && !!findByClass(document.body, 'dsbili-close'))
ok('launch built', !!launch)
ok('video created', !!video && video.src.includes('/dsh-bili/media'))

// 关键回归：透明变量必须写到 <body>（主题把 --dsw-alias-* 定义在 body 上），
// 否则禁用 dsh-video-skin 后视频会被不透明底色盖住。
const bodyVars = document.body && document.body.style && document.body.style._p ? document.body.style._p : {}
ok('body got --dsw-alias-bg-base', bodyVars['--dsw-alias-bg-base'] !== undefined)
ok('video fit=width by default', video.getAttribute('data-fit') === 'width')
const mini = findByClass(document.body, 'dsbili-mini')
ok('floating pill has expandable mini bar (5 buttons: ▶⏭清专⚙)', !!mini && (mini.children || []).length === 5)
const miniFocus = findById(document.body, 'dsbili-mini-focus')
ok('pill has focus quick button after clear', !!miniFocus && miniFocus.textContent === '专')
// 胶囊「专」与面板按钮共用 toggleFocus（stub 的事件监听是空实现，直接走 API 验证状态流转）
api.focus()
ok('focus state on after pill click', api.state.focusOff === true)
ok('mini focus button highlighted', miniFocus.getAttribute('data-on') === '1')
api.focus()
ok('focus toggles back off', api.state.focusOff === false && miniFocus.getAttribute('data-on') === '0')
const backdrop = findById(document.body, 'dsbili-backdrop')
ok('preserve-bg mode default', !!backdrop && backdrop.getAttribute('data-bg') === 'preserve')
const progress = findById(document.body, 'dsbili-progress')
ok('seekable progress bar built', !!progress && progress.type === 'range')

// 清屏模式：给 html 挂属性，CSS 只隐藏 centerCol
const clearBeforeSurface = api.state.surface
const clearBeforeVeil = api.state.veil
api.clear()
ok('clear mode sets html attr', document.documentElement.getAttribute('data-dsbili-clear') === 'on')
ok(
  'clear mode zeroes surface opacity and veil',
  api.state.surface === 0 && api.state.veil === 0,
  { surface: api.state.surface, veil: api.state.veil },
)
api.clear()
ok('clear mode off again', document.documentElement.getAttribute('data-dsbili-clear') === null)
ok(
  'leaving clear mode restores surface and veil',
  api.state.surface === clearBeforeSurface && api.state.veil === clearBeforeVeil,
  { surface: api.state.surface, veil: api.state.veil, before: [clearBeforeSurface, clearBeforeVeil] },
)

// ── 队列列表渲染回归 ──
// 曾因面板 flex-shrink 把列表压扁导致"列表消失"；这里断言加载队列后列表条目确实渲染出来。
api.loadQueue()
await new Promise((r) => setTimeout(r, 60))
const listEl = findByClass(document.body, 'dsbili-list')
ok('queue list rendered', !!listEl && (listEl.children || []).length === 2)
ok('queue list rows have index+title', !!listEl && (listEl.children[0].children || []).length === 2)

// 面板结构回归：固定标题栏 + 顶部常驻（账号/视频详情）+ 标签页 + 可滚动内容 + 固定底部。
const scrollBody = findByClass(document.body, 'dsbili-body')
ok('panel has fixed header outside scroll body', !!scrollBody && !scrollBody.children.some((c) => c.className === 'dsbili-head'))
ok('panel has fixed nav outside scroll body', !!findByClass(document.body, 'dsbili-nav') && !findByClass(scrollBody, 'dsbili-nav'))
const navRoot = findByClass(document.body, 'dsbili-nav')
const navBtns = (navRoot.children || []).filter((c) => String(c.className || '').indexOf('dsbili-navbtn') !== -1)
ok('nav has four entries', navBtns.length === 4)
ok(
  'nav labels play/discover/download/settings',
  navBtns
    .map((b) => (b.children || []).map((c) => String(c.textContent)).join(''))
    .join('|') === '▶播放|🧭发现|⬇下载|⚙设置',
  navBtns.map((b) => (b.children || []).map((c) => c.textContent).join('')),
)
{
  const navToggle = findByClass(document.body, 'dsbili-navtoggle')
  ok('nav has collapse toggle and starts expanded', !!navToggle && navRoot.getAttribute('data-collapsed') === '0')
  if (navToggle) {
    navToggle.emit('click')
    ok('nav collapses to icons only', navRoot.getAttribute('data-collapsed') === '1' && api.state.navCollapsed === true)
    navToggle.emit('click')
    ok('nav expands back', navRoot.getAttribute('data-collapsed') === '0' && api.state.navCollapsed === false)
  }
}
const tabDefs = ['play', 'queue', 'download', 'settings']
const paneOf = (id) => (scrollBody ? scrollBody.children.find((c) => c.getAttribute && c.getAttribute('data-tab') === id) : null)
const tabCount = (scrollBody ? scrollBody.children.filter((c) => String(c.className || '').indexOf('dsbili-pane') !== -1) : []).length
ok('four tab panes built', tabCount === 4, tabCount)
ok('account tab removed', !paneOf('account'))
ok('default tab is play', api.state.tab === 'play' && paneOf('play').getAttribute('data-active') === '1', api.state.tab)

// 新 Shell：账号在 Header，当前媒体卡 + 选集在播放页，不再占顶部常驻区。
const headEl = findByClass(document.body, 'dsbili-head')
ok('header holds account', !!headEl && !!findById(headEl, 'dsbili-account'))
const playPaneEl = paneOf('play')
ok(
  'play pane holds video detail + collapsible episode box',
  !!playPaneEl && !!findByClass(playPaneEl, 'dsbili-now-top') && !!findByClass(playPaneEl, 'dsbili-episode-box'),
)
ok(
  'account and video detail separated by shell views',
  !!headEl && !findByClass(headEl, 'dsbili-now-top') && !!playPaneEl && !findById(playPaneEl, 'dsbili-account'),
)
ok('panel has resize handle', !!findByClass(document.body, 'dsbili-resize'))
{
  const resizeDirs = []
  ;(function walk(n) {
    if (!n) return
    if (String(n.className || '').indexOf('dsbili-resize-') !== -1) resizeDirs.push(n.getAttribute('data-dir'))
    for (const c of n.children || []) walk(c)
  })(document.body)
  ok('panel resizes from all 8 directions', ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].every((d) => resizeDirs.indexOf(d) !== -1), resizeDirs)
}
ok('mini player built for non-play views', !!findById(document.body, 'dsbili-miniplayer'))
const nowLabelEl = findByClass(document.body, 'dsbili-now-label')
ok('video detail card has playing label', !!nowLabelEl && String(nowLabelEl.textContent) === '正在播放', nowLabelEl && nowLabelEl.textContent)
const nowTop = findByClass(document.body, 'dsbili-now-top')
ok('video detail is clickable (title hint)', !!nowTop && String(nowTop.getAttribute('title')).includes('浏览器'))
openCalls.length = 0
openedUrls.length = 0
api.openVideo()
await new Promise((r) => setTimeout(r, 40))
ok('web mode opens via browser window.open (not host route)', openedUrls.length === 1 && openCalls.length === 0, openedUrls)
// 桌面壳(Electron UA)仍走宿主 /open 打开系统浏览器
window.navigator.userAgent = 'Mozilla/5.0 (Windows NT 10.0) Electron/28.0.0 Chrome/120 Safari/537.36'
openCalls.length = 0
openedUrls.length = 0
api.openVideo()
await new Promise((r) => setTimeout(r, 40))
ok('desktop(electron) opens via host open route', openCalls.length === 1 && openCalls[0].includes('/dsh-bili/open?bvid='), openCalls)
window.navigator.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0 Safari/537.36'

// 分类正确：音量在「播放」；界面不透明度/蒙版在「设置」；来源切换与列表在「列表」
const playPane = paneOf('play')
const settingsPane = paneOf('settings')
const queuePane = paneOf('queue')
ok('play pane has volume', !!playPane && hasText(playPane, '音量'))
ok('settings pane has opacity/veil', !!settingsPane && hasText(settingsPane, '界面不透明度') && hasText(settingsPane, '蒙版浓度'))
ok('queue pane has source switcher + list', !!queuePane && hasText(queuePane, '推荐'))
// 播放页顺序：控制按钮(暂停/上一支/下一支) 在进度条**上面**；音量滑动条在进度条下面
const playKids = playPane ? playPane.children : []
const hasDescendantId = (node, id) => {
  for (const child of node.children || []) {
    if (child.id === id) return true
    if (hasDescendantId(child, id)) return true
  }
  return false
}
const idxControls = playKids.findIndex((c) => (c.children || []).some((x) => x.textContent === '⏭ 下一支'))
// 进度条行：进度 range 包在缓冲层容器（dsbili-progress）里，深搜 id
const idxProgress = playKids.findIndex((c) => hasDescendantId(c, 'dsbili-progress'))
const idxVolume = playKids.findIndex((c) => (c.children || []).some((x) => String(x.className || '').includes('dsbili-range') && hasText(c, '音量')))
ok('layout: play controls above progress', idxControls >= 0 && idxProgress > idxControls, { idxControls, idxProgress })
ok('layout: volume slider right below progress', idxVolume > idxProgress, { idxProgress, idxVolume })
// 静音按钮：只在音量行、只有图标
const muteBtnEl = findByClass(document.body, 'dsbili-mute-btn')
ok('mute button only shows icon', !!muteBtnEl && (muteBtnEl.textContent === '🔊' || muteBtnEl.textContent === '🔇'), muteBtnEl && muteBtnEl.textContent)
ok('mute button lives in volume row', !!muteBtnEl && !!idxVolume && hasText(playKids[idxVolume], '🔊'))
// 专注 + 清屏 在设置页；清屏按钮不再只在悬浮胶囊
ok('settings pane has focus toggle', !!settingsPane && hasTextIncluding(settingsPane, '专注隐藏'))
const settingsClear = findById(document.body, 'dsbili-settings-clear')
ok('settings pane has clear-screen button', !!settingsClear && hasTextIncluding(settingsPane, '清屏'), settingsClear && settingsClear.textContent)
// 来源切换紧邻列表（同一标签页内，来源在上、列表在下）
const queueKids = queuePane ? queuePane.children : []
const qIdxSource = queueKids.findIndex((c) => (c.children || []).some((x) => hasText(x, '推荐')))
const qIdxList = queueKids.findIndex((c) => String(c.className || '').split(/\s+/).indexOf('dsbili-list') !== -1)
ok('layout: source switcher right above list', qIdxSource >= 0 && qIdxList > qIdxSource, { qIdxSource, qIdxList })
// 切标签：只有目标页 active
api.tab('queue')
ok('tab switch marks only queue active', paneOf('queue').getAttribute('data-active') === '1' && paneOf('play').getAttribute('data-active') === '0')
ok('tab state remembered', api.state.tab === 'queue', api.state.tab)
const miniEl = findById(document.body, 'dsbili-miniplayer')
ok('mini player appears on non-play view', !!miniEl && miniEl.getAttribute('data-show') === '1')
api.tab('play')
ok('mini player hidden on play view', !!miniEl && miniEl.getAttribute('data-show') === '0')
ok('panel default width applied', String(panel.style.width) === '420px', panel.style.width)
ok('status lives in fixed footer', !!findByClass(document.body, 'dsbili-footer') && !!findByClass(document.body, 'dsbili-status'))
ok('panel draggable title (cursor move class present)', !!findByClass(document.body, 'dsbili-head'))

// ── 下载当前视频 ──
// 面板 body 里渲染了下载区块与按钮；当前已加载视频（api.play 已设置 st.current）时按钮可用。
const dlBtn = findById(document.body, 'dsbili-dl-btn')
const dlRow = findByClass(document.body, 'dsbili-dlrow')
ok('download section rendered in panel body', !!dlRow && !!dlBtn && dlRow !== null)
ok('download button enabled after current loaded', !!dlBtn && dlBtn.disabled === false)
// 面板应显示宿主解析出的保存目录（避免用户不知道文件去哪了）
const dlDirEl = findByClass(document.body, 'dsbili-dl-dir')
ok(
  'download dir row shows 每次询问 by default',
  !!dlDirEl && String(dlDirEl.textContent) === '每次询问',
  dlDirEl && dlDirEl.textContent,
)

// ffmpeg：未检测到时显示「下载 ffmpeg」按钮 + 说明；点一下会发起安装请求。
const ffBtn = document.getElementById ? null : null
const ffBtnEl = findById(document.body, 'dsbili-ffmpeg-btn')
const ffStatusEl = findByClass(document.body, 'dsbili-ffmpeg-status')
ok('ffmpeg section built (no binary → download button)', !!ffBtnEl && String(ffBtnEl.textContent).includes('下载 ffmpeg'), ffBtnEl && ffBtnEl.textContent)
ok('ffmpeg status explains two-file fallback', !!ffStatusEl && String(ffStatusEl.textContent).includes('未检测到 ffmpeg'), ffStatusEl && ffStatusEl.textContent)
api.ffmpeg.install()
await new Promise((r) => setTimeout(r, 80))
ok('ffmpeg install request fired', ffmpegInstallCalls >= 1, ffmpegInstallCalls)

// 循环开关：默认开；点一下关、再点开；单文件模式 video.loop 跟随。
const loopBtnEl = findById(document.body, 'dsbili-loop-btn')
ok('loop toggle button built', !!loopBtnEl)
ok('loop on by default', api.state.loop === true && loopBtnEl.getAttribute('data-on') === '1', api.state.loop)
api.loop()
ok('loop off after toggle', api.state.loop === false && loopBtnEl.getAttribute('data-on') === '0', api.state.loop)
api.loop()
ok('loop on again', api.state.loop === true && loopBtnEl.getAttribute('data-on') === '1', api.state.loop)
// 列表连播 / 单曲循环互斥：开一个自动关另一个
api.carousel()
ok('carousel on turns loop off (mutually exclusive)', api.state.carousel === true && api.state.loop === false, {
  carousel: api.state.carousel,
  loop: api.state.loop,
})
api.loop()
ok('loop on turns carousel off (mutually exclusive)', api.state.loop === true && api.state.carousel === false, {
  loop: api.state.loop,
  carousel: api.state.carousel,
})
const carouselBtnEl = findByText(document.body, '🔁 列表连播')
ok('carousel button labelled 列表连播', !!carouselBtnEl)
const dmBtnEl = findById(document.body, 'dsbili-dm-btn')
ok(
  'danmaku + carousel + loop share one button row',
  !!dmBtnEl && !!dmBtnEl.parentNode && (dmBtnEl.parentNode.children || []).length === 3,
  dmBtnEl && dmBtnEl.parentNode && dmBtnEl.parentNode.children.map((b) => b.textContent),
)
const rateRangeEl = findByClass(document.body, 'dsbili-rate-range')
ok('rate slider built with current value', !!rateRangeEl && Number(rateRangeEl.value) === 1, rateRangeEl && rateRangeEl.value)
if (rateRangeEl) {
  rateRangeEl.value = '1.5'
  rateRangeEl.emit('input')
  await new Promise((r) => setTimeout(r, 10))
  ok('rate slider updates playback rate', Number(api.state.rate) === 1.5, api.state.rate)
  ok(
    'rate tick marks sync active state',
    (findByClass(document.body, 'dsbili-rate-ticks').children || []).some(
      (t) => t.getAttribute('data-rate') === '1.5' && t.getAttribute('data-on') === '1',
    ),
  )
}
ok('refresh button labelled 刷新列表', !!findById(document.body, 'dsbili-refresh-btn'))

// 下载状态行要显示「大小 / 总大小」（以及后续轮询的速度）。
api.download()
await new Promise((r) => setTimeout(r, 80))
const dlStatusEl = findByClass(document.body, 'dsbili-dl-status')
const dlText = dlStatusEl ? String(dlStatusEl.textContent) : ''
ok('download request carries quality mode=single', downloadBodies.length > 0 && downloadBodies[0].quality && downloadBodies[0].quality.mode === 'single', downloadBodies[0] && downloadBodies[0].quality)
ok('download status shows received/total size', dlText.includes('1.0 MB') && dlText.includes('4.0 MB'), dlText)
ok('download status shows percent when total known', dlText.includes('25%'), dlText)
// 第二次轮询（约 1s 后）received 增长 → 状态行应出现速度（KB/s 或 MB/s，取决于轮询间隔）
await new Promise((r) => setTimeout(r, 1400))
const dlText2 = dlStatusEl ? String(dlStatusEl.textContent) : ''
ok('download status shows speed', /(KB|MB)\/s/.test(dlText2), dlText2)
// 下载中按钮变成「取消」，再点即中途取消并恢复按钮
ok('download button becomes cancel while running', dlBtn.textContent === '✕ 取消下载', dlBtn.textContent)
api.download()
await new Promise((r) => setTimeout(r, 60))
const dlText3 = dlStatusEl ? String(dlStatusEl.textContent) : ''
ok('mid-download cancel acknowledged', dlText3.includes('已取消下载'), dlText3)
ok('download button restored after cancel', dlBtn.textContent === '⬇ 下载视频' && dlBtn.disabled === false)

// ── 仅音频：按钮 → 请求带 mode=audio → 状态行说音频/m4a → 运行中禁用 ──
const audioBtn = findById(document.body, 'dsbili-dl-audio-btn')
ok('audio-only button rendered', !!audioBtn && String(audioBtn.textContent).includes('仅音频'), audioBtn && audioBtn.textContent)
ok('audio-only button enabled when a video is loaded', !!audioBtn && audioBtn.disabled === false)
downloadBodies.length = 0
audioBtn.emit('click')
const audioPending = dlStatusEl ? String(dlStatusEl.textContent) : ''
ok('audio-only pending status mentions 音频 + m4a', /音频/.test(audioPending) && /m4a/.test(audioPending), audioPending)
await new Promise((r) => setTimeout(r, 80))
ok('audio-only request carries mode=audio', !!downloadBodies[0] && downloadBodies[0].mode === 'audio', downloadBodies[0] && downloadBodies[0].mode)
ok(
  'audio-only request still carries the current quality',
  !!downloadBodies[0] && !!downloadBodies[0].quality && typeof downloadBodies[0].quality.mode === 'string',
  downloadBodies[0] && downloadBodies[0].quality,
)
ok('audio button disabled while running', !!audioBtn && audioBtn.disabled === true)
ok('main button becomes cancel while audio runs', dlBtn.textContent === '✕ 取消下载', dlBtn.textContent)
api.download() // 再点主按钮 = 取消
await new Promise((r) => setTimeout(r, 60))
ok('audio cancel restores both buttons', dlBtn.textContent === '⬇ 下载视频' && audioBtn.disabled === false)

// 视频下载请求应明确带 mode=video（宿主据此区分，不靠猜）
downloadBodies.length = 0
api.download()
await new Promise((r) => setTimeout(r, 80))
ok('video download request carries mode=video', !!downloadBodies[0] && downloadBodies[0].mode === 'video', downloadBodies[0] && downloadBodies[0].mode)
api.download()
await new Promise((r) => setTimeout(r, 60))

// 未登录：默认来源应为「热门」
ok('default source popular when logged out', api.state.source === 'popular', api.state.source)

// ── 账号区 / 首页推荐 ──
const account = findById(document.body, 'dsbili-account')
ok('account area built', !!account)
ok('account shows QR login when logged out', !!findByClass(document.body, 'dsbili-account-login'))
// 未登录：左「未登录」+ 右「扫码登录」
const accState = findByClass(document.body, 'dsbili-account-state')
ok('logged-out shows 未登录 on the left', !!accState && String(accState.textContent) === '未登录', accState && accState.textContent)
ok('login button labelled 扫码登录', !!findByText(document.body, '扫码登录'))
ok('feed source button present', !!findById(document.body, 'dsbili-src-feed'))

// 来源按钮顺序：推荐 → 热门 → 排行 → 番剧 → 宅舞
const sourceRow = (queuePane ? queuePane.children : []).find((c) => (c.children || []).some((x) => x.textContent === '推荐'))
if (sourceRow) {
  const order = sourceRow.children.map((b) => b.textContent)
  ok('source order: feed before popular', order.indexOf('推荐') < order.indexOf('热门'), order)
}

// 点“二维码登录”→ 显示二维码 + 状态
if (api.auth && api.auth.startQr) api.auth.startQr()
await new Promise((r) => setTimeout(r, 60))
const qrImg = findByClass(document.body, 'dsbili-qr-img')
ok('qr image shown after login click', !!qrImg && String(qrImg.src).includes('key=k123'))
ok('qr status text shown', !!findByClass(document.body, 'dsbili-qr-status'))
if (api.auth && api.auth.stopQr) api.auth.stopQr()

// 登录成功 → 头像 + 昵称 + 退出按钮；未登录按钮隐藏
authState = { loggedIn: true, account: { uname: '阿B测试', mid: 7, face: 'http://x/face.png', vip: true, vipLabel: '大会员' } }
if (api.auth && api.auth.refresh) api.auth.refresh()
await new Promise((r) => setTimeout(r, 40))
const accName = findByClass(document.body, 'dsbili-account-name')
ok('account shows nickname', !!accName && accName.textContent === '阿B测试')
ok('default source switches to feed when logged in', api.state.source === 'feed', api.state.source)
const accAvatar = findByClass(document.body, 'dsbili-account-avatar')
ok('account shows avatar', !!accAvatar && accAvatar.src === 'http://x/face.png')
const accVip = findByClass(document.body, 'dsbili-account-vip')
ok('account shows VIP badge', !!accVip && String(accVip.textContent) === '大会员', accVip && accVip.textContent)
ok('account hides login button when logged in', !findByClass(document.body, 'dsbili-account-login'))
ok('account shows logout button', !!findByClass(document.body, 'dsbili-account-logout'))
ok('logout button labelled 退出登录', !!findByText(document.body, '退出登录'))
ok('logged-in no 未登录 text', !findByClass(document.body, 'dsbili-account-state'))

// 观看进度上报到 B 站账号（心跳）
{
  const hv = findById(document.body, 'dsbili-video')
  if (hv) hv.currentTime = 37
  if (api.state.current) api.state.current.cid = 1
  api.state.playing = true
  api.endCheck()
  await new Promise((r) => setTimeout(r, 40))
  const hb = reportBodies[reportBodies.length - 1]
  ok(
    'playback progress heartbeat sent to account',
    !!hb && hb.cid === 1 && hb.bvid === 'BV1GJ411x7h7' && hb.playedTime === 37 && hb.duration === 100,
    hb,
  )
  ok('report result recorded in state', !!api.state.report && api.state.report.ok === true, api.state.report)
  api.state.playing = false
}

// 退出 → 回到未登录视图
if (api.auth && api.auth.logout) api.auth.logout()
await new Promise((r) => setTimeout(r, 40))
ok('after logout shows login button again', !!findByClass(document.body, 'dsbili-account-login'))
ok('source falls back to popular after logout', api.state.source === 'popular', api.state.source)

// ── 重启续播：上次「暂停」退出，重启后也要把那个视频恢复回来（不能丢）──
const recoverDoc = makeDocument()
const recoverPlayCalls = []
function recoverFetch(url, opts) {
  const u = String(url)
  let payload = {}
  if (u.includes('/auth/status')) payload = { ok: true, loggedIn: false, account: null }
  else if (u.includes('/state')) {
    payload =
      opts && opts.method === 'POST'
        ? { ok: true }
        : {
            ok: true,
            state: {
              bvid: 'BV1GJ411x7h7',
              title: '暂停的视频',
              time: 42,
              playing: false,
              // 专注模式（隐藏画面）也要跟着重启恢复
              focusOff: true,
              source: 'popular',
              sourcePicked: true,
              resume: true,
              // 音量也要跨重启恢复（曾出现重启后变最大音量）
              volume: 0.35,
              // 跳过片头片尾设置也要跨重启恢复，并且控件要显示成恢复后的值
              skipIntro: true,
              skipIntroSec: 120,
              skipOutroSec: 45,
            },
          }
  } else if (u.includes('/play')) {
    recoverPlayCalls.push(u)
    payload = {
      ok: true,
      bvid: 'BV1GJ411x7h7',
      title: '暂停的视频',
      src: '/dsh-bili/media?bvid=BV1GJ411x7h7&cid=1',
      duration: 100,
      quality: 64,
      owner: 'o',
    }
  } else if (u.includes('/queue')) payload = { ok: true, list: [] }
  return Promise.resolve({ json: () => Promise.resolve(payload) })
}
const recoverWin = {
  document: recoverDoc,
  fetch: recoverFetch,
  setTimeout,
  clearTimeout,
  MutationObserver: undefined,
    setInterval,
    clearInterval,
  console,
  location: { search: '' },
  __DSH_BILI_BG__: window.__DSH_BILI_BG__,
}
recoverWin.window = recoverWin
recoverWin.globalThis = recoverWin
const recoverRunner = new Function(
  'window',
  'document',
  'fetch',
  'setTimeout',
  'clearTimeout',
  'console',
  code + '\nreturn window.__DSH_BILI_BG_API__;',
)
const recoverApi = recoverRunner(recoverWin, recoverDoc, recoverFetch, setTimeout, clearTimeout, console)
await new Promise((r) => setTimeout(r, 220))
const recoverVideo = findById(recoverDoc.body, 'dsbili-video')
ok('focus-cold restart: video playback not loaded at all', recoverApi.state.current === null && recoverPlayCalls.length === 0, { current: !!recoverApi.state.current, playCalls: recoverPlayCalls.length })
ok('focus-cold restart: no video element or backdrop created', !recoverVideo && !findById(recoverDoc.body, 'dsbili-backdrop'))
ok('focus-cold restart: keeps saved resume position for later', recoverApi.state.pendingSeek === 42, recoverApi.state.pendingSeek)
{
  const recoverSkipToggle = findById(recoverDoc.body, 'dsbili-skip-toggle')
  const recoverSkipAdToggle = findById(recoverDoc.body, 'dsbili-skip-ad-toggle')
  const recoverSkipRecToggle = findById(recoverDoc.body, 'dsbili-skip-rec-toggle')
  const recoverSkipIntro = findById(recoverDoc.body, 'dsbili-skip-intro')
  ok(
    'skip settings restored into UI after restart',
    !!recoverSkipToggle &&
      recoverSkipToggle.checked === true &&
      !!recoverSkipIntro &&
      String(recoverSkipIntro.value) === '120' &&
      recoverApi.state.skipIntroSec === 120 &&
      recoverApi.state.skipAd === true &&
      recoverApi.state.skipRec === true &&
      !!recoverSkipAdToggle &&
      recoverSkipAdToggle.checked === true &&
      !!recoverSkipRecToggle &&
      recoverSkipRecToggle.checked === true,
    { checked: recoverSkipToggle && recoverSkipToggle.checked, intro: recoverSkipIntro && recoverSkipIntro.value },
  )
}
// 专注模式重启恢复：状态保持；视频播放部分在冷启动时不加载（上面已断言）；关闭专注后才加载保存的视频
ok('focus mode restored after restart', recoverApi.state.focusOff === true)
recoverApi.focus()
await new Promise((r) => setTimeout(r, 300))
const recoverVideo2 = findById(recoverDoc.body, 'dsbili-video')
ok(
  'leaving focus after cold restart loads the saved video',
  recoverPlayCalls.length === 1 && !!recoverApi.state.current && recoverApi.state.current.bvid === 'BV1GJ411x7h7' && !!recoverVideo2 && String(recoverVideo2.src).includes('BV1GJ411x7h7'),
  { playCalls: recoverPlayCalls.length, src: recoverVideo2 && String(recoverVideo2.src) },
)
ok('leaving focus applies volume and plays', !!recoverVideo2 && Math.abs(recoverVideo2.volume - 0.35) < 0.001 && recoverVideo2.paused === false, recoverVideo2 && { vol: recoverVideo2.volume, paused: recoverVideo2.paused })
ok('leaving focus restores the saved position', recoverApi.state.pendingSeek === 42, recoverApi.state.pendingSeek)
recoverApi.teardown() // 清掉结尾看门狗等定时器，避免测试进程不退出

// ── 登录后高清（DASH+MSE）：开关 + 分轨清晰度 + 回退路径 ──
{
  const hdDoc = makeDocument()
  // 伪造一个可用的 MSE 播放器：create 记下 tracks，加载后立刻 onStatus('ready')。
  const playerCalls = []
  const dashOpts = []
  function FakeDashPlayer(opts) {
    dashOpts.push(opts)
    if (opts && typeof opts.onStatus === 'function') {
      // 异步触发 ready，模拟 MSE 就绪
      setTimeout(() => opts.onStatus('ready'), 10)
    }
    return {
      load() {
        playerCalls.push({ kind: 'load', tracks: opts && opts.tracks })
      },
      destroy() {
        playerCalls.push({ kind: 'destroy' })
      },
      seek(t) {
        playerCalls.push({ kind: 'seek', t })
      },
      play() {},
    }
  }
  const fakeDashLib = {
    version: '1.0.0',
    supported: () => true,
    create: (opts) => FakeDashPlayer(opts),
  }

  let hdAuth = { loggedIn: true, account: { uname: 'HD测试', mid: 8 } }
  // 模拟「服务端说拿不到高清」：hd=1 仍返回 hd:false + fallback + 可播单文件
  let hdServerFallback = false
  // 记录每次 /play 请求 URL(断言关高清=锁 720P 档的 qn)
  const hdPlayUrls = []
  const hdMediaCalls = []
  function hdFetch(url, opts) {
    const u = String(url)
    if (u.includes('/play')) hdPlayUrls.push(u)
    if (u.includes('/media')) hdMediaCalls.push(u)
    let payload = {}
    if (u.includes('/auth/status')) payload = { ok: true, ...hdAuth }
    else if (u.includes('/state')) {
      payload = opts && opts.method === 'POST' ? { ok: true } : { ok: true, state: {} }
    }
    else if (u.includes('/download') && opts && opts.method === 'POST') {
      try {
        downloadBodies.push(JSON.parse(String(opts.body || '{}')))
      } catch {
        downloadBodies.push({})
      }
      payload = { ok: true, id: 'dl_hd', task: { id: 'dl_hd', status: 'downloading', received: 0, total: 0, height: 1080, quality: 'hd' } }
    }
    // 高清请求：返回 DASH 分轨（照真实 B 站：每个清晰度有 avc1/hvc1/av01 三条 → 共 12 条）
    else if (u.includes('/play') && u.includes('hd=1')) {
      if (hdServerFallback) {
        payload = {
          ok: true,
          hd: false,
          fallback: '此时拿不到高清分轨，已回退 720p',
          bvid: 'BV1HDTEST',
          title: '高清测试',
          src: '/dsh-bili/media?bvid=BV1HDTEST&cid=1',
          duration: 200,
          quality: 64,
        }
      } else {
      const mk = (index, id, height, codecs) => ({
        index,
        id,
        height,
        codecs,
        mimeType: 'video/mp4',
        media: `/dsh-bili/media?bvid=BV1HDTEST&cid=1&kind=video&idx=${index}&qn=80`,
      })
      payload = {
        ok: true,
        hd: true,
        bvid: 'BV1HDTEST',
        title: '高清测试',
        duration: 200,
        height: 1080,
        quality: 80,
        format: 'dash',
        src: '/dsh-bili/media?bvid=BV1HDTEST&cid=1',
        mediaBase: 'http://127.0.0.1:55999',
        videoTracks: [
          mk(0, 80, 1080, 'avc1.640033'),
          mk(1, 80, 1080, 'hvc1.1.6.L150.90'),
          mk(2, 80, 1080, 'av01.0.08M.08'),
          mk(3, 64, 720, 'avc1.640033'),
          mk(4, 64, 720, 'hvc1.1.6.L120.90'),
          mk(5, 64, 720, 'av01.0.08M.08'),
          mk(6, 32, 480, 'avc1.640033'),
          mk(7, 32, 480, 'hvc1.1.6.L120.90'),
          mk(8, 32, 480, 'av01.0.08M.08'),
          mk(9, 16, 360, 'hvc1.1.6.L120.90'),
          mk(10, 16, 360, 'avc1.640033'),
          mk(11, 16, 360, 'av01.0.08M.08'),
          // 同高度但不同 qn：1080P 高码率(112) 与 1080P 高清(80) 都应各占一个按钮。
          mk(12, 112, 1080, 'avc1.640032'),
          mk(13, 112, 1080, 'hvc1.1.6.L150.90'),
          mk(14, 112, 1080, 'av01.0.08M.08'),
          // 4K 轨（用于验证高分轨失败时先退 1080P 档）
          mk(15, 120, 2160, 'avc1.640033'),
          mk(16, 120, 2160, 'hvc1.1.6.L153.90'),
          mk(17, 120, 2160, 'av01.0.12M.08'),
          // HDR 轨（qn 125）：没有 matchMedia 视为非 HDR 环境
          mk(18, 125, 2160, 'hvc1.2.4.L153.90'),
        ],
        audioTracks: [
          { index: 0, id: 30232, codecs: 'mp4a.40.2', mimeType: 'audio/mp4', media: '/dsh-bili/media?bvid=BV1HDTEST&cid=1&kind=audio&idx=0&qn=80' },
          { index: 1, id: 30280, codecs: 'mp4a.40.2', mimeType: 'audio/mp4', media: '/dsh-bili/media?bvid=BV1HDTEST&cid=1&kind=audio&idx=1&qn=80' },
        ],
        dash: { defaultVideoIndex: 0, defaultAudioIndex: 0 },
        supportFormats: [
          { quality: 125, new_description: 'HDR 真彩' },
          { quality: 120, new_description: '4K 超高清' },
          { quality: 112, new_description: '1080P 高码率' },
          { quality: 80, new_description: '1080P 高清' },
          { quality: 64, new_description: '720P 准高清' },
          { quality: 32, new_description: '480P 标清' },
          { quality: 16, new_description: '360P 流畅' },
        ],
      }
      }
    }
    // 单文件回退
    else if (u.includes('/play')) {
      payload = { ok: true, bvid: 'BV1HDTEST', title: '高清测试', src: '/dsh-bili/media?bvid=BV1HDTEST&cid=1', duration: 200, quality: 64 }
    }
    return Promise.resolve({ json: () => Promise.resolve(payload), headers: { get: () => '' } })
  }

  const hdWin = {
    document: hdDoc,
    fetch: hdFetch,
    setTimeout,
    clearTimeout,
    MutationObserver: undefined,
    setInterval,
    clearInterval,
    console,
    // http(s) 页面语境：直连 mediaBase 允许尝试（dsh-app:// 页面会被 Host 围栏 403，直连仅浏览器模式有效）
    location: { search: '', protocol: 'http:' },
    __DSH_BILI_BG__: window.__DSH_BILI_BG__,
    __DSH_BILI_DASH__: fakeDashLib,
  }
  hdWin.window = hdWin
  hdWin.globalThis = hdWin
  const hdRunner = new Function(
    'window',
    'document',
    'fetch',
    'setTimeout',
    'clearTimeout',
    'console',
    code + '\nreturn window.__DSH_BILI_BG_API__;',
  )
  const hdApi = hdRunner(hdWin, hdDoc, hdFetch, setTimeout, clearTimeout, console)
  await new Promise((r) => setTimeout(r, 80))

  const hdBtnEl = findById(hdDoc.body, 'dsbili-hd-btn')
  ok('hd toggle button built', !!hdBtnEl && hdBtnEl.textContent.indexOf('高清') !== -1)
  ok('hd off by default', hdApi.state.hd === false)
  // 先播一个单文件视频，再开高清（真实交互顺序：播放中切换画质）。
  hdApi.play('BV1HDTEST')
  await new Promise((r) => setTimeout(r, 60))
  ok('base play loaded a current video', !!hdApi.state.current && hdApi.state.current.bvid === 'BV1HDTEST')
  // 保位置：先定位到 42s，再开高清，应该从 42s 继续而不是回到 0。
  const hdBaseVideo = findById(hdDoc.body, 'dsbili-video')
  if (hdBaseVideo) hdBaseVideo.currentTime = 42
  // 打开高清 → 重新解析 hd=1 → startDash → MSE ready → hdEffective
  playerCalls.length = 0
  hdApi.hd()
  await new Promise((r) => setTimeout(r, 140))
  ok('hd enabled after toggle', hdApi.state.hd === true)
  ok('hd effective (MSE ready) after load', hdApi.state.hdEffective === true)
  ok(
    'mse horizon adapts to short video (200s → 60s, not 240s)',
    !!dashOpts[0] && Number(dashOpts[0].horizon) === 60,
    dashOpts[0] && dashOpts[0].horizon,
  )
  // dsh-app 可能吞掉 Range 头：客户端必须把范围同时写进 `_br` 查询参数，宿主才稳定 206。
  {
    const opt = dashOpts[dashOpts.length - 1]
    const before = hdMediaCalls.length
    if (opt && typeof opt.fetchFn === 'function') {
      opt.fetchFn('http://127.0.0.1:55999/dsh-bili/media?bvid=BV1HDTEST&cid=1&kind=video&idx=0&qn=80', {
        headers: { Range: 'bytes=0-1023' },
      })
      await new Promise((r) => setTimeout(r, 40))
    }
    ok(
      'dash fetch appends range to _br query',
      hdMediaCalls.length > before && String(hdMediaCalls[hdMediaCalls.length - 1]).includes('_br=0-1023'),
      hdMediaCalls[hdMediaCalls.length - 1],
    )
  }
  ok('hd player created with two tracks', playerCalls.some((c) => c.kind === 'load' && c.tracks && c.tracks.video && c.tracks.audio))
  ok(
    'hd uses direct mediaBase for fetch',
    playerCalls.some(
      (c) => c.kind === 'load' && c.tracks && c.tracks.video.media.indexOf('http://127.0.0.1:55999') === 0,
    ),
    playerCalls.length ? playerCalls[0].tracks && playerCalls[0].tracks.video.media : '',
  )
  // 切高清保住进度：MSE ready 后应 seek 回到 42s
  ok('hd switch preserves playback position (seek 42)', playerCalls.some((c) => c.kind === 'seek' && Number(c.t) === 42), playerCalls)
  // 去重后的清晰度按钮：12 条原始分轨(4 高度 × 3 编码) → 4 个按钮，且默认选中 1080P(avc1 idx0)
  const btnsOfWrap = []
  ;(function collect(elNode) {
    if (!elNode) return
    if (String(elNode.className || '').indexOf('dsbili-hd-btn') !== -1 && elNode !== hdBtnEl) btnsOfWrap.push(elNode)
    for (const c of elNode.children || []) collect(c)
  })(hdDoc.body)
  ok('quality buttons deduped per qn, not per height (7)', btnsOfWrap.length === 7, btnsOfWrap.map((b) => b.textContent))
  ok(
    'same-height high-bitrate and standard 1080P are separate buttons with official labels',
    btnsOfWrap.map((b) => b.textContent).join(',') === 'HDR 真彩,4K 超高清,1080P 高码率,1080P 高清,720P 准高清,480P 标清,360P 流畅',
    btnsOfWrap.map((b) => b.textContent),
  )
  ok(
    'default quality is the track at idx 0 (1080P)',
    !!btnsOfWrap.find((b) => b.getAttribute('data-index') === '0' && b.getAttribute('data-on') === '1'),
    btnsOfWrap.map((b) => [b.getAttribute('data-index'), b.getAttribute('data-on')]),
  )
  {
    const qWrapNode = btnsOfWrap[0] && btnsOfWrap[0].parentNode
    let prevented = false
    if (qWrapNode) {
      qWrapNode.scrollWidth = 500
      qWrapNode.clientWidth = 160
      qWrapNode.scrollLeft = 0
      qWrapNode.emit('wheel', { deltaY: 90, deltaX: 0, preventDefault: () => { prevented = true } })
    }
    ok('quality strip wheel scrolls horizontally', !!qWrapNode && qWrapNode.scrollLeft === 90 && prevented, qWrapNode && qWrapNode.scrollLeft)
  }
  // 高清播放中下载 → 请求应带 mode=hd、当前高度与分轨索引（宿主据此下 1080p DASH）
  downloadBodies.length = 0
  hdApi.download()
  await new Promise((r) => setTimeout(r, 60))
  const hdDlBody = downloadBodies[0]
  ok(
    'download request carries current hd quality',
    !!hdDlBody &&
      hdDlBody.quality &&
      hdDlBody.quality.mode === 'hd' &&
      hdDlBody.quality.height === 1080 &&
      hdDlBody.quality.videoIndex === 0 &&
      hdDlBody.quality.qn === 80,
    hdDlBody && hdDlBody.quality,
  )
  // 画质偏好持久化：选 1080P 高码率后记住 qn=112，重新加载同一视频仍选它。
  {
    const highRateBtn = btnsOfWrap.find((b) => b.textContent === '1080P 高码率')
    if (highRateBtn) {
      highRateBtn.emit('click')
      await new Promise((r) => setTimeout(r, 60))
    }
    ok(
      'choosing a quality persists preferred qn',
      hdApi.state.preferredQn === 112 && Number(hdApi.state.dashVideoIndex) === 12,
      { pref: hdApi.state.preferredQn, index: hdApi.state.dashVideoIndex },
    )
    hdApi.play('BV1HDTEST')
    await new Promise((r) => setTimeout(r, 160))
    ok(
      'preferred quality survives reload',
      Number(hdApi.state.dashVideoIndex) === 12 && hdApi.state.preferredQn === 112,
      { pref: hdApi.state.preferredQn, index: hdApi.state.dashVideoIndex },
    )
    hdApi.state.preferredQn = 0
  }
  // 4K 轨失败 → 先退到 1080P 档，而不是直接掉到 720p 单文件。
  {
    const pickHdBtn = (index) => {
      let found = null
      ;(function walk(n) {
        if (!n) return
        if (String(n.className || '').indexOf('dsbili-hd-btn') !== -1 && n.getAttribute('data-index') === String(index)) {
          found = n
        }
        for (const c of n.children || []) walk(c)
      })(hdDoc.body)
      return found
    }
    const fourKBtn = pickHdBtn(15)
    ok('4K quality button rendered with official label', !!fourKBtn && fourKBtn.textContent === '4K 超高清', fourKBtn && fourKBtn.textContent)
    if (fourKBtn) {
      fourKBtn.emit('click')
      await new Promise((r) => setTimeout(r, 80))
      ok('4K selection applies video track index 15', Number(hdApi.state.dashVideoIndex) === 15, hdApi.state.dashVideoIndex)
      const lastDash = dashOpts[dashOpts.length - 1]
      if (lastDash && typeof lastDash.onFallback === 'function') lastDash.onFallback('模拟 4K 初始化超时')
      await new Promise((r) => setTimeout(r, 160))
      ok(
        '4K failure falls back to 1080P quality, not 720p single file',
        Number(hdApi.state.dashVideoIndex) === 12 && hdApi.state.preferredQn === 112 && hdApi.state.hdEffective === true,
        { i: hdApi.state.dashVideoIndex, pref: hdApi.state.preferredQn, effective: hdApi.state.hdEffective },
      )
    }
  }
  // HDR 能力检测（无 matchMedia → 非 HDR 环境）：
  // 1) HDR 按钮带警示样式；2) 不会自动跟随已保存的 HDR 偏好（避免 SDR 屏上发灰）。
  {
    const pickHdBtnByIndex = (index) => {
      let found = null
      ;(function walk(n) {
        if (!n) return
        if (String(n.className || '').indexOf('dsbili-hd-btn') !== -1 && n.getAttribute('data-index') === String(index)) {
          found = n
        }
        for (const c of n.children || []) walk(c)
      })(hdDoc.body)
      return found
    }
    const hdrBtnNode = pickHdBtnByIndex(18)
    ok(
      'HDR button is marked HDR and warns on non-HDR display',
      !!hdrBtnNode && hdrBtnNode.getAttribute('data-hdr') === '1' && hdrBtnNode.getAttribute('data-noHdr') === '1',
      hdrBtnNode && hdrBtnNode.getAttribute('title'),
    )
    hdApi.state.preferredQn = 125
    hdApi.play('BV1HDTEST')
    await new Promise((r) => setTimeout(r, 160))
    ok(
      'HDR preference is not auto-applied on SDR display',
      Number(hdApi.state.dashVideoIndex) !== 18,
      hdApi.state.dashVideoIndex,
    )
    hdApi.state.preferredQn = 0
  }
  // 关闭高清（登录态）→ 锁 720P 档继续走 DASH/MSE：单文件经 dsh-app 转发层没有
  // Range 语义（seekable 恒空，拖进度/续播位置都会被钳到 0），不再回退单文件。
  playerCalls.length = 0
  hdPlayUrls.length = 0
  hdApi.hd()
  await new Promise((r) => setTimeout(r, 120))
  ok('hd off after toggle', hdApi.state.hd === false)
  ok('hd off requests qn=64 (lock 720p)', hdPlayUrls.length > 0 && hdPlayUrls[hdPlayUrls.length - 1].indexOf('qn=64') !== -1, hdPlayUrls)
  // B 站可能无视 qn 返回全部分轨(从高到低):关高清必须主动选高度≤720 的最高档
  // (stub 列表里 idx=3 = 720P avc1),而不是默认 index 0(1080P)。
  const offLoad = playerCalls.filter((c) => c.kind === 'load' && c.tracks && c.tracks.video).pop()
  ok(
    'hd off picks the 720p track (idx=3), not default 1080p',
    !!offLoad && offLoad.tracks.video.media.indexOf('idx=3') !== -1,
    offLoad && offLoad.tracks.video.media,
  )
  ok('hd off re-uses DASH player (destroy then load)', playerCalls.some((c) => c.kind === 'destroy') && playerCalls.some((c) => c.kind === 'load' && c.tracks && c.tracks.video))
  ok('hd off stays MSE effective (720p dash, seekable)', hdApi.state.hdEffective === true)
  // MSE 不可用（__DSH_BILI_DASH__ 缺失，模拟不支持 MSE 的内核）→ 开高清也不白屏，落到 720p 单文件
  hdWin.__DSH_BILI_DASH__ = null
  hdApi.hd()
  await new Promise((r) => setTimeout(r, 160))
  const nomVideo = findById(hdDoc.body, 'dsbili-video')
  const nomSrc = nomVideo ? String(nomVideo.src) : ''
  ok(
    'hd without MSE falls back without blank (video + single-file src intact)',
    !!nomVideo && nomSrc.indexOf('/dsh-bili/media') !== -1 && nomSrc.indexOf('kind=video') === -1,
    nomSrc,
  )
  ok('hd without MSE reports effective=false', hdApi.state.hdEffective === false)
  // 回退后必须状态自洽：高清开关变回「关」，不能同时显示「高清已开」+「已回退 720p」。
  // 关键：回退只影响「当前视频」，**用户的高清偏好不能丢**（否则重启后高清自动变回非高清）
  ok('fallback keeps hd preference (persist across restart)', hdApi.state.hd === true, hdApi.state.hd)
  const hdStateEl = findByClass(hdDoc.body, 'dsbili-hd-state')
  ok('fallback label scoped to current video', !!hdStateEl && String(hdStateEl.textContent) === '本视频回退 720p', hdStateEl && hdStateEl.textContent)
  const hdBtnAfter = findById(hdDoc.body, 'dsbili-hd-btn')
  ok('fallback keeps hd toggle on (preference)', !!hdBtnAfter && hdBtnAfter.textContent.indexOf('已开') !== -1, hdBtnAfter && hdBtnAfter.textContent)
  // 服务端明确回退（hd:false + fallback）时同样只影响当前视频，偏好保留。
  // 此时 st.hd 偏好仍为 true（上一步回退没有关掉它），直接重新播放即可走到服务端回退分支。
  hdServerFallback = true
  hdApi.play('BV1HDTEST')
  await new Promise((r) => setTimeout(r, 120))
  ok('server-side fallback keeps hd preference', hdApi.state.hd === true, hdApi.state.hd)
  const hdStateEl2 = findByClass(hdDoc.body, 'dsbili-hd-state')
  ok('server-side fallback label scoped to current video', !!hdStateEl2 && String(hdStateEl2.textContent) === '本视频回退 720p', hdStateEl2 && hdStateEl2.textContent)
  ok('server-side fallback keeps a playable single-file src', (() => {
    const v = findById(hdDoc.body, 'dsbili-video')
    const s = v ? String(v.src) : ''
    return !!v && s.indexOf('/dsh-bili/media') !== -1 && s.indexOf('kind=video') === -1
  })())
  hdServerFallback = false
  hdWin.__DSH_BILI_DASH__ = fakeDashLib

  // 高清 + 专注模式回归：与单文件路径一致——开启专注后重载高清，背景层必须保持隐藏
  //（data-idle=1），不能因为 startDash() 里无条件 showLayer() 又把画面亮出来
  //（这正是「高清下专注状态重启后记不住」的根因）。
  hdApi.focus()
  ok('hd focus toggled on', hdApi.state.focusOff === true)
  playerCalls.length = 0
  hdApi.play('BV1HDTEST')
  await new Promise((r) => setTimeout(r, 160))
  ok('hd re-enables MSE while focused', hdApi.state.hdEffective === true, hdApi.state.hdEffective)
  const hdFocusBackdrop = findById(hdDoc.body, 'dsbili-backdrop')
  ok(
    'hd + focus keeps backdrop hidden (data-idle=1)',
    !!hdFocusBackdrop && hdFocusBackdrop.getAttribute('data-idle') === '1',
    hdFocusBackdrop && hdFocusBackdrop.getAttribute('data-idle'),
  )
  ok(
    'hd + focus does not autoplay (paused while hidden)',
    (() => {
      const v = findById(hdDoc.body, 'dsbili-video')
      return !!v && v.paused !== false
    })(),
  )
  hdApi.focus()
  await new Promise((r) => setTimeout(r, 30))
  ok(
    'hd focus restore makes backdrop visible (data-idle=0)',
    (() => {
      const b = findById(hdDoc.body, 'dsbili-backdrop')
      return !!b && b.getAttribute('data-idle') === '0'
    })(),
  )
  hdApi.teardown()
}

// ── 下载「合轨」阶段不能把轮询停掉（0.11.2 回归）──
// 真实链路：下载 1~2s，紧接着 ffmpeg -c copy 合轨 0.3s。旧实现只在 downloading/queued
// 续轮询，状态一跳 muxing 就再也不拉 → 面板永久停在「合轨中」+「✕ 取消下载」，
// 文件其实已经下完。这里让第一次轮询直接返回 muxing，验证能一路走到 done。
{
  const muxDoc = makeDocument()
  let muxPoll = 0
  function muxFetch(url, opts) {
    const u = String(url)
    const method = opts && opts.method
    let payload = {}
    if (u.includes('/auth/status')) payload = { ok: true, loggedIn: true, account: { uname: '合轨测试', mid: 7 } }
    else if (u.includes('/downloads')) payload = { ok: true, list: [], dir: '/Downloads' }
    else if (u.includes('/download') && method === 'POST') {
      payload = {
        ok: true,
        id: 'dl_mux',
        task: { id: 'dl_mux', status: 'downloading', received: 1048576, total: 4194304, height: 852, quality: 'hd', path: '/Downloads/a.mp4' },
      }
    } else if (u.includes('/download')) {
      // 首次查询已经在合轨（下载比 1s 还快），第二次才 done。
      muxPoll += 1
      payload = {
        ok: true,
        task: {
          id: 'dl_mux',
          status: muxPoll <= 1 ? 'muxing' : 'done',
          received: 4194304,
          total: 4194304,
          height: 852,
          path: '/Downloads/麦多馅饼-BV18okvzgE9s-852p.mp4',
          paths: ['/Downloads/麦多馅饼-BV18okvzgE9s-852p.mp4'],
          note: '',
        },
      }
    } else if (u.includes('/state')) payload = method === 'POST' ? { ok: true } : { ok: true, state: {} }
    else if (u.includes('/play')) {
      payload = { ok: true, bvid: 'BV18okvzgE9s', title: '麦多馅饼', src: '/dsh-bili/media?bvid=BV18okvzgE9s&cid=1', duration: 60, quality: 64, owner: 'o' }
    } else if (u.includes('/queue')) payload = { ok: true, list: [] }
    return Promise.resolve({ json: () => Promise.resolve(payload) })
  }
  const muxWin = {
    document: muxDoc,
    fetch: muxFetch,
    setTimeout,
    clearTimeout,
    MutationObserver: undefined,
    setInterval,
    clearInterval,
    console,
    location: { search: '' },
    __DSH_BILI_BG__: window.__DSH_BILI_BG__,
  }
  muxWin.window = muxWin
  muxWin.globalThis = muxWin
  const muxRunner = new Function(
    'window',
    'document',
    'fetch',
    'setTimeout',
    'clearTimeout',
    'console',
    code + '\nreturn window.__DSH_BILI_BG_API__;',
  )
  const muxApi = muxRunner(muxWin, muxDoc, muxFetch, setTimeout, clearTimeout, console)
  await new Promise((r) => setTimeout(r, 120))
  muxApi.play('BV18okvzgE9s')
  await new Promise((r) => setTimeout(r, 80))
  const muxStatusEl = findByClass(muxDoc.body, 'dsbili-dl-status')
  const muxBtnEl = findById(muxDoc.body, 'dsbili-dl-btn')
  muxApi.download()
  await new Promise((r) => setTimeout(r, 300))
  ok('muxing state is rendered', !!muxStatusEl && String(muxStatusEl.textContent).includes('合轨中'), muxStatusEl && muxStatusEl.textContent)
  ok('button is cancel while muxing', !!muxBtnEl && muxBtnEl.textContent === '✕ 取消下载', muxBtnEl && muxBtnEl.textContent)
  // 关键回归：合轨结束后必须继续轮询，面板要落到「已保存」、按钮回到「下载当前」。
  await new Promise((r) => setTimeout(r, 1200))
  ok(
    'poll keeps running after muxing and reaches done',
    !!muxStatusEl && String(muxStatusEl.textContent).includes('已保存') && String(muxStatusEl.textContent).includes('852P'),
    muxStatusEl && muxStatusEl.textContent,
  )
  ok('button restores after mux completes', !!muxBtnEl && muxBtnEl.textContent === '⬇ 下载视频', muxBtnEl && muxBtnEl.textContent)
  muxApi.teardown()
}

// ── 保存位置：复选框「每次询问」+ 标签/编辑框 + 页面内目录树（不弹系统对话框）──
{
  const dirDoc = makeDocument()
  const dirBodies = []
  const dirStateBodies = []
  const browseCalls = []
  let dirDialog = true
  const FS = {
    '': { path: '', parent: null, roots: [{ name: '/home/tester', path: '/home/tester' }, { name: '/', path: '/' }], dirs: [] },
    '/home/tester': {
      path: '/home/tester',
      parent: '/',
      dirs: [{ name: 'Videos', path: '/home/tester/Videos' }, { name: 'Downloads', path: '/home/tester/Downloads' }],
    },
    '/home/tester/Videos': { path: '/home/tester/Videos', parent: '/home/tester', dirs: [] },
    '/': { path: '/', parent: null, dirs: [{ name: 'home', path: '/home' }] },
  }
  function allByClass(node, cls, out) {
    const acc = out || []
    if (!node) return acc
    if (String(node.className || '').split(/\s+/).indexOf(cls) !== -1) acc.push(node)
    for (const c of node.children || []) allByClass(c, cls, acc)
    return acc
  }
  function dirFetch(url, opts) {
    const u = String(url)
    const method = opts && opts.method
    let payload = {}
    if (u.includes('/auth/status')) payload = { ok: true, loggedIn: true, account: { uname: '目录测试', mid: 6 } }
    else if (u.includes('/browse')) {
      const m = /[?&]path=([^&]*)/.exec(u)
      const p = m ? decodeURIComponent(m[1]) : ''
      browseCalls.push(p)
      payload = { ok: true, ...(FS[p] || { path: '', parent: null, roots: [], dirs: [], error: '目录不存在或不可访问' }) }
    } else if (u.includes('/downloads')) payload = { ok: true, list: [], dir: 'F:/Downloads', dialog: dirDialog }
    else if (u.includes('/download') && method === 'POST') {
      try {
        dirBodies.push(JSON.parse(String(opts.body || '{}')))
      } catch {
        dirBodies.push({})
      }
      payload = {
        ok: true,
        id: 'dl_dir',
        task: { id: 'dl_dir', status: 'done', received: 4096, total: 4096, height: 852, path: '/home/tester/Videos/a.mp4', paths: ['/home/tester/Videos/a.mp4'] },
      }
    } else if (u.includes('/download')) {
      payload = { ok: true, task: { id: 'dl_dir', status: 'done', received: 4096, total: 4096, height: 852, path: '/home/tester/Videos/a.mp4' } }
    } else if (u.includes('/state')) {
      if (method === 'POST') {
        try {
          dirStateBodies.push(JSON.parse(String(opts.body || '{}')))
        } catch {
          dirStateBodies.push({})
        }
        payload = { ok: true }
      } else payload = { ok: true, state: {} }
    } else if (u.includes('/play')) {
      payload = { ok: true, bvid: 'BV1DIRTEST', title: '目录测试', src: '/dsh-bili/media?bvid=BV1DIRTEST&cid=1', duration: 60, quality: 64, owner: 'o' }
    } else if (u.includes('/queue')) payload = { ok: true, list: [] }
    return Promise.resolve({ json: () => Promise.resolve(payload) })
  }
  const dirWin = {
    document: dirDoc,
    fetch: dirFetch,
    setTimeout,
    clearTimeout,
    MutationObserver: undefined,
    setInterval,
    clearInterval,
    console,
    location: { search: '' },
    __DSH_BILI_BG__: window.__DSH_BILI_BG__,
  }
  dirWin.window = dirWin
  dirWin.globalThis = dirWin
  const dirRunner = new Function(
    'window',
    'document',
    'fetch',
    'setTimeout',
    'clearTimeout',
    'console',
    code + '\nreturn window.__DSH_BILI_BG_API__;',
  )
  const dirApi = dirRunner(dirWin, dirDoc, dirFetch, setTimeout, clearTimeout, console)
  await new Promise((r) => setTimeout(r, 120))
  dirApi.play('BV1DIRTEST')
  await new Promise((r) => setTimeout(r, 80))

  const dirStatusEl = findByClass(dirDoc.body, 'dsbili-dl-status')
  const dirLineEl = findByClass(dirDoc.body, 'dsbili-dl-dir')
  const dirLabelEl = findByClass(dirDoc.body, 'dsbili-dl-dirlabel')
  const dirInput = findById(dirDoc.body, 'dsbili-dl-dir-input')
  const askInput = findById(dirDoc.body, 'dsbili-dl-ask')
  const pickBtn = findById(dirDoc.body, 'dsbili-dl-dir-pick')
  const saveBtn = findById(dirDoc.body, 'dsbili-dl-dir-save')
  const treeEl = findById(dirDoc.body, 'dsbili-dl-tree')
  const dirHint = findByClass(dirDoc.body, 'dsbili-dl-dirhint')

  // ① 布局：标签 + 编辑框 + 复选框 + 选择/保存
  ok('save-location label rendered', !!dirLabelEl && String(dirLabelEl.textContent) === '保存位置', dirLabelEl && dirLabelEl.textContent)
  ok('save-location input rendered', !!dirInput && dirInput.type === 'text')
  ok('ask checkbox rendered', !!askInput && askInput.type === 'checkbox')
  ok('ask checkbox checked by default (old behavior)', askInput.checked === true && dirApi.state.downloadAsk === true)
  ok('input disabled while asking every time', dirInput.disabled === true)
  ok('pick/save disabled while asking every time', pickBtn.disabled === true && saveBtn.disabled === true)
  ok('dir summary shows 每次询问', !!dirLineEl && String(dirLineEl.textContent) === '每次询问', dirLineEl && dirLineEl.textContent)
  ok('dir summary not marked custom', !!dirLineEl && dirLineEl.getAttribute('data-custom') === '0')
  dirApi.download()
  ok(
    'pending status asks for the save dialog when asking',
    !!dirStatusEl && String(dirStatusEl.textContent).includes('请在弹出的窗口选择保存位置'),
    dirStatusEl && dirStatusEl.textContent,
  )
  await new Promise((r) => setTimeout(r, 120))

  // ② 取消勾选 → 输入框和按钮可用，回填宿主默认目录
  askInput.checked = false
  askInput.emit('change')
  ok('unchecking ask enables input', dirInput.disabled === false)
  ok('unchecking ask enables pick/save', pickBtn.disabled === false && saveBtn.disabled === false)
  ok('input prefilled with host default dir', String(dirInput.value).includes('F:/Downloads'), dirInput.value)
  ok('ask state saved to client state', dirApi.state.downloadAsk === false)

  // ③ 选择目录 → 目录树从输入框里的路径开始
  ok('dir tree collapsed by default', !!treeEl && treeEl.getAttribute('data-open') === '0')
  dirInput.value = '/home/tester'
  pickBtn.emit('click')
  ok('dir tree expands on 选择目录', !!treeEl && treeEl.getAttribute('data-open') === '1')
  await new Promise((r) => setTimeout(r, 80))
  ok('browse starts from the input path', browseCalls[browseCalls.length - 1] === '/home/tester', browseCalls)
  let rows = allByClass(treeEl, 'dsbili-dl-treerow')
  ok('tree lists subdirs of current dir', rows.length >= 1, rows.map((r) => r.textContent))
  // 起点：点「起点」回到根列表
  const rootsBtn = allByClass(treeEl, 'dsbili-dl-treeroots')[0]
  rootsBtn.emit('click')
  await new Promise((r) => setTimeout(r, 60))
  rows = allByClass(treeEl, 'dsbili-dl-treerow')
  ok('tree shows browse roots', rows.length === 2 && rows.some((r) => r.getAttribute('data-path') === '/'), rows.map((r) => r.getAttribute('data-path')))
  // 进入 /home/tester
  rows.filter((r) => r.getAttribute('data-path') === '/home/tester')[0].emit('click')
  await new Promise((r) => setTimeout(r, 60))
  rows = allByClass(treeEl, 'dsbili-dl-treerow')
  ok('tree enters a dir and lists its children', rows.some((r) => r.getAttribute('data-path') === '/home/tester/Videos'), rows.map((r) => r.getAttribute('data-path')))
  // 进入 Videos（空目录）
  rows.filter((r) => r.getAttribute('data-path') === '/home/tester/Videos')[0].emit('click')
  await new Promise((r) => setTimeout(r, 60))
  const pathEl = findByClass(treeEl, 'dsbili-dl-treepath')
  ok('tree path reflects current dir', !!pathEl && String(pathEl.textContent) === '/home/tester/Videos', pathEl && pathEl.textContent)
  ok('empty dir shows a hint', allByClass(treeEl, 'dsbili-dl-treeempty').length >= 1)

  // ④ 用这个目录 → 立刻保存（不用再点一次）
  findById(treeEl, 'dsbili-dl-tree-use').emit('click')
  ok('using tree dir fills the input', String(dirInput.value) === '/home/tester/Videos', dirInput.value)
  ok('using tree dir saves it', dirApi.state.downloadDir === '/home/tester/Videos', dirApi.state.downloadDir)
  ok('using tree dir unchecks ask', dirApi.state.downloadAsk === false)
  ok('tree closes after 用这个目录', !!treeEl && treeEl.getAttribute('data-open') === '0')
  ok('dir summary shows the picked dir', !!dirLineEl && String(dirLineEl.textContent) === '/home/tester/Videos', dirLineEl && dirLineEl.textContent)
  ok('dir summary marked custom', !!dirLineEl && dirLineEl.getAttribute('data-custom') === '1')
  await new Promise((r) => setTimeout(r, 700))
  ok(
    'dir + ask persisted to host state',
    dirStateBodies.some((b) => b.downloadDir === '/home/tester/Videos' && b.downloadAsk === false),
    dirStateBodies.length,
  )

  // ⑤ 下载请求带上选中的目录，文案不再提弹窗
  dirBodies.length = 0
  dirApi.download()
  ok(
    'pending status names the custom dir (no dialog wording)',
    !!dirStatusEl && String(dirStatusEl.textContent).includes('保存到 /home/tester/Videos') && String(dirStatusEl.textContent).indexOf('请在弹出的窗口') === -1,
    dirStatusEl && dirStatusEl.textContent,
  )
  await new Promise((r) => setTimeout(r, 120))
  ok('download request carries custom dir', !!dirBodies[0] && dirBodies[0].dir === '/home/tester/Videos', dirBodies[0])

  // ⑥ 相对路径当场拒绝，状态不变
  dirInput.value = 'Downloads'
  saveBtn.emit('click')
  ok(
    'relative dir rejected with inline hint',
    !!dirHint && String(dirHint.textContent).includes('绝对路径') && dirApi.state.downloadDir === '/home/tester/Videos',
    dirHint && dirHint.textContent,
  )

  // ⑦ 再勾上「每次询问」→ 不用记住的目录，下载请求 dir 为空
  dirHint.textContent = ''
  askInput.checked = true
  askInput.emit('change')
  ok('re-checking ask disables input again', dirInput.disabled === true)
  dirBodies.length = 0
  dirApi.download()
  await new Promise((r) => setTimeout(r, 120))
  ok('asking again sends empty dir', !!dirBodies[0] && dirBodies[0].dir === '', dirBodies[0] && dirBodies[0].dir)

  // ⑧ 宿主不会弹框（Linux / Web 无头 / NO_DIALOG）：文案改成「正在保存到」
  dirDialog = false
  await new Promise((r) => setTimeout(r, 10))
  dirApi.downloadDir.refresh()
  await new Promise((r) => setTimeout(r, 80))
  ok(
    'dir summary shows the default dir when host has no dialog',
    !!dirLineEl && String(dirLineEl.textContent).includes('F:/Downloads'),
    dirLineEl && dirLineEl.textContent,
  )
  dirApi.download()
  ok(
    'pending status says saving to default dir when host has no dialog',
    !!dirStatusEl && String(dirStatusEl.textContent).includes('正在保存到') && String(dirStatusEl.textContent).indexOf('请在弹出的窗口') === -1,
    dirStatusEl && dirStatusEl.textContent,
  )
  await new Promise((r) => setTimeout(r, 120))

  // ⑨ API：清空目录 = 回到每次询问
  dirApi.downloadDir.clear()
  ok('api clear resets to asking', dirApi.state.downloadDir === '' && dirApi.state.downloadAsk === true)
  dirApi.teardown()
}

// ── 重启恢复：持久化的「保存目录 / 每次询问」要同步到控件，不只是那行文案 ──
// 曾经只调 syncDirLine：重启后「每次询问」明明是关的，复选框还打着勾、按钮全是灰的。
{
  const doc = makeDocument()
  function rsFetch(url, opts) {
    const u = String(url)
    const method = opts && opts.method
    let payload = {}
    if (u.includes('/auth/status')) payload = { ok: true, loggedIn: false }
    else if (u.includes('/state')) {
      payload = method === 'POST' ? { ok: true } : { ok: true, state: { downloadAsk: false, downloadDir: 'F:/Videos' } }
    } else if (u.includes('/downloads')) payload = { ok: true, list: [], dir: 'F:/Downloads', dialog: true }
    else if (u.includes('/queue')) payload = { ok: true, list: [] }
    else payload = { ok: true }
    return Promise.resolve({ json: () => Promise.resolve(payload) })
  }
  const win = {
    document: doc,
    fetch: rsFetch,
    setTimeout,
    clearTimeout,
    MutationObserver: undefined,
    setInterval,
    clearInterval,
    console,
    location: { search: '' },
    __DSH_BILI_BG__: window.__DSH_BILI_BG__,
  }
  win.window = win
  win.globalThis = win
  const runner = new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'console', code + '\nreturn window.__DSH_BILI_BG_API__;')
  const rsApi = runner(win, doc, rsFetch, setTimeout, clearTimeout, console)
  await new Promise((r) => setTimeout(r, 150))
  const rsAsk = findById(doc.body, 'dsbili-dl-ask')
  const rsInput = findById(doc.body, 'dsbili-dl-dir-input')
  const rsPick = findById(doc.body, 'dsbili-dl-dir-pick')
  const rsSave = findById(doc.body, 'dsbili-dl-dir-save')
  const rsLine = findByClass(doc.body, 'dsbili-dl-dir')
  ok('restored ask=false unchecks the checkbox', !!rsAsk && rsAsk.checked === false, rsAsk && rsAsk.checked)
  ok('restored dir fills the input', !!rsInput && String(rsInput.value) === 'F:/Videos', rsInput && rsInput.value)
  ok('restored ask=false enables input + pick + save', !!rsInput && rsInput.disabled === false && rsPick.disabled === false && rsSave.disabled === false)
  ok('restored dir shown in the summary', !!rsLine && String(rsLine.textContent).includes('F:/Videos'), rsLine && rsLine.textContent)
  rsApi.teardown()
}

// ── 计划第五项：分P / 纯氛围静音墙纸 / 弹幕（新功能冒烟） ──
{
  const doc = makeDocument()
  const playCalls = []
  const dmCalls = []
  const downBodies = []
  let lastState = null
  const updateCalls = []
  const openUrlCalls = []
  function featFetch(url, opts) {
    const u = String(url)
    const method = opts && opts.method
    let payload = {}
    if (u.includes('/auth/status')) payload = { ok: true, loggedIn: true, account: { uname: 'F', mid: 9 } }
    else if (u.includes('/state')) {
      if (method === 'POST') {
        try {
          lastState = JSON.parse(String(opts.body || '{}'))
        } catch {
          lastState = {}
        }
        payload = { ok: true }
      } else payload = { ok: true, state: {} }
    } else if (u.includes('/download') && method === 'POST') {
      try {
        downBodies.push(JSON.parse(String(opts.body || '{}')))
      } catch {
        downBodies.push({})
      }
      payload = { ok: true, id: 'dl_p', task: { id: 'dl_p', status: 'downloading', received: 0, total: 100, height: 1080 } }
    } else if (u.includes('/dm')) {
      dmCalls.push(u)
      payload = { ok: true, list: [{ t: 0, mode: 1, color: 16777215, text: '你好' }, { t: 2.5, mode: 5, color: 16711680, text: '顶弹幕' }] }
    } else if (u.includes('/update')) {
      updateCalls.push(u)
      payload = { ok: true, current: '0.10.4', latest: '0.11.0', hasUpdate: true, url: 'https://github.com/1151104369/dsh-bili-bg', checkedAt: Date.now(), commit: { sha: 'abc1234' } }
    } else if (u.includes('/open-url')) {
      openUrlCalls.push(u)
      payload = { ok: true, url: 'https://github.com/1151104369/dsh-bili-bg' }
    } else if (u.includes('/queue')) {
      payload = { ok: true, list: [{ bvid: 'BV1Q111', title: '队列一' }, { bvid: 'BV1Q222', title: '队列二' }] }
    } else if (u.includes('/play')) {
      playCalls.push(u)
      const p = /[?&]p=(\d+)/i.exec(u)
      const pid = p ? Number(p[1]) : 1
      const cid = pid >= 2 ? 9002 : 9001
      payload = {
        ok: true,
        bvid: 'BV1MP',
        title: '多P视频',
        cid,
        // 真实 B 站 view.duration 是各P 之和；这里模拟「接口只给本P 时长」的修复后行为，
        // 并且每P 时长不同（P1=30s、P2=45s），用来验证切P 后进度条总长跟着变。
        duration: pid >= 2 ? 45 : 30,
        quality: 64,
        owner: 'o',
        pages: [
          { page: 1, cid: 9001, part: '第一P', duration: 30 },
          { page: 2, cid: 9002, part: '第二P', duration: 45 },
        ],
        src: '/dsh-bili/media?bvid=BV1MP&cid=' + cid,
      }
    }
    return Promise.resolve({ json: () => Promise.resolve(payload) })
  }
  const win = {
    document: doc,
    fetch: featFetch,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 1, // 测试环境不真正跑 RAF 循环，返回值非 0 即可
    cancelAnimationFrame: () => 0,
    MutationObserver: undefined,
    setInterval,
    clearInterval,
    console,
    location: { search: '' },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/122.0 Safari/537.36' },
    open: function (url) {
      openedUrls.push(String(url))
      return {}
    },
    __DSH_BILI_BG__: {
      version: '0.9.0',
      config: '/dsh-bili/config.json',
      play: '/dsh-bili/play',
      media: '/dsh-bili/media',
      queue: '/dsh-bili/queue',
      state: '/dsh-bili/state',
      report: '/dsh-bili/report',
      auth: { create: '/dsh-bili/auth/qr', image: '/dsh-bili/auth/qr', poll: '/dsh-bili/auth/poll', status: '/dsh-bili/auth/status', logout: '/dsh-bili/auth/logout' },
      download: { create: '/dsh-bili/download', status: '/dsh-bili/download', list: '/dsh-bili/downloads' },
      ffmpeg: { status: '/dsh-bili/ffmpeg', install: '/dsh-bili/ffmpeg/install' },
      open: '/dsh-bili/open',
      dm: '/dsh-bili/dm',
      openUrl: '/dsh-bili/open-url',
      update: '/dsh-bili/update',
      repo: { owner: '1151104369', name: 'dsh-bili-bg', url: 'https://github.com/1151104369/dsh-bili-bg' },
      defaults: { source: 'popular', count: 12, volume: 0.8, veil: 0.32, veillight: 0.3 },
    },
  }
  win.window = win
  win.globalThis = win
  const featRunner = new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'console', code + '\nreturn window.__DSH_BILI_BG_API__;')
  const feat = featRunner(win, doc, featFetch, setTimeout, clearTimeout, console)
  await new Promise((r) => setTimeout(r, 60))

  function collectByClass(root, cls) {
    const out = []
    ;(function walk(n) {
      if (!n) return
      if (String(n.className || '').indexOf(cls) !== -1) out.push(n)
      for (const c of n.children || []) walk(c)
    })(root)
    return out
  }
  function backdropOf() {
    return findById(doc.body, 'dsbili-backdrop')
  }

  // ① 分P：加载多 P 视频后显示选择器，play 请求携带 &p=
  feat.play('BV1MP')
  await new Promise((r) => setTimeout(r, 80))
  ok('multipage video loaded', !!feat.state.current && feat.state.current.bvid === 'BV1MP')
  ok('pid defaults to 1', feat.state.pid === 1)
  const pageBtns = collectByClass(doc.body, 'dsbili-page-btn')
  ok('renders 2 page buttons for multipage video', pageBtns.length === 2, pageBtns.length)
  ok(
    'page buttons show P number + part title',
    !!pageBtns[0] && String(pageBtns[0].textContent).indexOf('P1') === 0 && String(pageBtns[0].textContent).includes('第一P'),
    pageBtns[0] && pageBtns[0].textContent,
  )
  ok('page 1 marked active by default', !!pageBtns[0] && pageBtns[0].getAttribute('data-on') === '1')
  const epBox = findByClass(doc.body, 'dsbili-episode-box')
  const epHead = findById(doc.body, 'dsbili-episode-head')
  ok('episode selector lives in collapsible box', !!epBox && !!epHead && epBox.getAttribute('data-open') === '0')
  if (epHead) {
    epHead.emit('click')
    ok('episode box expands on click', epBox.getAttribute('data-open') === '1')
    epHead.emit('click')
    ok('episode box collapses again', epBox.getAttribute('data-open') === '0')
  }
  ok('play request carries p=1', playCalls.some((u) => /[?&]p=1/.test(u)), playCalls[playCalls.length - 1])

  // ①' 分P 自动续播（回归：P1 播完曾直接跳到列表下一支）
  {
    const vEl = findById(doc.body, 'dsbili-video')
    vEl.duration = 60
    vEl.currentTime = 59.9
    vEl.paused = false
    feat.state.playing = true
    const before = playCalls.length
    vEl.emit('ended')
    await new Promise((r) => setTimeout(r, 150))
    const last = String(playCalls[playCalls.length - 1])
    ok(
      'P1 播完自动切到同一支的 P2（不跳列表下一支）',
      playCalls.length > before && /[?&]p=2/.test(last) && /BV1MP/.test(last),
      last,
    )
    ok('自动切页后 pid 更新为 2', feat.state.pid === 2, feat.state.pid)
    // 进度条总长要跟着变成 P2 的（30s → 45s），不能再显示上一P/整部的时长
    ok('切到 P2 后「总时长」变成该P 的 45s', Number(feat.state.duration) === 45, feat.state.duration)

    // 最后一P 播完 + 循环开 + 连播关 → 回到 P1（整支循环，而不是原地重播 P2）
    feat.state.carousel = false
    feat.state.loop = true
    vEl.currentTime = 59.9
    vEl.ended = true
    const beforeLoop = playCalls.length
    vEl.emit('ended')
    await new Promise((r) => setTimeout(r, 150))
    const lastLoop = String(playCalls[playCalls.length - 1])
    ok('最后一P 播完回到 P1（整支循环）', playCalls.length > beforeLoop && /[?&]p=1/.test(lastLoop) && /BV1MP/.test(lastLoop), lastLoop)
  }

  // ①'' 结尾看门狗也要认得「还有下一P」（MSE 不一定派发 ended）
  {
    const vEl = findById(doc.body, 'dsbili-video')
    feat.state.pid = 1
    feat.state.carousel = false
    feat.state.loop = false
    vEl.duration = 60
    vEl.currentTime = 59.9
    vEl.ended = false
    vEl.paused = false
    feat.state.playing = true
    const before = playCalls.length
    feat.endCheck()
    await new Promise((r) => setTimeout(r, 150))
    const last = String(playCalls[playCalls.length - 1])
    ok('看门狗：P1 到结尾也会自动切 P2', playCalls.length > before && /[?&]p=2/.test(last) && /BV1MP/.test(last), last)
    feat.state.loop = true
  }

  // ② 切到第二P：pid=2 + 重解析（换 cid），下载请求带 pid
  pageBtns[1].click && pageBtns[1].click()
  feat.state.pid = 2 // 模拟持久化后再开时从上次的 P 恢复
  await new Promise((r) => setTimeout(r, 80))
  feat.play('BV1MP')
  await new Promise((r) => setTimeout(r, 60))
  ok('switching page re-requests with p=2', playCalls.some((u) => /[?&]p=2/.test(u)), playCalls[playCalls.length - 1])
  ok('page 2 active after switch', (() => {
    const b = collectByClass(doc.body, 'dsbili-page-btn')
    return !!b[1] && b[1].getAttribute('data-on') === '1'
  })())
  feat.download()
  await new Promise((r) => setTimeout(r, 40))
  ok('download body carries current pid', !!downBodies[0] && downBodies[0].pid === 2, downBodies[0])

  // 列表连播：开启后，当前视频 ended 应自动切到队列下一支
  const vidEl = findById(doc.body, 'dsbili-video')
  feat.loadQueue()
  await new Promise((r) => setTimeout(r, 60))
  feat.carousel()
  ok('carousel enabled', feat.state.carousel === true)
  ok('carousel turns off native loop so ended can fire', !vidEl.loop)
  const beforeEnded = playCalls.length
  vidEl.emit('ended')
  await new Promise((r) => setTimeout(r, 160))
  ok(
    'carousel advances to next queue item on ended',
    playCalls.length > beforeEnded && /bvid=BV1Q111/.test(String(playCalls[playCalls.length - 1])),
    playCalls[playCalls.length - 1],
  )
  feat.carousel() // 关掉，后续测试不受影响

  // 结尾看门狗：MSE 不派发 ended 时，也能靠「贴近结尾」兜底收尾（高清循环/连播的关键）
  const wdVideo = findById(doc.body, 'dsbili-video')
  feat.carousel() // 再开连播
  wdVideo.duration = 100
  wdVideo.currentTime = 99.8
  wdVideo.paused = false
  feat.state.playing = true
  const beforeWd = playCalls.length
  feat.endCheck()
  await new Promise((r) => setTimeout(r, 160))
  ok(
    'end watchdog advances carousel when ended not dispatched',
    playCalls.length > beforeWd && /bvid=BV1Q222/.test(String(playCalls[playCalls.length - 1])),
    playCalls[playCalls.length - 1],
  )
  feat.carousel() // 关掉

  // ③ 纯氛围静音墙纸：开关 + 静音锁定
  ok('wallpaper off by default', feat.state.wallpaper === false)
  feat.wallpaper()
  ok('wallpaper toggled on', feat.state.wallpaper === true)
  ok('wallpaper forces muted', feat.state.muted === true)
  const vid = findById(doc.body, 'dsbili-video')
  ok('wallpaper mutes the video element', !!vid && vid.muted === true, vid && vid.muted)
  // 关闭墙纸要还原开启前的状态（不是单向）——静音应回到关闭前（默认未静音）
  feat.wallpaper()
  ok(
    'wallpaper off restores prior muted state',
    feat.state.wallpaper === false && feat.state.muted === false && !!vid && vid.muted === false,
    'wallpaper=' + feat.state.wallpaper + ' muted=' + feat.state.muted,
  )
  // ④ 弹幕：开启后按当前 cid 拉取
  ok('danmaku off by default', feat.state.dm === false)
  feat.danmaku()
  await new Promise((r) => setTimeout(r, 80))
  ok('danmaku toggled on', feat.state.dm === true)
  // 拉弹幕必须用「当前这支/这一P」的 cid（换视频后不能再沿用上一支的 cid）
  const curCid = feat.state.current && feat.state.current.cid
  ok('danmaku fetched for current cid', !!curCid && dmCalls.some((u) => u.indexOf('cid=' + curCid) !== -1), { want: curCid, calls: dmCalls })
  const dmCanvas = findById(doc.body, 'dsbili-danmaku')
  ok('danmaku canvas present in backdrop', !!dmCanvas && !!backdropOf())

  // ⑤ 分P/墙纸/弹幕都落盘
  feat.danmaku() // 关掉，避免后台轮询；同时触发 persist
  await new Promise((r) => setTimeout(r, 700)) // persist 有 500ms 去抖，等它真正 POST
  ok('state persists pid', !!lastState && lastState.pid === 2, lastState)
  ok('state persists wallpaper', !!lastState && lastState.wallpaper === false, lastState)

  // ── 插件信息：GitHub 主页跳转 + 检查更新 ──
  const githubBtnEl = findById(doc.body, 'dsbili-github-btn')
  ok('settings has github homepage button', !!githubBtnEl)
  const updateBtnEl = findById(doc.body, 'dsbili-update-btn')
  ok('settings has check-update button', !!updateBtnEl)
  const updateStatusNode = findByClass(doc.body, 'dsbili-update-status')
  ok('settings has update status line', !!updateStatusNode)

  if (githubBtnEl) {
    openedUrls.length = 0
    githubBtnEl.emit('click')
    ok(
      'github button opens repo homepage in browser',
      openedUrls.some((u) => u.indexOf('github.com/1151104369/dsh-bili-bg') !== -1),
      openedUrls[openedUrls.length - 1],
    )
  }
  if (updateBtnEl) {
    updateCalls.length = 0
    updateBtnEl.emit('click')
    await new Promise((r) => setTimeout(r, 60))
    ok('check-update hits host update route', updateCalls.length === 1, updateCalls)
    ok(
      'check-update shows new version available',
      !!updateStatusNode && String(updateStatusNode.textContent).indexOf('0.11.0') !== -1,
      updateStatusNode && updateStatusNode.textContent,
    )
    ok('check-update marks warn level for new version', !!updateStatusNode && updateStatusNode.getAttribute('data-level') === 'warn')
  }

  win.__DSH_BILI_BG_API__ && feat.teardown()
}
{
  const allBtns = []
  const allSelects = []
  ;(function walk(n) {
    if (!n) return
    if (String(n.tagName) === 'button') allBtns.push(n)
    if (String(n.tagName) === 'select') allSelects.push(n)
    for (const c of n.children || []) walk(c)
  })(document.body)
  ok('dance region button removed', !allBtns.find((b) => String(b.textContent) === '舞蹈区'))
  const danceUpBtn = findById(document.body, 'dsbili-src-danceup')
  ok('宅舞区 source button exists', !!danceUpBtn)
  if (danceUpBtn) {
    danceUpBtn.emit('click')
    ok('danceup source selected after click', api.state.source === 'danceup')
  }
  const sortSel = allSelects[0]
  ok('danceup sort dropdown exists', !!sortSel)
  ok('danceup sort defaults to latest (pubdate)', !!sortSel && sortSel.value === 'pubdate')
  if (sortSel) {
    sortSel.value = 'click'
    sortSel.emit('change')
    ok('danceup sort switch to most-played', api.state.danceupSort === 'click')
  }

  // Web 模式（非 Electron）：点信息卡片应在点击手势内同步用浏览器新标签打开，
  // 不能放到 fetch 回调里（会被弹窗拦截 → 表现为点了没反应）。
  if (api.openVideo && api.state.current && api.state.current.bvid) {
    openedUrls.length = 0
    api.openVideo()
    ok(
      'web mode opens video card in browser tab synchronously',
      openedUrls.some((u) => u.indexOf('/video/' + api.state.current.bvid) !== -1),
      openedUrls[openedUrls.length - 1],
    )
  }
}

// ── PGC（番剧）客户端：ep/ss/md 请求参数、选集、试看标注、下载带 ep ──
{
  const pgcDoc = makeDocument()
  const pgcPlayCalls = []
  const pgcDownBodies = []
  const pgcBlobRanges = []
  let pgcLastState = null
  let pgcAccountResumeTime = 0
  const PGC_EPS = [
    { page: 1, epId: 123, cid: 9001, epLabel: '第1话', longTitle: '试炼', part: '第1话 试炼', duration: 1425, badge: '', badgeText: '' },
    { page: 2, epId: 124, cid: 9002, epLabel: '第2话', longTitle: '出发', part: '第2话 出发', duration: 1430, badge: '会员', badgeText: '会员' },
    { page: 3, epId: 125, cid: 9003, epLabel: '第3话', longTitle: '相遇', part: '第3话 相遇', duration: 1400, badge: '限免', badgeText: '限免' },
  ]
  const PGC_SECTIONS = [
    {
      title: '预告其他',
      type: 1,
      episodes: [
        { page: 0, epId: 200, cid: 9200, epLabel: 'PV', title: 'PV', longTitle: '', part: 'PV', duration: 53, badge: '', badgeText: '', section: true, sectionTitle: '预告其他' },
        { page: 0, epId: 201, cid: 9201, epLabel: 'OP', title: 'OP', longTitle: 'LiSA「紅蓮華」', part: 'OP LiSA「紅蓮華」', duration: 236, badge: '', badgeText: '', section: true, sectionTitle: '预告其他' },
      ],
    },
    {
      title: '其他',
      type: 2,
      episodes: [
        { page: 0, epId: 202, cid: 9202, epLabel: 'PV3', title: 'PV3', longTitle: '第三支预告', part: 'PV3 第三支预告', duration: 37, badge: '', badgeText: '', section: true, sectionTitle: '其他' },
      ],
    },
  ]
  function pgcFetch(url, opts) {
    const u = String(url)
    const method = opts && opts.method
    let payload = {}
    if (u.includes('/auth/status')) payload = { ok: true, loggedIn: false, account: null }
    else if (u.includes('/state')) {
      if (method === 'POST') {
        try {
          pgcLastState = JSON.parse(String(opts.body || '{}'))
        } catch {
          pgcLastState = {}
        }
        payload = { ok: true }
      } else payload = { ok: true, state: {} }
    } else if (u.includes('/download') && method === 'POST') {
      try {
        pgcDownBodies.push(JSON.parse(String(opts.body || '{}')))
      } catch {
        pgcDownBodies.push({})
      }
      payload = {
        ok: true,
        id: 'dl_pgc',
        task: { id: 'dl_pgc', status: 'downloading', received: 0, total: 0, pgc: true, epId: 123, epTitle: '第1话 试炼', height: 720 },
      }
    } else if (u.includes('/download')) {
      payload = { ok: true, task: { id: 'dl_pgc', status: 'done', path: '/x.mp4', pgc: true, epTitle: '第1话 试炼' } }
    } else if (u.includes('/queue')) payload = { ok: true, list: [] }
    else if (u.includes('/dm')) payload = { ok: true, list: [] }
    else if (u.includes('/media')) {
      // 拖动不可 seek 的单文件时，客户端会探针 + 4 段并发 fetch 成 Blob；
      // 这里模拟 `_br` Range：探针 0-0 返回 content-range，其它段返回对应字节数。
      const mBr = /[?&]_br=([^&]+)/.exec(u)
      if (!mBr) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({}),
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(16)),
        })
      }
      pgcBlobRanges.push(mBr[1])
      if (mBr[1] === '0-0') {
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: (n) => (String(n).toLowerCase() === 'content-range' ? 'bytes 0-0/32' : null) },
          json: () => Promise.resolve({}),
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)),
        })
      }
      const mr = /^(\d+)-(\d+)$/.exec(mBr[1])
      const len = mr ? Number(mr[2]) - Number(mr[1]) + 1 : 0
      return Promise.resolve({
        ok: true,
        status: 206,
        json: () => Promise.resolve({}),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(len)),
      })
    } else if (u.includes('/play')) {
      pgcPlayCalls.push(u)
      let ep = 123
      const mEp = /[?&]ep=(\d+)/.exec(u)
      if (mEp) ep = Number(mEp[1])
      const sec = PGC_SECTIONS.reduce((all, g) => all.concat(g.episodes), []).find((x) => x.epId === ep)
      if (sec) {
        payload = {
          ok: true,
          pgc: true,
          bvid: '',
          seasonId: 500,
          mediaId: 777,
          epId: ep,
          cid: sec.cid,
          pid: 0,
          epIndex: 0,
          epLabel: sec.epLabel,
          epTitle: '预告其他 · ' + sec.part,
          longTitle: sec.longTitle,
          section: true,
          sectionTitle: '预告其他',
          title: '测试番剧',
          pages: PGC_EPS,
          sections: PGC_SECTIONS,
          duration: sec.duration,
          fullDuration: sec.duration,
          trial: false,
          hd: false,
          quality: 80,
          height: 720,
          src: '/dsh-bili/media?ep=' + ep + '&cid=' + sec.cid,
        }
      } else {
        const idx = ep === 124 ? 2 : ep === 125 ? 3 : 1
        const page = PGC_EPS[idx - 1]
        // 会员集无大会员：hd:false + trial，只有单文件 src（和真实 /play 一致）。
        payload = {
          ok: true,
          pgc: true,
          bvid: '',
          seasonId: 500,
          mediaId: 777,
          epId: ep,
          cid: page.cid,
          pid: idx,
          epIndex: idx,
          epLabel: page.epLabel,
          epTitle: page.part,
          longTitle: page.longTitle,
          title: '测试番剧',
          pages: PGC_EPS,
          sections: PGC_SECTIONS,
          duration: 360,
          fullDuration: page.duration,
          trial: true,
          trialSeconds: 360,
          trialReason: '需要大会员',
          hd: false,
          quality: 80,
          height: 720,
          src: '/dsh-bili/media?ep=' + ep + '&cid=' + page.cid,
        }
      }
    }
    // 模拟宿主按账号观看进度选回了上次看的那一集（带 resumeTime）
    if (pgcAccountResumeTime > 0 && u.includes('/play') && payload && payload.pgc === true && !payload.section) {
      payload.accountResume = true
      payload.resumeTime = pgcAccountResumeTime
    }
    return Promise.resolve({ json: () => Promise.resolve(payload) })
  }
  const pgcWin = {
    document: pgcDoc,
    fetch: pgcFetch,
    setTimeout,
    clearTimeout,
    MutationObserver: undefined,
    setInterval,
    clearInterval,
    console,
    location: { search: '' },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/122.0 Safari/537.36' },
    // 拖动不可 seek 的单文件时，客户端会 fetch → Blob → blob: 地址；测试里给最小实现。
    Blob: globalThis.Blob,
    URL: {
      createObjectURL: () => 'blob:pgc-test',
      revokeObjectURL: () => {},
    },
    open: function (url) {
      openedUrls.push(String(url))
      return {}
    },
    __DSH_BILI_BG__: window.__DSH_BILI_BG__,
  }
  pgcWin.window = pgcWin
  pgcWin.globalThis = pgcWin
  const pgcRunner = new Function(
    'window',
    'document',
    'fetch',
    'setTimeout',
    'clearTimeout',
    'console',
    code + '\nreturn window.__DSH_BILI_BG_API__;',
  )
  const pgcApi = pgcRunner(pgcWin, pgcDoc, pgcFetch, setTimeout, clearTimeout, console)
  await new Promise((r) => setTimeout(r, 150))

  function collectByClass(root, cls) {
    const out = []
    ;(function walk(n) {
      if (!n) return
      if (String(n.className || '').indexOf(cls) !== -1) out.push(n)
      for (const c of n.children || []) walk(c)
    })(root)
    return out
  }

  pgcApi.play('ep123')
  await new Promise((r) => setTimeout(r, 150))
  ok(
    'pgc ep play request carries ep= and p=',
    pgcPlayCalls.some((u) => /[?&]ep=123/.test(u)) && pgcPlayCalls.some((u) => /[?&]p=1/.test(u)),
    pgcPlayCalls,
  )
  ok('pgc current marked pgc with epId', !!pgcApi.state.current && pgcApi.state.current.pgc === true && pgcApi.state.current.epId === 123)
  ok('pgc trial flag propagated to client state', pgcApi.state.trial === true && pgcApi.state.fullDuration === 1425)
  const pgcFooter = findByClass(pgcDoc.body, 'dsbili-footer')
  const pgcStatus = pgcFooter ? findByClass(pgcFooter, 'dsbili-status') : null
  ok('pgc trial status says 试看', !!pgcStatus && String(pgcStatus.textContent).includes('试看'), pgcStatus && pgcStatus.textContent)
  const pgcProgress = findById(pgcDoc.body, 'dsbili-progress')
  ok('pgc progress total uses trial length (360s)', !!pgcProgress && Number(pgcProgress.max) === 360, { max: pgcProgress && pgcProgress.max, dur: pgcApi.state.duration, trial: pgcApi.state.trial })

  // 试看/单文件在 dsh-app 下 seekable=0（转发层丢 Content-Length）：拖动时客户端应
  // 按需整段 fetch 成 Blob 再跳转，而不是只报「不支持拖动」。
  {
    const vEl = findById(pgcDoc.body, 'dsbili-video')
    vEl.load = function () {
      this.emit('loadedmetadata')
    }
    // 模拟「seekable 看起来有值、但转发层吞 seek Range」的真实故障：仍必须走 Blob 兜底。
    vEl.seekable = { length: 1, start: () => 0, end: () => 360 }
    pgcProgress.value = '200'
    pgcProgress.emit('input')
    pgcProgress.emit('change')
    await new Promise((r) => setTimeout(r, 300))
    const vAfter = findById(pgcDoc.body, 'dsbili-video')
    ok('pgc unseekable single-file seek falls back to blob', String(vAfter.src) === 'blob:pgc-test', vAfter.src)
    ok('pgc blob seek reports seekable', String(pgcStatus.textContent).includes('可以拖动'), pgcStatus.textContent)
    ok('pgc blob seek jumps to dropped position', Math.abs(Number(vAfter.currentTime) - 200) < 0.5, vAfter.currentTime)
    ok(
      'pgc blob uses probe + 4 parallel _br chunks',
      pgcBlobRanges.includes('0-0') && pgcBlobRanges.filter((r) => r !== '0-0').length === 4,
      pgcBlobRanges,
    )
  }
  const pgcPageBtns = collectByClass(pgcDoc.body, 'dsbili-page-btn')
  ok('pgc episode list rendered as 第N话', pgcPageBtns.length === 3 && pgcPageBtns[0].textContent === '第1话' && pgcPageBtns[1].textContent === '第2话', pgcPageBtns.map((b) => b.textContent))
  ok(
    'normal episode grid fills available height',
    findByClass(pgcDoc.body, 'dsbili-episode-box').getAttribute('data-fill') === '1',
  )
  ok('pgc episode title carries long_title', !!pgcPageBtns[0] && String(pgcPageBtns[0].getAttribute('title')).includes('试炼'), pgcPageBtns[0] && pgcPageBtns[0].getAttribute('title'))
  ok(
    'pgc member episode marked with badge',
    !!pgcPageBtns[1] && pgcPageBtns[1].getAttribute('data-badge') === '会员' && !pgcPageBtns[0].hasAttribute('data-badge'),
    pgcPageBtns.map((b) => b.getAttribute('data-badge')),
  )
  const pgcGroupSel = findByClass(pgcDoc.body, 'dsbili-episode-select')
  const pgcGroupOpts = collectByClass(pgcDoc.body, 'dsbili-episode-option')
  const pgcGroupHeads = collectByClass(pgcDoc.body, 'dsbili-episode-optgroup').map((g) => g.getAttribute('label'))
  ok(
    'pgc episode groups use one select with 正片 / PV·花絮 optgroups',
    !!pgcGroupSel &&
      pgcGroupHeads.length === 2 &&
      pgcGroupHeads[0] === '正片' &&
      pgcGroupHeads[1] === 'PV / 花絮' &&
      pgcGroupSel.value === 'main',
    pgcGroupHeads,
  )
  ok(
    'pgc select lists main + all trailer groups',
    pgcGroupOpts.length === 3 &&
      pgcGroupOpts[0].value === 'main' &&
      pgcGroupOpts[0].textContent === '正片 · 共3话' &&
      pgcGroupOpts[1].value === 'sec:0' &&
      String(pgcGroupOpts[1].textContent).indexOf('预告其他') === 0 &&
      pgcGroupOpts[2].value === 'sec:1' &&
      String(pgcGroupOpts[2].textContent).indexOf('预告/花絮') === 0,
    pgcGroupOpts.map((o) => o.value + '=' + o.textContent),
  )
  ok('legacy episode tab buttons are gone', collectByClass(pgcDoc.body, 'dsbili-episode-tab').length === 0)
  chooseEpisodeGroup(pgcDoc.body, 'sec:0')
  await new Promise((r) => setTimeout(r, 40))
  const pgcSectionBtns = collectByClass(pgcDoc.body, 'dsbili-section-btn')
  ok(
    'section tab renders its own episodes',
    pgcSectionBtns.length === 2 && pgcSectionBtns[0].textContent === 'PV' && pgcSectionBtns[1].textContent === 'OP',
    pgcSectionBtns.map((b) => b.textContent),
  )
  const pgcMeta = findByClass(pgcDoc.body, 'dsbili-now-meta')
  ok('pgc detail card shows ep + 试看', !!pgcMeta && String(pgcMeta.textContent).includes('ep123') && String(pgcMeta.textContent).includes('试看'), pgcMeta && pgcMeta.textContent)

  pgcApi.download()
  await new Promise((r) => setTimeout(r, 100))
  ok('pgc download request carries ep (no bvid)', pgcDownBodies.length > 0 && pgcDownBodies[0].ep === 123 && !pgcDownBodies[0].bvid, pgcDownBodies[0])

  // 点预告「PV」→ 用 ep=200 解析；section=true、pid=0，正片选集不高亮，也不自动跳下一话。
  if (pgcSectionBtns[0]) pgcSectionBtns[0].emit('click')
  await new Promise((r) => setTimeout(r, 160))
  ok('pgc section click requests its own ep', pgcPlayCalls.some((u) => /[?&]ep=200/.test(u)), pgcPlayCalls[pgcPlayCalls.length - 1])
  ok(
    'pgc section playing marked section with pid=0',
    !!pgcApi.state.current && pgcApi.state.current.section === true && pgcApi.state.pid === 0 && pgcApi.state.current.sectionTitle === '预告其他',
    { section: pgcApi.state.current && pgcApi.state.current.section, pid: pgcApi.state.pid },
  )
  const pageBtnsAfterSection = collectByClass(pgcDoc.body, 'dsbili-page-btn')
  const sectionBtnsAfter = collectByClass(pgcDoc.body, 'dsbili-section-btn')
  ok(
    'pgc section active, no main episode highlighted',
    !!sectionBtnsAfter[0] &&
      sectionBtnsAfter[0].getAttribute('data-on') === '1' &&
      pageBtnsAfterSection.every((b) => b.getAttribute('data-on') !== '1'),
    { sec: sectionBtnsAfter[0] && sectionBtnsAfter[0].getAttribute('data-on') },
  )
  // 预告播完不自动切到「第2话」（只走循环/连播）。
  {
    const vEl = findById(pgcDoc.body, 'dsbili-video')
    const beforeEnd = pgcPlayCalls.length
    vEl.duration = 53
    vEl.currentTime = 52.9
    vEl.paused = false
    vEl.ended = true
    pgcApi.state.playing = true
    pgcApi.state.loop = true
    pgcApi.endCheck()
    await new Promise((r) => setTimeout(r, 160))
    ok('pgc section end does not advance to next episode', pgcPlayCalls.length === beforeEnd, pgcPlayCalls[pgcPlayCalls.length - 1])
  }
  // 预告也走同一个下载入口（body.ep=200）。
  pgcApi.download()
  await new Promise((r) => setTimeout(r, 100))
  ok('pgc section download carries its ep', pgcDownBodies.length > 1 && pgcDownBodies[pgcDownBodies.length - 1].ep === 200, pgcDownBodies[pgcDownBodies.length - 1])

  // 点「第2话」按钮 → 用 ep=124 重新解析，pid 跟着更新（section 的 pid=0 不能拦住选集）。
  chooseEpisodeGroup(pgcDoc.body, 'main')
  await new Promise((r) => setTimeout(r, 40))
  const mainBtnsAfterSection = collectByClass(pgcDoc.body, 'dsbili-page-btn')
  if (mainBtnsAfterSection[1]) mainBtnsAfterSection[1].emit('click')
  await new Promise((r) => setTimeout(r, 160))
  ok('pgc switching episode requests ep=124', pgcPlayCalls.some((u) => /[?&]ep=124/.test(u)), pgcPlayCalls[pgcPlayCalls.length - 1])
  ok('pgc switch updates pid to 2', pgcApi.state.pid === 2, pgcApi.state.pid)

  // 番剧模式下「上一集 / 下一集」按钮应切同一季相邻集（不是队列下一支）
  {
    const navBtns = collectByClass(pgcDoc.body, 'dsbili-btn')
    const nextEpBtn = navBtns.find((b) => String(b.textContent) === '⏭ 下一集')
    ok('pgc episode nav shows 下一集 label', !!nextEpBtn)
    if (nextEpBtn) nextEpBtn.emit('click')
    await new Promise((r) => setTimeout(r, 160))
    ok(
      'pgc 下一集 goes to next episode (ep=125)',
      /[?&]ep=125/.test(String(pgcPlayCalls[pgcPlayCalls.length - 1] || '')) && pgcApi.state.pid === 3,
      { url: pgcPlayCalls[pgcPlayCalls.length - 1], pid: pgcApi.state.pid },
    )
    const prevEpBtn = collectByClass(pgcDoc.body, 'dsbili-btn').find((b) => String(b.textContent) === '⏮ 上一集')
    ok('pgc episode nav shows 上一集 label', !!prevEpBtn)
    if (prevEpBtn) prevEpBtn.emit('click')
    await new Promise((r) => setTimeout(r, 160))
    ok(
      'pgc 上一集 goes to previous episode (ep=124)',
      /[?&]ep=124/.test(String(pgcPlayCalls[pgcPlayCalls.length - 1] || '')) && pgcApi.state.pid === 2,
      { url: pgcPlayCalls[pgcPlayCalls.length - 1], pid: pgcApi.state.pid },
    )
  }

  // 设置页：总开关 + 片头广告 / 片尾推荐（同一行，各带 ? 说明）+ 自定义时长（复选框 + 秒数 + 「+」按钮）
  {
    const skT = findById(pgcDoc.body, 'dsbili-skip-toggle')
    const skAd = findById(pgcDoc.body, 'dsbili-skip-ad-toggle')
    const skRec = findById(pgcDoc.body, 'dsbili-skip-rec-toggle')
    const skI = findById(pgcDoc.body, 'dsbili-skip-intro')
    const skO = findById(pgcDoc.body, 'dsbili-skip-outro')
    const skCI = findById(pgcDoc.body, 'dsbili-custom-intro-toggle')
    const skCO = findById(pgcDoc.body, 'dsbili-custom-outro-toggle')
    const skAI = findById(pgcDoc.body, 'dsbili-skip-intro-add')
    const skAO = findById(pgcDoc.body, 'dsbili-skip-outro-add')
    ok(
      'settings has skip master + ad/rec options + custom checkboxes + seconds + add buttons',
      !!skT && !!skAd && !!skRec && !!skI && !!skO && !!skCI && !!skCO && !!skAI && !!skAO,
    )
    ok('skip ad/rec options default on', !!skAd && skAd.checked === true && !!skRec && skRec.checked === true)
    ok('skip labels use 片头广告 / 片尾推荐 wording', hasText(pgcDoc.body, '片头广告') && hasText(pgcDoc.body, '片尾推荐'))
    const helps = collectByClass(pgcDoc.body, 'dsbili-help')
    ok('skip options have ? help icons with tooltips', helps.length >= 3 && helps.every((h) => !!h.getAttribute('title')), helps.length)
    ok('ad/rec options share one row', !!collectByClass(pgcDoc.body, 'dsbili-skipopts')[0])
    ok('add buttons carry tooltips', skAI && /片头/.test(skAI.getAttribute('title') || '') && skAO && /片尾/.test(skAO.getAttribute('title') || ''))
    const secTitles = collectByClass(pgcDoc.body, 'dsbili-settings-section-title').map((e) => String(e.textContent))
    ok('settings page grouped into titled sections', ['外观', '播放', '快捷操作', '插件信息'].every((t) => secTitles.includes(t)), secTitles)
    if (skT) {
      skT.checked = true
      skT.emit('change')
    }
    if (skI) {
      skI.value = '20'
      skI.emit('change')
    }
    if (skO) {
      skO.value = '30'
      skO.emit('change')
    }
    ok(
      'skip settings update state',
      pgcApi.state.skipIntro === true && pgcApi.state.skipAd === true && pgcApi.state.skipRec === true && pgcApi.state.skipIntroSec === 20 && pgcApi.state.skipOutroSec === 30 && pgcApi.state.customIntro === false && pgcApi.state.customOutro === false,
      { on: pgcApi.state.skipIntro, ad: pgcApi.state.skipAd, rec: pgcApi.state.skipRec, i: pgcApi.state.skipIntroSec, o: pgcApi.state.skipOutroSec },
    )
    // 「+」把当前播放时间填进来（片头 = 当前秒数；片尾 = 总时长 − 当前位置），并自动勾上自定义
    const vEl = findById(pgcDoc.body, 'dsbili-video')
    vEl.duration = 100
    vEl.currentTime = 12.6
    skAI.emit('click')
    ok('+ fills current time as custom intro seconds', pgcApi.state.skipIntroSec === 13 && pgcApi.state.customIntro === true && skCI.checked === true, { sec: pgcApi.state.skipIntroSec, custom: pgcApi.state.customIntro })
    vEl.currentTime = 30
    skAO.emit('click')
    ok('+ fills remaining time as custom outro seconds', pgcApi.state.skipOutroSec === 70 && pgcApi.state.customOutro === true && skCO.checked === true, { sec: pgcApi.state.skipOutroSec, custom: pgcApi.state.customOutro })
    ok('+ updates the input values too', String(skI.value) === '13' && String(skO.value) === '70', { i: skI.value, o: skO.value })
    // 还原手动测试要用的值（自定义仍保持勾选 → 覆盖官方标记走手动时长）
    skI.value = '20'
    skI.emit('change')
    skO.value = '30'
    skO.emit('change')
  }  // 自动跳过（手填秒数 / 无官方标记）：片头 → seek 到片头结束；片尾 → 触发结束流程（下一集）
  {
    const vEl = findById(pgcDoc.body, 'dsbili-video')
    pgcApi.state.hdEffective = true
    pgcApi.state.playing = true
    vEl.duration = 100
    vEl.currentTime = 3
    vEl.paused = false
    vEl.ended = false
    // 跳片头要求「已有画面 + 片头位置已缓冲」，否则会打断刚开播的回填（卡死）
    vEl.readyState = 1
    vEl.buffered = { length: 0 }
    pgcApi.endCheck()
    ok('auto-skip intro waits until buffered (no early seek)', Math.abs(Number(vEl.currentTime) - 3) < 0.05, vEl.currentTime)
    vEl.readyState = 4
    vEl.buffered = { length: 1, start: () => 0, end: () => 100 }
    const callsBefore = pgcPlayCalls.length
    pgcApi.endCheck()
    ok('auto-skip intro seeks to intro end', Math.abs(Number(vEl.currentTime) - 20) < 0.05, vEl.currentTime)
    ok('auto-skip intro does not load another episode', pgcPlayCalls.length === callsBefore)
    vEl.currentTime = 12
    pgcApi.endCheck()
    ok('auto-skip does not repeat intro skip for same episode', Math.abs(Number(vEl.currentTime) - 12) < 0.05, vEl.currentTime)
    vEl.currentTime = 75 // dur 100 - outro 30 = 70
    pgcApi.endCheck()
    await new Promise((r) => setTimeout(r, 160))
    ok(
      'auto-skip outro advances to next episode',
      /[?&]ep=125/.test(String(pgcPlayCalls[pgcPlayCalls.length - 1] || '')),
      pgcPlayCalls[pgcPlayCalls.length - 1],
    )
    pgcApi.state.skipIntro = false
    pgcApi.state.hdEffective = false
  }

  // 官方片头/片尾标记（current.skip：op/ed 区间）优先于手填秒数
  {
    const vEl = findById(pgcDoc.body, 'dsbili-video')
    // 取消「自定义时长」的勾选：回到用官方标记
    const skCI = findById(pgcDoc.body, 'dsbili-custom-intro-toggle')
    const skCO = findById(pgcDoc.body, 'dsbili-custom-outro-toggle')
    if (skCI) {
      skCI.checked = false
      skCI.emit('change')
    }
    if (skCO) {
      skCO.checked = false
      skCO.emit('change')
    }
    pgcApi.state.current.skip = { op: { start: 5, end: 20 }, ed: { start: 80, end: 95 } }
    pgcApi.state.skipIntro = true
    pgcApi.state.skipAd = false // 只跳片头本身，保留开头广告/前情
    pgcApi.state.skipRec = false // 只跳片尾本身，保留片尾后的推荐
    pgcApi.state.hdEffective = true
    pgcApi.state.playing = true
    vEl.duration = 200
    vEl.readyState = 4
    // 只有一点数据、op.end(20) 还没缓冲：官方标记仍应立即跳到 20，不等缓冲
    vEl.buffered = { length: 1, start: () => 0, end: () => 12 }
    vEl.currentTime = 10 // 在 op 区间 [5,20) 内
    vEl.emit('timeupdate') // 触发进度条重绘（会画片头/片尾标记）
    const skipMarks = collectByClass(pgcDoc.body, 'dsbili-skipmark')
    const skipMarkPoints = skipMarks.filter((m) => String(m.className).indexOf('dsbili-skipmarks') === -1)
    ok('progress bar marks skip intro/outro points', skipMarkPoints.length === 2, skipMarks.map((m) => String(m.className)))
    pgcApi.endCheck()
    ok('official skip marker jumps opening to op.end', Math.abs(Number(vEl.currentTime) - 20.5) < 0.05, vEl.currentTime)
    // 片尾不要求目标已缓冲（缓冲有洞时也必须能跳，否则会「卡在片尾」）；skipRec 关 → 跳到 ed.end 看推荐
    vEl.buffered = { length: 1, start: () => 0, end: () => 88 }
    vEl.currentTime = 85 // 在 ed 区间 [80,95) 内
    pgcApi.endCheck()
    ok('official skip marker jumps ending to ed.end (skipRec off)', Math.abs(Number(vEl.currentTime) - 95.6) < 0.05, vEl.currentTime)
    pgcApi.state.skipIntro = false
    pgcApi.state.hdEffective = false
  }

  // 两个可选附加项：开头广告 / 片尾后的推荐
  {
    const vEl = findById(pgcDoc.body, 'dsbili-video')
    const skT = findById(pgcDoc.body, 'dsbili-skip-toggle')
    const skAd = findById(pgcDoc.body, 'dsbili-skip-ad-toggle')
    const skRec = findById(pgcDoc.body, 'dsbili-skip-rec-toggle')
    pgcApi.state.current.skip = { op: { start: 5, end: 20 }, ed: { start: 80, end: 95 } }
    pgcApi.state.hdEffective = true
    pgcApi.state.playing = true
    vEl.duration = 200
    vEl.readyState = 4
    vEl.buffered = { length: 1, start: () => 0, end: () => 200 }
    if (skT) {
      skT.checked = true
      skT.emit('change')
    }
    if (skAd) {
      skAd.checked = true
      skAd.emit('change')
    }
    if (skRec) {
      skRec.checked = true
      skRec.emit('change')
    }
    ok('skip option toggles persist to state', pgcApi.state.skipIntro === true && pgcApi.state.skipAd === true && pgcApi.state.skipRec === true)
    vEl.currentTime = 1 // 片头 op.start=5 之前的广告/前情
    pgcApi.endCheck()
    ok('skip-ad option: jumps from leading ad straight to op.end', Math.abs(Number(vEl.currentTime) - 20.5) < 0.05, vEl.currentTime)
    // 关掉「跳过开头广告」：开头广告/前情照常看，到 op.start 才跳片头
    if (skAd) {
      skAd.checked = false
      skAd.emit('change')
    }
    vEl.currentTime = 2
    pgcApi.endCheck()
    ok('skip-ad off keeps the leading ad playing', Math.abs(Number(vEl.currentTime) - 2) < 0.05, vEl.currentTime)
    vEl.currentTime = 10
    pgcApi.endCheck()
    ok('skip-ad off: intro still skipped once inside op range', Math.abs(Number(vEl.currentTime) - 20.5) < 0.05, vEl.currentTime)
    // 片尾（skipRec 开）：到 ed.start 直接进下一集（ED + 后面的推荐一起跳过）
    pgcApi.state.pid = 1
    const callsBeforeRec = pgcPlayCalls.length
    vEl.currentTime = 85
    pgcApi.endCheck()
    await new Promise((r) => setTimeout(r, 160))
    ok(
      'skip-rec option: ending jumps straight to next episode',
      pgcPlayCalls.length > callsBeforeRec && /[?&]ep=124/.test(String(pgcPlayCalls[pgcPlayCalls.length - 1] || '')),
      pgcPlayCalls[pgcPlayCalls.length - 1],
    )
    pgcApi.state.skipIntro = false
    pgcApi.state.hdEffective = false
  }
  // 勾上「自定义时长」→ 覆盖官方标记（不再用 op/ed 区间）
  {
    const vEl = findById(pgcDoc.body, 'dsbili-video')
    const skCI = findById(pgcDoc.body, 'dsbili-custom-intro-toggle')
    const skCO = findById(pgcDoc.body, 'dsbili-custom-outro-toggle')
    pgcApi.state.current.skip = { op: { start: 5, end: 20 }, ed: { start: 80, end: 95 } }
    pgcApi.state.skipIntro = true
    pgcApi.state.skipAd = true
    pgcApi.state.skipRec = true
    pgcApi.state.pid = 1
    pgcApi.state.hdEffective = true
    pgcApi.state.playing = true
    vEl.duration = 100
    vEl.readyState = 4
    vEl.buffered = { length: 1, start: () => 0, end: () => 100 }
    if (skCI) {
      skCI.checked = true
      skCI.emit('change')
    }
    if (skCO) {
      skCO.checked = true
      skCO.emit('change')
    }
    const skI = findById(pgcDoc.body, 'dsbili-skip-intro')
    const skO = findById(pgcDoc.body, 'dsbili-skip-outro')
    skI.value = '10'
    skI.emit('change')
    skO.value = '10'
    skO.emit('change')
    vEl.currentTime = 3
    pgcApi.endCheck()
    ok('custom intro seconds override official marker', Math.abs(Number(vEl.currentTime) - 10) < 0.05, vEl.currentTime)
    const callsBeforeCustomOutro = pgcPlayCalls.length
    vEl.currentTime = 92 // dur 100 - 自定义片尾 10 = 90 → 已过，触发结束流程
    pgcApi.endCheck()
    await new Promise((r) => setTimeout(r, 160))
    ok('custom outro seconds override official marker (advances at 90s)', pgcPlayCalls.length > callsBeforeCustomOutro, pgcPlayCalls[pgcPlayCalls.length - 1])
    pgcApi.state.skipIntro = false
    pgcApi.state.hdEffective = false
  }
  // ss / md 输入分别带 ss= / md= 参数
  pgcApi.play('https://www.bilibili.com/bangumi/play/ss500')
  await new Promise((r) => setTimeout(r, 120))
  ok('pgc ss link requests ss=500', pgcPlayCalls.some((u) => /[?&]ss=500/.test(u)), pgcPlayCalls[pgcPlayCalls.length - 1])
  pgcApi.play('https://www.bilibili.com/bangumi/media/md777')
  await new Promise((r) => setTimeout(r, 120))
  ok('pgc md link requests md=777', pgcPlayCalls.some((u) => /[?&]md=777/.test(u)), pgcPlayCalls[pgcPlayCalls.length - 1])

  // BV 优先：普通视频链接的 query 里带 ep 参数时，不能被当成番剧劫持。
  pgcApi.play('https://www.bilibili.com/video/BV1GJ411X7H7?ep=999')
  await new Promise((r) => setTimeout(r, 140))
  const lastPgcPlay = String(pgcPlayCalls[pgcPlayCalls.length - 1])
  ok(
    'pgc detection does not hijack BV links',
    lastPgcPlay.includes('bvid=') && !/[?&]ep=999/.test(lastPgcPlay),
    lastPgcPlay,
  )

  // 续播状态要落 epId（bvid 为空，不能丢）
  await new Promise((r) => setTimeout(r, 700))
  ok('pgc state persists epId for resume', !!pgcLastState && pgcLastState.epId === 123 && pgcLastState.pgc === true, pgcLastState)

  // 账号观看进度续播：宿主从季入口（ss/md）选回了账号上次看的那一集并带回观看秒数 → 客户端
  // 要把 pendingSeek 设成该秒数（由 startDash ready / 单文件 canplay 消费），不再从 0 开始。
  {
    pgcAccountResumeTime = 77
    pgcApi.play('ss500')
    await new Promise((r) => setTimeout(r, 200))
    ok(
      'account progress resume: client seeks to host resumeTime',
      pgcApi.state.pendingSeek === 77,
      { pendingSeek: pgcApi.state.pendingSeek, accountResume: pgcApi.state.current && pgcApi.state.current.accountResume },
    )
    ok(
      'account progress resume: current carries resume flags',
      !!pgcApi.state.current && pgcApi.state.current.accountResume === true && pgcApi.state.current.resumeTime === 77,
      pgcApi.state.current && { a: pgcApi.state.current.accountResume, t: pgcApi.state.current.resumeTime },
    )
    pgcAccountResumeTime = 0
  }
  pgcApi.teardown()
}

// ── 0.15.0 列表页「番剧」来源：正在追 / 最近更新 / 索引 ──
{
  const doc = makeDocument()
  const pgcCalls = []
  const playCalls = []
  function pgcFetch(url, opts) {
    const u = String(url)
    const method = opts && opts.method
    let payload = {}
    if (u.includes('/auth/status')) payload = { ok: true, loggedIn: true, account: { uname: '追番测试', mid: 1 } }
    else if (u.includes('/state')) payload = method === 'POST' ? { ok: true } : { ok: true, state: {} }
    else if (u.includes('/pgc')) {
      pgcCalls.push(u)
      const mode = (/[?&]mode=([^&]+)/.exec(u) || [])[1] || 'index'
      const seasonType = (/[?&]seasonType=(\d+)/.exec(u) || [])[1] || '1'
      if (mode === 'follow') {
        payload = {
          ok: true,
          mode,
          needAuth: false,
          hasMore: false,
          list: [
            {
              kind: 'pgc',
              seasonId: 28747,
              title: '凡人修仙传',
              cover: 'https://x/fanren.jpg',
              subtitle: '看到第181话 2:31',
              updateText: '更新至第204话',
              pid: 181,
              badge: '出品',
            },
          ],
        }
      } else if (mode === 'update') {
        payload = {
          ok: true,
          mode,
          hasMore: true,
          list: [
            {
              kind: 'pgc',
              seasonId: seasonType === '2' ? 373525 : 26801,
              title: seasonType === '2' ? '1/2的魔法' : '鬼灭之刃',
              cover: 'https://x/kimetsu.jpg',
              subtitle: '更新至第26话',
              updateText: '更新至第26话',
              pid: 26,
              badge: '大会员',
            },
          ],
        }
      } else {
        payload = {
          ok: true,
          mode,
          hasMore: true,
          list: [
            {
              kind: 'pgc',
              seasonId: 26801,
              title: '鬼灭之刃',
              cover: 'https://x/kimetsu.jpg',
              subtitle: '全26话',
              updateText: '全26话',
              pid: 1,
              badge: '大会员',
              orderText: '12.7亿次播放 · 评分 9.7',
            },
            {
              kind: 'pgc',
              seasonId: 33378,
              title: '名侦探柯南',
              cover: 'https://x/conan.jpg',
              subtitle: '更新至第1282话',
              pid: 1,
              badge: '大会员',
            },
          ],
        }
      }
    } else if (u.includes('/play')) {
      playCalls.push(u)
      const mEp = /[?&]ep=(\d+)/.exec(u)
      const mSs = /[?&]ss=(\d+)/.exec(u)
      const mP = /[?&]p=(\d+)/.exec(u)
      const pid = mP ? Number(mP[1]) : 1
      const bigSeason = mSs && mSs[1] === '21288'
      const mediumSeason =
        (mSs && mSs[1] === '28747') || (mEp && Number(mEp[1]) >= 200000 && Number(mEp[1]) < 200205)
      const mediumArcs = [
        { index: 0, title: '风起天南', label: '1-17：风起天南', pageIndex: 0, start: 1, end: 17, count: 17 },
        { index: 1, title: '燕家堡之战', label: '18-21：燕家堡之战', pageIndex: 1, start: 18, end: 21, count: 4 },
        { index: 2, title: '魔道争锋', label: '22-46：魔道争锋', pageIndex: 2, start: 22, end: 46, count: 25 },
        { index: 3, title: '再别天南', label: '47-60：再别天南', pageIndex: 3, start: 47, end: 60, count: 14 },
        { index: 4, title: '初入星海', label: '61-72：初入星海', pageIndex: 4, start: 61, end: 72, count: 12 },
        { index: 5, title: '星海飞驰', label: '73-124：星海飞驰', pageIndex: 5, start: 73, end: 124, count: 52 },
        { index: 6, title: '外海风云', label: '125-152：外海风云', pageIndex: 6, start: 125, end: 152, count: 28 },
        { index: 7, title: '重返天南', label: '153-176：重返天南', pageIndex: 7, start: 153, end: 176, count: 24 },
        { index: 8, title: '慕兰之战', label: '177-206：慕兰之战', pageIndex: 8, start: 177, end: 205, count: 29 },
      ]
      const pages = bigSeason
        ? Array.from({ length: 4552 }, (_, i) => ({
            page: i + 1,
            epId: 100000 + i,
            cid: 1,
            epLabel: '第' + (i + 1) + '话',
            part: '第' + (i + 1) + '话',
            duration: 1380,
          }))
        : mediumSeason
          ? Array.from({ length: 205 }, (_, i) => ({
              page: i + 1,
              epId: 200000 + i,
              cid: 1,
              epLabel: '第' + (i + 1) + '话',
              part: '第' + (i + 1) + '话',
              duration: 1200,
            }))
          : []
      const sections = bigSeason
        ? [{
            title: '修仙之旅',
            episodes: Array.from({ length: 123 }, (_, i) => ({
              epId: 700000 + i,
              cid: 1,
              epLabel: '花絮' + (i + 1),
              title: '花絮' + (i + 1),
              duration: 30,
              section: true,
              sectionTitle: '修仙之旅',
            })),
          }]
        : mediumSeason
          ? [{
              title: '特别花絮',
              episodes: Array.from({ length: 5 }, (_, i) => ({
                epId: 300000 + i,
                cid: 1,
                epLabel: '花絮' + (i + 1),
                title: '花絮' + (i + 1),
                duration: 30,
                section: true,
                sectionTitle: '特别花絮',
              })),
            }]
          : []
      payload = {
        ok: true,
        pgc: true,
        epId: mEp ? Number(mEp[1]) : 900,
        seasonId: mSs ? Number(mSs[1]) : 0,
        cid: 1,
        pid,
        title: '番剧测试',
        epLabel: '第' + pid + '话',
        duration: 100,
        trial: false,
        hd: false,
        quality: 80,
        height: 720,
        src: '/dsh-bili/media?ep=900&cid=1',
        pages,
        sections,
        arcs: mediumSeason ? mediumArcs : [],
      }
      if (mediumSeason) {
        // 和真实 /play 一样：用 ss 入口时也会带回账号/当前选中的具体 epId，供当前集高亮。
        payload.epId = 200000 + Math.max(1, pid) - 1
      }
    } else if (u.includes('/queue')) payload = { ok: true, list: [{ bvid: 'BV1OLD', title: '推荐旧内容', pic: 'http://i0.hdslb.com/old.jpg', owner: 'UP主', duration: 60, tname: '测试分区' }] }
    else if (u.includes('/dm')) payload = { ok: true, list: [] }
    return Promise.resolve({ json: () => Promise.resolve(payload) })
  }
  const win = {
    document: doc,
    fetch: pgcFetch,
    setTimeout,
    clearTimeout,
    MutationObserver: undefined,
    setInterval,
    clearInterval,
    console,
    location: { search: '' },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/122.0 Safari/537.36' },
    open: function () {
      return {}
    },
    __DSH_BILI_BG__: Object.assign({}, window.__DSH_BILI_BG__, { pgc: '/dsh-bili/pgc' }),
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
  const api = runner(win, doc, pgcFetch, setTimeout, clearTimeout, console)
  await new Promise((r) => setTimeout(r, 160))

  function collectByClass(root, cls) {
    const out = []
    ;(function walk(n) {
      if (!n) return
      if (String(n.className || '').indexOf(cls) !== -1) out.push(n)
      for (const c of n.children || []) walk(c)
    })(root)
    return out
  }
  function findByAttr(root, name, value) {
    if (!root) return null
    if (root.getAttribute && root.getAttribute(name) === value) return root
    for (const c of root.children || []) {
      const hit = findByAttr(c, name, value)
      if (hit) return hit
    }
    return null
  }

  const srcPgc = findById(doc.body, 'dsbili-src-pgc')
  ok('pgc entry: 番剧 source button exists', !!srcPgc)
  // 先加载旧来源（推荐），验证切到番剧时不会继续显示旧列表。
  await api.loadQueue()
  await new Promise((r) => setTimeout(r, 100))
  ok('pgc entry: old source list rendered first', hasTextIncluding(doc.body, '推荐旧内容'))
  const oldCover = findByClass(doc.body, 'dsbili-item-cover')
  ok(
    'video list shows cover + owner/duration',
    !!oldCover &&
      String(oldCover.src).indexOf('https://i0.hdslb.com/old.jpg') !== -1 &&
      hasTextIncluding(doc.body, 'UP主') &&
      hasTextIncluding(doc.body, '1:00'),
    oldCover && oldCover.src,
  )
  srcPgc.emit('click')
  ok('pgc entry: switching source clears stale list immediately', !hasTextIncluding(doc.body, '推荐旧内容'))
  await new Promise((r) => setTimeout(r, 160))
  ok('pgc entry: source switches to pgc', api.state.source === 'pgc')
  ok(
    'pgc entry: default index request',
    pgcCalls.some((u) => /[?&]mode=index/.test(u) && /[?&]seasonType=1/.test(u)),
    pgcCalls[pgcCalls.length - 1],
  )
  let rows = collectByClass(doc.body, 'dsbili-item-pgc')
  ok('pgc entry: renders pgc rows with cover/sub/badge', rows.length === 2 && hasTextIncluding(rows[0], '全26话') && hasTextIncluding(rows[0], '大会员'), rows.length)
  ok('pgc entry: row has cover image', !!findByClass(rows[0], 'dsbili-item-cover') && String(findByClass(rows[0], 'dsbili-item-cover').src).includes('kimetsu'), findByClass(rows[0], 'dsbili-item-cover') && findByClass(rows[0], 'dsbili-item-cover').src)

  rows[0].emit('click')
  await new Promise((r) => setTimeout(r, 160))
  ok(
    'pgc entry: index row plays ss first episode',
    playCalls.some((u) => /[?&]ss=26801/.test(u) && /[?&]p=1/.test(u)),
    playCalls[playCalls.length - 1],
  )

  const updateBtn = findByAttr(doc.body, 'data-pgc-mode', 'update')
  updateBtn.emit('click')
  await new Promise((r) => setTimeout(r, 160))
  ok('pgc entry: update mode request', pgcCalls.some((u) => /[?&]mode=update/.test(u)), pgcCalls[pgcCalls.length - 1])
  rows = collectByClass(doc.body, 'dsbili-item-pgc')
  rows[0].emit('click')
  await new Promise((r) => setTimeout(r, 160))
  ok(
    'pgc entry: update row plays latest episode (p=26)',
    playCalls.some((u) => /[?&]ss=26801/.test(u) && /[?&]p=26/.test(u)),
    playCalls[playCalls.length - 1],
  )

  const movieCat = findByAttr(doc.body, 'data-pgc-cat', '2')
  movieCat.emit('click')
  await new Promise((r) => setTimeout(r, 160))
  ok(
    'pgc entry: category 电影 requests seasonType=2',
    pgcCalls.some((u) => /[?&]mode=update/.test(u) && /[?&]seasonType=2/.test(u)),
    pgcCalls[pgcCalls.length - 1],
  )

  const indexBtn = findByAttr(doc.body, 'data-pgc-mode', 'index')
  indexBtn.emit('click')
  await new Promise((r) => setTimeout(r, 160))
  const sortSel = findByClass(findByClass(doc.body, 'dsbili-pgcbar'), 'dsbili-sort')
  ok('pgc entry: index sort selector exists', !!sortSel)
  if (sortSel) {
    sortSel.value = '2'
    sortSel.emit('change')
    await new Promise((r) => setTimeout(r, 160))
    ok('pgc entry: sort order=2 request', pgcCalls.some((u) => /[?&]mode=index/.test(u) && /[?&]order=2/.test(u)), pgcCalls[pgcCalls.length - 1])
  }

  const followBtn = findByAttr(doc.body, 'data-pgc-mode', 'follow')
  followBtn.emit('click')
  await new Promise((r) => setTimeout(r, 160))
  ok(
    'pgc entry: follow mode requests type=1',
    pgcCalls.some((u) => /[?&]mode=follow/.test(u) && /[?&]type=1/.test(u)),
    pgcCalls[pgcCalls.length - 1],
  )
  rows = collectByClass(doc.body, 'dsbili-item-pgc')
  ok('pgc entry: follow row shows progress/update', rows.length === 1 && hasTextIncluding(rows[0], '看到第181话') && hasTextIncluding(rows[0], '更新至第204话'), rows[0] && rows[0].textContent)
  rows[0].emit('click')
  await new Promise((r) => setTimeout(r, 160))
  ok(
    'pgc entry: follow row resumes at progress (p=181)',
    playCalls.some((u) => /[?&]ss=28747/.test(u) && /[?&]p=181/.test(u)),
    playCalls[playCalls.length - 1],
  )

  // 超长篇剧（4000+ 集）也统一走 50/页 + 页码跳转，不再渲染几千个按钮。
  api.play('ss21288')
  await new Promise((r) => setTimeout(r, 220))
  const hugePageBtns = collectByClass(doc.body, 'dsbili-page-btn')
  const hugeSel = findByClass(doc.body, 'dsbili-episode-select')
  const hugeOpts = collectByClass(doc.body, 'dsbili-episode-option')
  ok(
    'pgc entry: huge season is paged, not thousands of buttons',
    hugePageBtns.length === 50 && !!hugeSel && hugeSel.value === 'main' && hugeOpts.length === 2,
    { n: hugePageBtns.length, value: hugeSel && hugeSel.value, opts: hugeOpts.map((o) => o.value) },
  )
  ok(
    'huge section groups are dropdown options, not rendered inline',
    !!hugeSel &&
      hugeOpts.some((o) => o.value === 'sec:0' && String(o.textContent).indexOf('修仙之旅') === 0) &&
      collectByClass(doc.body, 'dsbili-section-btn').length === 0,
  )
  chooseEpisodeGroup(doc.body, 'sec:0')
  await new Promise((r) => setTimeout(r, 30))
  ok('huge section option renders first 50', collectByClass(doc.body, 'dsbili-section-btn').length === 50)
  chooseEpisodeGroup(doc.body, 'main')
  await new Promise((r) => setTimeout(r, 30))
  const jumpInput = findByClass(doc.body, 'dsbili-episode-page-input')
  ok('pgc entry: pager has page jump input', !!jumpInput)
  if (jumpInput) {
    jumpInput.value = '2'
    jumpInput.emit('keydown', { key: 'Enter' })
    await new Promise((r) => setTimeout(r, 30))
    const jumped = collectByClass(doc.body, 'dsbili-page-btn')
    ok(
      'pgc entry: page jump switches to page 2',
      jumped.length === 50 && jumped[0].textContent === '第51话',
      jumped[0] && jumped[0].textContent,
    )
  }
  // 205 话的《凡人修仙传》：官方 9 个篇章进入同一个下拉；选篇章后只渲染该篇章的集。
  api.play('ss28747', { pid: 1 })
  await new Promise((r) => setTimeout(r, 220))
  const mediumSel = findByClass(doc.body, 'dsbili-episode-select')
  const mediumOpts = collectByClass(doc.body, 'dsbili-episode-option')
  const mediumGroups = collectByClass(doc.body, 'dsbili-episode-optgroup').map((g) => g.getAttribute('label'))
  ok(
    'arc dropdown lists 9 official arcs under 正片 and extras under PV / 花絮',
    !!mediumSel &&
      mediumOpts.length === 10 &&
      mediumGroups.join('|') === '正片|PV / 花絮' &&
      mediumOpts[0].value === 'arc:0' &&
      mediumOpts[0].textContent === '1-17：风起天南' &&
      mediumOpts[5].value === 'arc:5' &&
      mediumOpts[5].textContent === '73-124：星海飞驰' &&
      mediumOpts[8].textContent === '177-206：慕兰之战' &&
      mediumOpts[9].value === 'sec:0',
    mediumOpts.map((o) => o.value + '=' + o.textContent),
  )
  const mediumPageBtns = collectByClass(doc.body, 'dsbili-page-btn')
  ok(
    'arc dropdown defaults to the arc containing current episode',
    mediumSel.value === 'arc:0' &&
      mediumPageBtns.length === 17 &&
      mediumPageBtns[0].textContent === '第1话' &&
      mediumPageBtns[16].textContent === '第17话' &&
      mediumPageBtns[16].getAttribute('data-page') === '17' &&
      findByClass(doc.body, 'dsbili-episode-pager').hasAttribute('hidden'),
    { value: mediumSel.value, n: mediumPageBtns.length, last: mediumPageBtns[16] && mediumPageBtns[16].textContent },
  )
  chooseEpisodeGroup(doc.body, 'arc:5')
  await new Promise((r) => setTimeout(r, 30))
  const arc5Btns = collectByClass(doc.body, 'dsbili-page-btn')
  ok(
    'selecting 星海飞驰 shows only its 52 episodes, 50 per page with global numbering',
    findByClass(doc.body, 'dsbili-episode-select').value === 'arc:5' &&
      arc5Btns.length === 50 &&
      arc5Btns[0].textContent === '第73话' &&
      arc5Btns[0].getAttribute('data-page') === '73' &&
      arc5Btns[49].getAttribute('data-page') === '122',
    { n: arc5Btns.length, first: arc5Btns[0] && arc5Btns[0].textContent, last: arc5Btns[49] && arc5Btns[49].getAttribute('data-page') },
  )
  const arc5PagerNext = collectByClass(doc.body, 'dsbili-pager-btn').find((b) => b.textContent === '下一页')
  ok('arc with >50 episodes keeps the pager', !!arc5PagerNext)
  if (arc5Btns[0]) {
    const beforeClicks = playCalls.length
    arc5Btns[0].emit('click')
    await new Promise((r) => setTimeout(r, 160))
    ok(
      'clicking arc episode uses its global page (第73话 → p=73)',
      playCalls.length > beforeClicks &&
        /[?&]ep=200072/.test(playCalls[playCalls.length - 1]) &&
        /[?&]p=73/.test(playCalls[playCalls.length - 1]),
      playCalls[playCalls.length - 1],
    )
  }
  const arc5SelectAfterPlay = findByClass(doc.body, 'dsbili-episode-select')
  ok('after playing arc episode the dropdown stays on that arc', !!arc5SelectAfterPlay && arc5SelectAfterPlay.value === 'arc:5', arc5SelectAfterPlay && arc5SelectAfterPlay.value)
  const pagerNext = collectByClass(doc.body, 'dsbili-pager-btn').find((b) => b.textContent === '下一页')
  if (pagerNext) {
    const beforeInfo = findByClass(doc.body, 'dsbili-page-info')
    const beforePage = Number((/第\s*(\d+)/.exec(String(beforeInfo && beforeInfo.textContent)) || [])[1]) || 1
    pagerNext.emit('click')
    await new Promise((r) => setTimeout(r, 30))
    const secondPageBtns = collectByClass(doc.body, 'dsbili-page-btn')
    const afterInfo = findByClass(doc.body, 'dsbili-page-info')
    const afterPage = Number((/第\s*(\d+)/.exec(String(afterInfo && afterInfo.textContent)) || [])[1]) || 1
    ok(
      'arc pager moves to next 50 within the selected arc',
      beforePage === 1 &&
        afterPage === 2 &&
        secondPageBtns.length === 2 &&
        secondPageBtns[0].textContent === '第123话' &&
        secondPageBtns[0].getAttribute('data-page') === '123' &&
        secondPageBtns[1].textContent === '第124话',
      { n: secondPageBtns.length, beforePage, afterPage, first: secondPageBtns[0] && secondPageBtns[0].textContent },
    )
  }
  api.play('ss28747', { pid: 156 })
  await new Promise((r) => setTimeout(r, 220))
  const autoSel = findByClass(doc.body, 'dsbili-episode-select')
  const autoBtns = collectByClass(doc.body, 'dsbili-page-btn')
  ok(
    'opening episode 156 auto-selects 重返天南 and highlights the current ep',
    !!autoSel &&
      autoSel.value === 'arc:7' &&
      autoBtns.length === 24 &&
      autoBtns[0].textContent === '第153话' &&
      autoBtns.some((b) => b.textContent === '第156话' && b.getAttribute('data-on') === '1'),
    { value: autoSel && autoSel.value, n: autoBtns.length, on: autoBtns.filter((b) => b.getAttribute('data-on') === '1').map((b) => b.textContent) },
  )
// ── 启动竞态：状态选中番剧，auth 先按默认来源拉了推荐，恢复后必须重新拉番剧 ──
{
  const doc = makeDocument()
  const calls = []
  function restoreFetch(url, opts) {
    const u = String(url)
    calls.push(u)
    let payload = {}
    if (u.includes('/auth/status')) payload = { ok: true, loggedIn: true, account: { uname: '恢复', mid: 1 } }
    else if (u.includes('/state')) {
      payload =
        opts && opts.method === 'POST'
          ? { ok: true }
          : {
              ok: true,
              state: {
                source: 'pgc',
                sourcePicked: true,
                pgcMode: 'index',
                pgcSeasonType: 2,
                pgcOrder: 0,
                count: 12,
              },
            }
    } else if (u.includes('/pgc')) {
      payload = {
        ok: true,
        hasMore: false,
        list: [
          { kind: 'pgc', seasonId: 21288, title: '番剧列表内容', cover: '', subtitle: '全4234集', pid: 1, badge: '大会员' },
        ],
      }
    } else if (u.includes('/queue')) {
      payload = { ok: true, list: [{ bvid: 'BV1OLD', title: '推荐旧内容' }] }
    } else if (u.includes('/downloads')) payload = { ok: true, list: [], dir: '/tmp' }
    else if (u.includes('/download')) payload = { ok: true, task: null }
    else if (u.includes('/dm')) payload = { ok: true, list: [] }
    else if (u.includes('/play')) payload = { ok: false, error: 'not needed' }
    return Promise.resolve({ json: () => Promise.resolve(payload) })
  }
  const win = {
    document: doc,
    fetch: restoreFetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    MutationObserver: undefined,
    console,
    location: { search: '' },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/122.0 Safari/537.36' },
    open: function () {
      return {}
    },
    __DSH_BILI_BG__: Object.assign({}, window.__DSH_BILI_BG__, { pgc: '/dsh-bili/pgc' }),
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
  const api = runner(win, doc, restoreFetch, setTimeout, clearTimeout, console)
  await new Promise((r) => setTimeout(r, 700))
  const pgcRows = []
  ;(function walk(n) {
    if (!n) return
    if (String(n.className || '').indexOf('dsbili-item-pgc') !== -1) pgcRows.push(n)
    for (const c of n.children || []) walk(c)
  })(doc.body)
  ok('startup: restored source is pgc', api.state.source === 'pgc')
  ok('startup: restored category/mode kept', api.state.pgcSeasonType === 2 && api.state.pgcMode === 'index')
  ok('startup: list reloaded for restored source, not stale feed', pgcRows.length === 1 && hasTextIncluding(pgcRows[0], '番剧列表内容') && !hasTextIncluding(doc.body, '推荐旧内容'))
  api.teardown()
}
}

// 清理主 runtime 的轮询定时器，否则下载轮询会让测试进程无法退出。
api.teardown()

// ── 官方篇章 pages_meta 纯函数：过滤预告占位、按篇章切片、普通番剧不生成空篇章 ──
{
  const mkEp = (id, title, longTitle, badge = '') => ({
    id,
    cid: 1000 + id,
    title,
    long_title: longTitle,
    badge,
    duration: 1200000,
    bvid: 'BV' + id,
  })
  const mapped = mapPgcArcPages({
    pages_meta: [
      { page_index: 1, title: '3-4：燕家堡之战', arc_title: '燕家堡之战' },
      { page_index: 0, title: '1-2：风起天南', arc_title: '风起天南' },
    ],
    pages: [
      { page_index: 1, episodes: [mkEp(3, '3', '燕家堡之战1重制版', '限免'), mkEp(99, '4', '燕家堡之战2 预告', '预告')] },
      { page_index: 0, episodes: [mkEp(1, '1', '凡人风起天南1重制版'), mkEp(2, '2', '凡人风起天南2重制版', '限免')] },
    ],
  })
  ok(
    'arc mapping sorts pages and filters 预告 placeholders',
    mapped.episodes.length === 3 &&
      mapped.episodes.map((e) => e.epId).join(',') === '1,2,3' &&
      mapped.episodes.map((e) => e.page).join(',') === '1,2,3' &&
      mapped.episodes[2].longTitle === '燕家堡之战1重制版' &&
      mapped.episodes[2].epLabel === '第3话',
    mapped.episodes.map((e) => [e.epId, e.page, e.epLabel, e.badge]),
  )
  ok(
    'arc mapping gives start/end/count in global episode numbers',
    mapped.arcs.length === 2 &&
      mapped.arcs[0].title === '风起天南' &&
      mapped.arcs[0].label === '1-2：风起天南' &&
      mapped.arcs[0].start === 1 &&
      mapped.arcs[0].end === 2 &&
      mapped.arcs[0].count === 2 &&
      mapped.arcs[1].title === '燕家堡之战' &&
      mapped.arcs[1].start === 3 &&
      mapped.arcs[1].end === 3 &&
      mapped.arcs[1].count === 1,
    mapped.arcs,
  )
  const noArcs = mapPgcArcPages({
    pages_meta: [{ page_index: 0, title: '1-2' }],
    pages: [{ page_index: 0, episodes: [mkEp(1, '1', '第一话'), mkEp(2, '2', '第二话')] }],
  })
  ok(
    'season without arc_title stays a flat main list',
    noArcs.arcs.length === 0 && noArcs.episodes.length === 2 && noArcs.episodes[0].epLabel === '第1话',
    noArcs.arcs,
  )
  const mappedSections = mapPgcSections({
    section: [
      {
        title: 'UP论道',
        type: 5,
        episodes: [
          { id: 215048, cid: 0, ep_id: 0, aid: 116729191601860, title: 'BV视频', link: 'https://www.bilibili.com/video/BV18CEY6oEyH', link_type: 'BVID' },
          { id: 208234, cid: 0, ep_id: 0, aid: 114317617861872, title: 'AV视频', link: 'https://www.bilibili.com/video/av114317617861872', link_type: 'AVID' },
          { id: 1, cid: 0, ep_id: 0, title: '没有可播链接' },
        ],
      },
      { title: '特别花絮', type: 2, episodes: [mkEp(5, '花絮', '')] },
    ],
  })
  const upGuests = mappedSections[0]
  const bts = mappedSections[1]
  ok(
    'UP论道 BV/AV entries are kept as external items (cid-less entry dropped)',
    mappedSections.length === 2 &&
      upGuests.title === 'UP论道' &&
      upGuests.episodes.length === 2 &&
      upGuests.episodes[0].external === true &&
      upGuests.episodes[0].bvid === 'BV18CEY6oEyH' &&
      upGuests.episodes[0].epId === 0 &&
      upGuests.episodes[0].cid === 0 &&
      upGuests.episodes[0].section === true &&
      upGuests.episodes[1].external === true &&
      upGuests.episodes[1].bvid === '' &&
      upGuests.episodes[1].aid === 114317617861872,
    upGuests.episodes.map((e) => [e.epId, e.bvid, e.aid, e.external]),
  )
  ok(
    'normal 特别花絮 section entries stay PGC episodes',
    bts.title === '特别花絮' &&
      bts.episodes.length === 1 &&
      bts.episodes[0].external === false &&
      bts.episodes[0].epId === 5 &&
      bts.episodes[0].cid === 1005,
    bts.episodes[0],
  )
}

console.log(`\n${pass} checks passed`)
// 测试里会创建多个独立运行时；个别 UI one-shot 定时器不保证在 teardown 前到期，
// 完成全部断言后显式退出，避免测试进程被假定时器挂住。
process.exit(process.exitCode || 0)
