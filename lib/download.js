/**
 * dsh-bili-bg — 视频下载（宿主侧）。
 *
 * 把「正在播放 / 已解析」的视频整支 mp4 下载到本地下载目录（不再套子目录）。
 * 只用 node: 内建 + lib/bili.js，不引入任何外部依赖：
 *   · `resolveBvid` 拿元数据（title/cid/时长/作者），`resolvePlay` 拿 CDN mp4 直链；
 *   · 流式写入 `<文件名>.part` 临时文件，完成后再 rename 成正式 mp4（原子化，
 *     失败不留下半成品）；重定向最多跟 3 跳（CDN 常态）；
 *   · 并发最多 2 个，其余排队；任务只存内存，保留最近 50 个；
 *   · 任何失败都落到任务 status:'error' + 可读 error，绝不抛未处理异常。
 *
 * 文件命名：清理后的 title + `-<bvid>` + .mp4，重名自动追加 `-2`/`-3`…
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { resolveBvid, resolvePlay, resolveDash, resolvePgc, resolvePgcPlay, parseBiliInput, qualityHeight, UA, REFERER } from './bili.js'

const MAX_CONCURRENT = 2
const MAX_TASKS = 50
const MAX_REDIRECTS = 3

/** Windows 注册表里「下载」文件夹的 GUID（KnownFolder Downloads）。 */
const DOWNLOADS_FOLDER_GUID = '{374DE290-123F-4565-9164-39C4925E467B}'

/**
 * Windows 上取真实的「下载」目录。
 *
 * 不能只拼 `os.homedir()/Downloads`：用户可能把下载夹重定向到别的盘
 * （本机就是 `F:\Downloads`，`C:\Users\...\Downloads` 根本不存在）。
 * 优先读 User Shell Folders（会解析 %USERPROFILE% 之类的变量），再退回 Shell Folders。
 */
/** 注册表解析结果按进程缓存（子进程有启动开销，别在每次路由里重查）。 */
let cachedWinDownloads = ''

/** 注册表里「下载」文件夹的值（KnownFolder Downloads GUID）。 */
const SHELL_FOLDERS_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders'

/**
 * Windows 上取真实的「下载」目录。
 *
 * 不能只拼 `os.homedir()/Downloads`：用户可能把下载夹重定向到别的盘
 * （本机就是 `F:\Downloads`，`C:\Users\...\Downloads` 根本不存在）。
 *
 * 用 PowerShell 读注册表并**显式把控制台输出钉成 UTF-8**：reg.exe 的输出走系统
 * 代码页（中文系统 GBK），路径里带中文会被 Node 按 UTF-8 解码成乱码，进而把
 * 文件存进乱码目录。PowerShell 方案与系统区域设置无关。
 */
function windowsDownloadsDir() {
  if (cachedWinDownloads) return cachedWinDownloads
  try {
    const script =
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ` +
      `$v = (Get-ItemProperty -LiteralPath '${SHELL_FOLDERS_KEY}' -ErrorAction Stop).'{${DOWNLOADS_FOLDER_GUID.slice(1, -1)}}'; ` +
      `[Console]::Out.Write($v)`
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5000,
    })
    if (r.status === 0 && r.stdout) {
      const expanded = r.stdout
        .trim()
        .replace(/%([^%]+)%/g, (whole, name) => process.env[name] || whole)
      if (expanded && fs.existsSync(expanded)) {
        cachedWinDownloads = expanded
        return expanded
      }
    }
  } catch {
    /* 走后面的回退 */
  }
  return ''
}

/** 保存对话框的默认目录：系统下载 KnownFolder 根目录（如 F:\Downloads），读不到则退回保存基目录。 */
function dialogDefaultDir(homeDir) {
  if (process.platform === 'win32') {
    const real = windowsDownloadsDir()
    if (real) return real
  }
  return resolveDownloadsBase(homeDir)
}

/** 下载根目录：DSH_BILI_DOWNLOAD_DIR（显式覆盖）→ 真实系统下载目录 → 常见位置 → $DSH_HOME/downloads。 */
function resolveDownloadsBase(dir) {
  // 显式覆盖（测试用临时目录；也方便用户以后自定义保存位置）
  const override = process.env.DSH_BILI_DOWNLOAD_DIR
  if (override && override.trim()) return override.trim()
  if (process.platform === 'win32') {
    const real = windowsDownloadsDir()
    if (real) return real
  }
  try {
    const dl = path.join(os.homedir(), 'Downloads')
    if (fs.existsSync(dl)) return dl
  } catch {
    /* ignore */
  }
  return path.join(dir, 'downloads')
}

/** 清理标题中的文件名非法字符与控制字符，折叠空白，截到 ~80 字。 */
function sanitizeFilename(title) {  let s = String(title || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (s.length > 80) s = s.slice(0, 80).trim()
  return s || 'video'
}

/** 秒 → m:ss / h:mm:ss（下载任务 note 里的「试看 6:00 / 正片 23:46」用）。 */
function clockText(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  const mm = m < 10 ? `0${m}` : String(m)
  const ss = r < 10 ? `0${r}` : String(r)
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`
}

/**
 * 把用户填的保存目录展开成绝对路径：支持 `~`、`%VAR%`（Windows）与 `$VAR`。
 * 相对路径原样返回，由调用方拒绝（相对路径在宿主 cwd 下会存到莫名其妙的地方）。
 */
export function expandDir(raw) {
  let s = String(raw || '').trim()
  if (!s) return ''
  // 首尾的引号是复制粘贴路径时常见的残留
  if (/^["'].*["']$/.test(s)) s = s.slice(1, -1).trim()
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(1).replace(/^[\\/]/, ''))
  s = s.replace(/%([^%]+)%/g, (whole, name) => process.env[name] || whole)
  s = s.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, a, b) => process.env[a || b] || whole)
  return s
}

