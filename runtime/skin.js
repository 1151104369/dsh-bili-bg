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
  // 把观看进度上报到 B 站账号（心跳）；旧宿主没有这个路由 → 静默跳过
  ROUTES.report = str(cfg.report)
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
  /** 整数夹到 [lo, hi]；非数字返回 lo。 */
  function clampNum(v, lo, hi) {
    var n = Number(v)
    if (!isFinite(n)) return lo
    n = Math.round(n)
    return n < lo ? lo : n > hi ? hi : n
  }
  function el(tag, className, text) {
    var node = doc.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }
  /** 设置项旁的「?」小图标：鼠标悬停显示 title 里的详细说明。 */
  function helpDot(tip) {
    var s = el('span', 'dsbili-help', '?')
    s.setAttribute('title', tip)
    s.setAttribute('aria-label', tip)
    s.setAttribute('role', 'img')
    return s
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
    // 专注状态下的「冷启动」：上次退出时开着专注且勾了续播 → 启动时不加载视频（不解析、不建 MSE、不拉弹幕），
    // 只把待恢复的信息记在这里；用户关闭专注（点恢复显示）时才 loadAndPlay。
    focusColdPending: null,
    veil: num(d.veil, 0.3, 0, 0.92),
    veilLight: num(d.veillight, 0.3, 0, 0.92),
    surface: 0.5,
    fit: 'width',
    preserveBg: true,
    rate: 1,
    expanded: false,
    clear: false,
    // 清屏前保存的界面不透明度/蒙版浓度（清屏时临时置 0，取消清屏后还原；不持久化）
    clearSaved: null,
    // 自动跳过片头片尾（总开关）+ 两个可选的附加项：开头广告/前情、片尾后的预告/推荐
    skipIntro: false,
    skipAd: true,
    skipRec: true,
    // 「片头秒数 / 片尾秒数」前面的勾选框：勾上 = 用自定义时长覆盖官方标记
    customIntro: false,
    customOutro: false,
    skipIntroSec: 90,
    skipOutroSec: 90,
    // 本次加载要恢复到的位置（用来判断「续播已经跳到片头之后」→ 不要再跳片头）
    resumeTarget: null,
    // 最近一次「上报观看进度到账号」的结果（仅内存，用来排障/提示）
    report: null,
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
    // 面板宽高（可拖右下角缩放，重启恢复）；空/0 表示用默认。
    panelSize: null,
    // 播放页「选集」折叠区（默认收起，点摘要展开）。
    episodeOpen: false,
    // 左侧导航是否收起（收起后只显示图标；默认展开）。
    navCollapsed: false,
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
    // 用户选过的清晰度 qn（0=未选，用每支视频的默认档）；跨重启、换视频记住。
    preferredQn: 0,
    dashVideoIndex: 0,
    dashAudioIndex: 0,
    // 当前视频去重后的清晰度列表（每个高度一条，已优选编码）。
    hdQualities: [],
    // 当前分P（1-based）与该视频的分P列表（无分P时 pages=[]）。
    pid: 1,
    pages: [],
    // 选集网格分页（每页 50 集）；NULL/越界时按当前集号自动落页。
    episodePage: 1,
    // 选集分组下拉当前项：arc:<index> / main / sec:<index> / collection
    episodeTab: 'main',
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
  var dmLastTime = 0
  var dmLastFrame = 0
  // 弹幕文字预渲染缓存（text+size+color → 离屏小位图）：每帧只 drawImage，不再逐条 strokeText/fillText
  var dmSprites = new Map()
  // DOM 路径只需要宽度：复用一个测量 canvas，并按「字号|文本」缓存宽度，不再为每条新文本真的光栅化一张位图
  var dmMeasureCtx = null
  var dmMeasureCache = new Map()
  // DOM 弹幕层：每条弹幕一个 span，只用 transform 动画（WAAPI），
  // 动画由合成器线程按显示刷新推进，不依赖 JS 每帧重算位置。canvas 仅作无 WAAPI 时的兜底。
  // 弹幕位置 = 媒体时钟 τ 的纯函数：x_i(τ) = dmW − v·(τ − startT_i)，v 全屏唯一（dmGeo.v）。
  var dmLayer = null
  var dmDomMode = false
  var dmDomPaused = false
  var dmDomSyncAt = 0
  var dmResync = false
  var dmW = 0
  var dmH = 0
  // 当前生效的几何：{ w: 弹幕区宽, h: 高, v: 全局滚动速度(px/媒体秒) }；变化时整层按 τ 重排
  var dmGeo = null
  var dmGeoSig = ''
  // 弹幕平滑时钟：video.currentTime 在部分内核/硬件解码下是台阶式更新的（每帧跳几十~几百毫秒），
  // 直接拿它算弹幕 x 就会「一顿一顿、每步跨得大」。这里用 rAF 的真实耗时推进一个本地时钟，
  // 再轻轻向 currentTime 靠拢；只有大跳（seek/卡顿恢复）才直接重新对齐。
  var dmClockT = 0
  var dmClockAt = 0
  var dmClockRate = 1
  var dmClockReady = false
  // requestVideoFrameCallback 逐帧时钟：每次视频帧真正呈现时给出 mediaTime（不受 currentTime 台阶影响）
  var dmRvfcId = 0
  var dmRvfcHas = false
  var dmRvfcTotal = 0
  var dmRvfcT = 0
  var dmRvfcP = 0
  // 弹幕层实测 rAF 帧率（写进 hdDiag.dm 排障用）
  var dmFps = 0
  var dmFpsFrames = 0
  var dmFpsAt = 0
  // 每帧弹幕时钟推进量（ms，平均）——平滑的话应≈帧间隔；跳变会体现在这条均值/最大值
  var dmStepAcc = 0
  var dmStepN = 0
  var dmStepMs = 0
  var dmStepPrev = -1
  var fpsEl = null
  var fpsTimer = null
  var fpsLast = null
  // 播放卡顿事件计数（排障用）：waiting / stalled / seeking / seeked … 及最近 24 条事件
  var ioStats = { waiting: 0, stalled: 0, seeking: 0, seeked: 0, ended: 0, error: 0, playing: 0, emptied: 0, last: [] }
  var panel = null
  var launch = null
  var titleEl = null
  var metaEl = null
  var nowLabelEl = null
  var chargingBadgeEl = null
  var statusEl = null
  var listEl = null
  var inputEl = null
  var playBtn = null
  var prevBtn = null
  var nextBtn = null
  var miniNextBtn = null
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
  var srcDanceUpSortWrap = null
  var fitBtn = null
  var bgBtn = null
  var miniPlayBtn = null
  var clearBtn = null
  var settingsClearBtn = null
  var miniFocusBtn = null
  var rateVal = null
  var rateRange = null
  var rateButtons = []
  var skipToggle = null
  var skipAdToggle = null
  var skipRecToggle = null
  var skipCustomIntroToggle = null
  var skipCustomOutroToggle = null
  var skipIntroInput = null
  var skipOutroInput = null
  var progressRange = null
  var progressPlayed = null // 已播放填充层(0→当前进度;背后的缓存数据已被配额回收,纯视觉)
  var progressBuffered = null // 进度条里的「缓冲进度」分层（分段渲染 buffered 区间，空洞一眼可见）
  var progressSkipMarks = null // 进度条上的「跳过片头/片尾」标记（官方 op.end / ed.start）
  var progressThumb = null // 自绘滑块圆点（原生 thumb 在部分内核里垂直锚定不可控，自绘保对齐）
  var progressTime = null
  var previewBufferInfoEl = null // 进度条下本地可播缓冲的秒数说明（仅在预览单文件有真实数据时出现）
  var pageWrap = null
  // 番剧的预告/花絮/PV（season.section）单独一行，不混进正片「第N话」选集。
  var sectionWrap = null
  // 播放页「选集」折叠容器 + 摘要（替代原来常驻顶部的选集区）
  var episodeBox = null
  var episodeSummaryEl = null
  var episodePagerEl = null
  var EPISODE_PAGE_SIZE = 50
  // UP 主合集/播放列表（view.ugc_season）
  var collectionWrap = null
  // 固定底部 Mini Player（非播放页显示当前媒体与快捷播放/暂停）
  var miniPlayerEl = null
  var miniTitleEl = null
  var miniTimeEl = null
  var miniToggleBtn = null
  // 面板右下角缩放手柄
  var resizeHandle = null
  var navEl = null
  var navToggleEl = null
  var resizeRaf = 0
  var pendingResize = null
  var resizeFrameStats = null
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
  // 代理转发的单文件（番剧试看/充电专属预览/匿名 720p 等）：dsh-app 转发层下 <video>
  // 拿不到 seekable（Content-Length 被吞），用户拖动或续播时按需把整段下载成 Blob 再跳
  //（Blob 本地可 seek）。不再只限番剧：普通视频的平台预览同样只有这段单文件。
  var blobSeekUrl = ''
  var blobSeekBusy = false
  var blobSeekPromise = null
  var blobSeekWanted = null
  // 续播时在 Blob 就绪前故意不加载代理源（避免先从 0 出声）：就绪后按这个意图起播。
  var blobSeekAutoPlay = null
  // 最近一次「续播/拖动」交给原生 seek 或 MSE 播放器的目标秒数。seek 在部分内核是异步的，
  // 刚交出去时 video.currentTime 还可能是 0；落盘时用它兜底，别把账号恢复到的进度写成 0。
  // 一旦 video.currentTime 有了真实值（>1s）或用户自己把进度拖回开头，就清掉不再使用。
  var resumeTimeHint = null
  var blobSeekPct = 0
  var blobSeekCtrl = null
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
    // DOM 弹幕层：和 canvas 同位置、同层级（video 之上、蒙版之下）。支持 WAAPI 就用它当主渲染器。
    dmLayer = el('div', 'dsbili-dmlayer')
    dmLayer.id = 'dsbili-dmlayer'
    dmLayer.setAttribute('aria-hidden', 'true')
    dmDomMode = typeof dmLayer.animate === 'function'
    if (dmDomMode) dmCanvas.style.display = 'none'

    layer.appendChild(video)
    layer.appendChild(dmCanvas)
    layer.appendChild(dmLayer)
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
    video.addEventListener('ended', onVideoEnded)
    // 弹幕 rAF 只在播放活跃时跑：这些事件负责把暂停/缓冲后的循环重新叫醒（dmWake 已在跑时 no-op）
    ;['play', 'playing', 'seeked', 'canplay', 'loadeddata'].forEach(function (type) {
      video.addEventListener(type, dmWake)
    })
    // 视频倍速变了：整层弹幕动画的 playbackRate 立即统一成新倍速（不再每帧逐条比较）
    video.addEventListener('ratechange', dmApplyDomRate)
    video.addEventListener('seeked', function () {
      if (previewClip) {
        previewSeekPending = false
        syncPreviewClock()
      }
      updateProgressUi()
    })
    video.addEventListener('playing', function () {
      if (previewClip) syncPreviewClock()
    })
    video.addEventListener('pause', function () {
      if (previewClip) syncPreviewClock()
    })
    video.addEventListener('ratechange', function () {
      if (previewClip) syncPreviewClock()
    })
    video.addEventListener('loadedmetadata', onLoadedMetadata)
    video.addEventListener('timeupdate', onTimeUpdate)
    video.addEventListener('pause', function () {
      persist()
      // 暂停时立刻把当前进度同步到账号（不等下一次 12s 心跳）
      reportProgress(true)
    })
    // 卡顿排障：记录元素层面的缓冲/seek 事件（写进 hdDiag.io）
    ;['waiting', 'stalled', 'seeking', 'seeked', 'ended', 'error', 'playing', 'emptied', 'loadeddata'].forEach(function (type) {
      video.addEventListener(type, function () {
        ioStats[type] = (ioStats[type] || 0) + 1
        // 任何 seek（拖动、跳片头片尾、续播）都让 DOM 弹幕按新时间重排
        if (type === 'seeking') dmResync = true
        var rec = { e: type, at: Date.now() }
        try {
          rec.t = Math.round((video.currentTime || 0) * 10) / 10
        } catch (e) {
          /* ignore */
        }
        if (ioStats.last.length >= 24) ioStats.last.shift()
        ioStats.last.push(rec)
      })
    })
    return layer
  }

  /** 把"续播"暂存的位置落到 video 上（元数据/数据就绪时各试一次）。 */
  function applyPendingSeek() {
    if (st.pendingSeek === null || video === null) return
    // 已切到本地 Blob（activateBlobSeek 已消费并落位）：pendingSeek 已在激活时清掉，这里不会再到。
    // 正在加载 blob: 的过渡态：applyPendingSeek 不灌位置（旧 MSE 元素也可能触发）。
    var target = st.pendingSeek
    st.resumeTarget = Number(target) > 2 ? Number(target) : null
    if (Number(target) > 1) resumeTimeHint = Number(target)
    // MSE 模式：交给播放器按两轨对称 seek（未就绪时它自己排队）。
    if (st.hdEffective && dashPlayer !== null) {
      st.pendingSeek = null
      dashPlayer.seek(target)
      return
    }
    // 相对代理的单文件（番剧试看/普通视频平台预览）：dsh-app 下没有真实 seekable，
    // 直接赋值会被钳回 0并让续播位置丢在从 0 开始的播放里。改为走 Blob 缓存，就绪后跳回目标。
    // 注意要跳过正在加载的 blob: 源本身（已从缓存续播成功或已切成本地 Blob），否则会递归缓存。
    var alreadyBlob = typeof video.src === 'string' && video.src.indexOf('blob:') === 0
    if (!alreadyBlob && isProxySingleFile() && canBlobSeek()) {
      var proxyTarget = Number(target) || 0
      if (!(proxyTarget > 0)) return
      st.pendingSeek = proxyTarget
      if (canPreviewFastClip() && !previewIndexUnsupported()) {
        // 充电专属预览等：续播只需目标附近窗口，不必先等整段下载。
        if (previewClip && String(video.src || '') === previewClip.url && previewNativeSeek(proxyTarget)) {
          st.pendingSeek = null
          return
        }
        var resumeIntent = blobSeekAutoPlay !== null ? blobSeekAutoPlay === true : st.playing === true
        if (!previewClipBusy) {
          requestPreviewClip(proxyTarget, resumeIntent, true, 'resume')
        }
        return
      }
      // 用尚未被覆盖的起播意图（blobSeekAutoPlay）或 st.playing；避免中途 pause() 改掉它。
      blobResume(proxyTarget, blobSeekAutoPlay !== null ? blobSeekAutoPlay === true : st.playing === true)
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
    if (previewClip) maybePrefetchPreviewNext()
    var now = Date.now()
    if (now - lastPlaybackPersist > 5000) {
      lastPlaybackPersist = now
      persist()
    }
  }

  // ── 自动跳过片头 / 片尾（设置里开关）──
  var skipCtx = null
  /** 改了开关或秒数 → 清掉「这个媒体已跳过」的状态。 */
  function resetSkipFlags() {
    skipCtx = null
  }
  /** 视频（MSE 下连同音频）缓冲是否覆盖某个时刻（两端各留一点余量）。 */
  function videoBufferCovers(sec) {
    if (video === null) return false
    // MSE：用 dash 播放器自己的两轨区间判断（比 video.buffered 更可信：
    // 有的内核 video.buffered 是两轨并集，视频轨还没数据时它也会显示有缓冲）
    if (dashPlayer !== null && st.hdEffective === true) {
      try {
        var dg = dashPlayer.diag()
        var vr = dg && dg.video && dg.video.ranges
        var ar = dg && dg.audio && dg.audio.ranges
        var okV = false
        if (Array.isArray(vr)) {
          for (var j = 0; j < vr.length; j += 1) {
            if (sec >= vr[j][0] - 0.3 && sec <= vr[j][1] - 0.6) okV = true
          }
        }
        if (okV) {
          var okA = !(Array.isArray(ar) && ar.length)
          if (!okA) {
            for (var k = 0; k < ar.length; k += 1) {
              if (sec >= ar[k][0] - 0.3 && sec <= ar[k][1] - 0.6) okA = true
            }
          }
          return okA
        }
        return false
      } catch (e0) {
        /* fall through to video.buffered */
      }
    }
    try {
      var b = video.buffered
      if (!b) return false
      for (var i = 0; i < b.length; i += 1) {
        if (sec >= b.start(i) - 0.3 && sec <= b.end(i) - 0.6) return true
      }
    } catch (e) {
      /* ignore */
    }
    return false
  }
  /** 是否已经有任何已缓冲数据（用来判断「播放器已经真的在拉流」，而不是只有 init 段）。 */
  function videoHasData() {
    if (video === null) return false
    try {
      var b = video.buffered
      if (b && b.length > 0) return true
    } catch (e) {
      /* ignore */
    }
    if (dashPlayer !== null) {
      try {
        var dg = dashPlayer.diag()
        var vr = dg && dg.video && dg.video.ranges
        if (Array.isArray(vr) && vr.length > 0) return true
      } catch (e2) {
        /* ignore */
      }
    }
    return false
  }
  /** 把播放位置直接跳到目标秒（MSE 走 dash 播放器，否则改 video.currentTime）。 */
  function seekPlaybackTo(sec) {
    var target = Math.max(0, Number(sec) || 0)
    // 主动改播放位置（跳过片头片尾/回放等）：之前续播目标的兜底不再适用。
    resumeTimeHint = null
    st.resumeTarget = null
    if (dashPlayer !== null) dashPlayer.seek(target)
    else if (video !== null) {
      if (previewClip) {
        if (!previewNativeSeek(target) && !previewQueuedSeek(target, st.playing === true || previewClipAutoPlay === true)) requestPreviewClip(target, st.playing === true || previewClipAutoPlay === true, false, 'seek')
        return
      }
      try {
        video.currentTime = target
      } catch (e) {
        /* ignore */
      }
    }
  }

  // 画面卡住（同一位置、没有当前帧）自愈：轻微前进一点，让 MSE 重新取帧
  var lastFrameT = -1
  var lastFrameAt = 0
  var stuckNudgeAt = 0
  function recoverStuckFrame(t) {
    if (video === null) return
    var now = Date.now()
    if (st.busy === true || st.progressDragging === true) {
      lastFrameT = t
      lastFrameAt = now
      return
    }
    // 播放器正在 seek/回填时不要再插一脚：那会把正在进行的回填打断，
    // 表现出来就是「每隔几秒卡一下」。
    if (dashPlayer !== null && typeof dashPlayer.busy === 'function' && dashPlayer.busy()) {
      lastFrameT = t
      lastFrameAt = now
      return
    }
    try {
      if (video.seeking === true) {
        lastFrameT = t
        lastFrameAt = now
        return
      }
    } catch (e3) {
      /* ignore */
    }
    var rs = 0
    try {
      rs = Number(video.readyState) || 0
    } catch (e) {
      rs = 0
    }
    if (rs >= 2 || !(t >= 2)) {
      lastFrameT = t
      lastFrameAt = now
      return
    }
    if (Math.abs(t - lastFrameT) > 0.05) {
      lastFrameT = t
      lastFrameAt = now
      return
    }
    // 同一位置、无当前帧，持续 3s：多半是正好停在某个分片边界（某条轨的数据晚了几十毫秒）
    if (now - lastFrameAt < 3000) return
    if (now - stuckNudgeAt < 6000) return
    stuckNudgeAt = now
    lastFrameAt = now
    if (dashPlayer !== null) dashPlayer.seek(t + 0.4)
    else {
      if (previewClip) {
        // 局部窗口时不越过窗口尾；靠接下一窗处理。
        if (previewContinueWaiting || previewBufferCtrl || previewBufferRetryAt > Date.now()) return
        if (!previewNativeSeek(t + 0.4) && !previewQueuedSeek(t + 0.4, true)) continuePreviewClip()
        return
      }
      try {
        video.currentTime = t + 0.4
      } catch (e2) {
        /* ignore */
      }
    }
    setStatus('画面停住了，已尝试继续播放…', '')
  }

  /**
   * 当前时间若在片头/片尾区间 → 跳一次。
   * 优先用 B 站给每集的官方标记（PGC season.episode.skip：op=片头、ed=片尾，单位秒）；
   * 没有标记的集（普通 BV、部分番剧）才回退到设置里手填的片头/片尾秒数。
   * 每个区间只自动跳一次（用户手动拖回不会反复跳）。只在可 seek 的 DASH/MSE 高清下生效。
   */
  function maybeAutoSkip(t, dur) {
    var masterOn = st.skipIntro === true
    if (!masterOn || !st.current) return false
    if (st.hdEffective !== true) return false
    if (st.progressDragging) return false
    // 正在解析/切换（含切清晰度、换集）时不跳，避免和 pendingSeek 抢同一个 seek
    if (st.busy === true) return false
    // pendingSeek 是「要从别处恢复到的位置」时才需要让路；=0 只是正常从头播，不拦
    if (Number(st.pendingSeek) > 0) return false
    var cur = st.current
    var sk = cur.skip
    var officialIntro = false
    var officialOutro = false
    var opStart = 0
    var opEnd = 0
    var edStart = 0
    var edEnd = 0
    if (sk && sk.op && sk.ed) {
      opStart = Math.max(0, Number(sk.op.start) || 0)
      opEnd = Math.max(0, Number(sk.op.end) || 0)
      edStart = Math.max(0, Number(sk.ed.start) || 0)
      edEnd = Math.max(0, Number(sk.ed.end) || 0)
      officialIntro = opEnd > opStart + 1
      officialOutro = edEnd > edStart + 1
    }
    // 两个可选的附加项（设置里独立开关，默认开）：
    //  - skipAd ：片头开始之前的广告/前情提要也跳过（直接从本集开头跳到片头结束）
    //  - skipRec：片尾之后的下集预告/推荐也跳过（跳过片尾时直接进下一集）
    var skipAdOn = st.skipAd !== false
    var skipRecOn = st.skipRec !== false
    var manualIntro = Math.max(0, Number(st.skipIntroSec) || 0)
    var manualOutro = Math.max(0, Number(st.skipOutroSec) || 0)
    // 自定义时长：勾上「片头时长 / 片尾时长」前面的复选框才生效，并且覆盖官方标记。
    // 没勾就只用官方标记（没有官方标记的那一边就不跳）。
    var useManualIntro = st.customIntro === true && manualIntro > 0
    var useManualOutro = st.customOutro === true && manualOutro > 0
    var useOfficialIntro = officialIntro && !useManualIntro
    var useOfficialOutro = officialOutro && !useManualOutro
    if (!useOfficialIntro && !useOfficialOutro) {
      if (!useManualIntro && !useManualOutro) return false
      var sumManual = (useManualIntro ? manualIntro : 0) + (useManualOutro ? manualOutro : 0)
      if (dur <= sumManual + 5) return false // 短片（PV/花絮）不跳
    }
    var introEnd = useOfficialIntro ? opEnd : manualIntro
    if (skipCtx === null || skipCtx.cur !== cur) {
      skipCtx = { cur: cur, introDone: false, outroDone: false }
      // 续播位置已经在片头之后：不要再跳片头（否则会把刚恢复的进度拽回去）
      if (Number(st.resumeTarget) > introEnd + 2) skipCtx.introDone = true
      st.resumeTarget = null
    }
    // 片头：官方标记默认只跳 op 区间（保留 op.start 之前的前情提要/广告）；
    // 勾上 skipAd 后从一开头（0s）就跳到片头结束，把开头广告也一起跳过。
    // 手填秒数本来就是从开头起跳，不再区分。
    var needIntro
    if (useOfficialIntro) {
      needIntro = skipAdOn ? t < opEnd - 0.5 : t >= opStart - 0.3 && t < opEnd - 0.5
    } else if (useManualIntro) {
      needIntro = t < manualIntro - 0.3
    } else {
      needIntro = false
    }
    if (!skipCtx.introDone && needIntro) {
      if (video === null) return false
      var rs = 0
      try {
        rs = Number(video.readyState) || 0
      } catch (e) {
        rs = 0
      }
      // 官方标记：目标位置不用等缓冲（seek 过去由播放器回填）；
      // 手填秒数仍要求目标位置已缓冲，避免刚开播只有 init 段时 seek 打断正常回填（会卡死）。
      var bufferedOk = useOfficialIntro ? videoHasData() : videoBufferCovers(introEnd)
      if (rs < 2 || !bufferedOk) return false
      skipCtx.introDone = true
      // 稍微多前进 0.5s：正好落在区间边界上时，某条轨的第一帧可能晚一点点（元素会停在原地等数据）
      seekPlaybackTo(useOfficialIntro ? introEnd + 0.5 : introEnd)
      setStatus(
        useOfficialIntro
          ? skipAdOn
            ? '已跳过开头广告 + 片头（官方标记）'
            : '已跳过片头（官方标记）'
          : '已跳过片头 ' + manualIntro + ' 秒',
        '',
      )
      return true
    }
    // 片尾
    var needOutro = useOfficialOutro
      ? edEnd > edStart + 1 && t >= edStart - 0.2 && t < edEnd - 0.3
      : useManualOutro && t >= dur - manualOutro
    if (!skipCtx.outroDone && needOutro) {
      if (video === null) return false
      if (useOfficialOutro) {
        // 勾上「片尾后的预告/推荐也跳过」：到 ed.start 直接进结束流程（下一集/连播/循环），
        // 既不播 ED 也不播后面那段推荐（那段通常没缓冲，seek 过去还要等回填会卡几秒）。
        if (skipRecOn) {
          skipCtx.outroDone = true
          setStatus('已跳过片尾 + 下集预告/推荐（官方标记）', '')
          onEnded()
          return true
        }
        // 没勾：只跳过 ED 本身，跳到 ed.end 之后把下集预告/推荐看完，再自然进下一集
        var rs2 = 0
        try {
          rs2 = Number(video.readyState) || 0
        } catch (e2) {
          rs2 = 0
        }
        // 片尾不要求目标位置已缓冲（缓冲有洞时也必须能跳，否则会「卡在片尾」）
        if (rs2 < 2) return false
        skipCtx.outroDone = true
        // 别正好停在 ed.end 边界，往片尾之后多走 0.6s，保证两轨都已有数据
        seekPlaybackTo(Math.min(edEnd + 0.6, Math.max(edEnd, dur - 0.5)))
        setStatus('已跳过片尾（官方标记，保留末尾预告/推荐）', '')
        return true
      }
      skipCtx.outroDone = true
      setStatus('已跳过片尾 ' + manualOutro + ' 秒', '')
      onEnded()
      return true
    }
    return false
  }

  // ── 播放进度同步到 B 站账号（观看历史 / 继续播放）──
  var lastReportAt = 0
  var lastReportPlayed = -1
  var lastReportKey = ''
  var reportBusy = false

  /**
   * 上报当前播放进度给账号：每 ~12s 一次，暂停/播完时 force 立即发。
   * 未登录、旧宿主没有 report 路由、取不到 cid 时静默跳过，绝不影响播放。
   */
  function reportProgress(force, finished) {
    if (!ROUTES.report || !st.loggedIn || !st.current || video === null) return
    if (reportBusy) return
    var cur = st.current
    var cid = Number(cur.cid) || 0
    if (!cid) return
    var t = 0
    try {
      t = videoTime()
    } catch (e) {
      return
    }
    if (!(t >= 1)) return
    var now = Date.now()
    if (!force && now - lastReportAt < 12000) return
    var key = String(cur.epId || '') + '|' + String(cur.bvid || '') + '|' + String(cid)
    if (!force && lastReportKey === key && Math.abs(t - lastReportPlayed) < 3) return
    lastReportAt = now
    lastReportPlayed = t
    lastReportKey = key
    reportBusy = true
    var payload = {
      bvid: cur.bvid || '',
      aid: Number(cur.aid) || 0,
      cid: cid,
      epId: cur.pgc === true ? Number(cur.epId) || 0 : 0,
      seasonId: cur.pgc === true ? Number(cur.seasonId) || 0 : 0,
      seasonType: cur.pgc === true ? Number(cur.seasonType) || 0 : 0,
      playedTime: finished === true ? -1 : Math.round(t),
      duration: Math.round(Number(cur.duration) || 0),
    }
    var settle = function (ok, error) {
      reportBusy = false
      st.report = { at: Date.now(), ok: ok === true, error: error ? String(error) : '', played: payload.playedTime }
    }
    try {
      global
        .fetch(ROUTES.report, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          // 关闭窗口/刷新时也能把最后一次进度发完（请求体很小，适合 keepalive）。
          keepalive: true,
        })
        .then(function (res) {
          return res.json()
        })
        .then(
          function (d) {
            settle(d && d.ok === true, d && d.error)
          },
          function (err) {
            settle(false, err && err.message ? err.message : err)
          },
        )
    } catch (e) {
      settle(false, e && e.message ? e.message : e)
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

  /** 上次画出的缓冲布局签名：区间/时长没变就不重建 span（timeupdate 和 800ms 看门狗都会调这里）。 */
  var bufferedSig = ''
  /** 把缓冲区间画进进度条底下的缓冲层（一段一个 span，空洞就是空隙）。 */
  function renderBuffered() {
    if (progressBuffered === null) return
    var dur = playbackDisplayDuration()
    if (!(dur > 0)) {
      if (bufferedSig !== 'z') {
        bufferedSig = 'z'
        progressBuffered.textContent = ''
        progressBuffered.setAttribute('data-has', '0')
      }
      renderPreviewBufferInfo([])
      return
    }
    var rs = playableBufferedRanges()
    if (previewClip) {
      // 局部片段自己的 video.buffered 是原生 0..30s，按逻辑起点平移；再把已经完整取回、
      // 马上可以接播的后续本地小窗并入，才是整条进度条上真正可播的缓冲。
      rs = previewPlayableBufferedRanges()
    }
    // 签名按 0.1% 粒度取整：CSV 式拼接，避免每 250ms 把同一份底纹删了重建
    var parts = [String(Math.round(dur * 10))]
    for (var si = 0; si < rs.length; si += 1) {
      var s0 = (rs[si][0] / dur) * 100
      var e0 = Math.min(100, (rs[si][1] / dur) * 100)
      if (e0 <= s0) continue
      parts.push(Math.round(s0 * 10) / 10 + ':' + Math.round(e0 * 10) / 10)
    }
    var sig = parts.join('|')
    if (sig === bufferedSig) {
      // 区间没变不代表剩余秒数没变：缓冲条不动时「已缓冲 N:NN」仍要随播放倒计时。
      renderPreviewBufferInfo(rs)
      return
    }
    bufferedSig = sig
    progressBuffered.textContent = ''
    for (var i = 0; i < rs.length; i += 1) {
      var s = Math.round((rs[i][0] / dur) * 1000) / 10
      var e = Math.round(Math.min(100, (rs[i][1] / dur) * 100) * 10) / 10
      if (e <= s) continue
      var span = doc.createElement('span')
      span.style.left = s + '%'
      span.style.width = e - s + '%'
      progressBuffered.appendChild(span)
    }
    progressBuffered.setAttribute('data-has', rs.length > 0 ? '1' : '0')
    renderPreviewBufferInfo(rs)
  }
  /** 仅预览本地窗口显示：缓冲到当前播放点之后多少秒。没有已组装数据就不显示、不虚报。 */
  function renderPreviewBufferInfo(rs) {
    if (previewBufferInfoEl === null) return
    if (!previewClip) {
      previewBufferInfoEl.setAttribute('hidden', '')
      previewBufferInfoEl.setAttribute('data-sec', '0')
      return
    }
    var now = videoTime()
    var maxEnd = now
    for (var bri = 0; bri < rs.length; bri += 1) {
      if (rs[bri][0] <= now + 0.6 && rs[bri][1] > maxEnd) maxEnd = rs[bri][1]
    }
    var ahead = Math.max(0, Math.floor(maxEnd - now))
    // 用实际本机 Blob 的前向覆盖（不是网络正在取或磁盘缓存中的整片）。
    previewBufferInfoEl.removeAttribute('hidden')
    previewBufferInfoEl.setAttribute('data-sec', String(ahead))
    previewBufferInfoEl.textContent = ahead > 0 ? '本地已缓冲 ' + formatTime(ahead) : '当前小窗已可取用'
  }

  /** 把当前进度/时长写到进度条与时间文字。 */
  // 进度条上标出「跳过片头/片尾」的位置：官方标记优先，没有就用设置里手填的秒数。
  var skipMarksKey = ''
  function renderSkipMarks(dur) {
    if (progressSkipMarks === null) return
    var cur = st.current
    var total = Number(dur) || Number(st.duration) || 0
    var sk = cur && cur.skip
    var opEnd = sk && sk.op ? Number(sk.op.end) || 0 : 0
    var edStart = sk && sk.ed ? Number(sk.ed.start) || 0 : 0
    var manualIntroSec = Math.max(0, Number(st.skipIntroSec) || 0)
    var manualOutroStart = total > 0 && Number(st.skipOutroSec) > 0 ? Math.max(0, total - Number(st.skipOutroSec)) : 0
    // 与自动跳过同一套规则：自定义勾上 = 覆盖官方；没勾 = 只有官方标记才跳（没标记就不画标记）
    var useOfficialIntro = opEnd > 1 && st.customIntro !== true
    var useManualIntro = st.customIntro === true && manualIntroSec > 1
    var useOfficialOutro = edStart > 1 && st.customOutro !== true
    var useManualOutro = st.customOutro === true && manualOutroStart > 1
    var key = [
      cur ? cur.epId || cur.bvid || '' : '',
      Math.round(total * 10),
      st.skipIntro === true,
      useOfficialIntro,
      useManualIntro,
      useOfficialOutro,
      useManualOutro,
      manualIntroSec,
      Math.round(manualOutroStart),
    ].join('|')
    if (key === skipMarksKey) return
    skipMarksKey = key
    progressSkipMarks.textContent = ''
    if (!(total > 0) || st.skipIntro !== true) return
    var marks = []
    if (useOfficialIntro) marks.push({ sec: opEnd, cls: 'dsbili-skipmark-intro', title: '片头结束（官方标记） ' + formatTime(opEnd) })
    else if (useManualIntro) marks.push({ sec: manualIntroSec, cls: 'dsbili-skipmark-intro', title: '片头结束（自定义） ' + formatTime(manualIntroSec) })
    if (useOfficialOutro) marks.push({ sec: edStart, cls: 'dsbili-skipmark-outro', title: '片尾开始（官方标记） ' + formatTime(edStart) })
    else if (useManualOutro && manualOutroStart < total - 1) marks.push({ sec: manualOutroStart, cls: 'dsbili-skipmark-outro', title: '片尾开始（自定义） ' + formatTime(manualOutroStart) })
    for (var i = 0; i < marks.length; i += 1) {
      var m = marks[i]
      if (!(m.sec > 0) || m.sec >= total - 0.5) continue
      var node = el('span', 'dsbili-skipmark ' + m.cls)
      node.style.left = (m.sec / total) * 100 + '%'
      node.setAttribute('title', m.title)
      progressSkipMarks.appendChild(node)
    }
  }
  function updateProgressUi() {
    if (video === null) return
    var dur = playbackDisplayDuration()
    var cur = 0
    try {
      cur = videoTime()
    } catch (e) {
      /* ignore */
    }
    // 浏览器还没解析出时长时，用播放接口返回的 duration 兜底，保证进度条刻度正确。
    // 非预览路径：浏览器还没解析出时长时，用播放接口返回的 duration 兜底。
    if (dur <= 0 && st.duration > 0) dur = st.duration
    renderSkipMarks(dur)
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
    updateMiniPlayer()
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
    // 失去画面焦点/切到专注隐藏时停止前景与后台取数并释放本地预览窗，不把藏起来的视频继续联网缓冲。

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
   * 当前是否在走「相对代理的单文件」：不是 MSE 分轨，也没有直连本机 http。
   * dsh-app:// 页面下相对代理会丢 Content-Length，video.seekable 恒为空，
   * 直接赋 currentTime 会被钳回 0（表现为从头播/拖不动），只能走 Blob 缓存。
   */
  function isProxySingleFile() {
    if (!st.current || !st.srcRel) return false
    if (st.current.hd === true) return false
    if (st.hdEffective || dashPlayer !== null) return false
    return st.srcFallback === true || st.srcAbs === ''
  }

  /**
   * 当前代理单文件是否归入「Blob 缓存兜底」范围：
   *   · 番剧单文件/试看（PGC 一直如此）；
   *   · 普通视频的平台预览单文件（充电专属等 previewOnly=true：playurl 只给 durl，
   *     没有 DASH 可切，登录后也拖不动，必须由本地 Blob 提供 seek）。
   * 匿名普通 BV 的 720p 单文件不在此列：整支可能有几百 MB，不为它自动整段下载；
   * 用户登录后就能走 DASH。
   */
  function isPreviewSingle(cur) {
    if (!cur || cur.pgc === true || cur.hd === true) return false
    // 只用宿主明确标注的 previewOnly（充电专属预览）：普通视频 DASH 临时失败回退的单文件
    // 不能冒充预览，否则会把上百 MB 的正片也当试看片段整段预取/显示错误标签。
    return cur.previewOnly === true
  }
  /** 旧宿主兼容（未重启、没有 previewOnly 字段）：它回退单文件时会带 fallback 文案。 */
  function oldHostSingleFallback(cur) {
    return (
      !!cur &&
      cur.pgc !== true &&
      cur.hd !== true &&
      typeof cur.previewOnly !== 'boolean' &&
      typeof cur.fallback === 'string' &&
      // 只认平台拿不到分轨的预览回退；匿名普通 BV 的「高清需登录，已回退 720p」不在此列。
      (cur.fallback.indexOf('无 DASH 分轨') !== -1 || cur.fallback.indexOf('预览') !== -1)
    )
  }
  function isBlobSingleFile() {
    if (!st.current || !isProxySingleFile()) return false
    return st.current.pgc === true || isPreviewSingle(st.current) || oldHostSingleFallback(st.current)
  }

  /** 当前单文件 <video> 是否真的能原生 seek（有非空 seekable 区间）。 */
  function coreSingleSeekable() {
    try {
      if (video === null || !video.seekable || video.seekable.length === 0) return false
      var end = Number(video.seekable.end(video.seekable.length - 1)) || 0
      var start = Number(video.seekable.start(0)) || 0
      return end > start + 1
    } catch (e) {
      return false
    }
  }

  /** 当前环境是否支持 Blob 缓存（整段 fetch 成 Blob 后可本地 seek）。 */
  function canBlobSeek() {
    return (
      isBlobSingleFile() &&
      typeof global.fetch === 'function' &&
      typeof global.Blob === 'function' &&
      !!global.URL &&
      typeof global.URL.createObjectURL === 'function'
    )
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

  /** 回收「按需/预取的代理单文件 Blob」（换视频/关闭时释放内存并中止后台下载）。 */
  // ────────────────────────────── 预览单文件：只取附近片段 ──────────────────────────────
  //
  // 充电专属等预览只有一条普通 MP4（实测 25:15 / 90.6MB，索引 moov 在前约 1.9MB）。
  // 以前的“拖动”要先把整条流下载成 Blob，于是想看 10:00 也要等全部 90MB。这里直接读
  // ftyp+moov 的样本表，取出目标附近的关键帧视频和对应 AAC 音频，按原样本字节重排成
  // 一个很小的本地 MP4（每个样本一 chunk、重新写时间/大小/偏移表）。整段缓存仍保留作
  // 后备：索引不支持的封装（moov 在尾部、fMP4、无 stss 等）或取片段失败就走旧流程。
  var previewClip = null // 当前 video 正在播的局部片段 { url, offset, nativeDuration, sourceDuration, reachesSourceEnd, nextTarget, coverEnd }
  // 当前窗口之后已经取回、组装好的连续小窗队列。每个都是可立即切换的本地 Blob；
  // 预取是后台行为，用户换目标/失败回退/换片时统一释放。只保留未来，不累积已播完的窗。
  var previewClipQueue = []
  var previewContinueWaiting = false // 窗口已播到尾，正等后台队列的下一窗就绪
  var previewBufferCtrl = null // 进行中的后台预取（同一时间只取一窗，按队列顺序填）
  var previewBufferEpoch = 0 // 取消/换目标后递增，旧请求晚到也不会入队
  var previewBufferInflightBytes = 0 // 正在组装中的那一窗大小（计划范围），计入预算避免短暂双倍峰值
  var previewBufferRetryAt = 0
  var previewClipBusy = false
  var previewClipCtrl = null
  var previewClipWanted = null
  var previewClipAutoPlay = null
  var previewClipIsResume = false
  var previewJobToken = 0
  var previewIndexCache = null // { src, ctrl, promise, info, unsupported }
  var previewClipWindow = 30 // 秒；从目标所在关键帧起取约 30s，连续播放时提前取下一窗
  var PREVIEW_BUFFER_AHEAD_SEC = 300 // 后台持续向前保留约 5 分钟，网络波动时由本地小窗顶住
  var PREVIEW_BUFFER_BYTE_LIMIT = 32 * 1024 * 1024 // Queue 内存/已取字节上限，先到者限制
  var PREVIEW_BUFFER_MAX_CLIPS = 12
  var PREVIEW_BUFFER_RETRY_MS = 4000
  var PREVIEW_HEADER_INIT = 3 * 1024 * 1024
  var PREVIEW_HEADER_MAX = 32 * 1024 * 1024
  var previewClipFallbackNote = ''
  var previewClipFallbackBusy = false
  var previewDiag = { stage: '', error: '', fallback: '', bufferError: '' } // 只放阶段文案/错误，不含凭据或直链
  var previewSourceDuration = 0 // 局部窗口的预览流时长；整段后备成功后改由 video.duration 接管
  var previewPendingLogical = null // 局部窗口已交给 video、等 loadedmetadata 落位时显示的目标秒
  // 预览片段只在“当前窗口”内可原生播放；逻辑时间仍是平台预览流的绝对秒数。
  // 以原生 currentTime 为锚、按真实时钟外推，由播放/暂停/seek/timeupdate 校准。
  var previewClockAt = 0
  var previewClockPerf = 0
  var previewClockRate = 1
  var previewClockRunning = false
  var previewSeekPending = false

  /**
   * 当前应显示的进度总时长。普通 BV 的 st.duration 是正片时长（平台 view 接口，如约 5 小时），
   * 平台给的预览单文件实际只有约 25 分钟。预览里必须用预览流自身长度，不能拿正片时长
   * 当进度上限（否则停在 10% 左右、或把 25 分钟误当正片还没播完）。非预览保持原优先级。
   */
  function previewLogicalDuration() {
    if (isFinite(previewSourceDuration) && previewSourceDuration > 0) {
      return Number(previewSourceDuration)
    }
    if (isPreviewSingle(st.current) || oldHostSingleFallback(st.current)) {
      try {
        if (video !== null && isFinite(video.duration) && video.duration > 0) return Number(video.duration)
      } catch (e) {
        /* ignore */
      }
    }
    return 0
  }
  /** 当前用于进度条/时间的显示时长：预览单文件用实际流时长，其余保持原逻辑。 */
  function playbackDisplayDuration() {
    var dur = 0
    try {
      dur = video !== null && isFinite(video.duration) && video.duration > 0 ? Number(video.duration) : 0
    } catch (e) {
      dur = 0
    }
    var previewDur = previewLogicalDuration()
    if (previewDur > 0) dur = previewDur
    if (dur <= 0 && st.duration > 0) dur = Number(st.duration) || 0
    return dur
  }
  /**
   * 把 <video> 的片段内时间换成整条预览流上的秒数。
   * 没有局部片段（普通单文件/DASH/整段 Blob）时原样返回。显示、弹幕、续播、看门狗
   * 都必须用逻辑时间，否则在片段开头/结尾会把 10:00 显示成 0:00 或误以为整片播完。
   */
  function videoTime() {
    if (video === null) return 0
    if (previewPendingLogical !== null) return Math.max(0, Number(previewPendingLogical) || 0)
    var nativeTime = 0
    try {
      if (isFinite(video.currentTime)) nativeTime = Math.max(0, Number(video.currentTime))
    } catch (e) {
      nativeTime = 0
    }
    if (!previewClip) return nativeTime
    if (previewSeekPending) {
      return previewClip.offsetSec + previewClockAt
    }
    if (previewClockRunning) {
      var p = dmPerfNow()
      if (!(p >= previewClockPerf)) p = previewClockPerf
      var rate = 1
      try {
        rate = isFinite(video.playbackRate) && video.playbackRate > 0 ? Number(video.playbackRate) : 1
      } catch (e2) {
        rate = 1
      }
      var drift = nativeTime - previewClockAt
      if (rate !== previewClockRate || Math.abs(drift) > 0.6) {
        previewClockAt = nativeTime
        previewClockPerf = p
        previewClockRate = rate
      }
      var logical = previewClip.offsetSec + previewClockAt + ((p - previewClockPerf) / 1000) * previewClockRate
      var logicalCeiling = previewClip.offsetSec + previewClip.nativeDuration
      if (previewSourceDuration > 0) logicalCeiling = Math.min(logicalCeiling, previewSourceDuration)
      return Math.max(previewClip.offsetSec, Math.min(logical, logicalCeiling))
    }
    var plainLogical = previewClip.offsetSec + nativeTime
    if (previewSourceDuration > 0) plainLogical = Math.min(plainLogical, previewSourceDuration)
    return Math.max(previewClip.offsetSec, Math.min(plainLogical, previewClip.offsetSec + previewClip.nativeDuration))
  }
  function syncPreviewClock() {
    if (video === null) return
    try {
      previewClockAt = isFinite(video.currentTime) ? Math.max(0, Number(video.currentTime)) : 0
    } catch (e) {
      previewClockAt = 0
    }
    previewClockPerf = dmPerfNow()
    try {
      previewClockRate = isFinite(video.playbackRate) && video.playbackRate > 0 ? Number(video.playbackRate) : 1
    } catch (e2) {
      previewClockRate = 1
    }
    previewClockRunning = !previewSeekPending && video.paused === false && video.ended !== true
  }
  /** 局部片段内原生 seek：target 是预览流上的绝对秒；越出当前窗口返回 false（调用方取新窗口）。 */
  function previewNativeSeek(logicalSec) {
    if (!previewClip || video === null) return false
    var target = Number(logicalSec)
    if (!isFinite(target)) return false
    var local = target - previewClip.offsetSec
    if (local < -0.05 || local > previewClip.nativeDuration - 0.05) return false
    local = Math.max(0, Math.min(local, Math.max(0, previewClip.nativeDuration - 0.05)))
    try {
      if (Math.abs(Number(video.currentTime) - local) < 0.01) {
        // 目标已是当前位置（例如重复拖到同一点）：不会派发 seeked，
        // 仍需清除 pending 标记，让时钟按真实播放进度继续走。
        previewSeekPending = false
        previewClockAt = local
        previewClockPerf = dmPerfNow()
        syncPreviewClock()
        return true
      }
    } catch (eSame) {
      /* ignore */
    }
    previewSeekPending = true
    previewClockRunning = false
    try {
      video.currentTime = local
      return true
    } catch (e) {
      previewSeekPending = false
      return false
    }
  }


  function previewClipError(message) {
    var e = new Error(message)
    e.clipFallback = true
    return e
  }
  function mp4ReadU32(b, o) {
    return b[o] * 16777216 + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]
  }
  function mp4ReadS32(b, o) {
    var v = mp4ReadU32(b, o)
    return v >= 2147483648 ? v - 4294967296 : v
  }
  function mp4ReadU64(b, o) {
    return mp4ReadU32(b, o) * 4294967296 + mp4ReadU32(b, o + 4)
  }
  function mp4ReadS64(b, o) {
    var hi = mp4ReadU32(b, o)
    var v = hi * 4294967296 + mp4ReadU32(b, o + 4)
    return hi >= 2147483648 ? v - 18446744073709552000 : v
  }
  function mp4WriteU32(b, o, v) {
    v = Number(v) >>> 0
    b[o] = (v >>> 24) & 255
    b[o + 1] = (v >>> 16) & 255
    b[o + 2] = (v >>> 8) & 255
    b[o + 3] = v & 255
  }
  function mp4WriteU64(b, o, v) {
    var hi = Math.floor(v / 4294967296)
    mp4WriteU32(b, o, hi)
    mp4WriteU32(b, o + 4, v - hi * 4294967296)
  }
  function mp4U32Bytes(v) {
    var b = new Uint8Array(4)
    mp4WriteU32(b, 0, v)
    return b
  }
  function mp4TypeAt(b, o) {
    return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3])
  }
  function mp4CopyBytes(b, start, end) {
    var out = new Uint8Array(end - start)
    for (var i = start; i < end; i += 1) out[i - start] = b[i]
    return out
  }
  function mp4JoinBytes(parts) {
    var length = 0
    for (var i = 0; i < parts.length; i += 1) length += parts[i].length
    var out = new Uint8Array(length)
    var pos = 0
    for (var j = 0; j < parts.length; j += 1) {
      out.set(parts[j], pos)
      pos += parts[j].length
    }
    return out
  }
  function mp4MakeBox(type, parts) {
    var payload = mp4JoinBytes(parts)
    if (payload.length + 8 > 4294967295) throw previewClipError('box too large')
    var out = new Uint8Array(8 + payload.length)
    mp4WriteU32(out, 0, out.length)
    for (var i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i)
    out.set(payload, 8)
    return out
  }
  function mp4MakeFull(type, version, parts) {
    return mp4MakeBox(type, [new Uint8Array([version, 0, 0, 0])].concat(parts))
  }
  function mp4ParseBoxes(b, start, end) {
    var out = []
    var pos = start
    while (pos < end) {
      if (pos + 8 > end) throw previewClipError('truncated box header')
      var size = mp4ReadU32(b, pos)
      var header = 8
      var type = mp4TypeAt(b, pos + 4)
      if (size === 1) {
        if (pos + 16 > end) throw previewClipError('truncated large box')
        header = 16
        size = mp4ReadU64(b, pos + 8)
      } else if (size === 0) {
        size = end - pos
      }
      if (!isFinite(size) || size < header || pos + size > end) throw previewClipError('invalid ' + type + ' box')
      out.push({ type: type, start: pos, size: size, header: header, content: pos + header, end: pos + size })
      pos += size
    }
    return out
  }
  function mp4BoxMap(b, parent) {
    var list = mp4ParseBoxes(b, parent.content, parent.end)
    var map = {}
    for (var i = 0; i < list.length; i += 1) if (!map[list[i].type]) map[list[i].type] = list[i]
    return map
  }
  function mp4ReadEditList(b, trakMap) {
    if (!trakMap.edts) return 0
    var edtsKids = mp4ParseBoxes(b, trakMap.edts.content, trakMap.edts.end)
    var elst = null
    for (var e = 0; e < edtsKids.length; e += 1) if (edtsKids[e].type === 'elst') elst = edtsKids[e]
    if (!elst) return 0
    var c = elst.content
    var ver = b[c]
    var count = mp4ReadU32(b, c + 4)
    if (ver > 1 || count !== 1) throw previewClipError('complex edit list')
    var entry = c + 8
    if (entry + (ver === 1 ? 20 : 12) > elst.end) throw previewClipError('truncated elst')
    var media = ver === 1 ? mp4ReadS64(b, entry + 8) : mp4ReadS32(b, entry + 4)
    var rate = ver === 1 ? mp4ReadS32(b, entry + 16) : mp4ReadS32(b, entry + 8)
    if (!(media >= 0) || rate !== 65536) throw previewClipError('unsupported edit list')
    return media
  }
  function mp4ParseTrack(b, trak, total) {
    var tkMap = mp4BoxMap(b, trak)
    if (!tkMap.tkhd || !tkMap.mdia) throw previewClipError('incomplete track')
    var mdiaMap = mp4BoxMap(b, tkMap.mdia)
    if (!mdiaMap.mdhd || !mdiaMap.hdlr || !mdiaMap.minf) throw previewClipError('incomplete media')
    var minfMap = mp4BoxMap(b, mdiaMap.minf)
    if (!minfMap.stbl) throw previewClipError('missing stbl')
    var stbl = minfMap.stbl
    var stMap = mp4BoxMap(b, stbl)
    var handler = mp4TypeAt(b, mdiaMap.hdlr.content + 8)
    var raw = mp4CopyBytes(b, trak.start, trak.end)
    var localTrak = { type: handler, trak: tkMap.trak, parts: {} }
    // 原 trak 的字节只保留必要盒子的副本；tkhd/mdhd 的 duration 在拼新片段时重写。
    localTrak.tkhdBytes = mp4CopyBytes(b, tkMap.tkhd.start, tkMap.tkhd.end)
    localTrak.mdhdBytes = mp4CopyBytes(b, mdiaMap.mdhd.start, mdiaMap.mdhd.end)
    localTrak.hdlrBytes = mp4CopyBytes(b, mdiaMap.hdlr.start, mdiaMap.hdlr.end)
    localTrak.minfPrefix = mp4CopyBytes(b, mdiaMap.minf.content, stbl.start)
    localTrak.isVideo = handler === 'vide'
    localTrak.isAudio = handler === 'soun'
    if (!localTrak.isVideo && !localTrak.isAudio) return null // 预览通常是 H.264+AAC；不携带其它轨
    var mh = localTrak.mdhdBytes
    var mhVer = mh[8]
    localTrak.timescale = mp4ReadU32(mh, mhVer === 1 ? 28 : 20)
    if (!(localTrak.timescale > 0)) throw previewClipError('bad timescale')
    if (!stMap.stsd || !stMap.stts || !stMap.stsz || !stMap.stsc || (!stMap.stco && !stMap.co64) || stMap.stz2) {
      throw previewClipError('unsupported sample tables')
    }
    localTrak.stsdBytes = mp4CopyBytes(b, stMap.stsd.start, stMap.stsd.end)
    var stsz = stMap.stsz
    var sc = stsz.content
    if (b[sc] !== 0) throw previewClipError('unsupported stsz version')
    var uniformSize = mp4ReadU32(b, sc + 4)
    var count = mp4ReadU32(b, sc + 8)
    if (!count || count > 5000000) throw previewClipError('unsupported sample count')
    var sizes = new Array(count)
    if (uniformSize > 0) {
      for (var z = 0; z < count; z += 1) sizes[z] = uniformSize
    } else {
      if (sc + 12 + count * 4 > stsz.end) throw previewClipError('truncated stsz')
      for (var z2 = 0; z2 < count; z2 += 1) sizes[z2] = mp4ReadU32(b, sc + 12 + z2 * 4)
    }
    var stts = stMap.stts
    var tc = stts.content
    if (b[tc] !== 0) throw previewClipError('unsupported stts version')
    var nt = mp4ReadU32(b, tc + 4)
    if (tc + 8 + nt * 8 > stts.end) throw previewClipError('truncated stts')
    var durations = []
    for (var t = 0; t < nt; t += 1) {
      var run = mp4ReadU32(b, tc + 8 + t * 8)
      var delta = mp4ReadU32(b, tc + 12 + t * 8)
      if (run > count || durations.length + run > count) throw previewClipError('bad stts count')
      for (var k = 0; k < run; k += 1) durations.push(delta)
    }
    if (durations.length !== count) throw previewClipError('stts count mismatch')
    var ctts = null
    if (stMap.ctts) {
      var cc = stMap.ctts.content
      var cv = b[cc]
      var nc = mp4ReadU32(b, cc + 4)
      if (cv > 1 || cc + 8 + nc * 8 > stMap.ctts.end) throw previewClipError('bad ctts')
      ctts = []
      for (var ci = 0; ci < nc; ci += 1) {
        var cRun = mp4ReadU32(b, cc + 8 + ci * 8)
        var cVal = cv === 1 ? mp4ReadS32(b, cc + 12 + ci * 8) : mp4ReadU32(b, cc + 12 + ci * 8)
        if (cRun > count || ctts.length + cRun > count) throw previewClipError('bad ctts count')
        for (var cj = 0; cj < cRun; cj += 1) ctts.push(cVal)
      }
      if (ctts.length !== count) throw previewClipError('ctts count mismatch')
    }
    var sync = null
    if (stMap.stss) {
      var ss = stMap.stss.content
      if (b[ss] !== 0) throw previewClipError('bad stss version')
      var ns = mp4ReadU32(b, ss + 4)
      if (ss + 8 + ns * 4 > stMap.stss.end) throw previewClipError('truncated stss')
      sync = new Array(ns)
      for (var si = 0; si < ns; si += 1) {
        var syncIndex = mp4ReadU32(b, ss + 8 + si * 4) - 1
        if (syncIndex < 0 || syncIndex >= count) throw previewClipError('bad stss index')
        sync[si] = syncIndex
      }
    }
    var sca = stMap.stsc.content
    if (b[sca] !== 0) throw previewClipError('bad stsc version')
    var nsc = mp4ReadU32(b, sca + 4)
    if (sca + 8 + nsc * 12 > stMap.stsc.end || nsc < 1) throw previewClipError('truncated stsc')
    var scFirst = new Array(nsc)
    var scPer = new Array(nsc)
    for (var sri = 0; sri < nsc; sri += 1) {
      scFirst[sri] = mp4ReadU32(b, sca + 8 + sri * 12)
      scPer[sri] = mp4ReadU32(b, sca + 12 + sri * 12)
      if (sri > 0 && scFirst[sri] <= scFirst[sri - 1]) throw previewClipError('bad stsc order')
      if (scPer[sri] < 1 || scPer[sri] > count) throw previewClipError('bad stsc samples per chunk')
    }
    var chunkOffsets
    var chunkCount
    if (stMap.stco) {
      var oo = stMap.stco.content
      chunkCount = mp4ReadU32(b, oo + 4)
      if (oo + 8 + chunkCount * 4 > stMap.stco.end) throw previewClipError('truncated stco')
      chunkOffsets = new Array(chunkCount)
      for (var oi = 0; oi < chunkCount; oi += 1) chunkOffsets[oi] = mp4ReadU32(b, oo + 8 + oi * 4)
    } else {
      var oc = stMap.co64.content
      chunkCount = mp4ReadU32(b, oc + 4)
      if (oc + 8 + chunkCount * 8 > stMap.co64.end) throw previewClipError('truncated co64')
      chunkOffsets = new Array(chunkCount)
      for (var oj = 0; oj < chunkCount; oj += 1) chunkOffsets[oj] = mp4ReadU64(b, oc + 8 + oj * 8)
    }
    if (chunkCount < 1 || scFirst[0] !== 1) throw previewClipError('bad chunk table')
    var offsets = new Array(count)
    var k2 = 0
    var ri = 0
    for (var ch = 0; ch < chunkCount && k2 < count; ch += 1) {
      while (ri + 1 < nsc && ch + 1 >= scFirst[ri + 1]) ri += 1
      var per = scPer[ri]
      var off = chunkOffsets[ch]
      var guard = off
      for (var p = 0; p < per && k2 < count; p += 1) {
        offsets[k2] = off
        guard += sizes[k2]
        off = guard
        k2 += 1
      }
    }
    if (k2 !== count) throw previewClipError('incomplete chunk table')
    var editMedia = mp4ReadEditList(b, tkMap)
    var rawPts = new Array(count)
    var ptsSec = new Array(count)
    var dts = 0
    for (var di = 0; di < count; di += 1) {
      var rawPtsVal = dts + (ctts ? ctts[di] : 0)
      rawPts[di] = rawPtsVal
      ptsSec[di] = (rawPtsVal - editMedia) / localTrak.timescale
      var so = offsets[di]
      var su = sizes[di]
      if (!(so >= 0) || !(su >= 0) || so + su > total) throw previewClipError('sample outside file')
      dts += durations[di]
    }
    localTrak.sampleCount = count
    localTrak.sizes = sizes
    localTrak.durations = durations
    localTrak.ctts = ctts
    localTrak.rawPts = rawPts
    localTrak.ptsSec = ptsSec
    localTrak.offsets = offsets
    localTrak.sync = sync
    localTrak.editMedia = editMedia
    localTrak.tkhdRaw = tkMap.tkhd
    localTrak.trakRaw = trak
    return localTrak
  }
  function mp4ParseMoov(b, moovBox, ftypBox, total) {
    var moov = mp4ParseBoxes(b, moovBox.content, moovBox.end)
    var mh = null
    var traks = []
    for (var i = 0; i < moov.length; i += 1) {
      if (moov[i].type === 'mvhd') mh = moov[i]
      else if (moov[i].type === 'trak') traks.push(moov[i])
      else if (moov[i].type === 'mvex') throw previewClipError('fragmented mp4')
    }
    if (!mh || !traks.length) throw previewClipError('missing movie header')
    var mc = mh.content
    var mv = b[mc]
    if (mv > 1 || (mv === 1 ? mc + 32 : mc + 20) > mh.end) throw previewClipError('unsupported mvhd')
    var movieScale = mp4ReadU32(b, mc + (mv === 1 ? 20 : 12))
    var movieDuration = mv === 1 ? mp4ReadU64(b, mc + 24) : mp4ReadU32(b, mc + 16)
    if (!(movieScale > 0) || !(movieDuration > 0)) throw previewClipError('bad movie duration')
    var tracks = []
    var video = null
    var audio = null
    for (var ti = 0; ti < traks.length; ti += 1) {
      var tr = mp4ParseTrack(b, traks[ti], total)
      if (!tr) continue
      tracks.push(tr)
      if (tr.isVideo && !video) video = tr
      if (tr.isAudio && !audio) audio = tr
    }
    if (!video || !video.sync || !video.sync.length) throw previewClipError('no video keyframe index')
    if (!audio) throw previewClipError('no matching audio track')
    for (var x = 0; x < tracks.length; x += 1) delete tracks[x].trakRaw
    return {
      movieScale: movieScale,
      movieDuration: movieDuration,
      movieDurationSec: movieDuration / movieScale,
      total: total,
      ftypBytes: mp4CopyBytes(b, ftypBox.start, ftypBox.end),
      mvhdBytes: mp4CopyBytes(b, mh.start, mh.end),
      tracks: tracks,
      video: video,
      audio: audio,
    }
  }
  /**
   * 只需平台预览流起始部分的字节：ftyp 后紧跟完整 moov 即能建样本索引。
   * 需要扩充时返回 needMore/needEnd；不支持的封装抛带 clipFallback 标记的错误。
   */
  function mp4InspectHeader(bytes, total) {
    var pos = 0
    var ftyp = null
    var moov = null
    while (pos + 8 <= bytes.length) {
      var size = mp4ReadU32(bytes, pos)
      var header = 8
      var type = mp4TypeAt(bytes, pos + 4)
      if (size === 1) {
        if (pos + 16 > bytes.length) return { needMore: true, needEnd: pos + 16 }
        header = 16
        size = mp4ReadU64(bytes, pos + 8)
      } else if (size === 0) {
        if (type === 'moov') throw previewClipError('to-end moov unsupported')
        size = total - pos
      }
      if (size < header || pos + size > total) throw previewClipError('top box exceeds file')
      if (type === 'mdat' && !moov) throw previewClipError('moov after mdat')
      if (type === 'moov') {
        if (!ftyp) throw previewClipError('missing ftyp before moov')
        if (pos + size > bytes.length) return { needMore: true, needEnd: pos + size }
        moov = { start: pos, size: size, header: header, content: pos + header, end: pos + size }
        break
      }
      if (type === 'ftyp' && !ftyp) ftyp = { start: pos, size: size, header: header, content: pos + header, end: pos + size }
      if (pos + size > bytes.length) return { needMore: true, needEnd: pos + size }
      pos += size
    }
    if (!moov) return { needMore: true, needEnd: Math.min(total, bytes.length + 8) }
    return { info: mp4ParseMoov(bytes, moov, ftyp, total) }
  }
  /**
   * 选目标所在关键帧为起点；窗口止于之后第一个关键帧（或视频末尾）。
   * 音频取从覆盖起点的那一帧起、到窗口止点之前的所有样本。
   */
  function mp4PlanPreviewClip(info, targetSec, windowSec) {
    var v = info.video
    var a = info.audio
    if (!v || !a || !v.sync || !v.sync.length) throw previewClipError('no seekable keyframes')
    var sourceDuration = info.movieDuration / info.movieScale
    var wantWindow = Number(windowSec) > 0 ? Number(windowSec) : 30
    var target = Number(targetSec)
    if (!isFinite(target)) target = 0
    target = Math.max(0, Math.min(target, Math.max(0, sourceDuration - 0.001)))
    var best = -1
    var bestPts = -Infinity
    var earliest = -1
    var earliestPts = Infinity
    for (var i = 0; i < v.sync.length; i += 1) {
      var s = v.sync[i]
      var ps = v.ptsSec[s]
      if (!isFinite(ps)) continue
      if (ps < earliestPts) {
        earliestPts = ps
        earliest = s
      }
      if (ps <= target + 0.0001 && ps > bestPts) {
        bestPts = ps
        best = s
      }
    }
    var startIdx = best >= 0 ? best : earliest
    if (!(startIdx >= 0)) throw previewClipError('no keyframe')
    var startSec = v.ptsSec[startIdx]
    var limit = startSec + wantWindow
    var endIdx = -1
    var endPts = Infinity
    for (var j = 0; j < v.sync.length; j += 1) {
      var e = v.sync[j]
      if (e <= startIdx) continue
      var eps = v.ptsSec[e]
      if (eps >= limit - 0.0001 && eps < endPts) {
        endPts = eps
        endIdx = e
      }
    }
    var reachesEnd = endIdx < 0
    if (reachesEnd) endIdx = v.sampleCount
    if (!(endIdx > startIdx)) throw previewClipError('empty video window')
    var clipLimitSec = reachesEnd ? sourceDuration : v.ptsSec[endIdx]
    // AAC 的 23ms 帧在关键帧边界常常比视频早几毫秒开始。从“起点或其之后”的
    // 第一帧 AAC 开始，避免负 PTS/负 ctts；舍掉的只是边界前不足一帧的音频。
    var audioFrom = -1
    for (var ai = 0; ai < a.sampleCount; ai += 1) {
      if (a.ptsSec[ai] >= startSec - 0.000001) {
        audioFrom = ai
        break
      }
    }
    if (audioFrom < 0) throw previewClipError('no audio at target')
    var audioTo = audioFrom
    while (audioTo < a.sampleCount && a.ptsSec[audioTo] < clipLimitSec - 0.000001) audioTo += 1
    if (!(audioTo > audioFrom)) throw previewClipError('empty audio window')
    var byteStart = Infinity
    var byteEnd = 0
    var byteCount = 0
    var selections = [
      { track: v, from: startIdx, to: endIdx },
      { track: a, from: audioFrom, to: audioTo },
    ]
    for (var si = 0; si < selections.length; si += 1) {
      var sel = selections[si]
      for (var idx = sel.from; idx < sel.to; idx += 1) {
        var off = sel.track.offsets[idx]
        var size = sel.track.sizes[idx]
        if (size > 0) {
          if (off < byteStart) byteStart = off
          if (off + size > byteEnd) byteEnd = off + size
        }
        byteCount += size
      }
    }
    if (!(byteEnd > byteStart) || byteStart < 0 || byteEnd > info.total) throw previewClipError('bad clip byte range')
    return {
      video: v,
      audio: a,
      startIdx: startIdx,
      endIdx: endIdx,
      audioFrom: audioFrom,
      audioTo: audioTo,
      offsetSec: startSec,
      boundarySec: reachesEnd ? 0 : clipLimitSec,
      reachesSourceEnd: reachesEnd,
      sourceDurationSec: sourceDuration,
      windowSec: wantWindow,
      targetSec: target,
      byteStart: byteStart,
      byteEnd: byteEnd,
      byteCount: byteCount,
      selections: selections,
    }
  }
  function mp4Runs(values, maxRun) {
    var runs = []
    for (var i = 0; i < values.length; i += 1) {
      var v = values[i]
      if (runs.length && runs[runs.length - 1][1] === v) runs[runs.length - 1][0] += 1
      else runs.push([1, v])
    }
    return runs
  }
  function mp4TableBytes(runs, signed) {
    var parts = [mp4U32Bytes(runs.length)]
    var pair = new Uint8Array(8)
    for (var i = 0; i < runs.length; i += 1) {
      mp4WriteU32(pair, 0, runs[i][0])
      var val = runs[i][1]
      mp4WriteU32(pair, 4, signed ? (val < 0 ? val + 4294967296 : val) : val)
      parts.push(mp4CopyBytes(pair, 0, 8))
    }
    return mp4JoinBytes(parts)
  }
  function mp4CopyPatchDuration(bytes, version, v0Offset, v1Offset, value) {
    if (version === 1) mp4WriteU64(bytes, v1Offset, value)
    else if (value <= 4294967295) mp4WriteU32(bytes, v0Offset, value)
    else throw previewClipError('duration overflow')
  }
  /**
   * 读取选中样本（由调用方提供原始字节切片），按新 stsc/stco 生成可独立播放的小 MP4。
   * 所有时间归一到片段起点；视频 composition offsets 保留重排，但不保留原来的 edit list。
   */
  function mp4BuildPreviewClip(info, plan, readData) {
    if (!info || !plan || typeof readData !== 'function') throw previewClipError('bad clip arguments')
    var movieScale = info.movieScale
    var maxMovieEnd = 0
    var built = []
    for (var s = 0; s < plan.selections.length; s += 1) {
      var sel = plan.selections[s]
      var tr = sel.track
      var ids = []
      var sizes = []
      var durations = []
      var cttsDelta = []
      var localOffsets = []
      var dataParts = []
      var local = 0
      var rawBase = tr.rawPts[sel.from]
      var cttsBase = tr.ctts ? tr.ctts[sel.from] : 0
      var hasCttsDelta = false
      for (var idx = sel.from; idx < sel.to; idx += 1) {
        ids.push(idx)
        var size = tr.sizes[idx]
        sizes.push(size)
        durations.push(tr.durations[idx])
        localOffsets.push(local)
        var rawRel = tr.rawPts[idx] - rawBase
        var delta = tr.ctts ? tr.ctts[idx] - cttsBase : 0
        cttsDelta.push(delta)
        if (delta !== 0) hasCttsDelta = true
        if (size > 0) {
          var part = readData(tr.offsets[idx], size)
          if (!part || part.length !== size) throw previewClipError('clip data slice mismatch')
          dataParts.push(part)
        }
        local += size
      }
      var endTicks = 0
      for (var q = 0; q < ids.length; q += 1) {
        var endOne = tr.rawPts[ids[q]] - rawBase + durations[q]
        if (endOne > endTicks) endTicks = endOne
      }
      if (!(endTicks > 0)) throw previewClipError('zero track duration')
      var trackMovieDuration = Math.round((endTicks / tr.timescale) * movieScale)
      if (trackMovieDuration > maxMovieEnd) maxMovieEnd = trackMovieDuration
      built.push({
        track: tr,
        ids: ids,
        sizes: sizes,
        durations: durations,
        cttsDelta: cttsDelta,
        hasCttsDelta: hasCttsDelta,
        localOffsets: localOffsets,
        dataParts: dataParts,
        localSize: local,
        endTicks: endTicks,
        trackMovieDuration: trackMovieDuration,
      })
    }
    if (!(maxMovieEnd > 0)) throw previewClipError('empty movie duration')
    var trackBoxes = []
    for (var bi = 0; bi < built.length; bi += 1) {
      var bt = built[bi]
      var t = bt.track
      var stsd = mp4CopyBytes(t.stsdBytes, 0, t.stsdBytes.length)
      var stts = mp4MakeFull('stts', 0, [mp4TableBytes(mp4Runs(bt.durations), false)])
      var children = [stsd, stts]
      if (bt.hasCttsDelta) {
        var neg = false
        for (var ni = 0; ni < bt.cttsDelta.length; ni += 1) if (bt.cttsDelta[ni] < 0) neg = true
        children.push(mp4MakeFull('ctts', neg ? 1 : 0, [mp4TableBytes(mp4Runs(bt.cttsDelta), neg)]))
      }
      if (t.sync) {
        var relSync = []
        for (var sy = bt.ids[0]; sy <= bt.ids[bt.ids.length - 1]; sy += 1) {
          // sync 是升序的小数组；用指针避免每个样本都二分查找
        }
        var pivot = 0
        for (var sj = 0; sj < t.sync.length; sj += 1) {
          var sidx = t.sync[sj]
          if (sidx < bt.ids[0]) continue
          if (sidx > bt.ids[bt.ids.length - 1]) break
          relSync.push(sidx - bt.ids[0] + 1)
        }
        if (!relSync.length) throw previewClipError('video window has no sync sample')
        var syncParts = [mp4U32Bytes(relSync.length)]
        for (var sr = 0; sr < relSync.length; sr += 1) syncParts.push(mp4U32Bytes(relSync[sr]))
        children.push(mp4MakeFull('stss', 0, syncParts))
      }
      children.push(mp4MakeFull('stsc', 0, [mp4U32Bytes(1), mp4U32Bytes(1), mp4U32Bytes(1), mp4U32Bytes(1)]))
      var stszParts = [mp4U32Bytes(0), mp4U32Bytes(bt.ids.length)]
      for (var sz = 0; sz < bt.sizes.length; sz += 1) stszParts.push(mp4U32Bytes(bt.sizes[sz]))
      children.push(mp4MakeFull('stsz', 0, stszParts))
      var stcoParts = [mp4U32Bytes(bt.ids.length)]
      for (var co = 0; co < bt.ids.length; co += 1) stcoParts.push(mp4U32Bytes(0))
      children.push(mp4MakeFull('stco', 0, stcoParts))
      var stbl = mp4MakeBox('stbl', children)
      var minf = mp4MakeBox('minf', [mp4CopyBytes(t.minfPrefix, 0, t.minfPrefix.length), stbl])
      var mdhd = mp4CopyBytes(t.mdhdBytes, 0, t.mdhdBytes.length)
      mp4CopyPatchDuration(mdhd, mdhd[8], 24, 32, bt.endTicks)
      var hdlr = mp4CopyBytes(t.hdlrBytes, 0, t.hdlrBytes.length)
      var mdia = mp4MakeBox('mdia', [mdhd, hdlr, minf])
      var tkhd = mp4CopyBytes(t.tkhdBytes, 0, t.tkhdBytes.length)
      mp4CopyPatchDuration(tkhd, tkhd[8], 28, 36, bt.trackMovieDuration)
      trackBoxes.push(mp4MakeBox('trak', [tkhd, mdia]))
    }
    var mvhd = mp4CopyBytes(info.mvhdBytes, 0, info.mvhdBytes.length)
    mp4CopyPatchDuration(mvhd, mvhd[8], 24, 32, maxMovieEnd)
    var moov = mp4MakeBox('moov', [mvhd].concat(trackBoxes))
    var ftyp = mp4CopyBytes(info.ftypBytes, 0, info.ftypBytes.length)
    var dataStart = ftyp.length + moov.length + 8
    // 数据按轨顺序拼放：先 video 的全部样本，再 audio。
    var payloadBase = dataStart
    for (var pi = 0; pi < built.length; pi += 1) {
      built[pi].payloadStart = payloadBase
      payloadBase += built[pi].localSize
    }
    var traks = []
    var moovKids = mp4ParseBoxes(moov, 8, moov.length)
    for (var mk = 0; mk < moovKids.length; mk += 1) if (moovKids[mk].type === 'trak') traks.push(moovKids[mk])
    if (traks.length !== built.length) throw previewClipError('track box count mismatch')
    for (var pb = 0; pb < built.length; pb += 1) {
      var btrack = built[pb]
      var tm = mp4BoxMap(moov, traks[pb])
      if (!tm.mdia) throw previewClipError('missing new mdia')
      var mm = mp4BoxMap(moov, tm.mdia)
      if (!mm.minf) throw previewClipError('missing new minf')
      var mf = mp4BoxMap(moov, mm.minf)
      if (!mf.stbl) throw previewClipError('missing new stbl')
      var sb = mp4BoxMap(moov, mf.stbl)
      if (!sb.stco) throw previewClipError('missing new stco')
      var oc = sb.stco.content
      if (mp4ReadU32(moov, oc + 4) !== btrack.localOffsets.length) throw previewClipError('stco count mismatch')
      for (var oi = 0; oi < btrack.localOffsets.length; oi += 1) {
        var absOff = btrack.payloadStart + btrack.localOffsets[oi]
        if (absOff > 4294967295) throw previewClipError('clip offset overflow')
        mp4WriteU32(moov, oc + 8 + oi * 4, absOff)
      }
    }
    var totalPayload = payloadBase - dataStart
    var out = new Uint8Array(dataStart + totalPayload)
    var pos = 0
    out.set(ftyp, pos)
    pos += ftyp.length
    out.set(moov, pos)
    pos += moov.length
    mp4WriteU32(out, pos, totalPayload + 8)
    for (var mi = 0; mi < 4; mi += 1) out[pos + 4 + mi] = 'mdat'.charCodeAt(mi)
    pos += 8
    for (var dp = 0; dp < built.length; dp += 1) {
      for (var di = 0; di < built[dp].dataParts.length; di += 1) {
        out.set(built[dp].dataParts[di], pos)
        pos += built[dp].dataParts[di].length
      }
    }
    if (pos !== out.length) throw previewClipError('clip assembly size mismatch')
    var nativeDuration = maxMovieEnd / movieScale
    return {
      bytes: out,
      offsetSec: plan.offsetSec,
      nativeDuration: nativeDuration,
      sourceDuration: plan.sourceDurationSec,
      reachesSourceEnd: plan.reachesSourceEnd === true,
      nextTarget: plan.reachesSourceEnd ? 0 : plan.boundarySec,
      durationSec: nativeDuration,
      payloadBytes: totalPayload,
    }
  }

  function revokeBlobSeek() {
    // 预览局部窗口也有自己的 blob: 资源和预取任务，必须先中止、释放。
    previewJobToken += 1
    if (previewClipCtrl) {
      try {
        previewClipCtrl.abort()
      } catch (ePreview) {
        /* ignore */
      }
      previewClipCtrl = null
    }
    if (previewIndexCache && previewIndexCache.ctrl) {
      try {
        previewIndexCache.ctrl.abort()
      } catch (eIndex) {
        /* ignore */
      }
    }
    previewIndexCache = null
    previewClipBusy = false
    previewClipWanted = null
    previewClipAutoPlay = null
    previewClipIsResume = false
    previewClipFallbackBusy = false
    previewClipFallbackNote = ''
    previewSourceDuration = 0
    clearPreviewClip()
    previewBufferRetryAt = 0
    if (blobSeekCtrl) {
      try {
        blobSeekCtrl.abort()
      } catch (e) {
        /* ignore */
      }
      blobSeekCtrl = null
    }
    blobSeekPromise = null
    blobSeekWanted = null
    blobSeekAutoPlay = null
    blobSeekPct = 0
    blobSeekBusy = false
    if (blobSeekUrl) {
      try {
        if (global.URL && typeof global.URL.revokeObjectURL === 'function') global.URL.revokeObjectURL(blobSeekUrl)
      } catch (e) {
        /* ignore */
      }
      blobSeekUrl = ''
    }
  }

  function blobSeekStatusText() {
    return blobSeekPct > 0
      ? '片段缓存中 ' + blobSeekPct + '%…（完成后自动跳转）'
      : '正在缓存片段，完成后会自动跳转…'
  }

  // ── 预览局部片段：取索引 + 目标附近范围，不在拖动时预先下载整片 ──
  function canPreviewFastClip() {
    return !!(
      canBlobSeek() &&
      isPreviewSingle(st.current) &&
      typeof global.fetch === 'function' &&
      typeof global.Blob === 'function'
    )
  }
  /** 是否应走局部窗口：支持且尚未进入整段后备（已降级或已有整段 Blob 时优先用整段）。 */
  function shouldTryPreviewClip() {
    return canPreviewFastClip() && !previewClipFallbackBusy && !blobSeekUrl && !blobSeekPromise
  }
  function previewIndexUnsupported() {
    return !!(previewIndexCache && previewIndexCache.unsupported && previewIndexCache.src === st.srcRel)
  }
  function previewAbortError() {
    var e = new Error('preview job superseded')
    e.name = 'AbortError'
    e.previewAbort = true
    return e
  }
  function previewRangeUrl(src, start, end) {
    return src + (src.indexOf('?') >= 0 ? '&' : '?') + '_br=' + start + '-' + end
  }
  /**
   * 有界范围读取：只接受 206 且 Content-Range 与请求一致，返回实际范围和总字节数。
   * dsh-app 转发层会吞 Range 头，所以范围同时放进 _br 查询（宿主两处都认）。
   */
  function previewFetchRange(src, start, wantEnd, ctrl, markTimeout) {
    return global
      .fetch(previewRangeUrl(src, start, wantEnd), { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
      .then(function (res) {
        if (!res || res.status !== 206) {
          try {
            if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel()
          } catch (e) {
            /* ignore */
          }
          throw new Error('preview range http ' + (res && res.status))
        }
        var cr = ''
        try {
          cr = String((res.headers && res.headers.get && res.headers.get('content-range')) || '')
        } catch (e2) {
          cr = ''
        }
        var m = /^bytes\s+(\d+)-(\d+)\/(\d+)\s*$/i.exec(cr)
        if (!m) throw new Error('preview range missing Content-Range')
        var aStart = Number(m[1])
        var aEnd = Number(m[2])
        var total = Number(m[3])
        if (aStart !== start || aEnd < aStart || aEnd > wantEnd || aEnd >= total) throw new Error('preview range mismatch')
        return res.arrayBuffer().then(function (buf) {
          var bytes = new Uint8Array(buf)
          if (bytes.length !== aEnd - aStart + 1) throw new Error('preview range short read')
          return { bytes: bytes, start: aStart, end: aEnd, total: total }
        })
      })
      .catch(function (err) {
        if (markTimeout && markTimeout.timedOut === true && err && err.name === 'AbortError') {
          var to = new Error('preview range timeout')
          to.name = 'TimeoutError'
          throw to
        }
        throw err
      })
  }
  /** 只读预览流的 ftyp+moov；得到样本索引后整个任务共用，不必每次拖动重读。 */
  function previewLoadIndex(src) {
    var old = previewIndexCache
    if (old && old.src === src) {
      if (old.info) return Promise.resolve(old.info)
      if (old.unsupported) return Promise.reject(previewClipError(old.reason || 'unsupported preview format'))
      if (old.promise) return old.promise
    }
    if (old && old.ctrl) {
      try {
        old.ctrl.abort()
      } catch (e) {
        /* ignore */
      }
    }
    var cache = { src: src, ctrl: null, promise: null, info: null, unsupported: false, reason: '' }
    var ctrl = null
    try {
      if (typeof global.AbortController === 'function') ctrl = new global.AbortController()
    } catch (e2) {
      ctrl = null
    }
    cache.ctrl = ctrl
    previewIndexCache = cache
    var mark = { timedOut: false }
    var timer = null
    if (ctrl) {
      timer = global.setTimeout(function () {
        mark.timedOut = true
        try {
          ctrl.abort()
        } catch (e3) {
          /* ignore */
        }
      }, 25000)
    }
    var work = previewFetchRange(src, 0, Math.min(PREVIEW_HEADER_INIT - 1, 4294967295), ctrl, mark).then(function (first) {
      var total = first.total
      if (!(total > 0) || !(first.bytes.length > 0)) throw new Error('empty preview source')
      var bytes = first.bytes
      var attempts = 0
      function advance() {
        var inspected = mp4InspectHeader(bytes, total)
        if (inspected.info) return inspected.info
        if (attempts >= 3 || inspected.needEnd > total || inspected.needEnd > PREVIEW_HEADER_MAX) {
          throw previewClipError('preview index too large or unsupported')
        }
        var need = Math.max(inspected.needEnd, bytes.length + 8)
        if (need > total) need = total
        if (need <= bytes.length) throw previewClipError('preview index cannot advance')
        attempts += 1
        return previewFetchRange(src, bytes.length, need - 1, ctrl, mark).then(function (next) {
          if (next.total !== total) throw new Error('preview file size changed')
          var merged = new Uint8Array(bytes.length + next.bytes.length)
          merged.set(bytes, 0)
          merged.set(next.bytes, bytes.length)
          bytes = merged
          return advance()
        })
      }
      return advance()
    })
    cache.promise = work.then(
      function (info) {
        if (timer !== null) global.clearTimeout(timer)
        if (previewIndexCache === cache) cache.ctrl = null
        cache.info = info
        cache.promise = null
        return info
      },
      function (err) {
        if (timer !== null) global.clearTimeout(timer)
        if (previewIndexCache === cache) {
          cache.ctrl = null
          cache.promise = null
          if (err && err.clipFallback && !err.previewAbort) {
            cache.unsupported = true
            cache.reason = err.message || 'unsupported preview format'
          }
        }
        throw err
      },
    )
    return cache.promise
  }
  /** 读取并组装目标附近窗口；只使用当前 src 和内存中的字节，不接触账号/宿主状态。 */
  function buildPreviewClipBytes(info, target, windowSec, ctrlArg, skipAbortRefChange) {
    var plan = mp4PlanPreviewClip(info, target, windowSec || previewClipWindow)
    if (plan.byteEnd - plan.byteStart > 32 * 1024 * 1024) throw previewClipError('clip range too large')
    var ctrl = ctrlArg !== undefined ? ctrlArg : previewClipCtrl
    var mark = { timedOut: false }
    var timer = null
    if (ctrl) {
      timer = global.setTimeout(function () {
        mark.timedOut = true
        try {
          ctrl.abort()
        } catch (e) {
          /* ignore */
        }
      }, 22000)
    }
    var promise = previewFetchRange(st.srcRel, plan.byteStart, plan.byteEnd - 1, ctrl, mark).then(function (got) {
      if (timer !== null) global.clearTimeout(timer)
      if (got.total !== info.total) throw new Error('preview file size changed')
      var expected = plan.byteEnd - plan.byteStart
      if (got.bytes.length !== expected) throw new Error('preview clip data short read')
      var clip = mp4BuildPreviewClip(info, plan, function (off, size) {
        var rel = off - plan.byteStart
        if (rel < 0 || rel + size > got.bytes.length) throw previewClipError('clip sample outside fetched range')
        return got.bytes.subarray(rel, rel + size)
      })
      clip.bytesFetched = expected
      return clip
    })
    promise.catch(function () {
      if (timer !== null) global.clearTimeout(timer)
    })
    return promise
  }
  /** 取数队列只属于当前预览窗口：撤销/换窗/换片时必须中止后台取数并释放已预取 blob。 */
  function dropPreviewBufferQueue() {
    previewContinueWaiting = false
    previewBufferInflightBytes = 0
    previewBufferRetryAt = 0
    previewDiag.bufferError = ''
    previewBufferEpoch += 1
    if (previewBufferCtrl) {
      try {
        previewBufferCtrl.abort()
      } catch (eBufferAbort) {
        /* ignore */
      }
      previewBufferCtrl = null
    }
    for (var qbi = 0; qbi < previewClipQueue.length; qbi += 1) {
      var qb = previewClipQueue[qbi]
      if (qb && qb.url) {
        try {
          if (global.URL && typeof global.URL.revokeObjectURL === 'function') global.URL.revokeObjectURL(qb.url)
        } catch (eBufferRevoke) {
          /* ignore */
        }
      }
    }
    previewClipQueue = []
  }
  function clearPreviewClip() {
    dropPreviewBufferQueue()
    if (previewClip && previewClip.url) {
      try {
        if (global.URL && typeof global.URL.revokeObjectURL === 'function') global.URL.revokeObjectURL(previewClip.url)
      } catch (e1) {
        /* ignore */
      }
    }
    previewClip = null
    previewPendingLogical = null
    previewClockRunning = false
    previewSeekPending = false
    previewClockAt = 0
    previewClockPerf = 0
  }
  /** 队列里是否已经备到给定逻辑秒：等待续播时用它判断该立即接窗还是短暂等待后台。 */
  function previewBufferCovers(sec) {
    if (!previewClip) return false
    var want = Number(sec) || 0
    var headEnd = previewClip.reachesSourceEnd ? previewClip.offsetSec + previewClip.nativeDuration : previewClip.nextTarget
    if (headEnd > 0 && headEnd >= want) return true
    for (var cbi = 0; cbi < previewClipQueue.length; cbi += 1) {
      var cm = previewClipQueue[cbi].clip
      var ce = cm.reachesSourceEnd ? cm.offsetSec + cm.nativeDuration : cm.nextTarget
      if (ce > 0 && ce >= want) return true
    }
    return false
  }
  function previewClipFromBuild(clip, target) {
    previewSourceDuration = Number(clip.sourceDuration) || 0
    return {
      url: '',
      offsetSec: clip.offsetSec,
      nativeDuration: clip.nativeDuration,
      sourceDuration: clip.sourceDuration,
      durationSec: clip.durationSec,
      reachesSourceEnd: clip.reachesSourceEnd === true,
      nextTarget: clip.reachesSourceEnd ? 0 : Number(clip.nextTarget) || 0,
      targetSec: Number(target) || 0,
      bytes: Number(clip.bytes && clip.bytes.length) || 0,
    }
  }
  function activatePreviewClip(url, clipMeta, autoPlay, isResume, target, keepBuffer, kind) {
    var silentContinue = kind === 'local-continue'
    if (video === null || !st.current) return
    var oldClip = previewClip
    // 正常连播/窗内切回队列中的后续窗口时保留已取的数据；任意新拖动（keepBuffer=false）
    // 已改变位置，旧队列不再连续，必须先撤掉（以及中止其后台取数）。
    if (keepBuffer !== true) dropPreviewBufferQueue()
    // 无论是否保留队列，旧的在途预取都不能在元数据落位后再把旧目标写进队列。
    if (previewBufferCtrl) {
      previewBufferEpoch += 1
      try {
        previewBufferCtrl.abort()
      } catch (eHoldCtrl) {
        /* ignore */
      }
      previewBufferCtrl = null
    }
    previewClip = {
      url: url,
      offsetSec: clipMeta.offsetSec,
      nativeDuration: clipMeta.nativeDuration,
      sourceDuration: clipMeta.sourceDuration,
      durationSec: clipMeta.durationSec,
      reachesSourceEnd: clipMeta.reachesSourceEnd === true,
      nextTarget: clipMeta.reachesSourceEnd ? 0 : Number(clipMeta.nextTarget) || 0,
      targetSec: Number(target) || clipMeta.offsetSec,
    }
    if (oldClip && oldClip.url && oldClip.url !== url) {
      try {
        if (global.URL && typeof global.URL.revokeObjectURL === 'function') global.URL.revokeObjectURL(oldClip.url)
      } catch (e2) {
        /* ignore */
      }
    }
    var want = Math.max(0, Number(target) || 0)
    var localWant = Math.max(0, Math.min(want - previewClip.offsetSec, Math.max(0, previewClip.nativeDuration - 0.05)))
    previewSeekPending = localWant > 0.01
    previewPendingLogical = want
    previewContinueWaiting = false
    previewClockAt = localWant
    previewClockPerf = dmPerfNow()
    previewClockRunning = false
    endHandled = false
    switchingSrc = true
    var applied = false
    var apply = function () {
      if (applied) return
      applied = true
      try {
        video.removeEventListener('loadedmetadata', apply)
      } catch (e3) {
        /* ignore */
      }
      if (!previewClip || previewClip.url !== url) return
      try {
        video.currentTime = localWant
        previewClockAt = localWant
        previewClockPerf = dmPerfNow()
        if (isResume && want > 2) st.resumeTarget = want
        if (st.pendingSeek !== null && isResume) st.pendingSeek = null
      } catch (e4) {
        /* ignore */
      }
      switchingSrc = false
      previewPendingLogical = null
      var playNow = previewClipAutoPlay !== null ? previewClipAutoPlay === true : autoPlay === true
      previewClipAutoPlay = null
      if (previewClipBusy || previewClipWanted !== null) {
        // 正在取另一个窗口：别让旧窗口的 loadedmetadata 覆盖新目标。
        try {
          video.pause()
        } catch (e5) {
          /* ignore */
        }
        return
      }
      previewClockRunning = !previewSeekPending && playNow
      if (playNow) tryPlay(!st.muted)
      else {
        st.playing = false
        try {
          video.pause()
        } catch (e6) {
          /* ignore */
        }
        syncButtons()
      }
      // 后台本地缓冲自动接下一小窗不弹「已跳到」状态，免得每 30 秒闪一次；
      // 只有用户主动拖动/续播/循环才显示落位反馈。
      if (!silentContinue) {
        if (isResume) {
          setStatus(
            (playNow ? '已恢复播放位置 ' : '已恢复到 ') + formatTime(want) + '（' + (playNow ? '' : '点播放继续；') +
              '只读取了目标附近的一小段，可直接播放和拖动）',
            'ok',
          )
        } else if (want <= 0.01) {
          setStatus('已回到预览片段开头（只读取了附近片段，可继续拖动）', 'ok')
        } else {
          setStatus('已跳到 ' + formatTime(want) + '（只读取了附近片段，现在可以继续拖动）', 'ok')
        }
      }
      updateProgressUi()
      // 落位后立刻续取：不依赖下一次 timeupdate 才把缓冲队列填起来。
      maybePrefetchPreviewNext()
      syncButtons()
      persist()
    }
    try {
      video.addEventListener('loadedmetadata', apply)
      video.loop = false // 局部窗口结束要由处理函数接下一窗，不能原生循环 30 秒
      video.setAttribute('data-fit', st.fit === 'cover' ? 'cover' : 'width')
      try {
        video.playbackRate = st.rate
      } catch (e7) {
        /* ignore */
      }
      video.src = url
      video.load && video.load()
    } catch (e8) {
      apply()
    }
    global.setTimeout(apply, 1500)
  }
  function requestPreviewClip(target, autoPlay, isResume, kind) {
    var want = Math.max(0, Number(target) || 0)
    // 新目标与旧队列不连续（或是首次进入）：丢弃队列及进行中的预取，避免旧位置晚到混入。
    dropPreviewBufferQueue()
    previewBufferRetryAt = 0
    previewDiag.bufferError = ''
    previewJobToken += 1
    previewClipWanted = { target: want, autoPlay: autoPlay === true, isResume: isResume === true, kind: kind || 'seek' }
    previewClipAutoPlay = autoPlay === true
    previewClipIsResume = isResume === true
    previewPendingLogical = want
    if (video !== null) {
      // 在取新窗口时暂停旧窗口/仍在从 0 播放的代理源：否则等待期间还会继续出旧位置
      // 的画面或音频，甚至先播到窗口尾。取到后按 autoPlay 的意图恢复播放。
      try {
        video.pause()
      } catch (ePause) {
        /* ignore */
      }
    }
    if (isResume) {
      setStatus('正在恢复上次的播放位置 ' + formatTime(want) + '（只取附近片段，不必等整段缓存）…', '')
    } else if (kind === 'continue') {
      setStatus('正在衔接下一小段预览画面（只取下一段，不必等整片）…', '')
    } else if (kind === 'loop') {
      setStatus('正在从头继续循环预览（只取开头附近片段）…', '')
    } else {
      setStatus('正在读取 ' + formatTime(want) + ' 附近片段（只取需要的部分，不必等整片下载）…', '')
    }
    if (previewClipBusy) {
      // 最新一次拖动/恢复优先：中止上一个取数任务，只保留最后一个目标。
      if (previewClipCtrl) {
        try {
          previewClipCtrl.abort()
        } catch (e) {
          /* ignore */
        }
      }
      previewClipCtrl = null
      previewClipBusy = false
    }
    runPreviewClipJob()
    return true
  }
  function runPreviewClipJob() {
    var wanted = previewClipWanted
    if (!wanted || !canPreviewFastClip()) return
    if (previewIndexUnsupported()) {
      previewClipWanted = null
      previewClipAutoPlay = null
      finishPreviewFallback(wanted, previewClipError((previewIndexCache && previewIndexCache.reason) || 'unsupported preview format'))
      // 索引已明确不支持局部窗口：立刻进入整段缓存。上面 finishPreviewFallback
      // 用 previewClipFallbackBusy 保护并发，不依赖 blobSeekPromise 是否已存在。
      return
    }
    if (!shouldTryPreviewClip()) {
      // 上一次小窗任务失败后整段后备已在跑（或已有整段 Blob）：新拖动/续播
      // 不应再新建小窗任务，直接把结果目标交给正在跑的整段缓存。
      previewClipWanted = null
      previewClipAutoPlay = null
      previewClipIsResume = false
      if (blobSeekUrl) {
        activateBlobSeek(blobSeekUrl, wanted.target)
      } else {
        blobSeekWanted = wanted.target
        blobSeekAutoPlay = wanted.isResume ? wanted.autoPlay === true : null
        st.pendingSeek = wanted.isResume ? wanted.target : st.pendingSeek
        if (!blobSeekPromise) fetchBlobSeek().catch(noop)
        else setStatus(blobSeekStatusText(), '')
      }
      return
    }
    previewClipBusy = true
    var token = previewJobToken
    var ctrl = null
    try {
      if (typeof global.AbortController === 'function') ctrl = new global.AbortController()
    } catch (e) {
      ctrl = null
    }
    previewClipCtrl = ctrl
    var src = st.srcRel
    var target = wanted.target
    previewDiag.stage = 'index'
    previewDiag.error = ''
    previewLoadIndex(src)
      .then(function (info) {
        if (token !== previewJobToken || previewClipCtrl !== ctrl) throw previewAbortError()
        previewSourceDuration = Number(info.movieDurationSec) || Number(previewSourceDuration) || 0
        previewDiag.stage = 'range'
        return buildPreviewClipBytes(info, target, previewClipWindow)
      })
      .then(function (clip) {
        if (token !== previewJobToken || previewClipCtrl !== ctrl) throw previewAbortError()
        previewDiag.stage = 'built'
        previewDiag.error = ''
        var blob = new global.Blob([clip.bytes], { type: 'video/mp4' })
        var url = global.URL.createObjectURL(blob)
        var meta = previewClipFromBuild(clip, target)
        previewClipCtrl = null
        previewClipBusy = false
        previewClipWanted = null
        previewClipFallbackBusy = false
        previewClipFallbackNote = ''
        var playNow = previewClipAutoPlay !== null ? previewClipAutoPlay === true : wanted.autoPlay === true
        previewClipAutoPlay = playNow
        previewClipIsResume = false
        // 整段缓存可能还在后台跑（例如上一次小窗口失败后的后备）：局部窗口
        // 已经成功就取消旧后备目标，免得整段下载完成后把画面切回旧位置/整段 Blob。
        if (blobSeekPromise) {
          blobSeekWanted = null
          blobSeekAutoPlay = null
          if (blobSeekCtrl) {
            try {
              blobSeekCtrl.abort()
            } catch (eBlobAbort) {
              /* ignore */
            }
          }
          blobSeekPromise = null
          blobSeekCtrl = null
          blobSeekBusy = false
          blobSeekPct = 0
        }
        previewBufferRetryAt = 0
        activatePreviewClip(url, meta, playNow, wanted.isResume, target, false, wanted.kind)
      })
      .catch(function (err) {
        // 已被更新的拖动/恢复/换片取代：旧任务不能清状态或触发后备下载。
        if (token !== previewJobToken || previewClipCtrl !== ctrl) return
        previewClipCtrl = null
        previewClipBusy = false
        previewDiag.error = err && err.message ? String(err.message) : String(err || '')
        if (err && err.previewAbort) return
        if (!previewClipWanted || !st.current || !canBlobSeek()) return
        previewClipWanted = null
        previewClipAutoPlay = null
        previewClipIsResume = false
        finishPreviewFallback(wanted, err)
      })
  }
  /**
   * 局部窗口路径不可用时的后备（旧宿主/不支持 moov 在前/样本表异常/小范围失败）：
   * 仍回到原来的整段 Blob 缓存，不让拖动完全失效。
   */
  function finishPreviewFallback(wanted, err) {
    var why = err && err.message ? err.message : String(err || '')
    previewClipFallbackNote = why
    previewDiag.fallback = why
    previewDiag.stage = 'fallback'
    previewClipFallbackBusy = true
    dropPreviewBufferQueue()
    previewPendingLogical = null
    if (!st.current || !canBlobSeek() || !video) {
      previewClipFallbackBusy = false
      setStatus('快速拖动暂时不可用（' + why + '）', 'error')
      return
    }
    if (wanted.isResume) {
      // 旧流程：续播时不在读数据的过渡态加载代理开头，整段缓存后再直接跳到目标。
      try {
        video.pause()
        video.removeAttribute('src')
        video.removeAttribute('data-shown')
        video.removeAttribute('data-mse')
        video.removeAttribute('data-src')
        video.load && video.load()
      } catch (e) {
        /* ignore */
      }
      previewClipAutoPlay = null
      blobSeekAutoPlay = wanted.autoPlay === true
      st.pendingSeek = wanted.target
      blobSeekWanted = wanted.target
      if (blobSeekUrl) {
        // 后备已有缓存（之前小窗失败后整段已下完）：直接切回原生全时间轴 Blob。
        blobSeekWanted = wanted.target
        activateBlobSeek(blobSeekUrl, wanted.target)
        return
      }
      setStatus('附近窗口暂时不可用，改走整段缓存恢复 ' + formatTime(wanted.target) + '（' + why + '）…', '')
      fetchBlobSeek().catch(noop)
      return
    }
    if (blobSeekUrl) {
      // 已有整段 Blob：立刻切到它并跳目标，不再发请求。
      activateBlobSeek(blobSeekUrl, wanted.target)
      return
    }
    blobSeekWanted = wanted.target
    setStatus('附近窗口暂时不可用，改走整段缓存（' + why + '）：' + blobSeekStatusText(), '')
    // 整段缓存完成后会自动 activateBlobSeek(blobSeekWanted)，与旧拖动流程一致。
    fetchBlobSeek().catch(noop)
  }
  function previewClipNativeRemaining() {
    if (!previewClip || !video) return 0
    var remaining = previewClip.offsetSec + previewClip.nativeDuration - videoTime()
    return isFinite(remaining) ? Math.max(0, remaining) : 0
  }
  /**
   * 连续本地预缓冲：不只等剩 7 秒才取下一窗，而是后台一窗接一窗取到前方约 5 分钟。
   * 预算双上限（时长/字节/最多窗数）先到即停；只保留未来，不累积已经播过的窗。
   * 预取失败只暂缓并重试，不影响当前/已缓冲的窗口；真正窗口尾且无可播数据时才回退。
   */
  function previewBufferQueuedBytes() {
    var total = 0
    for (var bqi = 0; bqi < previewClipQueue.length; bqi += 1) total += Number(previewClipQueue[bqi].clip.bytes) || 0
    return total
  }
  function previewBufferBudgetUsed() {
    return previewBufferQueuedBytes() + (previewBufferInflightBytes > 0 ? previewBufferInflightBytes : 0)
  }
  function maybePrefetchPreviewNext() {
    if (!previewClip || !video || !canPreviewFastClip()) return
    if (previewClipBusy || previewClipWanted !== null) return
    if (previewIndexUnsupported()) return
    if (previewBufferCtrl) return
    var head = previewClipQueue.length ? previewClipQueue[previewClipQueue.length - 1].clip : previewClip
    if (head.reachesSourceEnd || !(head.nextTarget > 0)) return
    if (previewClipQueue.length >= PREVIEW_BUFFER_MAX_CLIPS) return
    if (previewBufferBudgetUsed() >= PREVIEW_BUFFER_BYTE_LIMIT) return
    if (Date.now() < previewBufferRetryAt) return
    // 是否已备到「当前播放点 + 约5分钟」：当前窗和队列连续，因此尾窗的终界就是覆盖到的逻辑秒数。
    var coverEnd = head.reachesSourceEnd
      ? Math.min(head.offsetSec + head.nativeDuration, previewSourceDuration > 0 ? previewSourceDuration : Infinity)
      : head.nextTarget
    if (coverEnd >= videoTime() + PREVIEW_BUFFER_AHEAD_SEC - 0.05) return
    var src = st.srcRel
    var nextTarget = head.nextTarget
    var epoch = previewBufferEpoch
    var ctrl = null
    try {
      if (typeof global.AbortController === 'function') ctrl = new global.AbortController()
    } catch (eBufferPC) {
      ctrl = null
    }
    previewBufferCtrl = ctrl
    previewDiag.bufferError = ''
    previewLoadIndex(src)
      .then(function (info) {
        if (epoch !== previewBufferEpoch || previewBufferCtrl !== ctrl || !previewClip || !canPreviewFastClip()) throw previewAbortError()
        // 先用样本表估算这一个完整字节范围的大小；保留余量，绝不越过预算去下载/入队。
        var plan = mp4PlanPreviewClip(info, nextTarget, previewClipWindow)
        var span = plan.byteEnd - plan.byteStart
        if (span > PREVIEW_BUFFER_BYTE_LIMIT || previewBufferQueuedBytes() + span > PREVIEW_BUFFER_BYTE_LIMIT) throw new Error('buffered-ahead byte budget reached')
        if (previewClipQueue.length >= PREVIEW_BUFFER_MAX_CLIPS) throw new Error('buffered-ahead window cap reached')
        previewBufferInflightBytes = span
        return buildPreviewClipBytes(info, nextTarget, previewClipWindow, ctrl)
      })
      .then(function (clip) {
        if (epoch !== previewBufferEpoch || previewBufferCtrl !== ctrl || !previewClip || !canPreviewFastClip()) return
        previewBufferCtrl = null
        previewBufferInflightBytes = 0
        previewBufferRetryAt = 0
        previewDiag.bufferError = ''
        // 在途期间前台任务可能已把目标切换走（epoch 变了）或已清空；当前轮到这里仍未失效才入队。
        if (!clip || !(clip.bytes && clip.bytes.length)) return
        var meta = previewClipFromBuild(clip, nextTarget)
        var url = global.URL.createObjectURL(new global.Blob([clip.bytes], { type: 'video/mp4' }))
        previewClipQueue.push({ url: url, clip: meta })
        refreshPreviewBufferUi()
        if (previewContinueWaiting) {
          previewContinueWaiting = false
          if (previewClip && previewClipQueue.length && st.playing === true) {
            // 只在仍在播/刚因窗尾等待续播时自动接下一窗；用户暂停了就保留在这里。
            // 先接上再取再下一窗，别启动一个马上又被切窗中止的预取。
            continuePreviewClip()
            return
          }
        }
        maybePrefetchPreviewNext()
      })
      .catch(function (err) {
        if (epoch !== previewBufferEpoch || previewBufferCtrl !== ctrl) return
        previewBufferCtrl = null
        previewBufferInflightBytes = 0
        if (err && err.previewAbort) return
        previewDiag.bufferError = err && err.message ? String(err.message) : String(err || '')
        previewBufferRetryAt = Date.now() + PREVIEW_BUFFER_RETRY_MS
        if (previewContinueWaiting) {
          previewContinueWaiting = false
          // 没有已备好的下一窗且当前窗已播到尾：让现有前台取窗/整段后备接手；
          // 若仍处于本地队列有货只是后台刷失败，则完全不影响当前播放。
          if (previewClip && st.current && st.playing === true) requestPreviewClip(previewClip.nextTarget, true, false, 'continue')
        }
      })
  }
  /** 进度条上真正可播的本地区间：当前原生小窗里浏览器已可用的部分 + 已完整取回组装的未来本地窗。 */
  function previewPlayableBufferedRanges() {
    if (!previewClip || video === null) return []
    var dur = playbackDisplayDuration()
    if (!(dur > 0)) return []
    var out = []
    var curStart = Math.max(0, previewClip.offsetSec)
    var curEnd = Math.min(dur, previewClip.offsetSec + previewClip.nativeDuration)
    if (!(curEnd > curStart)) return []
    var nativeReadFailed = false
    var nativeInfo = null
    try {
      nativeInfo = video.buffered
    } catch (eBufferedRead) {
      nativeReadFailed = true
      nativeInfo = null
    }
    if (nativeReadFailed) {
      return []
    }
    if (nativeInfo && typeof nativeInfo.length === 'number') {
      // 真实 <video>：只算当前小窗里实际能播的原生 buffered，不把整个小窗或仍在网络取的字节算进去。
      for (var ni = 0; ni < nativeInfo.length; ni += 1) {
        var nStart = Math.max(0, Number(nativeInfo.start(ni)) || 0)
        var nEnd = Math.min(previewClip.nativeDuration, Number(nativeInfo.end(ni)) || 0)
        var mappedStart = Math.min(curEnd, Math.max(curStart, previewClip.offsetSec + nStart))
        var mappedEnd = Math.min(curEnd, Math.max(curStart, previewClip.offsetSec + nEnd))
        if (mappedEnd - mappedStart > 0.08) out.push([mappedStart, mappedEnd])
      }
    } else {
      // 无可读 buffered 的旧元素/测试桩：当前小窗仍需视为可播，否则会把正在播放的本机窗从进度条上抹掉。
      out.push([curStart, curEnd])
    }
    var expected = previewClip.reachesSourceEnd ? 0 : previewClip.nextTarget
    for (var bri = 0; bri < previewClipQueue.length; bri += 1) {
      var qc = previewClipQueue[bri].clip
      if (!qc) break
      if (!(expected > 0) || Math.abs(qc.offsetSec - expected) > 0.2) break
      var qStart = Math.max(0, qc.offsetSec)
      var qEnd = Math.min(dur, qc.offsetSec + qc.nativeDuration)
      if (qEnd - qStart > 0.08) out.push([qStart, qEnd])
      if (qc.reachesSourceEnd) break
      expected = qc.nextTarget
    }
    out.sort(function (ra, rb) { return ra[0] - rb[0] })
    var merged = []
    for (var ri = 0; ri < out.length; ri += 1) {
      var one = out[ri]
      var last = merged.length ? merged[merged.length - 1] : null
      if (last && one[0] <= last[1] + 0.08) last[1] = Math.max(last[1], one[1])
      else merged.push([one[0], one[1]])
    }
    return merged
  }
  function refreshPreviewBufferUi() {
    try {
      updateProgressUi()
    } catch (eBufUi) {
      /* ignore */
    }
  }
  /** 若目标落在一个已经在本地的后续窗口，直接切过去，无需发请求（进度条上已缓冲部分可立即跳）。 */
  function previewQueuedSeek(want, autoPlay) {
    if (!previewClip || !previewClipQueue.length || video === null) return false
    var target = Number(want)
    if (!isFinite(target)) return false
    var found = -1
    for (var qsi = 0; qsi < previewClipQueue.length; qsi += 1) {
      var qm = previewClipQueue[qsi].clip
      var qs = qm.offsetSec
      var qe = qs + qm.nativeDuration - 0.05
      if (target >= qs - 0.02 && target <= qe) {
        found = qsi
        break
      }
    }
    if (found < 0) return false
    // 跳过前面的本地小窗：它们已不连续，立即释放；后面的连续未来窗口保留。
    for (var qi = 0; qi < found; qi += 1) {
      var skipped = previewClipQueue[qi]
      try {
        if (skipped.url) global.URL.revokeObjectURL(skipped.url)
      } catch (eSkipBuf) {
        /* ignore */
      }
    }
    var ready = previewClipQueue[found]
    previewClipQueue = previewClipQueue.slice(found + 1)
    previewBufferRetryAt = 0
    previewDiag.bufferError = ''
    previewJobToken += 1
    previewClipAutoPlay = autoPlay === true
    activatePreviewClip(ready.url, ready.clip, autoPlay === true, false, target, true)
    return true
  }
  /** 当前窗口播到边界：先接队列里已缓存的下一窗；未就绪则等正在取的那一窗或前台补取。 */
  function continuePreviewClip() {
    if (!previewClip || !st.current) return false
    if (previewClipBusy || previewClipWanted !== null) return false
    var target = previewClip.nextTarget
    if (!(target > 0) || previewClip.reachesSourceEnd) return false
    var ready = previewClipQueue[0]
    if (ready && ready.clip && Math.abs(ready.clip.offsetSec - target) <= 0.2) {
      previewClipQueue.shift()
      previewContinueWaiting = false
      previewJobToken += 1
      previewClipAutoPlay = true
      activatePreviewClip(ready.url, ready.clip, true, false, target, true, 'local-continue')
      return true
    }
    // 后台正在取它：等待同一请求完成，别再发一份重复请求。
    if (previewBufferCtrl) {
      previewContinueWaiting = true
      setStatus('本地已缓冲的部分播完了，正在等下一小段（网络恢复后会自动重试）…', '')
      return true
    }
    previewContinueWaiting = true
    maybePrefetchPreviewNext()
    if (previewBufferCtrl) return true
    previewContinueWaiting = false
    return requestPreviewClip(target, true, false, 'continue')
  }
  /** video 'ended' 入口：局部窗口尾不是整片看完，只接下一窗；到真实源末尾才走原 onEnded。 */
  function onVideoEnded() {
    if (previewClip && previewClipBusy) {
      // 用户刚拖到别处，旧窗口自然播到尾了：不能被旧窗口提前标记结束，挡住新目标或真实片尾。
      endHandled = false
      return
    }
    if (previewClip && !previewClip.reachesSourceEnd && previewClip.nextTarget > 0) {
      if (previewClipBusy || previewClipWanted !== null) {
        // 用户已指定新位置/正在取窗：别被旧窗口的自然结束改回“下一window”。
        try {
          video.pause()
        } catch (e) {
          /* ignore */
        }
        return
      }
      st.playing = true
      continuePreviewClip()
      return
    }
    onEnded()
  }

  /** 把已缓存好的 Blob 换成视频源，并跳到目标时间（播放状态保持）。 */
  function activateBlobSeek(url, target) {
    if (video === null || !st.current) return
    // 整段 Blob 走原生时间轴（0..预览流长度）；若之前在播局部窗口，先摘掉窗口时钟/资源。
    clearPreviewClip()
    previewSourceDuration = 0
    previewClipFallbackBusy = false
    previewClipFallbackNote = ''
    var want = Number(target)
    if (!isFinite(want)) want = 0
    // 续播（冷启动）时视频还没加载代理源，st.playing 仍是 false：由调用方传入起播意图。
    var fromResume = blobSeekAutoPlay !== null
    var wasPlaying = fromResume ? blobSeekAutoPlay === true : st.playing === true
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
        var clampedWant = Math.max(0, Math.min(want, dur || want))
        video.currentTime = clampedWant
        if (clampedWant > 1) resumeTimeHint = clampedWant
        // 只有「续播/冷启动恢复」才记录 resumeTarget（供自动跳过片头判断已越过片头）；
        // 用户手动拖动到较后位置不算续播，不能因此免掉下一次的片头/片尾处理。
        if (fromResume && Number(want) > 2) st.resumeTarget = Number(want)
        // applyPendingSeek 对 blob: 源会提前返回（避免旧 MSE 元素被误灌位置），
        // 这里的续播位置要自己消费掉，否则 pendingSeek 一直留着会挡住自动跳片头等逻辑。
        if (st.pendingSeek !== null) {
          st.pendingSeek = null
        }
      } catch (e) {
        /* ignore */
      }
      switchingSrc = false
      if (wasPlaying) tryPlay(!st.muted)
      // 直到本地 Blob 真正落位才清掉「续播起播意图」：等待期间的状态落盘要保留进度和起播意图。
      blobSeekAutoPlay = null
      setStatus('片段已缓存到本地，现在可以拖动进度条、续播也不会再从头', 'ok')
      updateProgressUi()
    }
    switchingSrc = true
    try {
      video.addEventListener('loadedmetadata', apply)
      // 整段 Blob 走原生时间轴（相对 0），循环照旧；仅局部窗口需要由 ended 接窗。
      video.loop = !previewClip && !st.carousel && st.loop === true
      video.setAttribute('data-fit', st.fit === 'cover' ? 'cover' : 'width')
      try {
        video.playbackRate = st.rate
      } catch (e) {
        /* ignore */
      }
      video.src = url
      video.load && video.load()
    } catch (e) {
      apply()
    }
    global.setTimeout(apply, 1500) // 兜底：个别内核不派发 loadedmetadata
  }

  /**
   * 把当前代理单文件整段 fetch 成 Blob（带进度，单例）。番剧试看会在后台预取；
   * 用户拖动时若已缓存好就秒跳；没缓存好则显示百分比，完成后自动跳到目标。
   * 普通视频拿到平台预览/单文件并且走相对代理时同样适用（不能只限番剧）。
   */
  function fetchBlobSeek() {
    if (blobSeekUrl) return Promise.resolve(blobSeekUrl)
    if (blobSeekPromise) return blobSeekPromise
    if (!canBlobSeek()) return Promise.resolve('')
    if (typeof global.fetch !== 'function' || typeof global.Blob !== 'function') return Promise.resolve('')
    if (!global.URL || typeof global.URL.createObjectURL !== 'function') return Promise.resolve('')
    var src = st.srcRel
    var ctrl = null
    try {
      if (typeof global.AbortController === 'function') ctrl = new global.AbortController()
    } catch (e) {
      ctrl = null
    }
    blobSeekCtrl = ctrl
    blobSeekBusy = true
    blobSeekPct = 0
    var opts = { cache: 'no-store' }
    if (ctrl) opts.signal = ctrl.signal
    var totalBytes = 0
    var doneBytes = 0
    function progress(n) {
      doneBytes += n
      if (totalBytes > 0) {
        var pct = Math.min(99, Math.round((doneBytes * 100) / totalBytes))
        if (pct !== blobSeekPct) {
          blobSeekPct = pct
          // 只有用户已经在等拖动时才刷状态；后台预取不打扰正在播放的画面。
          if (blobSeekWanted !== null) setStatus(blobSeekStatusText(), '')
        }
      }
    }
    function finalize(chunks) {
      if (!st.current || st.srcRel !== src || !canBlobSeek()) return ''
      // 触发过真实字节返回才算缓存成功：全空数组时 Blob 是 0 字节，切过去只会播放出错。
      if (!chunks.length || !chunks.some(function (c) { return c && c.length > 0 })) return ''
      // 已经缓存过同一份源（例如回退/切清晰度后保留的 Blob）：直接复用，不重新创建。
      if (blobSeekUrl != '') {
        blobSeekPct = 100
        blobSeekBusy = false
        return blobSeekUrl
      }
      var blobUrl = global.URL.createObjectURL(new global.Blob(chunks, { type: 'video/mp4' }))
      if (blobSeekUrl) {
        try {
          global.URL.revokeObjectURL(blobSeekUrl)
        } catch (e) {
          /* ignore */
        }
      }
      blobSeekUrl = blobUrl
      blobSeekPct = 100
      blobSeekBusy = false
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
    blobSeekPromise = probeTotal()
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
        blobSeekPct = 0
        return fetchSequential()
      })
      .then(function (url) {
        blobSeekPromise = null
        blobSeekCtrl = null
        var want = blobSeekWanted
        blobSeekWanted = null
        if (url && want !== null) activateBlobSeek(url, want)
        return url
      })
      .catch(function (e) {
        blobSeekPromise = null
        blobSeekCtrl = null
        blobSeekBusy = false
        blobSeekWanted = null
        var lostResume = blobSeekAutoPlay !== null
        blobSeekAutoPlay = null
        if (e && e.name === 'AbortError') return ''
        // 续播时视频还没加载任何源：缓存失败不能留下一个永远空白的 video（点播放也没用）。
        // 降级为可看的代理单文件（从头播），并如实说明这次续播没恢复成功。
        if (lostResume && video !== null && st.current && st.srcRel && isProxySingleFile() && st.pendingSeek !== null) {
          st.pendingSeek = null
          try {
            video.src = st.srcRel
            video.removeAttribute('data-shown')
            video.removeAttribute('data-mse')
            switchingSrc = false
            playingPending = true
            tryPlay(!st.muted)
          } catch (e2) {
            /* ignore */
          }
          setStatus(
            '续播位置暂时没恢复（片段缓存失败：' + (e && e.message ? e.message : e) + '），已从头播放；稍后拖动或刷新可重试',
            'error',
          )
        } else {
          setStatus('片段缓存失败，暂时不能拖动：' + (e && e.message ? e.message : e) + '（点播放可从头看）', 'error')
        }
        throw e
      })
    return blobSeekPromise
  }

  /**
   * 代理单文件在 dsh-app 下不可靠 seek（seekable=0，赋值被钳回 0）：拖动/续播时用 Blob
   *（已缓存则秒跳，未缓存则后台下载完自动跳到目标）。返回 false 表示当前不是这种源。
   */
  function seekViaBlob(target) {
    if (!canBlobSeek()) return false
    if (video === null) return false
    var want = Number(target)
    if (!isFinite(want)) want = 0
    if (want < 0.01) want = 0
    if (blobSeekUrl) {
      // 已缓存但当前还在播代理源：先换成本地 Blob 再跳。
      if (String(video.src || '') !== blobSeekUrl) {
        activateBlobSeek(blobSeekUrl, want)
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
    if (shouldTryPreviewClip()) {
      // 充电专属预览单文件：目标在当前局部窗口内就直接原生 seek；窗口外才取
      // 目标附近的新窗口（最后失败才回退整段缓存）。
      if (previewClip && String(video.src || '') === previewClip.url && previewNativeSeek(want)) {
        updateProgressUi()
        return true
      }
      if (previewQueuedSeek(want, st.playing === true || previewClipAutoPlay === true)) {
        updateProgressUi()
        return true
      }
      var draggingIntent = st.playing === true || previewClipAutoPlay === true
      if (want <= 0.01 && st.playing === undefined) draggingIntent = true
      requestPreviewClip(want, draggingIntent, false, 'seek')
      return true
    }
    if (blobSeekPromise) {
      blobSeekWanted = want
      setStatus(blobSeekStatusText(), '')
      return true
    }
    blobSeekWanted = want
    setStatus('这个源不能直接拖动，正在缓存片段以便跳转…', '')
    fetchBlobSeek().catch(noop)
    return true
  }

  /** 试看单文件在后台预取成 Blob：用户稍后拖动时不必现等整段下载。 */
  function prefetchBlobSeek() {
    // 预览单文件不再在空闲时后台下载整段：改为拖动/续播时只取附近窗口。
    // 若窗口路径不适用，拖动流程会回退到原整段缓存。
    if (isPreviewSingle(st.current) || oldHostSingleFallback(st.current)) return
    if (!canBlobSeek()) return
    if (st.hdEffective || blobSeekUrl || blobSeekPromise) return
    if (st.coreSingleSeekable()) return
    fetchBlobSeek().catch(noop)
  }
  /**
   * 是否值得「自动」在后台预取整段 Blob：番剧试看片段、普通视频的平台预览片段
   * （充电专属等，只有单文件预览，一般不长）。匿名 720p 这类普通单文件不预取：
   * 长视频整段可能有几百 MB，抢带宽；用户真拖动/续播时再按需缓存。
   */
  function shouldPrefetchBlob(data) {
    if (!data || data.hd === true) return false
    if (data.previewOnly === true) return false
    if (!canBlobSeek() || st.hdEffective || blobSeekUrl || blobSeekPromise) return false
    if (coreSingleSeekable()) return false
    return data.pgc === true && data.trial === true && st.trial === true
  }
  /** Blob 续播兜底：不加载从 0 开始的代理流，整段缓存后直接跳到上次位置并起播。 */
  function blobResume(target, autoPlay) {
    if (video === null) return false
    if (shouldTryPreviewClip() && !previewIndexUnsupported()) {
      if (previewClipAutoPlay === null) previewClipAutoPlay = autoPlay === true
      var fastWant = Number(target) || 0
      if (previewClip && String(video.src || '') === previewClip.url && previewNativeSeek(fastWant)) {
        st.pendingSeek = null
        if (previewClipAutoPlay === true) tryPlay(!st.muted)
        return true
      }
      if (previewQueuedSeek(fastWant, autoPlay === true)) {
        st.pendingSeek = null
        return true
      }
      requestPreviewClip(fastWant, autoPlay === true, true, 'resume')
      return true
    }
    // 排队期间可能又来一次 applyPendingSeek（旧元素的 canplay 等）——起播意图只记第一次，
    // 别被中途的 st.playing=false 覆盖成「不自动播」。
    if (blobSeekAutoPlay === null) blobSeekAutoPlay = autoPlay === true
    setStatus('正在恢复上次的播放位置 ' + formatTime(target) + '（缓存片段后直接跳转，不会从头播）…', '')
    blobSeekWanted = target
    // 本地 Blob 已在（后台预取已完成/同媒体重解析保留）：直接换源并跳，不必再起一轮下载。
    if (blobSeekUrl) {
      activateBlobSeek(blobSeekUrl, target)
      return true
    }
    if (!blobSeekPromise) fetchBlobSeek().catch(noop)
    return true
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
   * 直接渲染就是「每个清晰度重复 3 个按钮」。按清晰度 id（qn）分组：每档挑一条
   * **浏览器 MSE 支持、且 H.264 优先**的轨；返回按高度降序、同高度按 qn 降序。
   */
  function buildQualityList(tracks) {
    if (!tracks || !tracks.length) return []
    var byKey = {}
    var keys = []
    for (var i = 0; i < tracks.length; i += 1) {
      var t = tracks[i]
      if (!t) continue
      // 按清晰度 id（qn）分组：1080P 高清(80)/1080P 高码率(112)、4K 超高清(120)/HDR 真彩(125)
      // 高度相同但码率/画质不同，不能按 height 去重。
      var key = Number(t.id) > 0 ? 'q' + Number(t.id) : 'h' + (Number(t.height) || 0)
      if (!byKey[key]) {
        byKey[key] = []
        keys.push(key)
      }
      byKey[key].push(t)
    }
    var out = []
    for (var k = 0; k < keys.length; k += 1) {
      var cands = byKey[keys[k]].slice().sort(function (a, b) {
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
      var dh = (Number(b.height) || 0) - (Number(a.height) || 0)
      if (dh) return dh
      return (Number(b.id) || 0) - (Number(a.id) || 0)
    })
    return out
  }

  /** 清晰度按钮文案：优先用 support_formats 的官方中文名（1080P 高码率 / 4K 超高清…）。 */
  function qualityLabelFor(track, formats) {
    if (!track) return ''
    var qn = Number(track.id) || 0
    if (Array.isArray(formats)) {
      for (var i = 0; i < formats.length; i += 1) {
        var f = formats[i]
        if (f && Number(f.quality) === qn) {
          var name = String(f.new_description || f.description || f.display_desc || '').trim()
          if (name) return name
        }
      }
    }
    var label = formatLabel(track.height) || String(qn || '')
    if (track.frameRate && String(track.frameRate).indexOf('60') !== -1) label += ' 60fps'
    return label
  }

  /** 该清晰度是否 HDR（B 站 qn 125=HDR、126=杜比；也兼容文案里带 HDR/杜比的）。 */
  function qualityIsHdr(track, formats) {
    var qn = Number(track && track.id) || 0
    if (qn === 125 || qn === 126) return true
    if (Array.isArray(formats)) {
      for (var i = 0; i < formats.length; i += 1) {
        var f = formats[i]
        if (f && Number(f.quality) === qn) {
          var name = String(f.new_description || f.description || f.display_desc || '')
          if (/HDR|杜比|Dolby/i.test(name)) return true
        }
      }
    }
    return false
  }

  /**
   * SDR 环境下自动选轨时避开 HDR 轨：优先换同高度的 SDR 档（HDR 真彩→4K 超高清），
   * 没有再换最高的受支持 SDR 档。用户手动点 HDR 不走这里（仍可强制尝试）。
   */
  function avoidHdrTrack(index, formats) {
    if (hdrCapable()) return index
    var list = st.hdQualities || []
    var cur = null
    for (var i = 0; i < list.length; i += 1) {
      if (Number(list[i].index) === Number(index)) {
        cur = list[i]
        break
      }
    }
    if (!cur || !qualityIsHdr(cur, formats)) return index
    for (var j = 0; j < list.length; j += 1) {
      var t = list[j]
      if (
        Number(t.height) === Number(cur.height) &&
        !qualityIsHdr(t, formats) &&
        mseSupports(t.mimeType, t.codecs)
      ) {
        return Number(t.index)
      }
    }
    for (var k = 0; k < list.length; k += 1) {
      var t2 = list[k]
      if (!qualityIsHdr(t2, formats) && mseSupports(t2.mimeType, t2.codecs)) return Number(t2.index)
    }
    return index
  }

  /**
   * 当前窗口/显示器是否支持 HDR 视频。
   * `dynamic-range: high`（视频用 video-dynamic-range）是浏览器给出的真实能力检测；
   * 不支持时 HDR 轨会被系统/浏览器当 SDR 处理或发灰，这时应优先 4K SDR 而不是 HDR。
   */
  var hdrCapableCache = null
  function hdrCapable() {
    if (hdrCapableCache !== null) return hdrCapableCache
    hdrCapableCache = false
    try {
      if (typeof global.matchMedia === 'function') {
        if (global.matchMedia('(video-dynamic-range: high)').matches) hdrCapableCache = true
        else if (global.matchMedia('(dynamic-range: high)').matches) hdrCapableCache = true
      }
    } catch (e) {
      hdrCapableCache = false
    }
    return hdrCapableCache
  }

  /** data.videoTracks 里按 raw index 取轨；若该轨不被支持则回落首个可用清晰度。 */
  function resolveVideoTrack(data) {
    var list = data && Array.isArray(data.videoTracks) ? data.videoTracks : []
    if (!list.length) return null
    var wanted = list[st.dashVideoIndex]
    if (wanted && mseSupports(wanted.mimeType, wanted.codecs)) return wanted
    var qualities = Array.isArray(st.hdQualities) && st.hdQualities.length ? st.hdQualities : buildQualityList(list)
    for (var qi = 0; qi < qualities.length; qi += 1) {
      if (mseSupports(qualities[qi].mimeType, qualities[qi].codecs)) return qualities[qi]
    }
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
      // 把播放码率（bps）带给 dash 播放器：吞吐看门狗据此判断「当前连接拉流速度是否跟得上播放」。
      video: { media: vAbs, mediaProxy: vRel, mimeType: vt.mimeType || 'video/mp4', codecs: vt.codecs || '', bandwidth: Number(vt.bandwidth) || 0 },
    }
    if (aAbs) {
      tracks.audio = { media: aAbs, mediaProxy: aRel, mimeType: at.mimeType || 'audio/mp4', codecs: at.codecs || '', bandwidth: Number(at.bandwidth) || 0 }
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
      env: {
        origin: global.location ? String(global.location.origin || '') : '',
        base: absBase,
        idx: Number(vt.index),
        height: Number(vt.height) || 0,
        codec: String(vt.codecs || ''),
        // 关键：这台机器的 MSE 到底认不认这条轨的编码（hvc1/av01 可能因硬件而异）
        mse: mseSupports(vt.mimeType, vt.codecs),
        // 当前窗口/显示器是否 HDR；不支持时 HDR 轨会按 SDR 输出（发灰）
        hdrCapable: hdrCapable(),
        isHdrTrack: qualityIsHdr(vt, data.supportFormats),
      },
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
    // 4K/HDR 码率可达 10~24 Mbps：再按 240s 预算会占几百 MB 的 MSE buffer，
    // 触发 QuotaExceeded 反复回收（掉帧/卡顿）。按码率把预缓冲封顶在 ~96MB。
    var vtBandwidth = Number(vt.bandwidth) || 0
    if (vtBandwidth > 0) {
      var horizonByRate = Math.round((96 * 1024 * 1024 * 8) / vtBandwidth)
      if (horizonByRate < horizon) horizon = Math.max(20, horizonByRate)
    }
    st.dashHorizon = horizon
    if (st.hdDiag && st.hdDiag.env) st.hdDiag.env.horizon = horizon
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
        // 把失败瞬间每条轨的进度快照落盘：phase 能区分卡在「拉 headers / 读 body /
        // 解析 init / append init」哪一步，避免只看到笼统的「初始化超时」。
        var snap = null
        try {
          if (dashPlayer && typeof dashPlayer.diag === 'function') snap = dashPlayer.diag()
        } catch (e) {
          snap = null
        }
        st.hdDiag = {
          reason: st.hdFallback,
          status: 'fallback',
          phase: dashPhases.join(''),
          env: { origin: global.location ? String(global.location.origin || '') : '', base: absBase },
          tracks: snap,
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
          // 新一轮 MSE 已就绪：清掉回退锁，之后切画质再失败也能正常回退。
          degrading = false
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
            st.resumeTarget = Number(target) > 2 ? Number(target) : null
            if (Number(target) > 1) resumeTimeHint = Number(target)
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
    // 4K/HDR 这类 >1080 的轨失败（超时/解码不支持）时，先退回 1080P 档而不是直接掉到 720p 单文件。
    if (st.current && st.current.hd === true && Array.isArray(st.hdQualities) && st.hdQualities.length) {
      var curTr = null
      for (var cti = 0; cti < st.hdQualities.length; cti += 1) {
        if (Number(st.hdQualities[cti].index) === Number(st.dashVideoIndex)) {
          curTr = st.hdQualities[cti]
          break
        }
      }
      if (curTr && Number(curTr.height) > 1080) {
        var safeTr = null
        for (var sfi = 0; sfi < st.hdQualities.length; sfi += 1) {
          var q = st.hdQualities[sfi]
          if (
            Number(q.height) <= 1080 &&
            mseSupports(q.mimeType, q.codecs) &&
            (hdrCapable() || !qualityIsHdr(q, st.current.supportFormats))
          ) {
            safeTr = q
            break
          }
        }
        if (safeTr && isFinite(Number(safeTr.index))) {
          destroyDash()
          st.hdEffective = false
          st.hdFallback = ''
          st.dashVideoIndex = Number(safeTr.index)
          if (Number(safeTr.id) > 0) st.preferredQn = Number(safeTr.id)
          var safeName = qualityLabelFor(safeTr, st.current.supportFormats) || (formatLabel(safeTr.height) + 'P')
          setStatus('当前清晰度播放失败，已自动切回 ' + safeName, 'error')
          syncButtons()
          syncQuality()
          if (st.current && currentInput()) {
            if (pos !== null) st.pendingSeek = pos
            switchingSrc = true
            loadAndPlay(currentInput(), { autoPlay: st.playing === true, hd: true, sameMedia: true })
          }
          persist()
          resetDegrading()
          return
        }
      }
    }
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
      loadAndPlay(currentInput(), { autoPlay: st.playing === true, hd: false, sameMedia: true })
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
        loadAndPlay(currentInput(), { autoPlay: wasPlaying, sameMedia: true })
      }
    } else if (st.current && currentInput()) {
      if (pos !== null) st.pendingSeek = pos
      // 暂停时打开高清保持暂停；原来在播才自动播
      loadAndPlay(currentInput(), { hd: true, autoPlay: st.playing === true, sameMedia: true })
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
    // 记住用户选的清晰度 qn（不是 index：换视频/重启后分轨顺序可能变），
    // 重启/换集后若该 qn 仍可用就自动选它。
    var chosenTrack = null
    if (st.current && Array.isArray(st.hdQualities)) {
      for (var qi = 0; qi < st.hdQualities.length; qi += 1) {
        if (Number(st.hdQualities[qi].index) === idx) {
          chosenTrack = st.hdQualities[qi]
          break
        }
      }
    }
    if (chosenTrack && Number(chosenTrack.id) > 0) st.preferredQn = Number(chosenTrack.id)
    persist()
    syncQuality()
    // 已生效 → 立刻切轨；还在初始化（dashPlayer 已建、hdEffective 尚为 false）也要重开，
    // 否则只是按钮高亮变了、实际播的还是旧轨。
    if (st.current && st.current.hd === true && (st.hdEffective || dashPlayer !== null)) {
      var pos = currentPlayPos()
      if (pos !== null) st.pendingSeek = pos
      st.hdFallback = ''
      // 保持原来的播放/暂停状态：暂停时切清晰度不该自动开播
      startDash(st.current, st.playing === true)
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
    var formats = st.current && Array.isArray(st.current.supportFormats) ? st.current.supportFormats : null
    var currentTrack = null
    if (st.current && Array.isArray(st.hdQualities)) {
      for (var qci = 0; qci < st.hdQualities.length; qci += 1) {
        if (Number(st.hdQualities[qci].index) === Number(st.dashVideoIndex)) {
          currentTrack = st.hdQualities[qci]
          break
        }
      }
    }
    var currentQualityName = currentTrack ? qualityLabelFor(currentTrack, formats) : ''
    var currentIsHdr = currentTrack ? qualityIsHdr(currentTrack, formats) : false
    // 当前屏/窗口不支持 HDR 时，HDR 轨会被当 SDR 处理（画面发灰），明确提示。
    var hdrHint = currentIsHdr && !hdrCapable() ? '（当前屏不支持 HDR）' : ''
    if (hdBtn !== null) {
      hdBtn.setAttribute('data-on', st.hd || (isPgc && st.current.hd === true) ? '1' : '0')
      hdBtn.textContent = st.hd ? '⬆ 高清已开' : '⬆ 高清'
    }
    if (hdStateEl !== null) {
      var label = ''
      if (isPgc) {
        // 番剧：DASH 分轨匿名也能拿到（480p），所以不看 st.hd（那是 BV 的登录高清偏好）。
        if (st.current.trial === true && st.current.hd !== true) label = '试看（单文件）'
        else if (st.hdEffective) label = currentQualityName || (formatLabel(st.current.height) || 'DASH')
        else if (st.current.hd === true) label = 'DASH 分轨…'
        else label = '单文件'
      } else if (isPreviewSingle(st.current) && !st.hdEffective) {
        // 充电专属等只有平台预览单文件：没有 DASH 可切，标签别写「回退 720p」误导。
        label = st.trial === true ? '试看（单文件）' : '充电专属 · 仅预览（无 DASH）'
      } else if (!st.hd) {
        label =
          st.loggedIn === true && st.current && st.current.hd === true
            ? (formatLabel(st.dashHeight) || '720P') + '（DASH 分轨）'
            : '720p 单文件'
      } else if (st.hdFallback && !st.hdEffective) label = '本视频回退 720p'
      else if (st.hdEffective && st.current) label = currentQualityName || (formatLabel(st.current.height) || st.current.quality || '') + ' 高清'
      else label = '高清…'
      if (hdrHint && label && label.indexOf('回退') === -1) label += hdrHint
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
        var label = qualityLabelFor(track, formats) || formatLabel(track.height) || String(track.id || '')
        var btn = el('button', 'dsbili-btn dsbili-hd-btn', label)
        btn.setAttribute('data-index', String(rawIdx))
        btn.setAttribute('data-on', rawIdx === Number(st.dashVideoIndex) ? '1' : '0')
        var titleParts = [
          label,
          track.codecs || '',
          track.bandwidth ? Math.round(Number(track.bandwidth) / 1000) + 'kbps' : '',
        ].filter(Boolean)
        if (qualityIsHdr(track, formats)) {
          btn.setAttribute('data-hdr', '1')
          if (!hdrCapable()) {
            btn.setAttribute('data-noHdr', '1')
            titleParts.push('当前显示器/窗口不支持 HDR，画面可能发灰；可改选 4K 超高清（SDR）')
          }
        }
        btn.setAttribute('title', titleParts.join(' · '))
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
  // 递增的「加载意图」序号：每次不是「启动/专注恢复/同媒体切画质」的加载（用户选了别的视频、
  // 选集、连播切下一支…）都会 +1。启动恢复在等登录态返回期间若看到序号变了，就放弃旧恢复，
  // 不把用户刚选的片子覆盖回去。
  var loadIntentSeq = 0
  // 正在等启动恢复（auth 未就绪 / 防抖 60ms）期间先不写盘：此时 st.current 还是 null、
  // video.currentTime 还是 0，若恰有 persist（如切面板/主题）会把 state 的 epId/time 覆盖掉。
  var startupRestore = null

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
    var isResumeLoad = !!(opts && (opts.resumePrepared === true || opts.sameMedia === true))
    if (!isResumeLoad) {
      loadIntentSeq += 1
      // 还没开始恢复就改选了别的片子：旧的启动恢复信息作废，落盘不能再写回旧片。
      if (st.current === null) startupRestore = null
      resumeTimeHint = null
    }
    if (st.busy) {
      // 启动自动恢复正在等登录态时用户已经点了别的视频（请求在途）：旧的自动恢复直接作废，
      // 不能排进 pendingLoad 等用户这次请求结束后再覆盖回去。同媒体切画质/回退仍可排队。
      if (opts && opts.resumePrepared === true && opts.sameMedia !== true) return
      // 忙碌时不要直接丢弃请求：记住最后一次，当前请求结束后接着执行。
      // （否则「刚切高清又切回来」这类快速操作会被静默忽略，表现为「点了没反应」。）
      pendingLoad = { input: input, opts: opts || null }
      return
    }
    var autoPlay = !(opts && opts.autoPlay === false)
    // 只有启动/专注恢复或同媒体切清晰度（sameMedia）会预置 pendingSeek。用户这时另点
    // 一支视频/番剧要从此新片从头开始，不能沿用上一支还排队的续播位置。
    var resumePrepared = isResumeLoad
    var query = str(input).trim()
    if (query === '') {
      setStatus('请先输入 BV 号 / 视频链接 / 番剧 ep、ss、md 链接', 'error')
      return
    }
    if (!resumePrepared) st.pendingSeek = null
    // 换集/换视频：释放上一段「按需下载的 Blob」，避免内存越积越多。
    // 例外：同媒体重解析（切清晰度/降级回退，opts.sameMedia）不换视频，保留已缓存的
    // Blob（不撤销、不重新整段下载），回退后单文件能继续用同一份 Blob 续播/拖动。
    if (!(opts && opts.sameMedia === true)) revokeBlobSeek()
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
    // 这是「恢复上次观看」的加载：普通视频也请宿主向登录账号查最新断点（换 P + 换秒）。
    // 手动选片/选集/切换画质/自动下一支等不带这个标记，仍按调用方明确指定的 P 播。
    var accountResumeLoad = !!(opts && opts.accountResume === true)
    if (accountResumeLoad) playUrl += '&resume=1'
    fetchJsonTimed(playUrl, { cache: 'no-store' }, 20000)
      .then(
        function (data) {
          st.busy = false
          if (!data || data.ok !== true) {
            // 启动时从整季入口 ss 取账号最新集失败（网络/接口异常）：退回本地记着的 ep，
            // 不让用户打开工具只看到一条错误、连上次看的集也恢复不了。
            if (opts && opts.resumeFallbackInput && opts.resumeFallbackTried !== true) {
              var fb = { autoPlay: opts.autoPlay, resumePrepared: true, resumeFallbackTried: true, manual: opts.manual, accountResume: false }
              loadAndPlay(opts.resumeFallbackInput, fb)
              return
            }
            if (accountResumeLoad && opts.resumeLocalRetried !== true) {
              // 账号查询失败/接口报错：再带一次同样的本机输入，但不带账号标记、不查账号，直接取本机记录的 P。
              loadAndPlay(query, {
                autoPlay: opts.autoPlay,
                resumePrepared: true,
                resumeLocalRetried: true,
                accountResume: false,
                manual: opts.manual,
                pid: pid,
              })
              return
            }
            var message = (data && data.error) || '解析失败'
            setStatus(message, 'error')
            // 手动粘贴/点番剧集失败时不要自动跳到列表下一支（否则会像“随机播放”）。
            if (!(opts && opts.manual === true)) onVideoFailedInCarousel()
            syncButtons()
            return
          }
          // 普通视频向账号查断点时接口读取失败（限流/字段异常）：立即用同一输入但不查账号，
          // 按本机记录的 bvid + pid + time 重新解析，不让账号查询把启动恢复拖死。
          if (
            accountResumeLoad &&
            data &&
            data.resumeVia === 'account' &&
            data.accountState === 'unavailable' &&
            opts.resumeLocalRetried !== true
          ) {
            loadAndPlay(query, {
              autoPlay: opts.autoPlay,
              resumePrepared: true,
              resumeLocalRetried: true,
              accountResume: false,
              manual: opts.manual,
              pid: data.resumeFallback && Number(data.resumeFallback.pid) >= 1 ? Number(data.resumeFallback.pid) : pid,
            })
            return
          }
          st.current = data
          // 启动恢复已经落到真实数据上：不再拿 startupRestore 当「等恢复」的占位。
          startupRestore = null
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
          // 选集菜单 + 分页：新播放的集自动落到所属菜单/页。
          var secIdx = -1
          if (data.section === true && Array.isArray(data.sections)) {
            for (var sgi = 0; sgi < data.sections.length; sgi += 1) {
              var sg = data.sections[sgi]
              if (sg && Array.isArray(sg.episodes) && sg.episodes.some((e) => Number(e.epId) === Number(data.epId))) {
                secIdx = sgi
                break
              }
            }
          }
          if (secIdx >= 0) {
            st.episodeTab = 'sec:' + secIdx
            var secEps = data.sections[secIdx].episodes || []
            var secAt = secEps.findIndex((e) => Number(e.epId) === Number(data.epId))
            st.episodePage = secAt >= 0 ? Math.floor(secAt / EPISODE_PAGE_SIZE) + 1 : 1
          } else if (
            data.season &&
            Array.isArray(data.season.episodes) &&
            data.season.episodes.length > 1 &&
            (!Array.isArray(data.pages) || data.pages.length <= 1)
          ) {
            st.episodeTab = 'collection'
            var collAt = data.season.episodes.findIndex((e) => e.bvid === data.bvid)
            st.episodePage = collAt >= 0 ? Math.floor(collAt / EPISODE_PAGE_SIZE) + 1 : 1
          } else {
            st.episodeTab = 'main'
            st.episodePage = st.pid > 0 ? Math.ceil(st.pid / EPISODE_PAGE_SIZE) : 1
          }
          syncPages()
          // 开启弹幕时，换/载视频自动装载新 cid 的弹幕池。
          if (st.dm && data.cid) startDanmaku(data.cid)
          st.duration = num(data.duration, 0, 0, 1e9)
          st.trial = data.trial === true
          st.fullDuration = num(data.fullDuration, 0, 0, 1e9)
          // 从账号观看进度续播：番剧从 ss/md 入口由宿主选回账号上次看的那一集并带回秒数；
          // 普通视频在启动/专注恢复时带 resume=1，由宿主查账号断点并选回最新那一P + 秒数。
          // 账号明确无观看记录（accountState=none）→ 该视频从头；读取失败 →
          // 上面已回退本机 pid/time。手动选集/点分P/切换画质不带 resume 标记，不会被账号接管。
          if (data.accountResume === true) {
            var accResumeSec = Number(data.resumeTime) || 0
            st.pendingSeek = accResumeSec > 3 && (st.duration <= 0 || accResumeSec < st.duration - 5) ? accResumeSec : null
          } else if (accountResumeLoad && data.resumeVia === 'account' && data.accountState === 'none') {
            st.pendingSeek = null
          }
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
              // 默认轨编码不支持时，挑第一条浏览器支持的清晰度（别落到不支持的 4K HDR）。
              var firstSupported = null
              for (var dqi = 0; dqi < st.hdQualities.length; dqi += 1) {
                if (mseSupports(st.hdQualities[dqi].mimeType, st.hdQualities[dqi].codecs)) {
                  firstSupported = st.hdQualities[dqi]
                  break
                }
              }
              defRaw = firstSupported && isFinite(Number(firstSupported.index))
                ? Number(firstSupported.index)
                : st.hdQualities.length && isFinite(Number(st.hdQualities[0].index))
                  ? Number(st.hdQualities[0].index)
                  : 0
            }
            // 用户上次选过的清晰度（preferredQn）：本视频仍有该档且编码支持 → 沿用，
            // 不再每次重启/换集都回到默认的 1080P。没有这一档就保持上面的默认。
            var prefQn = Number(st.preferredQn) > 0 ? Number(st.preferredQn) : 0
            if (prefQn > 0 && !hdrCapable() && qualityIsHdr({ id: prefQn }, data.supportFormats)) {
              // 当前显示环境不支持 HDR：自动改用同高度的 SDR 档（HDR 真彩 → 4K 超高清），
              // 没有同高度 SDR 就回默认档。preferredQn 保持原值，将来接 HDR 屏仍能用。
              var wantHeight = 0
              for (var hqi = 0; hqi < st.hdQualities.length; hqi += 1) {
                if (Number(st.hdQualities[hqi].id) === prefQn) {
                  wantHeight = Number(st.hdQualities[hqi].height) || 0
                  break
                }
              }
              var sdrPick = null
              for (var sqi = 0; sqi < st.hdQualities.length; sqi += 1) {
                var sq = st.hdQualities[sqi]
                if (
                  wantHeight > 0 &&
                  Number(sq.height) === wantHeight &&
                  !qualityIsHdr(sq, data.supportFormats) &&
                  mseSupports(sq.mimeType, sq.codecs)
                ) {
                  sdrPick = sq
                  break
                }
              }
              if (sdrPick && isFinite(Number(sdrPick.index))) defRaw = Number(sdrPick.index)
              prefQn = 0
            }
            if (prefQn > 0) {
              for (var pqi = 0; pqi < st.hdQualities.length; pqi += 1) {
                var prefTrack = st.hdQualities[pqi]
                if (Number(prefTrack.id) === prefQn && mseSupports(prefTrack.mimeType, prefTrack.codecs)) {
                  defRaw = Number(prefTrack.index)
                  break
                }
              }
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
            // SDR 环境：默认档/兜底档也不能自动落到 HDR 轨（B 站默认档可能就指向 HDR）。
            defRaw = avoidHdrTrack(defRaw, data.supportFormats)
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
            if (data.sectionFallback) setStatus('正片尚未上线，先播放预告 / PV', '')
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
          // 普通视频（非番剧）登录/高清请求也可能只拿到平台预览单文件（如充电专属视频：
          // view.is_upower_preview=true 时 playurl 只给 durl、没有 DASH 分轨）。此时
          // 回退的是单文件而不是「720p」，文案按实际清晰度说，别报错吓人。
          var fallbackSrcQn = Number(data.quality) || 0
          var singleFallbackManually = forcedSingle === true
          if ((wantHd || preferDash) && data.previewOnly === true && !isPgc) {
            var pvHeight = Number(data.height) || 0
            st.hdFallback =
              pvHeight > 0
                ? '充电专属视频只在平台预览范围内，仅提供 ' + formatLabel(pvHeight) + ' 单文件（没有 DASH 分轨）'
                : '平台只提供预览单文件，没有 DASH 分轨'
            st.hdDiag = {
              status: 'single-preview',
              reason: st.hdFallback,
              at: Date.now(),
            }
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
          // 记录当前单文件走的是直连还是相对代理：dsh-app 页面的代理单文件 seekable 恒为空。
          st.srcFallback = st.srcAbs === ''
          // 代理单文件（dsh-app 下 seekable 恒为 0）要续播：不能把位置直接灌给代理源
          //（会被钳到 0 并清空 pendingSeek，表现为重启后从头、甚至继续从头自动播）。
          // 关键一步：先整段缓存成 Blob（被阻塞时后台起播不静默丢弃），再加载本地 Blob
          // 并跳到目标。直连本机 HTTP 页面（http:）保留原生 seekable 续播路径。
          var resumeFallbackNeeded =
            data.hd !== true &&
            isProxySingleFile() &&
            st.pendingSeek !== null &&
            Number(st.pendingSeek) > 0 &&
            canBlobSeek()
          if (resumeFallbackNeeded) {
            var resumeWant = Math.max(0, Number(st.pendingSeek))
            var previewResume = canPreviewFastClip()
            if (!previewResume) resumeWant = Math.min(resumeWant, Number(st.duration) || resumeWant)
            st.pendingSeek = resumeWant
            playingPending = false
            st.playing = false
            if (previewResume) {
              if (video !== null) {
                try {
                  video.pause()
                  // 不能留下旧代理源在后台带声音缓冲/解码；局部窗口就绪后再装新 src。
                  if (!previewClipBusy) {
                    video.removeAttribute('data-shown')
                    video.removeAttribute('data-mse')
                  }
                } catch (e) {
                  /* ignore */
                }
              }
            } else {
              try {
                if (video !== null) video.pause()
              } catch (e) {
                /* ignore */
              }
            }
            if (previewResume) {
              if (previewClip && video !== null && String(video.src || '') === previewClip.url) {
                if (!previewNativeSeek(resumeWant)) requestPreviewClip(resumeWant, autoPlay, true, 'resume')
                else st.pendingSeek = null
              } else if (!previewClipBusy) {
                requestPreviewClip(resumeWant, autoPlay, true, 'resume')
              }
            } else blobResume(resumeWant, autoPlay)
            updateNow()
            syncButtons()
            syncQuality()
            persist()
            return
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
          if (data.sectionFallback) {
            setStatus('正片尚未上线，先播放预告 / PV', '')
            playingPending = false
          } else if (trialNote) {
            // 会员集没有大会员时平台只给试看片段：**必须明确写「试看」**，不能静默当正片播。
            setStatus(trialNote + ' · 已按试看片段播放', '')
            playingPending = false
          } else if (fallbackNote) {
            if (singleFallbackManually) {
              var singlePx = Number(st.current && st.current.height) || 0
              setStatus(singlePx > 0 ? '按单文件播放（' + formatLabel(singlePx) + '）' : '按单文件播放', '')
            } else {
              setStatus(st.hdFallback ? '当前视频：' + st.hdFallback + '，已按单文件播放' : '当前视频按单文件播放', '')
            }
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
          // 代理单文件（番剧试看、普通视频的平台预览、匿名 720p 等）都会在后台预取成 Blob：
          // 用户稍后拖进度就不用现等整段下载；直连页面（已有真实 seekable）不预取，省带宽。
          if (shouldPrefetchBlob(data)) {
            global.setTimeout(function () {
              if (!st.current || st.busy || st.srcRel !== data.src) return
              prefetchBlobSeek()
            }, 1500)
          }
          persist()
        },
        function (error) {
          st.busy = false
          if (opts && opts.resumeFallbackInput && opts.resumeFallbackTried !== true) {
            var fbErr = { autoPlay: opts.autoPlay, resumePrepared: true, resumeFallbackTried: true, manual: opts.manual, accountResume: false }
            loadAndPlay(opts.resumeFallbackInput, fbErr)
            return
          }
          if (accountResumeLoad && opts.resumeLocalRetried !== true) {
            loadAndPlay(query, {
              autoPlay: opts.autoPlay,
              resumePrepared: true,
              resumeLocalRetried: true,
              accountResume: false,
              manual: opts.manual,
              pid: pid,
            })
            return
          }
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

  /** 当前是否处于可逐集切换的番剧正片（多话、非预告/花絮）。 */
  function episodeNavAvailable() {
    if (!st.current || st.current.pgc !== true || st.current.section === true) return false
    var pages = st.current.pages
    if (!Array.isArray(pages) || pages.length <= 1) return false
    var pid = Number(st.pid) || 0
    return pid >= 1 && pid <= pages.length
  }

  /**
   * 上一集 / 下一集：番剧多话时由「上一支 / 下一支」按钮和悬浮胶囊的下一支调用；
   * 非番剧（或单集）返回 false，调用方回落到原来的队列上一支/下一支。
   */
  function stepEpisode(delta) {
    if (!episodeNavAvailable()) return false
    var pages = st.current.pages
    var target = Math.round(Number(st.pid) || 1) + delta
    if (target < 1) {
      setStatus('已是第一集', '')
      return true
    }
    if (target > pages.length) {
      setStatus('已是最后一集', '')
      return true
    }
    playPage(target)
    return true
  }

  function prevNav() {
    if (!stepEpisode(-1)) prev()
  }

  function nextNav() {
    if (!stepEpisode(1)) next()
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
    loadAndPlay(page && page.epId ? 'ep' + page.epId : currentInput(), { pid: want, hd: pageHd, manual: true })
    syncPages()
    persist()
    return true
  }

  function onEnded() {
    if (endHandled) return
    endHandled = true
    // 播完 / 跳过片尾：上报「看完」（B 站约定 played_time = -1）
    reportProgress(true, true)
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
      if (previewClip) {
        // 预览单文件在局部窗口内：原生 loop 已被关掉，不能把片段内 currentTime
        // 设回 0（那只是当前小段的开头）。重新从预览流 0s 取开头附近窗口。
        previewClipAutoPlay = true
        requestPreviewClip(0, true, false, 'loop')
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
    if (previewClip && !previewClipBusy && canPreviewFastClip() && !previewClipWanted) {
      // 预取失败/网络恢复不依赖 timeupdate（暂停/缓冲等待时 timeupdate 不发），由 800ms 看门狗重试；
      // maybePrefetchPreviewNext 自己会检查 4s 暂缓、预算、队列已满/已取到尾。
      var retryDue = Date.now() >= previewBufferRetryAt
      if (retryDue) maybePrefetchPreviewNext()
      // 失败暂缓期间只刷新倒计时，不要每 800ms 尝试重启请求。
      if (retryDue || previewBufferCtrl || previewClipQueue.length) refreshPreviewBufferUi()
    }
    if (previewClip && previewClipBusy) {
      // 等最新目标的小窗落位，别拿上一个窗口的位置判断真实片尾。
      endHandled = false
      return false
    }
    // 缓冲进度层低频刷新：暂停时后台也会继续下载缓冲，不伴随 timeupdate。
    // 只在面板打开时刷新（面板关闭时这条底纹看不见）；打开面板时 openPanel 会主动 updateProgressUi()。
    // renderBuffered 内部还有签名比对，区间没变时不会重建 span。
    if (panel !== null && panel.getAttribute('data-open') === '1') renderBuffered()
    // MSE 直播遥测：每 5s 把播放器内部 diag 写进状态文件（appends/字节/停滞计数），
    // 卡死/不播放时不用猜——直接看是哪条轨、哪个环节没动。
    if (dashPlayer !== null && Date.now() - lastLiveDiag > 5000) {
      lastLiveDiag = Date.now()
      try {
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
          horizon: st.dashHorizon || null,
          skip: skipCtx && skipCtx.cur === st.current ? { introDone: skipCtx.introDone === true, outroDone: skipCtx.outroDone === true } : null,
          io: ioStats,
          dm: {
            fps: dmFps,
            active: dmActive.length,
            rvfc: dmRvfcHas === true,
            rvfcApi: !!(video && typeof video.requestVideoFrameCallback === 'function'),
            rvfcTotal: dmRvfcTotal,
            stepMs: dmStepMs,
            // 排障：弹幕池总数 / 下一个待生成下标 / 平滑时钟相对 currentTime 的偏差。
            // 若 active=0 但 index<total，说明索引卡住；index≈total 且 lagMs 很大，说明时钟跑偏。
            total: dmList ? dmList.length : 0,
            index: dmIndex,
            lagMs: (function () {
              try {
                return Math.round((dmNow() - video.currentTime) * 1000)
              } catch (e) {
                return null
              }
            })(),
          },
          diag: dashPlayer.diag(),
          frames: {
            dropped: droppedNow,
            total: q ? q.totalVideoFrames : null,
            droppedPerSec: droppedPerSec,
          },
          at: Date.now(),
        }
        // 遥测走 persist()（500ms 去抖）：和 timeupdate 的每 5s 进度落盘合并成一次 POST，
        // 不再各自立刻 postState → 播放中状态文件写入次数约减半（之前 5s 内最多两次同步写盘）。
        persist()
      } catch (e) {
        /* ignore */
      }
    }
    if (!st.playing || video === null) return
    // 预览局部窗口的“时长”是整条预览流（约 25 分钟）而不是当前小片段；
    // 窗口尾由 onVideoEnded/continuePreviewClip 接下一窗，不能被看门狗当成整片结束。
    var dur = playbackDisplayDuration()
    var t = videoTime()
    if (previewClip && !previewClip.reachesSourceEnd) {
      reportProgress(false)
      if (t < dur - 1 || previewClip.nextTarget > 0) {
        // 临近窗口尾且还没自然 ended：有些内核暂停后不派发 ended，主动接下一窗。
        // 仅在确实还在播放且离窗口尾不足 0.5s 时触发；暂停恢复不会丢位置。
        if (previewClipNativeRemaining() <= 0.5 && t < dur - 1 && video.ended === true) continuePreviewClip()
        endHandled = false
        return
      }
    }
    if (!(dur > 0)) return
    // 自动跳过片头 / 片尾（每个媒体只自动跳一次；用户手动拖回片头不会反复跳）
    // 播放进度同步到账号（内部有 12s 节流）
    reportProgress(false)
    // 画面卡死（没有当前帧且时间不再前进）→ 轻微前进自愈
    recoverStuckFrame(t)
    if (maybeAutoSkip(t, dur)) return
    if (previewClip && previewClip.reachesSourceEnd) {
      // 最后一个窗口已覆盖整条预览流末尾：窗口内 aa/尾部几毫秒的尾音可能让
      // 电影盒时长略超“预览总时长”。以真实 ended / 片段内已耗尽为准收尾，
      // 不要求逻辑秒数硬达到四舍五入后的总时长。
      if (video.ended === true || previewClipNativeRemaining() <= 0.5) {
        if (!endHandled) onEnded()
      } else if (t < dur - 2) endHandled = false
      return
    }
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
    if (t >= dur - 0.5 && (manual || ended)) {
      if (previewClip && !previewClip.reachesSourceEnd) {
        if (video.ended === true || previewClipNativeRemaining() <= 0.5) continuePreviewClip()
        return
      }
      onEnded()
    }
  }

  /**
   * 播放页实时帧率显示：每秒用 getVideoPlaybackQuality 的 totalVideoFrames 增量算「实际出帧 fps」，
   * 同时显示这一秒新增的丢帧数。卡顿时可以直接看是解码/合成掉帧（fps 掉、丢帧涨）还是
   * 单纯在等数据（fps=0、丢帧不涨）。
   */
  function startFpsMeter() {
    if (fpsTimer !== null || typeof global.setInterval !== 'function') return
    fpsTimer = global.setInterval(function () {
      if (fpsEl === null || video === null) return
      var q = null
      try {
        q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null
      } catch (e) {
        q = null
      }
      if (!q) {
        fpsEl.textContent = ''
        return
      }
      var frames = Number(q.totalVideoFrames) || 0
      var dropped = Number(q.droppedVideoFrames) || 0
      var now = Date.now()
      if (fpsLast && now > fpsLast.at) {
        var fps = Math.round(((frames - fpsLast.frames) * 1000) / (now - fpsLast.at))
        var drop = Math.max(0, Math.round(dropped - fpsLast.drop))
        fpsEl.textContent = (fps > 0 ? fps + 'fps' : '暂停') + (drop > 0 ? ' · 丢' + drop : '')
      }
      fpsLast = { frames: frames, drop: dropped, at: now }
    }, 1000)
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
    // 续播的片段还在缓存（video 还没拿到可播的源）：点播放只是把起播意图打开，
    // 等 Blob 就绪后自动从恢复位置播放；直接 tryPlay 空 video 会被 NotSupportedError 吞掉。
    if (blobSeekAutoPlay !== null && (!video || !video.src || video.readyState === 0) && !st.playing) {
      blobSeekAutoPlay = true
      setStatus('片段缓存完成后，会从上次的播放位置自动开播…', '')
      syncButtons()
      persist()
      return
    }
    if (st.playing) {
      // 当前窗已播到尾、正在等本地下一窗时，按暂停应取消自动接窗，而不是只 pause 已 ended 的旧元素。
      previewContinueWaiting = false
      try {
        video.pause()
      } catch (e) {
        /* ignore */
      }
      st.playing = false
      syncButtons()
    } else {
      showLayer()
      if (previewContinueWaiting && previewClipQueue[0]) {
        previewContinueWaiting = false
        tryPlay(!st.muted)
        continuePreviewClip()
      } else {
        tryPlay(!st.muted)
        if (video !== null && video.ended === true && previewClip && previewClip.nextTarget > 0 && !previewClipBusy) continuePreviewClip()
      }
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
        reloadQueueIfSourceMismatch()
      },
      function () {
        st.authBusy = false
        st.authReady = true
        renderAccount()
        applyDefaultSource()
        reloadQueueIfSourceMismatch()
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
      if (st.account.vip) {
        var vipEl = el('span', 'dsbili-account-vip', st.account.vipLabel || '大会员')
        var due = Number(st.account.vipDueDate) || 0
        if (due > 0) {
          try {
            vipEl.setAttribute('title', '大会员有效期至 ' + new Date(due).toLocaleDateString('zh-CN'))
          } catch (e) {
            /* ignore */
          }
        }
        row.appendChild(vipEl)
      }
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
      updateStatusEl.textContent = '当前版本 v' + str(cfg.version) + '（点「检查更新」看有没有新版）'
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
        settle({ ok: false, error: '检查更新失败：' + (error && error.message ? error.message : error), current: str(cfg.version) })
      },
    )
  }

  // ────────────────────────────── 队列 ──────────────────────────────

  /** 切换来源/筛选时先清空旧列表，避免「选中番剧却还显示热门」的错配。 */
  function clearViewQueue() {
    st.queue = []
    st.index = -1
    renderList()
  }

  /** 列表请求序号：切换来源后旧请求晚到也不能覆盖新列表（“选番剧却显示推荐”的竞态）。 */
  var queueReqSeq = 0
  /** 当前列表实际对应的来源（启动时用于发现「来源已恢复但列表还是旧来源」）。 */
  var queueSource = ''

  /** 启动竞态兜底：状态恢复出的来源与列表实际来源不一致时重新拉一次。 */
  function reloadQueueIfSourceMismatch() {
    if (!st.authReady) return
    if (queueSource !== st.source) {
      clearViewQueue()
      loadQueue()
    }
  }

  function loadQueue() {
    if (st.source === 'pgc') return loadPgcQueue()
    if (!ROUTES.queue) return Promise.resolve()
    var seq = ++queueReqSeq
    st.queueBusy = true
    queueSource = st.source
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
        if (seq !== queueReqSeq) return // 旧来源的晚到响应：丢弃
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
        if (seq !== queueReqSeq) return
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
    var seq = ++queueReqSeq
    st.queueBusy = true
    queueSource = 'pgc'
    // 旧列表不是番剧（例如刚从热门切过来）时立刻清空，别让用户以为番剧列表就是热门。
    if (st.queue.length && !(st.queue[0] && st.queue[0].kind === 'pgc')) clearViewQueue()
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
        if (seq !== queueReqSeq) return
        st.queueBusy = false
        if (!data || data.ok !== true) {
          clearViewQueue()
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
        if (seq !== queueReqSeq) return
        st.queueBusy = false
        clearViewQueue()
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

  /** 应用面板位置（标题栏拖动后会记住，重启恢复）。size 可选，缩放时避免强制 layout 读取。 */
  function applyPanelPos(pos, size) {
    if (panel === null || !isObj(pos)) return
    var left = num(pos.left, NaN, -100000, 100000)
    var top = num(pos.top, NaN, -100000, 100000)
    if (left !== left || top !== top) return
    // 夹进当前视口，避免换了窗口尺寸/分辨率后面板跑到屏幕外或右侧被裁。
    var w = size && size.w > 0 ? Number(size.w) : panel.offsetWidth || 300
    var h = size && size.h > 0 ? Number(size.h) : panel.offsetHeight || 320
    var maxLeft = Math.max(0, (global.innerWidth || 0) - w - 8)
    var maxTop = Math.max(0, (global.innerHeight || 0) - Math.min(h, 120))
    // 不要贴到窗口最顶：DSH 桌面壳自带标题栏/工具条，贴顶时上半截会被宿主接走，
    // 表现为「标题栏上半部分拖不动、往下一点才能拖」。
    var minTop = Math.min(36, maxTop)
    left = Math.max(0, Math.min(maxLeft, left))
    top = Math.max(minTop, Math.min(maxTop, top))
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
    // 专注冷启动（还没加载视频，st.current === null）：续播信息暂存在 focusColdPending，
    // 落盘时必须保留它们，否则会把上次的 epId / bvid / time 覆盖成空。
    var cold = st.current === null && st.focusColdPending ? st.focusColdPending : null
    // 还在等启动恢复（等 auth 就绪 / 60ms 防抖 / 专注冷启动）：这时 st.current 可能还是 null、
    // video 也是空的，落盘不能因此把 state 里已有的 epId/时间覆盖成空/0。
    var pending = st.current === null ? cold || startupRestore : null
    var base = stateBodyRaw(pending ? Number(pending.time) || 0 : 0)
    if (pending) {
      base.pgc = pending.pgc === true
      base.epId = Number(pending.epId) || 0
      base.seasonId = Number(pending.seasonId) || 0
      base.bvid = pending.bvid || ''
      base.epLabel = pending.epLabel || ''
      base.title = pending.title || ''
      base.time = Math.round((Number(pending.time) || 0) * 10) / 10
      base.playing = pending.playing === true || st.playing === true
    }
    return base
  }

  function stateBodyRaw(savedTime) {
    var time = Number(savedTime) || 0
    // 代理单文件续播排队中（要等 Blob 缓存完才跳到目标位置）：这段等待期间以 pendingSeek
    // 为准，不能让旧的/为 0 的 currentTime 把已保存的进度覆盖掉。
    var waitingBlobResume = blobSeekAutoPlay !== null && st.pendingSeek !== null && Number(st.pendingSeek) > 0
    if (waitingBlobResume) time = Number(st.pendingSeek)
    // 预览局部片段/待取窗口在途：用逻辑绝对秒和待跳转目标，不能把片段内 0s 落盘。
    var waitingPreviewClip = previewClipWanted !== null || previewClipAutoPlay !== null
    if (waitingPreviewClip && (previewClipAutoPlay !== null || previewClipWanted !== null)) {
      time = previewClipWanted ? Number(previewClipWanted.target) || 0 : time
    }
    if (previewClip && !waitingPreviewClip) {
      time = videoTime()
      if (time > 1) resumeTimeHint = null
    } else if (video !== null && !waitingPreviewClip) {
      try {
        if (!waitingBlobResume && isFinite(video.currentTime) && video.currentTime > 0) {
          time = video.currentTime
          // seek 已经真实落地（或用户已自己播放/拖动到别的位置）：兜底目标不再需要。
          if (time > 1) resumeTimeHint = null
        }
      } catch (e) {
        /* ignore */
      }
    }
    // 续播目标还没真正落到 video 上（例如 MSE 还没 ready）时 currentTime 仍是 0：
    // 落盘用待跳转的目标秒数，别在这段窗口把已有进度写成 0。
    if (time <= 0 && st.pendingSeek !== null && Number(st.pendingSeek) > 0) time = Number(st.pendingSeek)
    // MSE ready 时已把 pendingSeek 交给 dashPlayer.seek(target)（并清掉 pendingSeek）；
    // 在 seek 真正落地前 currentTime 可能仍是 0，这时用刚交给播放器的恢复目标兜底，
    // 防止 ready/首帧时的 persist 把账号恢复到的进度覆盖成 0。
    else if (time <= 0 && Number(st.resumeTarget) > 2) time = Number(st.resumeTarget)
    // 异步 seek 还在路上（ready/首帧 persist 时 currentTime=0，pendingSeek 也已交给 MSE）：
    // 用最近一次交给播放器的目标兜底。
    else if (time <= 0 && Number(resumeTimeHint) > 2) time = Number(resumeTimeHint)
    // 同理：恢复途中还没真正开播，保留上次的起播意图（blobSeekAutoPlay）。
    var playingNow = st.playing === true
    if (blobSeekAutoPlay !== null) playingNow = blobSeekAutoPlay === true
    if (previewClipAutoPlay !== null) playingNow = previewClipAutoPlay === true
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
      // 清屏期间 st.surface/veil 被临时置 0；落盘仍然写用户原值（取消清屏后要还原）
      surface: st.clear && st.clearSaved ? st.clearSaved.surface : st.surface,
      veil: st.clear && st.clearSaved ? st.clearSaved.veil : st.veil,
      veilLight: st.clear && st.clearSaved ? st.clearSaved.veilLight : st.veilLight,
      fit: st.fit,
      preserveBg: st.preserveBg,
      rate: st.rate,
      skipIntro: st.skipIntro === true,
      skipAd: st.skipAd !== false,
      skipRec: st.skipRec !== false,
      customIntro: st.customIntro === true,
      customOutro: st.customOutro === true,
      skipIntroSec: st.skipIntroSec,
      skipOutroSec: st.skipOutroSec,
      report: st.report || null,
      launcher: st.launcher || null,
      panelPos: st.panelPos || null,
      panelSize: st.panelSize || null,
      episodeOpen: st.episodeOpen !== false,
      navCollapsed: st.navCollapsed === true,
      tab: st.tab,
      resume: st.resume,
      // 下载保存目录（面板里设过的自定义目录，下次启动继续用，不再弹「另存为」）。
      downloadDir: st.downloadDir || '',
      // 是否每次下载都询问保存位置（复选框状态）。
      downloadAsk: st.downloadAsk === true,
      // 高清开关与清晰度选择要跨重启记住（登录态下才生效）。
      hd: st.hd === true,
      hdQuality: st.hdQuality,
      preferredQn: st.preferredQn || 0,
      // MSE 诊断（排障用：最近状态 + 回退原因）。
      hdDiag: st.hdDiag || null,
      bvid: st.current && st.current.bvid ? st.current.bvid : '',
      // 番剧没有 bvid：续播必须按 epId 记（另一套键，不破坏 BV 续播）。
      pgc: st.current ? st.current.pgc === true : false,
      epId: st.current && st.current.epId ? st.current.epId : 0,
      seasonId: st.current && st.current.seasonId ? st.current.seasonId : 0,
      epLabel: st.current && st.current.epLabel ? st.current.epLabel : '',
      trial: st.trial === true,
      fullDuration: st.fullDuration || 0,
      title: st.current && st.current.title ? st.current.title : '',
      playing: playingNow,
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
        logicalDur: previewClip ? previewLogicalDuration() : undefined,
        logicalCur: previewClip ? videoTime() : undefined,
        preview: { stage: previewDiag.stage, error: previewDiag.error, fallback: previewDiag.fallback, clip: previewClip ? { off: previewClip.offsetSec, dur: previewClip.nativeDuration, source: previewClip.sourceDuration, nativeDur: isFinite(video && video.duration) ? video.duration : null } : null, busy: previewClipBusy, wanted: previewClipWanted ? previewClipWanted.target : null, pendingLogical: previewPendingLogical, sourceDur: previewSourceDuration },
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
        // 总开关：兼容上一版拆开的 skipOutro（任一为真即算开）
        st.skipIntro = s.skipIntro === true || s.skipOutro === true
        // 可选附加项（默认开）：跳过片头前的广告/前情、跳过片尾后的预告/推荐
        st.skipAd = typeof s.skipAd === 'boolean' ? s.skipAd : true
        st.skipRec = typeof s.skipRec === 'boolean' ? s.skipRec : true
        st.customIntro = s.customIntro === true
        st.customOutro = s.customOutro === true
        st.skipIntroSec = Math.round(num(s.skipIntroSec, st.skipIntroSec, 0, 3600))
        st.skipOutroSec = Math.round(num(s.skipOutroSec, st.skipOutroSec, 0, 3600))
        st.resume = s.resume !== false
        // 下载保存目录：记住用户设过的路径，下载时直接落盘（不再弹「另存为」）。
        st.downloadDir = typeof s.downloadDir === 'string' ? s.downloadDir.trim() : ''
        // 「每次询问」默认开（旧行为）；设过目录的老状态里没有这个键 → 若已有目录，视为不再询问。
        st.downloadAsk = typeof s.downloadAsk === 'boolean' ? s.downloadAsk : st.downloadDir === ''
        // 高清偏好恢复。
        st.hd = s.hd === true
        st.hdQuality = num(s.hdQuality, st.hdQuality, 1, 999)
        st.preferredQn = Number(s.preferredQn) > 0 ? Math.floor(Number(s.preferredQn)) : 0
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
        if (s.panelSize) applyPanelSize(s.panelSize)
        if (typeof s.episodeOpen === 'boolean') st.episodeOpen = s.episodeOpen
        st.navCollapsed = s.navCollapsed === true
        applyNavCollapsed()
        applyEpisodeOpen()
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
        // 启动竞态：refreshAuth 可能在状态恢复前先按默认来源拉了一次列表；
        // 恢复出的 source/pgcMode 与列表实际来源不一致时，等登录态就绪后重新拉，
        // 避免「选中的是番剧/电影，列表还是首页推荐」。
        if (st.authReady) reloadQueueIfSourceMismatch()
        else global.setTimeout(reloadQueueIfSourceMismatch, 250)
        // 启动续播：只要记过视频就恢复它（含「暂停时退出」的情况）——上次在播就自动播，
        // 上次是暂停的就加载回原位但保持暂停，避免重启后视频丢失、点播放变成从列表重选。
        // 例外：上次开着专注（focusOff）退出 → 冷启动时**整个视频播放部分不加载**：
        // 不请求 /play、不建 MSE 播放器、不拉弹幕。只记住待恢复的信息，
        // 等用户关掉专注（点「恢复显示」）时才 loadAndPlay（见 toggleFocus）。
        if (st.resume && (s.bvid || s.epId)) {
          var resumeBaseInput = s.epId && Number(s.epId) > 0 ? 'ep' + s.epId : s.bvid
          // 启动续播不能只认本地记下的那一集：用户在手机/网页上继续看（可能已经换到更后面的
          // 集与秒数）时账号进度才是最新的。登录且记得番剧季号时改走整季入口 ss<seasonId>，
          // 宿主 /play?ss= 会重拉账号最新 user_status.progress，选回账号最后看的集并带回
          // resumeTime；本地 ep/time 只在未登录、没有季号或读不到账号进度时作回落。
          var resumeSeason = s.pgc === true && Number(s.seasonId) > 0 ? Number(s.seasonId) : 0
          var resumeInputFor = function () {
            if (resumeSeason > 0 && st.loggedIn === true) return 'ss' + resumeSeason
            return resumeBaseInput
          }
          var resumeInput = resumeInputFor()
          st.pendingSeek = num(s.time, 0, 0, 1e9)
          var wasPlaying = s.playing === true && !st.focusOff
          // 防抖/等登录态期间如果用户已手动点了别的视频/选集，旧恢复必须让位（见 loadIntentSeq）。
          var resumeSeq = loadIntentSeq
          startupRestore = {
            input: resumeBaseInput,
            time: num(s.time, 0, 0, 1e9),
            bvid: s.bvid || '',
            epId: Number(s.epId) || 0,
            seasonId: Number(s.seasonId) || 0,
            pgc: s.pgc === true,
            epLabel: s.epLabel || '',
            title: s.title || '',
            playing: s.playing === true,
          }
          // 启动续播必须等登录态就绪(st.authReady 由 refreshAuth 置位,auth 路由缺失/
          // 失败也会置位,不会卡死):登录用户要走 DASH 才可 seek,否则续播位置会被
          // 不可 seek 的单文件钳回 0——正是「重启从头」的根因。原来的固定 60ms 早于
          // auth 响应,竞态下每次重启都踩中。
          var resumeWhenAuthReady = function () {
            if (loadIntentSeq !== resumeSeq) {
              startupRestore = null
              return
            }
            if (!st.authReady) {
              global.setTimeout(resumeWhenAuthReady, 80)
              return
            }
            global.setTimeout(function () {
              if (loadIntentSeq !== resumeSeq) {
                startupRestore = null
                return
              }
              var resumeUrl = resumeInputFor()
              loadAndPlay(resumeUrl, {
                autoPlay: wasPlaying,
                resumePrepared: true,
                // 番剧的账号续播由宿主在 ss/md 入口内部完成；只有登录后的普通视频 BV
                // 需要带此标记（未登录不查询账号，直接按本机记录恢复）。
                accountResume: resumeSeason === 0 && s.pgc !== true && st.loggedIn === true,
                resumeFallbackInput: resumeUrl === resumeBaseInput ? '' : resumeBaseInput,
                pid: Math.max(1, Math.floor(Number(s.pid) || 1)),
              })
            }, 60)
          }
          if (st.focusOff) {
            st.focusColdPending = {
              input: resumeBaseInput,
              time: num(s.time, 0, 0, 1e9),
              bvid: s.bvid || '',
              epId: Number(s.epId) || 0,
              seasonId: Number(s.seasonId) || 0,
              pgc: s.pgc === true,
              pid: Math.max(1, Math.floor(Number(s.pid) || 1)),
              epLabel: s.epLabel || '',
              title: s.title || '',
            }
            startupRestore = null
          } else {
            resumeWhenAuthReady()
          }
        }
        if (st.focusOff) setStatus('专注模式保持中（上次退出时开启）。视频播放部分未加载，点「恢复显示」后才开始加载。', '')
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

  /** 平台明确标注的充电专属预览：只标预览，不冒充已解锁正片。 */
  function isChargingPreview(cur) {
    return !!(cur && cur.pgc !== true && (cur.previewOnly === true || cur.chargingExclusive === true))
  }
  function chargingPreviewText(cur) {
    return cur && cur.pgc !== true && cur.chargingExclusive === true && cur.previewOnly !== true
      ? '充电专属'
      : '充电专属 · 仅预览'
  }
  function syncChargingBadge() {
    var cur = st.current
    var on = isChargingPreview(cur)
    if (nowLabelEl !== null) {
      // 保留原来的播放状态文案；充电标志用旁边独立的徽标表示，不能重复读两遍。
      nowLabelEl.textContent = cur ? (st.playing ? '正在播放' : '已暂停') : '未播放'
      nowLabelEl.setAttribute('data-on', cur ? '1' : '0')
    }
    var badge = chargingBadgeEl
    if (badge !== null) {
      badge.textContent = on ? chargingPreviewText(cur) : ''
      if (on) {
        badge.removeAttribute('hidden')
        badge.setAttribute('data-kind', cur.previewOnly === true ? 'charging-preview' : 'charging-exclusive')
      } else {
        badge.removeAttribute('data-kind')
        badge.setAttribute('hidden', '')
      }
      badge.setAttribute('aria-label', on ? chargingPreviewText(cur) + '标识' : '充电专属视频预览标志')
      badge.setAttribute('title', on ? (cur.previewOnly === true ? '平台只提供预览单文件；这是充电专属预览，未解锁正片。' : '平台标注的充电专属视频。') : '')
    }
  }
  function updateNow() {
    syncChargingBadge()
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
          clearViewQueue()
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
          clearViewQueue()
          syncButtons()
          loadQueue()
          persist()
        })
        catRow.appendChild(btn)
      })(cats[ci])
    }
    pgcBar.appendChild(catRow)

    var ctrl = el('div', 'dsbili-btnrow')
    ctrl.setAttribute('data-pgc-controls', '1')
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
        clearViewQueue()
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
    syncChargingBadge()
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
    if (rateRange !== null) rateRange.value = String(st.rate)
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
    var epNavNow = episodeNavAvailable()
    if (prevBtn !== null) {
      prevBtn.disabled = st.busy
      prevBtn.textContent = epNavNow ? '⏮ 上一集' : '⏮ 上一支'
      prevBtn.setAttribute('title', epNavNow ? '上一集' : '上一支')
    }
    if (nextBtn !== null) {
      nextBtn.disabled = st.busy
      nextBtn.textContent = epNavNow ? '⏭ 下一集' : '⏭ 下一支'
      nextBtn.setAttribute('title', epNavNow ? '下一集' : '下一支')
    }
    if (miniNextBtn !== null) miniNextBtn.setAttribute('title', epNavNow ? '下一集' : '下一支')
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
    if (srcDanceUpSortWrap !== null) {
      if (st.source === 'danceup') srcDanceUpSortWrap.removeAttribute('hidden')
      else srcDanceUpSortWrap.setAttribute('hidden', '')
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
    updateMiniPlayer()
  }

  function syncControls() {
    syncButtons()
    // 恢复状态后把「跳过片头片尾」的控件也同步回真实值（否则重启后勾选框看起来没保存）
    if (skipToggle !== null) skipToggle.checked = st.skipIntro === true
    if (skipAdToggle !== null) skipAdToggle.checked = st.skipAd !== false
    if (skipRecToggle !== null) skipRecToggle.checked = st.skipRec !== false
    if (skipCustomIntroToggle !== null) skipCustomIntroToggle.checked = st.customIntro === true
    if (skipCustomOutroToggle !== null) skipCustomOutroToggle.checked = st.customOutro === true
    if (skipIntroInput !== null) skipIntroInput.value = String(Math.round(Number(st.skipIntroSec) || 0))
    if (skipOutroInput !== null) skipOutroInput.value = String(Math.round(Number(st.skipOutroSec) || 0))
    if (carouselBtn !== null) carouselBtn.setAttribute('aria-pressed', st.carousel ? 'true' : 'false')
    if (video !== null) video.loop = !previewClip && !st.carousel && st.loop === true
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
        var coverSrc = String((item && (item.cover || item.pic)) || '').replace(/^http:\/\//i, 'https://')
        var hasCover = isPgc || !!coverSrc
        var row = el('div', hasCover ? (isPgc ? 'dsbili-item dsbili-item-pgc' : 'dsbili-item dsbili-item-cover-item') : 'dsbili-item')
        row.setAttribute('data-index', String(idx))
        if (isPgc) row.setAttribute('data-kind', 'pgc')
        if (idx === st.index) row.setAttribute('data-active', '1')
        var indexEl = el('span', 'dsbili-item-index', String(idx + 1))
        row.appendChild(indexEl)
        if (hasCover) {
          var cover = el('img', 'dsbili-item-cover')
          cover.alt = ''
          cover.setAttribute('loading', 'lazy')
          cover.setAttribute('referrerpolicy', 'no-referrer')
          if (coverSrc) cover.src = coverSrc
          else cover.style.display = 'none'
          // B站封面 http 混合内容/防盗链失败时不要留破图标，退回纯文字行。
          cover.onerror = function () {
            this.style.display = 'none'
          }
          row.appendChild(cover)
        }
        if (hasCover) {
          var bodyEl = el('div', 'dsbili-item-body')
          bodyEl.appendChild(el('span', 'dsbili-item-title', item.title || item.bvid || 'ss' + item.seasonId))
          var subParts = []
          if (isPgc) {
            if (item.subtitle) subParts.push(item.subtitle)
            if (item.updateText && item.updateText !== item.subtitle) subParts.push(item.updateText)
            if (item.orderText) subParts.push(item.orderText)
          } else {
            if (item.owner) subParts.push(item.owner)
            if (Number(item.duration) > 0) subParts.push(formatTime(item.duration))
            if (item.tname) subParts.push(item.tname)
            if (item.bvid) subParts.push(item.bvid)
          }
          if (subParts.length) bodyEl.appendChild(el('span', 'dsbili-item-sub', subParts.join(' · ')))
          if (isPgc && item.badge) bodyEl.appendChild(el('span', 'dsbili-item-badge', item.badge))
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
    // 看门狗只在面板打开时刷缓冲层；刚打开时这里补一次当前进度/缓冲条
    updateProgressUi()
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
    if (st.clear) {
      // 清屏：临时把「界面不透明度」「蒙版浓度」置 0（关闭这两个效果），先存下原值。
      if (!st.clearSaved) {
        st.clearSaved = { surface: st.surface, veil: st.veil, veilLight: st.veilLight }
      }
      html.setAttribute('data-dsbili-clear', 'on')
      st.surface = 0
      st.veil = 0
      st.veilLight = 0
      syncSurfaceUi()
      if (st.started) applySurface(true)
      applyVeil()
    } else {
      html.removeAttribute('data-dsbili-clear')
      if (st.clearSaved) {
        // 取消清屏：还原清屏前的不透明度/蒙版浓度
        st.surface = clamp01(st.clearSaved.surface)
        st.veil = clamp01(st.clearSaved.veil)
        st.veilLight = clamp01(st.clearSaved.veilLight)
        st.clearSaved = null
        syncSurfaceUi()
        if (st.started) applySurface(true)
        applyVeil()
      }
    }
  }

  /** 把 st.surface / st.veil 同步到设置页的滑块与数值（清屏置 0 / 还原时都走这里）。 */
  function syncSurfaceUi() {
    if (surfaceRange !== null) {
      surfaceRange.value = String(Math.round(st.surface * 100))
      surfaceRange.disabled = st.clear === true
    }
    if (surfaceVal !== null) surfaceVal.textContent = Math.round(st.surface * 100) + '%'
    if (veilRange !== null) {
      veilRange.value = String(Math.round(st.veil * 100))
      veilRange.disabled = st.clear === true
    }
    if (veilVal !== null) veilVal.textContent = Math.round(st.veil * 100) + '%'
  }

  /** 专注切换（隐藏/恢复视频画面）。面板按钮与悬浮胶囊的「专」共用。 */
  function toggleFocus() {
    st.focusOff = !st.focusOff
    if (st.focusOff) {
      hideLayer()
      setStatus('已隐藏视频（专注），点“恢复显示”回来', '')
    } else {
      showLayer()
      var cold = st.focusColdPending
      st.focusColdPending = null
      if (st.current !== null) {
        tryPlay(!st.muted)
        setStatus('已恢复显示', 'ok')
      } else if (cold) {
        // 专注冷启动后关闭专注：这时才开始解析/加载视频（回到上次保存的集与位置）
        if (Number(cold.time) > 0) st.pendingSeek = Number(cold.time)
        setStatus('正在恢复视频…', '')
        // 与普通启动一致：登录状态下从整季入口拿账号最新看的那一集；本地集号作回落。
        var coldInput = cold.input
        if (cold.pgc === true && Number(cold.seasonId) > 0 && st.loggedIn === true) {
          coldInput = 'ss' + Number(cold.seasonId)
        }
        loadAndPlay(coldInput, {
          autoPlay: true,
          resumePrepared: true,
          // 登录后的普通视频专注冷启动关闭专注后也恢复账号断点；番剧仍走 ss 季入口。
          accountResume: cold.pgc !== true && st.loggedIn === true,
          resumeFallbackInput: coldInput === cold.input ? '' : cold.input,
          pid: Math.max(1, Math.floor(Number(cold.pid) || 1)),
        })
      } else {
        setStatus('已恢复显示', 'ok')
      }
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
    if (video !== null) video.loop = !previewClip && !st.carousel && st.loop === true
    if (!st.loop) seekPlayPending = false
    setStatus(st.loop ? '单曲循环：开启（放完从头再播）' : '单曲循环：关闭', '')
    syncButtons()
    persist()
  }

  /** 列表连播开关：放完当前视频自动播列表下一支。与「单曲循环」互斥。 */
  function toggleCarousel() {
    st.carousel = !st.carousel
    if (st.carousel) st.loop = false // 互斥：开列表连播就关单曲循环
    if (video !== null) video.loop = !previewClip && !st.carousel && st.loop === true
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
  /** 选集折叠区开/关（播放页）。 */
  function applyEpisodeOpen() {
    if (episodeBox !== null) episodeBox.setAttribute('data-open', st.episodeOpen === false ? '0' : '1')
  }

  /** 应用左侧导航的展开/收起状态（收起后只显示图标）。 */
  function applyNavCollapsed() {
    if (navEl === null) return
    var collapsed = st.navCollapsed === true
    navEl.setAttribute('data-collapsed', collapsed ? '1' : '0')
    if (navToggleEl !== null) {
      navToggleEl.textContent = collapsed ? '»' : '«'
      navToggleEl.setAttribute('title', collapsed ? '展开侧边栏' : '收起侧边栏')
      navToggleEl.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
      navToggleEl.setAttribute('aria-label', collapsed ? '展开侧边栏' : '收起侧边栏')
    }
  }

  /** 点击侧栏底部按钮：在「图标+文字」和「仅图标」之间切换并记住。 */
  function toggleNavCollapsed() {
    st.navCollapsed = st.navCollapsed !== true
    applyNavCollapsed()
    persist()
  }

  /** 横向滚动容器：鼠标悬停时把滚轮（deltaY/deltaX）转为左右滚动。 */
  function bindHorizontalWheel(node) {
    if (!node || typeof node.addEventListener !== 'function') return
    node.addEventListener(
      'wheel',
      function (ev) {
        if (!ev || node.scrollWidth <= node.clientWidth + 1) return
        var delta = Number(ev.deltaY) || Number(ev.deltaX) || 0
        if (!delta) return
        var max = node.scrollWidth - node.clientWidth
        var next = Math.max(0, Math.min(max, node.scrollLeft + delta))
        if (next === node.scrollLeft) return
        if (ev.preventDefault) ev.preventDefault()
        node.scrollLeft = next
      },
      { passive: false },
    )
  }

  function syncPages() {
    if (pageWrap === null) return
    var pages = st.current && Array.isArray(st.current.pages) && st.current.pages.length ? st.current.pages : []
    var sections = st.current && Array.isArray(st.current.sections) ? st.current.sections : []
    var isPgc = !!(st.current && st.current.pgc === true)
    var curEpId = st.current ? Number(st.current.epId) || 0 : 0
    var season = st.current && st.current.season && typeof st.current.season === 'object' ? st.current.season : null
    var seasonEps = season && Array.isArray(season.episodes) ? season.episodes.filter((e) => e && e.bvid) : []
    var hasSections = sections.some((g) => g && Array.isArray(g.episodes) && g.episodes.length > 0)
    var hasCollection = seasonEps.length > 1

    // 下拉分组：正片（官方篇章）/ PV·花絮（官方 section）/ 合集。
    // 没有篇章数据的普通番剧仍是一个「正片」选项，行为与旧横向标签一致。
    var arcs = isPgc && st.current && Array.isArray(st.current.arcs) ? st.current.arcs : []
    var tabs = []
    if (pages.length > 0) {
      var arcTabs = []
      for (var ai = 0; ai < arcs.length; ai += 1) {
        var arc = arcs[ai]
        var arcStart = Math.max(1, Math.floor(Number(arc && arc.start) || 0))
        var arcEnd = Math.min(pages.length, Math.floor(Number(arc && arc.end) || 0))
        if (!(arcEnd >= arcStart)) continue
        arcTabs.push({
          key: 'arc:' + ai,
          group: '正片',
          kind: 'page',
          label: String((arc && (arc.label || arc.title)) || '').trim() || '篇章 ' + arcStart + '-' + arcEnd,
          items: pages.slice(arcStart - 1, arcEnd),
          offset: arcStart - 1,
        })
      }
      // 只有当篇章从第 1 话到最后 1 话连续、完整覆盖正片时才采用；否则退回单个主列表。
      var arcsCovered = arcTabs.length > 0 && arcTabs[0].offset === 0
      var arcNext = 1
      for (var aci = 0; arcsCovered && aci < arcTabs.length; aci += 1) {
        if (arcTabs[aci].offset + 1 !== arcNext) arcsCovered = false
        arcNext = arcTabs[aci].offset + arcTabs[aci].items.length + 1
      }
      if (arcNext - 1 !== pages.length) arcsCovered = false
      if (arcsCovered) {
        tabs = tabs.concat(arcTabs)
      } else {
        tabs.push({
          key: 'main',
          group: isPgc ? '正片' : '分P',
          label: isPgc ? '正片 · 共' + pages.length + '话' : '分P · 共' + pages.length + 'P',
          kind: 'page',
          items: pages,
          offset: 0,
        })
      }
    }
    for (var gi = 0; gi < sections.length; gi += 1) {
      var group = sections[gi]
      if (!group || !Array.isArray(group.episodes) || !group.episodes.length) continue
      var rawGroupTitle = group.title || '预告'
      var groupTitle = /^(其他|花絮|PV|预告|预告片)$/.test(rawGroupTitle) ? '预告/花絮' : rawGroupTitle
      tabs.push({
        key: 'sec:' + gi,
        group: 'PV / 花絮',
        label: groupTitle + ' · ' + group.episodes.length,
        kind: 'section',
        items: group.episodes,
        sectionTitle: groupTitle,
      })
    }
    if (hasCollection) {
      tabs.push({
        key: 'collection',
        group: '合集',
        label: '合集 · ' + seasonEps.length,
        kind: 'collection',
        items: seasonEps,
        seasonTitle: season.title || '播放列表',
      })
    }

    var TAB_BY_KEY = {}
    for (var ti = 0; ti < tabs.length; ti += 1) TAB_BY_KEY[tabs[ti].key] = tabs[ti]

    if (!tabs.length) {
      episodeBox.setAttribute('hidden', '')
      sectionWrap.setAttribute('hidden', '')
      episodePagerEl.setAttribute('hidden', '')
      return
    }
    // 单个正片且没有任何预告/合集：保持旧行为，不显示选集框。
    if (tabs.length === 1 && tabs[0].kind === 'page' && pages.length <= 1 && !hasSections && !hasCollection) {
      episodeBox.setAttribute('hidden', '')
      return
    }
    episodeBox.removeAttribute('hidden')
    episodeBox.setAttribute('data-fill', tabs.length > 1 || tabs[0].items.length > 1 ? '1' : '0')
    sectionWrap.removeAttribute('hidden')

    function currentIndexIn(tab) {
      if (!tab) return -1
      if (tab.kind === 'page') {
        var local = (Number(st.pid) || 1) - 1 - (Number(tab.offset) || 0)
        return local >= 0 && local < tab.items.length ? local : -1
      }
      if (tab.kind === 'section') {
        if (!(curEpId > 0)) return -1
        return tab.items.findIndex((e) => e && e.external !== true && Number(e.epId) === curEpId)
      }
      if (tab.kind === 'collection') {
        return tab.items.findIndex((e) => st.current && e.bvid === st.current.bvid)
      }
      return -1
    }
    function pageForTab(tab) {
      var idx = currentIndexIn(tab)
      return idx >= 0 ? Math.floor(idx / EPISODE_PAGE_SIZE) + 1 : 1
    }

    var activeTab = TAB_BY_KEY[st.episodeTab] || null
    if (!activeTab && curEpId) {
      for (var ci = 0; ci < tabs.length; ci += 1) {
        if (tabs[ci].kind === 'section' && currentIndexIn(tabs[ci]) >= 0) {
          activeTab = tabs[ci]
          break
        }
      }
    }
    // 正片按篇章拆分后，'main' 不再是有效 key：按当前 pid 落在哪个篇章来自动选中。
    if (!activeTab && isPgc && arcs.length && Number(st.pid) > 0) {
      for (var aci2 = 0; aci2 < tabs.length; aci2 += 1) {
        var at = tabs[aci2]
        if (at.kind === 'page' && at.offset !== undefined && st.pid > at.offset && st.pid <= at.offset + at.items.length) {
          activeTab = at
          break
        }
      }
    }
    if (!activeTab) activeTab = tabs[0]
    if (st.episodeTab !== activeTab.key) {
      st.episodeTab = activeTab.key
      // 换到另一个篇章时要按篇章内位置重新落页（不能沿用按全季集号算的页码）。
      if (activeTab.kind === 'page' && arcs.length) st.episodePage = pageForTab(activeTab)
    }

    if (episodeSummaryEl !== null) {
      var summary = '选集'
      if (isPgc) {
        var label = st.current && st.current.epLabel ? st.current.epLabel : '第' + Math.max(1, Number(st.pid) || 1) + '话'
        summary = pages.length > 1 ? '选集 · ' + label + ' / 共' + pages.length + '话' : '选集'
        if (hasSections) summary += ' · 含PV/花絮'
      } else if (hasCollection) {
        summary = '合集 · ' + (season.title || '播放列表') + ' · ' + seasonEps.length + ' 集'
        if (pages.length > 1) summary += ' · 分P' + pages.length
      } else if (pages.length > 1) {
        summary = '分P · P' + Math.max(1, Number(st.pid) || 1) + ' / 共' + pages.length + 'P'
      }
      episodeSummaryEl.textContent = summary
    }
    applyEpisodeOpen()

    // 分组下拉：optgroup (正片 / PV·花絮 / 合集) + option (篇章 / 分类)。
    while (sectionWrap.children && sectionWrap.children.length) sectionWrap.removeChild(sectionWrap.children[0])
    if (tabs.length <= 1) {
      sectionWrap.setAttribute('hidden', '')
    } else {
      sectionWrap.removeAttribute('hidden')
      var picker = el('select', 'dsbili-episode-select')
      picker.id = 'dsbili-episode-select'
      picker.setAttribute('aria-label', '选择选集分组')
      picker.setAttribute('title', '选择篇章 / 分类')
      var lastGroup = null
      var groupEl = null
      for (var ti2 = 0; ti2 < tabs.length; ti2 += 1) {
        var tb = tabs[ti2]
        var gName = tb.group || ''
        if (gName && gName !== lastGroup) {
          groupEl = el('optgroup', 'dsbili-episode-optgroup')
          groupEl.setAttribute('label', gName)
          picker.appendChild(groupEl)
          lastGroup = gName
        }
        var opt = el('option', 'dsbili-episode-option', tb.label)
        opt.value = tb.key
        if (tb.key === activeTab.key) opt.setAttribute('selected', 'selected')
        ;(groupEl || picker).appendChild(opt)
      }
      picker.value = activeTab.key
      picker.addEventListener('change', function () {
        var key = String(picker.value || '')
        var tab = TAB_BY_KEY[key]
        if (!tab || st.episodeTab === key) return
        st.episodeTab = key
        st.episodePage = pageForTab(tab)
        syncPages()
      })
      sectionWrap.appendChild(picker)
    }

    // 统一内容区：当前菜单的 50 个条目。
    while (pageWrap.children && pageWrap.children.length) pageWrap.removeChild(pageWrap.children[0])
    pageWrap.removeAttribute('hidden')
    var items = activeTab.items
    var pageCount = Math.max(1, Math.ceil(items.length / EPISODE_PAGE_SIZE))
    var epPage = Math.min(Math.max(1, Number(st.episodePage) || 1), pageCount)
    st.episodePage = epPage
    var pageStart = (epPage - 1) * EPISODE_PAGE_SIZE
    var pageEnd = Math.min(items.length, pageStart + EPISODE_PAGE_SIZE)

    for (var idx = pageStart; idx < pageEnd; idx += 1) {
      ;(function (localIdx) {
        var item = items[localIdx]
        var btn = null
        if (activeTab.kind === 'page') {
          var p = item
          // 页码/分P号始终用全季全局序号（arc 选项的 items 是正片切片）。
          var pageNumber = (Number(activeTab.offset) || 0) + localIdx + 1
          var label = isPgc
            ? p && p.epLabel
              ? p.epLabel
              : '第' + pageNumber + '话'
            : 'P' + pageNumber + (p && p.part ? ' · ' + p.part : '')
          btn = el('button', 'dsbili-btn dsbili-page-btn', label)
          btn.setAttribute('data-page', String(pageNumber))
          if (!isPgc && p && p.part) btn.setAttribute('data-part', p.part)
          if (isPgc && p && p.epId) btn.setAttribute('data-ep', String(p.epId))
          if (isPgc && p && p.badgeText) btn.setAttribute('data-badge', p.badgeText)
          btn.setAttribute(
            'title',
            isPgc
              ? (p && p.epLabel ? p.epLabel : '第' + pageNumber + '话') +
                  (p && p.longTitle ? ' · ' + p.longTitle : '') +
                  (p && p.badgeText ? ' · ' + p.badgeText : '')
              : 'P' + pageNumber + (p && p.part ? ' · ' + p.part : ''),
          )
          btn.setAttribute('data-on', (isPgc ? curEpId === Number(p && p.epId) : st.pid === pageNumber) ? '1' : '0')
          btn.addEventListener('click', function () {
            if (st.current === null) return
            playPage(pageNumber)
          })
        } else if (activeTab.kind === 'section') {
          var sec = item
          var secExternal = sec.external === true && (!!sec.bvid || Number(sec.aid) > 0)
          var secExternalKey = sec.bvid || String(Number(sec.aid) || '')
          var secLabel = sec.epLabel || sec.title || '预告'
          // UP论道标题是整句视频标题：按钮里省略，完整标题放 title 提示。
          if (secExternal && secLabel.length > 26) secLabel = secLabel.slice(0, 26) + '…'
          btn = el('button', 'dsbili-btn dsbili-section-btn', secLabel)
          if (secExternal) {
            if (sec.bvid) btn.setAttribute('data-bvid', sec.bvid)
            else btn.setAttribute('data-aid', secExternalKey)
          }
          else btn.setAttribute('data-ep', String(sec.epId))
          btn.setAttribute('data-section', '1')
          if (sec.badgeText) btn.setAttribute('data-badge', sec.badgeText)
          btn.setAttribute(
            'title',
            [activeTab.sectionTitle, sec.longTitle || sec.title || sec.epLabel, sec.duration > 0 ? formatTime(sec.duration) : '']
              .filter(Boolean)
              .join(' · '),
          )
          btn.setAttribute(
            'data-on',
            (secExternal
              ? !!(st.current &&
                  ((sec.bvid && st.current.bvid === sec.bvid) ||
                    (Number(sec.aid) > 0 && Number(st.current.aid) === Number(sec.aid))))
              : curEpId === Number(sec.epId)) ? '1' : '0',
          )
          btn.addEventListener('click', function () {
            if (!st.current) return
            if (secExternal) {
              // UP论道是普通 BV/AV 稿件：交给现有视频播放通路，不伪造成 ep。
              loadAndPlay(secExternalKey, { pid: Number(sec.page) || 1, manual: true })
              return
            }
            if (Number(st.current.epId) === Number(sec.epId)) return
            loadAndPlay('ep' + sec.epId, { pid: 1, manual: true })
          })
        } else {
          var ep = item
          var seq = localIdx + 1
          btn = el('button', 'dsbili-btn dsbili-collection-btn', String(seq))
          btn.setAttribute('data-bvid', ep.bvid)
          btn.setAttribute(
            'title',
            '第' + seq + '集' + (ep.title ? ' · ' + ep.title : '') + (ep.duration > 0 ? ' · ' + formatTime(ep.duration) : ''),
          )
          btn.setAttribute('data-on', st.current && st.current.bvid === ep.bvid ? '1' : '0')
          btn.addEventListener('click', function () {
            if (!st.current) return
            if (st.current.bvid === ep.bvid && Number(st.pid) === Number(ep.page || 1)) return
            loadAndPlay(ep.bvid, { pid: Number(ep.page) || 1, manual: true })
          })
        }
        pageWrap.appendChild(btn)
      })(idx)
    }

    // 翻页固定在选集框底部（不随内容滚动）。
    if (episodePagerEl !== null) {
      episodePagerEl.textContent = ''
      if (pageCount <= 1) {
        episodePagerEl.setAttribute('hidden', '')
      } else {
        episodePagerEl.removeAttribute('hidden')
        var prevBtn = el('button', 'dsbili-btn dsbili-pager-btn', '上一页')
        prevBtn.disabled = epPage <= 1
        prevBtn.addEventListener('click', function () {
          if (st.episodePage <= 1) return
          st.episodePage -= 1
          syncPages()
        })
        var info = el('span', 'dsbili-page-info', '第 ' + epPage + ' / ' + pageCount + ' 页')
        var nextBtn = el('button', 'dsbili-btn dsbili-pager-btn', '下一页')
        nextBtn.disabled = epPage >= pageCount
        nextBtn.addEventListener('click', function () {
          if (st.episodePage >= pageCount) return
          st.episodePage += 1
          syncPages()
        })
        var jumpInput = el('input', 'dsbili-episode-page-input')
        jumpInput.type = 'number'
        jumpInput.min = '1'
        jumpInput.max = String(pageCount)
        jumpInput.value = String(epPage)
        jumpInput.setAttribute('title', '输入页码后回车跳转')
        jumpInput.addEventListener('keydown', function (ev) {
          if (ev && ev.key === 'Enter') {
            var n = Math.floor(Number(jumpInput.value) || 0)
            if (n >= 1) {
              st.episodePage = Math.min(pageCount, n)
              syncPages()
            }
          }
        })
        episodePagerEl.appendChild(prevBtn)
        episodePagerEl.appendChild(info)
        episodePagerEl.appendChild(jumpInput)
        episodePagerEl.appendChild(nextBtn)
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
      if (!dmDomMode && dmCanvas.style) {
        dmCanvas.style.left = Math.round(rect.left) + 'px'
        dmCanvas.style.top = Math.round(rect.top) + 'px'
        dmCanvas.style.width = Math.round(rect.width) + 'px'
        dmCanvas.style.height = Math.round(rect.height) + 'px'
        dmCanvas.style.opacity = String(num(st.dmOpacity, 80, 10, 100) / 100)
      }
      if (dmLayer !== null && dmLayer.style) {
        dmLayer.style.left = Math.round(rect.left) + 'px'
        dmLayer.style.top = Math.round(rect.top) + 'px'
        dmLayer.style.width = Math.round(rect.width) + 'px'
        dmLayer.style.height = Math.round(rect.height) + 'px'
        dmLayer.style.opacity = String(num(st.dmOpacity, 80, 10, 100) / 100)
      }
      var w = Math.max(1, Math.round(rect.width))
      var h = Math.max(1, Math.round(rect.height))
      dmW = w
      dmH = h
      // DOM 模式用不到 canvas；不要给 display:none 的它分配 W×H 的后备存储（1080p≈8MB、4K≈33MB）
      if (!dmDomMode) {
        if (dmCanvas.width !== w) dmCanvas.width = w
        if (dmCanvas.height !== h) dmCanvas.height = h
      }
    } catch (e) {
      /* ignore */
    }
  }

  /**
   * 基础字号：对齐 B 站播放器（1080p 下默认 25px，按画面高度等比缩放）。
   * 之前按 5% 高度算，在 900px 高的画面上会给到 32px（≈官方 1.5 倍），
   * 显得又大又挤。
   */
  function dmFontPx(h) {
    var base = Math.round((Number(h) || 0) * (25 / 1080))
    base = Math.max(12, Math.min(30, base))
    return Math.max(10, Math.min(72, Math.round(base * (num(st.dmSize, 100, 50, 200) / 100))))
  }

  /**
   * 单条弹幕的字号：官方 size 字段以 25 为基准（18 小字、36/37 大字、80/100/127 特效大字）。
   * 之前不管 size 一律用基准字号，官方那些大号彩色弹幕（「专业」「众神归位」…）在咱这就全变成普通大小了。
   */
  function dmFontFor(h, rawSize) {
    var base = dmFontPx(h)
    var raw = Number(rawSize) > 0 ? Number(rawSize) : 25
    return Math.max(10, Math.min(200, Math.round(base * (raw / 25))))
  }

  function applyDmOpacity() {
    if (dmCanvas !== null && dmCanvas.style) {
      try {
        dmCanvas.style.opacity = String(num(st.dmOpacity, 80, 10, 100) / 100)
      } catch (e) {
        /* ignore */
      }
    }
    if (dmLayer !== null && dmLayer.style) {
      try {
        dmLayer.style.opacity = String(num(st.dmOpacity, 80, 10, 100) / 100)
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
  var dmRetries = 0
  function startDanmaku(cid) {
    stopDanmaku()
    if (!ROUTES.dm) return
    if (!st.dm || !cid) return
    dmResize()
    var dmDur = Number(st.duration) || Number(st.current && st.current.duration) || 0
    fetchJson(ROUTES.dm + '?cid=' + encodeURIComponent(String(cid)) + '&dur=' + Math.round(dmDur), { cache: 'no-store' }).then(
      function (data) {
        if (!st.dm || dmCanvas === null) return
        // 响应回来时可能已经切到别的视频/别的 P：旧响应丢弃，别把上一个 cid 的弹幕/提示贴过来
        if (st.current && String(st.current.cid || '') !== String(cid)) return
        if (!data || data.ok !== true) {
          var msg = (data && data.error) || '弹幕获取失败，已隐藏'
          setStatus(msg, 'error')
          // 412 = B 站限流/风控：20s 后自动重试（最多 3 次），不用手动开关弹幕
          if (/412/.test(String(msg)) && dmRetries < 3) {
            dmRetries += 1
            global.setTimeout(function () {
              if (st.dm === true && st.current && String(st.current.cid) === String(cid)) startDanmaku(cid)
            }, 20000)
          }
          return
        }
        dmRetries = 0
        dmList = Array.isArray(data.list) ? data.list : []
        dmIndex = 0
        dmActive = []
        dmLastTime = 0
        if (!dmList.length) {
          // 合法但确实没有弹幕（宿主返回 ok:true + 空 list）：这不是错误，别弹“XML 异常”
          setStatus('这个视频没有弹幕', '')
          if (dmCtx !== null && dmCanvas !== null) {
            try {
              dmCtx.clearRect(0, 0, dmCanvas.width, dmCanvas.height)
            } catch (e) {
              /* ignore */
            }
          }
          return
        }
        if (dmRaf === null) startDmLoop()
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
    if (dmRvfcId) {
      try {
        if (video !== null && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(dmRvfcId)
      } catch (e) {
        /* ignore */
      }
      dmRvfcId = 0
    }
    dmRvfcHas = false
    dmClockReady = false
    dmFps = 0
    dmFpsFrames = 0
    dmFpsAt = 0
    dmDomClear()
    dmDomPaused = false
    dmResync = false
    dmDomSyncAt = 0
    dmActive = []
    dmList = null
    dmGeo = null
    dmGeoSig = ''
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

  function dmPerfNow() {
    try {
      if (global.performance && typeof global.performance.now === 'function') return global.performance.now()
    } catch (e) {
      /* ignore */
    }
    return Date.now()
  }

  function dmSyncClock(p) {
    var vt = 0
    var rate = 1
    try {
      vt = videoTime()
      rate = video !== null && isFinite(video.playbackRate) && video.playbackRate > 0 ? Number(video.playbackRate) : 1
    } catch (e) {
      vt = 0
      rate = 1
    }
    dmClockT = vt
    dmClockAt = p
    dmClockRate = rate
    dmClockReady = true
  }

  /**
   * 用视频帧回调（requestVideoFrameCallback）对齐：每次有视频帧真正呈现时拿到它的 mediaTime，
   * 之后用 performance.now 的真实耗时向下一帧插值 —— 和视频帧同步、不受 currentTime 更新频率影响。
   */
  function dmStartFrameClock() {
    if (dmRvfcId || video === null || typeof video.requestVideoFrameCallback !== 'function') return
    var onFrame = function (now, meta) {
      dmRvfcId = 0
      if (!dmAlive()) {
        dmRvfcHas = false
        return
      }
      var mt = meta && typeof meta.mediaTime === 'number' && isFinite(meta.mediaTime) ? Number(meta.mediaTime) : NaN
      if (isFinite(mt)) {
        // rVFC 的 mediaTime 是局部窗口内的时间；弹幕必须按整条预览流的绝对秒
        //（开始播放时目标位置如 10:00），否则字体/出场时刻会整体错位。
        dmRvfcT = mt + (previewClip ? previewClip.offsetSec : 0)
        var p = dmPerfNow()
        var pres =
          meta && typeof meta.presentationTime === 'number' && isFinite(meta.presentationTime) && meta.presentationTime > 0
            ? Number(meta.presentationTime)
            : p
        // 锚点必须是「这帧实际呈现的时间」(presentationTime)，而不是回调触发的时刻：
        // 回调时刻比呈现晚 1~20ms 且每次都抖，拿它当锚会把这份抖动变成弹幕的跳步。
        dmRvfcP = pres
        dmRvfcTotal += 1
        dmRvfcHas = true
      }
      try {
        dmRvfcId = video.requestVideoFrameCallback(onFrame)
      } catch (e) {
        dmRvfcId = 0
      }
    }
    try {
      dmRvfcId = video.requestVideoFrameCallback(onFrame)
    } catch (e) {
      dmRvfcId = 0
    }
  }

  /**
   * 平滑的媒体时间（秒）：以 rAF 的真实经过时间推进，与 video.currentTime 小幅收敛。
   * 这样即使 currentTime 是台阶式更新，弹幕依然逐帧匀速前进；seek 等大跳直接重新对齐。
   */
  function dmNow() {
    var p = dmPerfNow()
    var rate = 1
    try {
      rate = video !== null && isFinite(video.playbackRate) && video.playbackRate > 0 ? Number(video.playbackRate) : 1
    } catch (e) {
      rate = 1
    }
    // video.currentTime 是权威的播放位置（用来校验平滑时钟，不让它离谱）
    var vt = videoTime()
    // 首选：由视频帧回调驱动的时钟（精确到每一帧呈现的 mediaTime，再按真实耗时插值）
    if (dmRvfcHas) {
      var rv = dmRvfcT + ((p - dmRvfcP) / 1000) * rate
      // 防呆：rVFC 锚点可能过期/失真（窗口被挂起后恢复、presentationTime 异常、暂停期间只来了一帧
      // seek 画面又隔很久才继续播…）。外推值若和权威的 currentTime 相差超过 2 秒，绝不能拿它决定
      // “现在该出哪些弹幕”——那会把 dmIndex 整段跳过、弹幕长时间消失。丢掉这个锚，按 currentTime
      // 重新对齐并走兜底时钟；下一帧 rVFC 回调会给出新锚。
      if (Math.abs(rv - vt) <= 2) return rv
      dmRvfcHas = false
      dmClockReady = false
    }
    // 兜底：没有 rVFC（或锚已失效）时用 currentTime + rAF 耗时平滑推进
    if (!dmClockReady || rate !== dmClockRate) {
      dmSyncClock(p)
      return vt
    }
    var elapsed = (p - dmClockAt) / 1000
    if (!(elapsed >= 0)) elapsed = 0
    var predicted = dmClockT + elapsed * dmClockRate
    var diff = vt - predicted
    if (Math.abs(diff) > 0.35) {
      // 大跳：seek / 续播 / 卡顿后恢复 → 直接对齐
      dmSyncClock(p)
      return vt
    }
    if (diff !== 0) {
      // 小偏差（台阶式 currentTime、时钟漂移）：把基准轻轻往真实值拉一点，逐帧平滑不跳步
      dmClockT = predicted + diff * 0.12
      dmClockAt = p
    }
    return dmClockT + ((p - dmClockAt) / 1000) * dmClockRate
  }

  // ── 媒体时钟 → 位置：唯一的时间基准 ──────────────────────────────
  // τ = dmNow() 是所有弹幕共享的媒体时间；滚动弹幕的位置只由全局几何决定：
  //   x_i(τ) = dmW − v·(τ − startT_i)，v = dmSpeedNow()（同一时刻全屏只有一个速度）
  // 每条弹幕只带自己的数据时间 startT（= 弹幕时间戳）与宽度 w，不保存速度。
  // 速度档 / 尺寸变化时统一换算所有在屏弹幕的 startT（保持当前 x），不存在“新旧两种速度”。

  /**
   * 当前全局滚动速度（像素 / 媒体秒）。
   * 「适中」(factor=1) 的基准从「9 秒走一个画面宽」调到「10 秒」：实测 B 站官方播放器
   * 默认 dmSetting.speedplus=1 的动画时长随窗口在 ~8.4s（803 宽）~11.3s（1354 宽）之间，
   * 含起步时在屏外的一段；我们的计时只算可见段（W+w），10s 更接近官方观感。
   */
  function dmSpeedNow() {
    var W = dmW || (dmCanvas !== null ? dmCanvas.width : 0)
    var factor = num(st.dmSpeed, 100, 40, 250) / 100
    return Math.max(40, (W / 10) * factor)
  }

  /** 几何参数（W/H/字号/显示区域/速度档）变化检测：变了就按当前 τ 统一重排。 */
  function dmCheckGeom(now) {
    var W = dmW || (dmCanvas !== null ? dmCanvas.width : 0)
    var H = dmH || (dmCanvas !== null ? dmCanvas.height : 0)
    // 弹幕区暂时不可见（宽/高为 0）时保持上一份几何：等恢复尺寸后再一次性按 τ 重排
    if (!(W > 0) || !(H > 0)) return
    var sig =
      W +
      '|' +
      H +
      '|' +
      Math.round(num(st.dmSize, 100, 50, 200)) +
      '|' +
      Math.round(num(st.dmArea, 100, 25, 100)) +
      '|' +
      Math.round(num(st.dmSpeed, 100, 40, 250))
    if (sig === dmGeoSig) return
    var prev = dmGeo
    dmGeo = { w: W, h: H, v: dmSpeedNow() }
    dmGeoSig = sig
    if (prev && dmActive.length) dmRelayout(now, prev)
  }

  /**
   * 把在屏弹幕原地换算到新几何：先按旧几何求当前 x，再解出新的 startT 使 x 不变。
   * DOM 动画随之按新时长/新字号重建（同一帧整层一起换），不是逐条调速。
   */
  function dmRelayout(now, prev) {
    var W = dmW
    var H = dmH
    if (!(W > 0) || !(H > 0) || !(prev.w > 0) || !(prev.v > 0)) return
    var v = dmGeo.v
    // 轨道高度/行距按「基准字号」（size=25 的普通弹幕）算；每条弹幕的实际字号按 d.rawSize 单独算
    var baseFont = dmFontPx(H)
    var bandH = Math.max(baseFont + 10, H * (num(st.dmArea, 100, 25, 100) / 100))
    var laneCount = Math.max(1, Math.floor((bandH - 20) / (baseFont + 8)))
    var topN = 0
    var botN = 0
    var n = 0
    for (var i = 0; i < dmActive.length; i += 1) {
      var d = dmActive[i]
      if (d.adv === true) {
        // 高级弹幕：绝对像素坐标 + 原始字号，不随容器缩放；动画继续跑，原样保留
        dmActive[n] = d
        n += 1
        continue
      }
      if (d.fixed === true) {
        var isTop = d.fixedTop === true
        var count = isTop ? topN : botN
        var fSize = dmFontFor(H, d.rawSize)
        var line = fSize + 6
        var topY = isTop ? 6 + fSize / 2 + count * line : bandH - 6 - fSize / 2 - count * line
        if ((isTop && topY > bandH * 0.5) || (!isTop && topY < bandH * 0.5)) {
          dmDomDetach(d)
          continue
        }
        d.size = fSize
        d.y = topY
        if (dmDomMode) {
          d.sprite = null
          d.w = dmTextWidth(d.text, fSize)
        } else {
          var fsp = dmSpriteFor(d.text, fSize, d.color)
          d.sprite = fsp
          d.w = fsp ? fsp.w : d.text.length * fSize * 0.62
        }
        if (isTop) topN += 1
        else botN += 1
        if (dmDomMode) dmDomAttachFixed(d, W)
        dmActive[n] = d
        n += 1
        continue
      }
      var x = prev.w - prev.v * (now - (d.startT || 0))
      if (x + (d.w || 0) < 0) {
        // 按旧几何已经走完的，不留在新几何里
        dmDomDetach(d)
        continue
      }
      var rSize = dmFontFor(H, d.rawSize)
      if (d.size !== rSize) {
        d.size = rSize
        if (dmDomMode) {
          d.sprite = null
          d.w = dmTextWidth(d.text, rSize)
        } else {
          var sp = dmSpriteFor(d.text, rSize, d.color)
          d.sprite = sp
          d.w = sp ? sp.w : d.text.length * rSize * 0.62
        }
      }
      d.lane = Math.min(d.lane || 0, laneCount - 1)
      d.y = 8 + d.lane * (baseFont + 8) + baseFont / 2
      if (x >= prev.w) {
        // 还在预排程（旧几何下 x ≥ 旧 W，停在屏外首帧）：startT 保持数据时间 t 不变，
        // 只按新速度重算时长/延迟。不能把它当成「已经走了 (x−W) 像素」而改写 startT。
      } else if (x >= W) {
        // 已经出发、但被变窄后的画面推到了新右边界之外：直接移出在屏集合，避免等会儿又从右边重新进来
        dmDomDetach(d)
        continue
      } else {
        // 已进画面且仍在新画面宽度内：解出保持当前 x 不变的新 startT
        d.startT = now - (W - x) / v
      }
      if (dmDomMode) dmDomRollApply(d, now)
      dmActive[n] = d
      n += 1
    }
    dmActive.length = n
  }

  function startDmLoop() {
    if (dmRaf !== null) return
    dmStartFrameClock()
    var loop = function () {
      dmRaf = null
      if (!dmAlive()) return
      if (!dmPlaybackActive()) {
        // 暂停/缓冲：时钟作废，恢复播放时重新对齐到真实 currentTime
        dmClockReady = false
        dmRvfcHas = false
        dmStepPrev = -1
        dmDomPause()
        // 暂停/缓冲：像官方一样把弹幕**定住**（保留最后一帧），不要清空。
        // 只有暂停期间 seek 了很远才重排（否则恢复播放会从旧位置补一堆）。
        var pt = videoTime()
        if (Math.abs(pt - dmLastTime) > 3) {
          dmDomClear()
          dmIndex = dmIndexFor(pt)
          dmLastTime = pt
          dmActive = []
          if (dmCtx !== null && dmCanvas !== null) {
            try {
              dmCtx.clearRect(0, 0, dmCanvas.width, dmCanvas.height)
            } catch (e) {
              /* ignore */
            }
          }
        }
      } else {
        dmDomResume()
        // 每帧都画（和官方一样 60fps）：文字已经预渲染成位图，每帧只是几十上百次 drawImage，
        // 足够便宜。之前限到 30fps 反而明显没有官方顺滑。
        // 每帧只取一次时钟、只检查一次几何：tick 与 render 共用同一个 now
        var frameNow = dmNow()
        dmCheckGeom(frameNow)
        tickDanmaku(frameNow)
        renderDanmaku(frameNow)
        // 记录每帧弹幕时钟的推进量（ms）：平滑时应≈帧间隔；跳变会体现在均值里（写进 hdDiag.dm.stepMs）
        var ft = dmLastTime
        if (dmStepPrev >= 0) {
          var dtms = (ft - dmStepPrev) * 1000
          if (dtms > 0 && dtms < 500) {
            dmStepAcc += dtms
            dmStepN += 1
          }
        }
        dmStepPrev = ft
      }
      // 实测弹幕 rAF 帧率（每秒统计一次，写进 hdDiag.dm）
      dmFpsFrames += 1
      var fp = dmPerfNow()
      if (!dmFpsAt) dmFpsAt = fp
      else if (fp - dmFpsAt >= 1000) {
        dmFps = Math.round((dmFpsFrames * 1000) / (fp - dmFpsAt))
        dmStepMs = dmStepN ? Math.round((dmStepAcc / dmStepN) * 100) / 100 : 0
        dmStepAcc = 0
        dmStepN = 0
        dmFpsFrames = 0
        dmFpsAt = fp
      }
      // 暂停 / 缓冲 / 还没出画面时不再每帧空转：只跑这一帧把弹幕定住，然后等
      // play / playing / seeked / canplay 事件（见 ensureLayer）把循环重新叫醒。
      // 之前是无条件再 requestAnimationFrame → 挂机暂停也一直以 60fps 跑空循环。
      if (dmPlaybackActive()) dmRaf = global.requestAnimationFrame(loop)
    }
    dmRaf = global.requestAnimationFrame(loop)
  }

  /** 事件驱动的“叫醒”：暂停/缓冲结束后重新拉起弹幕 rAF 循环（已在跑则 no-op）。 */
  function dmWake() {
    if (st.dm === true && dmList !== null && dmList.length && dmRaf === null && dmAlive()) startDmLoop()
  }

  /** now：本帧的媒体时钟（rAF 循环里取一次，dmCheckGeom 也已在循环里先做过）。 */
  function tickDanmaku(now) {
    // 发生了 seek：立刻按新位置重排（DOM 动画按时间轴推进，不重排会错位）
    if (dmResync) {
      dmResync = false
      rewindDanmaku(now)
      dmLastTime = now
      return
    }
    // 前后大幅跳变（seek / 换P / 重启续播）时退回到当前时间重排，别一堆旧弹幕扎堆。
    if (Math.abs(now - dmLastTime) > 3) rewindDanmaku(now)
    else spawnDue(now)
    dmLastTime = now
  }

  function rewindDanmaku(now) {
    dmDomClear()
    dmActive = []
    var i = 0
    while (i < dmList.length && dmList[i].t < now) i += 1
    dmIndex = i
    var budget = 0
    while (i < dmList.length && dmList[i].t <= now + 0.4 && budget < 8) {
      spawnDm(dmList[i], now)
      i += 1
      budget += 1
    }
    dmIndex = i
  }

  function spawnDue(now) {
    var n = 0
    // 同屏上限：只做内存/性能兜底。换用官方同款完整弹幕池后峰值同屏约 700 条（实测模拟），
    // 上限设 1000 基本不会触发；之前 160/600 都曾在峰值时截断。
    if (dmActive.length >= 1000) {
      while (dmIndex < dmList.length && dmList[dmIndex].t <= now + 0.15) dmIndex += 1
      return
    }
    // now + 0.15 只是「提前把节点/动画排好程」的预备量，不是提前出发：
    // DOM 动画在 delay 内停在屏外首帧，画布路径在 τ < startT 时 x > W 也在屏外，
    // 两者都严格在 τ = t 时才开始进画面（所以不会再有“先跑 140ms 再降速纠偏”）。
    while (dmIndex < dmList.length && dmList[dmIndex].t <= now + 0.15) {
      var d = dmList[dmIndex]
      dmIndex += 1
      // seek/恢复播放的错位由 rewindDanmaku 统一处理；这里不要再按「过期」丢掉，
      // 否则掉帧一次就吞掉一批，画面上会出现一段一段的「弹幕墙 + 空白」。
      spawnDm(d, now)
      n += 1
      if (n >= 30) break // 一帧别爆发太多
    }
  }

  /** DOM 路径的文本宽度：复用同一个测量 ctx + 宽度缓存，不创建/不光栅化位图。 */
  function dmTextWidth(text, size) {
    var key = size + '|' + text
    var hit = dmMeasureCache.get(key)
    if (hit !== undefined) return hit
    if (dmMeasureCtx === null) {
      try {
        var mc = doc.createElement('canvas')
        dmMeasureCtx = mc && mc.getContext ? mc.getContext('2d') : null
      } catch (e) {
        dmMeasureCtx = null
      }
    }
    var w = 0
    if (dmMeasureCtx) {
      try {
        // 与 CSS 的 .dsbili-dm / 官方一致：bold + SimHei 系，量出来的宽度才和实际渲染相符
        dmMeasureCtx.font = 'bold ' + size + 'px SimHei, "Microsoft JhengHei", Arial, Helvetica, sans-serif'
        w = dmMeasureCtx.measureText(text).width
      } catch (e2) {
        w = 0
      }
    }
    if (!(w > 0)) w = text.length * size * 0.62
    w = Math.round(w * 100) / 100
    if (dmMeasureCache.size >= 6000) dmMeasureCache.clear()
    dmMeasureCache.set(key, w)
    return w
  }

  /**
   * 弹幕文字位图缓存：把「文字 + 字号 + 颜色」渲染成一张小的离屏 canvas。
   * 每帧只 drawImage，省掉整屏逐条 fillText/strokeText（中文字形排版+描边很贵）的开销；
   * 同样的文字（「111」「黄毛」「哈哈」之类）重复出现时直接命中缓存。
   */
  function dmSpriteFor(text, size, color) {
    var key = size + '|' + color + '|' + text
    var hit = dmSprites.get(key)
    if (hit) return hit
    var oc = null
    var g = null
    try {
      oc = doc.createElement('canvas')
      g = oc && oc.getContext ? oc.getContext('2d') : null
    } catch (e) {
      g = null
    }
    if (!oc || !g) return null
    var family = 'SimHei, "Microsoft JhengHei", Arial, Helvetica, sans-serif'
    var font = 'bold ' + size + 'px ' + family
    g.font = font
    var tw = 0
    try {
      tw = g.measureText(text).width
    } catch (e2) {
      tw = text.length * size * 0.62
    }
    var pad = 3
    var cw = Math.max(1, Math.ceil(tw + pad * 2))
    var ch = Math.max(1, Math.ceil(size * 1.3 + pad * 2))
    oc.width = cw
    oc.height = ch
    g = oc.getContext('2d') || g
    g.font = font
    g.textBaseline = 'middle'
    g.lineJoin = 'round'
    // 对齐官方观感：实黑描边（四向 1px 阴影的 canvas 近似），不再用半透明细边
    g.lineWidth = Math.max(1, Math.round(size / 10))
    g.strokeStyle = '#000'
    g.fillStyle = color
    var cy = ch / 2
    try {
      g.strokeText(text, pad, cy)
    } catch (e3) {
      /* ignore */
    }
    g.fillText(text, pad, cy)
    if (dmSprites.size >= 1500) dmSprites.clear()
    var sprite = { canvas: oc, w: tw, h: ch, pad: pad }
    dmSprites.set(key, sprite)
    return sprite
  }

  // ── DOM 弹幕渲染（WAAPI）：合成器只负责执行位置函数，不做时间裁判 ──
  // 每条滚动弹幕 = 一个 span + 一段线性 transform 动画：delay 内停在屏外首帧（x = W），
  // 到 startT 才出发；duration = (W + w)/v 媒体毫秒；playbackRate 恒等于视频倍速（整层同一个值）。
  // 没有任何逐条纠偏环路；会动动画日程的只有：整层重排（几何变化）、暂停/恢复、>0.8s 大偏差兜底。
  function dmDomRate() {
    try {
      if (video !== null && isFinite(video.playbackRate) && video.playbackRate > 0) return Number(video.playbackRate)
    } catch (e) {
      /* ignore */
    }
    return 1
  }

  function dmDomSetTextStyle(span, d) {
    if (!span || !span.style) return
    span.style.fontSize = d.size + 'px'
    span.style.lineHeight = d.size + 'px'
    span.style.height = d.size + 'px'
    span.style.top = Math.round((d.y - d.size / 2) * 10) / 10 + 'px'
  }

  function dmDomMakeSpan(item) {
    if (dmLayer === null) return null
    var span = null
    try {
      span = doc.createElement('span')
    } catch (e) {
      span = null
    }
    if (!span) return null
    span.className = item.fixed === true ? 'dsbili-dm dsbili-dm-fixed' : 'dsbili-dm'
    span.textContent = item.text
    if (span.style) {
      span.style.color = item.color
      span.style.willChange = 'transform'
    }
    dmDomSetTextStyle(span, item)
    item.node = span
    try {
      dmLayer.appendChild(span)
    } catch (e2) {
      /* ignore */
    }
    return span
  }

  /** 顶部/底部固定弹幕：水平居中，不移动（4 秒后由 render 清掉）。 */
  function dmDomAttachFixed(item, W) {
    if (!dmDomMode || dmLayer === null) return
    if (item.node || item.anim) dmDomDetach(item)
    var span = dmDomMakeSpan(item)
    if (!span) return
    try {
      span.style.transform = 'translate3d(' + Math.round((W - (item.w || 0)) / 2) + 'px, 0px, 0px)'
    } catch (e1) {
      /* ignore */
    }
    item.anim = null
  }

  /**
   * 给一条滚动弹幕排程（或整层重排时重新排程）。动画本地时间（毫秒，媒体时基）：
   *   [0, delay)            停在首帧 x = W（屏外，看不见）
   *   [delay, delay+dur]    线性走到 x = −w
   *   之后                   停在末帧，等 render 按 x(τ) 清理
   * delay/duration 都是媒体毫秒 → 动画天然按视频倍速播放，playbackRate 只需跟倍速。
   * 晚到（主线程卡顿后）的弹幕把 currentTime 直接设到 (τ − startT)，一次落到 x(τ)。
   */
  function dmDomRollApply(d, now) {
    if (!dmDomMode || !d.node) return
    if (d.anim) {
      try {
        d.anim.cancel()
      } catch (e0) {
        /* ignore */
      }
      d.anim = null
    }
    var W = dmW
    var v = dmGeo && dmGeo.v > 0 ? dmGeo.v : dmSpeedNow()
    var durMs = Math.max(1, ((W + (d.w || 0)) / v) * 1000)
    var delayMs = (d.startT - now) * 1000
    var late = delayMs < 0
    if (late) delayMs = 0
    dmDomSetTextStyle(d.node, d)
    var anim = null
    try {
      anim = d.node.animate(
        [
          { transform: 'translate3d(' + W + 'px, 0px, 0px)' },
          { transform: 'translate3d(' + -(d.w || 0) + 'px, 0px, 0px)' },
        ],
        { duration: durMs, delay: delayMs, easing: 'linear', fill: 'both' },
      )
    } catch (e3) {
      anim = null
    }
    d.anim = anim
    d.duration = durMs
    d.delay = delayMs
    d.localEnd = delayMs + durMs
    // 本地时间 0 对应的媒体时刻：准点/预排 = now；晚到 = startT（本地时间从那时起算）
    d.animT0 = late ? d.startT : now
    if (!anim) return
    try {
      if (anim.finished && typeof anim.finished.catch === 'function') anim.finished.catch(noop)
      anim.playbackRate = dmDomRate()
      if (late) anim.currentTime = Math.min(d.localEnd, Math.max(0, (now - d.animT0) * 1000))
    } catch (e5) {
      /* ignore */
    }
  }

  function dmDomDetach(item) {
    if (!item) return
    if (item.anim) {
      try {
        item.anim.cancel()
      } catch (e) {
        /* ignore */
      }
      item.anim = null
    }
    if (item.node) {
      try {
        if (item.node.parentNode) item.node.parentNode.removeChild(item.node)
      } catch (e2) {
        /* ignore */
      }
      item.node = null
    }
  }

  /** 清空所有 DOM 弹幕节点（seek 重排 / 停用弹幕时）。 */
  function dmDomClear() {
    for (var i = 0; i < dmActive.length; i += 1) dmDomDetach(dmActive[i])
    if (dmLayer !== null) {
      try {
        dmLayer.textContent = ''
      } catch (e) {
        /* ignore */
      }
    }
  }

  function dmDomPause() {
    if (!dmDomMode || dmDomPaused) return
    dmDomPaused = true
    for (var i = 0; i < dmActive.length; i += 1) {
      var a = dmActive[i].anim
      if (a) {
        try {
          a.pause()
        } catch (e) {
          /* ignore */
        }
      }
    }
  }

  function dmDomResume() {
    if (!dmDomMode || !dmDomPaused) return
    dmDomPaused = false
    var vt = dmNow()
    var rate = dmDomRate()
    for (var i = 0; i < dmActive.length; i += 1) {
      var d = dmActive[i]
      var a = d.anim
      if (!a) continue
      try {
        a.playbackRate = rate
        // 本地时间（含 delay）应与媒体时间同步：expect = (τ − animT0)，夹在 [0, delay+duration]
        var expect = (vt - (d.animT0 || 0)) * 1000
        if (expect < 0) expect = 0
        if (expect > (d.localEnd || 0)) expect = d.localEnd || 0
        a.currentTime = expect
        a.play()
      } catch (e) {
        /* ignore */
      }
    }
  }

  /** 视频倍速变化（ratechange）：整层滚动弹幕的 playbackRate 立即统一成新倍速。 */
  function dmApplyDomRate() {
    if (!dmDomMode) return
    var rate = dmDomRate()
    for (var i = 0; i < dmActive.length; i += 1) {
      var a = dmActive[i].anim
      if (!a) continue
      try {
        if (Math.abs((a.playbackRate || 1) - rate) > 0.0005) a.playbackRate = rate
      } catch (e) {
        /* ignore */
      }
    }
  }

  /**
   * 漂移兜底（整层统一口径，不是逐条反馈）：
   * 所有滚动动画的 playbackRate 恒等于视频倍速（平时由 ratechange 事件对齐，这里 400ms 兜底一次）；
   * 只有某条动画与媒体时钟偏差超过 0.8s（卡顿/掉帧/标签页节流后）才把它一次定位回 x(τ) 对应的进度。
   * 之前每帧都遍历全部 active 只为了比较 playbackRate；现在 400ms 才扫一次，且正常时什么都不改。
   */
  function dmDomSync(now, force) {
    var nowP = dmPerfNow()
    if (force !== true && nowP - dmDomSyncAt < 400) return
    dmDomSyncAt = nowP
    var rate = dmDomRate()
    for (var i = 0; i < dmActive.length; i += 1) {
      var d = dmActive[i]
      var a = d.anim
      if (!a) continue
      try {
        if (Math.abs((a.playbackRate || 1) - rate) > 0.0005) a.playbackRate = rate
        var expect = (now - (d.animT0 || 0)) * 1000
        if (expect < 0) expect = 0
        if (expect > (d.localEnd || 0)) expect = d.localEnd || 0
        var got = typeof a.currentTime === 'number' ? a.currentTime : expect
        if (Math.abs(got - expect) > 800) {
          a.currentTime = expect
          a.playbackRate = rate
        }
      } catch (e) {
        /* ignore */
      }
    }
  }

  /** DOM 模式的每帧维护：位置由合成器动画按排程推；这里只做「过期清理」与时钟漂移兜底。 */
  function dmRenderDom(now) {
    var w = dmW || (dmCanvas !== null ? dmCanvas.width : 0)
    if (!(w > 0)) return
    var v = dmGeo && dmGeo.v > 0 ? dmGeo.v : dmSpeedNow()
    dmLastFrame = Date.now()
    dmDomSync(now, false)
    var n = 0
    for (var i = 0; i < dmActive.length; i += 1) {
      var d = dmActive[i]
      if (d.adv === true) {
        // 高级弹幕：按自己的持续时长过期（绝对坐标，不参与 x(τ) 清理）
        if (now - (d.startT || 0) > (d.durSec || 0)) {
          dmDomDetach(d)
          continue
        }
        dmActive[n] = d
        n += 1
        continue
      }
      if (d.fixed === true) {
        // 固定弹幕只在 τ ∈ [t, t+4) 可见（提前生成的先隐藏，到点显示）
        if (now < (d.startT || 0)) {
          if (d.node && d.node.style) d.node.style.visibility = 'hidden'
          dmActive[n] = d
          n += 1
          continue
        }
        if (now - (d.startT || 0) > 4) {
          dmDomDetach(d)
          continue
        }
        if (d.node && d.node.style) d.node.style.visibility = ''
        dmActive[n] = d
        n += 1
        continue
      }
      // 与画布路径同一个位置函数：x_t(τ) = W − v·(τ − startT)
      var x = w - v * (now - (d.startT || 0))
      if (x + (d.w || 0) < 0) {
        dmDomDetach(d)
        continue
      }
      dmActive[n] = d
      n += 1
    }
    dmActive.length = n
  }

  /**
   * 解析官方高级弹幕（mode=7）的 text：一个 JSON 数组
   *   [startX, startY, "1-1", 持续秒数, 文本, rotateZ, rotateY, endX, endY, 移动毫秒, ?, ?, 字体, ?, 可选路径]
   * 例：["47","49","1-1",4.5,"《  专   业  》",0,0,"939","55","1400","200",1,"SimHei",1]
   * 有第 15 项时是由 M/L 绝对坐标点组成的运动路径（例如 "M305,198L305,199L..."）。
   * 不是合法的高级弹幕就返回 null（调用方直接丢弃，绝不能把 JSON 当普通文字滚出来）。
   */
  function dmParseAdv(text) {
    if (typeof text !== 'string' || text.charAt(0) !== '[') return null
    var a = null
    try {
      a = JSON.parse(text)
    } catch (e) {
      return null
    }
    if (!Array.isArray(a) || a.length < 14) return null
    var dur = Number(a[3])
    var body = String(a[4] == null ? '' : a[4])
    if (!(dur > 0) || !body) return null
    var sx = Number(a[0]) || 0
    var sy = Number(a[1]) || 0
    var ex = Number(a[7]) || 0
    var ey = Number(a[8]) || 0
    var moveMs = Math.max(0, Number(a[9]) || 0)
    if (moveMs > dur * 1000) moveMs = dur * 1000
    var rot = Number(a[5]) || 0
    var fam = String(a[12] || 'SimHei').replace(/[;{}<>]/g, '').slice(0, 120) || 'SimHei'
    var pts = null
    if (typeof a[14] === 'string' && a[14].length > 4) {
      var re = /[ML]\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/g
      var mm
      pts = []
      while ((mm = re.exec(a[14])) !== null) {
        pts.push([Number(mm[1]), Number(mm[2])])
        if (pts.length > 600) break
      }
      if (pts.length < 2) pts = null
    }
    if (!pts) pts = [[sx, sy], [ex, ey]]
    return { text: body, dur: dur, moveMs: moveMs, rot: rot, fam: fam, pts: pts }
  }

  /** DOM 模式的高级弹幕：绝对像素定位 + 线性移动/停顿/旋转（对齐官方 bpx-player-adv-dm-wrap 的观感）。 */
  function dmDomSpawnAdv(item, now) {
    if (!dmDomMode || dmLayer === null) return
    var span = null
    try {
      span = doc.createElement('span')
    } catch (e) {
      span = null
    }
    if (!span) return
    span.className = 'dsbili-dm dsbili-dm-adv'
    span.textContent = item.text
    if (span.style) {
      span.style.color = item.color
      span.style.fontSize = item.size + 'px'
      span.style.lineHeight = '1'
      span.style.fontFamily = item.fam
      span.style.whiteSpace = 'pre'
      span.style.transformOrigin = '0 0'
    }
    item.node = span
    try {
      dmLayer.appendChild(span)
    } catch (e2) {
      return
    }
    var rot = item.rot ? ' rotate(' + item.rot + 'deg)' : ''
    var pts = item.pts
    var total = (item.durSec || 0) * 1000
    var frames = []
    if (item.moveMs > 0 && pts.length > 1) {
      var moveFrac = Math.min(1, item.moveMs / total)
      for (var i = 0; i < pts.length; i += 1) {
        frames.push({
          transform: 'translate3d(' + pts[i][0] + 'px,' + pts[i][1] + 'px,0px)' + rot,
          offset: (i / (pts.length - 1)) * moveFrac,
        })
      }
      if (moveFrac < 1) {
        frames.push({ transform: 'translate3d(' + pts[pts.length - 1][0] + 'px,' + pts[pts.length - 1][1] + 'px,0px)' + rot, offset: 1 })
      }
    } else {
      var still = 'translate3d(' + pts[0][0] + 'px,' + pts[0][1] + 'px,0px)' + rot
      frames.push({ transform: still, offset: 0 })
      frames.push({ transform: still, offset: 1 })
    }
    var anim = null
    try {
      anim = span.animate(frames, { duration: total, easing: 'linear', fill: 'both' })
    } catch (e3) {
      anim = null
    }
    item.anim = anim
    item.animT0 = item.startT
    item.localEnd = total
    if (!anim) return
    try {
      if (anim.finished && typeof anim.finished.catch === 'function') anim.finished.catch(noop)
      anim.playbackRate = dmDomRate()
      var elapsed = (now - item.startT) * 1000
      if (elapsed > 0) anim.currentTime = Math.min(total, elapsed)
    } catch (e5) {
      /* ignore */
    }
  }

  function spawnDm(d, now) {
    if (dmCanvas === null) return
    var w = dmW || dmCanvas.width
    var h = dmH || dmCanvas.height
    if (!(w > 0) || !(h > 0)) return
    var v = dmGeo && dmGeo.v > 0 ? dmGeo.v : dmSpeedNow()
    var mode = Number(d.mode) || 1
    var startT = Number(d.t) || 0
    var color = dmColorOf(d.color)
    // 7=高级弹幕（自带位置/动画 JSON）；8=代码弹幕、9=BAS弹幕（需要完整脚本运行时，不画）
    if (mode === 7) {
      // 高级弹幕用绝对像素坐标（相对播放器左上角）、字号=size 原始 px。
      // 只在 DOM 模式渲染；canvas 兜底直接跳过（宁可少画，也不把 JSON 当普通弹幕滚出来）。
      if (!dmDomMode) return
      var adv = dmParseAdv(String(d.text == null ? '' : d.text))
      if (!adv) return
      var advItem = {
        adv: true,
        fixed: false,
        text: adv.text,
        color: color,
        size: Math.max(10, Math.min(300, Number(d.size) || 25)),
        startT: startT,
        durSec: adv.dur,
        moveMs: adv.moveMs,
        rot: adv.rot,
        fam: adv.fam,
        pts: adv.pts,
      }
      dmActive.push(advItem)
      dmDomSpawnAdv(advItem, now)
      return
    }
    if (mode === 8 || mode === 9) return
    var text = String(d.text || '').trim()
    if (!text) return
    // 基准字号决定行高/轨道；实际字号按这条弹幕自己的 size 缩放（官方 size 以 25 为基准）
    var baseFont = dmFontPx(h)
    var fontSize = dmFontFor(h, d.size)
    var rawSize = Number(d.size) > 0 ? Number(d.size) : 25
    // DOM 路径的文字由 <span> 自己渲染，只需要宽度（measureText + 宽度缓存）；
    // 只有 canvas 兜底才需要预先烘出位图 sprite。
    var sprite = null
    var textW = 0
    if (dmDomMode) {
      textW = dmTextWidth(text, fontSize)
    } else {
      sprite = dmSpriteFor(text, fontSize, color)
      textW = sprite ? sprite.w : text.length * fontSize * 0.62
    }
    // 显示区域：只在上方 dmArea% 的画面里排弹幕（B站「显示区域」同义）。
    var bandH = Math.max(baseFont + 10, h * (num(st.dmArea, 100, 25, 100) / 100))
    // 官方 mode：4=底部固定、5=顶部固定；1/2/3=普通滚动。之前把 4 当滚动、把 6 当底部固定，是反的。
    if (mode === 4 || mode === 5) {
      var isTop = mode === 5
      var stacked = 0
      for (var fi = 0; fi < dmActive.length; fi += 1) {
        if (dmActive[fi].fixed === true && dmActive[fi].fixedTop === isTop) stacked += 1
      }
      var line = fontSize + 6
      var topY = isTop ? 6 + fontSize / 2 + stacked * line : bandH - 6 - fontSize / 2 - stacked * line
      if (isTop && topY > bandH * 0.5) return
      if (!isTop && topY < bandH * 0.5) return
      var fixedItem = {
        fixed: true,
        fixedTop: isTop,
        y: topY,
        w: textW,
        text: text,
        color: color,
        size: fontSize,
        rawSize: rawSize,
        sprite: sprite,
        // 固定弹幕按媒体时间计 4 秒（暂停时定住，恢复后接着计时）
        startT: startT,
      }
      dmActive.push(fixedItem)
      if (dmDomMode) dmDomAttachFixed(fixedItem, w)
      return
    }
    // 1/2/3 普通滚动；6（逆向弹幕）这里也按普通滚动处理（方向与官方相反，出现极少）
    var laneCount = Math.max(1, Math.floor((bandH - 20) / (baseFont + 8)))
    var lane = -1
    var laneStart = Math.floor(Math.random() * laneCount)
    for (var li = 0; li < laneCount; li += 1) {
      var cand = (laneStart + li) % laneCount
      var laneBusy = false
      for (var ai = 0; ai < dmActive.length; ai += 1) {
        var ad = dmActive[ai]
        if (ad.fixed !== false || ad.adv === true || ad.lane !== cand) continue
        var adX = w - v * (now - (ad.startT || 0))
        if (adX + (ad.w || 0) + 4 > w) {
          laneBusy = true
          break
        }
      }
      if (!laneBusy) {
        lane = cand
        break
      }
    }
    if (lane < 0) return
    // 滚动弹幕不保存自己的速度：位置只来自全局 v 与自己的数据时间 startT（= 弹幕时间戳）。
    // 几何变化（速度档/窗口/字号）时 dmRelayout 会统一改写 startT 保持当前 x。
    var rollItem = {
      fixed: false,
      lane: lane,
      y: 8 + lane * (baseFont + 8) + baseFont / 2,
      startT: startT,
      w: textW,
      text: text,
      color: color,
      size: fontSize,
      rawSize: rawSize,
      sprite: sprite,
    }
    dmActive.push(rollItem)
    if (dmDomMode) {
      dmDomMakeSpan(rollItem)
      dmDomRollApply(rollItem, now)
    }
  }

  /** now：本帧的媒体时钟（与 tickDanmaku 共用同一个值，避免一帧取两次时钟）。 */
  function renderDanmaku(now) {
    if (dmDomMode && dmLayer !== null) {
      dmRenderDom(now)
      return
    }
    if (dmCtx === null || dmCanvas === null) return
    var w = dmCanvas.width
    var h = dmCanvas.height
    var ctx = dmCtx
    ctx.clearRect(0, 0, w, h)
    // 当前生效的全局速度（速度档变化后 dmCheckGeom 已让 dmGeo 更新为新值）
    var v = dmGeo && dmGeo.v > 0 ? dmGeo.v : dmSpeedNow()
    dmLastFrame = Date.now()
    // 原地压缩数组（避免每帧 new Array 产生 GC 尖峰）
    var n = 0
    for (var i = 0; i < dmActive.length; i += 1) {
      var d = dmActive[i]
      var x
      if (d.fixed === true) {
        // 提前排程的固定弹幕：还没到点不画（保留到点再显示）
        if (now < (d.startT || 0)) {
          dmActive[n] = d
          n += 1
          continue
        }
        // 固定弹幕停留 4 秒（按媒体时间算）
        if (now - (d.startT || 0) > 4) continue
        // 顶部/底部固定弹幕：官方是水平居中的
        x = (w - (d.w || 0)) / 2
      } else {
        // 与 DOM 同一个位置函数：x(τ) = W − v·(τ − startT)，v 全屏唯一
        x = w - v * (now - (d.startT || 0))
        if (x + (d.w || 0) < 0) continue
      }
      var sp = d.sprite
      if (sp) {
        // 预渲染位图 1:1 贴上：每帧不再切字体 / 排版 / 描边
        ctx.drawImage(sp.canvas, x - sp.pad, d.y - sp.h / 2)
      } else {
        // 没有离屏 canvas 可用时的兜底：直接画文字
        ctx.textBaseline = 'middle'
        ctx.lineJoin = 'round'
        ctx.lineWidth = Math.max(1, Math.round((d.size || 16) / 14))
        ctx.strokeStyle = 'rgba(0,0,0,0.55)'
        ctx.font = 'normal ' + d.size + 'px sans-serif'
        ctx.strokeText(d.text, x, d.y)
        ctx.fillStyle = d.color
        ctx.fillText(d.text, x, d.y)
      }
      dmActive[n] = d
      n += 1
    }
    dmActive.length = n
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

  /** 底部 Mini Player：非播放页显示当前媒体，播放/暂停 + 点标题回播放页。 */
  function buildMiniPlayer(parent) {
    miniPlayerEl = el('div', 'dsbili-miniplayer')
    miniPlayerEl.id = 'dsbili-miniplayer'
    miniPlayerEl.setAttribute('data-show', '0')
    miniToggleBtn = el('button', 'dsbili-miniplay', '▶')
    miniToggleBtn.setAttribute('title', '播放 / 暂停')
    miniToggleBtn.addEventListener('click', function () {
      togglePlay()
    })
    var info = el('div', 'dsbili-miniinfo')
    miniTitleEl = el('div', 'dsbili-minititle', '未播放')
    miniTimeEl = el('div', 'dsbili-minitime', '--:-- / --:--')
    info.appendChild(miniTitleEl)
    info.appendChild(miniTimeEl)
    info.addEventListener('click', function () {
      if (panelSetTab) panelSetTab('play')
    })
    var openBtn = el('button', 'dsbili-miniopen', '播放页')
    openBtn.setAttribute('title', '回到播放页查看完整控制')
    openBtn.addEventListener('click', function () {
      if (panelSetTab) panelSetTab('play')
    })
    miniPlayerEl.appendChild(miniToggleBtn)
    miniPlayerEl.appendChild(info)
    miniPlayerEl.appendChild(openBtn)
    parent.appendChild(miniPlayerEl)
  }

  function updateMiniPlayer() {
    if (miniPlayerEl === null) return
    var show = !!(st.current && st.tab !== 'play')
    miniPlayerEl.setAttribute('data-show', show ? '1' : '0')
    if (!show) return
    if (miniToggleBtn !== null) miniToggleBtn.textContent = st.playing ? '⏸' : '▶'
    if (miniTitleEl !== null) {
      var title = st.current.title || '未播放'
      if (st.current.pgc) {
        if (st.current.section) title += ' · ' + (st.current.sectionTitle || '预告') + ' ' + (st.current.epLabel || '')
        else title += ' · ' + (st.current.epLabel || '第' + (st.current.epIndex || st.pid) + '话')
        if (st.current.trial) title += '（试看）'
      }
      if (isChargingPreview(st.current)) title = '【' + chargingPreviewText(st.current) + '】' + title
      miniTitleEl.textContent = title
    }
    if (miniTimeEl !== null) {
      var cur = videoTime()
      var dur = playbackDisplayDuration()
      miniTimeEl.textContent = formatTime(cur) + ' / ' + (dur > 0 ? formatTime(dur) : '--:--')
    }
  }

  function defaultPanelSize() {
    var vw = Number(global.innerWidth) || 1280
    var vh = Number(global.innerHeight) || 800
    return {
      w: Math.max(340, Math.min(420, vw - 24)),
      h: Math.max(420, Math.min(Math.round(vh * 0.86), 820)),
    }
  }

  /** 应用面板宽高（拖右下角缩放/重启恢复），并夹进视口。 */
  function applyPanelSize(size) {
    if (panel === null) return
    var d = defaultPanelSize()
    var w = isObj(size) ? Number(size.w) : 0
    var h = isObj(size) ? Number(size.h) : 0
    if (!(w > 0)) w = d.w
    if (!(h > 0)) h = d.h
    var vw = Number(global.innerWidth) || 1280
    var vh = Number(global.innerHeight) || 800
    w = Math.max(320, Math.min(w, vw - 24))
    h = Math.max(380, Math.min(h, vh - 24))
    st.panelSize = { w: Math.round(w), h: Math.round(h) }
    try {
      panel.style.width = Math.round(w) + 'px'
      panel.style.height = Math.round(h) + 'px'
    } catch (e) {
      /* ignore */
    }
  }

  function resetPanelSize() {
    st.panelSize = null
    applyPanelSize(null)
    persist()
  }

  /** 缩放时用 rAF 合并 pointermove，避免每个鼠标事件都触发两次布局。 */
  function schedulePanelResize(left, top, w, h) {
    pendingResize = { left: left, top: top, w: w, h: h }
    if (resizeRaf) return
    var flush = function () {
      resizeRaf = 0
      var p = pendingResize
      if (!p) return
      pendingResize = null
      applyPanelSize({ w: p.w, h: p.h })
      applyPanelPos({ left: p.left, top: p.top }, { w: p.w, h: p.h })
    }
    if (typeof global.requestAnimationFrame === 'function') resizeRaf = global.requestAnimationFrame(flush)
    else resizeRaf = global.setTimeout(flush, 16)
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
    miniNextBtn = miniNext
    miniNext.setAttribute('title', '下一支')
    miniNext.addEventListener('click', function (ev) {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
      nextNav()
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
    var headTitle = el('div', 'dsbili-head-title')
    headTitle.appendChild(el('span', 'dsbili-head-logo', '📺'))
    headTitle.appendChild(el('div', 'dsbili-title', 'B 站背景'))
    accountEl = el('div', 'dsbili-account dsbili-head-account')
    accountEl.id = 'dsbili-account'
    var close = el('div', 'dsbili-close', '✕')
    close.addEventListener('click', closePanel)
    head.appendChild(headTitle)
    head.appendChild(accountEl)
    head.appendChild(close)
    panel.appendChild(head)
    renderAccount()

    // ── 标题栏拖动：把设置面板拖到任意位置（关闭按钮除外），位置会记住 ──
    // 和缩放手柄同一套性能口径：pointermove 只记坐标，rAF 合并到每帧最多一次布局读取+写入；
    // 拖动期间打上 data-resizing（CSS 会临时关掉 14px 毛玻璃/阴影，并 contain:paint）。
    // 之前每个 pointermove 都读 offsetWidth/offsetHeight（强制布局）+ 立刻写 left/top，列表长时会掉帧。
    var panelDrag = null
    var panelDragRaf = 0
    function flushPanelDrag() {
      if (panelDragRaf) {
        try {
          if (typeof global.cancelAnimationFrame === 'function') global.cancelAnimationFrame(panelDragRaf)
          else global.clearTimeout(panelDragRaf)
        } catch (e0) {
          /* ignore */
        }
        panelDragRaf = 0
      }
      if (panelDrag === null || panelDrag.moved !== true) return
      var w = panel.offsetWidth || 300
      var h = panel.offsetHeight || 320
      var maxLeft = Math.max(0, (global.innerWidth || 0) - w)
      var maxTop = Math.max(0, (global.innerHeight || 0) - Math.min(h, 120))
      var minTop = Math.min(36, maxTop)
      var dx = panelDrag.lx - panelDrag.sx
      var dy = panelDrag.ly - panelDrag.sy
      var left = Math.max(0, Math.min(maxLeft, panelDrag.ox + dx))
      var top = Math.max(minTop, Math.min(maxTop, panelDrag.oy + dy))
      panel.style.left = Math.round(left) + 'px'
      panel.style.top = Math.round(top) + 'px'
      panel.style.right = 'auto'
    }
    function schedulePanelDrag() {
      if (panelDragRaf) return
      if (typeof global.requestAnimationFrame === 'function') panelDragRaf = global.requestAnimationFrame(flushPanelDrag)
      else panelDragRaf = global.setTimeout(flushPanelDrag, 16)
    }
    head.addEventListener('pointerdown', function (ev) {
      if (ev && typeof ev.button === 'number' && ev.button !== 0) return
      var target = ev && ev.target
      if (target && typeof target.closest === 'function' && target.closest('.dsbili-close, .dsbili-account-login, .dsbili-account-logout, .dsbili-account-avatar')) return
      var rect = typeof panel.getBoundingClientRect === 'function' ? panel.getBoundingClientRect() : { left: 0, top: 0 }
      panelDrag = { sx: ev ? ev.clientX : 0, sy: ev ? ev.clientY : 0, lx: ev ? ev.clientX : 0, ly: ev ? ev.clientY : 0, ox: rect.left, oy: rect.top, moved: false }
      try {
        if (head.setPointerCapture) head.setPointerCapture(ev.pointerId)
      } catch (e) {
        /* ignore */
      }
      if (panel) panel.setAttribute('data-dragging', '1')
    })
    head.addEventListener('pointermove', function (ev) {
      if (panelDrag === null || !ev) return
      panelDrag.lx = ev.clientX
      panelDrag.ly = ev.clientY
      if (!panelDrag.moved && (Math.abs(ev.clientX - panelDrag.sx) > 2 || Math.abs(ev.clientY - panelDrag.sy) > 2)) {
        panelDrag.moved = true
        // 拖动期间临时关掉毛玻璃/阴影（和缩放手柄一致）
        if (panel) panel.setAttribute('data-resizing', '1')
      }
      if (!panelDrag.moved) return
      schedulePanelDrag()
    })
    function endPanelDrag(ev) {
      if (panelDrag === null) return
      if (ev && typeof ev.clientX === 'number') {
        panelDrag.lx = ev.clientX
        panelDrag.ly = ev.clientY
      }
      // pointerup 之前可能还有一帧没落地：同步 flush 一次，位置才不会停在上一帧
      if (panelDrag.moved === true) flushPanelDrag()
      var moved = panelDrag.moved
      panelDrag = null
      try {
        if (head.releasePointerCapture && ev) head.releasePointerCapture(ev.pointerId)
      } catch (e) {
        /* ignore */
      }
      if (panel) {
        panel.removeAttribute('data-dragging')
        panel.removeAttribute('data-resizing')
      }
      if (moved) rememberPanelPos()
    }
    head.addEventListener('pointerup', endPanelDrag)
    head.addEventListener('pointercancel', endPanelDrag)

    // 扫码登录浮层（绝对定位覆盖面板，不占内容高度）
    qrOverlay = el('div', 'dsbili-qr-overlay')
    qrOverlay.id = 'dsbili-qr-overlay'
    panel.appendChild(qrOverlay)

    // ── App Shell：左侧导航 + 右侧内容 + 固定底部 Mini Player/状态 ──
    // 内部 id 仍用 queue（兼容旧状态），对外显示为「发现」。
    var TAB_DEFS = [
      { id: 'play', label: '播放', icon: '▶' },
      { id: 'queue', label: '发现', icon: '🧭' },
      { id: 'download', label: '下载', icon: '⬇' },
      { id: 'settings', label: '设置', icon: '⚙' },
    ]
    var shell = el('div', 'dsbili-shell')
    var nav = el('div', 'dsbili-nav')
    navEl = nav
    nav.setAttribute('role', 'tablist')
    var mainCol = el('div', 'dsbili-main')
    shell.appendChild(nav)
    shell.appendChild(mainCol)
    panel.appendChild(shell)

    var tabButtons = {}
    var panes = {}
    for (var ti = 0; ti < TAB_DEFS.length; ti += 1) {
      ;(function (def) {
        var btn = el('button', 'dsbili-navbtn')
        btn.setAttribute('data-tab', def.id)
        btn.setAttribute('role', 'tab')
        btn.setAttribute('title', def.label)
        btn.appendChild(el('span', 'dsbili-navicon', def.icon))
        btn.appendChild(el('span', 'dsbili-navlabel', def.label))
        btn.addEventListener('click', function () {
          setTab(def.id)
        })
        nav.appendChild(btn)
        tabButtons[def.id] = btn
      })(TAB_DEFS[ti])
    }

    // 底部「收起 / 展开」按钮：收起后导航只留小图标，展开恢复图标+文字。
    navToggleEl = el('button', 'dsbili-navtoggle')
    navToggleEl.id = 'dsbili-nav-toggle'
    navToggleEl.setAttribute('type', 'button')
    navToggleEl.setAttribute('aria-label', '收起侧边栏')
    navToggleEl.setAttribute('aria-expanded', 'true')
    navToggleEl.setAttribute('title', '收起侧边栏')
    navToggleEl.addEventListener('click', function () {
      toggleNavCollapsed()
    })
    nav.appendChild(navToggleEl)
    applyNavCollapsed()

    var bodyEl = el('div', 'dsbili-body')
    mainCol.appendChild(bodyEl)
    for (var pi = 0; pi < TAB_DEFS.length; pi += 1) {
      var paneEl = el('div', 'dsbili-pane')
      paneEl.setAttribute('data-tab', TAB_DEFS[pi].id)
      bodyEl.appendChild(paneEl)
      panes[TAB_DEFS[pi].id] = paneEl
    }
    function pane(id) {
      return panes[id] || panes.play
    }

    // 设置页分组：每组一个带标题/说明的卡片，组间留白，避免所有选项堆成一列不好找
    function settingsSection(id, title, hint) {
      var sec = el('section', 'dsbili-settings-section')
      sec.id = id
      var head = el('div', 'dsbili-settings-section-head')
      head.appendChild(el('span', 'dsbili-settings-section-title', title))
      if (hint) head.appendChild(el('span', 'dsbili-settings-section-hint', hint))
      sec.appendChild(head)
      pane('settings').appendChild(sec)
      return sec
    }
    var secLook = settingsSection('dsbili-settings-look', '外观', '显示方式、透明度、蒙版')
    var secPlay = settingsSection('dsbili-settings-play', '播放', '跳过片头片尾、弹幕')
    var secActions = settingsSection('dsbili-settings-actions', '快捷操作', '专注、清屏、静音墙纸')
    var secAbout = settingsSection('dsbili-settings-about', '插件信息', 'v' + str(cfg.version))

    // 底部固定区（Mini Player + 状态 + 说明）：不随视图滚动。
    var footWrap = el('div', 'dsbili-footer')
    panel.appendChild(footWrap)
    buildMiniPlayer(footWrap)

    // 面板八向缩放手柄：四边 + 四角都能拖，右下角保留可见握把。
    var resizeDirs = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']
    var sizeDrag = null
    for (var rdi = 0; rdi < resizeDirs.length; rdi += 1) {
      ;(function (dir) {
        var handle = el('div', 'dsbili-resize dsbili-resize-' + dir)
        handle.setAttribute('data-dir', dir)
        handle.setAttribute('title', '拖动调整面板大小（双击标题栏恢复默认）')
        panel.appendChild(handle)
        if (dir === 'se') resizeHandle = handle
        handle.addEventListener('pointerdown', function (ev) {
          if (ev && typeof ev.button === 'number' && ev.button !== 0) return
          if (ev && ev.preventDefault) ev.preventDefault()
          var rect = panel.getBoundingClientRect ? panel.getBoundingClientRect() : null
          sizeDrag = {
            sx: ev ? ev.clientX : 0,
            sy: ev ? ev.clientY : 0,
            left: rect ? rect.left : 0,
            top: rect ? rect.top : 0,
            w: panel.offsetWidth || (rect && rect.width) || 420,
            h: panel.offsetHeight || (rect && rect.height) || 600,
            dir: dir,
            handle: handle,
          }
          resizeFrameStats = { n: 0, slow: 0, last: 0 }
          panel.removeAttribute('data-resizing-lite')
          ;(function watchResizeFrames() {
            var stats = resizeFrameStats
            var tick = function (t) {
              if (resizeFrameStats !== stats) return
              if (stats.last > 0) {
                var dt = t - stats.last
                stats.n += 1
                if (dt > 28) stats.slow += 1
                if (stats.n >= 8 && stats.slow / stats.n > 0.35) {
                  panel.setAttribute('data-resizing-lite', '1')
                }
              }
              stats.last = t
              if (typeof global.requestAnimationFrame === 'function') global.requestAnimationFrame(tick)
            }
            if (typeof global.requestAnimationFrame === 'function') global.requestAnimationFrame(tick)
          })()
          try {
            if (handle.setPointerCapture) handle.setPointerCapture(ev.pointerId)
          } catch (e) {
            /* ignore */
          }
          panel.setAttribute('data-resizing', '1')
        })
        handle.addEventListener('pointermove', function (ev) {
          if (sizeDrag === null || !ev || sizeDrag.handle !== handle) return
          var dx = ev.clientX - sizeDrag.sx
          var dy = ev.clientY - sizeDrag.sy
          var left = sizeDrag.left
          var top = sizeDrag.top
          var w = sizeDrag.w
          var h = sizeDrag.h
          if (dir.indexOf('e') >= 0) w = sizeDrag.w + dx
          if (dir.indexOf('w') >= 0) {
            w = sizeDrag.w - dx
            left = sizeDrag.left + dx
          }
          if (dir.indexOf('s') >= 0) h = sizeDrag.h + dy
          if (dir.indexOf('n') >= 0) {
            h = sizeDrag.h - dy
            top = sizeDrag.top + dy
          }
          var vw = Number(global.innerWidth) || 1280
          var vh = Number(global.innerHeight) || 800
          w = Math.max(320, Math.min(w, vw - 24))
          h = Math.max(380, Math.min(h, vh - 24))
          if (dir.indexOf('w') >= 0) left = sizeDrag.left + (sizeDrag.w - w)
          if (dir.indexOf('n') >= 0) top = sizeDrag.top + (sizeDrag.h - h)
          left = Math.max(0, Math.min(left, vw - w))
          top = Math.max(36, Math.min(top, vh - h))
          schedulePanelResize(left, top, w, h)
        })
        function endSizeDrag(ev) {
          if (sizeDrag === null || sizeDrag.handle !== handle) return
          sizeDrag = null
          try {
            if (handle.releasePointerCapture && ev) handle.releasePointerCapture(ev.pointerId)
          } catch (e) {
            /* ignore */
          }
          panel.removeAttribute('data-resizing')
          panel.removeAttribute('data-resizing-lite')
          resizeFrameStats = null
          if (pendingResize) {
            var last = pendingResize
            pendingResize = null
            applyPanelSize({ w: last.w, h: last.h })
            applyPanelPos({ left: last.left, top: last.top }, { w: last.w, h: last.h })
          }
          if (st.panelPos) applyPanelPos(st.panelPos, st.panelSize)
          persist()
        }
        handle.addEventListener('pointerup', endSizeDrag)
        handle.addEventListener('pointercancel', endSizeDrag)
      })(resizeDirs[rdi])
    }
    head.addEventListener('dblclick', function () {
      resetPanelSize()
    })
    applyPanelSize(st.panelSize)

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
    /** 顶部输入 BV/视频链接：登录后先向宿主查账号最新断点，和启动恢复一致；其它输入仍按原手动语义。 */
    function playTypedInput() {
      var typed = String(inputEl.value || '').trim()
      var bvInput = !pgcRefOf(typed) && /[bB][vV][0-9A-Za-z]+/.test(typed)
      // 未登录/不是 BV 链接：仍按 pid=1 从头发起，不发送注定无效的账号查询。
      loadAndPlay(inputEl.value, { pid: 1, manual: true, accountResume: bvInput && st.loggedIn === true })
    }
    inputEl.addEventListener('keydown', function (ev) {
      if (ev && ev.key === 'Enter') playTypedInput()
    })
    var goBtn = el('button', 'dsbili-btn', '播放')
    goBtn.addEventListener('click', function () {
      playTypedInput()
    })
    inputRow.appendChild(inputEl)
    inputRow.appendChild(goBtn)
    pane('play').appendChild(inputRow)

    // 当前媒体卡（播放页顶部；其它页只在底部 Mini Player 显示当前媒体）
    var now = el('div', 'dsbili-now dsbili-now-top')
    nowLabelEl = el('div', 'dsbili-now-label', '未播放')
    titleEl = el('div', 'dsbili-now-title', '未播放')
    metaEl = el('div', 'dsbili-now-meta', '输入 BV 号 / 番剧链接开始')
    var nowTopLine = el('div', 'dsbili-now-topline')
    nowTopLine.appendChild(nowLabelEl)
    chargingBadgeEl = el('span', 'dsbili-charge-badge', '')
    chargingBadgeEl.id = 'dsbili-charge-badge'
    chargingBadgeEl.setAttribute('hidden', '')
    chargingBadgeEl.setAttribute('aria-label', '充电专属视频预览标志')
    nowTopLine.appendChild(chargingBadgeEl)
    now.appendChild(nowTopLine)
    now.appendChild(titleEl)
    now.appendChild(metaEl)
    now.setAttribute('title', '点击在浏览器打开该视频')
    now.addEventListener('click', function () {
      openCurrentVideo()
    })
    pane('play').appendChild(now)

    // 选集：播放页内折叠区（不再常驻顶部，展开才占空间）。
    episodeBox = el('div', 'dsbili-episode-box')
    episodeBox.setAttribute('data-open', st.episodeOpen === false ? '0' : '1')
    episodeBox.setAttribute('hidden', '')
    var epHead = el('button', 'dsbili-episode-head')
    epHead.id = 'dsbili-episode-head'
    episodeSummaryEl = el('span', 'dsbili-episode-summary', '选集')
    epHead.appendChild(episodeSummaryEl)
    epHead.appendChild(el('span', 'dsbili-episode-arrow', '▾'))
    epHead.addEventListener('click', function () {
      st.episodeOpen = st.episodeOpen === false
      applyEpisodeOpen()
      persist()
    })
    episodeBox.appendChild(epHead)
    pageWrap = el('div', 'dsbili-pages')
    pageWrap.setAttribute('hidden', '')
    episodeBox.appendChild(pageWrap)
    // 选集分组下拉：正片篇章 / PV·花絮分类 / 合集，同一时间只显示一个分组。
    sectionWrap = el('div', 'dsbili-episode-picker')
    sectionWrap.setAttribute('hidden', '')
    episodeBox.insertBefore(sectionWrap, pageWrap)
    episodePagerEl = el('div', 'dsbili-episode-pager')
    episodePagerEl.setAttribute('hidden', '')
    episodeBox.appendChild(episodePagerEl)
    // UP 主合集/播放列表（单个视频也能有 60 集合集）。
    collectionWrap = el('div', 'dsbili-pages dsbili-collection')
    collectionWrap.setAttribute('hidden', '')
    episodeBox.appendChild(collectionWrap)
    applyEpisodeOpen()

    // 进度条（可拖动 + 缓冲进度分层）。
    // 缓冲层画在滑轨底下（分段 span，一段 buffered 一个 span）：哪里没缓冲（空洞）一眼可见，
    // 缓冲卡住/断流能直接从进度条上看出来，不用翻状态排查。
    var progRow = el('div', 'dsbili-row')
    var progHead = el('div', 'dsbili-rowhead')
    progHead.appendChild(el('span', null, '进度'))
    progressTime = el('span', 'dsbili-valued', '0:00 / 0:00')
    progHead.appendChild(progressTime)
    // 实时帧率（每秒更新）：卡顿时能直接看到是不是解码/渲染掉帧
    fpsEl = el('span', 'dsbili-valued dsbili-fps', '')
    progHead.appendChild(fpsEl)
    var progressWrap = el('div', 'dsbili-progress')
    progressPlayed = el('div', 'dsbili-played') // 已播放填充(数据已被配额回收,纯视觉)
    progressWrap.appendChild(progressPlayed)
    progressBuffered = el('div', 'dsbili-buffered')
    progressWrap.appendChild(progressBuffered)
    progressSkipMarks = el('div', 'dsbili-skipmarks')
    progressWrap.appendChild(progressSkipMarks)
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
        var dragDur = playbackDisplayDuration()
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
        // 相对代理的单文件（番剧试看、普通视频平台预览、匿名 720p 等）在 dsh-app 下
        // 即使 seekable 看起来有值，转发层也可能吞掉 seek 的 Range 请求 → 拖动变从头播：
        // 统一跳过，松手后走 Blob 缓存兜底。
        var proxySingleDragging = isProxySingleFile()
        if (!proxySingleDragging && seekableEnd() > 0 && !(st.current && st.current.pgc === true && !st.hdEffective)) {
          try {
            resumeTimeHint = null
            st.resumeTarget = null
            video.currentTime = target
          } catch (e) {
            /* ignore */
          }
        }
      }
      if (progressTime !== null) {
        var dur = playbackDisplayDuration()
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
        if (previewClip) {
          // 预览局部窗口：已本地缓冲的后续窗可直接切过去；窗内原生跳，窗外的全新位置才现取。
          if (!previewNativeSeek(target) && !previewQueuedSeek(target, st.playing === true || previewClipAutoPlay === true)) {
            requestPreviewClip(target, st.playing === true || previewClipAutoPlay === true, false, 'seek')
          }
          persist()
          global.setTimeout(updateProgressUi, 160)
          return
        }
        if (st.hdEffective && dashPlayer !== null) {
          resumeTimeHint = null
          st.resumeTarget = null
          dashPlayer.seek(target)
        } else if (video !== null) {
          // 不可 seek 的源（匿名 720p 单文件经转发层）不赋值：赋值会被钳回 0 重头播。
          // 相对代理的单文件（番剧试看/回退、普通视频平台预览、匿名 720p）即使 seekable
          // 有值也可能被转发层吞 Range，统一走「按需整段缓存 Blob 再跳」这个稳定方式。
          if (seekableEnd() > 0 && !isProxySingleFile() && !(st.current && st.current.pgc === true && !st.hdEffective)) {
            try {
              resumeTimeHint = null
              st.resumeTarget = null
              video.currentTime = target
            } catch (e) {
              /* ignore */
            }
          } else if (seekViaBlob(target)) {
            // 已进入 Blob 缓存流程（已在缓存也是秒跳）。
          } else if (st.current && st.current.pgc === true) {
            setStatus('试看片段暂时无法拖动，请稍后重试', 'error')
          } else if (!st.current || st.current.hd === true) {
            // MSE 分轨（st.hdEffective 但 dashPlayer 暂不可用）或没当前视频：不谎称支持。
            setStatus('高清分轨还在缓冲，稍等再拖动', '')
          } else {
            // 单文件但环境不支持 fetch/Blob（旧内核/旧宿主）：如实告知，不叫用户白登录。
            setStatus('当前环境单文件预览无法拖动进度（缺少本地缓存能力）', 'error')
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
    previewBufferInfoEl = el('div', 'dsbili-buffer-info', '')
    previewBufferInfoEl.setAttribute('title', '进度条上浅色的已缓冲部分＝本机已取回、可以立刻播放和跳转的窗口（当前目标起约 5 分钟，受 32MB 上限约束）；不含仅网络还在下载的部分。网络波动时先用这段继续播。')
    previewBufferInfoEl.setAttribute('hidden', '')
    progRow.appendChild(previewBufferInfoEl)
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
    // 画质按钮多到一行放不下时横向滚动，悬停滚轮同样可滚。
    bindHorizontalWheel(qualityWrap)
    pane('play').appendChild(hdRow)
    pane('play').appendChild(qualityWrap)

    // 弹幕 / 列表连播 / 单曲循环同一行（都属于播放开关）。
    var dmRow = el('div', 'dsbili-btnrow')
    dmBtn = el('button', 'dsbili-btn', '💬 弹幕')
    dmBtn.id = 'dsbili-dm-btn'
    dmBtn.setAttribute('title', '在视频上渲染滚动弹幕（随播放进度滚动，可随时开关）')
    dmBtn.setAttribute('data-on', st.dm ? '1' : '0')
    dmBtn.addEventListener('click', toggleDanmaku)
    carouselBtn = el('button', 'dsbili-btn', '🔁 列表连播')
    carouselBtn.setAttribute('title', '放完当前视频自动播列表下一支（与「单曲循环」互斥）')
    carouselBtn.addEventListener('click', toggleCarousel)
    loopBtn = el('button', 'dsbili-btn', '🔂 单曲循环')
    loopBtn.id = 'dsbili-loop-btn'
    loopBtn.setAttribute('title', '当前视频放完从头再播（与「列表连播」互斥）')
    loopBtn.addEventListener('click', toggleLoop)
    dmRow.appendChild(dmBtn)
    dmRow.appendChild(carouselBtn)
    dmRow.appendChild(loopBtn)
    pane('play').appendChild(dmRow)
    // 选集折叠区放在播放控制之后：默认收起状态只占一行摘要。
    pane('play').appendChild(episodeBox)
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
    prevBtn.addEventListener('click', prevNav)
    nextBtn = el('button', 'dsbili-btn', '⏭ 下一支')
    nextBtn.addEventListener('click', nextNav)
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
    secLook.appendChild(rowFit)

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
    secActions.appendChild(focusRow)

    // 倍速
    var rateRow = el('div', 'dsbili-row')
    var rateHead = el('div', 'dsbili-rowhead')
    rateHead.appendChild(el('span', null, '倍速'))
    rateVal = el('span', 'dsbili-valued', String(st.rate) + 'x')
    rateHead.appendChild(rateVal)
    var rateTicks = el('div', 'dsbili-rate-ticks')
    var rateOptions = [0.5, 0.75, 1, 1.25, 1.5, 2]
    rateButtons = []
    for (var ri = 0; ri < rateOptions.length; ri += 1) {
      ;(function (rate) {
        var tick = el('span', 'dsbili-rate-tick', String(rate) + 'x')
        tick.setAttribute('data-rate', String(rate))
        // 刻度按数值比例定位（不是等距）：0.5→0%，2→100%，1x 才能在滑块正上方。
        tick.style.left = ((rate - 0.5) / (2 - 0.5)) * 100 + '%'
        if (rate === 0.5) tick.setAttribute('data-edge', 'first')
        else if (rate === 2) tick.setAttribute('data-edge', 'last')
        tick.addEventListener('click', function () {
          setRate(rate)
        })
        rateTicks.appendChild(tick)
        rateButtons.push(tick)
      })(rateOptions[ri])
    }
    rateRange = el('input', 'dsbili-range dsbili-rate-range')
    rateRange.type = 'range'
    rateRange.min = '0.5'
    rateRange.max = '2'
    rateRange.step = '0.25'
    rateRange.value = String(st.rate)
    rateRange.setAttribute('title', '拖拽调整倍速（0.5x ~ 2x）')
    rateRange.addEventListener('input', function () {
      setRate(Number(rateRange.value))
    })
    rateRow.appendChild(rateHead)
    rateRow.appendChild(rateTicks)
    rateRow.appendChild(rateRange)
    pane('play').appendChild(rateRow)

    var refreshBtn = el('button', 'dsbili-btn', '🔄')
    refreshBtn.id = 'dsbili-refresh-btn'
    refreshBtn.setAttribute('title', '重新拉取当前来源（热门/排行榜/首页推荐/番剧）的列表')
    refreshBtn.addEventListener('click', function () {
      st.index = -1
      if (st.source === 'pgc') st.pgcPage = st.pgcPage || 1
      loadQueue()
      persist()
    })

    var row4 = el('div', 'dsbili-btnrow')
    srcPopular = el('button', 'dsbili-btn', '热门')
    srcPopular.id = 'dsbili-src-popular'
    srcPopular.addEventListener('click', function () {
      st.source = 'popular'
      st.sourcePicked = true
      st.index = -1
      clearViewQueue()
      syncButtons()
      loadQueue()
      persist()
    })
    srcRanking = el('button', 'dsbili-btn', '排行')
    srcRanking.id = 'dsbili-src-ranking'
    srcRanking.addEventListener('click', function () {
      st.source = 'ranking'
      st.sourcePicked = true
      st.index = -1
      clearViewQueue()
      syncButtons()
      loadQueue()
      persist()
    })
    srcDanceUp = el('button', 'dsbili-btn', '宅舞')
    srcDanceUp.id = 'dsbili-src-danceup'
    srcDanceUp.setAttribute('title', '宅舞区：按 宅舞/翻跳 搜索完整舞蹈投稿；时长 45s~20min、每个 UP主最多 2 条')
    srcDanceUp.addEventListener('click', function () {
      st.source = 'danceup'
      st.sourcePicked = true
      st.index = -1
      clearViewQueue()
      syncButtons()
      loadQueue()
      persist()
    })
    srcFeed = el('button', 'dsbili-btn', '推荐')
    srcFeed.id = 'dsbili-src-feed'
    srcFeed.setAttribute('title', '登录后可用：账号首页推荐（需先扫码登录）')
    srcFeed.addEventListener('click', function () {
      if (!st.loggedIn) {
        setStatus('首页推荐需先登录（点“账号”→“二维码登录”）', 'error')
        return
      }
      st.source = 'feed'
      st.sourcePicked = true
      st.index = -1
      clearViewQueue()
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
      clearViewQueue()
      syncButtons()
      loadQueue()
      persist()
    })
    row4.appendChild(srcFeed)
    row4.appendChild(srcPopular)
    row4.appendChild(srcRanking)
    row4.appendChild(srcPgc)
    row4.appendChild(srcDanceUp)
    row4.appendChild(refreshBtn)
    // 宅舞区排序：只有来源=宅舞区时才显示，不再常驻一行。
    var row4b = el('div', 'dsbili-btnrow')
    row4b.setAttribute('hidden', '')
    srcDanceUpSortWrap = row4b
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
    // 倍速紧跟在音量下面（滑动条 + 刻度），不再占底部两行按钮。
    pane('play').insertBefore(rateRow, hdRow)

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
    secLook.appendChild(surfRow)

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
    secLook.appendChild(veilRow)

    // ── 自动跳过片头片尾：总开关；片头广告 / 片尾推荐（一行，各带 ? 说明）；自定义片头/片尾时长 ──
    var skipRow = el('div', 'dsbili-row dsbili-skiprow')

    // 总开关
    var skipTop = el('div', 'dsbili-skip-top')
    var skipLabel = el('label', 'dsbili-skip-label dsbili-skip-master')
    skipToggle = el('input', 'dsbili-checkbox')
    skipToggle.type = 'checkbox'
    skipToggle.id = 'dsbili-skip-toggle'
    skipToggle.checked = st.skipIntro === true
    skipToggle.addEventListener('change', function () {
      st.skipIntro = skipToggle.checked === true
      resetSkipFlags()
      persist()
    })
    skipLabel.appendChild(skipToggle)
    skipLabel.appendChild(el('span', null, '自动跳过片头片尾'))
    skipTop.appendChild(skipLabel)
    skipTop.appendChild(helpDot('按 B 站官方给每集标记的片头（op）/ 片尾（ed）区间自动跳过；没有官方标记的集可在下方勾选「片头时长 / 片尾时长」自定义。只在 DASH 分轨播放时生效。'))
    skipRow.appendChild(skipTop)

    // 附加项：片头广告 / 片尾推荐，同一行，各带一个小问号
    var skipOpts = el('div', 'dsbili-skipopts')

    var skipAdLabel = el('label', 'dsbili-skip-label')
    skipAdToggle = el('input', 'dsbili-checkbox')
    skipAdToggle.type = 'checkbox'
    skipAdToggle.id = 'dsbili-skip-ad-toggle'
    skipAdToggle.checked = st.skipAd !== false
    skipAdToggle.addEventListener('change', function () {
      st.skipAd = skipAdToggle.checked === true
      resetSkipFlags()
      persist()
    })
    skipAdLabel.appendChild(skipAdToggle)
    skipAdLabel.appendChild(el('span', null, '片头广告'))
    skipOpts.appendChild(skipAdLabel)
    skipOpts.appendChild(helpDot('连同片头前的广告 / 前情提要一起跳过：从本集开头直接跳到片头结束。关闭后：开头广告照常播，到片头开始点仍会跳过片头本身。'))

    var skipRecLabel = el('label', 'dsbili-skip-label')
    skipRecToggle = el('input', 'dsbili-checkbox')
    skipRecToggle.type = 'checkbox'
    skipRecToggle.id = 'dsbili-skip-rec-toggle'
    skipRecToggle.checked = st.skipRec !== false
    skipRecToggle.addEventListener('change', function () {
      st.skipRec = skipRecToggle.checked === true
      resetSkipFlags()
      persist()
    })
    skipRecLabel.appendChild(skipRecToggle)
    skipRecLabel.appendChild(el('span', null, '片尾推荐'))
    skipOpts.appendChild(skipRecLabel)
    skipOpts.appendChild(helpDot('连同片尾后的下集预告 / 推荐一起跳过：进入片尾时直接进下一集（连播 / 循环照常）。关闭后：只跳过片尾本身，片尾后的推荐会照常播完再进下一集。'))
    skipRow.appendChild(skipOpts)

    // 自定义时长：前面的复选框 = 启用自定义（覆盖官方标记）；输入框后的 + = 把当前播放位置填进来
    var skipCustom = el('div', 'dsbili-skipcustom')

    var skipIntroRow = el('div', 'dsbili-skiprowline')
    var skipIntroLabel = el('label', 'dsbili-skip-label')
    skipIntroLabel.setAttribute('title', '勾选后改用这里的自定义片头时长（覆盖官方标记，从本集开头算起）')
    skipCustomIntroToggle = el('input', 'dsbili-checkbox')
    skipCustomIntroToggle.type = 'checkbox'
    skipCustomIntroToggle.id = 'dsbili-custom-intro-toggle'
    skipCustomIntroToggle.checked = st.customIntro === true
    skipCustomIntroToggle.addEventListener('change', function () {
      st.customIntro = skipCustomIntroToggle.checked === true
      resetSkipFlags()
      persist()
    })
    skipIntroLabel.appendChild(skipCustomIntroToggle)
    skipIntroLabel.appendChild(el('span', null, '片头时长'))
    skipIntroRow.appendChild(skipIntroLabel)

    skipIntroInput = el('input', 'dsbili-skipnum-input')
    skipIntroInput.type = 'number'
    skipIntroInput.id = 'dsbili-skip-intro'
    skipIntroInput.min = '0'
    skipIntroInput.max = '3600'
    skipIntroInput.step = '1'
    skipIntroInput.value = String(Math.round(st.skipIntroSec))
    skipIntroInput.setAttribute('title', '自定义片头时长（秒）：勾选左边复选框后才生效，覆盖官方片头标记')
    skipIntroInput.addEventListener('change', function () {
      st.skipIntroSec = clampNum(skipIntroInput.value, 0, 3600)
      skipIntroInput.value = String(st.skipIntroSec)
      resetSkipFlags()
      persist()
    })
    skipIntroRow.appendChild(skipIntroInput)
    skipIntroRow.appendChild(el('span', 'dsbili-skipunit', '秒'))

    var skipIntroAdd = el('button', 'dsbili-skipadd-btn', '+')
    skipIntroAdd.type = 'button'
    skipIntroAdd.id = 'dsbili-skip-intro-add'
    skipIntroAdd.setAttribute('title', '添加当前时间为片头')
    skipIntroAdd.setAttribute('aria-label', '添加当前时间为片头')
    skipIntroAdd.addEventListener('click', function () {
      var vt = null
      try {
      if (video !== null && isFinite(video.currentTime) && video.currentTime >= 0) vt = Number(video.currentTime)
      } catch (e) {
        vt = null
      }
      if (vt === null) {
        setStatus('还没有播放中的视频，无法取当前时间', 'error')
        return
      }
      st.skipIntroSec = clampNum(Math.round(vt), 0, 3600)
      st.customIntro = true
      skipIntroInput.value = String(st.skipIntroSec)
      if (skipCustomIntroToggle !== null) skipCustomIntroToggle.checked = true
      resetSkipFlags()
      persist()
      setStatus('已把当前时间 ' + formatTime(st.skipIntroSec) + ' 设为片头时长（自定义）', 'ok')
    })
    skipIntroRow.appendChild(skipIntroAdd)
    skipCustom.appendChild(skipIntroRow)

    var skipOutroRow = el('div', 'dsbili-skiprowline')
    var skipOutroLabel = el('label', 'dsbili-skip-label')
    skipOutroLabel.setAttribute('title', '勾选后改用这里的自定义片尾时长（覆盖官方标记，从结尾往前算）')
    skipCustomOutroToggle = el('input', 'dsbili-checkbox')
    skipCustomOutroToggle.type = 'checkbox'
    skipCustomOutroToggle.id = 'dsbili-custom-outro-toggle'
    skipCustomOutroToggle.checked = st.customOutro === true
    skipCustomOutroToggle.addEventListener('change', function () {
      st.customOutro = skipCustomOutroToggle.checked === true
      resetSkipFlags()
      persist()
    })
    skipOutroLabel.appendChild(skipCustomOutroToggle)
    skipOutroLabel.appendChild(el('span', null, '片尾时长'))
    skipOutroRow.appendChild(skipOutroLabel)

    skipOutroInput = el('input', 'dsbili-skipnum-input')
    skipOutroInput.type = 'number'
    skipOutroInput.id = 'dsbili-skip-outro'
    skipOutroInput.min = '0'
    skipOutroInput.max = '3600'
    skipOutroInput.step = '1'
    skipOutroInput.value = String(Math.round(st.skipOutroSec))
    skipOutroInput.setAttribute('title', '自定义片尾时长（秒）：勾选左边复选框后才生效，覆盖官方片尾标记；到「总时长 − 该秒数」时直接进下一集')
    skipOutroInput.addEventListener('change', function () {
      st.skipOutroSec = clampNum(skipOutroInput.value, 0, 3600)
      skipOutroInput.value = String(st.skipOutroSec)
      resetSkipFlags()
      persist()
    })
    skipOutroRow.appendChild(skipOutroInput)
    skipOutroRow.appendChild(el('span', 'dsbili-skipunit', '秒'))

    var skipOutroAdd = el('button', 'dsbili-skipadd-btn', '+')
    skipOutroAdd.type = 'button'
    skipOutroAdd.id = 'dsbili-skip-outro-add'
    skipOutroAdd.setAttribute('title', '添加当前时间为片尾')
    skipOutroAdd.setAttribute('aria-label', '添加当前时间为片尾')
    skipOutroAdd.addEventListener('click', function () {
      var vt = null
      var vdur = 0
      try {
        if (video !== null && isFinite(video.currentTime) && video.currentTime >= 0) vt = videoTime()
        vdur = playbackDisplayDuration()
      } catch (e) {
        vt = null
        vdur = 0
      }
      if (vdur <= 0) vdur = Number(st.duration) || 0
      if (vt === null || !(vdur > 0)) {
        setStatus('还没有可用的视频时长，无法计算片尾时长', 'error')
        return
      }
      if (vt >= vdur - 1) {
        setStatus('已到结尾附近，无法把当前位置设为片尾时长', 'error')
        return
      }
      // 「片尾时长」是从结尾往前算的秒数：填入 总时长 − 当前位置（等价于把当前位置设为片尾起点）
      st.skipOutroSec = clampNum(Math.round(vdur - vt), 1, 3600)
      st.customOutro = true
      skipOutroInput.value = String(st.skipOutroSec)
      if (skipCustomOutroToggle !== null) skipCustomOutroToggle.checked = true
      resetSkipFlags()
      persist()
      setStatus('已把当前时间起算到结尾的 ' + formatTime(st.skipOutroSec) + ' 设为片尾时长（自定义）', 'ok')
    })
    skipOutroRow.appendChild(skipOutroAdd)
    skipCustom.appendChild(skipOutroRow)

    skipRow.appendChild(skipCustom)
    secPlay.appendChild(skipRow)

    // ── 弹幕外观（对齐 B 站播放器：字号 / 不透明度 / 速度 / 显示区域）──
    var dmSettingsHead = el('div', 'dsbili-rowhead')
    dmSettingsHead.appendChild(el('span', null, '弹幕设置'))
    var dmHint = el('span', 'dsbili-valued', '跟随画面比例')
    dmSettingsHead.appendChild(dmHint)
    secPlay.appendChild(dmSettingsHead)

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
    secPlay.appendChild(dmSizeRow)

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
    secPlay.appendChild(dmOpacityRow)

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
    secPlay.appendChild(dmSpeedRow)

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
    secPlay.appendChild(dmAreaRow)
    syncDmSettings()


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
    secAbout.appendChild(aboutRow)

    updateStatusEl = el('div', 'dsbili-status dsbili-update-status', '')
    updateStatusEl.setAttribute('data-level', '')
    secAbout.appendChild(updateStatusEl)
    renderUpdateInfo()

    // 来源切换 + 列表（row3 播放模式已移到播放页）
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
    startFpsMeter()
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
        // 关闭工具时把「当时看到哪儿」也同步到账号（之前只有本地 state 用了 keepalive）。
        try {
          reportProgress(true, !!(video && video.ended === true))
        } catch (e) {
          /* ignore */
        }
        flushState()
      })
      global.addEventListener('pagehide', function () {
        try {
          reportProgress(true, !!(video && video.ended === true))
        } catch (e) {
          /* ignore */
        }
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
        // 窗口变小：面板尺寸/位置重新夹进视口，避免右/下边被裁。
        if (panel !== null && st.panelSize) applyPanelSize(st.panelSize)
        if (panel !== null && st.panelPos) applyPanelPos(st.panelPos)
      })
    } catch (e) {
      /* ignore */
    }
    global.__DSH_BILI_BG_API__ = {
      state: st,
      previewDiag: function () { return { stage: previewDiag.stage, error: previewDiag.error, fallback: previewDiag.fallback, busy: previewClipBusy, wanted: previewClipWanted ? previewClipWanted.target : null, pendingLogical: previewPendingLogical, sourceDur: previewSourceDuration, clip: previewClip ? { off: previewClip.offsetSec, dur: previewClip.nativeDuration, source: previewClip.sourceDuration, next: previewClip.nextTarget, reachesEnd: previewClip.reachesSourceEnd, url: previewClip.url } : null, ctrl: !!previewClipCtrl, indexCached: !!(previewIndexCache && previewIndexCache.info), indexPromise: !!(previewIndexCache && previewIndexCache.promise), indexUnsupported: !!(previewIndexCache && previewIndexCache.unsupported), buffer: { queued: previewClipQueue.map(function (one) { return { off: one.clip.offsetSec, dur: one.clip.nativeDuration, bytes: one.clip.bytes, reachesEnd: one.clip.reachesSourceEnd, url: one.url } }), bytes: previewBufferQueuedBytes(), inflightBytes: previewBufferInflightBytes, budgetUsed: previewBufferBudgetUsed(), limitSec: PREVIEW_BUFFER_AHEAD_SEC, limitBytes: PREVIEW_BUFFER_BYTE_LIMIT, prefetching: !!previewBufferCtrl, waiting: previewContinueWaiting, retryAt: previewBufferRetryAt, error: previewDiag.bufferError } } },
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
        else if (previewClip) {
          if (!previewNativeSeek(target) && !previewQueuedSeek(target, st.playing === true || previewClipAutoPlay === true)) {
            requestPreviewClip(target, st.playing === true || previewClipAutoPlay === true, false, 'seek')
          }
          updateProgressUi()
        }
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
        revokeBlobSeek()
        if (endWatchTimer !== null) {
          try {
            global.clearInterval(endWatchTimer)
          } catch (e) {
            /* ignore */
          }
          endWatchTimer = null
        }
        if (fpsTimer !== null) {
          try {
            global.clearInterval(fpsTimer)
          } catch (e) {
            /* ignore */
          }
          fpsTimer = null
          fpsLast = null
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
