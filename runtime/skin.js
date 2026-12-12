/*
 * dsh-bili-bg — 注入到 index.html 的浏览器运行时。
 *
 * 这个文件是**脚本文本**（`kind:'script'`），不是模块：宿主整个读出来塞进结构化注入行。
 * 因此：不能抛异常（求值失败会让页面起不来），只用 ES5 级语法（兼容性最稳）。
 *
 * 它把 B 站视频做成一块"可控制、可关掉、可轮播"的全屏背景：
 *   · 输入 BV 号（或 bilibili 链接）→ 经宿主代理解析并播放；
 *   · 播放/暂停、静音/音量、上一个/下一个、专注（隐藏视频）；
 *   · 轮播：自动播热门/排行榜，一支放完自动切下一支；
 *   · 界面表面按滑块半透明（内联 !important 写 --dsw-alias-*），保证聊天文字可读；
 *   · 用户设置 + 上次 BV 落盘到 $DSH_HOME/dsh-bili-bg.json，重开 DSH 后恢复（不自动开播）。
 *
 * 依赖的宿主契约（见 index.js）：config / play / media / queue / state 五个路由。
 * 任何一步失败都只更新面板状态行，绝不影响 DSH 本身。
 */
;(function (global) {
  'use strict'

  var NS = '__DSH_BILI_BG__'
  if (global.__DSH_BILI_BG_STARTED__ === true) return
  var cfg = global[NS]
  if (cfg === null || typeof cfg !== 'object') return
  if (global.document === undefined || global.document === null) return
  global.__DSH_BILI_BG_STARTED__ = true

  var doc = global.document
  var d = isObj(cfg.defaults) ? cfg.defaults : {}
  var ROUTES = {
    config: str(cfg.config),
    play: str(cfg.play),
    media: str(cfg.media),
    queue: str(cfg.queue),
    state: str(cfg.state),
  }
  // 列表页「番剧」来源（正在追 / 最近更新 / 索引）
  ROUTES.pgc = str(cfg.pgc)
  ROUTES.auth =
    isObj(cfg.auth) && (str(cfg.auth.create) || str(cfg.auth.status))
      ? {
          create: str(cfg.auth.create),
          image: str(cfg.auth.image),
          poll: str(cfg.auth.poll),
          status: str(cfg.auth.status),
          logout: str(cfg.auth.logout),
        }
      : null
  ROUTES.download = isObj(cfg.download)
    ? {
        create: str(cfg.download.create),
        status: str(cfg.download.status),
        list: str(cfg.download.list),
        // 目录树（页面内选保存路径）；旧宿主没有这条路由 → 前端禁用「选择目录」
        browse: str(cfg.download.browse),
      }
    : null
  ROUTES.ffmpeg = isObj(cfg.ffmpeg)
    ? {
        status: str(cfg.ffmpeg.status),
        install: str(cfg.ffmpeg.install),
      }
    : null
  ROUTES.dm = str(cfg.dm)
  ROUTES.open = str(cfg.open)
  ROUTES.openUrl = str(cfg.openUrl)
  ROUTES.update = str(cfg.update)
  ROUTES.repo = isObj(cfg.repo) ? { owner: str(cfg.repo.owner), name: str(cfg.repo.name), url: str(cfg.repo.url) } : null

  // ────────────────────────────── 小工具 ──────────────────────────────

  function isObj(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v)
  }
  function str(v) {
    return typeof v === 'string' ? v : ''
  }
  function num(v, fallback, min, max) {
    var n = typeof v === 'number' ? v : Number(v)
    if (n !== n) return fallback
    if (n < min) return min
    if (n > max) return max
    return n
  }
  function noop() {}
  function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v
  }
  function el(tag, className, text) {
    var node = doc.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }
  function formatTime(sec) {
    var s = Math.max(0, Math.floor(Number(sec) || 0))
    var h = Math.floor(s / 3600)
    var m = Math.floor((s % 3600) / 60)
    var r = s % 60
    var mm = m < 10 ? '0' + m : String(m)
    var ss = (r < 10 ? '0' : '') + r
    // 超过 1 小时用 h:mm:ss，否则保持 m:ss（短视频不加误导性的 0: 前缀）。
    return h > 0 ? h + ':' + mm + ':' + ss : m + ':' + ss
  }

  /**
   * 识别输入里的 PGC 编号：ep（单集）/ ss（整季）/ md（媒体页）。
   * 与宿主 lib/bili.js 的 parseBiliInput 同一套规则，避免两边对「什么算番剧」判断不一致。
   */
  function pgcRefOf(input) {
    var s = String(input || '').trim()
    if (!s) return null
    // 与宿主一致：BV 号优先。普通视频链接的 query 里若恰好带 ep/ss/md 参数，
    // 不能被当成番剧（宿主 parseBiliInput 也是先认 BV）。
    if (/[bB][vV][0-9A-Za-z]+/.test(s)) return null
    var m = /(?:^|[\/?&#=])(ep|ss|md)(\d+)/i.exec(s)
    if (!m) {
      var q = /[?&#](ep|season|media)_id=(\d+)/i.exec(s)
      if (q) {
        var key = q[1].toLowerCase()
        return { type: key === 'ep' ? 'ep' : key === 'media' ? 'md' : 'ss', id: q[2] }
      }
      return null
    }
    return { type: m[1].toLowerCase(), id: m[2] }
  }

  /** 当前播放内容的「可重新解析输入」：番剧用 ep<id>，普通视频用 BV 号。 */
  function currentInput() {
    if (st.current && st.current.pgc && st.current.epId) return 'ep' + st.current.epId
    return st.current && st.current.bvid ? st.current.bvid : ''
  }

  /** 番剧试看提示（"试看 6:00 / 正片 23:45 · 需要大会员"）；非试看返回空串。 */
  function trialText(data) {
    if (!data || data.trial !== true) return ''
    var full = Number(data.fullDuration) || 0
    return (
      '试看 ' +
      formatTime(data.duration) +
      (full > 0 ? ' / 正片 ' + formatTime(full) : '') +
      (data.trialReason ? ' · ' + data.trialReason : '')
    )
  }
  function isDark() {
    try {
      return !!(doc.body && doc.body.hasAttribute('data-ds-dark-theme'))
    } catch (e) {
      return true
    }
  }
  function fetchJson(url, opts) {
    if (typeof global.fetch !== 'function') return Promise.reject(new Error('fetch 不可用'))
    return global.fetch(url, opts).then(function (res) {
      return res.json()
    })
  }

  // ────────────────────────────── 状态 ──────────────────────────────

  var st = {
    started: false,
    playing: false,
    muted: false,
    volume: num(d.volume, 0.8, 0, 1),
    source: d.source === 'ranking' ? 'ranking' : 'popular',
    // 列表页「番剧」来源：mode=follow 正在追 / update 最近更新 / index 索引。
    pgcMode: 'index',
    pgcFollowType: 1, // 1 番剧 / 2 影视
    pgcSeasonType: 1, // 1 番剧 / 2 电影 / 3 纪录片 / 4 国创 / 5 电视剧
    pgcOrder: 0, // 0 综合 / 1 最多播放 / 2 最近更新 / 3 最高评分
    pgcPage: 1,
    pgcNeedAuth: false,
    pgcHasMore: true,
    // 宅舞区来源排序：totalrank/click/pubdate/dm/stow（对齐 B 站搜索排序），默认 pubdate。
    danceupSort: 'pubdate',
    count: num(d.count, 12, 1, 30),
    carousel: false,
    // 单曲循环：两种模式都支持；轮播开启时轮播优先（放完切下一支）。
    loop: true,
    focusOff: false,
    veil: num(d.veil, 0.3, 0, 0.92),
    veilLight: num(d.veillight, 0.3, 0, 0.92),
    surface: 0.5,
    fit: 'width',
    preserveBg: true,
    rate: 1,
    expanded: false,
    clear: false,
    progressDragging: false,
    seekTarget: null,
    pendingSeek: null,
    resume: true,
    duration: 0,
    srcRel: '',
    srcAbs: '',
    srcFallback: false,
    launcher: null,
    panelPos: null,
    // 面板标签页：play | queue | account | download | settings
    tab: 'play',
    // 下载保存目录（面板里自己设的，持久化）。空 = 用宿主的默认目录。
    downloadDir: '',
    // 每次下载都询问保存位置（默认开，与旧行为一致）：勾上就用系统「另存为」，
    // 不勾就用上面记住的目录直接落盘（Web / Linux 无头环境靠这条）。
    downloadAsk: true,
    queue: [],
    index: -1,
    current: null,
    busy: false,
    queueBusy: false,
    error: '',
    failStreak: 0,
    loggedIn: false,
    account: null,
    authBusy: false,
    authReady: false,
    qr: null,
    // 用户是否手动点过来源按钮。未手动选过时：已登录默认「首页推荐」，未登录回落「热门」。
    sourcePicked: false,
    // 登录后高清（1080p+）走 DASH+MSE。hd=用户想不想用；hdEffective=当前是否真在走 MSE。
    hd: false,
    hdEffective: false,
    hdFallback: '',
    // MSE 诊断：最近一次状态/回退原因（落盘到 state，排障用）。
    hdDiag: null,
    hdQuality: 80, // 请求 qn.cn（1080P ~ 116）
    dashVideoIndex: 0,
    dashAudioIndex: 0,
    // 当前视频去重后的清晰度列表（每个高度一条，已优选编码）。
    hdQualities: [],
    // 当前分P（1-based）与该视频的分P列表（无分P时 pages=[]）。
    pid: 1,
    pages: [],
    // 番剧试看：trial=平台只给了试看片段（UI 必须明确标注），fullDuration=正片总长（秒）。
    trial: false,
    fullDuration: 0,
    // 纯氛围静音墙纸模式：静音铺满、无感后台播放（音量相关按钮不顶格）。
    wallpaper: false,
    // 弹幕开关：在视频画面下方渲染一个滚动浮层（不影响播放，任何失败自动隐藏）。
    dm: false,
    // 弹幕外观（都持久化）：字号百分比/不透明度/速度倍率/显示区域（占画面高度比例）。
    dmSize: 100,
    dmOpacity: 80,
    dmSpeed: 100,
    dmArea: 100,
    // 静音墙纸开启前的原始状态（关闭时还原，避免单向）。
    wallpaperSaved: null,
    // 检查更新：最近一次结果（不持久化）。
    updateBusy: false,
    updateInfo: null,
  }

  // DOM
  var layer = null
  var video = null
  var veilEl = null
  // 弹幕：canvas 浮层（在 video 之上、蒙版之下），随 currentTime 滚动。
  var dmCanvas = null
  var dmCtx = null
  var dmList = null
  var dmIndex = 0
  var dmActive = []
  var dmRaf = null
  var dmLaneSeed = 0
  var dmLastTime = 0
  var dmLastFrame = 0
  var panel = null
  var launch = null
  var titleEl = null
  var metaEl = null
  var nowLabelEl = null
  var statusEl = null
  var listEl = null
  var inputEl = null
  var playBtn = null
  var prevBtn = null
  var nextBtn = null
  var muteBtn = null
  var volRange = null
  var carouselBtn = null
  var loopBtn = null
  // 循环回开头后，等 seek 落地再 play（MSE 里 play 太早会被拒）。
  var seekPlayPending = false
  // 结束处理幂等标志 + 结尾看门狗（MSE 不一定派发 ended）。
  var endHandled = false
  var endWatchTimer = null
  var focusBtn = null
  var wallpaperBtn = null
  var dmBtn = null
  var dmSizeRange = null
  var dmSizeVal = null
  var dmOpacityRange = null
  var dmOpacityVal = null
  var dmAreaRange = null
  var dmAreaVal = null
  var dmSpeedBtns = []
  var githubBtn = null
  var updateBtn = null
  var updateStatusEl = null
  var surfaceRange = null
  var surfaceVal = null
  var veilRange = null
  var veilVal = null
  var srcPopular = null
  var srcRanking = null
  var srcDanceUp = null
  var srcDanceUpSort = null
  var fitBtn = null
  var bgBtn = null
  var miniPlayBtn = null
  var clearBtn = null
  var settingsClearBtn = null
  var miniFocusBtn = null
  var rateVal = null
  var rateButtons = []
  var progressRange = null
  var progressPlayed = null // 已播放填充层(0→当前进度;背后的缓存数据已被配额回收,纯视觉)
  var progressBuffered = null // 进度条里的「缓冲进度」分层（分段渲染 buffered 区间，空洞一眼可见）
  var progressThumb = null // 自绘滑块圆点（原生 thumb 在部分内核里垂直锚定不可控，自绘保对齐）
  var progressTime = null
  var pageWrap = null
  // 番剧的预告/花絮/PV（season.section）单独一行，不混进正片「第N话」选集。
  var sectionWrap = null
  var lastPlaybackPersist = 0
  var accountEl = null
  var qrOverlay = null
  var panelSetTab = null
  var srcFeed = null
  var srcPgc = null
  // 番剧来源下的模式/分类/排序/换一批控件（只在 source=pgc 时显示）
  var pgcBar = null
  var pgcBarSig = ''
  var qrPollTimer = null
  var qrPollTries = 0
  var dlBtn = null
  // 「仅音频」按钮（m4a，不画视频轨）
  var dlAudioBtn = null
  var dlStatusEl = null
  var dlDirEl = null
  var dlDir = ''
  // 宿主会不会弹系统「另存为」：Linux / Web 无头 / DSH_BILI_NO_DIALOG=1 时不会，
  // 文案不能写死成「请在弹出的窗口选择保存位置」。
  var dlDialog = true
  // 保存位置控件：标签 + 输入框 + 「每次询问」复选框 + 选择/保存 + 目录树
  var dlAskInput = null
  var dlDirInput = null
  var dlDirPickBtn = null
  var dlDirSaveBtn = null
  var dlTreeEl = null
  var dlDirHintEl = null
  // 目录树浏览状态（只在内存里，不落盘）
  var dlTreeOpen = false
  var dlTreeLoading = false
  var dlTreePath = ''
  var dlTreeParent = null
  var dlTreeRoots = []
  var dlTreeDirs = []
  var dlTreeError = ''
  var dlTreeTruncated = false
  var dlTaskId = null
  var dlTimer = null
  // ffmpeg（高清下载自动合轨）：状态行 + 一键下载按钮
  var ffmpegBtn = null
  var ffmpegStatusEl = null
  var ffmpegPollTimer = null
  var ffmpegInfo = null
  // 上一次轮询的 {时间, 已下载字节}，用来估算下载速度。
  var dlPrev = { at: 0, received: 0 }
  // 最近一次真实增长算出的速度：字节不再增长时沿用，避免速度在状态行里一闪就没。
  var dlSpeed = 0
  // 当前阶段（queued/muxing）的进入时间，用来显示「已等待 N 秒」——真卡住时能和 UI 冻结区分开。
  var dlStageStatus = ''
  var dlStageAt = 0
  // 下载中/合轨中的轮询间隔（ms）：下载很快时 1s 一拉几乎看不到进度，轮询要更密。
  var DL_POLL_MS = 350
  var DL_MUX_POLL_MS = 700
  // 登录后高清：MSE 播放器句柄 + 面板里的画质控件（隐藏时可能为 null）。
  var dashPlayer = null
  var hdBtn = null
  var hdStateEl = null
  var qualityWrap = null
  var qualityButtons = []
  // 高清播放时后台预热 720p 单文件（隐藏 <video>）：长视频 moov 可达 9MB，
  // 不预热的话「切回 720p」要等 moov 下完（数秒）。预热后切回可命中缓存，几乎是瞬间。
  var warmEl = null
  var warmTimer = null
  // PGC 单文件/试看：dsh-app 转发层下 <video> 拿不到 seekable（Content-Length 被吞），
  // 用户拖动时按需把整段下载成 Blob 再跳（Blob 本地可 seek）。仅对番剧单文件启用。
  var pgcBlobUrl = ''
  var pgcBlobBusy = false
  var pgcBlobPromise = null
  var pgcBlobWanted = null
  var pgcBlobPct = 0
  var pgcBlobCtrl = null
  // 单文件加载时，先显示「缓冲中…」，等真正 loadeddata 再显示「正在播放」。
  var playingPending = false

  // ────────────────────────────── 界面表面半透明 ──────────────────────────────

  /**
   * 开关界面表面的半透明（写内联 !important）。
   *
   * **必须写到 <body>，不能只写 <html>。** 内核主题（dsh-client-ui-theme）把整套
   * 别名色 `--dsw-alias-*` 定义在 `body` / `body[data-ds-dark-theme]` 上；自定义属性
   * 有"就近定义"语义——body 自己声明了值，就不会继承 html 上的。所以只往 html 写
   * 内联变量是**无效的**：视频会被 body 的不透明底色盖住。
   *
   * 早先我们只写 html，于是必须靠 dsh-video-skin 用 `html[data-dsvs] body{--dsw-...}`
   * 帮忙把 body 的值改透明才看得见——禁用 video-skin 就黑屏没画面，正是这个原因。
   * 现在 html 和 body 都写内联 !important（内联 !important 高于任何样式表 !important），
   * 因此 **完全不依赖 dsh-video-skin**；两者同时开启时以我们的值为准。
   *
   * @param {boolean} on 是否开启
   */
  function applySurface(on) {
    var html = doc.documentElement
    var body = doc.body
    var targets = []
    if (html && html.style) targets.push(html)
    if (body && body.style) targets.push(body)
    if (targets.length === 0) return
    var setVar = function (name, value) {
      for (var i = 0; i < targets.length; i += 1) {
        try {
          if (value === null) targets[i].style.removeProperty(name)
          else targets[i].style.setProperty(name, value, 'important')
        } catch (e) {
          /* ignore */
        }
      }
    }
    if (!on) {
      setVar('--dsw-alias-bg-base', null)
      setVar('--dsw-specific-sidebar-fill', null)
      try {
        if (body && body.style) body.style.removeProperty('background-color')
      } catch (e) {
        /* ignore */
      }
      try {
        if (html && html.style) html.style.removeProperty('background-color')
      } catch (e) {
        /* ignore */
      }
      if (html) html.removeAttribute('data-dsbili')
      return
    }
    var base = clamp01(st.surface)
    var side = clamp01(base + 0.06)
    var baseValue
    var sideValue
    if (isDark()) {
      baseValue = 'rgba(21,21,23,' + base + ')'
      sideValue = 'rgba(27,27,28,' + side + ')'
    } else {
      var light = clamp01(base + 0.4)
      baseValue = 'rgba(255,255,255,' + light + ')'
      sideValue = 'rgba(249,250,251,' + clamp01(light + 0.06) + ')'
    }
    setVar('--dsw-alias-bg-base', baseValue)
    setVar('--dsw-specific-sidebar-fill', sideValue)
    try {
      if (body && body.style) body.style.setProperty('background-color', 'transparent', 'important')
    } catch (e) {
      /* ignore */
    }
    if (html) html.setAttribute('data-dsbili', 'on')
  }

  /** 把"完整/铺满"写进视频元素的 data-fit。 */
  function applyFit() {
    if (video !== null) video.setAttribute('data-fit', st.fit === 'cover' ? 'cover' : 'width')
    // 显示方式改变会改变视频显示区，弹幕画布要跟着重新贴合。
    if (st.dm) global.setTimeout(dmResize, 60)
  }

  /**
   * 背景层留空区：保留其他插件/主题背景（透明）还是纯黑。
   * 保留时同时把 html 画布色设成主题底色，避免视频下方闪出浏览器默认白底。
   */
  function applyBgMode() {
    var preserve = st.preserveBg === true
    if (layer !== null) layer.setAttribute('data-bg', preserve ? 'preserve' : 'blank')
    var html = doc.documentElement
    if (html && html.style) {
      try {
        if (preserve) html.style.setProperty('background-color', isDark() ? '#0e1116' : '#eef1f5', 'important')
        else html.style.removeProperty('background-color')
      } catch (e) {
        /* ignore */
      }
    }
  }

  /** 把蒙版透明度写到 CSS 变量（亮/暗各一份）。 */
  function applyVeil() {
    var root = doc.documentElement
    if (!root || !root.style) return
    try {
      root.style.setProperty('--dsbili-veil', String(st.veil))
      root.style.setProperty('--dsbili-veil-light', String(st.veilLight))
    } catch (e) {
      /* ignore */
    }
  }

  // ────────────────────────────── 背景层 ──────────────────────────────

  function ensureLayer() {
    if (layer !== null) return layer
    if (!doc.body) return null
    layer = el('div')
    layer.id = 'dsbili-backdrop'
    layer.setAttribute('aria-hidden', 'true')

    video = doc.createElement('video')
    video.id = 'dsbili-video'
    video.playsInline = true
    video.autoplay = false
    video.preload = 'auto'
    video.loop = true
    video.muted = true
    video.setAttribute('playsinline', '')
    video.setAttribute('muted', '')
    video.setAttribute('aria-hidden', 'true')
    video.setAttribute('data-fit', st.fit === 'cover' ? 'cover' : 'width')
    // 音量必须显式从持久化状态写回：<video> 默认 volume=1，不写就会「重启后变最大音量」。
    try {
      video.volume = clamp01(st.volume)
    } catch (e) {
      /* ignore */
    }

    veilEl = el('div')
    veilEl.id = 'dsbili-veil'
    dmCanvas = el('canvas')
    dmCanvas.id = 'dsbili-danmaku'
    dmCanvas.setAttribute('aria-hidden', 'true')
    try {
      dmCtx = (dmCanvas.getContext && dmCanvas.getContext('2d')) || null
    } catch (e) {
      dmCtx = null
    }

    layer.appendChild(video)
    layer.appendChild(dmCanvas)
    layer.appendChild(veilEl)
    // append 到 body 末尾：同层负 z-index 中"后到者在上"，所以盖住装饰性循环背景。
    doc.body.appendChild(layer)

    video.addEventListener('loadeddata', function () {
      video.setAttribute('data-shown', '1')
      switchingSrc = false
      // 视频真正出画面后才知道实际显示高度，重贴弹幕画布（字号按画面比例）。
      if (st.dm) dmResize()
      applyPendingSeek()
      if (playingPending) {
        playingPending = false
        setStatus('正在播放', 'ok')
      }
      // 单文件已经真正出画面：预热元素可以回收了（释放解码器/内存）。
      if (warmEl !== null) {
        global.setTimeout(stopWarmSingleFile, 1200)
      }
    })
    video.addEventListener('canplay', applyPendingSeek)
    video.addEventListener('error', function () {
      if (!video.error) return
      // 切换高清/清晰度/回退过程中位 src 的过渡态：忽略，别误判成“播放源出错”。
      if (switchingSrc) return
      // MSE 播放中出错：直接降级 720p 单文件，绝不白屏。
      if (st.hdEffective || dashPlayer !== null || video.getAttribute('data-mse') === '1') {
        degradeTo720p('MSE 播放出错（code ' + video.error.code + '）')
        return
      }
      // 直连本机 HTTP 失败（跨源/端口不可达/PNA 被拦）时，回退到同源代理地址再试一次。
      if (!st.srcFallback && st.srcAbs !== '' && typeof video.src === 'string' && video.src.indexOf(st.srcAbs) !== -1) {
        st.srcFallback = true
        setStatus('直连播放失败，改用代理重试', '')
        try {
          // 保住当前位置：换 src 会中断加载，先记住此刻进度，等 loadeddata 后由
          // applyPendingSeek 落回去（代理可能不可 seek，届时最多回 0，也不至于静默丢位）。
          if (isFinite(video.currentTime) && video.currentTime > 0) st.pendingSeek = video.currentTime
          video.src = st.srcRel
          // 不能发射后不管：之前 fire-and-forget 的 play() 在换 src 的 load 竞争里会被
          // AbortError 静默吞掉，元素停在暂停态，之后点「播放」也总在竞争里失败。
          // 走 tryPlay 的完整 settle 流程（含自动播放策略的静音重试）。
          playingPending = true
          tryPlay(!st.muted)
        } catch (e) {
          /* ignore */
        }
        return
      }
      onVideoError('播放源出错（' + video.error.code + '）')
    })
    video.addEventListener('ended', onEnded)
    video.addEventListener('seeked', function () {
      updateProgressUi()
    })
    video.addEventListener('loadedmetadata', onLoadedMetadata)
    video.addEventListener('timeupdate', onTimeUpdate)
    video.addEventListener('pause', function () {
      persist()
    })
    return layer
  }

  /** 把"续播"暂存的位置落到 video 上（元数据/数据就绪时各试一次）。 */
  function applyPendingSeek() {
    if (st.pendingSeek === null || video === null) return
    var target = st.pendingSeek
    // MSE 模式：交给播放器按两轨对称 seek（未就绪时它自己排队）。
    if (st.hdEffective && dashPlayer !== null) {
      st.pendingSeek = null
      dashPlayer.seek(target)
      return
    }
    try {
      // 旧 MSE 元素正在被销毁/重建（src 还是 blob:）： destroyDash 的 endOfStream 会让
      // 这个将死的元素再触发 loadeddata/canplay，绝不能把续播位置灌进去并清掉
      // pendingSeek——否则切清晰度/换轨后 MSE ready 时拿不到目标，表现成「从头播」。
      if (typeof video.src === 'string' && video.src.indexOf('blob:') === 0) return
    } catch (e) {
      /* ignore */
    }
    try {
      var dur = isFinite(video.duration) && video.duration > 0 ? video.duration : st.duration
      if (dur <= 0) return
      video.currentTime = Math.max(0, Math.min(target, dur))
      st.pendingSeek = null
    } catch (e) {
      /* 还没就绪，留给下一个事件再试 */
    }
  }

  /** 元数据就绪：刷新进度条上限，并应用"续播"暂存的跳转位置。 */
  function onLoadedMetadata() {
    updateProgressUi()
    applyPendingSeek()
  }

  /** 播放中：更新进度条；每 5 秒落一次进度，保证重启能接着播。 */
  function onTimeUpdate() {
    if (st.progressDragging) return
    updateProgressUi()
    var now = Date.now()
    if (now - lastPlaybackPersist > 5000) {
      lastPlaybackPersist = now
      persist()
    }
  }

  /** 两个已排序 buffered 区间数组的交集：MSE 双轨下只有交集才是「真正能播」的缓冲。 */
  function intersectRanges(a, b) {
    var out = []
    for (var i = 0; i < a.length; i += 1) {
      for (var j = 0; j < b.length; j += 1) {
        var s = a[i][0] > b[j][0] ? a[i][0] : b[j][0]
        var e = a[i][1] < b[j][1] ? a[i][1] : b[j][1]
        if (e - s > 0.1) out.push([s, e])
      }
    }
    out.sort(function (x, y) {
      return x[0] - y[0]
    })
    return out
  }

  /**
   * 当前「可播放」的缓冲区间（秒）。
   * MSE：video.buffered 是两条 SourceBuffer 的并集，一条轨有洞会被另一条盖住看不出；
   * 这里改用 dash 播放器 diag 里的两轨区间求交集。单文件：直接用 video.buffered。
   */
  function playableBufferedRanges() {
    var ranges = []
    try {
      if (video !== null && video.buffered && video.buffered.length) {
        for (var i = 0; i < video.buffered.length; i += 1) ranges.push([video.buffered.start(i), video.buffered.end(i)])
      }
    } catch (e) {
      return []
    }
    if (st.hdEffective && dashPlayer !== null) {
      var d = null
      try {
        d = dashPlayer.diag()
      } catch (e2) {
        d = null
      }
      if (d && d.video && d.audio && d.video.ranges && d.audio.ranges) {
        ranges = intersectRanges(d.video.ranges, d.audio.ranges)
      }
    }
    return ranges
  }

  /** 把缓冲区间画进进度条底下的缓冲层（一段一个 span，空洞就是空隙）。 */
  function renderBuffered() {
    if (progressBuffered === null) return
    var dur = 0
    try {
      dur = isFinite(video.duration) && video.duration > 0 ? video.duration : 0
    } catch (e) {
      /* ignore */
    }
    if (dur <= 0 && st.duration > 0) dur = st.duration
    progressBuffered.textContent = ''
    if (dur <= 0) {
      progressBuffered.setAttribute('data-has', '0')
      return
    }
    var rs = playableBufferedRanges()
    for (var i = 0; i < rs.length; i += 1) {
      var s = (rs[i][0] / dur) * 100
      var e = Math.min(100, (rs[i][1] / dur) * 100)
      if (e <= s) continue
      var span = doc.createElement('span')
      span.style.left = s + '%'
      span.style.width = e - s + '%'
      progressBuffered.appendChild(span)
    }
    progressBuffered.setAttribute('data-has', rs.length > 0 ? '1' : '0')
  }

  /** 把当前进度/时长写到进度条与时间文字。 */
  function updateProgressUi() {
    if (video === null) return
    var dur = 0
    var cur = 0
    try {
      dur = isFinite(video.duration) && video.duration > 0 ? video.duration : 0
      cur = isFinite(video.currentTime) ? video.currentTime : 0
    } catch (e) {
      /* ignore */
    }
    // 浏览器还没解析出时长时，用播放接口返回的 duration 兜底，保证进度条刻度正确。
    if (dur <= 0 && st.duration > 0) dur = st.duration
    if (progressRange !== null) {
      if (dur > 0) {
        progressRange.max = String(dur)
        progressRange.value = String(Math.min(cur, dur))
      } else {
        progressRange.max = '100'
        progressRange.value = '0'
      }
    }
    if (progressTime !== null) {
      progressTime.textContent = formatTime(cur) + ' / ' + (dur > 0 ? formatTime(dur) : '--:--')
    }
    // 自绘圆点：位置 = 当前进度百分比，transform 居中——不依赖原生 thumb 的垂直锚定。
    if (progressThumb !== null) {
      if (dur > 0) {
        var pct = Math.max(0, Math.min(100, (cur / dur) * 100))
        // 保留两位小数即可:避免超长小数造成合成层奇怪的亚像素栅格化
        progressThumb.style.left = Math.round(pct * 100) / 100 + '%'
        progressThumb.setAttribute('data-has', '1')
      } else {
        progressThumb.setAttribute('data-has', '0')
      }
    }
    // 已播放填充:0→当前进度。注意背后的缓存数据确实已被回收(evictBehind),
    // 这一层是纯视觉,让进度条读起来是「蓝=已播 / 浅灰=已缓冲 / 深=未缓冲」。
    if (progressPlayed !== null) {
      if (dur > 0) {
        progressPlayed.style.width = Math.max(0, Math.min(100, (cur / dur) * 100)) + '%'
        progressPlayed.setAttribute('data-has', '1')
      } else {
        progressPlayed.style.width = '0'
        progressPlayed.setAttribute('data-has', '0')
      }
    }
    renderBuffered()
  }

  function showLayer() {
    if (layer === null) ensureLayer()
    if (layer === null) return
    // 从专注隐藏态进入显示(点播放/恢复显示等):专注状态必须一并退出——
    // 否则画面已显示、胶囊「专」还亮着、重启后又把画面藏回去,三处互相打架。
    // 退出专注收敛在这一处,所有 showLayer 调用方(播放/切视频/专注按钮)行为一致。
    var wasFocus = st.focusOff === true
    if (wasFocus) st.focusOff = false
    layer.setAttribute('data-idle', '0')
    applySurface(true)
    applyBgMode()
    applyVeil()
    st.started = true
    if (wasFocus) {
      syncButtons()
      persist()
    }
  }

  function hideLayer() {
    if (video !== null) {
      try {
        video.pause()
      } catch (e) {
        /* ignore */
      }
    }
    if (layer !== null) layer.setAttribute('data-idle', '1')
    st.playing = false
    applySurface(false)
    syncButtons()
  }

  // ────────────────────────────── 播放逻辑 ──────────────────────────────

  function tryPlay(withAudio) {
    if (video === null) return
    var want = withAudio === true
    video.muted = !want
    // 每次起播都对齐持久化音量（避免浏览器默认 volume=1，重启后突然最大声）。
    try {
      video.volume = clamp01(st.volume)
    } catch (e) {
      /* ignore */
    }
    var played
    try {
      played = video.play()
    } catch (e) {
      onVideoError('调用播放失败：' + (e && e.message ? e.message : e))
      return
    }
    var settle = function (ok, err) {
      if (ok) {
        st.playing = true
        st.muted = !want
        syncButtons()
        return
      }
      var name = err && err.name ? String(err.name) : ''
      // 只有「浏览器自动播放策略」拦截（NotAllowedError）才该退回静音。
      // 其余（NotSupportedError / AbortError 等）多半是「源还没就绪 / 刚被替换」，
      // 绝不能因此把用户静音——那正是之前「切高清后莫名静音」的原因。
      if (name !== '' && name !== 'NotAllowedError') {
        st.playing = false
        syncButtons()
        return
      }
      if (want) {
        // 自动播放被浏览器拦下：退回静音再试。
        st.muted = true
        video.muted = true
        var retry
        try {
          retry = video.play()
        } catch (e) {
          onVideoError('静音播放也被拒绝')
          return
        }
        if (retry && typeof retry.then === 'function') {
          retry.then(
            function () {
              st.playing = true
              st.muted = true
              syncButtons()
              setStatus('浏览器拦下了声音，已静音播放（点🔊开启）', '')
            },
            function () {
              onVideoError('播放被拒绝（可能是自动播放策略）')
            },
          )
        } else {
          st.playing = true
          st.muted = true
          syncButtons()
        }
      } else {
        onVideoError('播放被拒绝')
      }
    }
    if (played && typeof played.then === 'function') played.then(function () { settle(true) }, function (err) { settle(false, err) })
    else settle(true)
  }

  // ────────────────────────────── 登录后高清（MSE）──────────────────────────────

  /** 相对媒体路径拼成"直连本机 HTTP"的绝对地址；拿不到 mediaBase 就用同源代理相对路径。 */
  function trackAbs(rel, absBase) {
    if (!rel) return ''
    if (absBase && rel.charAt(0) === '/') return absBase + rel
    return rel
  }

  /**
   * 直连 mediaBase 是否值得尝试。桌面端（dsh-app:// 页面）**永远不值得**：DSH 的
   * Host/Origin 围栏（dsh-client-connection isTrustedApiRequest）要求请求的 Origin
   * 必须是本监听器的 http(s) 同源、且 Sec-Fetch-Site 不得为 cross-site——dsh-app
   * 页面发出的直连子资源请求两者都不满足，预检直接 403（加 PNA 响应头也无效，
   * 围栏在路由 auth 之前）。只有用浏览器以 http(s) 打开 GUI（带 dsh-auth Cookie）
   * 时直连才有意义。
   */
  function directBase(data) {
    var proto = ''
    try {
      proto = String(global.location && global.location.protocol)
    } catch (e) {
      /* ignore */
    }
    if (proto.indexOf('http') !== 0) return ''
    return typeof data === 'object' && data !== null && typeof data.mediaBase === 'string' ? data.mediaBase : ''
  }

  // 切换高清/清晰度时，video.src 会被改动；这期间的 error 事件是过渡态噪声，忽略掉。
  var switchingSrc = false

  /** 取当前视频的单文件播放地址（优先直连 mediaBase）。 */
  function singleFileUrl() {
    if (st.srcAbs) return st.srcAbs
    return st.srcRel || ''
  }

  /**
   * 高清播放时后台预热 720p 单文件：用隐藏 <video> preload=auto 拉一次（主要是 moov）。
   * 配合 /media 的短时缓存，用户「关高清」切回 720p 时可直接命中缓存，不用再等几秒。
   */
  function warmSingleFile() {
    var url = singleFileUrl()
    if (!url) return
    if (warmEl === null) {
      if (typeof doc.createElement !== 'function') return
      warmEl = doc.createElement('video')
      warmEl.muted = true
      warmEl.preload = 'auto'
      warmEl.setAttribute('playsinline', '')
      warmEl.setAttribute('aria-hidden', 'true')
      try {
        warmEl.style.cssText =
          'position:absolute;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none'
      } catch (e) {
        /* ignore */
      }
      try {
        if (layer !== null) layer.appendChild(warmEl)
      } catch (e) {
        /* ignore */
      }
    }
    try {
      if (warmEl.getAttribute('data-src') !== url) {
        warmEl.setAttribute('data-src', url)
        warmEl.src = url
        warmEl.load && warmEl.load()
      }
    } catch (e) {
      /* ignore */
    }
  }

  /** 停掉/回收预热元素（新视频、切回完成、关掉高清后）。 */
  function stopWarmSingleFile() {
    if (warmTimer !== null) {
      try {
        global.clearTimeout(warmTimer)
      } catch (e) {
        /* ignore */
      }
      warmTimer = null
    }
    if (warmEl === null) return
    try {
      warmEl.removeAttribute('data-src')
      warmEl.removeAttribute('src')
      warmEl.load && warmEl.load()
    } catch (e) {
      /* ignore */
    }
    try {
      if (warmEl.parentNode) warmEl.parentNode.removeChild(warmEl)
    } catch (e) {
      /* ignore */
    }
    warmEl = null
  }

  /** 回收「按需/预取的番剧单文件 Blob」（换视频/关闭时释放内存并中止后台下载）。 */
  function revokePgcBlob() {
    if (pgcBlobCtrl) {
      try {
        pgcBlobCtrl.abort()
      } catch (e) {
        /* ignore */
      }
      pgcBlobCtrl = null
    }
    pgcBlobPromise = null
    pgcBlobWanted = null
    pgcBlobPct = 0
    pgcBlobBusy = false
    if (pgcBlobUrl) {
      try {
        if (global.URL && typeof global.URL.revokeObjectURL === 'function') global.URL.revokeObjectURL(pgcBlobUrl)
      } catch (e) {
        /* ignore */
      }
      pgcBlobUrl = ''
    }
  }

  function pgcBlobStatusText() {
    return pgcBlobPct > 0
      ? '片段缓存中 ' + pgcBlobPct + '%…（完成后自动跳转）'
      : '正在缓存片段，完成后会自动跳转…'
  }

  /** 把已缓存好的 Blob 换成视频源，并跳到目标时间（播放状态保持）。 */
  function activatePgcBlob(url, target) {
    if (video === null || !st.current) return
    var want = Number(target)
    if (!isFinite(want)) want = 0
    var wasPlaying = st.playing === true
    var done = false
    var apply = function () {
      if (done) return
      done = true
      try {
        video.removeEventListener('loadedmetadata', apply)
      } catch (e) {
        /* ignore */
      }
      try {
        var dur = isFinite(video.duration) && video.duration > 0 ? video.duration : st.duration
        video.currentTime = Math.max(0, Math.min(want, dur || want))
      } catch (e) {
        /* ignore */
      }
      switchingSrc = false
      if (wasPlaying) tryPlay(!st.muted)
      setStatus('片段已缓存到本地，可以拖动', 'ok')
      updateProgressUi()
    }
    switchingSrc = true
    try {
      video.addEventListener('loadedmetadata', apply)
      video.src = url
      video.load && video.load()
    } catch (e) {
      apply()
    }
    global.setTimeout(apply, 1500) // 兜底：个别内核不派发 loadedmetadata
  }

  /**
   * 把当前番剧单文件整段 fetch 成 Blob（带进度，单例）。试看集会在后台预取，
   * 用户拖动时若已缓存好就秒跳；没缓存好则显示百分比，完成后自动跳到目标。
   */
  function fetchPgcBlob() {
    if (pgcBlobUrl) return Promise.resolve(pgcBlobUrl)
    if (pgcBlobPromise) return pgcBlobPromise
    if (!st.current || st.current.pgc !== true || !st.srcRel) return Promise.resolve('')
    if (typeof global.fetch !== 'function' || typeof global.Blob !== 'function') return Promise.resolve('')
    if (!global.URL || typeof global.URL.createObjectURL !== 'function') return Promise.resolve('')
    var src = st.srcRel
    var ctrl = null
    try {
      if (typeof global.AbortController === 'function') ctrl = new global.AbortController()
    } catch (e) {
      ctrl = null
    }
    pgcBlobCtrl = ctrl
    pgcBlobBusy = true
    pgcBlobPct = 0
    var opts = { cache: 'no-store' }
    if (ctrl) opts.signal = ctrl.signal
    var totalBytes = 0
    var doneBytes = 0
    function progress(n) {
      doneBytes += n
      if (totalBytes > 0) {
        var pct = Math.min(99, Math.round((doneBytes * 100) / totalBytes))
        if (pct !== pgcBlobPct) {
          pgcBlobPct = pct
          // 只有用户已经在等拖动时才刷状态；后台预取不打扰正在播放的画面。
          if (pgcBlobWanted !== null) setStatus(pgcBlobStatusText(), '')
        }
      }
    }
    function finalize(chunks) {
      if (!st.current || !st.current.pgc || st.srcRel !== src) return ''
      var blobUrl = global.URL.createObjectURL(new global.Blob(chunks, { type: 'video/mp4' }))
      if (pgcBlobUrl) {
        try {
          global.URL.revokeObjectURL(pgcBlobUrl)
        } catch (e) {
          /* ignore */
        }
      }
      pgcBlobUrl = blobUrl
      pgcBlobPct = 100
      pgcBlobBusy = false
      return blobUrl
    }
    function readBody(res) {
      if (!res.body || typeof res.body.getReader !== 'function') {
        return res.arrayBuffer().then(function (buf) {
          var all = new Uint8Array(buf)
          progress(all.length)
          return all
        })
      }
      var reader = res.body.getReader()
      var chunks = []
      var got = 0
      function step() {
        return reader.read().then(function (r) {
          if (r.done) {
            var out = new Uint8Array(got)
            var off = 0
            for (var i = 0; i < chunks.length; i += 1) {
              out.set(chunks[i], off)
              off += chunks[i].length
            }
            return out
          }
          chunks.push(r.value)
          got += r.value.length
          progress(r.value.length)
          return step()
        })
      }
      return step()
    }
    function rangeUrl(start, end) {
      return src + (src.indexOf('?') >= 0 ? '&' : '?') + '_br=' + start + '-' + end
    }
    function probeTotal() {
      return global.fetch(rangeUrl(0, 0), opts).then(function (res) {
        var total = 0
        try {
          var cr = res && res.headers && res.headers.get ? res.headers.get('content-range') : ''
          var m = /\/(\d+)\s*$/.exec(String(cr || ''))
          if (m) total = Number(m[1]) || 0
        } catch (e) {
          total = 0
        }
        try {
          if (res && res.body && res.body.cancel) res.body.cancel()
        } catch (e) {
          /* ignore */
        }
        if (!res || !res.ok) throw new Error('http ' + (res && res.status))
        return total
      })
    }
    function fetchSequential() {
      return global.fetch(src, opts).then(function (res) {
        if (!res || !res.ok) throw new Error('http ' + (res && res.status))
        if (!totalBytes) {
          try {
            totalBytes = Number(res.headers && res.headers.get && res.headers.get('content-length')) || 0
          } catch (e) {
            totalBytes = 0
          }
        }
        return readBody(res).then(function (u8) {
          return finalize([u8])
        })
      })
    }
    function fetchParallel(total) {
      // 单连接常被 B 站 CDN 限速（实测 ~1MB/s）；拆 4 段并发可把 6 分钟试看的
      // 44MB 从 ~43s 压到 ~9s。每段用 `_br` 查询参数（宿主已支持）绕开 Range 头被吞。
      var PARTS = 4
      var per = Math.ceil(total / PARTS)
      var parts = []
      var jobs = []
      for (var i = 0; i < PARTS; i += 1) {
        ;(function (idx) {
          var start = idx * per
          var end = Math.min(total - 1, (idx + 1) * per - 1)
          if (start > end) return
          jobs.push(
            global.fetch(rangeUrl(start, end), opts).then(function (res) {
              if (!res || res.status !== 206) {
                try {
                  if (res && res.body && res.body.cancel) res.body.cancel()
                } catch (e) {
                  /* ignore */
                }
                throw new Error('range http ' + (res && res.status))
              }
              return readBody(res).then(function (u8) {
                parts[idx] = u8
              })
            }),
          )
        })(i)
      }
      return Promise.all(jobs).then(function () {
        return finalize(parts.filter(Boolean))
      })
    }
    pgcBlobPromise = probeTotal()
      .then(function (total) {
        totalBytes = total
        if (total > 0) return fetchParallel(total)
        return fetchSequential()
      })
      .catch(function (e) {
        if (e && e.name === 'AbortError') throw e
        // 探针/并发失败（旧宿主不支持 _br、CDN 拒绝某段等）：退回单条整段下载。
        totalBytes = 0
        doneBytes = 0
        pgcBlobPct = 0
        return fetchSequential()
      })
      .then(function (url) {
        pgcBlobPromise = null
        pgcBlobCtrl = null
        var want = pgcBlobWanted
        pgcBlobWanted = null
        if (url && want !== null) activatePgcBlob(url, want)
        return url
      })
      .catch(function (e) {
        pgcBlobPromise = null
        pgcBlobCtrl = null
        pgcBlobBusy = false
        pgcBlobWanted = null
        if (e && e.name === 'AbortError') return ''
        setStatus('片段下载失败，仍不能拖动：' + (e && e.message ? e.message : e), 'error')
        throw e
      })
    return pgcBlobPromise
  }

  /**
   * 番剧单文件/试看在 dsh-app 下不可靠 seek：拖动时用 Blob（已缓存则秒跳，
   * 未缓存则后台下载完自动跳到目标）。返回 false 表示无法处理。
   */
  function seekViaBlob(target) {
    if (!st.current || st.current.pgc !== true) return false
    if (video === null) return false
    var want = Number(target)
    if (!isFinite(want)) want = 0
    if (pgcBlobUrl) {
      // 已缓存但当前还在播代理源：先换成本地 Blob 再跳。
      if (String(video.src || '') !== pgcBlobUrl) {
        activatePgcBlob(pgcBlobUrl, want)
        return true
      }
      try {
        var dur = isFinite(video.duration) && video.duration > 0 ? video.duration : st.duration
        video.currentTime = Math.max(0, Math.min(want, dur || want))
        return true
      } catch (e) {
        return false
      }
    }
    if (pgcBlobPromise) {
      pgcBlobWanted = want
      setStatus(pgcBlobStatusText(), '')
      return true
    }
    pgcBlobWanted = want
    setStatus('这个源不能直接拖动，正在缓存片段以便跳转…', '')
    fetchPgcBlob().catch(noop)
    return true
  }

  /** 试看单文件在后台预取成 Blob：用户稍后拖动时不必现等整段下载。 */
  function prefetchPgcBlob() {
    if (!st.current || st.current.pgc !== true || st.current.trial !== true) return
    if (st.hdEffective || pgcBlobUrl || pgcBlobPromise) return
    fetchPgcBlob().catch(noop)
  }
  /** 高清稳定播放 2.5s 后再预热（避免和 HD 首屏抢带宽）。 */
  function scheduleWarmSingleFile() {
    if (warmTimer !== null) return
    warmTimer = global.setTimeout(function () {
      warmTimer = null
      if (st.hdEffective && st.hd === true) warmSingleFile()
    }, 2500)
  }

  /** 销毁当前 MSE 播放器（切回单文件 / 换轨 / 清屏时用）。 */
  function destroyDash() {
    if (dashPlayer !== null) {
      try {
        dashPlayer.destroy()
      } catch (e) {
        /* ignore */
      }
      dashPlayer = null
    }
    st.hdEffective = false
    if (video !== null) {
      try {
        video.removeAttribute('data-mse')
      } catch (e) {
        /* ignore */
      }
    }
  }

  /** 编码族排序：H.264 兼容性最好，优先；其次 HEVC；最后 AV1。 */
  function codecRank(codecs) {
    var c = String(codecs || '').toLowerCase()
    if (c.indexOf('avc1') === 0 || c.indexOf('avc3') === 0) return 0
    if (c.indexOf('hvc1') === 0 || c.indexOf('hev1') === 0) return 1
    if (c.indexOf('av01') === 0) return 2
    return 3
  }

  /** 浏览器 MSE 是否支持该 mime+codecs（拿不到 MediaSource.isTypeSupported 时乐观放行）。 */
  function mseSupports(mimeType, codecs) {
    try {
      var m = mimeType || 'video/mp4'
      if (codecs) m += '; codecs="' + codecs + '"'
      var MS = global.MediaSource
      if (MS && typeof MS.isTypeSupported === 'function') return MS.isTypeSupported(m)
      return true
    } catch (e) {
      return false
    }
  }

  /**
   * B 站同一清晰度会返回多条编码（例如 1080P 同时有 avc1 / hvc1 / av01），
   * 直接渲染就是「每个清晰度重复 3 个按钮」。这里按高度去重：每档挑一条
   * **浏览器 MSE 支持、且 H.264 优先**的轨，返回去重后的清晰度列表（按高度降序）。
   */
  function buildQualityList(tracks) {
    if (!tracks || !tracks.length) return []
    var byHeight = {}
    var heights = []
    for (var i = 0; i < tracks.length; i += 1) {
      var t = tracks[i]
      if (!t) continue
      var h = Number(t.height) || 0
      if (!byHeight[h]) {
        byHeight[h] = []
        heights.push(h)
      }
      byHeight[h].push(t)
    }
    var out = []
    for (var k = 0; k < heights.length; k += 1) {
      var cands = byHeight[heights[k]].slice().sort(function (a, b) {
        var ra = codecRank(a.codecs)
        var rb = codecRank(b.codecs)
        if (ra !== rb) return ra - rb
        return (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0)
      })
      var chosen = null
      for (var j = 0; j < cands.length; j += 1) {
        if (mseSupports(cands[j].mimeType, cands[j].codecs)) {
          chosen = cands[j]
          break
        }
      }
      if (!chosen) chosen = cands[0]
      out.push(chosen)
    }
    out.sort(function (a, b) {
      return (Number(b.height) || 0) - (Number(a.height) || 0)
    })
    return out
  }

  /** data.videoTracks 里按 raw index 取轨；若该轨不被支持则回落首个可用清晰度。 */
  function resolveVideoTrack(data) {
    var list = data && Array.isArray(data.videoTracks) ? data.videoTracks : []
    if (!list.length) return null
    var wanted = list[st.dashVideoIndex]
    if (wanted && mseSupports(wanted.mimeType, wanted.codecs)) return wanted
    var qualities = Array.isArray(st.hdQualities) && st.hdQualities.length ? st.hdQualities : buildQualityList(list)
    return qualities[0] || wanted || list[0]
  }

  /** 高清是否希望自动播放（MSE 就绪后再播，避免在源未就绪时 play 被拒 → 误静音）。 */
  var dashWantPlay = false

  /**
   * 从 play 结果的 dash 信息启动 MSE 播放器。
   * @param {object} data play 结果
   * @param {boolean} [autoPlay] 就绪后是否自动播（缺省沿用当前 desired）
   */
  function startDash(data, autoPlay) {
    if (video === null) return
    dashWantPlay = autoPlay !== false
    var lib = global && global.__DSH_BILI_DASH__
    if (!lib || typeof lib.create !== 'function') {
      degradeTo720p('MSE 播放器不可用')
      return
    }
    if (!data || data.hd !== true) {
      degradeTo720p('没有高清分轨')
      return
    }
    var vt = resolveVideoTrack(data)
    var at = data.audioTracks && data.audioTracks[st.dashAudioIndex] ? data.audioTracks[st.dashAudioIndex] : null
    if (!at && data.audioTracks && data.audioTracks.length) at = data.audioTracks[0]
    if (!vt || !vt.media) {
      degradeTo720p('高清分轨缺失')
      return
    }
    // 记住实际使用的 raw index（清晰度按钮据此高亮）。
    if (isFinite(Number(vt.index))) st.dashVideoIndex = Number(vt.index)
    var absBase = directBase(data)
    var vAbs = trackAbs(vt.media, absBase)
    var vRel = vt.media
    var aAbs = at ? trackAbs(at.media, absBase) : ''
    var aRel = at ? at.media : ''
    var tracks = {
      video: { media: vAbs, mediaProxy: vRel, mimeType: vt.mimeType || 'video/mp4', codecs: vt.codecs || '' },
    }
    if (aAbs) {
      tracks.audio = { media: aAbs, mediaProxy: aRel, mimeType: at.mimeType || 'audio/mp4', codecs: at.codecs || '' }
    }
    destroyDash()
    st.hdFallback = ''
    st.hdEffective = false
    switchingSrc = true
    // 初始化阶段诊断：万一卡住/超时，把阶段链落到 state.hdDiag 里方便定位。
    var dashPhaseStart = Date.now()
    var dashPhases = []
    var recordPhase = function (phase) {
      dashPhases.push((dashPhases.length ? '>' : '') + phase + '@' + (Date.now() - dashPhaseStart))
      if (dashPhases.length > 12) dashPhases.shift()
      st.hdDiag = { status: phase, reason: '', phase: dashPhases.join(''), at: Date.now() }
    }
    recordPhase('create')
    st.hdDiag = {
      status: 'create',
      reason: '',
      phase: 'create@0',
      env: { origin: global.location ? String(global.location.origin || '') : '', base: absBase },
      at: Date.now(),
    }
    // MSE 的 blob 源不参与原生 loop：关掉 loop，让 ended 事件由 onEnded 统一处理
    //（非轮播时手动 seek(0) 续播，轮播时切下一支）。
    try {
      video.loop = false
    } catch (e) {
      /* ignore */
    }
    setStatus('高清缓冲中…', '')
    // 记住本次要用的轨,供 onStatus 里写「1080P」文案。
    var usedHeight = Number(vt.height) || 0
    st.dashHeight = usedHeight
    // 前向缓冲按视频长度自适应：短视频不再一口气缓存整片（5 分钟视频旧策略会缓 ~265s/40MB），
    // 长视频仍保留 240s 抗断流；播放点后保留 60s 供回拖/停顿。
    var horizon = 180
    if (Number(st.duration) > 0) {
      horizon = Math.min(240, Math.max(60, Math.round(Number(st.duration) * 0.25)))
    }
    dashPlayer = lib.create({
      video: video,
      duration: st.duration,
      tracks: tracks,
      // 短则 ~60s、长则 240s：在「切清晰度/回拖不重拉」和「别让普通视频缓存太长」之间折中。
      horizon: horizon,
      evictBehind: 60,
      fetchFn: function (url, init) {
        var rel = url === vAbs ? vRel : url === aAbs ? aRel : null
        // dsh-app 转发层可能丢掉请求的 Range 头（丢了就变成整条 m4s 200 全量，代理缓冲
        // 20s 都可能等不到首字节 → MSE 初始化超时）。把范围同时放进 `_br` 查询参数，
        // 宿主 /media 两个都认；这样即使 Range 头被吞，init/分片仍是 206 小段。
        function withRangeQuery(u) {
          var raw = init && init.headers ? init.headers.Range || init.headers.range : ''
          var m = /^bytes=(.+)$/i.exec(String(raw || ''))
          if (!m) return u
          return u + (u.indexOf('?') >= 0 ? '&' : '?') + '_br=' + encodeURIComponent(m[1])
        }
        // 直连 mediaBase 优先；给它一个较短的超时，卡住（CORS/端口不可达但请求挂着）
        // 就 abort 并立刻改走同源相对地址，而不是干等 20s 看门狗。
        function attempt(u) {
          var target = withRangeQuery(u)
          if (typeof global.AbortController !== 'function') return global.fetch(target, init)
          var ctrl
          try {
            ctrl = new global.AbortController()
          } catch (e) {
            return global.fetch(target, init)
          }
          var timer = global.setTimeout(function () {
            try {
              ctrl.abort()
            } catch (e) {
              /* ignore */
            }
          }, 6000)
          var opts = { cache: 'no-store', headers: init && init.headers ? init.headers : undefined, signal: ctrl.signal }
          return global.fetch(target, opts).then(
            function (res) {
              global.clearTimeout(timer)
              return res
            },
            function (err) {
              global.clearTimeout(timer)
              throw err
            },
          )
        }
        return attempt(url).catch(function (err) {
          if (rel) {
            st.hdDiag = { status: 'fetch-fallback-rel', reason: err && err.name ? String(err.name) : '', at: Date.now() }
            return attempt(rel)
          }
          throw err || new Error('dash fetch failed')
        })
      },
      onFallback: function (reason) {
        seekPlayPending = false
        st.hdFallback = reason || 'MSE 回退'
        st.hdDiag = {
          reason: st.hdFallback,
          status: 'fallback',
          phase: dashPhases.join(''),
          env: { origin: global.location ? String(global.location.origin || '') : '', base: absBase },
          at: Date.now(),
        }
        // 立刻落盘，重启/排障时能直接看到卡在哪一阶段。
        persist()
        degradeTo720p(st.hdFallback)
      },
      // 循环播放：seek 回 0 真正落地后再开播（MSE 里 seek 未完成时 play 会被拒）。
      onSeeked: function () {
        if (!seekPlayPending) return
        seekPlayPending = false
        if (st.loop === true) tryPlay(!st.muted)
      },
      onStatus: function (s) {
        if (destroyedFlag()) return
        recordPhase(s)
        if (s === 'ready') {
          st.hdEffective = true
          switchingSrc = false
          try {
            video.setAttribute('data-mse', '1')
            video.playbackRate = st.rate
          } catch (e) {
            /* ignore */
          }
          if (st.pendingSeek !== null && dashPlayer !== null) {
            var target = st.pendingSeek
            st.pendingSeek = null
            dashPlayer.seek(target)
          }
          // 「ready」只表示 init 段已就绪，媒体分片还没到——此时露画面只会是黑屏，
          // 状态写着「高清播放中」却没画面。改成等第一帧真正可显示（readyState>=2 /
          // loadeddata）再显示画面、报「高清播放中」并开播。
          var thisPlayer = dashPlayer
          waitDashFirstFrame(
            function () {
              return dashPlayer === thisPlayer
            },
            usedHeight,
          )
          syncButtons()
          syncQuality()
          persist()
          return
        }
        if (s === 'starting' || s === 'buffering') {
          if (!st.hdFallback) setStatus('高清缓冲中…', '')
        }
      },
    })
    if (dashPlayer && dashPlayer.load) {
      try {
        dashPlayer.load()
      } catch (e) {
        degradeTo720p('MSE 启动失败：' + (e && e.message ? e.message : String(e)))
        return
      }
    }
    // 专注模式：与单文件路径保持一致——只把首帧缓冲好，但整层保持 hidden（data-idle=1），
    // 不把画面亮出来。data-shown 仍由 reveal 设置，用户点「恢复显示」时能立即出画面。
    // 之前这里无条件 showLayer()，会让「高清 + 专注」把画面重新露出来，且重启后专注状态丢失
    //（非高清路径尊重 focusOff，故高清/非高清表现不一致）。
    if (st.focusOff) {
      if (layer !== null) layer.setAttribute('data-idle', '1')
    } else {
      showLayer()
    }
    // 注意：不在这是调用 tryPlay —— 等 MSE ready（见上面的 onStatus('ready')）。
    updateNow()
    syncButtons()
    persist()
  }

  /** onStatus 里判断是否已切走（dashPlayer 已被换成别的实例/销毁）。 */
  function destroyedFlag() {
    return dashPlayer === null
  }

  /**
   * 等 MSE 真正有可显示的第一帧，再显示画面 / 报「高清播放中」/ 开播。
   * 早先 init 一就绪就显示，用户会先看到「高清播放中（1080P）」但画面黑几秒。
   * @param {() => boolean} stillCurrent 判断这次播放器是否仍是当前实例
   * @param {number} height 目标高度
   */
  function waitDashFirstFrame(stillCurrent, height) {
    var revealed = false
    var poll = null
    var tries = 0
    function cleanup() {
      if (poll !== null) {
        try {
          global.clearTimeout(poll)
        } catch (e) {
          /* ignore */
        }
        poll = null
      }
      try {
        if (video) {
          video.removeEventListener('loadeddata', reveal)
          video.removeEventListener('canplay', reveal)
        }
      } catch (e) {
        /* ignore */
      }
    }
    function reveal() {
      if (revealed) return
      if (stillCurrent && !stillCurrent()) {
        cleanup()
        return
      }
      revealed = true
      cleanup()
      // 首帧已可显示：先把 video 标成「可显」（data-shown），让「恢复显示」能立即出画面；
      // 但专注模式下整层保持 hidden（data-idle=1），不自动开播、也不覆写「专注保持中」状态。
      try {
        if (video) video.setAttribute('data-shown', '1')
      } catch (e) {
        /* ignore */
      }
      if (st.focusOff) {
        setStatus('高清专注保持中（点「恢复显示」回来看）', '')
      } else {
        // 番剧试看即使是分轨也必须在状态栏写「试看」，不能只报高清播放中。
        var tv = st.trial ? trialText(st.current) : ''
        if (tv) setStatus(tv + ' · 试看片段高清播放中', '')
        else setStatus('高清播放中（' + (height ? height + 'P' : 'DASH') + '）', 'ok')
        if (dashWantPlay && video && video.paused) tryPlay(!st.muted)
      }
      syncButtons()
      syncQuality()
      persist()
      scheduleWarmSingleFile()
    }
    function tick() {
      poll = null
      tries += 1
      if (stillCurrent && !stillCurrent()) {
        cleanup()
        return
      }
      if (video && video.readyState >= 2) reveal()
      else if (tries > 70) reveal() // 7s 兜底：别永远不出画面
      else poll = global.setTimeout(tick, 100)
    }
    try {
      if (video) {
        video.addEventListener('loadeddata', reveal)
        video.addEventListener('canplay', reveal)
      }
    } catch (e) {
      /* ignore */
    }
    poll = global.setTimeout(tick, 100)
  }

  /** MSE 失败/不可用：销毁并立刻回退 720p 单文件，绝不留白屏。 */
  var degrading = false
  function degradeTo720p(reason) {
    // 可能被 onFallback / video error / 超时看门狗同时触发，只处理第一次。
    if (degrading) return
    degrading = true
    // 回退也要保住当前进度（否则会被观感成“从头播”）。
    var pos = currentPlayPos()
    destroyDash()
    st.hdEffective = false
    st.hdFallback = reason || '已回退 720p'
    // 注意：**不再把 st.hd 置 false**。st.hd 是用户偏好（持久化），
    // 这里只是本视频/本次播放失败。关掉偏好会导致「重启后高清自动丢失」，
    // 所以保留偏好，下个视频/下次启动仍会尝试高清；UI 用「本视频回退 720p」说明当前状态。
    setStatus('高清不可用：' + st.hdFallback + '，已自动切回 720p 单文件（可再点「高清」重试）', 'error')
    syncButtons()
    syncQuality()
    if (st.current && currentInput()) {
      if (pos !== null) st.pendingSeek = pos
      switchingSrc = true
      loadAndPlay(currentInput(), { autoPlay: st.playing === true, hd: false })
    }
    // 把回退原因落盘（state.hdDiag），重启/排障时能直接看到卡在哪一步。
    persist()
    resetDegrading()
  }
  /** 回退是异步重载，给一个小延迟再允许下一次回退，避免同一轮错误风暴里反复重载。 */
  function resetDegrading() {
    global.setTimeout(function () {
      degrading = false
    }, 1200)
  }

  /** 当前播放位置（切换高清时用来保位置，别从头播）。 */
  function currentPlayPos() {
    try {
      if (video !== null && isFinite(video.currentTime) && video.currentTime > 0) return video.currentTime
    } catch (e) {
      /* ignore */
    }
    return null
  }

  /** 切换高清开关。 */
  function toggleHd() {
    // 番剧的 DASH 分轨匿名也能拿到（480p），所以不要求登录；普通 BV 高清仍需登录。
    if (!st.hd && !st.loggedIn && !(st.current && st.current.pgc === true)) {
      setStatus('高清（1080p+）需先登录（点「账号」→「二维码登录」）', 'error')
      syncQuality()
      return
    }
    // 保位置：切高清/切回 720p 都从当前进度继续，而不是从 0 重播。
    var pos = currentPlayPos()
    st.hd = !st.hd
    st.hdFallback = ''
    if (!st.hd) {
      if (pos !== null) st.pendingSeek = pos
      destroyDash()
      if (st.current && currentInput()) {
        switchingSrc = true
        // 保持原来的播放/暂停状态，别因为切画质就自动开播或停播。
        var wasPlaying = st.playing === true
        loadAndPlay(currentInput(), { autoPlay: wasPlaying })
      }
    } else if (st.current && currentInput()) {
      if (pos !== null) st.pendingSeek = pos
      loadAndPlay(currentInput(), { hd: true })
    } else {
      // 还没有当前视频：让后续播出的第一支直接上高清（loadAndPlay 缺省跟 st.hd）。
      var typed = inputEl && inputEl.value ? inputEl.value : ''
      if (typed) loadAndPlay(typed, { hd: true })
      else if (st.queue.length) playQueueIndex(st.index < 0 ? 0 : st.index)
      else loadQueue().then(function () {
        if (st.queue.length) playQueueIndex(0)
        else setStatus('先输入视频/番剧链接或加载队列后再开高清', 'error')
      })
    }
    persist()
    syncQuality()
  }

  /** 在已有分轨里切清晰度（无需重新拉 play 接口），同样保住当前进度。 */
  function setHdQuality(rawIndex) {
    var idx = Number(rawIndex)
    if (!isFinite(idx)) return
    st.dashVideoIndex = idx
    persist()
    syncQuality()
    if (st.hdEffective && st.current && st.current.hd === true) {
      var pos = currentPlayPos()
      if (pos !== null) st.pendingSeek = pos
      st.hdFallback = ''
      startDash(st.current, true)
    }
  }

  /** 条高加 'P' 展示；没有则返回空。 */
  function formatLabel(h) {
    var n = Number(h) || 0
    return n > 0 ? String(n) + 'P' : ''
  }

  /** 渲染画质控件状态（高清开关文案 + 去重后的清晰度按钮）。 */
  function syncQuality() {
    var isPgc = !!(st.current && st.current.pgc === true)
    if (hdBtn !== null) {
      hdBtn.setAttribute('data-on', st.hd || (isPgc && st.current.hd === true) ? '1' : '0')
      hdBtn.textContent = st.hd ? '⬆ 高清已开' : '⬆ 高清'
    }
    if (hdStateEl !== null) {
      var label = ''
      if (isPgc) {
        // 番剧：DASH 分轨匿名也能拿到（480p），所以不看 st.hd（那是 BV 的登录高清偏好）。
        if (st.current.trial === true && st.current.hd !== true) label = '试看（单文件）'
        else if (st.hdEffective) label = (formatLabel(st.current.height) || 'DASH') + ' 高清'
        else if (st.current.hd === true) label = 'DASH 分轨…'
        else label = '单文件'
      } else if (!st.hd) {
        label =
          st.loggedIn === true && st.current && st.current.hd === true
            ? (formatLabel(st.dashHeight) || '720P') + '（DASH 分轨）'
            : '720p 单文件'
      } else if (st.hdFallback && !st.hdEffective) label = '本视频回退 720p'
      else if (st.hdEffective && st.current) label = (formatLabel(st.current.height) || st.current.quality || '') + ' 高清'
      else label = '高清…'
      hdStateEl.textContent = label
    }
    if (qualityWrap === null) return
    qualityWrap.textContent = ''
    qualityButtons = []
    var qualities = st.current && Array.isArray(st.hdQualities) ? st.hdQualities : []
    if (!st.hd && !isPgc) return // 高清没开时不显示清晰度区/提示，保持界面干净
    if (!qualities.length) {
      var note = el('span', 'dsbili-hd-note', st.loggedIn || isPgc ? '该内容暂无更多清晰度分轨' : '登录后可解锁高清')
      note.style.opacity = '0.5'
      qualityWrap.appendChild(note)
      return
    }
    for (var i = 0; i < qualities.length; i += 1) {
      ;(function (track) {
        var rawIdx = isFinite(Number(track.index)) ? Number(track.index) : i
        var label = formatLabel(track.height) || String(track.id || '')
        if (track.frameRate && String(track.frameRate).indexOf('60') !== -1) label += ' 60fps'
        var btn = el('button', 'dsbili-btn dsbili-hd-btn', label)
        btn.setAttribute('data-index', String(rawIdx))
        btn.setAttribute('data-on', rawIdx === Number(st.dashVideoIndex) ? '1' : '0')
        btn.setAttribute('title', label + ' · ' + (track.codecs || '') + (track.bandwidth ? ' · ' + Math.round(Number(track.bandwidth) / 1000) + 'kbps' : ''))
        btn.addEventListener('click', function () {
          setHdQuality(rawIdx)
        })
        qualityWrap.appendChild(btn)
        qualityButtons.push(btn)
      })(qualities[i])
    }
    if (hdBtn !== null) hdBtn.setAttribute('data-count', String(qualityButtons.length))
  }

  /**
   * 解析并播放一个输入（BV / 链接 / aid）。
   * @param {string} input BV 号 / 链接
   * @param {{autoPlay?: boolean, hd?: boolean}} [opts] autoPlay=false 时只加载（恢复到上次暂停的位置），不自动播放；
   *   hd 覆盖本次是否请求高清（缺省跟 st.hd；降级回 720p 时显式传 false）
   */
  var pendingLoad = null

  /** 解析请求带超时：万一 /play 卡住，也要能把 busy 释放掉，避免「切高清没反应」。 */
  function fetchJsonTimed(url, opts, ms) {
    if (typeof global.AbortController !== 'function') return fetchJson(url, opts)
    var ctrl
    try {
      ctrl = new global.AbortController()
    } catch (e) {
      return fetchJson(url, opts)
    }
    var timer = global.setTimeout(function () {
      try {
        ctrl.abort()
      } catch (e) {
        /* ignore */
      }
    }, Number(ms) || 20000)
    var merged = {}
    if (opts) for (var k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) merged[k] = opts[k]
    merged.signal = ctrl.signal
    return fetchJson(url, merged).then(
      function (v) {
        global.clearTimeout(timer)
        return v
      },
      function (e) {
        global.clearTimeout(timer)
        throw e
      },
    )
  }

  function runPendingLoad() {
    if (pendingLoad === null) return
    var p = pendingLoad
    pendingLoad = null
    loadAndPlay(p.input, p.opts)
  }

  function loadAndPlay(input, opts) {
    if (st.busy) {
      // 忙碌时不要直接丢弃请求：记住最后一次，当前请求结束后接着执行。
      // （否则「刚切高清又切回来」这类快速操作会被静默忽略，表现为「点了没反应」。）
      pendingLoad = { input: input, opts: opts || null }
      return
    }
    var autoPlay = !(opts && opts.autoPlay === false)
    var query = str(input).trim()
    if (query === '') {
      setStatus('请先输入 BV 号 / 视频链接 / 番剧 ep、ss、md 链接', 'error')
      return
    }
    // 换集/换视频：释放上一段「按需下载的 Blob」，避免内存越积越多。
    revokePgcBlob()
    // PGC：ep（单集）/ ss（整季）/ md（媒体页）。请求参数跟着输入走，宿主按 ep 解析。
    var pgc = pgcRefOf(query)
    // wantHd：显式 hd:false = 强制单文件（降级兜底用，绝不回 MSE，避免失败循环）。
    // 登录态下即使「高清关」也优先 DASH（qn 锁 64=720P）：720p 单文件在 dsh-app 转发层
    // 下没有 Content-Length/Range 语义 → seekable 恒空 → 拖进度/续播位置都会被钳到 0
    //（这正是「关高清后拖动从头、重启从头」的根因）；DASH+MSE 的 seek 走 sidx 字节
    // 偏移，与直连/代理无关。匿名用户拿不到 BV 的 DASH，仍走单文件顺序播放。
    // 番剧不同：匿名也能拿到 480p 的 DASH 分轨，所以同样优先 MSE；试看片段由宿主
    // 返回 hd:false 的单文件，这里会自然回退。
    var forcedSingle = opts && opts.hd === false
    // 请求参数只看**这次输入**：从番剧切回 BV 时不能沿用「番剧优先 DASH」的判断，
    // 否则未登录看 BV 会多发一次注定失败的 hd=1 并按回退文案报错。
    var isPgc = !!pgc
    var preferDash = !forcedSingle && (st.loggedIn === true || isPgc)
    var wantHd = forcedSingle ? false : opts && typeof opts.hd === 'boolean' ? opts.hd : isPgc ? true : st.hd === true
    var dashQn = st.hd === true ? st.hdQuality : 64
    var pid = opts && Number(opts.pid) >= 1 ? Number(opts.pid) : (st.pid || 1)
    st.busy = true
    setStatus(wantHd || preferDash ? '解析高清源…' : '解析中…', '')
    syncButtons()
    var playUrl
    if (pgc) {
      var param = pgc.type === 'md' ? 'md' : pgc.type === 'ss' ? 'ss' : 'ep'
      playUrl = ROUTES.play + '?' + param + '=' + encodeURIComponent(pgc.id)
    } else {
      playUrl = ROUTES.play + '?bvid=' + encodeURIComponent(query)
    }
    if (wantHd || preferDash) {
      playUrl += '&hd=1&qn=' + String(preferDash && !wantHd ? dashQn : st.hdQuality)
    } else if (isPgc) {
      // 明确要单文件（MSE 回退/720p）：宿主据此走 fnval=1 的 durl，而不是再给分轨。
      playUrl += '&hd=0'
    }
    playUrl += '&p=' + pid
    fetchJsonTimed(playUrl, { cache: 'no-store' }, 20000)
      .then(
        function (data) {
          st.busy = false
          if (!data || data.ok !== true) {
            var message = (data && data.error) || '解析失败'
            setStatus(message, 'error')
            onVideoFailedInCarousel()
            syncButtons()
            return
          }
          st.current = data
          st.failStreak = 0
          endHandled = false // 新视频：允许结尾再次触发结束处理
          // 宿主返回实际集号：直接贴第 3 集 ep 链接时，选集按钮要跟着高亮第 3 话，
          // 不能还停在 st.pid=1。之后再按 pages 长度兜底越界。
          // 预告/花絮（section）不属于正片集号：st.pid 置 0，选集不高亮、也不自动续播。
          if (data.section === true) st.pid = 0
          else if (data.pid !== undefined && isFinite(Number(data.pid)) && Number(data.pid) >= 1) {
            st.pid = Math.floor(Number(data.pid))
          }
          // 换视频后分P数可能变小：pid 越界则回落到第一P。
          if (Array.isArray(data.pages) && data.pages.length && st.pid > data.pages.length) st.pid = 1
          syncPages()
          // 开启弹幕时，换/载视频自动装载新 cid 的弹幕池。
          if (st.dm && data.cid) startDanmaku(data.cid)
          st.duration = num(data.duration, 0, 0, 1e9)
          st.trial = data.trial === true
          st.fullDuration = num(data.fullDuration, 0, 0, 1e9)
          st.srcRel = data.src
          st.srcAbs = ''
          st.srcFallback = false
          // 新视频：按高度去重出一份清晰度列表，并选一个浏览器支持的默认清晰度。
          if (data.hd === true) {
            st.hdQualities = buildQualityList(data.videoTracks)
            var defRaw =
              data.dash && isFinite(Number(data.dash.defaultVideoIndex)) ? Number(data.dash.defaultVideoIndex) : 0
            var defTrack = data.videoTracks && data.videoTracks[defRaw]
            if (!defTrack || !mseSupports(defTrack.mimeType, defTrack.codecs)) {
              defRaw = st.hdQualities.length && isFinite(Number(st.hdQualities[0].index)) ? Number(st.hdQualities[0].index) : 0
            }
            // 关高清（锁 720P 档）时：B 站对 DASH 请求可能无视 qn 返回全部分轨（从高到低），
            // 默认 index 0 会播成 1080P、和「720P（DASH 分轨）」标签打架——这里主动选
            // 高度 ≤720 的最高档。用户稍后在清晰度按钮里仍可自由切（setHdQuality 不受限）。
            if (preferDash && !wantHd) {
              var capped = null
              for (var qi = 0; qi < st.hdQualities.length; qi += 1) {
                if (Number(st.hdQualities[qi].height) <= 720 && mseSupports(st.hdQualities[qi].mimeType || 'video/mp4', st.hdQualities[qi].codecs)) {
                  capped = st.hdQualities[qi]
                  break
                }
              }
              if (capped && isFinite(Number(capped.index))) defRaw = Number(capped.index)
            }
            st.dashVideoIndex = defRaw
            st.dashAudioIndex = data.dash && isFinite(Number(data.dash.defaultAudioIndex)) ? Number(data.dash.defaultAudioIndex) : 0
            st.hdFallback = ''
          } else {
            st.hdQualities = []
          }
          if (st.focusOff) {
            // 专注模式：只加载视频，不把画面亮出来（layer 保持 data-idle=1 隐藏）。
            if (layer === null) ensureLayer()
            if (layer !== null) layer.setAttribute('data-idle', '1')
          } else {
            showLayer()
            if (layer === null) ensureLayer()
          }
          // 走 MSE（DASH 分轨）：登录态下全档位都走 MSE——它的 seek 走 sidx 字节偏移，
          // 单文件在 dsh-app 转发层下没有 Range 语义、拖不动也续不了位。
          if (data.hd === true && (wantHd || preferDash)) {
            destroyDash()
            st.hdEffective = false
            if (video !== null) {
              try {
                video.removeAttribute('data-shown')
              } catch (e) {
                /* ignore */
              }
            }
            // startDash 自己会写「高清缓冲中…」→ MSE 真正就绪（ready）才写「高清播放中」，
            // 避免请求还卡着就骗用户说在播（这正是之前「提示播放中但没画面」的观感来源）。
            startDash(data, autoPlay)
            updateNow()
            syncButtons()
            syncQuality()
            persist()
            return
          }
          // 服务端说拿不到高清 → 明确告知用户，并按 720p 单文件播（不白屏）。
          var fallbackNote = ''
          if (wantHd && data.fallback) {
            fallbackNote = String(data.fallback)
            st.hdFallback = fallbackNote
            st.hdEffective = false
            // 保留 st.hd（用户偏好）：这个视频拿不到分轨不代表以后都不用高清，
            // 否则「重启后高清变回非高清」。当前视频按 720p 单文件播并提示即可。
            destroyDash()
          }
          var src = data.src
          if (
            typeof data.mediaBase === 'string' &&
            data.mediaBase !== '' &&
            directBase(data) !== '' &&
            typeof src === 'string' &&
            src.charAt(0) === '/'
          ) {
            st.srcAbs = data.mediaBase + src
            src = st.srcAbs
          }
          if (video !== null) {
            video.removeAttribute('data-shown')
            video.removeAttribute('data-mse')
            video.src = src
            video.loop = !st.carousel && st.loop === true
            video.setAttribute('data-fit', st.fit === 'cover' ? 'cover' : 'width')
            try {
              video.playbackRate = st.rate
            } catch (e) {
              /* ignore */
            }
            switchingSrc = false
            if (autoPlay) {
              // 先不报「正在播放」：单文件要等 moov/首个分片到位才有画面，
              // 等 loadeddata（见 listener 里 playingPending 分支）再改状态。
              playingPending = true
              tryPlay(!st.muted)
            } else {
              // 恢复到「上次暂停」的状态：加载到记录位置但不自动播放。
              playingPending = false
              st.playing = false
              try {
                video.pause()
              } catch (e) {
                /* ignore */
              }
              syncButtons()
            }
          }
          updateNow()
          syncButtons()
          syncQuality()
          var trialNote = trialText(data)
          if (trialNote) {
            // 会员集没有大会员时平台只给试看片段：**必须明确写「试看」**，不能静默当正片播。
            setStatus(trialNote + ' · 已按试看片段播放', '')
            playingPending = false
          } else if (fallbackNote) {
            setStatus('高清不可用：' + fallbackNote + '，已用 720p 单文件播放', 'error')
            playingPending = false
          } else if (autoPlay) {
            setStatus('加载 720p…', '')
          } else {
            setStatus(
              st.focusOff
                ? '专注模式保持中（点「恢复显示」回来看）'
                : '已恢复上次暂停的视频（点播放继续）',
              '',
            )
          }
          // 试看单文件：稍后在后台预取成 Blob。用户通常会看一会儿再拖进度，
          // 届时已缓存好就是秒跳；后台预取不刷状态、不影响当前播放。
          if (data.pgc === true && data.trial === true && data.hd !== true) {
            global.setTimeout(function () {
              if (!st.current || st.current.epId !== data.epId || st.busy) return
              prefetchPgcBlob()
            }, 1500)
          }
          persist()
        },
        function (error) {
          st.busy = false
          setStatus('解析请求失败：' + (error && error.message ? error.message : error), 'error')
          onVideoFailedInCarousel()
          syncButtons()
        },
      )
      .then(function () {
        runPendingLoad()
      }, function () {
        runPendingLoad()
      })
  }

  function playQueueIndex(i) {
    if (!st.queue.length) {
      setStatus('队列为空，先加载热门/排行榜', 'error')
      return
    }
    var idx = ((i % st.queue.length) + st.queue.length) % st.queue.length
    st.index = idx
    refreshListActive()
    var item = st.queue[idx]
    if (!item) {
      setStatus('这一项没有内容，已跳过', 'error')
      onVideoFailedInCarousel()
      return
    }
    // 番剧条目：正在追按 progress 续看；最近更新/索引按 pid 选集。
    if (item.kind === 'pgc') {
      if (!item.seasonId) {
        setStatus('这一项没有季 ID，已跳过', 'error')
        onVideoFailedInCarousel()
        return
      }
      var pgcInput = item.epId ? 'ep' + item.epId : 'ss' + item.seasonId
      loadAndPlay(pgcInput, { pid: Number(item.pid) || 1 })
      return
    }
    if (!item.bvid) {
      setStatus('这一项没有 BV 号，已跳过', 'error')
      onVideoFailedInCarousel()
      return
    }
    // 换到另一支视频一律从 P1 开始（别把上一支的分P号带过去）
    loadAndPlay(item.bvid, { pid: 1 })
  }

  function next() {
    if (!st.queue.length) {
      loadQueue().then(function () {
        if (st.queue.length) playQueueIndex(st.index < 0 ? 0 : st.index + 1)
      })
      return
    }
    playQueueIndex(st.index + 1)
  }

  function prev() {
    if (!st.queue.length) {
      loadQueue().then(function () {
        if (st.queue.length) playQueueIndex(st.index < 0 ? st.queue.length - 1 : st.index - 1)
      })
      return
    }
    playQueueIndex(st.index - 1)
  }

  /**
   * 切到本视频的第 pid 个分P（1-based）。
   * 「点分P按钮」和「P1 播完自动播 P2」共用这一条路，避免两边行为不一致。
   */
  function playPage(pid) {
    if (!st.current) return false
    var pages = Array.isArray(st.current.pages) ? st.current.pages : []
    var want = Math.max(1, Math.floor(Number(pid) || 1))
    if (pages.length && want > pages.length) return false
    if (want === st.pid) return false
    var page = pages[want - 1]
    st.pid = want
    st.pendingSeek = 0 // 换 P = 换内容，从头播
    // 立刻把「总长」换成这一P 的：否则切P 后进度条和详情卡还显示上一P / 整部的时长。
    // （接口返回后会用同一份数据再校准一次，这里只是让界面即时自洽。）
    if (page && Number(page.duration) > 0) {
      st.duration = Number(page.duration)
      if (st.current) st.current.duration = st.duration
      updateNow()
    }
    setStatus(
      st.current && st.current.pgc === true
        ? (page && page.epLabel ? page.epLabel : '第' + want + '话') +
            (page && page.longTitle ? ' · ' + page.longTitle : '') +
            '…'
        : 'P' + want + (page && page.part ? ' · ' + page.part : '') + '…',
      '',
    )
    // 番剧的「集」就是独立 ep：必须用 ep<id> 重新解析，不能拿空 bvid 去请求。
    // 番剧不传 hd：它匿名也能拿 DASH，传 hd:false 会强制退回单文件（切集后画质/seek 反而变差）。
    var pageHd = st.current && st.current.pgc === true ? undefined : st.hd === true
    loadAndPlay(page && page.epId ? 'ep' + page.epId : currentInput(), { pid: want, hd: pageHd })
    syncPages()
    persist()
    return true
  }

  function onEnded() {
    if (endHandled) return
    endHandled = true
    // 分P 优先：同一支视频还有下一P 就先播下一P，**不能直接跳到列表下一支**
    //（这正是「P1 播完直接播下一个视频」的根因——老逻辑一上来就 carousel/next()）。
    // 预告/花絮（section）不属于正片序列：播完不自动跳下一话，只走循环/连播。
    var isSection = !!(st.current && st.current.section === true)
    var pages = st.current && Array.isArray(st.current.pages) ? st.current.pages : []
    var pid = Math.max(1, Number(st.pid) || 1)
    if (!isSection && pages.length > 1 && pid < pages.length) {
      playPage(pid + 1)
      return
    }
    if (st.carousel) {
      setStatus('播完一支，切下一支…', '')
      next()
      return
    }
    if (st.loop === true) {
      // 多分P 走到最后一P：整支循环（回到 P1），而不是原地重播最后一P
      if (!isSection && pages.length > 1) {
        playPage(1)
        return
      }
      // 高清（MSE）下 blob 源不参与原生 loop：seek 回 0 等 onSeeked 再播。
      if (st.hdEffective && dashPlayer !== null) {
        seekPlayPending = true
        dashPlayer.seek(0)
        return
      }
      // 单文件正常情况下由原生 video.loop 自循环，走不到这里；
      // 能到这说明原生循环没生效（异常/被关），手动回 0 续播。
      seekPlayPending = false
      if (video !== null) {
        try {
          video.currentTime = 0
        } catch (e) {
          /* ignore */
        }
        tryPlay(!st.muted)
      }
      return
    }
    st.playing = false
    syncButtons()
    setStatus('播放结束（循环已关）', '')
  }

  /**
   * 播放到结尾兜底看门狗：MSE（DASH）在部分内核下不一定派发 ended 事件，
   * 而单曲循环/列表连播在高清下都依赖它。这里每秒检查「是否已到结尾但仍在播放状态」，
   * 需要手动收尾时触发一次 onEnded（幂等，不会重复切歌/重播）。
   */
  var lastLiveDiag = 0
  var lastDropped = -1
  function checkPlaybackEnd() {
    // 缓冲进度层低频刷新：暂停时后台也会继续下载缓冲，不伴随 timeupdate。
    // 搭这条 800ms 看门狗的顺风车（它本来就常驻），不再另开常驻定时器。
    renderBuffered()
    // MSE 直播遥测：每 5s 把播放器内部 diag 写进状态文件（appends/字节/停滞计数），
    // 卡死/不播放时不用猜——直接看是哪条轨、哪个环节没动。
    if (dashPlayer !== null && Date.now() - lastLiveDiag > 5000) {
      lastLiveDiag = Date.now()
      try {
        // 圆点计算样式探针(排障用)+ 原生 thumb 的计算样式(验证双保险隐藏)
        var probe = null
        try {
          var cs = doc.defaultView && doc.defaultView.getComputedStyle ? doc.defaultView.getComputedStyle(progressThumb) : null
          var r = progressThumb.getBoundingClientRect()
          var ncs = null
          try {
            ncs = doc.defaultView.getComputedStyle(progressRange, '::-webkit-slider-thumb')
          } catch (e3) {
            ncs = null
          }
          probe = {
            cls: String(progressThumb.className),
            radius: cs ? cs.borderRadius : null,
            margin: cs ? cs.margin : null,
            w: cs ? cs.width : null,
            h: cs ? cs.height : null,
            pos: cs ? cs.position : null,
            left: cs ? cs.left : null,
            bg: cs ? cs.backgroundColor : null,
            bgImage: cs ? cs.backgroundImage : null,
            rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
            native: ncs
              ? { w: ncs.width, h: ncs.height, opacity: ncs.opacity, radius: ncs.borderRadius, bg: ncs.backgroundColor, appearance: ncs.webkitAppearance }
              : 'no-cs',
          }
        } catch (e2) {
          probe = { err: String(e2 && e2.message) }
        }
        // live 遥测合并而非覆盖:保留最近一次 fallback/fetch-fallback-rel 的 reason/phase,
        // 否则排障关键信息 5s 后就被抹掉。
        var prevDiag = st.hdDiag || {}
        // 丢帧遥测:音画不同步最常见形态是「音频走实时钟、视频渲染被拖慢」——
        // droppedVideoFrames 的增速直接暴露渲染层跟不上,与数据层(buffered)互相印证。
        var q = null
        var droppedNow = null
        var droppedPerSec = null
        try {
          q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null
          if (q) {
            droppedNow = q.droppedVideoFrames
            var dts = Date.now() - lastLiveDiag
            if (lastDropped >= 0 && dts > 0) droppedPerSec = Math.round(((droppedNow - lastDropped) / dts) * 1000)
            lastDropped = droppedNow
          }
        } catch (e4) {
          /* ignore */
        }
        st.hdDiag = {
          status: 'live',
          reason: prevDiag.reason || '',
          phase: prevDiag.phase || '',
          diag: dashPlayer.diag(),
          thumbProbe: probe,
          frames: {
            dropped: droppedNow,
            total: q ? q.totalVideoFrames : null,
            droppedPerSec: droppedPerSec,
          },
          at: Date.now(),
        }
        postState(stateBody(), false)
      } catch (e) {
        /* ignore */
      }
    }
    if (!st.playing || video === null) return
    var dur = 0
    var t = 0
    try {
      dur = isFinite(video.duration) && video.duration > 0 ? video.duration : Number(st.duration) || 0
      t = isFinite(video.currentTime) ? video.currentTime : 0
    } catch (e) {
      return
    }
    if (!(dur > 0)) return
    // 回到中段（seek/重播）→ 允许下一次结束再次触发。
    if (t < dur - 2) {
      endHandled = false
      return
    }
    if (endHandled) return
    // 「还有下一P」也算需要手动收尾：MSE 下不一定派发 ended，看门狗要认得这条路
    var wdPages = st.current && Array.isArray(st.current.pages) ? st.current.pages : []
    var wdSection = !!(st.current && st.current.section === true)
    var hasNextPage = !wdSection && wdPages.length > 1 && Math.max(1, Number(st.pid) || 1) < wdPages.length
    var manual =
      st.carousel === true ||
      hasNextPage ||
      (st.loop === true && (st.hdEffective === true || dashPlayer !== null))
    // 贴近结尾且（需要手动收尾，或 media element 已标记 ended 但没收到事件）→ 视为结束。
    var ended = false
    try {
      ended = video.ended === true
    } catch (e) {
      ended = false
    }
    if (t >= dur - 0.5 && (manual || ended)) onEnded()
  }

  function startEndWatchdog() {
    if (endWatchTimer !== null) return
    if (typeof global.setInterval !== 'function') return
    endWatchTimer = global.setInterval(checkPlaybackEnd, 800)
  }

  function onVideoError(message) {
    st.playing = false
    setStatus(message, 'error')
    onVideoFailedInCarousel()
    syncButtons()
  }

  /** 轮播时单个视频失败 → 连续失败有上限，避免死循环。 */
  function onVideoFailedInCarousel() {
    if (!st.carousel) return
    st.failStreak += 1
    if (st.failStreak > 3) {
      st.failStreak = 0
      setStatus('连续失败太多，已暂停轮播', 'error')
      return
    }
    global.setTimeout(function () {
      if (st.carousel) next()
    }, 1200)
  }

  function togglePlay() {
    if (st.current === null) {
      if (st.queue.length) playQueueIndex(st.index < 0 ? 0 : st.index)
      else {
        var typed = inputEl && inputEl.value ? inputEl.value : ''
        if (typed) loadAndPlay(typed, { pid: 1 })
        else {
          loadQueue().then(function () {
            if (st.queue.length) playQueueIndex(0)
            else setStatus('先输入视频/番剧链接或加载热门队列', 'error')
          })
        }
      }
      return
    }
    if (st.playing) {
      try {
        video.pause()
      } catch (e) {
        /* ignore */
      }
      st.playing = false
      syncButtons()
    } else {
      showLayer()
      tryPlay(!st.muted)
    }
  }

  function toggleMute() {
    st.muted = !st.muted
    if (video !== null) video.muted = st.muted
    syncButtons()
    persist()
  }

  // ────────────────────────────── 账号 / 登录 ──────────────────────────────
  // 只调宿主路由（不直连 B 站）。面板里绝不显示 Cookie，只显示昵称/头像。

  function authRoutes() {
    return ROUTES.auth
  }

  /** 拉一次登录态并重绘账号区。 */
  function refreshAuth() {
    var ar = authRoutes()
    if (!ar || !ar.status) {
      st.authReady = true
      return
    }
    st.authBusy = true
    renderAccount()
    fetchJson(ar.status, { cache: 'no-store' }).then(
      function (data) {
        st.authBusy = false
        st.authReady = true
        if (data && data.ok === true) {
          st.loggedIn = data.loggedIn === true
          st.account = data.account && typeof data.account === 'object' ? data.account : null
        }
        renderAccount()
        applyDefaultSource()
      },
      function () {
        st.authBusy = false
        st.authReady = true
        renderAccount()
        applyDefaultSource()
      },
    )
  }

  /**
   * 默认来源策略：未手动选过来源时，已登录 → 首页推荐，未登录 → 热门。
   * 手动选过（st.sourcePicked）就尊重用户选择；仅在「选的是首页推荐但已登出」时回落热门，
   * 避免一直停在会提示需登录的来源上。
   */
  function applyDefaultSource() {
    if (!st.authReady) return
    var next = st.source
    if (st.sourcePicked) {
      if (!st.loggedIn && st.source === 'feed') next = 'popular'
    } else {
      next = st.loggedIn ? 'feed' : 'popular'
    }
    if (next === st.source) return
    st.source = next
    st.index = -1
    syncButtons()
    if (!st.busy) loadQueue()
  }

  /** 点“二维码登录”：向宿主申请新二维码，再开始 2s 轮询。 */
  function startQrLogin() {
    var ar = authRoutes()
    if (!ar || !ar.create || !ar.status) return
    stopQrLogin()
    st.qr = { active: true, key: '', img: '', statusText: '正在生成二维码…' }
    st.authBusy = true
    renderAccount()
    fetchJson(ar.create, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(
      function (data) {
        st.authBusy = false
        if (!data || data.ok !== true) {
          st.qr.active = false
          st.qr.statusText = (data && data.error) || '生成二维码失败'
          renderAccount()
          return
        }
        st.qr.key = str(data.key)
        st.qr.statusText = '等待扫码…'
        renderAccount()
        startQrPoll()
      },
      function (error) {
        st.authBusy = false
        st.qr.active = false
        st.qr.statusText = '生成二维码失败：' + (error && error.message ? error.message : error)
        renderAccount()
      },
    )
  }

  function startQrPoll() {
    stopQrPoll()
    qrPollTries = 0
    scheduleQrPoll()
  }
  function stopQrPoll() {
    if (qrPollTimer !== null) {
      try {
        global.clearTimeout(qrPollTimer)
      } catch (e) {
        /* ignore */
      }
      qrPollTimer = null
    }
  }
  function scheduleQrPoll() {
    if (!st.qr || !st.qr.active) return
    qrPollTimer = global.setTimeout(function () {
      qrPollTimer = null
      pollQrOnce()
    }, 2000)
  }
  function pollQrOnce() {
    var ar = authRoutes()
    if (!ar || !ar.poll || !st.qr || !st.qr.active || !st.qr.key) return
    qrPollTries += 1
    fetchJson(ar.poll + '?key=' + encodeURIComponent(st.qr.key), { cache: 'no-store' }).then(
      function (data) {
        if (!st.qr || !st.qr.active) return
        if (!data || data.ok !== true) {
          st.qr.statusText = (data && data.error) || '轮询扫码失败'
          stopQrPoll()
          renderAccount()
          return
        }
        if (data.status === 'ok') {
          stopQrPoll()
          st.qr.active = false
          renderAccount()
          refreshAuth()
          setStatus('登录成功', 'ok')
          return
        }
        if (data.status === 'expired') {
          // 失效自动刷新一个新二维码，避免用户手动点。
          stopQrPoll()
          st.qr.statusText = '二维码已过期，正在刷新…'
          renderAccount()
          global.setTimeout(function () {
            startQrLogin()
          }, 400)
          return
        }
        // wait / scanned
        st.qr.statusText = data.status === 'scanned' ? '已扫码，请在手机上确认' : '等待扫码…'
        renderAccount()
        scheduleQrPoll()
      },
      function (error) {
        if (!st.qr || !st.qr.active) return
        st.qr.statusText = '轮询失败：' + (error && error.message ? error.message : error)
        stopQrPoll()
        renderAccount()
      },
    )
  }

  /** 取消扫码（清掉定时器、退回未登录视图）。 */
  function stopQrLogin() {
    stopQrPoll()
    if (st.qr) st.qr.active = false
    renderAccount()
  }

  /** 退出登录。 */
  function doLogout() {
    var ar = authRoutes()
    if (!ar || !ar.logout) return
    st.authBusy = true
    renderAccount()
    fetchJson(ar.logout, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(
      function (data) {
        st.authBusy = false
        st.loggedIn = false
        st.account = null
        renderAccount()
        applyDefaultSource() // 退出后若来源是首页推荐，会自动回落热门
        setStatus(data && data.ok === true ? '已退出登录' : '退出登录完成', 'ok')
      },
      function () {
        st.authBusy = false
        st.loggedIn = false
        st.account = null
        renderAccount()
        applyDefaultSource()
        setStatus('已退出登录', 'ok')
      },
    )
  }

  /**
   * 重绘「常驻顶部」的账号区（紧凑一行）：登录 → 头像+昵称+退出；未登录 → 二维码登录按钮。
   * 扫码二维码放到浮层（renderQrOverlay），不把顶部撑高。
   */
  function renderAccount() {
    if (accountEl === null) return
    accountEl.textContent = ''
    var row = el('div', 'dsbili-account-row')
    row.id = 'dsbili-account-body'

    if (st.loggedIn && st.account && st.account.uname) {
      if (st.account.face) {
        var av = el('img', 'dsbili-account-avatar')
        av.alt = '头像'
        av.src = st.account.face
        row.appendChild(av)
      }
      row.appendChild(el('span', 'dsbili-account-name', st.account.uname))
      var logoutBtn = el('button', 'dsbili-btn dsbili-account-logout', '退出登录')
      logoutBtn.addEventListener('click', doLogout)
      row.appendChild(logoutBtn)
    } else {
      row.appendChild(el('span', 'dsbili-account-state', '未登录'))
      var loginBtn = el('button', 'dsbili-btn dsbili-account-login', '扫码登录')
      loginBtn.addEventListener('click', startQrLogin)
      row.appendChild(loginBtn)
      if (st.authBusy) row.appendChild(el('div', 'dsbili-account-status', '检测登录态…'))
    }

    accountEl.appendChild(row)
    renderQrOverlay()
  }

  /** 扫码登录浮层：只在扫码中显示，避免把常驻顶部撑高。 */
  function renderQrOverlay() {
    if (qrOverlay === null) return
    qrOverlay.textContent = ''
    if (!(st.qr && st.qr.active)) {
      qrOverlay.removeAttribute('data-open')
      return
    }
    qrOverlay.setAttribute('data-open', '1')
    var card = el('div', 'dsbili-qr-card')
    card.appendChild(el('div', 'dsbili-qr-title', '扫码登录 B 站'))
    var qi = el('img', 'dsbili-qr-img')
    qi.alt = '扫码登录'
    qi.src = str(ROUTES.auth.image) + '?key=' + encodeURIComponent(st.qr.key || '')
    card.appendChild(qi)
    card.appendChild(el('div', 'dsbili-qr-status', st.qr.statusText || '…'))
    var cancelBtn = el('button', 'dsbili-btn', '取消')
    cancelBtn.addEventListener('click', stopQrLogin)
    card.appendChild(cancelBtn)
    qrOverlay.appendChild(card)
  }

  /** 是否运行在 Electron 桌面壳里（Web 模式要走浏览器 window.open）。 */
  function isElectronShell() {
    try {
      return /electron/i.test(String((global.navigator && global.navigator.userAgent) || ''))
    } catch (e) {
      return false
    }
  }

  /**
   * 用系统浏览器打开发起的一个外部 URL。
   * Web 模式必须在本点击手势内**同步** window.open（放到 fetch 回调里会被弹窗拦截）；
   * Electron 走宿主 /open-url（白名单）；宿主不可用时再退 window.open。
   */
  function openUrlExternally(url, okMessage) {
    if (!url) return
    var done = function (msg) {
      setStatus(msg, 'ok')
    }
    var browserFallback = function () {
      try {
        if (global.open(url, '_blank')) {
          done(okMessage || '已在浏览器打开')
          return true
        }
      } catch (e) {
        /* ignore */
      }
      setStatus('打不开浏览器，可手动访问：' + url, 'error')
      return false
    }
    if (!isElectronShell()) {
      if (browserFallback()) return
    }
    if (ROUTES.openUrl) {
      fetchJson(ROUTES.openUrl + '?url=' + encodeURIComponent(url), { cache: 'no-store' }).then(
        function (data) {
          if (data && data.ok === true) done(okMessage || '已在系统浏览器打开')
          else browserFallback()
        },
        function () {
          browserFallback()
        },
      )
      return
    }
    browserFallback()
  }

  /** 在系统默认浏览器打开当前 B 站视频/番剧集。 */
  function openCurrentVideo() {
    var bvid = st.current && st.current.bvid ? st.current.bvid : ''
    var isPgc = !!(st.current && st.current.pgc === true && st.current.epId)
    if (!bvid && !isPgc) {
      setStatus('还没有正在播放的视频', 'error')
      return
    }
    var url = isPgc
      ? 'https://www.bilibili.com/bangumi/play/ep' + encodeURIComponent(String(st.current.epId))
      : 'https://www.bilibili.com/video/' + encodeURIComponent(bvid)
    // 桌面壳(Electron)用宿主打开系统浏览器；Web 模式用页面自身浏览器开新标签。
    if (!isElectronShell()) {
      try {
        if (global.open(url, '_blank')) {
          setStatus('已在浏览器打开该视频', 'ok')
          return
        }
      } catch (e) {
        /* ignore */
      }
    }
    var fallback = function () {
      try {
        if (global.open(url, '_blank')) return
      } catch (e) {
        /* ignore */
      }
      setStatus('打不开浏览器，可手动访问：' + url, 'error')
    }
    if (ROUTES.open) {
      var openUrl = ROUTES.open + (isPgc ? '?ep=' + encodeURIComponent(String(st.current.epId)) : '?bvid=' + encodeURIComponent(bvid))
      fetchJson(openUrl, { cache: 'no-store' }).then(
        function (data) {
          if (data && data.ok === true) {
            setStatus('已在系统浏览器打开该视频', 'ok')
            return
          }
          fallback()
        },
        function () {
          fallback()
        },
      )
      return
    }
    fallback()
  }

  // ────────────────────────────── 插件信息 / 检查更新 ──────────────────────────────

  /** 插件 GitHub 主页地址（宿主带了 repo 就用宿主的）。 */
  function repoUrl() {
    return (ROUTES.repo && ROUTES.repo.url) || 'https://github.com/1151104369/dsh-bili-bg'
  }

  /** 打开插件 GitHub 主页。 */
  function openRepoPage() {
    openUrlExternally(repoUrl(), '已在浏览器打开插件主页')
  }

  /** 渲染检查更新结果到设置页状态行。 */
  function renderUpdateInfo() {
    if (updateStatusEl === null) return
    var info = st.updateInfo
    if (st.updateBusy) {
      updateStatusEl.textContent = '正在检查更新…'
      updateStatusEl.setAttribute('data-level', '')
      return
    }
    if (!info) {
      updateStatusEl.textContent = '当前版本 v' + str(d.version) + '（点「检查更新」看有没有新版）'
      updateStatusEl.setAttribute('data-level', '')
      return
    }
    if (info.ok !== true) {
      updateStatusEl.textContent = info.error || '检查更新失败，请稍后再试'
      updateStatusEl.setAttribute('data-level', 'error')
      return
    }
    if (info.hasUpdate) {
      updateStatusEl.textContent = '发现新版本 v' + info.latest + '（当前 v' + info.current + '）'
      updateStatusEl.setAttribute('data-level', 'warn')
      return
    }
    updateStatusEl.textContent = '已是最新版本 v' + info.current
    updateStatusEl.setAttribute('data-level', 'ok')
  }

  /** 检查更新：请求宿主 /update，对比 master 的 package.json。 */
  function checkUpdates() {
    if (st.updateBusy) return
    if (!ROUTES.update) {
      setStatus('当前宿主未提供检查更新接口', 'error')
      return
    }
    st.updateBusy = true
    renderUpdateInfo()
    syncButtons()
    var settle = function (info) {
      st.updateBusy = false
      st.updateInfo = info
      renderUpdateInfo()
      syncButtons()
      if (info && info.ok === true && info.hasUpdate) {
        setStatus('发现新版本 v' + info.latest + '，点「GitHub 主页」查看更新', 'ok')
      } else if (info && info.ok === true) {
        setStatus('已是最新版本 v' + info.current, 'ok')
      } else if (info) {
        setStatus(info.error || '检查更新失败', 'error')
      }
    }
    fetchJson(ROUTES.update, { cache: 'no-store' }).then(
      function (data) {
        settle(data && typeof data === 'object' ? data : { ok: false, error: '检查更新返回异常' })
      },
      function (error) {
        settle({ ok: false, error: '检查更新失败：' + (error && error.message ? error.message : error), current: str(d.version) })
      },
    )
  }

  // ────────────────────────────── 队列 ──────────────────────────────

  function loadQueue() {
    if (st.source === 'pgc') return loadPgcQueue()
    if (!ROUTES.queue) return Promise.resolve()
    if (st.queueBusy) return Promise.resolve()
    st.queueBusy = true
    var label =
      st.source === 'ranking'
        ? '排行榜'
        : st.source === 'danceup'
          ? '宅舞区'
          : st.source === 'feed'
            ? '首页推荐'
            : '热门'
    setStatus('加载' + label + '…', '')
    return fetchJson(
      ROUTES.queue +
        '?source=' +
        st.source +
        '&count=' +
        st.count +
        (st.source === 'danceup' ? '&order=' + encodeURIComponent(st.danceupSort || 'pubdate') : ''),
      { cache: 'no-store' },
    ).then(
      function (data) {
        st.queueBusy = false
        if (!data || data.ok !== true) {
          setStatus((data && data.error) || '队列加载失败', 'error')
          return
        }
        if (data.needAuth === true) {
          setStatus('首页推荐需先登录（点“账号”→“二维码登录”）', 'error')
          return
        }
        st.queue = Array.isArray(data.list) ? data.list : []
        st.index = -1
        renderList()
        setStatus('已加载 ' + st.queue.length + ' 支视频', 'ok')
      },
      function (error) {
        st.queueBusy = false
        setStatus('队列请求失败：' + (error && error.message ? error.message : error), 'error')
      },
    )
  }

  /** 列表页「番剧」来源：正在追 / 最近更新 / 索引。 */
  function loadPgcQueue() {
    if (!ROUTES.pgc) {
      setStatus('当前宿主不支持番剧列表（请升级插件）', 'error')
      return Promise.resolve()
    }
    if (st.queueBusy) return Promise.resolve()
    st.queueBusy = true
    var modeText =
      st.pgcMode === 'follow' ? '正在追' : st.pgcMode === 'update' ? '最近更新' : '索引'
    setStatus('加载番剧' + modeText + '…', '')
    var count = Math.min(Math.max(Number(st.count) || 12, 1), 20)
    var q =
      ROUTES.pgc +
      '?mode=' +
      encodeURIComponent(st.pgcMode) +
      '&page=' +
      st.pgcPage +
      '&count=' +
      count
    if (st.pgcMode === 'follow') {
      q += '&type=' + (Number(st.pgcFollowType) === 2 ? 2 : 1)
    } else {
      q +=
        '&seasonType=' +
        (Number(st.pgcSeasonType) || 1) +
        '&order=' +
        (Number(st.pgcOrder) || 0)
    }
    return fetchJson(q, { cache: 'no-store' }).then(
      function (data) {
        st.queueBusy = false
        if (!data || data.ok !== true) {
          setStatus((data && data.error) || '番剧列表加载失败', 'error')
          return
        }
        st.pgcNeedAuth = data.needAuth === true
        st.pgcHasMore = data.hasMore === true
        st.queue = Array.isArray(data.list) ? data.list : []
        st.index = -1
        renderList()
        syncButtons()
        if (st.pgcNeedAuth) {
          setStatus('正在追需先登录（点「账号」→「二维码登录」）', 'error')
        } else if (!st.queue.length) {
          setStatus('这个分类暂时没有内容', '')
        } else {
          setStatus('已加载 ' + st.queue.length + ' 部番剧', 'ok')
        }
      },
      function (error) {
        st.queueBusy = false
        setStatus('番剧列表请求失败：' + (error && error.message ? error.message : error), 'error')
      },
    )
  }

  // ────────────────────────────── 入口位置 ──────────────────────────────

  /** 恢复/应用入口胶囊的位置（left/top 像素，相对视口）。 */
  function applyLauncherPos(pos) {
    if (launch === null || !isObj(pos)) return
    var left = num(pos.left, NaN, -100000, 100000)
    var top = num(pos.top, NaN, -100000, 100000)
    if (left !== left || top !== top) return
    st.launcher = { left: Math.round(left), top: Math.round(top) }
    try {
      launch.style.left = Math.round(left) + 'px'
      launch.style.top = Math.round(top) + 'px'
      launch.style.right = 'auto'
    } catch (e) {
      /* ignore */
    }
  }

  /** 拖动结束后记住当前位置。 */
  function rememberLauncherPos() {
    if (launch === null) return
    var rect = typeof launch.getBoundingClientRect === 'function' ? launch.getBoundingClientRect() : null
    var left = rect ? rect.left : parseFloat(launch.style.left)
    var top = rect ? rect.top : parseFloat(launch.style.top)
    if (left !== left || top !== top) return
    st.launcher = { left: Math.round(left), top: Math.round(top) }
    persist()
  }

  /** 应用面板位置（标题栏拖动后会记住，重启恢复）。 */
  function applyPanelPos(pos) {
    if (panel === null || !isObj(pos)) return
    var left = num(pos.left, NaN, -100000, 100000)
    var top = num(pos.top, NaN, -100000, 100000)
    if (left !== left || top !== top) return
    // 夹进当前视口，避免换了窗口尺寸/分辨率后面板跑到屏幕外或右侧被裁。
    var w = panel.offsetWidth || 300
    var h = panel.offsetHeight || 320
    var maxLeft = Math.max(0, (global.innerWidth || 0) - w - 8)
    var maxTop = Math.max(0, (global.innerHeight || 0) - Math.min(h, 120))
    left = Math.max(0, Math.min(maxLeft, left))
    top = Math.max(0, Math.min(maxTop, top))
    st.panelPos = { left: Math.round(left), top: Math.round(top) }
    try {
      panel.style.left = Math.round(left) + 'px'
      panel.style.top = Math.round(top) + 'px'
      panel.style.right = 'auto'
    } catch (e) {
      /* ignore */
    }
  }

  /** 记录面板当前位置（拖动结束）。 */
  function rememberPanelPos() {
    if (panel === null) return
    var rect = typeof panel.getBoundingClientRect === 'function' ? panel.getBoundingClientRect() : null
    var left = rect ? rect.left : parseFloat(panel.style.left)
    var top = rect ? rect.top : parseFloat(panel.style.top)
    if (left !== left || top !== top) return
    st.panelPos = { left: Math.round(left), top: Math.round(top) }
    persist()
  }

  // ────────────────────────────── 状态持久化 ──────────────────────────────

  /** 组装要落盘的状态（含播放进度/是否在播，用于重启续播）。 */
  function stateBody() {
    var time = 0
    if (video !== null) {
      try {
        if (isFinite(video.currentTime)) time = video.currentTime
      } catch (e) {
        /* ignore */
      }
    }
    return {
      source: st.source,
      danceupSort: st.danceupSort || 'pubdate',
      pgcMode: st.pgcMode,
      pgcFollowType: st.pgcFollowType,
      pgcSeasonType: st.pgcSeasonType,
      pgcOrder: st.pgcOrder,
      pgcPage: st.pgcPage,
      sourcePicked: st.sourcePicked === true,
      count: st.count,
      carousel: st.carousel,
      loop: st.loop === true,
      muted: st.muted,
      volume: st.volume,
      focusOff: st.focusOff,
      wallpaper: st.wallpaper === true,
      dm: st.dm === true,
      dmSize: st.dmSize,
      dmOpacity: st.dmOpacity,
      dmSpeed: st.dmSpeed,
      dmArea: st.dmArea,
      pid: Math.floor(Number(st.pid) || 1),
      surface: st.surface,
      veil: st.veil,
      veilLight: st.veilLight,
      fit: st.fit,
      preserveBg: st.preserveBg,
      rate: st.rate,
      launcher: st.launcher || null,
      panelPos: st.panelPos || null,
      tab: st.tab,
      resume: st.resume,
      // 下载保存目录（面板里设过的自定义目录，下次启动继续用，不再弹「另存为」）。
      downloadDir: st.downloadDir || '',
      // 是否每次下载都询问保存位置（复选框状态）。
      downloadAsk: st.downloadAsk === true,
      // 高清开关与清晰度选择要跨重启记住（登录态下才生效）。
      hd: st.hd === true,
      hdQuality: st.hdQuality,
      // MSE 诊断（排障用：最近状态 + 回退原因）。
      hdDiag: st.hdDiag || null,
      bvid: st.current && st.current.bvid ? st.current.bvid : '',
      // 番剧没有 bvid：续播必须按 epId 记（另一套键，不破坏 BV 续播）。
      pgc: st.current && st.current.pgc === true,
      epId: st.current && st.current.epId ? st.current.epId : 0,
      seasonId: st.current && st.current.seasonId ? st.current.seasonId : 0,
      epLabel: st.current && st.current.epLabel ? st.current.epLabel : '',
      trial: st.trial === true,
      fullDuration: st.fullDuration || 0,
      title: st.current && st.current.title ? st.current.title : '',
      playing: st.playing === true,
      time: Math.round(time * 10) / 10,
      // 诊断：重启后若续播/拖动仍有问题，看这几个值就能判断是拿不到时长还是 seek 失败。
      diag: {
        rs: video !== null ? video.readyState : null,
        dur: video !== null && isFinite(video.duration) ? video.duration : null,
        seekableEnd: (function () {
          try {
            if (video !== null && video.seekable && video.seekable.length > 0) return video.seekable.end(0)
          } catch (e) {
            /* ignore */
          }
          return null
        })(),
        cur: video !== null && isFinite(video.currentTime) ? video.currentTime : null,
        src: st.srcFallback ? 'proxy' : st.srcAbs !== '' ? 'direct' : 'proxy',
      },
    }
  }

  function postState(body, keepalive) {
    if (!ROUTES.state) return
    try {
      var init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      if (keepalive) init.keepalive = true
      var p = global.fetch(ROUTES.state, init)
      // 周期性遥测在 Host 未就绪/关闭时会 reject:不接住就是持续未处理 rejection 噪声
      if (p && typeof p.catch === 'function') p.catch(noop)
    } catch (e) {
      /* ignore */
    }
  }

  var persistTimer = null
  function persist() {
    if (!ROUTES.state) return
    if (persistTimer !== null) global.clearTimeout(persistTimer)
    persistTimer = global.setTimeout(function () {
      persistTimer = null
      postState(stateBody(), false)
    }, 500)
  }

  /** 关闭页面时立刻把进度发出去（keepalive 提高送达率）。 */
  function flushState() {
    if (!ROUTES.state) return
    postState(stateBody(), true)
  }

  function restoreState() {
    if (!ROUTES.state) return
    fetchJson(ROUTES.state, { cache: 'no-store' }).then(
      function (data) {
        var s = data && data.state
        if (!isObj(s)) return
        st.source =
          s.source === 'ranking' || s.source === 'danceup' || s.source === 'feed' || s.source === 'pgc' || s.source === 'popular'
            ? s.source
            : s.source === 'dance'
              ? 'danceup' // 旧版「舞蹈区」已移除，归并到宅舞区
              : st.source
        st.danceupSort = ['totalrank', 'click', 'pubdate', 'dm', 'stow'].indexOf(s.danceupSort) >= 0 ? s.danceupSort : 'pubdate'
        st.pgcMode = s.pgcMode === 'follow' || s.pgcMode === 'update' ? s.pgcMode : 'index'
        st.pgcFollowType = Number(s.pgcFollowType) === 2 ? 2 : 1
        st.pgcSeasonType = [1, 2, 3, 4, 5].indexOf(Number(s.pgcSeasonType)) >= 0 ? Number(s.pgcSeasonType) : 1
        st.pgcOrder = [0, 1, 2, 3].indexOf(Number(s.pgcOrder)) >= 0 ? Number(s.pgcOrder) : 0
        st.pgcPage = Math.max(1, Math.floor(Number(s.pgcPage) || 1))
        st.sourcePicked = s.sourcePicked === true
        st.count = num(s.count, st.count, 1, 30)
        st.carousel = s.carousel === true
        if (typeof s.loop === 'boolean') st.loop = s.loop
        // 互斥：两个都开时以「列表连播」为准（旧状态兼容）
        if (st.carousel && st.loop) st.loop = false
        st.muted = s.muted === true
        st.volume = num(s.volume, st.volume, 0, 1)
        st.veil = num(s.veil, st.veil, 0, 0.92)
        st.veilLight = num(s.veilLight, st.veilLight, 0, 0.92)
        st.surface = num(s.surface, st.surface, 0, 1)
        if (s.fit === 'cover' || s.fit === 'width') st.fit = s.fit
        if (typeof s.preserveBg === 'boolean') st.preserveBg = s.preserveBg
        st.rate = num(s.rate, st.rate, 0.25, 4)
        st.resume = s.resume !== false
        // 下载保存目录：记住用户设过的路径，下载时直接落盘（不再弹「另存为」）。
        st.downloadDir = typeof s.downloadDir === 'string' ? s.downloadDir.trim() : ''
        // 「每次询问」默认开（旧行为）；设过目录的老状态里没有这个键 → 若已有目录，视为不再询问。
        st.downloadAsk = typeof s.downloadAsk === 'boolean' ? s.downloadAsk : st.downloadDir === ''
        // 高清偏好恢复。
        st.hd = s.hd === true
        st.hdQuality = num(s.hdQuality, st.hdQuality, 1, 999)
        // 专注模式（隐藏画面）也是持久状态：上次退出时开着，重启后应当保持隐藏，
        // 而不是把画面直接亮出来。必须在 syncControls / 续播之前恢复。
        st.focusOff = s.focusOff === true
        // 分P与纯氛围静音墙纸也是持久状态。
        st.pid = Math.max(1, Math.floor(Number(s.pid) || 1))
        st.wallpaper = s.wallpaper === true
        st.dm = s.dm === true
        st.dmSize = num(s.dmSize, 100, 50, 200)
        st.dmOpacity = num(s.dmOpacity, 80, 10, 100)
        st.dmSpeed = num(s.dmSpeed, 100, 40, 250)
        st.dmArea = num(s.dmArea, 100, 25, 100)
        if (s.launcher) applyLauncherPos(s.launcher)
        if (s.panelPos) applyPanelPos(s.panelPos)
        if (typeof s.tab === 'string' && panelSetTab) panelSetTab(s.tab)
        // 续播输入：番剧按 epId（'ep<id>'），普通视频仍按 bvid。不要用 bvid 覆盖已恢复的
        // 番剧输入框（番剧 bvid 为空，会把输入框清空）。
        if (s.epId && Number(s.epId) > 0) {
          if (inputEl) inputEl.value = 'ep' + s.epId
        } else if (s.bvid && inputEl) inputEl.value = s.bvid
        syncControls()
        applyWallpaper()
        applyVeil()
        // 恢复出下载保存目录后，面板里那行「保存位置」要跟着变（含自定义/默认标记）。
        // 必须走 renderDirControls：只调 syncDirLine 的话复选框和按钮会停在默认态
        // （重启后「每次询问」明明是关的，按钮却还是灰的）。
        renderDirControls()
        // 来源策略可能依赖登录态（已登录默认首页推荐），两者都就绪后再定一次。
        applyDefaultSource()
        // 启动续播：只要记过视频就恢复它（含「暂停时退出」的情况）——上次在播就自动播，
        // 上次是暂停的就加载回原位但保持暂停，避免重启后视频丢失、点播放变成从列表重选。
        // 专注模式下不自动播、也不显示画面（loadAndPlay 会按 st.focusOff 处理）。
        if (st.resume && (s.bvid || s.epId)) {
          var resumeInput = s.epId && Number(s.epId) > 0 ? 'ep' + s.epId : s.bvid
          st.pendingSeek = num(s.time, 0, 0, 1e9)
          var wasPlaying = s.playing === true && !st.focusOff
          // 启动续播必须等登录态就绪(st.authReady 由 refreshAuth 置位,auth 路由缺失/
          // 失败也会置位,不会卡死):登录用户要走 DASH 才可 seek,否则续播位置会被
          // 不可 seek 的单文件钳回 0——正是「重启从头」的根因。原来的固定 60ms 早于
          // auth 响应,竞态下每次重启都踩中。
          var resumeWhenAuthReady = function () {
            if (!st.authReady) {
              global.setTimeout(resumeWhenAuthReady, 80)
              return
            }
            global.setTimeout(function () {
              loadAndPlay(resumeInput, { autoPlay: wasPlaying })
            }, 60)
          }
          resumeWhenAuthReady()
        }
        if (st.focusOff) setStatus('专注模式保持中（上次退出时开启），点「恢复显示」回来看', '')
      },
      noop,
    )
  }

  // ────────────────────────────── UI ──────────────────────────────

  function setStatus(text, level) {
    st.error = level === 'error' ? text : ''
    if (statusEl !== null) {
      statusEl.textContent = text
      statusEl.setAttribute('data-level', level || '')
    }
  }

  // ────────────────────────────── 下载当前视频 ──────────────────────────────
  // 宿主注册了 download 路由才可用（ROUTES.download 缺失时按钮禁用、调用优雅返回）。

  function dlAvailable() {
    return !!(ROUTES.download && (ROUTES.download.create || ROUTES.download.status))
  }

  function setDownloadLine(text, level) {
    if (dlStatusEl !== null) {
      dlStatusEl.textContent = text
      dlStatusEl.setAttribute('data-level', level || '')
    }
  }

  /** 当前实际会用到的保存目录：面板里设过的优先，否则宿主默认目录。 */
  function effectiveDownloadDir() {
    return String(st.downloadDir || dlDir || '')
  }

  /** 宿主是否支持目录树浏览（旧宿主没有 browse 路由）。 */
  function browseRoute() {
    return ROUTES.download && ROUTES.download.browse ? ROUTES.download.browse : ''
  }

  /**
   * 渲染下载区顶部的「当前生效说明」小字：
   *   每次询问 → 「每次询问」/「自动保存到默认目录」（无桌面环境不弹框）；
   *   否则 → 记住的目录路径。
   */
  function syncDirLine() {
    var ask = st.downloadAsk === true
    var eff = effectiveDownloadDir()
    var fallback = dlDir || '默认目录'
    var custom = !ask && String(st.downloadDir || '') !== ''
    if (dlDirEl !== null) {
      // 勾着「每次询问」时这条路径不会被用到：会弹框就说「每次询问」；
      // 不会弹框（Linux/WSL/Web 无头）就实话实说会存到宿主的默认目录。
      var shown = ask ? (dlDialog ? '每次询问' : fallback) : eff || '（默认）'
      dlDirEl.textContent = elidePath(shown, 30)
      dlDirEl.setAttribute('data-custom', custom ? '1' : '0')
      dlDirEl.setAttribute(
        'title',
        shown +
          '\n' +
          (ask
            ? dlDialog
              ? '每次下载都会弹「另存为」询问保存位置；取消勾选「每次询问保存位置」就会直接用下面记住的目录'
              : '当前环境不会弹「另存为」：每次下载自动保存到这里（去下面设一个目录也行）'
            : '下载直接保存到：' + shown + '（不再弹「另存为」）'),
      )
    }
  }

  /** 拉一次宿主保存目录 + 是否弹「另存为」的能力位（首次打开面板时/切目录后）。 */
  function loadDownloadDir() {
    if (!ROUTES.download || !ROUTES.download.list) return
    fetchJson(ROUTES.download.list, { cache: 'no-store' }).then(function (data) {
      if (!data || data.ok !== true) return
      if (data.dir) dlDir = String(data.dir)
      if (typeof data.dialog === 'boolean') dlDialog = data.dialog
      renderDirControls()
    }, noop)
  }

  /** 看起来像绝对路径（宿主侧还会再严格校验一次）。 */
  function looksAbsoluteDir(s) {
    var v = String(s || '').trim()
    if (!v) return false
    if (v === '~' || (v.charAt(0) === '~' && (v.charAt(1) === '/' || v.charAt(1) === '\\'))) return true
    if (/^[A-Za-z]:[\\/]/.test(v)) return true
    if (v.charAt(0) === '/') return true
    if (/^%[^%]+%/.test(v) || v.charAt(0) === '$') return true
    return false
  }

  function setDirHint(text, level) {
    if (dlDirHintEl !== null) {
      dlDirHintEl.textContent = text || ''
      dlDirHintEl.setAttribute('data-level', level || '')
    }
  }

  /**
   * 按当前状态刷新保存位置控件：
   *   - 勾了「每次询问」→ 输入框/选择/保存 置灰（这条路径此刻不会被用到）；
   *   - 否则显示记住的目录（没有就显示宿主默认目录）。
   */
  function renderDirControls() {
    var ask = st.downloadAsk === true
    var eff = effectiveDownloadDir()
    if (dlAskInput !== null) dlAskInput.checked = ask
    if (dlDirInput !== null) {
      dlDirInput.disabled = ask
      dlDirInput.setAttribute('data-dim', ask ? '1' : '0')
      // 输入框跟着「已保存的目录」走；**只有用户正在里面打字时**才别覆盖，
      // 否则恢复/切换后框里会显示宿主默认目录（点保存反而会把自定义目录改掉）。
      var typing = false
      try {
        typing = !!doc && doc.activeElement === dlDirInput
      } catch (e) {
        typing = false
      }
      if (ask || !typing) dlDirInput.value = eff
    }
    if (dlDirPickBtn !== null) {
      dlDirPickBtn.disabled = ask || !browseRoute()
      dlDirPickBtn.setAttribute('title', browseRoute() ? '在页面里挑一个目录（不用系统对话框，Web/Linux 也能用）' : '当前宿主不支持页面内浏览目录，直接在上面的框里填绝对路径')
    }
    if (dlDirSaveBtn !== null) dlDirSaveBtn.disabled = ask
    if (ask) closeDirTree()
    syncDirLine()
  }

  /** 校验输入框 → 绝对路径；非法返回 null（已经给出提示）。 */
  function dirFromInput() {
    var v = ''
    try {
      v = String(dlDirInput && dlDirInput.value != null ? dlDirInput.value : '').trim()
    } catch (e) {
      v = ''
    }
    if (v !== '' && !looksAbsoluteDir(v)) {
      setDirHint('需要绝对路径，例如 F:\\Downloads\\视频 或 ~/Videos', 'error')
      return null
    }
    return v
  }

  /** 点「保存」：把输入框里的目录记住并立刻生效（之后下载不再询问）。 */
  function saveDownloadSettings() {
    var v = dirFromInput()
    if (v === null) return false
    if (dlDirInput !== null) dlDirInput.value = v
    st.downloadDir = v
    if (v) st.downloadAsk = false // 设了目录就是要用它，自动取消「每次询问」
    persist()
    setDirHint('', '')
    renderDirControls()
    if (v) setDownloadLine('保存位置已设为：' + v + '（之后下载不再弹「另存为」）', 'ok')
    else
      setDownloadLine(
        dlDialog ? '未设置保存位置：每次下载都会询问' : '未设置保存位置：下载会自动保存到 ' + (dlDir || '默认目录'),
        'ok',
      )
    return true
  }

  /** 给 API/自动化用的直接赋值：'' = 清空并回到「每次询问」。 */
  function commitDownloadDir(value) {
    var v = String(value === null || value === undefined ? '' : value).trim()
    if (v !== '' && !looksAbsoluteDir(v)) {
      setDirHint('需要绝对路径，例如 F:\\Downloads\\视频 或 ~/Videos', 'error')
      return false
    }
    if (dlDirInput !== null) dlDirInput.value = v
    st.downloadDir = v
    st.downloadAsk = v === ''
    persist()
    setDirHint('', '')
    renderDirControls()
    if (v) setDownloadLine('保存位置已设为：' + v + '（之后下载不再弹「另存为」）', 'ok')
    else if (dlDialog) setDownloadLine('已恢复：每次下载时询问保存位置', 'ok')
    else setDownloadLine('已恢复：自动保存到 ' + (dlDir || '默认下载目录'), 'ok')
    return true
  }

  // ────────────────────── 目录树（页面内选路径，不弹系统对话框） ──────────────────────

  function openDirTree() {
    if (dlTreeEl === null) return
    if (!browseRoute()) {
      setDirHint('当前宿主不支持页面内浏览目录，直接在上面的框里填绝对路径', 'error')
      return
    }
    dlTreeOpen = true
    dlTreeEl.setAttribute('data-open', '1')
    setDirHint('', '')
    var start = ''
    try {
      start = String(dlDirInput && dlDirInput.value != null ? dlDirInput.value : '').trim()
    } catch (e) {
      start = ''
    }
    browseDir(start || effectiveDownloadDir())
  }

  function closeDirTree() {
    dlTreeOpen = false
    if (dlTreeEl !== null) dlTreeEl.setAttribute('data-open', '0')
  }

  function toggleDirTree() {
    if (dlTreeOpen) closeDirTree()
    else openDirTree()
  }

  /** 拉一层目录（p 为空 → 返回浏览起点）。 */
  function browseDir(p) {
    var r = browseRoute()
    dlTreeLoading = true
    dlTreeError = ''
    renderDirTree()
    if (!r) {
      dlTreeLoading = false
      dlTreeError = '当前宿主不支持页面内浏览目录'
      renderDirTree()
      return
    }
    fetchJson(r + '?path=' + encodeURIComponent(p || ''), { cache: 'no-store' }).then(
      function (data) {
        dlTreeLoading = false
        if (!dlTreeOpen || dlTreeEl === null) return // 用户已经关掉了：丢弃过期响应
        if (!data || data.ok !== true) {
          dlTreeError = (data && data.error) || '列目录失败'
          renderDirTree()
          return
        }
        dlTreePath = String(data.path || '')
        dlTreeParent = data.parent ? String(data.parent) : null
        dlTreeRoots = Array.isArray(data.roots) ? data.roots : []
        dlTreeDirs = Array.isArray(data.dirs) ? data.dirs : []
        dlTreeError = data.error ? String(data.error) : ''
        dlTreeTruncated = data.truncated === true
        renderDirTree()
      },
      function (error) {
        dlTreeLoading = false
        if (!dlTreeOpen || dlTreeEl === null) return
        dlTreeError = '列目录失败：' + (error && error.message ? error.message : error)
        renderDirTree()
      },
    )
  }

  /** 树里的一行（按钮，键盘也能点）。 */
  function treeRow(label, cls, onClick, disabled) {
    var b = el('button', 'dsbili-btn dsbili-dl-treebtn ' + cls, label)
    if (disabled) b.disabled = true
    b.addEventListener('click', onClick)
    return b
  }

  /** 重建目录树 DOM（每次导航都重画，结构简单不容易出错）。 */
  function renderDirTree() {
    if (dlTreeEl === null) return
    dlTreeEl.textContent = ''

    var head = el('div', 'dsbili-dl-treehead')
    var nav = el('div', 'dsbili-dl-treenav')
    var upBtn = treeRow('↑ 上级', 'dsbili-dl-treeup', function () {
      if (dlTreeParent) browseDir(dlTreeParent)
    }, !dlTreeParent || dlTreeLoading)
    upBtn.id = 'dsbili-dl-tree-up'
    nav.appendChild(upBtn)
    var rootsBtn = treeRow('⌂ 起点', 'dsbili-dl-treeroots', function () {
      browseDir('')
    }, dlTreeLoading)
    rootsBtn.id = 'dsbili-dl-tree-roots'
    nav.appendChild(rootsBtn)
    head.appendChild(nav)
    // 当前路径单独占一行：按钮行 + 长路径挤在一起谁也看不清
    var pathEl = el('span', 'dsbili-dl-treepath', elidePath(dlTreePath, 44) || '选择起点')
    pathEl.setAttribute('title', dlTreePath || '')
    head.appendChild(pathEl)
    dlTreeEl.appendChild(head)

    var list = el('div', 'dsbili-dl-treelist')
    if (dlTreeLoading) {
      list.appendChild(el('div', 'dsbili-dl-treeempty', '读取中…'))
    } else {
      // 提示（如「该目录还不存在，已跳到最近上级」）不挡住下面的可浏览列表
      if (dlTreeError) list.appendChild(el('div', 'dsbili-dl-treeempty', dlTreeError))
      if (!dlTreePath) {
        if (!dlTreeRoots.length) {
          if (!dlTreeError) list.appendChild(el('div', 'dsbili-dl-treeempty', '没有可浏览的起点'))
        }
        for (var i = 0; i < dlTreeRoots.length; i += 1) {
          list.appendChild(dirTreeRow(dlTreeRoots[i], '🗂 '))
        }
      } else if (dlTreeDirs.length) {
        for (var j = 0; j < dlTreeDirs.length; j += 1) {
          list.appendChild(dirTreeRow(dlTreeDirs[j], '📁 '))
        }
      } else if (!dlTreeError) {
        list.appendChild(el('div', 'dsbili-dl-treeempty', '这个目录下没有子目录'))
      }
      if (dlTreeTruncated) list.appendChild(el('div', 'dsbili-dl-treeempty', '目录太多，只显示前 400 项'))
    }
    dlTreeEl.appendChild(list)

    var foot = el('div', 'dsbili-dl-treefoot')
    var useBtn = treeRow('✓ 用这个目录', 'dsbili-dl-treeuse', function () {
      useTreeDir()
    }, !dlTreePath || dlTreeLoading)
    useBtn.id = 'dsbili-dl-tree-use'
    foot.appendChild(useBtn)
    var closeBtn = treeRow('关闭', 'dsbili-dl-treeclose', closeDirTree)
    closeBtn.id = 'dsbili-dl-tree-close'
    foot.appendChild(closeBtn)
    dlTreeEl.appendChild(foot)
  }

  /** 树里一个目录项：点一下进入（点根目录项则从该根开始）。 */
  function dirTreeRow(item, icon) {
    var p = String((item && item.path) || '')
    var name = String((item && item.name) || p)
    var row = treeRow(icon + name, 'dsbili-dl-treerow', function () {
      browseDir(p)
    })
    row.setAttribute('data-path', p)
    row.setAttribute('title', p)
    return row
  }

  /** 「用这个目录」：填进输入框并立刻保存（不用再点一次保存）。 */
  function useTreeDir() {
    if (!dlTreePath) return
    if (dlDirInput !== null) dlDirInput.value = dlTreePath
    closeDirTree()
    saveDownloadSettings()
  }

  /**
   * 路径太长时只显示尾部（前面加省略号）。比 CSS 的 direction:rtl 靠谱——
   * 那个会把 `F:\Downloads` 按 bidi 规则重排成 `\F…`，看着像乱码。
   */
  function elidePath(p, max) {
    var s = String(p === null || p === undefined ? '' : p)
    var n = Number(max) > 8 ? Number(max) : 30
    if (s.length <= n) return s
    return '…' + s.slice(s.length - (n - 1))
  }

  /** 取路径里的文件名（兼容 / 与 \）。 */
  function fileNameOf(p) {
    if (!p) return ''
    var s = String(p)
    var i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
    return i >= 0 ? s.slice(i + 1) : s
  }

  /** 进度百分比；total 不可用（<=0）时返回 '-'。 */
  function downloadPct(t) {
    var total = Number(t && t.total) || 0
    var received = Number(t && t.received) || 0
    if (total <= 0) return '-'
    var p = Math.floor((received / total) * 100)
    if (p < 0) p = 0
    if (p > 100) p = 100
    return p
  }

  /** 字节数 → 人类可读（1.2 MB / 830 KB / 512 B）。 */
  function formatBytes(n) {
    var v = Number(n) || 0
    if (v <= 0) return '0 B'
    if (v < 1024) return Math.round(v) + ' B'
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB'
    if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB'
    return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB'
  }

  /**
   * 已下载/总大小 + 速度。速度用相邻两次轮询（约 1s）的字节差估算，
   * 首次没有基准值就不显示速度，避免给出假数字。
   */
  function downloadDetail(t) {
    var received = Number(t && t.received) || 0
    var total = Number(t && t.total) || 0
    var now = Date.now()
    if (dlPrev.at > 0 && now > dlPrev.at && received > dlPrev.received) {
      // 只在字节真的增长时刷新速度；两段（视频轨→音频轨）切换时 received
      // 会回到第二段的起点，此时保留上一段的速度，别让它闪成空白。
      dlSpeed = (received - dlPrev.received) / ((now - dlPrev.at) / 1000)
    }
    if (now > dlPrev.at) dlPrev = { at: now, received: received }
    var text = formatBytes(received)
    if (total > 0) text += ' / ' + formatBytes(total)
    if (dlSpeed > 0) text += ' · ' + formatBytes(dlSpeed) + '/s'
    return text
  }

  /** 当前阶段已等待的秒数（queued/muxing 用；同一阶段内持续增长）。 */
  function stageSeconds(status) {
    var now = Date.now()
    if (dlStageStatus !== status || dlStageAt <= 0) {
      dlStageStatus = status
      dlStageAt = now
      return 0
    }
    return Math.max(0, Math.round((now - dlStageAt) / 1000))
  }

  // ────────────────────────────── ffmpeg（高清下载合轨）──────────────────────────────

  function ffmpegRoutes() {
    return ROUTES.ffmpeg && ROUTES.ffmpeg.status ? ROUTES.ffmpeg : null
  }

  function setFfmpegLine(text, level) {
    if (ffmpegStatusEl !== null) {
      ffmpegStatusEl.textContent = text
      ffmpegStatusEl.setAttribute('data-level', level || '')
    }
  }

  /** 渲染 ffmpeg 状态行/按钮（未就绪时给一键下载）。 */
  function syncFfmpegUi() {
    if (ffmpegStatusEl === null || ffmpegBtn === null) return
    var info = ffmpegInfo || {}
    var inst = info.install || {}
    if (inst.state === 'downloading') {
      var pct = Number(inst.total) > 0 ? Math.min(100, Math.floor((Number(inst.received) / Number(inst.total)) * 100)) : -1
      setFfmpegLine(
        '下载 ffmpeg ' + (pct >= 0 ? pct + '%' : formatBytes(inst.received)) + (Number(inst.total) > 0 ? ' · ' + formatBytes(inst.total) : ''),
        '',
      )
      ffmpegBtn.textContent = '✕ 取消下载'
      ffmpegBtn.disabled = false
      return
    }
    if (inst.state === 'verifying') {
      setFfmpegLine('校验 ffmpeg…', '')
      ffmpegBtn.textContent = '✕ 取消下载'
      ffmpegBtn.disabled = false
      return
    }
    if (info.found) {
      setFfmpegLine('ffmpeg 已就绪：高清下载会自动合轨成单个 mp4', 'ok')
      ffmpegBtn.textContent = '✓ 已就绪'
      ffmpegBtn.disabled = true
      if (ffmpegStatusEl !== null) ffmpegStatusEl.setAttribute('title', String(info.path || ''))
      return
    }
    var hint = '未检测到 ffmpeg：高清下载会分别保存视频/音频两个文件'
    if (inst.state === 'error' && inst.error) hint += '（上次下载失败：' + inst.error + '）'
    setFfmpegLine(hint, inst.state === 'error' ? 'error' : '')
    ffmpegBtn.textContent = '⬇ 下载 ffmpeg（约 30MB）'
    ffmpegBtn.disabled = false
    if (ffmpegStatusEl !== null) {
      ffmpegStatusEl.setAttribute(
        'title',
        '一键下载地址：' + String(info.downloadUrl || '') + '\n也可以手动下载后放到：' + String(info.managedPath || ''),
      )
    }
  }

  /** 拉一次 ffmpeg 状态。 */
  function loadFfmpegStatus() {
    var r = ffmpegRoutes()
    if (!r) return
    fetchJson(r.status, { cache: 'no-store' }).then(
      function (data) {
        if (!data || data.ok !== true) return
        ffmpegInfo = data
        syncFfmpegUi()
      },
      function () {
        /* 探测失败就当没有 */
      },
    )
  }

  function stopFfmpegPoll() {
    if (ffmpegPollTimer !== null) {
      try {
        global.clearTimeout(ffmpegPollTimer)
      } catch (e) {
        /* ignore */
      }
      ffmpegPollTimer = null
    }
  }

  /** 轮询安装进度；done/error/cancelled 后停并刷新。 */
  function pollFfmpegInstall() {
    var r = ffmpegRoutes()
    if (!r || !r.install) return
    stopFfmpegPoll()
    ffmpegPollTimer = global.setTimeout(function () {
      ffmpegPollTimer = null
      fetchJson(r.install, { cache: 'no-store' }).then(
        function (data) {
          if (!data || data.ok !== true) {
            stopFfmpegPoll()
            return
          }
          if (ffmpegInfo) ffmpegInfo.install = data
          else ffmpegInfo = { install: data }
          syncFfmpegUi()
          if (data.state === 'downloading' || data.state === 'verifying') {
            pollFfmpegInstall()
          } else {
            loadFfmpegStatus()
          }
        },
        function () {
          stopFfmpegPoll()
        },
      )
    }, 900)
  }

  /** 点按钮：没装 → 一键下载；下载中 → 取消。 */
  function toggleFfmpegInstall() {
    var r = ffmpegRoutes()
    if (!r || !r.install) {
      setFfmpegLine('当前环境不支持自动下载 ffmpeg', 'error')
      return
    }
    var inst = ffmpegInfo && ffmpegInfo.install ? ffmpegInfo.install : null
    if (inst && (inst.state === 'downloading' || inst.state === 'verifying')) {
      fetchJson(r.install, { method: 'DELETE' }).then(
        function () {
          loadFfmpegStatus()
        },
        function () {
          loadFfmpegStatus()
        },
      )
      return
    }
    setFfmpegLine('开始下载 ffmpeg…', '')
    fetchJson(r.install, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(
      function (data) {
        if (ffmpegInfo) ffmpegInfo.install = data
        else ffmpegInfo = { install: data }
        syncFfmpegUi()
        pollFfmpegInstall()
      },
      function (error) {
        setFfmpegLine('下载 ffmpeg 失败：' + (error && error.message ? error.message : error), 'error')
      },
    )
  }

  function renderDownloadTask(t) {
    if (!t) return
    var tag = t.quality === 'audio' ? '音频' : t.height ? String(t.height) + 'P' : ''
    // 番剧任务：状态行带上集名（用户一眼知道下的是第几话），试看片段由 t.note 标注。
    var epTag = t.pgc === true && t.epTitle ? String(t.epTitle) + ' · ' : ''
    var status = String(t.status || '')
    if (status === 'done') {
      dlStageStatus = ''
      dlStageAt = 0
      var size = Number(t.total) > 0 ? Number(t.total) : Number(t.received) || 0
      var multi = Array.isArray(t.paths) && t.paths.length > 1
      if (multi) {
        setDownloadLine(
          epTag +
            '已保存 ' +
            (tag ? tag + ' ' : '') +
            '视频+音频两个文件: ' +
            fileNameOf(t.paths[0]) +
            ' / ' +
            fileNameOf(t.paths[1]) +
            (t.note ? '（' + t.note + '）' : ''),
          'ok',
        )
        if (dlStatusEl !== null) dlStatusEl.setAttribute('title', '完整路径：\n' + t.paths.join('\n'))
      } else {
        setDownloadLine(
          epTag +
            '已保存: ' +
            fileNameOf(t.path) +
            (tag && t.quality !== 'audio' ? '（' + tag + '）' : '') +
            (size > 0 ? '（' + formatBytes(size) + '）' : '') +
            (t.note ? ' · ' + t.note : ''),
          'ok',
        )
        if (dlStatusEl !== null) dlStatusEl.setAttribute('title', '完整路径：' + String(t.path || ''))
      }
    } else if (status === 'error') {
      dlStageStatus = ''
      dlStageAt = 0
      setDownloadLine(epTag + '下载失败: ' + (t.error || '未知原因'), 'error')
    } else if (status === 'cancelled') {
      dlStageStatus = ''
      dlStageAt = 0
      setDownloadLine(epTag + '已取消下载' + (t.error && t.error !== '已取消' ? '（' + t.error + '）' : '（半成品已清理）'), '')
    } else if (status === 'queued') {
      var qs = stageSeconds('queued')
      setDownloadLine(epTag + '排队中…' + (tag ? '（' + tag + '）' : '') + (qs >= 3 ? ' 已等待 ' + qs + ' 秒' : ''), '')
    } else if (status === 'muxing') {
      // 合轨是本地 ffmpeg -c copy，通常 1~2 秒；超过几秒要看得出是在等它，而不是面板没刷新。
      var ms = stageSeconds('muxing')
      setDownloadLine(epTag + '合轨中（ffmpeg -c copy）…' + (tag ? ' ' + tag : '') + (ms >= 3 ? ' 已等待 ' + ms + ' 秒' : ''), '')
    } else if (status === 'extracting') {
      // 只下音频但视频没有独立音轨：整段 mp4 下完后用 ffmpeg 抽音轨
      var xs = stageSeconds('extracting')
      setDownloadLine(epTag + '提取音频中（ffmpeg）…' + (xs >= 3 ? ' 已等待 ' + xs + ' 秒' : ''), '')
    } else {
      dlStageStatus = ''
      dlStageAt = 0
      // total 未知（还没拿到 content-length）时不显示假百分比，只显示已下载量与速度。
      var pct = downloadPct(t)
      var detail = downloadDetail(t)
      setDownloadLine(epTag + '下载中' + (tag ? '（' + tag + '）' : '') + (pct === '-' ? '' : ' ' + pct + '%') + ' · ' + detail, '')
    }
  }

  function stopDownloadPoll() {
    if (dlTimer !== null) {
      try {
        global.clearTimeout(dlTimer)
      } catch (e) {
        /* ignore */
      }
      dlTimer = null
    }
  }

  /** 任务结束（done/error/cancelled）后的收尾：停轮询、按钮恢复成「下载当前」。 */
  function finishDownloadTask() {
    stopDownloadPoll()
    dlTaskId = null
    dlStageStatus = ''
    dlStageAt = 0
    syncDownloadButton()
  }

  /**
   * 下载期间轮询宿主，**任何非终态都继续**（downloading / queued / muxing）。
   * 曾经只对 downloading/queued 续轮询：状态一旦跳到 muxing 就再也不拉，
   * 合轨完成后面板会永远停在「合轨中」+「✕ 取消下载」。
   * 首轮用更短的延迟：整条链路（下载 1~2s + 合轨）可能不到一秒半。
   */
  function pollDownload(delay) {
    if (!dlTaskId || !ROUTES.download || !ROUTES.download.status) return
    stopDownloadPoll()
    var wait = typeof delay === 'number' ? delay : DL_POLL_MS
    dlTimer = global.setTimeout(function () {
      dlTimer = null
      var id = dlTaskId
      if (!id) return
      fetchJson(ROUTES.download.status + '?id=' + encodeURIComponent(id), { cache: 'no-store' }).then(
        function (data) {
          // 期间用户点了取消/换了任务：这次响应已过期，别覆盖新的状态行。
          if (!dlTaskId || dlTaskId !== id) return
          if (!data || data.ok !== true) {
            setDownloadLine((data && data.error) || '查询下载状态失败', 'error')
            finishDownloadTask()
            return
          }
          var task = data.task || {}
          renderDownloadTask(task)
          var s = String(task.status || '')
          if (s === 'done' || s === 'error' || s === 'cancelled') {
            finishDownloadTask()
            return
          }
          pollDownload(s === 'muxing' || s === 'queued' ? DL_MUX_POLL_MS : DL_POLL_MS)
        },
        function () {
          if (!dlTaskId || dlTaskId !== id) return
          setDownloadLine('查询下载状态失败', 'error')
          finishDownloadTask()
        },
      )
    }, wait)
  }

  /** 单独回查一次任务真实状态（不接管轮询），用于「点取消时任务其实已经结束」的兜底。 */
  function refreshDownloadOnce(id, failText) {
    if (!id || !ROUTES.download || !ROUTES.download.status) {
      setDownloadLine(failText || '已取消下载', '')
      return
    }
    fetchJson(ROUTES.download.status + '?id=' + encodeURIComponent(id), { cache: 'no-store' }).then(
      function (data) {
        if (data && data.ok === true && data.task) renderDownloadTask(data.task)
        else setDownloadLine(failText || '已取消下载', '')
      },
      function () {
        setDownloadLine(failText || '已取消下载', '')
      },
    )
  }

  /**
   * 下载当前视频。
   * @param {'video'|'audio'} [mode] 'audio' = 只下音频（.m4a，不画视频轨）
   */
  function startDownloadCurrent(mode) {
    var audioOnly = mode === 'audio'
    if (!dlAvailable()) {
      setDownloadLine('当前环境不支持下载', 'error')
      return
    }
    // 已有任务在跑（排队/下载中）再点 = 中途取消。
    if (dlTaskId) {
      cancelDownloadCurrent()
      return
    }
    var isPgc = !!(st.current && st.current.pgc === true && st.current.epId)
    if (!st.current || (!st.current.bvid && !isPgc)) {
      setDownloadLine('当前没有可下载的视频/番剧集', 'error')
      return
    }
    if (dlBtn !== null) dlBtn.disabled = true
    if (dlAudioBtn !== null) dlAudioBtn.disabled = true
    dlPrev = { at: 0, received: 0 } // 重置速度基准，避免沿用上一次下载的数字
    dlSpeed = 0
    dlStageStatus = ''
    dlStageAt = 0
    // 按当前正在播放的画质下载：高清（MSE）时把分轨索引/高度带给宿主，
    // 宿主会按该清晰度取 DASH 分轨（有 ffmpeg 则合轨成单 mp4，否则分别存视频/音频轨）。
    // 只下音频时画质参数只影响取哪条音轨，宿主不关心视频轨。
    var quality = { mode: st.hdEffective && dashPlayer !== null ? 'hd' : 'single' }
    if (quality.mode === 'hd') {
      quality.videoIndex = st.dashVideoIndex
      quality.audioIndex = st.dashAudioIndex
      quality.qn = st.hdQuality
      var curQ = st.current && Array.isArray(st.hdQualities) ? st.hdQualities : []
      var hit = null
      for (var qi = 0; qi < curQ.length; qi += 1) {
        if (Number(curQ[qi].index) === Number(st.dashVideoIndex)) hit = curQ[qi]
      }
      quality.height = hit ? Number(hit.height) || 0 : Number(st.current && st.current.height) || 0
    }
    // 勾了「每次询问」→ 不传 dir（走系统「另存为」；没桌面时由宿主自动存默认目录）；
    // 否则用记住的目录直接落盘，不弹任何窗口。
    var saveDir = st.downloadAsk === true ? '' : String(st.downloadDir || '').trim()
    // PGC：状态行显示「第N话 · 小标题」，试看片段加「（试看）」，避免下完才发现只有几分钟。
    var epTag = isPgc
      ? (st.current.epLabel || '第' + (Number(st.current.epIndex) || st.pid) + '话') +
        (st.current.longTitle ? ' · ' + st.current.longTitle : '') +
        ' '
      : ''
    var qTag = audioOnly ? '（.m4a 音频）' : quality.height ? '（' + quality.height + 'P）' : ''
    if (isPgc && st.current.trial === true) qTag += '（试看片段）'
    var what = audioOnly ? '音频' : ''
    if (saveDir) setDownloadLine(epTag + '保存' + what + '到 ' + saveDir + '…' + qTag, '')
    else if (!dlDialog) setDownloadLine(epTag + what + '正在保存到 ' + (dlDir || '默认下载目录') + '…' + qTag, '')
    else setDownloadLine(epTag + '请在弹出的窗口选择' + what + '保存位置…' + qTag, '')
    var dlBody = {
      pid: st.pid || 1,
      quality: quality,
      dir: saveDir,
      mode: audioOnly ? 'audio' : 'video',
    }
    if (isPgc) dlBody.ep = st.current.epId
    else dlBody.bvid = st.current.bvid
    fetchJson(ROUTES.download.create, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dlBody),
    }).then(
      function (data) {
        if (!data || data.ok !== true) {
          setDownloadLine((data && data.error) || '下载请求失败', 'error')
          syncDownloadButton()
          return
        }
        if (data.cancelled === true) {
          // 用户在保存框点了取消：不算错误，安静回到可再次点击的状态。
          setDownloadLine('已取消（未下载）', '')
          syncDownloadButton()
          return
        }
        dlTaskId = data.id
        renderDownloadTask(data.task)
        syncDownloadButton()
        // 极短的下载/已被宿主判终态时别再多轮询一次（POST 返回的就是终态）。
        var postStatus = String((data.task && data.task.status) || '')
        if (postStatus === 'done' || postStatus === 'error' || postStatus === 'cancelled') {
          finishDownloadTask()
          renderDownloadTask(data.task)
          return
        }
        // 首轮很快拉一次：整个下载可能 1~2 秒就结束，1 秒一拉会整段进度都看不到。
        pollDownload(150)
      },
      function (error) {
        setDownloadLine('下载请求失败：' + (error && error.message ? error.message : error), 'error')
        syncDownloadButton()
      },
    )
  }

  /** 中途取消：DELETE /download?id=；宿主断开 HTTP、清理 .part 半成品。 */
  function cancelDownloadCurrent() {
    if (!dlTaskId || !ROUTES.download || !ROUTES.download.status) return
    var id = dlTaskId
    dlTaskId = null
    stopDownloadPoll()
    setDownloadLine('正在取消…', '')
    fetchJson(ROUTES.download.status + '?id=' + encodeURIComponent(id), { method: 'DELETE' }).then(
      function (data) {
        if (data && data.ok === true) {
          setDownloadLine('已取消下载（半成品已清理）', '')
          syncDownloadButton()
          return
        }
        // 404 = 任务已经自己结束了（多半是刚下完/合轨完）：别再谎报「已取消」，
        // 回查一次真实状态，面板才会显示「已保存」。
        syncDownloadButton()
        refreshDownloadOnce(id, '已取消下载')
      },
      function () {
        setDownloadLine('已取消下载', '')
        syncDownloadButton()
      },
    )
  }

  function syncDownloadButton() {
    var avail = dlAvailable() && !!st.current
    // 有任务在跑 → 主按钮变「取消」，音频按钮禁用；否则两个都能点。
    if (dlBtn !== null) {
      if (dlTaskId) {
        dlBtn.textContent = '✕ 取消下载'
        dlBtn.disabled = !dlAvailable()
      } else {
        dlBtn.textContent = '⬇ 下载视频'
        dlBtn.disabled = !avail
      }
    }
    if (dlAudioBtn !== null) {
      dlAudioBtn.textContent = '🎵 仅音频'
      dlAudioBtn.disabled = !!dlTaskId || !avail
    }
  }

  function updateNow() {
    if (titleEl !== null) {
      if (!st.current) titleEl.textContent = '未播放'
      else if (st.current.pgc === true) {
        var pgcTitle = st.current.title || '番剧'
        titleEl.textContent = st.current.epTitle ? pgcTitle + ' · ' + st.current.epTitle : pgcTitle
      } else titleEl.textContent = st.current.title || '（无标题）'
    }
    if (metaEl !== null) {
      if (st.current) {
        var parts = []
        if (st.current.pgc === true) {
          // 番剧没有 bvid：用「分组/第N话 + 时长（试看）+ 画质 + ep号」替代。
          if (st.current.section === true) {
            if (st.current.sectionTitle) parts.push(st.current.sectionTitle)
            parts.push(st.current.epLabel || '预告')
          } else {
            parts.push(st.current.epLabel || '第' + (Number(st.current.epIndex) || st.pid) + '话')
          }
          var pgcDur = Number(st.current.duration) || 0
          if (pgcDur > 0) parts.push(formatTime(pgcDur) + (st.current.trial === true ? '（试看）' : ''))
          if (st.current.height) parts.push(String(st.current.height) + 'P')
          else if (st.current.quality) parts.push(String(st.current.quality))
          parts.push('ep' + st.current.epId)
        } else {
          if (st.current.owner) parts.push(st.current.owner)
          if (st.current.duration) parts.push(formatTime(st.current.duration))
          if (st.current.quality) parts.push(st.current.quality + 'P')
          parts.push(st.current.bvid)
        }
        metaEl.textContent = parts.join(' · ')
      } else {
        metaEl.textContent = '输入 BV 号 / 番剧链接开始'
      }
    }
    // 详情/总长一变就同步进度条刻度：否则首帧元数据还没来时进度条停在 0/100，
    // 试看片段的总长也要立刻显示成试看时长（不是整季/正片时长）。
    updateProgressUi()
  }

  /** 番剧来源下的模式/分类/排序/换一批（source≠pgc 时隐藏）。 */
  function renderPgcBar() {
    if (pgcBar === null) return
    if (st.source !== 'pgc') {
      if (pgcBarSig !== 'hidden') {
        pgcBarSig = 'hidden'
        pgcBar.textContent = ''
        pgcBar.setAttribute('hidden', '')
      }
      return
    }
    // syncButtons 会被频繁调用；签名没变就不重建，避免播放结束/切P 时无谓的 DOM 重建。
    var sig = [
      st.pgcMode,
      st.pgcFollowType,
      st.pgcSeasonType,
      st.pgcOrder,
      st.queueBusy ? 'busy' : 'idle',
    ].join('|')
    if (sig === pgcBarSig) return
    pgcBarSig = sig
    pgcBar.textContent = ''
    pgcBar.removeAttribute('hidden')
    var modeRow = el('div', 'dsbili-btnrow')
    var modes = [
      { id: 'follow', label: '正在追' },
      { id: 'update', label: '最近更新' },
      { id: 'index', label: '索引' },
    ]
    for (var mi = 0; mi < modes.length; mi += 1) {
      ;(function (m) {
        var btn = el('button', 'dsbili-btn', m.label)
        btn.setAttribute('data-pgc-mode', m.id)
        btn.setAttribute('data-on', st.pgcMode === m.id ? '1' : '0')
        btn.addEventListener('click', function () {
          if (st.pgcMode === m.id) return
          st.pgcMode = m.id
          st.pgcPage = 1
          syncButtons()
          loadQueue()
          persist()
        })
        modeRow.appendChild(btn)
      })(modes[mi])
    }
    pgcBar.appendChild(modeRow)

    var catRow = el('div', 'dsbili-btnrow')
    var cats =
      st.pgcMode === 'follow'
        ? [
            { v: 1, label: '番剧' },
            { v: 2, label: '影视' },
          ]
        : [
            { v: 1, label: '番剧' },
            { v: 2, label: '电影' },
            { v: 3, label: '纪录片' },
            { v: 4, label: '国创' },
            { v: 5, label: '电视剧' },
          ]
    var currentCat = st.pgcMode === 'follow' ? Number(st.pgcFollowType) : Number(st.pgcSeasonType)
    for (var ci = 0; ci < cats.length; ci += 1) {
      ;(function (c) {
        var btn = el('button', 'dsbili-btn', c.label)
        btn.setAttribute('data-pgc-cat', String(c.v))
        btn.setAttribute('data-on', currentCat === c.v ? '1' : '0')
        btn.addEventListener('click', function () {
          if (currentCat === c.v) return
          if (st.pgcMode === 'follow') st.pgcFollowType = c.v
          else st.pgcSeasonType = c.v
          st.pgcPage = 1
          syncButtons()
          loadQueue()
          persist()
        })
        catRow.appendChild(btn)
      })(cats[ci])
    }
    pgcBar.appendChild(catRow)

    var ctrl = el('div', 'dsbili-btnrow')
    if (st.pgcMode === 'index') {
      var sel = el('select', 'dsbili-sort')
      sel.setAttribute('title', '排序：综合 / 最多播放 / 最近更新 / 最高评分')
      var orders = [
        { v: 0, label: '综合排序' },
        { v: 1, label: '最多播放' },
        { v: 2, label: '最近更新' },
        { v: 3, label: '最高评分' },
      ]
      for (var oi = 0; oi < orders.length; oi += 1) {
        var opt = el('option', '', orders[oi].label)
        opt.value = String(orders[oi].v)
        sel.appendChild(opt)
      }
      sel.value = String(Number(st.pgcOrder) || 0)
      sel.addEventListener('change', function () {
        st.pgcOrder = Number(sel.value) || 0
        st.pgcPage = 1
        syncButtons()
        loadQueue()
        persist()
      })
      ctrl.appendChild(sel)
    }
    var moreBtn = el('button', 'dsbili-btn', '换一批')
    moreBtn.setAttribute('title', '拉取下一页；到底后回到第一页')
    moreBtn.disabled = st.queueBusy
    moreBtn.addEventListener('click', function () {
      st.pgcPage = st.pgcHasMore ? st.pgcPage + 1 : 1
      syncButtons()
      loadQueue()
      persist()
    })
    ctrl.appendChild(moreBtn)
    pgcBar.appendChild(ctrl)
  }

  function syncButtons() {
    // 互斥不变量自愈:单曲循环与列表连播在任何入口(toggle/恢复/未来新代码)都不允许
    // 同时为真——以「列表连播」优先(与 onEnded 的收尾顺序一致)。正常流程无感。
    if (st.loop && st.carousel) st.loop = false
    if (nowLabelEl !== null) {
      nowLabelEl.textContent = st.current ? (st.playing ? '正在播放' : '已暂停') : '未播放'
      nowLabelEl.setAttribute('data-on', st.current ? '1' : '0')
    }
    if (playBtn !== null) {
      playBtn.textContent = st.playing ? '⏸ 暂停' : '▶ 播放'
      playBtn.setAttribute('aria-pressed', st.playing ? 'true' : 'false')
    }
    if (muteBtn !== null) {
      // 只留喇叭图标（文案在 title 里），放音量行右侧
      muteBtn.textContent = st.muted ? '🔇' : '🔊'
      muteBtn.setAttribute('title', st.muted ? '已静音，点击开启声音' : '点击静音')
      muteBtn.setAttribute('data-on', st.muted ? '0' : '1')
      muteBtn.setAttribute('aria-pressed', st.muted ? 'false' : 'true')
    }
    if (fitBtn !== null) fitBtn.textContent = st.fit === 'cover' ? '显示: 铺满' : '显示: 完整'
    if (bgBtn !== null) bgBtn.textContent = st.preserveBg ? '背景: 保留' : '背景: 留空'
    if (miniPlayBtn !== null) miniPlayBtn.textContent = st.playing ? '⏸' : '▶'
    if (clearBtn !== null) clearBtn.setAttribute('data-on', st.clear ? '1' : '0')
    if (settingsClearBtn !== null) settingsClearBtn.setAttribute('data-on', st.clear ? '1' : '0')
    if (miniFocusBtn !== null) miniFocusBtn.setAttribute('data-on', st.focusOff ? '1' : '0')
    if (rateVal !== null) rateVal.textContent = String(st.rate) + 'x'
    for (var rbi = 0; rbi < rateButtons.length; rbi += 1) {
      var rb = rateButtons[rbi]
      rb.setAttribute('data-on', Number(rb.getAttribute('data-rate')) === st.rate ? '1' : '0')
    }
    if (carouselBtn !== null) {
      carouselBtn.setAttribute('aria-pressed', st.carousel ? 'true' : 'false')
      carouselBtn.setAttribute('data-on', st.carousel ? '1' : '0')
    }
    if (loopBtn !== null) {
      loopBtn.setAttribute('aria-pressed', st.loop ? 'true' : 'false')
      loopBtn.setAttribute('data-on', st.loop ? '1' : '0')
      // 文案固定（开关状态用 data-on 高亮），避免「循环关」这种让人困惑的字样
      loopBtn.textContent = '🔂 单曲循环'
    }
    if (focusBtn !== null) {
      focusBtn.textContent = st.focusOff ? '☀ 恢复显示' : '🌙 专注隐藏'
      focusBtn.setAttribute('data-on', st.focusOff ? '1' : '0')
    }
    if (wallpaperBtn !== null) {
      wallpaperBtn.textContent = st.wallpaper ? '🖼 静音墙纸:开' : '🖼 静音墙纸'
      wallpaperBtn.setAttribute('data-on', st.wallpaper ? '1' : '0')
    }
    if (dmBtn !== null) {
      dmBtn.textContent = st.dm ? '💬 弹幕:开' : '💬 弹幕'
      dmBtn.setAttribute('data-on', st.dm ? '1' : '0')
    }
    if (updateBtn !== null) {
      updateBtn.disabled = st.updateBusy === true
      updateBtn.textContent = st.updateBusy ? '⏳ 检查中…' : '🔄 检查更新'
    }
    syncDmSettings()
    if (prevBtn !== null) prevBtn.disabled = st.busy
    if (nextBtn !== null) nextBtn.disabled = st.busy
    if (srcPopular !== null) srcPopular.setAttribute('aria-pressed', st.source === 'popular' ? 'true' : 'false')
    if (srcRanking !== null) srcRanking.setAttribute('aria-pressed', st.source === 'ranking' ? 'true' : 'false')
    if (srcDanceUp !== null) srcDanceUp.setAttribute('aria-pressed', st.source === 'danceup' ? 'true' : 'false')
    if (srcDanceUpSort !== null) {
      try {
        srcDanceUpSort.value = st.danceupSort || 'pubdate'
      } catch (e) {
        /* ignore */
      }
    }
    if (srcFeed !== null) srcFeed.setAttribute('aria-pressed', st.source === 'feed' ? 'true' : 'false')
    if (srcPgc !== null) srcPgc.setAttribute('aria-pressed', st.source === 'pgc' ? 'true' : 'false')
    renderPgcBar()
    if (surfaceVal !== null) surfaceVal.textContent = Math.round(st.surface * 100) + '%'
    if (veilVal !== null) veilVal.textContent = Math.round(st.veil * 100) + '%'
    if (volRange !== null) volRange.value = String(Math.round(st.volume * 100))
    if (surfaceRange !== null) surfaceRange.value = String(Math.round(st.surface * 100))
    if (veilRange !== null) veilRange.value = String(Math.round(st.veil * 100))
    syncDownloadButton()
  }

  function syncControls() {
    syncButtons()
    if (carouselBtn !== null) carouselBtn.setAttribute('aria-pressed', st.carousel ? 'true' : 'false')
    if (video !== null) video.loop = !st.carousel && st.loop === true
    if (inputEl !== null && st.current) {
      if (st.current.pgc === true && st.current.epId) inputEl.value = 'ep' + st.current.epId
      else if (st.current.bvid) inputEl.value = st.current.bvid
    }
  }

  function renderList() {
    if (listEl === null) return
    listEl.textContent = ''
    if (!st.queue.length) {
      var emptyText =
        st.source === 'pgc'
          ? st.pgcNeedAuth
            ? '（登录后可看「正在追」）'
            : '（番剧列表为空，换个分类/刷新试试）'
          : '（队列为空）'
      var empty = el('div', 'dsbili-item', emptyText)
      empty.style.cursor = 'default'
      empty.style.opacity = '0.5'
      listEl.appendChild(empty)
      return
    }
    for (var i = 0; i < st.queue.length; i += 1) {
      ;(function (idx) {
        var item = st.queue[idx]
        var isPgc = item && item.kind === 'pgc'
        var row = el('div', isPgc ? 'dsbili-item dsbili-item-pgc' : 'dsbili-item')
        row.setAttribute('data-index', String(idx))
        if (isPgc) row.setAttribute('data-kind', 'pgc')
        if (idx === st.index) row.setAttribute('data-active', '1')
        var indexEl = el('span', 'dsbili-item-index', String(idx + 1))
        row.appendChild(indexEl)
        if (isPgc) {
          var cover = el('img', 'dsbili-item-cover')
          cover.alt = ''
          cover.setAttribute('loading', 'lazy')
          cover.setAttribute('referrerpolicy', 'no-referrer')
          if (item.cover) cover.src = item.cover
          else cover.style.display = 'none'
          row.appendChild(cover)
          var bodyEl = el('div', 'dsbili-item-body')
          bodyEl.appendChild(el('span', 'dsbili-item-title', item.title || 'ss' + item.seasonId))
          var subParts = []
          if (item.subtitle) subParts.push(item.subtitle)
          if (item.updateText && item.updateText !== item.subtitle) subParts.push(item.updateText)
          if (item.orderText) subParts.push(item.orderText)
          if (subParts.length) bodyEl.appendChild(el('span', 'dsbili-item-sub', subParts.join(' · ')))
          if (item.badge) bodyEl.appendChild(el('span', 'dsbili-item-badge', item.badge))
          row.appendChild(bodyEl)
        } else {
          var titleNode = el('span', 'dsbili-item-title', item.title || item.bvid || '(无标题)')
          row.appendChild(titleNode)
        }
        row.addEventListener('click', function () {
          playQueueIndex(idx)
        })
        listEl.appendChild(row)
      })(i)
    }
  }

  function refreshListActive() {
    if (listEl === null) return
    var rows = listEl.querySelectorAll('.dsbili-item')
    for (var i = 0; i < rows.length; i += 1) {
      if (i === st.index) rows[i].setAttribute('data-active', '1')
      else rows[i].removeAttribute('data-active')
    }
  }

  function openPanel() {
    if (panel === null) return
    panel.setAttribute('data-open', '1')
    launch.setAttribute('data-active', '1')
    // 恢复上次拖到的位置（窗口尺寸可能变了，这里再夹一次）。
    if (st.panelPos) applyPanelPos(st.panelPos)
    // 首次打开面板时队列还是空的（例如刚重启），自动拉一次，免得用户看到空列表。
    if (!st.queue.length && !st.busy) loadQueue()
  }
  function closePanel() {
    if (panel === null) return
    panel.removeAttribute('data-open')
    launch.removeAttribute('data-active')
  }
  function togglePanel() {
    if (panel === null) return
    if (panel.getAttribute('data-open') === '1') closePanel()
    else openPanel()
  }

  /** 展开/收回悬浮胶囊里的快捷按钮。 */
  function setExpanded(expanded) {
    st.expanded = expanded === true
    if (launch !== null) {
      launch.setAttribute('data-expanded', st.expanded ? '1' : '0')
      launch.setAttribute('aria-expanded', st.expanded ? 'true' : 'false')
    }
    syncButtons()
  }

  /** 清屏：只藏中间内容区，左侧会话/任务列表保持可点。 */
  function applyClear() {
    var html = doc.documentElement
    if (!html) return
    if (st.clear) html.setAttribute('data-dsbili-clear', 'on')
    else html.removeAttribute('data-dsbili-clear')
  }

  /** 专注切换（隐藏/恢复视频画面）。面板按钮与悬浮胶囊的「专」共用。 */
  function toggleFocus() {
    st.focusOff = !st.focusOff
    if (st.focusOff) {
      hideLayer()
      setStatus('已隐藏视频（专注），点“恢复显示”回来', '')
    } else {
      showLayer()
      if (st.current !== null) tryPlay(!st.muted)
      setStatus('已恢复显示', 'ok')
    }
    syncButtons()
    persist()
  }

  function toggleClear() {
    st.clear = !st.clear
    applyClear()
    syncButtons()
  }

  /** 单曲循环开关（高清/单文件都支持）。与「列表连播」互斥。 */
  function toggleLoop() {
    st.loop = !st.loop
    if (st.loop) st.carousel = false // 互斥：开单曲循环就关列表连播
    if (video !== null) video.loop = !st.carousel && st.loop === true
    if (!st.loop) seekPlayPending = false
    setStatus(st.loop ? '单曲循环：开启（放完从头再播）' : '单曲循环：关闭', '')
    syncButtons()
    persist()
  }

  /** 列表连播开关：放完当前视频自动播列表下一支。与「单曲循环」互斥。 */
  function toggleCarousel() {
    st.carousel = !st.carousel
    if (st.carousel) st.loop = false // 互斥：开列表连播就关单曲循环
    if (video !== null) video.loop = !st.carousel && st.loop === true
    if (st.carousel && !st.queue.length) {
      loadQueue().then(function () {
        if (st.queue.length && st.current === null) playQueueIndex(0)
      })
    }
    setStatus(st.carousel ? '列表连播：开启（放完自动播列表下一支）' : '列表连播：关闭', '')
    syncButtons()
    persist()
  }

  /** 纯氛围静音墙纸模式：静音 + 悬浮胶囊收起，做无感后台播放。 */
  function applyWallpaper() {
    // 弹幕画布独立于墙纸；这里只管音量与胶囊。
    if (video !== null) {
      try {
        // 墙纸模式下锁定静音；非墙纸时按用户 mute 偏好。
        video.muted = st.wallpaper ? true : st.muted === true
      } catch (e) {
        /* ignore */
      }
    }
  }
  function toggleWallpaper() {
    if (!st.wallpaper) {
      // 开启：先记住原始静音/展开状态，退出时还原（不只是单向设置）。
      st.wallpaperSaved = { muted: st.muted === true, expanded: st.expanded === true }
      st.wallpaper = true
      st.muted = true // 墙纸默认静音，免得突然出声
      if (video !== null) {
        try {
          video.muted = true
        } catch (e) {
          /* ignore */
        }
      }
      if (launch !== null) setExpanded(false) // 收起悬浮胶囊，减少打扰
      setStatus('纯氛围静音墙纸：已开启（静音后台播放）', 'ok')
    } else {
      // 关闭：还原开启前的静音与胶囊展开状态。
      var saved = st.wallpaperSaved
      st.wallpaper = false
      st.muted = saved && typeof saved.muted === 'boolean' ? saved.muted : st.muted
      if (video !== null) {
        try {
          video.muted = st.muted === true
        } catch (e) {
          /* ignore */
        }
      }
      var restoreExpanded = saved && typeof saved.expanded === 'boolean' ? saved.expanded : st.expanded
      if (launch !== null) setExpanded(restoreExpanded)
      st.wallpaperSaved = null
      setStatus('已退出纯氛围静音墙纸模式（已还原原静音/胶囊状态）', '')
    }
    applyWallpaper()
    syncButtons()
    persist()
  }

  /** 渲染分P/选集选择器（正片）与番剧预告/花絮行；只有多 P / 多集才显示。 */
  function syncPages() {
    if (pageWrap === null) return
    var pages = st.current && Array.isArray(st.current.pages) && st.current.pages.length ? st.current.pages : []
    var sections = st.current && Array.isArray(st.current.sections) ? st.current.sections : []
    var isPgc = !!(st.current && st.current.pgc === true)
    var curEpId = st.current ? Number(st.current.epId) || 0 : 0
    while (pageWrap.children && pageWrap.children.length) pageWrap.removeChild(pageWrap.children[0])
    while (sectionWrap !== null && sectionWrap.children && sectionWrap.children.length) {
      sectionWrap.removeChild(sectionWrap.children[0])
    }
    st.pages = pages

    // 正片选集
    if (pages.length <= 1) {
      pageWrap.setAttribute('hidden', '')
    } else if (isPgc && pages.length > 120) {
      // 长篇剧（如「外来媳妇本地郎」4000+ 集）不能渲染几千个按钮：改为
      // 「上一话 / 第N话 / 共M话 / 跳集」紧凑控件，避免主线程卡死、点了像没反应。
      pageWrap.removeAttribute('hidden')
      pageWrap.appendChild(el('span', 'dsbili-rowhead-span', '选集'))
      var curPage = Math.max(1, Math.min(Number(st.pid) || 1, pages.length))
      pageWrap.appendChild(el('span', 'dsbili-page-info', '第' + curPage + '话 / 共' + pages.length + '话'))
      var prevPageBtn = el('button', 'dsbili-btn', '上一话')
      prevPageBtn.disabled = curPage <= 1
      prevPageBtn.addEventListener('click', function () {
        if (st.current === null) return
        playPage(curPage - 1)
      })
      pageWrap.appendChild(prevPageBtn)
      var nextPageBtn = el('button', 'dsbili-btn', '下一话')
      nextPageBtn.disabled = curPage >= pages.length
      nextPageBtn.addEventListener('click', function () {
        if (st.current === null) return
        playPage(curPage + 1)
      })
      pageWrap.appendChild(nextPageBtn)
      var jumpInput = el('input', 'dsbili-page-jump')
      jumpInput.type = 'number'
      jumpInput.min = '1'
      jumpInput.max = String(pages.length)
      jumpInput.value = String(curPage)
      jumpInput.setAttribute('title', '输入集号后按回车/点「跳集」')
      var jumpTo = function () {
        if (st.current === null) return
        var n = Math.max(1, Math.min(Number(jumpInput.value) || 1, pages.length))
        jumpInput.value = String(n)
        playPage(n)
      }
      jumpInput.addEventListener('keydown', function (ev) {
        if (ev && ev.key === 'Enter') jumpTo()
      })
      pageWrap.appendChild(jumpInput)
      var jumpBtn = el('button', 'dsbili-btn', '跳集')
      jumpBtn.addEventListener('click', jumpTo)
      pageWrap.appendChild(jumpBtn)
    } else {
      pageWrap.removeAttribute('hidden')
      var head = el('span', 'dsbili-rowhead-span', isPgc ? '选集' : '分P')
      pageWrap.appendChild(head)
      for (var i = 0; i < pages.length; i += 1) {
        ;(function (pageIdx) {
          var p = pages[pageIdx]
          // 番剧：按钮文案按「第N话」，小标题放进 title 提示；普通视频维持 P1/P2。
          var label = isPgc ? p && p.epLabel ? p.epLabel : '第' + (pageIdx + 1) + '话' : String(pageIdx + 1)
          var btn = el('button', 'dsbili-btn dsbili-page-btn', label)
          btn.setAttribute('data-page', String(pageIdx + 1))
          if (isPgc && p && p.epId) btn.setAttribute('data-ep', String(p.epId))
          // 会员/付费/限免用 CSS ::after 小标签标出来（不改变按钮 textContent，测试可断言）。
          if (isPgc && p && p.badgeText) btn.setAttribute('data-badge', p.badgeText)
          btn.setAttribute(
            'title',
            isPgc
              ? (p && p.epLabel ? p.epLabel : '第' + (pageIdx + 1) + '话') +
                  (p && p.longTitle ? ' · ' + p.longTitle : '') +
                  (p && p.badgeText ? ' · ' + p.badgeText : '')
              : 'P' + (pageIdx + 1) + (p && p.part ? ' · ' + p.part : ''),
          )
          var active = isPgc ? curEpId === Number(p && p.epId) : st.pid === pageIdx + 1
          btn.setAttribute('data-on', active ? '1' : '0')
          btn.addEventListener('click', function () {
            if (st.current === null) return
            playPage(pageIdx + 1)
          })
          pageWrap.appendChild(btn)
        })(i)
      }
    }

    // 预告 / 花絮 / PV / 声优节目（season.section）：单独一行，按分组标题 + 小按钮。
    if (sectionWrap !== null) {
      var hasSections = isPgc && sections.some((g) => g && Array.isArray(g.episodes) && g.episodes.length > 0)
      if (!hasSections) {
        sectionWrap.setAttribute('hidden', '')
      } else {
        sectionWrap.removeAttribute('hidden')
        for (var gi = 0; gi < sections.length; gi += 1) {
          var group = sections[gi]
          if (!group || !Array.isArray(group.episodes) || !group.episodes.length) continue
          // 平台分组标题有时只叫「其他」「花絮」，看不出是预告；补成人话，别让用户找不到。
          var rawGroupTitle = group.title || '预告'
          var groupTitle = /^(其他|花絮|PV|预告|预告片)$/.test(rawGroupTitle) ? '预告/花絮' : rawGroupTitle
          var groupHead = el('span', 'dsbili-rowhead-span dsbili-section-head', groupTitle)
          sectionWrap.appendChild(groupHead)
          for (var si = 0; si < group.episodes.length; si += 1) {
            ;(function (sec, headTitle) {
              var secLabel = sec.epLabel || sec.title || '预告'
              var btn = el('button', 'dsbili-btn dsbili-section-btn', secLabel)
              btn.setAttribute('data-ep', String(sec.epId))
              btn.setAttribute('data-section', '1')
              if (sec.badgeText) btn.setAttribute('data-badge', sec.badgeText)
              btn.setAttribute(
                'title',
                [headTitle, sec.longTitle || sec.epLabel, sec.duration > 0 ? formatTime(sec.duration) : '']
                  .filter(Boolean)
                  .join(' · '),
              )
              btn.setAttribute('data-on', curEpId === Number(sec.epId) ? '1' : '0')
              btn.addEventListener('click', function () {
                if (!st.current) return
                if (Number(st.current.epId) === Number(sec.epId)) return
                // 花絮/预告也是独立 ep：直接按 ep 解析；pid 只用于兜底正片。
                loadAndPlay('ep' + sec.epId, { pid: 1 })
              })
              sectionWrap.appendChild(btn)
            })(group.episodes[si], groupTitle)
          }
        }
      }
    }
  }

  // ────────────────────────────── 弹幕渲染 ──────────────────────────────
  // 背景氛围用的滚动弹幕：canvas 浮层夹在 video 与蒙版之间，随 currentTime 出现、
  // 从右往左滚动。任何一步失败（无 canvas / 接口失败）都自动停掉，绝不影响播放。

  function dmResize() {
    if (dmCanvas === null) return
    try {
      // 弹幕画布贴合**视频实际显示区域**（完整=顶部一条，铺满=全屏），字号据此按比例算。
      var rect = null
      if (video !== null && typeof video.getBoundingClientRect === 'function') {
        var vr = video.getBoundingClientRect()
        var lr =
          layer !== null && typeof layer.getBoundingClientRect === 'function'
            ? layer.getBoundingClientRect()
            : { left: 0, top: 0 }
        if (vr && vr.width > 0 && vr.height > 0) {
          rect = { left: vr.left - (lr.left || 0), top: vr.top - (lr.top || 0), width: vr.width, height: vr.height }
        }
      }
      if (!rect) {
        var lw = layer ? layer.clientWidth : 0
        var lh = layer ? layer.clientHeight : 0
        rect = { left: 0, top: 0, width: lw || global.innerWidth || 0, height: lh || global.innerHeight || 0 }
      }
      if (dmCanvas.style) {
        dmCanvas.style.left = Math.round(rect.left) + 'px'
        dmCanvas.style.top = Math.round(rect.top) + 'px'
        dmCanvas.style.width = Math.round(rect.width) + 'px'
        dmCanvas.style.height = Math.round(rect.height) + 'px'
        dmCanvas.style.opacity = String(num(st.dmOpacity, 80, 10, 100) / 100)
      }
      var w = Math.max(1, Math.round(rect.width))
      var h = Math.max(1, Math.round(rect.height))
      if (dmCanvas.width !== w) dmCanvas.width = w
      if (dmCanvas.height !== h) dmCanvas.height = h
    } catch (e) {
      /* ignore */
    }
  }

  /** 基础字号：按视频显示高度比例（约 5%），并夹在 14~32px，再乘用户字号百分比。 */
  function dmFontPx(h) {
    var base = Math.max(14, Math.min(32, Math.round((Number(h) || 0) * 0.05)))
    return Math.max(10, Math.min(72, Math.round(base * (num(st.dmSize, 100, 50, 200) / 100))))
  }

  function applyDmOpacity() {
    if (dmCanvas !== null && dmCanvas.style) {
      try {
        dmCanvas.style.opacity = String(num(st.dmOpacity, 80, 10, 100) / 100)
      } catch (e) {
        /* ignore */
      }
    }
  }
  /** 把弹幕设置同步到控件（含恢复后回填）。 */
  function syncDmSettings() {
    if (dmSizeRange !== null) dmSizeRange.value = String(Math.round(st.dmSize))
    if (dmSizeVal !== null) dmSizeVal.textContent = Math.round(st.dmSize) + '%'
    if (dmOpacityRange !== null) dmOpacityRange.value = String(Math.round(st.dmOpacity))
    if (dmOpacityVal !== null) dmOpacityVal.textContent = Math.round(st.dmOpacity) + '%'
    if (dmAreaRange !== null) dmAreaRange.value = String(Math.round(st.dmArea))
    if (dmAreaVal !== null) dmAreaVal.textContent = Math.round(st.dmArea) + '%'
    for (var i = 0; i < dmSpeedBtns.length; i += 1) {
      var b = dmSpeedBtns[i]
      var v = Number(b.getAttribute('data-speed'))
      b.setAttribute('data-on', v === Math.round(st.dmSpeed) ? '1' : '0')
    }
    applyDmOpacity()
  }

  function dmColorOf(c) {
    var n = Number(c)
    if (!isFinite(n) || n <= 0) return '#ffffff'
    var s = n.toString(16)
    while (s.length < 6) s = '0' + s
    return '#' + s.slice(-6)
  }

  /** 拉取并装载某支视频（cid）的弹幕池。 */
  function startDanmaku(cid) {
    stopDanmaku()
    if (!ROUTES.dm) return
    if (!st.dm || !cid) return
    dmResize()
    fetchJson(ROUTES.dm + '?cid=' + encodeURIComponent(String(cid)), { cache: 'no-store' }).then(
      function (data) {
        if (!st.dm || dmCanvas === null) return
        if (!data || data.ok !== true) {
          setStatus((data && data.error) || '弹幕获取失败，已隐藏', 'error')
          return
        }
        dmList = Array.isArray(data.list) ? data.list : []
        dmIndex = 0
        dmActive = []
        dmLastTime = 0
        dmLaneSeed = 0
        if (dmList.length && dmRaf === null) startDmLoop()
      },
      noop,
    )
  }

  function stopDanmaku() {
    if (dmRaf !== null) {
      try {
        global.cancelAnimationFrame(dmRaf)
      } catch (e) {
        /* ignore */
      }
      dmRaf = null
    }
    dmActive = []
    dmList = null
    if (dmCtx !== null && dmCanvas !== null) {
      try {
        dmCtx.clearRect(0, 0, dmCanvas.width, dmCanvas.height)
      } catch (e) {
        /* ignore */
      }
    }
  }

  function dmAlive() {
    return st.dm === true && dmCanvas !== null && dmCtx !== null && dmList !== null && video !== null
  }

  function dmPlaybackActive() {
    if (video === null) return false
    try {
      // 必须「真的在播且有当前帧」：缓冲/暂停/seek 淡出时都不推进弹幕，
      // 否则切视频时视频还没出画面，弹幕先按 0s 滚起来 → 差好几秒。
      return video.paused !== true && video.readyState >= 2
    } catch (e) {
      return false
    }
  }

  /** 把播放索引对齐到某时刻（不生成弹幕），供暂停/缓冲期间 seek 后恢复同步。 */
  function dmIndexFor(t) {
    if (!dmList) return 0
    var i = 0
    while (i < dmList.length && dmList[i].t < t) i += 1
    return i
  }

  function startDmLoop() {
    if (dmRaf !== null) return
    var loop = function () {
      dmRaf = null
      if (!dmAlive()) return
      if (!dmPlaybackActive()) {
        // 视频未出画面（缓冲/暂停/换片）：清空并冻结，等真正开播再画。
        if (dmCtx !== null && dmCanvas !== null) {
          try {
            dmCtx.clearRect(0, 0, dmCanvas.width, dmCanvas.height)
          } catch (e) {
            /* ignore */
          }
        }
        dmActive = []
        dmLastFrame = 0
        var t = 0
        try {
          t = isFinite(video.currentTime) ? video.currentTime : 0
        } catch (e) {
          /* ignore */
        }
        // 暂停期间 seek 远了：重排索引，避免恢复播放时补一堆旧弹幕。
        if (Math.abs(t - dmLastTime) > 3) dmIndex = dmIndexFor(t)
        dmLastTime = t
      } else {
        tickDanmaku()
        renderDanmaku()
      }
      dmRaf = global.requestAnimationFrame(loop)
    }
    dmRaf = global.requestAnimationFrame(loop)
  }

  function tickDanmaku() {
    var now = 0
    try {
      now = isFinite(video.currentTime) ? video.currentTime : 0
    } catch (e) {
      return
    }
    // 前后大幅跳变（seek / 换P / 重启续播）时退回到当前时间重排，别一堆旧弹幕扎堆。
    if (Math.abs(now - dmLastTime) > 3) rewindDanmaku(now)
    else spawnDue(now)
    dmLastTime = now
  }

  function rewindDanmaku(now) {
    dmActive = []
    var i = 0
    while (i < dmList.length && dmList[i].t < now) i += 1
    dmIndex = i
    var budget = 0
    while (i < dmList.length && dmList[i].t <= now + 0.4 && budget < 8) {
      spawnDm(dmList[i])
      i += 1
      budget += 1
    }
    dmIndex = i
  }

  function spawnDue(now) {
    var n = 0
    while (dmIndex < dmList.length && dmList[dmIndex].t <= now + 0.15) {
      var d = dmList[dmIndex]
      dmIndex += 1
      if (d.t >= now - 0.15) {
        spawnDm(d)
        n += 1
        if (n > 24) break // 一帧别爆发太多
      }
    }
  }

  function spawnDm(d) {
    if (dmCanvas === null) return
    var w = dmCanvas.width
    var h = dmCanvas.height
    if (w <= 0 || h <= 0) return
    var text = String(d.text || '').trim()
    if (!text) return
    var color = dmColorOf(d.color)
    var fontSize = dmFontPx(h)
    // 显示区域：只在上方 dmArea% 的画面里排弹幕（B站「显示区域」同义）。
    var bandH = Math.max(fontSize + 10, h * (num(st.dmArea, 100, 25, 100) / 100))
    // 顶栏(5)/底栏(6)：固定位置停留一小段；普通滚动(1/4)从右往左匀速。
    if (d.mode === 5 || d.mode === 6) {
      var topY = d.mode === 5 ? fontSize + 6 : bandH - fontSize - 12
      dmActive.push({ fixed: true, x: 6, y: topY, text: text, color: color, size: fontSize, born: Date.now() })
      return
    }
    var laneCount = Math.max(1, Math.floor((bandH - 20) / (fontSize + 8)))
    var lane = (dmLaneSeed = (dmLaneSeed + 1) % laneCount)
    var speedFactor = num(st.dmSpeed, 100, 40, 250) / 100
    dmActive.push({
      x: w,
      y: 8 + lane * (fontSize + 8) + fontSize / 2,
      speed: Math.max(40, (w / 8) * speedFactor),
      text: text,
      color: color,
      size: fontSize,
    })
  }

  function renderDanmaku() {
    if (dmCtx === null || dmCanvas === null) return
    var w = dmCanvas.width
    var h = dmCanvas.height
    dmCtx.clearRect(0, 0, w, h)
    var now = Date.now()
    var dt = (now - (dmLastFrame || now)) / 1000
    dmLastFrame = now
    if (!(dt >= 0)) dt = 0
    if (dt > 0.05) dt = 0.05
    dmCtx.textBaseline = 'middle'
    dmCtx.shadowColor = 'rgba(0,0,0,0.75)'
    dmCtx.shadowBlur = 4
    var next = []
    for (var i = 0; i < dmActive.length; i += 1) {
      var d = dmActive[i]
      if (d.fixed) {
        if (now - d.born > 4000) continue
      } else {
        d.x -= d.speed * dt
        dmCtx.font = '600 ' + d.size + 'px sans-serif'
        var textW = dmCtx.measureText(d.text).width
        if (d.x + textW < 0) continue
      }
      dmCtx.font = '600 ' + d.size + 'px sans-serif'
      dmCtx.fillStyle = d.color
      dmCtx.fillText(d.text, d.fixed ? 6 : d.x, d.y)
      next.push(d)
    }
    dmActive = next
  }

  function toggleDanmaku() {
    st.dm = !st.dm
    if (st.dm) {
      var cid = st.current && st.current.cid ? st.current.cid : ''
      if (cid) startDanmaku(cid)
      else setStatus('弹幕已开启；加载视频后显示', 'ok')
    } else {
      stopDanmaku()
      setStatus('弹幕已关闭', '')
    }
    syncButtons()
    persist()
  }

  /** 设置播放倍速。 */
  function setRate(rate) {
    var value = num(rate, 1, 0.25, 4)
    st.rate = value
    if (video !== null) {
      try {
        video.playbackRate = value
      } catch (e) {
        /* ignore */
      }
    }
    syncButtons()
    persist()
  }

  function buildUI() {
    if (!doc.body) return false

    // 入口胶囊：可拖动；点击展开/收回「播放/暂停」「下一支」「设置」快捷按钮。
    launch = el('div')
    launch.id = 'dsbili-launch'
    launch.setAttribute('role', 'button')
    launch.setAttribute('tabindex', '0')
    launch.setAttribute('aria-expanded', 'false')
    launch.setAttribute('title', 'B 站背景：点击展开/收回快捷按钮；可拖动；Ctrl+Shift+B 打开面板')

    launch.appendChild(el('span', 'dsbili-launch-label', '📺 B站'))

    var mini = el('div', 'dsbili-mini')
    miniPlayBtn = el('button', 'dsbili-mini-btn', '▶')
    miniPlayBtn.setAttribute('title', '播放 / 暂停')
    miniPlayBtn.addEventListener('click', function (ev) {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
      togglePlay()
    })
    var miniNext = el('button', 'dsbili-mini-btn', '⏭')
    miniNext.setAttribute('title', '下一支')
    miniNext.addEventListener('click', function (ev) {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
      next()
    })
    var miniGear = el('button', 'dsbili-mini-btn', '⚙')
    miniGear.setAttribute('title', '打开设置面板')
    miniGear.addEventListener('click', function (ev) {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
      openPanel()
    })
    clearBtn = el('button', 'dsbili-mini-btn', '清')
    clearBtn.setAttribute('title', '清屏 / 恢复内容（只藏中间，左侧列表保留）')
    clearBtn.addEventListener('click', function (ev) {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
      toggleClear()
    })
    miniFocusBtn = el('button', 'dsbili-mini-btn', '专')
    miniFocusBtn.id = 'dsbili-mini-focus'
    miniFocusBtn.setAttribute('title', '专注隐藏 / 恢复显示（隐藏视频画面继续工作）')
    miniFocusBtn.addEventListener('click', function (ev) {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
      toggleFocus()
    })
    mini.appendChild(miniPlayBtn)
    mini.appendChild(miniNext)
    mini.appendChild(clearBtn)
    mini.appendChild(miniFocusBtn)
    mini.appendChild(miniGear)
    launch.appendChild(mini)

    function isMiniTarget(target) {
      return !!(target && typeof target.closest === 'function' && target.closest('.dsbili-mini'))
    }

    // 可拖动 + 点击展开/收回：拖动是必要的，入口位置依赖窗口/工具栏布局，固定坐标猜不准。
    var drag = null
    launch.addEventListener('pointerdown', function (ev) {
      if (isMiniTarget(ev && ev.target)) return
      if (ev && typeof ev.button === 'number' && ev.button !== 0) return
      var rect = typeof launch.getBoundingClientRect === 'function' ? launch.getBoundingClientRect() : { left: 0, top: 0 }
      drag = { sx: ev ? ev.clientX : 0, sy: ev ? ev.clientY : 0, ox: rect.left, oy: rect.top, moved: false }
      try {
        if (ev && typeof launch.setPointerCapture === 'function') launch.setPointerCapture(ev.pointerId)
      } catch (e) {
        /* ignore */
      }
    })
    launch.addEventListener('pointermove', function (ev) {
      if (drag === null || !ev) return
      var dx = ev.clientX - drag.sx
      var dy = ev.clientY - drag.sy
      if (!drag.moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) drag.moved = true
      if (!drag.moved) return
      launch.setAttribute('data-dragging', '1')
      var maxLeft = (global.innerWidth || 0) - (launch.offsetWidth || 64)
      var maxTop = (global.innerHeight || 0) - (launch.offsetHeight || 28)
      var left = Math.max(0, Math.min(maxLeft, drag.ox + dx))
      var top = Math.max(0, Math.min(maxTop, drag.oy + dy))
      launch.style.left = Math.round(left) + 'px'
      launch.style.top = Math.round(top) + 'px'
      launch.style.right = 'auto'
    })
    launch.addEventListener('pointerup', function (ev) {
      if (drag === null) return
      var moved = drag.moved
      drag = null
      launch.removeAttribute('data-dragging')
      try {
        if (ev && typeof launch.releasePointerCapture === 'function') launch.releasePointerCapture(ev.pointerId)
      } catch (e) {
        /* ignore */
      }
      if (moved) rememberLauncherPos()
      else setExpanded(!st.expanded)
    })
    launch.addEventListener('pointercancel', function () {
      drag = null
      launch.removeAttribute('data-dragging')
    })
    doc.body.appendChild(launch)

    // 面板
    panel = el('div')
    panel.id = 'dsbili-panel'
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-label', 'B 站背景控制')

    var head = el('div', 'dsbili-head')
    var title = el('div', 'dsbili-title', 'B 站背景')
    var close = el('div', 'dsbili-close', '✕')
    close.addEventListener('click', closePanel)
    head.appendChild(title)
    head.appendChild(close)
    panel.appendChild(head)

    // ── 标题栏拖动：把设置面板拖到任意位置（关闭按钮除外），位置会记住 ──
    var panelDrag = null
    head.addEventListener('pointerdown', function (ev) {
      if (ev && typeof ev.button === 'number' && ev.button !== 0) return
      var target = ev && ev.target
      if (target && typeof target.closest === 'function' && target.closest('.dsbili-close')) return
      var rect = typeof panel.getBoundingClientRect === 'function' ? panel.getBoundingClientRect() : { left: 0, top: 0 }
      panelDrag = { sx: ev ? ev.clientX : 0, sy: ev ? ev.clientY : 0, ox: rect.left, oy: rect.top, moved: false }
      try {
        if (head.setPointerCapture) head.setPointerCapture(ev.pointerId)
      } catch (e) {
        /* ignore */
      }
      if (panel) panel.setAttribute('data-dragging', '1')
    })
    head.addEventListener('pointermove', function (ev) {
      if (panelDrag === null || !ev) return
      var dx = ev.clientX - panelDrag.sx
      var dy = ev.clientY - panelDrag.sy
      if (!panelDrag.moved && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) panelDrag.moved = true
      if (!panelDrag.moved) return
      var w = panel.offsetWidth || 300
      var h = panel.offsetHeight || 320
      var maxLeft = Math.max(0, (global.innerWidth || 0) - w)
      var maxTop = Math.max(0, (global.innerHeight || 0) - Math.min(h, 120))
      var left = Math.max(0, Math.min(maxLeft, panelDrag.ox + dx))
      var top = Math.max(0, Math.min(maxTop, panelDrag.oy + dy))
      panel.style.left = Math.round(left) + 'px'
      panel.style.top = Math.round(top) + 'px'
      panel.style.right = 'auto'
    })
    function endPanelDrag(ev) {
      if (panelDrag === null) return
      var moved = panelDrag.moved
      panelDrag = null
      try {
        if (head.releasePointerCapture && ev) head.releasePointerCapture(ev.pointerId)
      } catch (e) {
        /* ignore */
      }
      if (panel) panel.removeAttribute('data-dragging')
      if (moved) rememberPanelPos()
    }
    head.addEventListener('pointerup', endPanelDrag)
    head.addEventListener('pointercancel', endPanelDrag)

    // 顶部常驻区：账号 + 视频详情（不随标签页切换，始终可见）
    // 扫码登录浮层（绝对定位覆盖面板，不占顶部高度）
    qrOverlay = el('div', 'dsbili-qr-overlay')
    qrOverlay.id = 'dsbili-qr-overlay'
    panel.appendChild(qrOverlay)

    var topArea = el('div', 'dsbili-top')
    panel.appendChild(topArea)

    // ── 标签页：「播放 / 列表 / 下载 / 设置」（账号与视频详情常驻顶部，不占标签页） ──
    var TAB_DEFS = [
      { id: 'play', label: '播放' },
      { id: 'queue', label: '列表' },
      { id: 'download', label: '下载' },
      { id: 'settings', label: '设置' },
    ]
    var tabsBar = el('div', 'dsbili-tabs')
    tabsBar.setAttribute('role', 'tablist')
    var tabButtons = {}
    var panes = {}
    for (var ti = 0; ti < TAB_DEFS.length; ti += 1) {
      ;(function (def) {
        var btn = el('button', 'dsbili-tab', def.label)
        btn.setAttribute('data-tab', def.id)
        btn.setAttribute('role', 'tab')
        btn.addEventListener('click', function () {
          setTab(def.id)
        })
        tabsBar.appendChild(btn)
        tabButtons[def.id] = btn
      })(TAB_DEFS[ti])
    }
    panel.appendChild(tabsBar)

    var bodyEl = el('div', 'dsbili-body')
    panel.appendChild(bodyEl)
    for (var pi = 0; pi < TAB_DEFS.length; pi += 1) {
      var paneEl = el('div', 'dsbili-pane')
      paneEl.setAttribute('data-tab', TAB_DEFS[pi].id)
      bodyEl.appendChild(paneEl)
      panes[TAB_DEFS[pi].id] = paneEl
    }
    function pane(id) {
      return panes[id] || panes.play
    }

    // 底部固定区（状态 + 设置/说明）：不随标签页滚动，随时可见。
    var footWrap = el('div', 'dsbili-footer')
    panel.appendChild(footWrap)

    /** 切换标签页。 */
    function setTab(id) {
      var target = panes[id] ? id : 'play'
      st.tab = target
      for (var k in panes) {
        if (!Object.prototype.hasOwnProperty.call(panes, k)) continue
        var active = k === target ? '1' : '0'
        panes[k].setAttribute('data-active', active)
        if (tabButtons[k]) tabButtons[k].setAttribute('data-active', active)
      }
      syncButtons()
    }
    setTab(st.tab)
    panelSetTab = setTab

    // 输入行
    var inputRow = el('div', 'dsbili-inputrow')
    inputEl = el('input', 'dsbili-input')
    inputEl.type = 'text'
    inputEl.placeholder = '输入 BV 号 / 视频链接 / 番剧 ep、ss、md 链接'
    inputEl.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Enter') loadAndPlay(inputEl.value, { pid: 1 })
    })
    var goBtn = el('button', 'dsbili-btn', '播放')
    goBtn.addEventListener('click', function () {
      loadAndPlay(inputEl.value, { pid: 1 })
    })
    inputRow.appendChild(inputEl)
    inputRow.appendChild(goBtn)
    pane('play').appendChild(inputRow)

    // 账号（常驻顶部，紧凑一行；二维码登录在浮层里展开，不撑高顶部）
    accountEl = el('div', 'dsbili-account')
    accountEl.id = 'dsbili-account'
    topArea.appendChild(accountEl)
    renderAccount()

    // 分隔线：把「账号」和「视频信息」明确分开（两者权重不同，不要挨成一片）
    topArea.appendChild(el('div', 'dsbili-top-sep'))

    // 当前视频详情（独立卡片，常驻顶部）：可点击，在系统浏览器打开该视频
    var now = el('div', 'dsbili-now dsbili-now-top')
    nowLabelEl = el('div', 'dsbili-now-label', '未播放')
    titleEl = el('div', 'dsbili-now-title', '未播放')
    metaEl = el('div', 'dsbili-now-meta', '输入 BV 号 / 番剧链接开始')
    now.appendChild(nowLabelEl)
    now.appendChild(titleEl)
    now.appendChild(metaEl)
    now.setAttribute('title', '点击在浏览器打开该视频')
    now.addEventListener('click', function () {
      openCurrentVideo()
    })
    topArea.appendChild(now)

    // 分P选择器：常驻视频信息下方（顶部区域，不随标签页滚动），多 P 视频展现。
    pageWrap = el('div', 'dsbili-pages')
    pageWrap.setAttribute('hidden', '')
    topArea.appendChild(pageWrap)

    // 预告/花絮/PV：独立一行（按 season.section 分组），不占正片集号、也不参与自动续播。
    sectionWrap = el('div', 'dsbili-pages dsbili-sections')
    sectionWrap.setAttribute('hidden', '')
    topArea.appendChild(sectionWrap)

    // 进度条（可拖动 + 缓冲进度分层）。
    // 缓冲层画在滑轨底下（分段 span，一段 buffered 一个 span）：哪里没缓冲（空洞）一眼可见，
    // 缓冲卡住/断流能直接从进度条上看出来，不用翻状态排查。
    var progRow = el('div', 'dsbili-row')
    var progHead = el('div', 'dsbili-rowhead')
    progHead.appendChild(el('span', null, '进度'))
    progressTime = el('span', 'dsbili-valued', '0:00 / 0:00')
    progHead.appendChild(progressTime)
    var progressWrap = el('div', 'dsbili-progress')
    progressPlayed = el('div', 'dsbili-played') // 已播放填充(数据已被配额回收,纯视觉)
    progressWrap.appendChild(progressPlayed)
    progressBuffered = el('div', 'dsbili-buffered')
    progressWrap.appendChild(progressBuffered)
    progressThumb = el('div', 'dsbili-thumb')
    progressWrap.appendChild(progressThumb)
    progressRange = el('input', 'dsbili-range')
    progressRange.id = 'dsbili-progress'
    progressRange.type = 'range'
    progressRange.min = '0'
    progressRange.max = '100'
    progressRange.step = '0.1'
    progressRange.value = '0'
    progressRange.addEventListener('pointerdown', function () {
      st.progressDragging = true
    })
    progressRange.addEventListener('input', function () {
      if (video === null) return
      var target = Number(progressRange.value)
      if (!isFinite(target)) return
      st.seekTarget = target
      // 拖动中自绘圆点直接跟随手指/鼠标（不等 seeked，否则会往回弹）。
      if (progressThumb !== null) {
        var dragDur = 0
        try {
          dragDur = isFinite(video.duration) && video.duration > 0 ? video.duration : 0
        } catch (e) {
          /* ignore */
        }
        if (dragDur <= 0 && st.duration > 0) dragDur = st.duration
        if (dragDur > 0) {
          progressThumb.style.left = Math.max(0, Math.min(100, (target / dragDur) * 100)) + '%'
          progressThumb.setAttribute('data-has', '1')
        }
      }
      // 高清（MSE）：拖动过程中**不要**每次都做两轨对称 seek —— 一次拖动会触发几十个
      // input 事件，连续 flush/重填会互相打架，表现为拖动后莫名回退 720p 或状态错乱。
      // 这里只更新文案，松手（endSeek）时再一次性 seek。
      if (!(st.hdEffective && dashPlayer !== null)) {
        // 单文件：直接改 currentTime 很便宜，浏览器自己处理连续变化。
        // 但 seekable 为空（匿名 720p 经 dsh-app 转发层，无 Range 语义）时赋值会被
        // 钳到 0 → 表现成「一拖就从头」；此时只更新文案不碰 currentTime。
        // 番剧单文件（试看/回退）即使 seekable 看起来有值，转发层也可能吞掉 seek 的
        // Range 请求，导致拖动变成从头播：统一跳过，松手后走 Blob 缓存兜底。
        var pgcSingleDragging = !!(st.current && st.current.pgc === true && !st.hdEffective)
        if (!pgcSingleDragging && seekableEnd() > 0) {
          try {
            video.currentTime = target
          } catch (e) {
            /* ignore */
          }
        }
      }
      if (progressTime !== null) {
        var dur = 0
        try {
          dur = isFinite(video.duration) ? video.duration : 0
        } catch (e) {
          /* ignore */
        }
        progressTime.textContent = formatTime(target) + ' / ' + (dur > 0 ? formatTime(dur) : '--:--')
      }
    })
    /** video 当前可 seek 的终点（0 = 完全不可 seek，拖动只会被钳回 0）。 */
    function seekableEnd() {
      try {
        if (video !== null && video.seekable && video.seekable.length > 0) return video.seekable.end(video.seekable.length - 1)
      } catch (e) {
        /* ignore */
      }
      return 0
    }
    function endSeek(force) {
      var wasDragging = st.progressDragging === true
      if (!wasDragging && force !== true) return
      st.progressDragging = false
      var target = st.seekTarget
      st.seekTarget = null
      if (target !== null && isFinite(target)) {
        if (st.hdEffective && dashPlayer !== null) {
          dashPlayer.seek(target)
        } else if (video !== null) {
          // 不可 seek 的源（匿名 720p 单文件经转发层）不赋值：赋值会被钳回 0 重头播。
          // 番剧单文件（试看/回退）即使 seekable 有值也可能被转发层吞 Range，统一走
          // 「按需整段缓存 Blob 再跳」，这是唯一稳定的拖动方式。
          var pgcSingle = !!(st.current && st.current.pgc === true && !st.hdEffective)
          if (pgcSingle) {
            if (!seekViaBlob(target)) setStatus('试看片段暂时无法拖动，请稍后重试', 'error')
          } else if (seekableEnd() > 0) {
            try {
              video.currentTime = target
            } catch (e) {
              /* ignore */
            }
          } else if (!seekViaBlob(target)) {
            setStatus('这个播放源不支持拖动进度（登录后走 DASH 分轨即可）', 'error')
          }
        }
      }
      persist()
      // seek 是异步的：这里不立刻读 currentTime（可能还是旧值，会把滑块弹回去），
      // 交给 'seeked' 事件刷新；再留一个兜底刷新。
      global.setTimeout(updateProgressUi, 160)
    }
    progressRange.addEventListener('pointerup', function () {
      endSeek(false)
    })
    progressRange.addEventListener('pointercancel', function () {
      endSeek(true)
    })
    progressRange.addEventListener('change', function () {
      endSeek(true)
    })
    progressWrap.appendChild(progressRange)
    progRow.appendChild(progHead)
    progRow.appendChild(progressWrap)
    pane('play').appendChild(progRow)

    // 登录后高清：开关 + 分轨清晰度（未登录/无分轨时降级展示，但开关仍在）。
    var hdRow = el('div', 'dsbili-row dsbili-hdrow')
    var hdHead = el('div', 'dsbili-rowhead')
    hdHead.appendChild(el('span', null, '高清（1080p+）'))
    hdStateEl = el('span', 'dsbili-valued dsbili-hd-state', '720p 单文件')
    hdHead.appendChild(hdStateEl)
    hdBtn = el('button', 'dsbili-btn dsbili-hd-btn', '⬆ 高清')
    hdBtn.id = 'dsbili-hd-btn'
    hdBtn.setAttribute('title', '登录后可解锁 1080p+ 高清（DASH+MSE）。正在播放时切换立即生效。')
    hdBtn.addEventListener('click', toggleHd)
    hdRow.appendChild(hdHead)
    hdRow.appendChild(hdBtn)
    qualityWrap = el('div', 'dsbili-hd-quality')
    pane('play').appendChild(hdRow)
    pane('play').appendChild(qualityWrap)

    // 弹幕开关（播放标签页，紧挨清晰度区域）。
    var dmRow = el('div', 'dsbili-btnrow')
    dmBtn = el('button', 'dsbili-btn', '💬 弹幕')
    dmBtn.id = 'dsbili-dm-btn'
    dmBtn.setAttribute('title', '在视频上渲染滚动弹幕（随播放进度滚动，可随时开关）')
    dmBtn.setAttribute('data-on', st.dm ? '1' : '0')
    dmBtn.addEventListener('click', toggleDanmaku)
    dmRow.appendChild(dmBtn)
    pane('play').appendChild(dmRow)
    syncQuality()

    // 下载当前视频：宿主有 download 路由才可用，否则按钮禁用（清晰回退）。
    var dlRow = el('div', 'dsbili-row dsbili-dlrow')
    var dlHead = el('div', 'dsbili-rowhead')
    dlHead.appendChild(el('span', null, '下载当前视频'))
    dlDirEl = el('span', 'dsbili-dl-dir', '')
    dlHead.appendChild(dlDirEl)
    dlBtn = el('button', 'dsbili-btn', '⬇ 下载视频')
    dlBtn.id = 'dsbili-dl-btn'
    dlBtn.addEventListener('click', function () {
      startDownloadCurrent('video')
    })
    // 只下音频：直接取 DASH 音轨存成 .m4a（拿不到音轨时宿主用 ffmpeg 从整段 mp4 抽）
    dlAudioBtn = el('button', 'dsbili-btn dsbili-dl-audiobtn', '🎵 仅音频')
    dlAudioBtn.id = 'dsbili-dl-audio-btn'
    dlAudioBtn.setAttribute('title', '只保存音轨为 .m4a，不下载视频画面（听播客/音乐/讲座都合适）')
    dlAudioBtn.addEventListener('click', function () {
      startDownloadCurrent('audio')
    })
    var dlBtnRow = el('div', 'dsbili-dl-btnrow')
    dlBtnRow.appendChild(dlBtn)
    dlBtnRow.appendChild(dlAudioBtn)
    dlStatusEl = el('div', 'dsbili-status dsbili-dl-status', '未开始')
    dlStatusEl.setAttribute('data-level', '')
    dlRow.appendChild(dlHead)
    dlRow.appendChild(dlBtnRow)

    // 保存位置：标签 + 输入框 + 「每次询问」复选框 + [选择目录][保存] + 页面内目录树。
    // 设一次并记住 → 之后下载直接落盘，**不再弹系统「另存为」**（Web / Linux 无头靠它）。
    var dirBlock = el('div', 'dsbili-dl-dirblock')
    var dirHead = el('div', 'dsbili-dl-dirhead')
    dirHead.appendChild(el('span', 'dsbili-dl-dirlabel', '保存位置'))
    dlDirInput = el('input', 'dsbili-input dsbili-dl-dirinput')
    dlDirInput.type = 'text'
    dlDirInput.id = 'dsbili-dl-dir-input'
    dlDirInput.placeholder = '绝对路径，例如 F:\\Downloads\\视频 或 ~/Videos'
    dlDirInput.addEventListener('keydown', function (ev) {
      if (ev && (ev.key === 'Enter' || ev.keyCode === 13)) saveDownloadSettings()
    })
    dirHead.appendChild(dlDirInput)
    dirBlock.appendChild(dirHead)

    // 「每次询问保存位置」复选框：勾上 = 每次弹系统「另存为」（没桌面时自动存到默认目录）
    var askRow = el('label', 'dsbili-dl-askrow')
    askRow.id = 'dsbili-dl-ask-row'
    dlAskInput = el('input', 'dsbili-checkbox')
    dlAskInput.type = 'checkbox'
    dlAskInput.id = 'dsbili-dl-ask'
    dlAskInput.addEventListener('change', function () {
      st.downloadAsk = dlAskInput.checked === true
      persist()
      renderDirControls()
      setDownloadLine(
        st.downloadAsk
          ? dlDialog
            ? '每次下载都会询问保存位置'
            : '每次下载都会自动保存到 ' + (dlDir || '默认目录')
          : '下载将保存到：' + (effectiveDownloadDir() || '默认目录'),
        '',
      )
    })
    askRow.appendChild(dlAskInput)
    askRow.appendChild(el('span', 'dsbili-dl-asktext', '每次询问保存位置'))
    dirBlock.appendChild(askRow)

    var dirBtnRow = el('div', 'dsbili-inputrow')
    dlDirPickBtn = el('button', 'dsbili-btn dsbili-dl-dirbtn', '📂 选择目录')
    dlDirPickBtn.id = 'dsbili-dl-dir-pick'
    dlDirPickBtn.addEventListener('click', toggleDirTree)
    dlDirSaveBtn = el('button', 'dsbili-btn dsbili-dl-dirbtn', '保存')
    dlDirSaveBtn.id = 'dsbili-dl-dir-save'
    dlDirSaveBtn.addEventListener('click', saveDownloadSettings)
    dirBtnRow.appendChild(dlDirPickBtn)
    dirBtnRow.appendChild(dlDirSaveBtn)
    dirBlock.appendChild(dirBtnRow)

    // 目录树（点「选择目录」才展开；纯页面内，不弹任何系统对话框）
    dlTreeEl = el('div', 'dsbili-dl-tree')
    dlTreeEl.id = 'dsbili-dl-tree'
    dlTreeEl.setAttribute('data-open', '0')
    dirBlock.appendChild(dlTreeEl)

    dlDirHintEl = el('div', 'dsbili-status dsbili-dl-dirhint', '')
    dlDirHintEl.setAttribute('data-level', '')
    dirBlock.appendChild(dlDirHintEl)
    dlRow.appendChild(dirBlock)

    dlRow.appendChild(dlStatusEl)
    pane('download').appendChild(dlRow)
    renderDirControls()
    loadDownloadDir()

    // ffmpeg 状态 / 一键下载（只有宿主提供 ffmpeg 路由时才显示）
    if (ffmpegRoutes()) {
      var ffRow = el('div', 'dsbili-row dsbili-ffmpegrow')
      var ffHead = el('div', 'dsbili-rowhead')
      ffHead.appendChild(el('span', null, 'ffmpeg（高清合轨）'))
      ffRow.appendChild(ffHead)
      ffmpegBtn = el('button', 'dsbili-btn', '⬇ 下载 ffmpeg（约 30MB）')
      ffmpegBtn.id = 'dsbili-ffmpeg-btn'
      ffmpegBtn.addEventListener('click', toggleFfmpegInstall)
      ffmpegStatusEl = el('div', 'dsbili-status dsbili-ffmpeg-status', '检测中…')
      ffmpegStatusEl.setAttribute('data-level', '')
      ffRow.appendChild(ffmpegBtn)
      ffRow.appendChild(ffmpegStatusEl)
      pane('download').appendChild(ffRow)
      loadFfmpegStatus()
    }

    // 播放控制：暂停/上一支/下一支 —— 放到进度条**上面**
    var row1 = el('div', 'dsbili-btnrow')
    playBtn = el('button', 'dsbili-btn', '▶ 播放')
    playBtn.addEventListener('click', togglePlay)
    prevBtn = el('button', 'dsbili-btn', '⏮ 上一支')
    prevBtn.addEventListener('click', prev)
    nextBtn = el('button', 'dsbili-btn', '⏭ 下一支')
    nextBtn.addEventListener('click', next)
    row1.appendChild(playBtn)
    row1.appendChild(prevBtn)
    row1.appendChild(nextBtn)
    pane('play').insertBefore(row1, progRow)

    // 显示方式：完整（按宽度靠顶、不裁切）/ 铺满（填满、可裁切）
    var rowFit = el('div', 'dsbili-btnrow')
    fitBtn = el('button', 'dsbili-btn', '显示: 完整')
    fitBtn.addEventListener('click', function () {
      st.fit = st.fit === 'cover' ? 'width' : 'cover'
      applyFit()
      syncButtons()
      persist()
    })
    rowFit.appendChild(fitBtn)
    bgBtn = el('button', 'dsbili-btn', '背景: 保留')
    bgBtn.addEventListener('click', function () {
      st.preserveBg = !st.preserveBg
      applyBgMode()
      syncButtons()
      persist()
    })
    rowFit.appendChild(bgBtn)
    pane('settings').appendChild(rowFit)

    // 专注隐藏 + 清屏（原来清屏只在悬浮胶囊上有）
    var focusRow = el('div', 'dsbili-btnrow')
    focusBtn = el('button', 'dsbili-btn', '🌙 专注隐藏')
    focusBtn.addEventListener('click', toggleFocus)
    focusRow.appendChild(focusBtn)
    settingsClearBtn = el('button', 'dsbili-btn', '清屏（隐藏中间内容）')
    settingsClearBtn.id = 'dsbili-settings-clear'
    settingsClearBtn.addEventListener('click', toggleClear)
    focusRow.appendChild(settingsClearBtn)
    wallpaperBtn = el('button', 'dsbili-btn', '🖼 静音墙纸')
    wallpaperBtn.id = 'dsbili-wallpaper-btn'
    wallpaperBtn.setAttribute('title', '纯氛围静音墙纸：静音 + 悬浮胶囊收起，做无感后台播放')
    wallpaperBtn.setAttribute('data-on', st.wallpaper ? '1' : '0')
    wallpaperBtn.addEventListener('click', toggleWallpaper)
    focusRow.appendChild(wallpaperBtn)
    pane('settings').appendChild(focusRow)

    // 倍速
    var rateRow = el('div', 'dsbili-row')
    var rateHead = el('div', 'dsbili-rowhead')
    rateHead.appendChild(el('span', null, '倍速'))
    rateVal = el('span', 'dsbili-valued', String(st.rate) + 'x')
    rateHead.appendChild(rateVal)
    var rateBtns = el('div', 'dsbili-btnrow')
    var rateOptions = [0.5, 0.75, 1, 1.25, 1.5, 2]
    rateButtons = []
    for (var ri = 0; ri < rateOptions.length; ri += 1) {
      ;(function (rate) {
        var rateBtn = el('button', 'dsbili-btn dsbili-rate-btn', String(rate) + 'x')
        rateBtn.setAttribute('data-rate', String(rate))
        rateBtn.addEventListener('click', function () {
          setRate(rate)
        })
        rateBtns.appendChild(rateBtn)
        rateButtons.push(rateBtn)
      })(rateOptions[ri])
    }
    rateRow.appendChild(rateHead)
    rateRow.appendChild(rateBtns)
    pane('play').appendChild(rateRow)

    // 轮播/来源
    var row3 = el('div', 'dsbili-btnrow')
    carouselBtn = el('button', 'dsbili-btn', '🔁 列表连播')
    carouselBtn.setAttribute('title', '放完当前视频自动播列表下一支（与「单曲循环」互斥）')
    carouselBtn.addEventListener('click', toggleCarousel)
    var refreshBtn = el('button', 'dsbili-btn', '🔄 刷新列表')
    refreshBtn.setAttribute('title', '重新拉取当前来源（热门/排行榜/首页推荐/番剧）的列表')
    refreshBtn.addEventListener('click', function () {
      st.index = -1
      loadQueue()
      persist()
    })
    // 单曲循环：高清与单文件模式都支持（与「列表连播」互斥）。
    loopBtn = el('button', 'dsbili-btn', '🔂 单曲循环')
    loopBtn.id = 'dsbili-loop-btn'
    loopBtn.setAttribute('title', '当前视频放完从头再播（与「列表连播」互斥）')
    loopBtn.addEventListener('click', toggleLoop)
    row3.appendChild(carouselBtn)
    row3.appendChild(loopBtn)
    row3.appendChild(refreshBtn)

    var row4 = el('div', 'dsbili-btnrow')
    srcPopular = el('button', 'dsbili-btn', '热门')
    srcPopular.addEventListener('click', function () {
      st.source = 'popular'
      st.sourcePicked = true
      st.index = -1
      syncButtons()
      loadQueue()
      persist()
    })
    srcRanking = el('button', 'dsbili-btn', '排行榜')
    srcRanking.addEventListener('click', function () {
      st.source = 'ranking'
      st.sourcePicked = true
      st.index = -1
      syncButtons()
      loadQueue()
      persist()
    })
    srcDanceUp = el('button', 'dsbili-btn', '宅舞区')
    srcDanceUp.setAttribute('title', '宅舞区：按 宅舞/翻跳 搜索完整舞蹈投稿；时长 45s~20min、每个 UP主最多 2 条')
    srcDanceUp.addEventListener('click', function () {
      st.source = 'danceup'
      st.sourcePicked = true
      st.index = -1
      syncButtons()
      loadQueue()
      persist()
    })
    srcFeed = el('button', 'dsbili-btn', '首页推荐')
    srcFeed.setAttribute('title', '登录后可用：账号首页推荐（需先扫码登录）')
    srcFeed.addEventListener('click', function () {
      if (!st.loggedIn) {
        setStatus('首页推荐需先登录（点“账号”→“二维码登录”）', 'error')
        return
      }
      st.source = 'feed'
      st.sourcePicked = true
      st.index = -1
      syncButtons()
      loadQueue()
      persist()
    })
    srcPgc = el('button', 'dsbili-btn', '番剧')
    srcPgc.id = 'dsbili-src-pgc'
    srcPgc.setAttribute('title', '番剧列表：正在追 / 最近更新 / 索引（点击后在上方选择模式）')
    srcPgc.addEventListener('click', function () {
      if (!ROUTES.pgc) {
        setStatus('当前宿主不支持番剧列表（请升级插件）', 'error')
        return
      }
      st.source = 'pgc'
      st.sourcePicked = true
      st.index = -1
      st.pgcPage = 1
      syncButtons()
      loadQueue()
      persist()
    })
    row4.appendChild(srcFeed)
    row4.appendChild(srcPopular)
    row4.appendChild(srcRanking)
    row4.appendChild(srcPgc)
    // 宅舞区单独一行：来源按钮 + 排序下拉（对齐 B 站搜索原版排序项）。
    var row4b = el('div', 'dsbili-btnrow')
    row4b.appendChild(srcDanceUp)
    srcDanceUpSort = el('select', 'dsbili-sort')
    srcDanceUpSort.setAttribute('title', '排序：综合排序 / 最多播放 / 最新发布 / 最多弹幕 / 最多收藏')
    var sortOptions = [
      { value: 'totalrank', label: '综合排序' },
      { value: 'click', label: '最多播放' },
      { value: 'pubdate', label: '最新发布' },
      { value: 'dm', label: '最多弹幕' },
      { value: 'stow', label: '最多收藏' },
    ]
    for (var si = 0; si < sortOptions.length; si += 1) {
      ;(function (opt) {
        var o = el('option', '', opt.label)
        o.value = opt.value
        srcDanceUpSort.appendChild(o)
      })(sortOptions[si])
    }
    srcDanceUpSort.value = st.danceupSort || 'pubdate'
    srcDanceUpSort.addEventListener('change', function () {
      st.danceupSort = srcDanceUpSort.value
      syncButtons()
      if (st.source === 'danceup') loadQueue()
      persist()
    })
    row4b.appendChild(srcDanceUpSort)

    // 音量（和进度条一样是滑动条，紧挨着放在进度下面）；静音按钮只留喇叭图标，放本行右侧
    var volRow = el('div', 'dsbili-row')
    var volHead = el('div', 'dsbili-rowhead')
    volHead.appendChild(el('span', null, '音量'))
    muteBtn = el('button', 'dsbili-btn dsbili-mute-btn', '🔊')
    muteBtn.setAttribute('title', '静音 / 取消静音')
    muteBtn.addEventListener('click', toggleMute)
    volHead.appendChild(muteBtn)
    volRange = el('input', 'dsbili-range')
    volRange.type = 'range'
    volRange.min = '0'
    volRange.max = '100'
    volRange.value = String(Math.round(st.volume * 100))
    volRange.addEventListener('input', function () {
      st.volume = clamp01(Number(volRange.value) / 100)
      if (video !== null) {
        try {
          video.volume = st.volume
        } catch (e) {
          /* ignore */
        }
      }
    })
    volRow.appendChild(volHead)
    volRow.appendChild(volRange)
    // 放在进度条下面、高清区前面（都是滑动条，聚在一起）
    pane('play').insertBefore(volRow, hdRow)

    // 界面不透明度
    var surfRow = el('div', 'dsbili-row')
    var surfHead = el('div', 'dsbili-rowhead')
    surfHead.appendChild(el('span', null, '界面不透明度'))
    surfaceVal = el('span', 'dsbili-valued', Math.round(st.surface * 100) + '%')
    surfHead.appendChild(surfaceVal)
    surfaceRange = el('input', 'dsbili-range')
    surfaceRange.type = 'range'
    surfaceRange.min = '0'
    surfaceRange.max = '100'
    surfaceRange.value = String(Math.round(st.surface * 100))
    surfaceRange.addEventListener('input', function () {
      st.surface = clamp01(Number(surfaceRange.value) / 100)
      if (surfaceVal !== null) surfaceVal.textContent = Math.round(st.surface * 100) + '%'
      if (st.started) applySurface(true)
    })
    surfRow.appendChild(surfHead)
    surfRow.appendChild(surfaceRange)
    pane('settings').appendChild(surfRow)

    // 蒙版
    var veilRow = el('div', 'dsbili-row')
    var veilHead = el('div', 'dsbili-rowhead')
    veilHead.appendChild(el('span', null, '蒙版浓度'))
    veilVal = el('span', 'dsbili-valued', Math.round(st.veil * 100) + '%')
    veilHead.appendChild(veilVal)
    veilRange = el('input', 'dsbili-range')
    veilRange.type = 'range'
    veilRange.min = '0'
    veilRange.max = '92'
    veilRange.value = String(Math.round(st.veil * 100))
    veilRange.addEventListener('input', function () {
      st.veil = clamp01(Number(veilRange.value) / 100)
      st.veilLight = clamp01(st.veil * 0.9)
      if (veilVal !== null) veilVal.textContent = Math.round(st.veil * 100) + '%'
      applyVeil()
    })
    veilRow.appendChild(veilHead)
    veilRow.appendChild(veilRange)
    pane('settings').appendChild(veilRow)

    // ── 弹幕外观（对齐 B 站播放器：字号 / 不透明度 / 速度 / 显示区域）──
    var dmSettingsHead = el('div', 'dsbili-rowhead')
    dmSettingsHead.appendChild(el('span', null, '弹幕设置'))
    var dmHint = el('span', 'dsbili-valued', '跟随画面比例')
    dmSettingsHead.appendChild(dmHint)
    pane('settings').appendChild(dmSettingsHead)

    var dmSizeRow = el('div', 'dsbili-row')
    var dmSizeHead = el('div', 'dsbili-rowhead')
    dmSizeHead.appendChild(el('span', null, '弹幕字号'))
    dmSizeVal = el('span', 'dsbili-valued', Math.round(st.dmSize) + '%')
    dmSizeHead.appendChild(dmSizeVal)
    dmSizeRange = el('input', 'dsbili-range')
    dmSizeRange.type = 'range'
    dmSizeRange.min = '50'
    dmSizeRange.max = '200'
    dmSizeRange.step = '5'
    dmSizeRange.value = String(Math.round(st.dmSize))
    dmSizeRange.addEventListener('input', function () {
      st.dmSize = num(Number(dmSizeRange.value), 100, 50, 200)
      if (dmSizeVal !== null) dmSizeVal.textContent = Math.round(st.dmSize) + '%'
      persist()
    })
    dmSizeRow.appendChild(dmSizeHead)
    dmSizeRow.appendChild(dmSizeRange)
    pane('settings').appendChild(dmSizeRow)

    var dmOpacityRow = el('div', 'dsbili-row')
    var dmOpacityHead = el('div', 'dsbili-rowhead')
    dmOpacityHead.appendChild(el('span', null, '弹幕不透明度'))
    dmOpacityVal = el('span', 'dsbili-valued', Math.round(st.dmOpacity) + '%')
    dmOpacityHead.appendChild(dmOpacityVal)
    dmOpacityRange = el('input', 'dsbili-range')
    dmOpacityRange.type = 'range'
    dmOpacityRange.min = '10'
    dmOpacityRange.max = '100'
    dmOpacityRange.value = String(Math.round(st.dmOpacity))
    dmOpacityRange.addEventListener('input', function () {
      st.dmOpacity = num(Number(dmOpacityRange.value), 80, 10, 100)
      if (dmOpacityVal !== null) dmOpacityVal.textContent = Math.round(st.dmOpacity) + '%'
      applyDmOpacity()
      persist()
    })
    dmOpacityRow.appendChild(dmOpacityHead)
    dmOpacityRow.appendChild(dmOpacityRange)
    pane('settings').appendChild(dmOpacityRow)

    var dmSpeedRow = el('div', 'dsbili-row')
    var dmSpeedHead = el('div', 'dsbili-rowhead')
    dmSpeedHead.appendChild(el('span', null, '弹幕速度'))
    var dmSpeedBtnsWrap = el('div', 'dsbili-btnrow')
    dmSpeedBtns = []
    var dmSpeedOptions = [
      { label: '慢', value: 60 },
      { label: '适中', value: 100 },
      { label: '快', value: 160 },
    ]
    for (var dsi = 0; dsi < dmSpeedOptions.length; dsi += 1) {
      ;(function (opt) {
        var b = el('button', 'dsbili-btn dsbili-dm-speed-btn', opt.label)
        b.setAttribute('data-speed', String(opt.value))
        b.addEventListener('click', function () {
          st.dmSpeed = opt.value
          syncDmSettings()
          persist()
        })
        dmSpeedBtnsWrap.appendChild(b)
        dmSpeedBtns.push(b)
      })(dmSpeedOptions[dsi])
    }
    dmSpeedRow.appendChild(dmSpeedHead)
    dmSpeedRow.appendChild(dmSpeedBtnsWrap)
    pane('settings').appendChild(dmSpeedRow)

    var dmAreaRow = el('div', 'dsbili-row')
    var dmAreaHead = el('div', 'dsbili-rowhead')
    dmAreaHead.appendChild(el('span', null, '显示区域'))
    dmAreaVal = el('span', 'dsbili-valued', Math.round(st.dmArea) + '%')
    dmAreaHead.appendChild(dmAreaVal)
    dmAreaRange = el('input', 'dsbili-range')
    dmAreaRange.type = 'range'
    dmAreaRange.min = '25'
    dmAreaRange.max = '100'
    dmAreaRange.value = String(Math.round(st.dmArea))
    dmAreaRange.addEventListener('input', function () {
      st.dmArea = num(Number(dmAreaRange.value), 100, 25, 100)
      if (dmAreaVal !== null) dmAreaVal.textContent = Math.round(st.dmArea) + '%'
      persist()
    })
    dmAreaRow.appendChild(dmAreaHead)
    dmAreaRow.appendChild(dmAreaRange)
    pane('settings').appendChild(dmAreaRow)
    syncDmSettings()

    // ── 插件信息：GitHub 主页跳转 + 检查更新 ──
    var aboutHead = el('div', 'dsbili-rowhead dsbili-about-head')
    aboutHead.appendChild(el('span', null, '插件信息'))
    aboutHead.appendChild(el('span', 'dsbili-valued', 'v' + str(d.version)))
    pane('settings').appendChild(aboutHead)

    var aboutRow = el('div', 'dsbili-btnrow')
    githubBtn = el('button', 'dsbili-btn', '🐙 GitHub 主页')
    githubBtn.id = 'dsbili-github-btn'
    githubBtn.setAttribute('title', '在浏览器打开插件 GitHub 主页：' + repoUrl())
    githubBtn.addEventListener('click', openRepoPage)
    aboutRow.appendChild(githubBtn)
    updateBtn = el('button', 'dsbili-btn', '🔄 检查更新')
    updateBtn.id = 'dsbili-update-btn'
    updateBtn.setAttribute('title', '检查 GitHub 上是否有新版本')
    updateBtn.addEventListener('click', checkUpdates)
    aboutRow.appendChild(updateBtn)
    pane('settings').appendChild(aboutRow)

    updateStatusEl = el('div', 'dsbili-status dsbili-update-status', '')
    updateStatusEl.setAttribute('data-level', '')
    pane('settings').appendChild(updateStatusEl)
    renderUpdateInfo()

    // 轮播 / 来源切换：放在音量·界面不透明度·蒙版之后、列表之前 ——
    // 选完来源立刻在下方看到对应列表（用户反馈的布局顺序）。
    pane('queue').appendChild(row3)
    pane('queue').appendChild(row4)
    pane('queue').appendChild(row4b)

    // 番剧来源的模式/分类/排序行（source=pgc 时才显示）
    pgcBar = el('div', 'dsbili-pgcbar')
    pgcBar.setAttribute('hidden', '')
    pane('queue').appendChild(pgcBar)
    renderPgcBar()

    // 列表
    listEl = el('div', 'dsbili-list')
    renderList()
    pane('queue').appendChild(listEl)

    // 状态
    statusEl = el('div', 'dsbili-status')
    statusEl.setAttribute('data-level', '')
    footWrap.appendChild(statusEl)

    var foot = el('div', 'dsbili-foot')
    foot.appendChild(el('span', null, '登录 + 开高清 = 1080p+（DASH/MSE）；关闭即 720p'))
    var reset = el('span', null, '清空状态')
    reset.style.cursor = 'pointer'
    reset.addEventListener('click', function () {
      if (!ROUTES.state) return
      try {
        global.fetch(ROUTES.state, { method: 'DELETE' })
      } catch (e) {
        /* ignore */
      }
    })
    foot.appendChild(reset)
    footWrap.appendChild(foot)

    doc.body.appendChild(panel)

    syncButtons()
    updateNow()
    applyVeil()
    return true
  }

  // ────────────────────────────── 启动 ──────────────────────────────

  function start() {
    if (st.started === false && !doc.body) {
      global.setTimeout(start, 100)
      return
    }
    if (panel !== null) return
    if (!buildUI()) {
      global.setTimeout(start, 100)
      return
    }
    // 键盘入口：Ctrl+Shift+B 开/关面板（兜底，哪怕按钮被别的东西挡住也能打开）。
    try {
      global.addEventListener('keydown', function (event) {
        if (!event || event.defaultPrevented) return
        if (!event.ctrlKey || !event.shiftKey) return
        var key = String(event.key || '').toLowerCase()
        if (key !== 'b') return
        event.preventDefault()
        togglePanel()
      })
    } catch (e) {
      /* 没有键盘事件也无所谓 */
    }
    restoreState()
    startEndWatchdog()
    // 拉一次登录态（只显示昵称/头像，绝不回显 Cookie）。
    refreshAuth()
    // 主题切换时重新套用透明度
    try {
      var observer = new global.MutationObserver(function () {
        if (st.started && !st.focusOff) {
          applySurface(true)
          applyBgMode()
        }
      })
      observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    } catch (e) {
      /* ignore */
    }
    // 清屏期间点击左侧列表 → 先恢复内容再让点击生效，直接切到对应会话。
    try {
      doc.addEventListener(
        'click',
        function (event) {
          if (!st.clear) return
          var target = event && event.target
          if (target && typeof target.closest === 'function' && target.closest('[class*="sidebarCol"]')) {
            st.clear = false
            applyClear()
            syncButtons()
          }
        },
        true,
      )
    } catch (e) {
      /* ignore */
    }
    // 关闭页面时立刻落一次进度，尽量让下次启动能接着播。
    try {
      global.addEventListener('beforeunload', function () {
        flushState()
      })
      global.addEventListener('pagehide', function () {
        flushState()
      })
    } catch (e) {
      /* ignore */
    }
    // 弹幕 canvas 跟随窗口尺寸。
    try {
      global.addEventListener('resize', function () {
        if (dmCanvas !== null) {
          dmResize()
          dmLastFrame = 0 // 避免 resize 后一帧按大 dt 跳
        }
      })
    } catch (e) {
      /* ignore */
    }
    global.__DSH_BILI_BG_API__ = {
      state: st,
      play: loadAndPlay,
      loadQueue: loadQueue,
      next: next,
      prev: prev,
      clear: toggleClear,
      focus: toggleFocus,
      wallpaper: toggleWallpaper,
      danmaku: toggleDanmaku,
      loop: toggleLoop,
      carousel: toggleCarousel,
      // 供自动化/排障：手动跑一次「结尾看门狗」检测。
      endCheck: checkPlaybackEnd,
      // 供自动化/排障：统一走当前模式的 seek（高清 → MSE 播放器；否则 media element）
      seek: function (t) {
        var target = Number(t)
        if (!isFinite(target)) return
        if (dashPlayer !== null) dashPlayer.seek(target)
        else if (video !== null) {
          try {
            video.currentTime = target
          } catch (e) {
            /* ignore */
          }
        }
      },
      hd: toggleHd,
      ffmpeg: {
        refresh: loadFfmpegStatus,
        install: toggleFfmpegInstall,
      },
      // 下载保存位置：refresh=重拉宿主默认目录/是否弹框；set=记住自定义目录；clear=恢复每次询问。
      downloadDir: {
        refresh: loadDownloadDir,
        set: commitDownloadDir,
        clear: function () {
          return commitDownloadDir('')
        },
      },
      open: openPanel,
      close: closePanel,
      openVideo: openCurrentVideo,
      tab: function (id) {
        if (panelSetTab) panelSetTab(id)
      },
      download: startDownloadCurrent,
      // 仅音频（等价于点面板里的「🎵 仅音频」）
      downloadAudio: function () {
        startDownloadCurrent('audio')
      },
      auth: {
        refresh: refreshAuth,
        startQr: startQrLogin,
        stopQr: stopQrLogin,
        logout: doLogout,
      },
      teardown: function () {
        stopDownloadPoll()
        stopFfmpegPoll()
        stopWarmSingleFile()
        stopDanmaku()
        revokePgcBlob()
        if (endWatchTimer !== null) {
          try {
            global.clearInterval(endWatchTimer)
          } catch (e) {
            /* ignore */
          }
          endWatchTimer = null
        }
        destroyDash()
        hideLayer()
        if (layer && layer.parentNode) layer.parentNode.removeChild(layer)
        if (panel && panel.parentNode) panel.parentNode.removeChild(panel)
        if (launch && launch.parentNode) launch.parentNode.removeChild(launch)
        applySurface(false)
        layer = null
        panel = null
        launch = null
      },
    }
  }

  start()
})(typeof window !== 'undefined' ? window : globalThis)