/**
 * 避免覆盖：已存在则追加 -2、-3… 直到不冲突。ext 可指定（默认 .mp4）。
 */
function uniquePath(dir, base, ext) {
  const e = ext || '.mp4'
  let f = path.join(dir, base + e)
  let n = 2
  while (fs.existsSync(f)) {
    f = path.join(dir, `${base}-${n}${e}`)
    n += 1
  }
  return f
}

/**
 * 从 DASH 分轨里挑出要下载的视频/音频轨。
 * @param {{video:Array, audio:Array}} dash normalizeDash 结果
 * @param {{videoIndex?: number, audioIndex?: number, height?: number}} want
 */
export function pickDashTracks(dash, want = {}) {
  if (!dash || !Array.isArray(dash.video) || !dash.video.length) return null
  const videos = dash.video
  let video = null
  if (isFinite(Number(want.videoIndex)) && videos[Number(want.videoIndex)]) {
    video = videos[Number(want.videoIndex)]
  }
  if (!video && isFinite(Number(want.height)) && Number(want.height) > 0) {
    // 同高度优先 H.264（兼容性最好），再按码率
    const sameHeight = videos.filter((t) => Number(t.height) === Number(want.height))
    const pool = sameHeight.length ? sameHeight : videos
    video = pool.slice().sort((a, b) => {
      const rank = (c) => (/^avc1|^avc3/i.test(String(c || '')) ? 0 : /^hvc1|^hev1/i.test(String(c || '')) ? 1 : /^av01/i.test(String(c || '')) ? 2 : 3)
      const d = rank(a.codecs) - rank(b.codecs)
      if (d !== 0) return d
      return (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0)
    })[0]
  }
  if (!video) {
    // 默认取 ≤1080p 里最高的一条
    const sorted = videos.slice().sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0))
    video = sorted.find((t) => Number(t.height) <= 1080) || sorted[0]
  }
  const audios = Array.isArray(dash.audio) ? dash.audio : []
  let audio = null
  if (isFinite(Number(want.audioIndex)) && audios[Number(want.audioIndex)]) {
    audio = audios[Number(want.audioIndex)]
  }
  if (!audio && audios.length) {
    audio = audios.slice().sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0]
  }
  return { video, audio }
}

/** 候选 ffmpeg 路径由 lib/ffmpeg.js 统一负责（含本插件管理的一键下载版本）。 */
import { findFfmpeg } from './ffmpeg.js'
export { findFfmpeg }

/** 用 ffmpeg -c copy 把视频轨+音频轨合轨成单个 mp4（不重新编码）。 */
function muxWithFfmpeg(ffmpeg, videoFile, audioFile, outFile) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(
        ffmpeg,
        [
          '-y',
          '-loglevel',
          'error',
          '-i',
          videoFile,
          '-i',
          audioFile,
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          outFile,
        ],
        { windowsHide: true, stdio: 'ignore' },
      )
    } catch (e) {
      reject(e)
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      reject(new Error('ffmpeg 合轨超时'))
    }, 10 * 60 * 1000)
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`ffmpeg 合轨失败（退出码 ${code}）`))
    })
  })
}

/**
 * 用 ffmpeg 从整段 mp4 里抽出音轨写成 .m4a（不重新编码；个别非 AAC 音轨退回 aac 编码）。
 * 只有「只下音频」且拿不到独立音频轨时才走这里。
 */
function extractAudioWithFfmpeg(ffmpeg, inFile, outFile) {
  const runOnce = (codecArgs) =>
    new Promise((resolve, reject) => {
      let child
      try {
        child = spawn(
          ffmpeg,
          ['-y', '-loglevel', 'error', '-i', inFile, '-vn', '-map', '0:a:0', ...codecArgs, '-movflags', '+faststart', outFile],
          { windowsHide: true, stdio: 'ignore' },
        )
      } catch (e) {
        reject(e)
        return
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
        reject(new Error('ffmpeg 提取音频超时'))
      }, 10 * 60 * 1000)
      child.on('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new Error(`ffmpeg 提取音频失败（退出码 ${code}）`))
      })
    })
  return runOnce(['-c:a', 'copy']).catch(() => runOnce(['-c:a', 'aac', '-b:a', '192k']))
}

/**
 * 下载器工厂：绑定一个 DSH home 目录，返回 startDownload / listDownloads /
 * getDownload / getDownloadDir。任务状态只存内存（进度/错误/完成均不进落盘）。
 * @param {string} homeDir
 * @param {{getCookie?: () => string}} [options] getCookie 供按播放画质解析 DASH 分轨
 */
export function createDownloader(homeDir, options = {}) {
  const tasks = new Map()
  const order = []
  const queue = []
  const running = new Set()
  let counter = 0

  // 默认直接落在「下载」目录本身（不再套一层 DSH-B站背景 子目录）：
  // 用户要的就是 `F:\Downloads\<标题>-<BV>-<画质>.mp4` 这种，好找也好挪。
  const downloadsDir = () => resolveDownloadsBase(homeDir)

  function newId() {
    counter += 1
    return `dl_${counter}_${Math.random().toString(36).slice(2, 8)}`
  }

  function snapshot(task) {
    return {
      id: task.id,
      bvid: task.bvid,
      pgc: task.pgc === true,
      epId: task.epId || 0,
      epTitle: task.epTitle || '',
      title: task.title,
      status: task.status,
      received: task.received,
      total: task.total,
      path: task.path,
      // 1080p 走 DASH：没有 ffmpeg 时会分别保存视频/音频两个文件
      paths: Array.isArray(task.paths) ? task.paths.slice() : undefined,
      height: task.height || 0,
      quality: task.quality || 'single',
      note: task.note || '',
      error: task.error,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
    }
  }

  function store(task) {
    tasks.set(task.id, task)
    order.push(task.id)
    while (order.length > MAX_TASKS) {
      const old = order.shift()
      tasks.delete(old)
    }
  }

  function failTask(task, err) {
    cleanupTemps(task)
    task.status = 'error'
    task.error = err instanceof Error ? err.message : String(err)
    task.finishedAt = Date.now()
  }

  /** 清理任务所有临时文件（.part / 合轨中间产物）。 */
  function cleanupTemps(task) {
    for (const f of task.temps || []) {
      try {
        fs.rmSync(f, { force: true })
      } catch {
        /* ignore */
      }
    }
    try {
      if (task.path) fs.rmSync(task.path + '.part', { force: true })
    } catch {
      /* ignore */
    }
  }

  /** 用户没加扩展名时补上默认扩展名（.mp4 / .m4a）；保存框允许改扩展名/过滤为所有文件。 */
  function ensureExt(p, ext) {
    const s = String(p || '').trim()
    if (!s) return s
    return /\.[A-Za-z0-9]{2,5}$/.test(s) ? s : s + (ext || '.mp4')
  }

  /** 把「用户选的 mp4 路径」派生为同名不同后缀（用于音频轨/中间文件）。 */
  function siblingPath(file, suffix, ext) {
    const dir = path.dirname(file)
    const stem = path.basename(file).replace(/\.[A-Za-z0-9]{2,5}$/, '')
    return path.join(dir, stem + suffix + (ext || ''))
  }

  /**
   * 发起一次下载。**按当前播放画质**选源：
   *   - quality.mode === 'hd'：走 DASH 分轨（1080p 等），有 ffmpeg 就 -c copy 合轨成单 mp4；
   *     没有 ffmpeg 就分别保存视频/音频两个文件（保证画质不降级）。
   *   - 否则走现有 720p 单文件 mp4。
   * 解析/无播放源失败会抛错（由路由转成 422 可读 JSON）。
   *
   * @param {string} input BV 号 / 链接
   * @param {{decide?: Function, dir?: string, quality?: {mode?: string, videoIndex?: number, audioIndex?: number, height?: number, qn?: number}}} [opts]
   *   `dir`：面板里记住的保存目录（绝对路径，支持 ~ / %VAR%）。给了它就不调用 `decide`，
   *   也就是**不会弹任何对话框**——Web 模式/Linux 无头环境靠这条正常工作。
   * @returns {Promise<{id: string, task: object} | {cancelled: true}>}
   */
  async function startDownload(input, opts = {}) {
    const want = opts.quality && typeof opts.quality === 'object' ? opts.quality : {}
    const wantHd = String(want.mode || '') === 'hd'
    // 只下音频：优先直接取 DASH 音频轨（m4a，既不用 ffmpeg 也不用合轨）
    const audioOnly = String(opts.mode || '') === 'audio'
    const requestedQn = Number(want.qn) || 80
    const cookie = typeof options.getCookie === 'function' ? options.getCookie() : ''

    // 统一输入：opts.ep 优先（'ep123' / 123），否则用 parseBiliInput 判断是 BV 还是番剧。
    const optEp = opts.ep !== undefined && opts.ep !== null ? String(opts.ep).replace(/^ep/i, '').trim() : ''
    const parsedInput = optEp ? { kind: 'ep', type: 'ep', id: optEp } : parseBiliInput(input)
    const isPgc = parsedInput && (parsedInput.kind === 'ep' || parsedInput.kind === 'season')

    let resolved
    let baseStem = ''
    let height = 0
    let sources = [] // [{ urls:[...], kind }]
    let muxEd = false
    let extractAudio = false
    let note = ''
    let fallbackReason = ''

    const trialNoteOf = (play, ep) => {
      if (!play || play.trial !== true) return ''
      const full = Number(play.fullSeconds) || Number(ep && ep.duration) || 0
      return '试看片段（' + clockText(play.trialSeconds) + (full > 0 ? ' / 正片 ' + clockText(full) : '') + '）'
    }

    if (isPgc) {
      const meta = await resolvePgc(parsedInput, cookie)
      if (!meta || meta.ok !== true) throw new Error((meta && meta.error) || '无法识别番剧信息')
      const pages = Array.isArray(meta.episodes) ? meta.episodes : []
      const sections = Array.isArray(meta.sections) ? meta.sections : []
      let ep = null
      let sectionTitle = ''
      if (parsedInput.kind === 'ep') {
        ep = pages.find((p) => p.epId === Number(parsedInput.id)) || null
        if (!ep) {
          // 预告/花絮/PV：section 里的 ep 也能单独下载。
          for (const group of sections) {
            const hit = (group.episodes || []).find((p) => p.epId === Number(parsedInput.id))
            if (hit) {
              ep = hit
              sectionTitle = group.title || hit.sectionTitle || '预告'
              break
            }
          }
        }
      }
      if (!ep) {
        const n = Math.max(1, Math.floor(Number(opts.pid) || 1))
        ep = pages[Math.min(n, pages.length) - 1] || null
      }
      if (!ep) throw new Error('该季没有可用集数')
      const play = await resolvePgcPlay(ep.epId, ep.cid, cookie, requestedQn, ep)
      if (!play || play.ok !== true) throw new Error((play && play.error) || '该集暂不可用')
      const trialNote = trialNoteOf(play, ep)
      const epTitle = sectionTitle ? [sectionTitle, ep.part].filter(Boolean).join(' · ') : ep.part || ep.epLabel || ''
      resolved = {
        ok: true,
        pgc: true,
        bvid: '',
        epId: ep.epId,
        cid: ep.cid,
        epIndex: sectionTitle ? 0 : ep.page,
        epTitle,
        section: !!sectionTitle,
        sectionTitle,
        seasonTitle: meta.title,
        title: meta.title,
      }
      if (play.mode === 'dash') {
        const picked = pickDashTracks(play.dash, want)
        if (!picked || !picked.video) throw new Error('拿不到 DASH 分轨')
        if (audioOnly) {
          if (!picked.audio) throw new Error('该集没有独立的音频轨')
          sources = [{ urls: [picked.audio.baseUrl].concat(picked.audio.backupUrl || []), kind: 'audio' }]
          muxEd = false
          note = '仅音频轨（' + String(picked.audio.codecs || 'm4a') + '，无重新编码）'
        } else {
          height = Number(picked.video.height) || 0
          const ffmpeg = findFfmpeg(homeDir)
          muxEd = !!ffmpeg && !!picked.audio
          if (picked.audio) {
            sources = [
              { urls: [picked.video.baseUrl].concat(picked.video.backupUrl || []), kind: 'video' },
              { urls: [picked.audio.baseUrl].concat(picked.audio.backupUrl || []), kind: 'audio' },
            ]
          } else {
            sources = [{ urls: [picked.video.baseUrl].concat(picked.video.backupUrl || []), kind: 'video' }]
            muxEd = false
            note = '该集无独立音频轨，仅保存视频'
          }
          if (sources.length === 2 && !muxEd) {
            note = '未检测到 ffmpeg：已分别保存视频轨与音频轨（安装 ffmpeg 后可自动合轨成单个 mp4）'
          }
        }
        if (trialNote) note = [trialNote, note].filter(Boolean).join(' · ')
      } else {
        // 会员集无大会员：平台只给一段试看 durl；免费集拿不到 dash 时也给单文件。
        height = qualityHeight(play.quality)
        sources = [{ urls: [play.durlUrl], kind: 'single' }]
        muxEd = false
        if (audioOnly) {
          extractAudio = true
          if (!findFfmpeg(homeDir)) {
            throw new Error('该集只有单文件/试看源，提取音频需要 ffmpeg（面板下载区可一键安装）')
          }
          note = trialNote ? trialNote + ' · 先下片段再用 ffmpeg 抽出音轨' : '没有独立音频轨：先下整段 mp4，再用 ffmpeg 抽出音轨'
        } else {
          note = [trialNote, '单文件源'].filter(Boolean).join(' · ')
        }
      }
      // 文件名：正片 <季标题>-E03-<小标题>-<1080p|音频>；
      // 预告/花絮没有集号，用 <季标题>-<分组>-<标题>，避免全部挤成 E01。
      if (sectionTitle) {
        baseStem =
          sanitizeFilename(meta.title) +
          '-' +
          sanitizeFilename(sectionTitle) +
          '-' +
          sanitizeFilename(ep.title || ep.longTitle || ep.epLabel || '预告')
      } else {
        const epNo = 'E' + String(Math.max(1, Number(ep.page) || 1)).padStart(2, '0')
        baseStem =
          sanitizeFilename(meta.title) +
          '-' +
          epNo +
          '-' +
          sanitizeFilename(ep.longTitle || ep.title || '第' + ep.page + '话')
      }
    } else {
      resolved = await resolveBvid(input, Number(opts.pid) || undefined)
      if (!resolved || resolved.ok !== true) {
        throw new Error((resolved && resolved.error) || '无法识别视频')
      }

      if (audioOnly) {
        let dash = null
        try {
          dash = await resolveDash(resolved.bvid, resolved.cid, cookie, Number(want.qn) || 80)
        } catch (e) {
          fallbackReason = e && e.message ? e.message : String(e)
        }
        const picked = dash && dash.ok && dash.hasDash ? pickDashTracks(dash.dash, want) : null
        if (picked && picked.audio) {
          sources = [{ urls: [picked.audio.baseUrl].concat(picked.audio.backupUrl || []), kind: 'audio' }]
          note = '仅音频轨（' + String(picked.audio.codecs || 'm4a') + '，无重新编码）'
        } else {
          fallbackReason = fallbackReason || (dash && dash.error) || '拿不到独立的音频轨'
        }
      } else if (wantHd) {
        let dash = null
        try {
          dash = await resolveDash(resolved.bvid, resolved.cid, cookie, Number(want.qn) || 80)
        } catch (e) {
          fallbackReason = e && e.message ? e.message : String(e)
        }
        const picked = dash && dash.ok && dash.hasDash ? pickDashTracks(dash.dash, want) : null
        if (picked && picked.video) {
          height = Number(picked.video.height) || 0
          const ffmpeg = findFfmpeg(homeDir)
          muxEd = !!ffmpeg && !!picked.audio
          if (picked.audio) {
            sources = [
              { urls: [picked.video.baseUrl].concat(picked.video.backupUrl || []), kind: 'video' },
              { urls: [picked.audio.baseUrl].concat(picked.audio.backupUrl || []), kind: 'audio' },
            ]
          } else {
            sources = [{ urls: [picked.video.baseUrl].concat(picked.video.backupUrl || []), kind: 'video' }]
            muxEd = false
            note = '该视频无独立音频轨，仅保存视频'
          }
          if (sources.length === 2 && !muxEd) {
            note = '未检测到 ffmpeg：已分别保存视频轨与音频轨（安装 ffmpeg 后可自动合轨成单个 mp4）'
          }
        } else {
          fallbackReason = fallbackReason || (dash && dash.error) || '拿不到 DASH 分轨'
        }
      }

      // 回退：720p 单文件
      if (!sources.length) {
        const play = await resolvePlay(resolved.bvid, resolved.cid)
        if (!play.url) throw new Error(play.error || '该视频没有可下载的播放源')
        sources = [{ urls: [play.url], kind: 'single' }]
        height = Number(play.quality) === 64 ? 720 : 0
        muxEd = false
        if (audioOnly) {
          // 没有独立音频轨：下整段 mp4 再用 ffmpeg 抽出音轨（要 ffmpeg）
          extractAudio = true
          if (!findFfmpeg(homeDir)) {
            throw new Error('该视频只能取到整段 mp4，提取音频需要 ffmpeg（面板下载区可一键安装）')
          }
          note = '没有独立音频轨：先下整段 mp4，再用 ffmpeg 抽出音轨' + (fallbackReason ? '（' + fallbackReason + '）' : '')
        } else if (wantHd && fallbackReason) note = '高清分轨不可用，已回退 720p 单文件下载'
      }
      baseStem = sanitizeFilename(resolved.title) + '-' + resolved.bvid
    }

    const ext = audioOnly ? '.m4a' : '.mp4'
    const qualityTag = audioOnly ? '-音频' : height > 0 ? `-${height}p` : ''
    const base = baseStem + qualityTag
    let finalPath = ''
    // 用户在面板里设过的保存目录：直接落到那里，**完全不弹「另存为」**。
    // Web 模式 / Linux 无头环境没有可见桌面，弹框会把请求挂死，所以这条优先。
    const wantDir = expandDir(opts.dir)
    if (wantDir) {
      if (!path.isAbsolute(wantDir)) {
        const example = process.platform === 'win32' ? 'F:\\Downloads\\视频' : path.join(os.homedir(), 'Videos')
        throw new Error('保存目录必须是绝对路径：' + String(opts.dir).trim() + '（例如 ' + example + '）')
      }
      finalPath = uniquePath(wantDir, base, ext)
    }
    if (!finalPath && typeof opts.decide === 'function') {
      const picked = await opts.decide({
        defaultDir: dialogDefaultDir(homeDir),
        filename: base + ext,
        title: resolved.title || '',
        bvid: resolved.bvid,
        epTitle: resolved.epTitle || '',
        height,
        audio: audioOnly,
      })
      if (picked === 'cancelled') return { cancelled: true }
      if (typeof picked === 'string' && picked.trim()) finalPath = ensureExt(picked, ext)
    }
    if (!finalPath) finalPath = uniquePath(downloadsDir(), base, ext)
    try {
      fs.mkdirSync(path.dirname(finalPath), { recursive: true })
    } catch (e) {
      throw new Error(
        '保存目录不可用：' + path.dirname(finalPath) + '（' + (e && (e.code || e.message) ? e.code || e.message : String(e)) + '）',
      )
    }

    // 组装临时文件与最终路径
    const audioPath = siblingPath(finalPath, '.audio', '.m4a')
    let paths = [finalPath]
    sources.forEach((src, i) => {
      if (sources.length === 1 || muxEd) src.tmp = `${finalPath}.${src.kind}.part`
      else if (src.kind === 'video') src.tmp = `${finalPath}.part`
      else src.tmp = `${audioPath}.part`
    })
    if (sources.length === 2 && !muxEd) {
      paths = [finalPath, audioPath]
    }

    const id = newId()
    const task = {
      id,
      bvid: resolved.bvid,
      // PGC 任务：番剧集没有 bvid，用 epId/epTitle 标识（面板状态行显示集名）。
      pgc: resolved.pgc === true,
      epId: resolved.epId || 0,
      epTitle: resolved.epTitle || '',
      title: resolved.title || '',
      status: 'queued',
      received: 0,
      // 未知，收到响应后才用 content-length 填充。**不要拿视频时长冒充字节数**，
      // 否则前端进度百分比会算出一个 100% 却没下完的假进度。
      total: 0,
      path: finalPath,
      paths,
      audioPath,
      height,
      quality: audioOnly ? 'audio' : sources.length === 2 || (wantHd && muxEd) ? 'hd' : 'single',
      note,
      error: '',
      temps: sources.map((s) => s.tmp),
      startedAt: null,
      finishedAt: null,
    }

    store(task)
    queue.push({ id, sources, mux: muxEd, muxOutput: finalPath, audioPath, videoPath: paths[0], extract: extractAudio })
    pump()
    return { id, task: snapshot(task) }
  }

  /** 按并发上限把排队中的任务拉起来执行。 */
  function pump() {
    while (running.size < MAX_CONCURRENT && queue.length > 0) {
      const item = queue.shift()
      running.add(item.id)
      run(item)
        .catch(() => {
          /* failTask 已在 run 里兜底 */
        })
        .finally(() => {
          running.delete(item.id)
          pump()
        })
    }
  }

  /** 下载单条源（依次尝试 baseUrl/backupUrl）。 */
  /**
   * 下载单条源（依次尝试 baseUrl/backupUrl）。
   *
   * 每个 URL 内部还会做「断点续传 + 重试」：大文件（1GB+ 的 1080p）下载几十秒到几分钟，
   * B 站 CDN 中途掐连接很常见，Node 会抛 `aborted` / ECONNRESET；老实现没有重试，
   * 整条下载直接失败（面板显示「下载失败: aborted」）。现在保留已下好的字节，
   * 用 Range 从断点续，最多 5 次、指数退避。
   */
  async function downloadSource(task, src) {
    let lastErr = null
    // 本条源开始前已经累计的量（多源/重试都不能重复累加 total）
    const receivedBase = Number(task.received) || 0
    const totalBase = Number(task.baseTotal) || 0
    for (const url of src.urls) {
      if (!url) continue
      if (task.cancelRequested) throw new Error('已取消')
      try {
        await downloadWithResume(url, src.tmp, task, receivedBase, totalBase)
        task.baseTotal = Number(task.total) || totalBase
        return
      } catch (e) {
        if (task.cancelRequested) throw e
        lastErr = e
      }
    }
    throw lastErr || new Error('没有可用的下载地址')
  }

  /** 从磁盘上已有的字节数开始续传；失败按网络类错误重试，最多 MAX_TRIES 次。 */
  async function downloadWithResume(url, tmp, task, receivedBase, totalBase) {
    const MAX_TRIES = 5
    let lastErr = null
    let tries = 0
    while (tries < MAX_TRIES) {
      if (task.cancelRequested) throw new Error('已取消')
      tries += 1
      let have = 0
      try {
        const st = fs.statSync(tmp)
        have = st.isFile() ? st.size : 0
      } catch {
        have = 0
      }
      try {
        await writeStream(url, tmp, task, { redirects: 0, startAt: have, receivedBase, totalBase })
        return
      } catch (e) {
        if (task.cancelRequested) throw e
        lastErr = e
        if (!isRetriableError(e)) break
        if (tries >= MAX_TRIES) break
        // 简单退避：0.4s / 0.8s / 1.6s / 3.2s
        await new Promise((r) => setTimeout(r, 400 * Math.pow(2, tries - 1)))
      }
    }
    const code = lastErr && lastErr.code ? `（${lastErr.code}）` : ''
    const msg = (lastErr && lastErr.message) || String(lastErr || '未知错误')
    const gotMb = Math.round((Number(task.received) || 0) / 1048576)
    const hint = gotMb > 0 ? `，已下 ${gotMb}MB` : ''
    throw new Error(`${friendlyNetError(msg)}${code}${hint}（重试 ${tries} 次仍失败）`)
  }

  function isRetriableError(err) {
    const msg = String((err && err.message) || err || '')
    const code = String((err && err.code) || '')
    if (/已取消/.test(msg)) return false
    // HTTP 4xx（除超时/请求过多）是源头问题，重试没意义
    const m = /^HTTP (\d{3})/.exec(msg)
    if (m && Number(m[1]) >= 400 && Number(m[1]) < 500 && !/^HTTP 4(08|29)/.test(msg)) return false
    if (/重定向次数过多|保存目录/.test(msg)) return false
    return /aborted|ECONNRESET|socket hang up|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|incomplete|不完整|中断|超时|premature/i.test(
      msg + ' ' + code,
    )
  }

  /** 把 Node 的底层网络错误翻成人话，面板上「aborted」这种看不懂的词要有解释。 */
  function friendlyNetError(msg) {
    if (/aborted|ECONNRESET|socket hang up/i.test(msg)) return '连接被中断'
    if (/ETIMEDOUT|timeout|超时/i.test(msg)) return '连接超时'
    if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return '域名解析失败'
    if (/不完整|incomplete|premature/i.test(msg)) return '数据不完整'
    return '下载失败'
  }

  /**
   * 带 Referer/UA 的流式下载，最多跟 3 跳重定向。
   * @param {{redirects: number, startAt: number, receivedBase: number, totalBase: number}} opts
   *   startAt > 0 时用 `Range: bytes=startAt-` 续传；服务端不支持（回 200）就从 0 重新写。
   */
  function writeStream(url, tmp, task, opts) {
    const o = opts || {}
    const redirects = Number(o.redirects) || 0
    const startAt = Math.max(0, Number(o.startAt) || 0)
    const receivedBase = Number(o.receivedBase) || 0
    const totalBase = Number(o.totalBase) || 0
    return new Promise((resolve, reject) => {
      if (redirects > MAX_REDIRECTS) {
        reject(new Error('重定向次数过多'))
        return
      }
      let u
      try {
        u = new URL(url)
      } catch (e) {
        reject(e)
        return
      }
      const headers = { 'User-Agent': UA, Referer: REFERER }
      if (startAt > 0) headers.Range = `bytes=${startAt}-`
      const mod = u.protocol === 'https:' ? https : http
      const req = mod.request(u, { method: 'GET', headers }, (res) => {
        const status = res.statusCode || 0
        const location = res.headers && res.headers.location
        if (status >= 300 && status < 400 && location) {
          res.resume()
          let next
          try {
            next = new URL(location, url).toString()
          } catch (e) {
            reject(e)
            return
          }
          resolve(writeStream(next, tmp, task, { redirects: redirects + 1, startAt, receivedBase, totalBase }))
          return
        }
        // 416：Range 起点超出了文件长度（半成品比源还大，通常是上次换了清晰度）→ 从头再来
        if (status === 416 && startAt > 0) {
          res.resume()
          try {
            fs.rmSync(tmp, { force: true })
          } catch {
            /* ignore */
          }
          resolve(writeStream(url, tmp, task, { redirects: redirects + 1, startAt: 0, receivedBase, totalBase }))
          return
        }
        if (status !== 200 && status !== 206) {
          res.resume()
          reject(new Error(`HTTP ${status}`))
          return
        }
        // 206 说明续传被接受，从 startAt 往后追加；200 说明 Range 被忽略（或本来就从 0 开始）→ 覆盖写
        const resumed = status === 206 && startAt > 0
        const writeFrom = resumed ? startAt : 0
        const contentLength = parseInt(res.headers['content-length'], 10)
        const rangeTotal = parseRangeTotal(res.headers['content-range'])
        // total = 之前各源的量 + 本源的完整长度
        const fullLen = rangeTotal > 0 ? rangeTotal : !Number.isNaN(contentLength) && contentLength > 0 ? writeFrom + contentLength : 0
        if (fullLen > 0) task.total = totalBase + fullLen
        task.received = receivedBase + writeFrom
        let fileReceived = writeFrom
        let ws
        try {
          ws = resumed ? fs.createWriteStream(tmp, { flags: 'a' }) : fs.createWriteStream(tmp, { flags: 'w' })
        } catch (e) {
          res.resume()
          reject(e)
          return
        }
        // 记下活跃的请求/写流，供 cancelDownload 中途打断。
        task.activeReq = req
        task.activeWs = ws
        res.on('data', (chunk) => {
          // 确定性取消点：req.destroy() 的错误事件在 pipe 场景下可能被吞，
          // 这里逐块检查取消标记，保证一取消立刻断流。
          if (task.cancelRequested) {
            try {
              req.destroy()
              ws.destroy()
            } catch {
              /* ignore */
            }
            reject(new Error('已取消'))
            return
          }
          fileReceived += chunk.length
          task.received = receivedBase + fileReceived
        })
        res.on('error', (e) => {
          ws.destroy()
          reject(e)
        })
        res.on('aborted', () => {
          // Node 有时只发 aborted 不抛 error：连接被对端掐了，交给上层续传
          ws.destroy()
          reject(new Error('aborted（连接被中断）'))
        })
        ws.on('error', (e) => {
          res.destroy()
          reject(e)
        })
        res.pipe(ws)
        ws.on('finish', () => {
          // 拿得到长度就校验一下，避免「看起来下完其实少一截」的半成品进入合轨
          if (fullLen > 0 && fileReceived < fullLen) {
            reject(new Error(`数据不完整（${fileReceived}/${fullLen} 字节）`))
            return
          }
          resolve()
        })
      })
      req.on('error', reject)
      req.end()
    })
  }

  /** 从 Content-Range: bytes 100-999/1000 里取总长（1000）。 */
  function parseRangeTotal(header) {
    if (!header) return 0
    const m = /\/(\d+)\s*$/.exec(String(header))
    return m ? Number(m[1]) || 0 : 0
  }


  /** 真正跑一个下载：流式写 .part →（必要时 ffmpeg 合轨）→ rename 成正式文件。 */
  async function run(item) {
    const task = tasks.get(item.id)
    if (!task) return
    task.status = 'downloading'
    task.startedAt = Date.now()
    task.received = 0
    task.total = 0
    task.baseReceived = 0
    task.baseTotal = 0
    try {
      for (const src of item.sources) {
        await downloadSource(task, src)
        if (task.cancelRequested) {
          settleCancelled(task)
          return
        }
        const size = fs.statSync(src.tmp).size
        if (size <= 0) {
          failTask(task, '下载结果为空文件')
          return
        }
      }
      if (task.cancelRequested) {
        settleCancelled(task)
        return
      }
      // 只下音频但没独立音频轨：整段 mp4 已下完，用 ffmpeg 抽出音轨写入 .m4a
      if (item.extract) {
        task.status = 'extracting'
        const ffmpeg = findFfmpeg(homeDir)
        let exErr = null
        if (!ffmpeg) exErr = new Error('找不到 ffmpeg')
        else {
          try {
            await extractAudioWithFfmpeg(ffmpeg, item.sources[0].tmp, task.path)
          } catch (e) {
            exErr = e
          }
        }
        if (task.cancelRequested) {
          settleCancelled(task)
          return
        }
        if (exErr) {
          failTask(task, new Error('提取音频失败：' + (exErr && exErr.message ? exErr.message : String(exErr))))
          return
        }
        try {
          fs.rmSync(item.sources[0].tmp, { force: true })
        } catch {
          /* ignore */
        }
        task.temps = []
        task.status = 'done'
        task.finishedAt = Date.now()
        return
      }
      if (item.mux) {
        task.status = 'muxing'
        const ffmpeg = findFfmpeg(homeDir)
        let muxErr = null
        if (!ffmpeg) muxErr = new Error('找不到 ffmpeg')
        else {
          try {
            await muxWithFfmpeg(ffmpeg, item.sources[0].tmp, item.sources[1].tmp, task.path)
          } catch (e) {
            muxErr = e
          }
        }
        if (task.cancelRequested) {
          settleCancelled(task)
          return
        }
        if (muxErr) {
          // 合轨失败（ffmpeg 损坏/编码不兼容等）：别把已下好的轨删掉，
          // 改为分别保存视频/音频两个文件，并说明原因。
          fs.renameSync(item.sources[0].tmp, task.paths[0])
          fs.renameSync(item.sources[1].tmp, task.audioPath)
          task.paths = [task.path, task.audioPath]
          task.temps = []
          // 试看片段的标注不能被合轨失败的说明覆盖（用户要知道这只是试看）。
          const trialNote = /试看片段/.test(task.note || '') ? task.note : ''
          task.note = [trialNote, 'ffmpeg 合轨失败（' + (muxErr && muxErr.message ? muxErr.message : String(muxErr)) + '），已分别保存视频/音频']
            .filter(Boolean)
            .join(' · ')
        } else {
          cleanupTemps(task)
          if (!/试看片段/.test(task.note || '')) task.note = ''
        }
      } else if (item.sources.length > 1) {
        // 无 ffmpeg：分别落盘视频轨/音频轨
        fs.renameSync(item.sources[0].tmp, item.videoPath)
        fs.renameSync(item.sources[1].tmp, item.audioPath)
        task.temps = []
      } else {
        fs.renameSync(item.sources[0].tmp, task.path)
        task.temps = []
      }
      task.status = 'done'
      task.finishedAt = Date.now()
    } catch (err) {
      if (task.cancelRequested) {
        settleCancelled(task)
        return
      }
      failTask(task, err)
    }
  }

  /** 取消收尾：清理所有临时文件，状态落 cancelled（不是 error）。 */
  function settleCancelled(task) {
    cleanupTemps(task)
    task.status = 'cancelled'
    task.error = '已取消'
    task.finishedAt = Date.now()
  }

  /**
   * 中途取消一个任务（下载中 → 断开 HTTP 连接；排队中 → 直接出队）。
   * 返回取消后的任务快照；任务不存在/已结束返回 undefined。
   */
  function cancelDownload(id) {
    const task = tasks.get(id)
    if (!task) return undefined
    if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') return undefined
    if (task.status === 'queued') {
      const qi = queue.findIndex((q) => q.id === id)
      if (qi >= 0) queue.splice(qi, 1)
      settleCancelled(task)
      return snapshot(task)
    }
    // downloading：打断 HTTP 请求，run() 的 catch 里会走 settleCancelled。
    task.cancelRequested = true
    try {
      if (task.activeReq && typeof task.activeReq.destroy === 'function') task.activeReq.destroy()
      if (task.activeWs && typeof task.activeWs.destroy === 'function') task.activeWs.destroy()
    } catch {
      /* ignore */
    }
    return snapshot(task)
  }

  /** 全部任务快照，最新的在前。 */
  function listDownloads() {
    return order
      .map((id) => tasks.get(id))
      .filter(Boolean)
      .map(snapshot)
      .reverse()
  }

  /** 单个任务快照；未知 id 返回 undefined。 */
  function getDownload(id) {
    const t = tasks.get(id)
    return t ? snapshot(t) : undefined
  }

  return {
    startDownload,
    cancelDownload,
    listDownloads,
    getDownload,
    getDownloadDir: downloadsDir,
    getDialogDefaultDir: () => dialogDefaultDir(homeDir),
    /**
     * 测试钩子：把单个 URL 下到本地文件，走的就是正式路径（Range 续传 + 网络错误重试）。
     * 冒烟测试用它对着本地「下到一半就掐连接」的服务器验证续传，不需要真去 B 站下大文件。
     */
    _downloadFileForTest: (url, dest) => downloadWithResume(url, dest, { received: 0, total: 0 }, 0, 0),
  }
}