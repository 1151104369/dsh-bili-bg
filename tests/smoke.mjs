/**
 * 冒烟测试：用假 ctx 驱动真实 index.js，把注册的路由挂到一个真 http 服务器上，
 * 再逐个请求验证（config / play / queue / state / media）。不依赖正在运行的 DSH。
 *
 * 运行：node tests/smoke.mjs
 */
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fsx from 'node:fs'
import assert from 'node:assert/strict'

// 用临时 DSH_HOME，避免冒烟测试覆盖用户真实的 dsh-bili-bg.json 状态。
const TMP_HOME = fsx.mkdtempSync(path.join(os.tmpdir(), 'dsh-bili-bg-test-'))
process.env.DSH_HOME = TMP_HOME
// 下载相关：目录强制隔离到临时目录（别往用户真实的下载夹写东西）；禁用保存对话框（无头环境）。
process.env.DSH_BILI_DOWNLOAD_DIR = path.join(TMP_HOME, 'downloads')
process.env.DSH_BILI_NO_DIALOG = '1'

const { apply, VERSION } = await import('../index.js')
const { qrPng, qrMatrix } = await import('../lib/qr.js')
const { parsePoll, saveAuth } = await import('../lib/auth.js')
const { pickDashTracks, findFfmpeg, expandDir, createDownloader } = await import('../lib/download.js')
const { listDirs, rootsForPlatform } = await import('../lib/browse.js')
const { extractTarEntry } = await import('../lib/ffmpeg.js')
const { parseDanmakuXml, parseDanmakuSeg, isDanmakuXml, isDanmakuSegReply } = await import('../lib/danmaku.js')

const routes = new Map()
const handlers = {}
let injectHandler = null

const fakeCtx = {
  logger: { info() {}, warn: (...a) => console.error('[warn]', ...a) },
  on(event, cb) {
    handlers[event] = cb
    if (event === 'webserver/index-inject') injectHandler = cb
  },
  inject(_deps, cb) {
    const child = {
      webServer: {
        port: 55999,
        protocol: 'http:',
        register({ path, handler }) {
          routes.set(path, handler)
          return () => routes.delete(path)
        },
      },
      effect(fn) {
        const disposer = fn()
        return () => {
          try {
            disposing && disposing()
          } catch {
            /* ignore */
          }
        }
        function disposing() {
          if (typeof disposer === 'function') disposer()
        }
      },
    }
    cb(child)
  },
}

apply(fakeCtx)

// ① 索引注入行
const rows = []
injectHandler(rows)
// 阶段新增 MSE 播放器：style + dash.js + skin.js 三条。
assert.equal(rows.length, 3, '应注入 3 行（style + dash + skin）')
assert.equal(rows[0].kind, 'style')
assert.equal(rows[1].kind, 'script')
assert.equal(rows[1].placement, 'body')
assert.equal(rows[2].kind, 'script')
assert.equal(rows[2].placement, 'body')
assert.ok(rows[2].text.includes('__DSH_BILI_BG__'), 'skin 脚本应包含 bootstrap 全局')
assert.ok(rows[1].text.includes('__DSH_BILI_DASH__'), 'dash 脚本应暴露 MSE 播放器命名空间')
assert.ok(rows[0].text.includes('#dsbili-launch'), '样式应包含入口胶囊选择器')
// 回归：面板是 flex column + max-height，必须禁止子项收缩，否则内容超长时队列列表被压扁"消失"。
assert.ok(
  rows[0].text.includes('#dsbili-panel > *') && rows[0].text.includes('flex: 0 0 auto'),
  '样式应禁止面板子项 flex 收缩（防止列表被压扁消失）',
)
// 回归：面板采用「固定标题栏 + 内部滚动 body」两段式（不是 sticky 悬浮）。
assert.ok(
  rows[0].text.includes('.dsbili-shell') &&
    rows[0].text.includes('.dsbili-main > .dsbili-body') &&
    rows[0].text.includes('#dsbili-panel') &&
    !rows[0].text.includes('position: sticky'),
  '样式应为 App Shell（左导航 + 内容区内部滚动，标题栏不随内容滚动）',
)
// 面板固定高度（各视图长度一致）+ 列表不再有内层滚动条（只保留 body 一个滚动条）
assert.ok(rows[0].text.includes('height: min(86vh'), '面板应为固定高度（切换视图长度一致）')
assert.ok(rows[0].text.includes('.dsbili-nav') && rows[0].text.includes('.dsbili-pane'), '样式应包含左侧导航/面板样式')
assert.ok(rows[0].text.includes('.dsbili-miniplayer') && rows[0].text.includes('.dsbili-episode-box'), '样式应包含 Mini Player/选集折叠区')
assert.ok(
  rows[0].text.includes('.dsbili-rate-range') &&
    rows[0].text.includes('.dsbili-episode-box[data-open="1"]') &&
    rows[0].text.includes('max-height: none'),
  '样式应包含倍速滑动条与自适应选集高度',
)
assert.ok(rows[0].text.includes('.dsbili-resize'), '样式应包含面板缩放手柄')
assert.ok(rows[0].text.includes('.dsbili-account-state'), '样式应包含未登录状态文案')
assert.ok(rows[0].text.includes('.dsbili-account-row'), '账号行应为左状态/右按钮布局')
assert.ok(rows[2].text.includes('dsbili-launch'), '皮肤脚本应创建入口胶囊')
assert.ok(rows[2].text.includes('Ctrl+Shift+B'), '皮肤脚本应带键盘入口')
// 面板标签页 + 标题栏拖动：脚本/CSS 都要有对应实现
assert.ok(rows[2].text.includes('dsbili-navbtn') && rows[2].text.includes('setTab'), '皮肤脚本应实现视图切换')
assert.ok(rows[2].text.includes('pointermove') && rows[2].text.includes('rememberPanelPos'), '皮肤脚本应实现面板标题栏拖动')
assert.ok(rows[0].text.includes('.dsbili-nav') && rows[0].text.includes('.dsbili-pane'), '样式应包含左侧导航/面板样式')
assert.ok(rows[0].text.includes('cursor: move'), '标题栏应显示可拖动光标')

// ② 起真服务器
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  const h = routes.get(u.pathname)
  if (!h) {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('no route: ' + u.pathname)
    return
  }
  h(req, res)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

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

// config
const cfg = await (await fetch(base + '/dsh-bili/config.json')).json()
ok('config', cfg.name === 'dsh-bili-bg' && cfg.version === VERSION, cfg)

// play
const play = await (await fetch(base + '/dsh-bili/play?bvid=BV1GJ411x7h7')).json()
ok('play', play.ok === true && play.bvid === 'BV1GJ411x7h7' && !!play.src, {
  bvid: play.bvid,
  title: play.title,
  quality: play.quality,
})
ok('play exposes direct mediaBase', play.mediaBase === 'http://127.0.0.1:55999', { base: play.mediaBase })

// 登录后高清：未登录请求 hd=1 → 应优雅回退 720p 单文件（hd:false + fallback + 有 src 可播，不报错）
const playHdNoLogin = await (
  await fetch(base + '/dsh-bili/play?bvid=BV1GJ411x7h7&hd=1&qn=80')
).json()
ok('play hd without login falls back gracefully', playHdNoLogin.ok === true, {
  ok: playHdNoLogin.ok,
  error: playHdNoLogin.error,
})
ok(
  'play hd fallback is single-file non-hd with playable src',
  playHdNoLogin.ok === true &&
    playHdNoLogin.hd === false &&
    !!playHdNoLogin.src &&
    String(playHdNoLogin.src).indexOf('/dsh-bili/media') === 0 &&
    typeof playHdNoLogin.fallback === 'string' &&
    playHdNoLogin.fallback.length > 0,
  { hd: playHdNoLogin.hd, fallback: playHdNoLogin.fallback, src: playHdNoLogin.src },
)

// play via full url
const playUrl = await (
  await fetch(base + '/dsh-bili/play?bvid=' + encodeURIComponent('https://www.bilibili.com/video/BV1GJ411x7h7/?x=1'))
).json()
ok('play-url-input', playUrl.ok === true && playUrl.bvid === 'BV1GJ411x7h7', { bvid: playUrl.bvid })

// play bad input
const bad = await (await fetch(base + '/dsh-bili/play?bvid=not-a-bv')).json()
ok('play-bad-input', bad.ok === false && typeof bad.error === 'string', bad.error)

// queue
const q = await (await fetch(base + '/dsh-bili/queue?source=popular&count=3')).json()
ok('queue', q.ok === true && Array.isArray(q.list) && q.list.length === 3, { n: q.list?.length })

// state
const stGet = await (await fetch(base + '/dsh-bili/state')).json()
ok('state-get', stGet.ok === true && typeof stGet.state === 'object', stGet.state)
const stPost = await (
  await fetch(base + '/dsh-bili/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'ranking', bvid: 'BV1GJ411x7h7' }),
  })
).json()
ok('state-post', stPost.ok === true && stPost.state.source === 'ranking', stPost.state)

// report：未登录（临时 DSH_HOME 没有凭据）要优雅返回 needLogin，而不是 500
const repPost = await (
  await fetch(base + '/dsh-bili/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bvid: 'BV1GJ411x7h7', cid: 1, playedTime: 12, duration: 100 }),
  })
).json()
ok('report needs login (graceful)', repPost.ok === false && repPost.needLogin === true, repPost)
const repGet = await fetch(base + '/dsh-bili/report')
ok('report rejects GET', repGet.status === 405, repGet.status)

// ① config 应暴露 download 路由供客户端使用
ok(
  'config exposes download routes',
  !!(cfg.download && cfg.download.create && cfg.download.status && cfg.download.list),
  cfg.download,
)

// ② 下载：POST 缺/无效 bvid → 400 + ok:false（不发网络，保持离线/快速）
const dlBadEmpty = await (
  await fetch(base + '/dsh-bili/download', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
).json()
ok('download missing bvid returns 400', dlBadEmpty.ok === false && typeof dlBadEmpty.error === 'string', dlBadEmpty)
const dlBadBlank = await (
  await fetch(base + '/dsh-bili/download', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"bvid":"  "}' })
).json()
ok('download blank bvid returns 400', dlBadBlank.ok === false && typeof dlBadBlank.error === 'string', dlBadBlank)

// ③ 下载列表：ok:true，list 是数组，带 dir
const dlList = await (await fetch(base + '/dsh-bili/downloads')).json()
ok('downloads list ok', dlList.ok === true && Array.isArray(dlList.list) && typeof dlList.dir === 'string', {
  n: dlList.list?.length,
  dir: dlList.dir,
})
// 默认保存目录就是「下载」目录本身（不再套一层 DSH-B站背景）
ok(
  'default download dir is the Downloads root (no extra subfolder)',
  dlList.dir === path.join(TMP_HOME, 'downloads') && !dlList.dir.includes('DSH-B站背景'),
  dlList.dir,
)
ok(
  'downloads response exposes dialog capability',
  typeof dlList.dialog === 'boolean' && dlList.dialog === false,
  dlList.dialog,
)

// ④ 下载状态：未知 id → 404 + ok:false
const dlUnknown = await (await fetch(base + '/dsh-bili/download?id=nope')).json()
ok('download unknown id returns 404', dlUnknown.ok === false && typeof dlUnknown.error === 'string', dlUnknown)

// ④' 按播放画质下载：pickDashTracks 选轨逻辑（离线纯函数）
{
  const dash = {
    video: [
      { height: 1080, codecs: 'hvc1.1.6', bandwidth: 2000, baseUrl: 'v1080hvc' },
      { height: 1080, codecs: 'avc1.640033', bandwidth: 2800, baseUrl: 'v1080avc' },
      { height: 720, codecs: 'avc1.64001f', bandwidth: 1200, baseUrl: 'v720avc' },
      { height: 480, codecs: 'avc1.64001e', bandwidth: 600, baseUrl: 'v480avc' },
    ],
    audio: [
      { bandwidth: 64000, codecs: 'mp4a.40.2', baseUrl: 'a64' },
      { bandwidth: 128000, codecs: 'mp4a.40.2', baseUrl: 'a128' },
    ],
  }
  const byIndex = pickDashTracks(dash, { videoIndex: 2, audioIndex: 0 })
  ok('pickDashTracks honours videoIndex/audioIndex', byIndex && byIndex.video.height === 720 && byIndex.audio.baseUrl === 'a64', byIndex && { v: byIndex.video.height, a: byIndex.audio.baseUrl })
  const byHeight = pickDashTracks(dash, { height: 1080 })
  ok(
    'pickDashTracks by height prefers avc1 (compat)',
    byHeight && byHeight.video.height === 1080 && byHeight.video.baseUrl === 'v1080avc',
    byHeight && byHeight.video.baseUrl,
  )
  const defaultPick = pickDashTracks(dash, {})
  ok('pickDashTracks default picks highest ≤1080', defaultPick && defaultPick.video.height === 1080)
  ok('pickDashTracks default audio is best bandwidth', defaultPick && defaultPick.audio.baseUrl === 'a128')
  ok('pickDashTracks null on empty dash', pickDashTracks({ video: [], audio: [] }, {}) === null)
  // 弹幕解析：超过上限时按时间均匀抽样（回归：曾只保留前 2000 条，长剧后段「没有弹幕」）
  {
    const dmXml = Array.from(
      { length: 5000 },
      (_, i) => `<d p="${(i / 10).toFixed(1)},1,25,16777215">dm${i}</d>`,
    ).join('')
    const dmList = parseDanmakuXml(dmXml, 1000)
    ok(
      'danmaku sampling covers whole timeline',
      dmList.length === 1000 && dmList[0].t < 1 && dmList[dmList.length - 1].t > 450,
      { n: dmList.length, first: dmList[0].t, last: dmList[dmList.length - 1].t },
    )
  }
  // 空弹幕池：合法的 <i>…</i> 文档但一个 <d> 都没有 = 这个视频没有弹幕（不是“接口返回的不是预期 XML”）
  {
    const emptyDoc = '<?xml version="1.0" encoding="UTF-8"?><i><chatserver>chat.bilibili.com</chatserver><chatid>0</chatid><mission>0</mission><maxlimit>1000</maxlimit><state>0</state><real_name>0</real_name><source>e-r</source></i>'
    ok('empty danmaku doc is recognized as valid XML', isDanmakuXml(emptyDoc) === true && parseDanmakuXml(emptyDoc, 1000).length === 0)
    ok('non-danmaku payload is rejected', isDanmakuXml('<html><body>风控拦截</body></html>') === false && isDanmakuXml('') === false && isDanmakuXml('{"code":-412}') === false)
    ok('document with <d> is recognized', isDanmakuXml('<i><d p="1,1,25,16777215">hi</d></i>') === true)
    // seg.so 的“0 条弹幕”回复（真实样本：BV1S7UJzGEsF，193 字节，只有 field 4/5 元信息，没有 field 1 elems）
    const metaOnly = Buffer.concat([Buffer.from([0x22, 0x04, 0x00, 0xc0, 0xfc, 0x15]), Buffer.from([0x2a, 0x02, 0x08, 0x01])])
    ok('seg reply with zero elems is valid protobuf (= no danmaku)', isDanmakuSegReply(metaOnly) === true && parseDanmakuSeg(metaOnly).length === 0)
    ok(
      'seg reply validator rejects HTML/JSON/empty',
      isDanmakuSegReply(Buffer.from('<html>bad</html>')) === false &&
        isDanmakuSegReply(Buffer.from('{"code":-412}')) === false &&
        isDanmakuSegReply(Buffer.from('')) === false,
    )
  }
  // seg.so（官方网页同款分段 protobuf）解析
  {
    const varint = (n) => {
      const out = []
      let v = n
      do {
        let b = v & 0x7f
        v = Math.floor(v / 128)
        if (v > 0) b |= 0x80
        out.push(b)
      } while (v > 0)
      return Buffer.from(out)
    }
    const tag = (field, wire) => varint(field * 8 + wire)
    const text = Buffer.from('测试弹幕')
    const elem = Buffer.concat([
      tag(1, 0),
      varint(123),
      tag(2, 0),
      varint(12340),
      tag(3, 0),
      varint(1),
      tag(4, 0),
      varint(25),
      tag(5, 0),
      varint(16777215),
      tag(7, 2),
      varint(text.length),
      text,
    ])
    const reply = Buffer.concat([tag(1, 2), varint(elem.length), elem])
    ok('seg reply with elems passes validator', isDanmakuSegReply(reply) === true)
    const segList = parseDanmakuSeg(reply)
    ok(
      'seg.so protobuf parses danmaku elems',
      segList.length === 1 && Math.abs(segList[0].t - 12.34) < 0.001 && segList[0].text === '测试弹幕' && segList[0].color === 16777215,
      segList,
    )
  }
  // findFfmpeg：DSH_BILI_FFMPEG 显式指定的路径应被采用
  const fakeFf = path.join(TMP_HOME, 'ffmpeg-fake.exe')
  fsx.writeFileSync(fakeFf, '')
  process.env.DSH_BILI_FFMPEG = fakeFf
  ok('findFfmpeg honours DSH_BILI_FFMPEG', findFfmpeg(TMP_HOME) === fakeFf, findFfmpeg(TMP_HOME))
  delete process.env.DSH_BILI_FFMPEG
}

// ⑤ ffmpeg 一键下载：本地假 gz 源 + 跳过可执行校验，验证下载→解压→落盘→状态探测。
{
  const zlib = await import('node:zlib')
  const payload = Buffer.from('fake-ffmpeg-binary-'.repeat(200))
  const gz = zlib.gzipSync(payload)
  const fakeServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': gz.length })
    res.end(gz)
  })
  await new Promise((r) => fakeServer.listen(0, '127.0.0.1', r))
  const fakeUrl = `http://127.0.0.1:${fakeServer.address().port}/ffmpeg.gz`
  process.env.DSH_BILI_FFMPEG_SKIP_VERIFY = '1'
  const started = await (
    await fetch(base + '/dsh-bili/ffmpeg/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: fakeUrl }),
    })
  ).json()
  ok('ffmpeg install starts', started.ok === true && ['downloading', 'verifying', 'done'].includes(started.state), started.state)
  let stFinal = started
  for (let i = 0; i < 80; i += 1) {
    await new Promise((r) => setTimeout(r, 100))
    stFinal = await (await fetch(base + '/dsh-bili/ffmpeg/install')).json()
    if (stFinal.state === 'done' || stFinal.state === 'error') break
  }
  ok('ffmpeg install reaches done', stFinal && stFinal.state === 'done', stFinal && stFinal.error)
  const managed = path.join(TMP_HOME, 'dsh-bili-bg-bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  ok(
    'ffmpeg managed file written with exact bytes',
    fsx.existsSync(managed) && Buffer.compare(fsx.readFileSync(managed), payload) === 0,
    fsx.existsSync(managed) ? fsx.statSync(managed).size : 'missing',
  )
  const stDetect = await (await fetch(base + '/dsh-bili/ffmpeg')).json()
  ok(
    'ffmpeg status detects managed binary',
    stDetect.ok === true && stDetect.found === true && stDetect.source === 'managed',
    { found: stDetect.found, source: stDetect.source },
  )
  delete process.env.DSH_BILI_FFMPEG_SKIP_VERIFY
  fakeServer.close()
}

// ⑤' 内置最小 tar 解析器（npm 平台包 .tgz 里取 ffmpeg.exe）：构造两个条目的 tar 验证。
{
  function tarHeader(name, size) {
    const h = Buffer.alloc(512)
    h.write(name, 0, 'utf8')
    h.write('0000644\0', 100)
    h.write('0000000\0', 108)
    h.write('0000000\0', 116)
    h.write(String(size.toString(8)).padStart(11, '0') + '\0', 124)
    h.write('00000000000\0', 136)
    h.write('0', 156)
    return h
  }
  function tarEntry(name, content) {
    const data = Buffer.from(content)
    const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
    return Buffer.concat([tarHeader(name, data.length), data, pad])
  }
  const tar = Buffer.concat([
    tarEntry('package/README.txt', 'hello'),
    tarEntry('package/ffmpeg.exe', 'FAKE-EXE-BYTES'),
    Buffer.alloc(1024),
  ])
  const got = extractTarEntry(tar, 'package/ffmpeg.exe')
  ok('extractTarEntry finds nested file', !!got && got.toString() === 'FAKE-EXE-BYTES', got && got.toString())
  ok('extractTarEntry ignores other entries', extractTarEntry(tar, 'package/nope') === null)
  ok('extractTarEntry handles ./ prefix', !!extractTarEntry(tar, './package/ffmpeg.exe'))
}

// ⑤ 中途取消（真实下载一支热门里最短的视频，立刻取消）：
//    DELETE → status 变 cancelled；.part 半成品与正式文件都不应残留。
const qCancel = await (await fetch(base + '/dsh-bili/queue?source=popular&count=20')).json()
const shortestCancel = (qCancel.list || []).slice().sort((a, b) => (a.duration || 0) - (b.duration || 0))[0]

// ⑤'' 保存目录（面板里记住的那个）：dir 展开 + POST 带 dir 直接落盘（不弹对话框）。
{
  ok('expandDir expands env vars and strips quotes', expandDir('%DSH_HOME%') === TMP_HOME && expandDir('"F:\\a\\b"') === 'F:\\a\\b', expandDir('%DSH_HOME%'))
  ok('expandDir keeps relative paths as-is', expandDir('relative/dir') === 'relative/dir', expandDir('relative/dir'))
  ok('expandDir expands ~', expandDir('~') === os.homedir(), expandDir('~'))
}
if (shortestCancel && shortestCancel.bvid) {
  const dirTarget = path.join(TMP_HOME, 'custom-out')
  const withDir = await (
    await fetch(base + '/dsh-bili/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bvid: shortestCancel.bvid, dir: dirTarget }),
    })
  ).json()
  ok(
    'download honours explicit dir (no dialog)',
    withDir.ok === true && withDir.task && String(withDir.task.path).startsWith(dirTarget),
    withDir.ok ? withDir.task.path : withDir.error,
  )
  if (withDir.ok === true && withDir.id) {
    await fetch(base + '/dsh-bili/download?id=' + encodeURIComponent(withDir.id), { method: 'DELETE' })
  }
  const relDir = await (
    await fetch(base + '/dsh-bili/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bvid: shortestCancel.bvid, dir: 'relative/dir' }),
    })
  ).json()
  ok(
    'relative dir rejected with 422 + readable error',
    relDir.ok === false && typeof relDir.error === 'string' && relDir.error.includes('绝对路径'),
    relDir.error,
  )

  // 只下音频：路径应为 .m4a，quality=audio（取消掉，别真下整段）
  const audioDir = path.join(TMP_HOME, 'audio-out')
  const audioDl = await (
    await fetch(base + '/dsh-bili/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bvid: shortestCancel.bvid, mode: 'audio', dir: audioDir }),
    })
  ).json()
  ok(
    'audio-only download resolves an .m4a in the chosen dir',
    audioDl.ok === true &&
      audioDl.task &&
      audioDl.task.quality === 'audio' &&
      /\.m4a$/.test(String(audioDl.task.path)) &&
      String(audioDl.task.path).startsWith(audioDir),
    audioDl.ok ? audioDl.task.path : audioDl.error,
  )
  if (audioDl.ok === true && audioDl.id) {
    await fetch(base + '/dsh-bili/download?id=' + encodeURIComponent(audioDl.id), { method: 'DELETE' })
  }
} else {
  console.log('SKIP download-dir e2e（拿不到热门列表）')
}

// ⑤'' 分P 时长：/play 必须返回**本P**时长（view.duration 是各P 之和，用它当进度条总长是错的）
{
  const mpBv = 'BV1xn1kzZEuB' // 2P：P1 27690s / P2 7859s（用户实际遇到的那支）
  const mpP1 = await (await fetch(base + '/dsh-bili/play?bvid=' + mpBv + '&p=1')).json()
  const mpP2 = await (await fetch(base + '/dsh-bili/play?bvid=' + mpBv + '&p=2')).json()
  if (mpP1.ok === true && mpP2.ok === true && Array.isArray(mpP1.pages) && mpP1.pages.length > 1) {
    const sum = mpP1.pages.reduce((a, x) => a + (Number(x.duration) || 0), 0)
    ok(
      '分P：play 返回本P 时长（不是整部各P之和）',
      mpP1.duration > 0 && mpP2.duration > 0 && mpP1.duration !== mpP2.duration && mpP1.duration !== sum && mpP2.duration !== sum,
      { p1: mpP1.duration, p2: mpP2.duration, sum },
    )
    ok(
      '分P：本P 时长与 pages 列表一致 + cid 跟着 P 走',
      mpP1.duration === mpP1.pages[0].duration && mpP2.duration === mpP2.pages[1].duration && mpP1.cid !== mpP2.cid,
      { p1: mpP1.duration, pg1: mpP1.pages[0].duration, p2: mpP2.duration, pg2: mpP2.pages[1].duration },
    )
  } else {
    console.log('SKIP 分P 时长 e2e（该视频已不是多P / 网络不可用）:', mpP1.error || mpP2.error || '')
  }
}

// ⑤''' 目录树（面板里「选择目录」用）：只列目录、只读、挡 cross-site。
{
  ok('config exposes browse route', !!(cfg.download && cfg.download.browse && cfg.download.browse.includes('/browse')), cfg.download)
  // 平台起点：纯函数，不依赖真实磁盘
  const winRoots = rootsForPlatform('win32', 'C:\\Users\\x')
  ok('win32 roots include drives', winRoots.some((r) => r === 'C:\\') && winRoots[0].includes('Users'), winRoots.slice(0, 3))
  const linRoots = rootsForPlatform('linux', '/home/x')
  ok('linux roots include / and home', linRoots.includes('/') && linRoots.includes('/home/x') && linRoots.includes('/mnt'), linRoots)

  const rootsRes = await (await fetch(base + '/dsh-bili/browse')).json()
  ok(
    'browse without path returns platform roots',
    rootsRes.ok === true && rootsRes.path === '' && Array.isArray(rootsRes.roots) && rootsRes.roots.length > 0,
    { path: rootsRes.path, n: rootsRes.roots && rootsRes.roots.length },
  )

  const subDir = path.join(TMP_HOME, 'browse-sub')
  fsx.mkdirSync(subDir, { recursive: true })
  fsx.writeFileSync(path.join(TMP_HOME, 'browse-file.txt'), 'x')
  const listed = await (await fetch(base + '/dsh-bili/browse?path=' + encodeURIComponent(TMP_HOME))).json()
  ok(
    'browse lists subdirs and skips files',
    listed.ok === true &&
      listed.path === TMP_HOME &&
      listed.dirs.some((d) => d.path === subDir) &&
      !listed.dirs.some((d) => /browse-file/.test(String(d.path))),
    listed.dirs && listed.dirs.map((d) => d.name),
  )
  ok('browse reports parent dir', typeof listed.parent === 'string' && listed.parent.length > 0, listed.parent)

  // 传文件路径 → 退到它所在目录（用户常从「最近文件」粘路径）
  const asFile = await (await fetch(base + '/dsh-bili/browse?path=' + encodeURIComponent(path.join(TMP_HOME, 'browse-file.txt')))).json()
  ok('browse on a file falls back to its parent dir', asFile.ok === true && asFile.path === TMP_HOME, asFile.path)

  // 相对路径 / 不存在的目录 → ok:true 但带可读 error（树里显示，不崩）
  const relBrowse = await (await fetch(base + '/dsh-bili/browse?path=' + encodeURIComponent('relative/dir'))).json()
  ok('browse rejects relative path with readable error', relBrowse.ok === true && String(relBrowse.error || '').includes('绝对路径'), relBrowse.error)
  const goneBrowse = await (await fetch(base + '/dsh-bili/browse?path=' + encodeURIComponent(path.join(TMP_HOME, 'nope-xyz')))).json()
  ok('browse on missing dir degrades gracefully', goneBrowse.ok === true && !!goneBrowse.error, goneBrowse.error)

  // 跨站防护：这个路由能扫盘，绝不能让任意网页借本机端口列目录
  const cross = await fetch(base + '/dsh-bili/browse?path=' + encodeURIComponent(TMP_HOME), {
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  })
  ok('browse blocks cross-site requests', cross.status === 403, cross.status)
}

// ⑤'''' 断点续传：本地服务器第一次「下到 100KB 就掐连接」，客户端应带 Range 续传把文件补完。
// 对应的线上问题是「大视频下载失败: aborted」——CDN 中途断流且没有重试。
{
  const TOTAL = 300 * 1024
  const body = Buffer.alloc(TOTAL)
  for (let i = 0; i < TOTAL; i += 1) body[i] = i % 251
  const ranges = []
  let flakyHits = 0
  const flaky = http.createServer((req, res) => {
    flakyHits += 1
    const range = String(req.headers.range || '')
    ranges.push(range)
    const m = /bytes=(\d+)-/.exec(range)
    if (!m) {
      // 第一次：只发 100KB 就断开连接（模拟 CDN 掐流）
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(TOTAL) })
      res.write(body.subarray(0, 100 * 1024))
      setTimeout(() => {
        try {
          res.destroy()
        } catch {
          /* ignore */
        }
      }, 30)
      return
    }
    const from = Number(m[1])
    if (from >= TOTAL) {
      res.writeHead(416)
      res.end()
      return
    }
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(TOTAL - from),
      'Content-Range': `bytes ${from}-${TOTAL - 1}/${TOTAL}`,
      'Accept-Ranges': 'bytes',
    })
    res.end(body.subarray(from))
  })
  await new Promise((r) => flaky.listen(0, '127.0.0.1', r))
  const flakyPort = flaky.address().port
  const resumeDest = path.join(TMP_HOME, 'resume.bin')
  const dlTest = createDownloader(TMP_HOME)
  try {
    await dlTest._downloadFileForTest(`http://127.0.0.1:${flakyPort}/big.bin`, resumeDest)
    const got = fsx.readFileSync(resumeDest)
    ok('resume after aborted connection completes the file', got.length === TOTAL && Buffer.compare(got, body) === 0, got.length)
    ok('resume retried the request', flakyHits >= 2, flakyHits)
    ok('resume sent a Range header on retry', ranges.some((r) => /^bytes=\d+-/.test(r)), ranges)
  } catch (e) {
    ok('resume after aborted connection completes the file', false, e && e.message)
  }

  // 一直掐流的服务器：重试到上限后要给可读错误（不是裸的 "aborted"）
  let alwaysHits = 0
  const always = http.createServer((req, res) => {
    alwaysHits += 1
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(TOTAL) })
    res.write(body.subarray(0, 8 * 1024))
    setTimeout(() => {
      try {
        res.destroy()
      } catch {
        /* ignore */
      }
    }, 20)
  })
  await new Promise((r) => always.listen(0, '127.0.0.1', r))
  const alwaysDest = path.join(TMP_HOME, 'always.bin')
  let alwaysErr = null
  try {
    await dlTest._downloadFileForTest(`http://127.0.0.1:${always.address().port}/x.bin`, alwaysDest)
  } catch (e) {
    alwaysErr = e
  }
  ok('always-aborting server surfaces a readable error', !!alwaysErr && /连接被中断/.test(String(alwaysErr.message)), alwaysErr && alwaysErr.message)
  ok('always-aborting server was retried several times', alwaysHits >= 3, alwaysHits)
  flaky.close()
  always.close()
}

if (shortestCancel && shortestCancel.bvid) {
  const start = await (
    await fetch(base + '/dsh-bili/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bvid: shortestCancel.bvid }),
    })
  ).json()
  if (start.ok === true && start.id) {
    const del = await (await fetch(base + '/dsh-bili/download?id=' + encodeURIComponent(start.id), { method: 'DELETE' })).json()
    ok('download cancel accepted', del.ok === true && del.task && (del.task.status === 'cancelled' || del.task.status === 'downloading'), del.task && del.task.status)
    let finalTask = del.task
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 500))
      const cur = await (await fetch(base + '/dsh-bili/download?id=' + encodeURIComponent(start.id))).json()
      if (cur.ok === true && cur.task) {
        finalTask = cur.task
        if (cur.task.status === 'cancelled' || cur.task.status === 'done' || cur.task.status === 'error') break
      }
    }
    ok('download cancel settles to cancelled', finalTask && finalTask.status === 'cancelled', finalTask && finalTask.status)
    const partGone = !fsx.existsSync(finalTask.path) && !fsx.existsSync(finalTask.path + '.part')
    ok('download cancel cleans up files', partGone, finalTask.path)
  } else {
    // 解析失败（如无外网）不算测试失败，只提示跳过。
    console.log('SKIP download-cancel e2e（无法发起真实下载）:', start.error || '')
  }
}
// 取消/结束后再 DELETE → 404
const dlUnknownDel = await (await fetch(base + '/dsh-bili/download?id=definitely-not-exist', { method: 'DELETE' })).json()
ok('download cancel unknown id returns 404', dlUnknownDel.ok === false, dlUnknownDel)

// ① config 应暴露 auth 路由供客户端使用
ok(
  'config exposes auth routes',
  !!(cfg.auth && cfg.auth.create && cfg.auth.image && cfg.auth.poll && cfg.auth.status && cfg.auth.logout),
  cfg.auth,
)
// 「视频详情点击打开浏览器」路由：只接受合法 BV 号（非法 → 400，不调起浏览器）
ok('config exposes open route', typeof cfg.open === 'string' && cfg.open.includes('/dsh-bili/open'), cfg.open)
const openBad = await (await fetch(base + '/dsh-bili/open?bvid=not-a-bv')).json()
ok('open route rejects invalid bvid', openBad.ok === false && typeof openBad.error === 'string', openBad)
const openMissing = await (await fetch(base + '/dsh-bili/open')).json()
ok('open route requires bvid', openMissing.ok === false, openMissing)

// 插件信息：GitHub 主页跳转（白名单）+ 检查更新
ok('config exposes open-url route', typeof cfg.openUrl === 'string' && cfg.openUrl.includes('/dsh-bili/open-url'), cfg.openUrl)
ok('config exposes update route', typeof cfg.update === 'string' && cfg.update.includes('/dsh-bili/update'), cfg.update)
ok('config exposes repo info', !!(cfg.repo && cfg.repo.url && cfg.repo.url.indexOf('github.com') !== -1), cfg.repo)
{
  // 非白名单域名必须被拒绝（绝不能把任意 URL 拼进系统命令）。
  const evil = await (
    await fetch(base + '/dsh-bili/open-url?url=' + encodeURIComponent('https://evil.example.com/x'))
  ).json()
  ok('open-url rejects non-whitelisted host', evil.ok === false, evil)
  const badScheme = await (
    await fetch(base + '/dsh-bili/open-url?url=' + encodeURIComponent('file:///C:/Windows/System32/calc.exe'))
  ).json()
  ok('open-url rejects non-http scheme', badScheme.ok === false, badScheme)
}
{
  const upd = await (await fetch(base + '/dsh-bili/update')).json()
  ok(
    'update route returns version info',
    typeof upd === 'object' &&
      typeof upd.current === 'string' &&
      (upd.ok === true ? typeof upd.latest === 'string' && typeof upd.hasUpdate === 'boolean' : typeof upd.error === 'string'),
    { ok: upd.ok, current: upd.current, latest: upd.latest, hasUpdate: upd.hasUpdate, error: upd.error },
  )
}

// ② poll 状态解析回归：新版接口状态在 data.code（顶层 code 恒为 0），绝不能误判为"登录成功"
const pollWait = parsePoll({ code: 0, message: 'OK', data: { url: '', refresh_token: '', timestamp: 0, code: 86101, message: '未扫码' } }, {})
ok('poll wait from data.code (new api)', pollWait.status === 'wait', pollWait.status)
ok('poll scanned', parsePoll({ code: 0, data: { code: 86090 } }, {}).status === 'scanned')
ok('poll expired', parsePoll({ code: 0, data: { code: 86038 } }, {}).status === 'expired')
ok('poll wait from top-level (old api)', parsePoll({ code: 86101, message: '未扫码' }, {}).status === 'wait')
const pollOk = parsePoll(
  { code: 0, data: { code: 0, url: 'https://x/', message: '' } },
  { 'set-cookie': ['SESSDATA=abc123; Path=/', 'bili_jct=def456; Path=/'] },
)
ok('poll ok status', pollOk.status === 'ok' && pollOk.url === 'https://x/')
ok('poll ok captures set-cookie', pollOk.setCookie.some((c) => c.name === 'SESSDATA' && c.value === 'abc123'), pollOk.setCookie)

// ③ saveAuth 收紧权限后文件必须仍可读（Windows icacls 锁死凭据文件的回归）
const RESTRICT_HOME = path.join(TMP_HOME, 'restrict-test')
saveAuth(RESTRICT_HOME, { savedAt: 'x', cookie: 'SESSDATA=unit-test; bili_jct=j', nav: null })
let restrictReadable = ''
try {
  restrictReadable = fsx.readFileSync(path.join(RESTRICT_HOME, 'dsh-bili-bg-auth.json'), 'utf8')
} catch {
  restrictReadable = ''
}
ok('auth file readable after restrict', restrictReadable.includes('SESSDATA=unit-test'))

// ② 未登录时“首页推荐”应优雅返回 needAuth（不发网络请求，不报错崩）
const feedOut = await (await fetch(base + '/dsh-bili/queue?source=feed&count=5')).json()
ok('feed needAuth when logged out', feedOut.ok === true && feedOut.needAuth === true && Array.isArray(feedOut.list), {
  needAuth: feedOut.needAuth,
  n: feedOut.list?.length,
})

// ③ 写入一个“假登录态”文件（离线），验证：能读出登录态、但绝不把 Cookie 回显给页面
const AUTH_FILE = path.join(TMP_HOME, 'dsh-bili-bg-auth.json')
fsx.writeFileSync(
  AUTH_FILE,
  JSON.stringify({
    savedAt: new Date().toISOString(),
    cookie: 'SESSDATA=topsecret-jct; bili_jct=topsecret-jct',
    nav: { isLogin: true, uname: '测试号', mid: 42, face: '' },
  }),
)
const authIn = await (await fetch(base + '/dsh-bili/auth/status')).json()
ok('auth-status reads login', authIn.ok === true && authIn.loggedIn === true && authIn.account?.uname === '测试号', authIn)
ok(
  'auth-status never exposes cookie',
  !JSON.stringify(authIn).includes('SESSDATA') && !JSON.stringify(authIn).includes('bili_jct'),
  authIn,
)

// ④ 退出登录：清本地文件后应回到未登录
const logoutRes = await (
  await fetch(base + '/dsh-bili/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
).json()
ok('auth logout ok', logoutRes.ok === true && logoutRes.loggedIn === false)
const authOut = await (await fetch(base + '/dsh-bili/auth/status')).json()
ok('auth-status after logout is logged out', authOut.ok === true && authOut.loggedIn === false, authOut)

// ⑤ QR 编码器离线单元：有效 PNG + 方阵边长为奇
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const qrImg = qrPng('https://passport.bilibili.com/h5/login?code=abc123&isSnsLogin=0&accountType=1')
ok('qr png signature', Buffer.compare(qrImg.subarray(0, 8), PNG_SIG) === 0, { len: qrImg.length })
const qrMat = qrMatrix('hello world qr')
ok(
  'qr matrix is square & odd',
  Array.isArray(qrMat) && qrMat.length > 0 && qrMat.length % 2 === 1 && qrMat.every((r) => Array.isArray(r) && r.length === qrMat.length),
  { n: qrMat && qrMat.length },
)

// ⑥ 二维码登录路由（生成 + PNG 渲染）端到端（需要外网，与既有 play/queue 用例同要求）
const qrGen = await (
  await fetch(base + '/dsh-bili/auth/qr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
).json()
ok('auth-qr generate', qrGen.ok === true && !!qrGen.key && !!qrGen.image, { hasKey: !!qrGen.key })
if (qrGen.ok && qrGen.key) {
  const imgRes = await fetch(base + qrGen.image)
  const imgBuf = Buffer.from(await imgRes.arrayBuffer())
  ok('auth-qr png route', imgRes.status === 200 && imgRes.headers.get('content-type') === 'image/png', {
    status: imgRes.status,
    type: imgRes.headers.get('content-type'),
    len: imgBuf.length,
  })
  ok('auth-qr png signature', Buffer.compare(imgBuf.subarray(0, 8), PNG_SIG) === 0)
}

// media with Range
const mediaRes = await fetch(base + '/dsh-bili/media?bvid=BV1GJ411x7h7&cid=137649199', {
  headers: { Range: 'bytes=0-2047' },
})
ok('media-range', mediaRes.status === 206 && !!mediaRes.headers.get('content-range'), {
  status: mediaRes.status,
  range: mediaRes.headers.get('content-range'),
})
// 媒体响应必须带 ACAO（MSE 从页面直连 127.0.0.1 跨源读 body）。
ok('media response exposes ACAO', mediaRes.headers.get('access-control-allow-origin') === '*', {
  acao: mediaRes.headers.get('access-control-allow-origin'),
})
try {
  await mediaRes.body?.cancel?.()
} catch {
  /* ignored */
}

// CORS 预检回归：MSE 从页面直连 127.0.0.1 拉 DASH 分轨时会先发 OPTIONS（带 Range 触发）。
// 处理器必须**立刻**答 204 + CORS 头；绝不能当成媒体 GET 去上游拉整条 m4s（会永久挂住，
// 浏览器 fetch 永不 resolve ⇒ 表现「提示高清播放中但画面永远不出来」）。
const preflight = await fetch(base + '/dsh-bili/media?bvid=BV1GJ411x7h7&cid=137649199&kind=video&idx=0&qn=80', {
  method: 'OPTIONS',
  headers: {
    Origin: 'dsh-app://x',
    'Access-Control-Request-Method': 'GET',
    'Access-Control-Request-Headers': 'range',
  },
})
ok('media preflight returns 204', preflight.status === 204, { status: preflight.status })
ok(
  'media preflight allows CORS + Range',
  preflight.headers.get('access-control-allow-origin') === '*' &&
    String(preflight.headers.get('access-control-allow-headers') || '')
      .toLowerCase()
      .indexOf('range') !== -1 &&
    String(preflight.headers.get('access-control-allow-methods') || '').indexOf('GET') !== -1,
  {
    origin: preflight.headers.get('access-control-allow-origin'),
    headers: preflight.headers.get('access-control-allow-headers'),
    methods: preflight.headers.get('access-control-allow-methods'),
  },
)
ok('media preflight has empty body', (await preflight.text()).length === 0)
// PNA(Private Network Access):dsh-app 页面直连本地端口的预检必须放行
// Access-Control-Allow-Private-Network,否则 fetch 直接 TypeError。
ok(
  'media preflight allows Private Network Access',
  preflight.headers.get('access-control-allow-private-network') === 'true',
  { acapn: preflight.headers.get('access-control-allow-private-network') },
)
// 跨站防护:恶意网页借本机端口代拉 B 站内容 → 拒 403(与 DSH Host/Origin 围栏同策略)
const crossSite = await fetch(base + '/dsh-bili/media?bvid=BV1GJ411x7h7&cid=137649199', {
  headers: { 'Sec-Fetch-Site': 'cross-site' },
})
ok('media route rejects cross-site requests', crossSite.status === 403, { status: crossSite.status })
// 预检必须很快返回（衡量是否误走媒体代理导致挂住）；本地 204 应远低于 2s。
const pfStart = Date.now()
await fetch(base + '/dsh-bili/media?bvid=BV1GJ411x7h7&cid=137649199&kind=video&idx=0&qn=80', {
  method: 'OPTIONS',
  headers: { Origin: 'dsh-app://x', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'range' },
})
ok('media preflight is fast (not proxied)', Date.now() - pfStart < 2000, { ms: Date.now() - pfStart })
// 真实 GET 仍必须带 ACAO（否则跨源读 body 也会被拦）。注意：临时 home 没有登录 Cookie，
// DASH 分轨可能拿不到而回 502；这里只在成功 206 时校验响应头（CORS 头由统一头逻辑给出）。
const dashMedia = await fetch(base + '/dsh-bili/media?bvid=BV1GJ411x7h7&cid=137649199&kind=video&idx=0&qn=80', {
  headers: { Range: 'bytes=0-1023' },
})
if (dashMedia.status === 206) {
  ok('dash media GET exposes ACAO for MSE fetch', dashMedia.headers.get('access-control-allow-origin') === '*', {
    status: dashMedia.status,
    acao: dashMedia.headers.get('access-control-allow-origin'),
  })
} else {
  console.log('SKIP dash media GET ACAO（未登录/无分轨）:', dashMedia.status)
}
try {
  await dashMedia.body?.cancel?.()
} catch {
  /* ignored */
}

// ⑥ PGC（番剧）：免费集可播/可代理；会员集无大会员 → 必须识别成「试看」。
// 依赖真实 B 站接口：任何网络/风控失败都只 SKIP，不让测试变红。
{
  // 下载路由的参数校验（不发网络）：ep 必须数字、缺 bvid/ep 要 400。
  const dlBadEp = await (
    await fetch(base + '/dsh-bili/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ep: 'not-a-number' }),
    })
  ).json()
  ok('pgc download rejects non-numeric ep', dlBadEp.ok === false && typeof dlBadEp.error === 'string', dlBadEp)
  const dlNoTarget = await (
    await fetch(base + '/dsh-bili/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'audio' }),
    })
  ).json()
  ok('pgc download needs bvid or ep', dlNoTarget.ok === false && typeof dlNoTarget.error === 'string', dlNoTarget)
  // media 缺 cid：必须在解析上游前拒绝（ep 单集也需要 cid）
  const mediaNoCid = await fetch(base + '/dsh-bili/media?ep=267851')
  ok('pgc media requires cid', mediaNoCid.status === 400, mediaNoCid.status)
  try {
    await mediaNoCid.body?.cancel?.()
  } catch {
    /* ignore */
  }

  const FREE_EP = 267851 // 鬼灭之刃 S1 E1（免费）
  const FREE_CID = 125463156
  const VIP_EP = 267852 // S1 E2（会员集，无大会员只给试看片段）
  const free = await (await fetch(base + `/dsh-bili/play?ep=${FREE_EP}&hd=1&qn=80`)).json()
  if (free.ok === true && free.pgc === true) {
    ok(
      'pgc free episode plays with dash tracks',
      free.hd === true && Array.isArray(free.videoTracks) && free.videoTracks.length > 0 && Array.isArray(free.audioTracks) && free.audioTracks.length > 0,
      { ep: free.epId, hd: free.hd, v: free.videoTracks?.length, a: free.audioTracks?.length },
    )
    ok(
      'pgc play exposes support_formats with official quality names',
      Array.isArray(free.supportFormats) &&
        free.supportFormats.length > 0 &&
        free.supportFormats.every((f) => Number(f.quality) > 0 && !!String(f.new_description || f.description || '').trim()),
      { n: free.supportFormats && free.supportFormats.length, labels: free.supportFormats && free.supportFormats.map((f) => f.new_description) },
    )
    ok(
      'pgc free episode media urls carry ep (not bvid)',
      String(free.src).includes(`ep=${FREE_EP}`) &&
        free.videoTracks.every((t) => String(t.media).includes(`ep=${FREE_EP}`) && String(t.media).includes(`cid=${FREE_CID}`)),
      { src: free.src, first: free.videoTracks[0] && free.videoTracks[0].media },
    )
    ok(
      'pgc page metadata maps episodes (第N话 + 秒级时长)',
      Array.isArray(free.pages) &&
        free.pages.length > 1 &&
        free.pages[0].epId === FREE_EP &&
        free.pages[0].duration > 1000 &&
        /第\d+话/.test(free.pages[0].epLabel || ''),
      free.pages && free.pages[0],
    )
    ok(
      'pgc episode list marks membership badges',
      Array.isArray(free.pages) && free.pages.some((p) => p.badgeText === '会员'),
      free.pages && free.pages.filter((p) => p.badgeText).slice(0, 3).map((p) => [p.epLabel, p.badgeText]),
    )
    ok(
      'pgc season exposes trailer/section groups',
      Array.isArray(free.sections) &&
        free.sections.length > 0 &&
        free.sections.some((g) => Array.isArray(g.episodes) && g.episodes.length > 0 && g.episodes[0].section === true),
      free.sections && free.sections.map((g) => [g.title, g.episodes.length]),
    )
    const pgcMedia = await fetch(base + `/dsh-bili/media?ep=${FREE_EP}&cid=${FREE_CID}&kind=video&idx=0&qn=80`, {
      headers: { Range: 'bytes=0-2047' },
    })
    ok('pgc dash media returns 206', pgcMedia.status === 206 && !!pgcMedia.headers.get('content-range'), {
      status: pgcMedia.status,
      range: pgcMedia.headers.get('content-range'),
    })
    try {
      await pgcMedia.body?.cancel?.()
    } catch {
      /* ignore */
    }
    // dsh-app 转发层可能丢 Range 头：客户端把范围塞进 `_br` 查询参数，宿主必须认。
    const brMedia = await fetch(
      base + `/dsh-bili/media?ep=${FREE_EP}&cid=${FREE_CID}&kind=video&idx=0&qn=80&_br=0-1023`,
    )
    ok(
      'pgc media honours _br query range without Range header',
      brMedia.status === 206 && String(brMedia.headers.get('content-range') || '').startsWith('bytes 0-1023/'),
      { status: brMedia.status, range: brMedia.headers.get('content-range') },
    )
    try {
      await brMedia.body?.cancel?.()
    } catch {
      /* ignore */
    }
  } else {
    console.log('SKIP pgc free episode e2e（网络/风控/地区限制）:', free.error || JSON.stringify(free).slice(0, 160))
  }

  // 回归：先经 media 代理一段「不带集元数据」的单文件流，再 /play 同一集；缓存键必须
  // 区分「纯代理」与「带元数据的试看判定」，否则试看标记会被静默丢掉（当成正片）。
  const vipMedia = await fetch(base + `/dsh-bili/media?ep=${VIP_EP}&cid=126679498`, {
    headers: { Range: 'bytes=0-1023' },
  })
  ok('pgc trial single-file media returns 206', vipMedia.status === 206 && !!vipMedia.headers.get('content-range'), {
    status: vipMedia.status,
    range: vipMedia.headers.get('content-range'),
  })
  try {
    await vipMedia.body?.cancel?.()
  } catch {
    /* ignore */
  }
  const trial = await (await fetch(base + `/dsh-bili/play?ep=${VIP_EP}&hd=1&qn=80`)).json()
  if (trial.ok === true && trial.pgc === true) {
    ok(
      'pgc member episode without vip is marked trial',
      trial.trial === true && trial.hd === false && trial.trialSeconds > 0,
      { trial: trial.trial, ts: trial.trialSeconds, full: trial.fullDuration, hd: trial.hd },
    )
    ok(
      'pgc trial stream is much shorter than the episode',
      trial.fullDuration > trial.trialSeconds && trial.duration === trial.trialSeconds,
      { duration: trial.duration, ts: trial.trialSeconds, full: trial.fullDuration },
    )
    ok(
      'pgc trial single-file src carries ep',
      String(trial.src).includes(`ep=${VIP_EP}`) && String(trial.src).includes(`cid=${trial.cid}`),
      trial.src,
    )
  } else {
    console.log('SKIP pgc member trial e2e（网络/风控）:', trial.error || JSON.stringify(trial).slice(0, 160))
  }

  // ss + p=2：整季入口按分集序号选第 2 集（会员集 → 试看）。
  const ss = await (await fetch(base + '/dsh-bili/play?ss=26801&p=2&hd=1&qn=80')).json()
  if (ss.ok === true && ss.pgc === true) {
    ok(
      'pgc ss entry with p=2 selects the 2nd episode',
      ss.epId === VIP_EP && ss.pid === 2 && ss.epIndex === 2,
      { ep: ss.epId, pid: ss.pid, epIndex: ss.epIndex },
    )
  } else {
    console.log('SKIP pgc ss entry e2e（网络/风控）:', ss.error || JSON.stringify(ss).slice(0, 160))
  }

  // 预告（season.section）里的 ep 也能直接播：section=true / sectionTitle 有值 / pid=0。
  const SECTION_EP = 265685 // 鬼灭 S1「预告其他」里的 PV
  const secPlay = await (await fetch(base + `/dsh-bili/play?ep=${SECTION_EP}&hd=1&qn=80`)).json()
  if (secPlay.ok === true && secPlay.pgc === true) {
    ok(
      'pgc section episode plays and is marked as section',
      secPlay.epId === SECTION_EP &&
        secPlay.section === true &&
        typeof secPlay.sectionTitle === 'string' &&
        secPlay.sectionTitle.length > 0 &&
        secPlay.pid === 0,
      { ep: secPlay.epId, section: secPlay.section, title: secPlay.sectionTitle, pid: secPlay.pid, dur: secPlay.duration },
    )
  } else {
    console.log('SKIP pgc section episode e2e（网络/风控）:', secPlay.error || JSON.stringify(secPlay).slice(0, 160))
  }
}

// ⑥' UGC 合集/播放列表：单 P 视频也可能属于 UP 主合集，view.ugc_season 要透传给前端。
{
  const coll = await (await fetch(base + '/dsh-bili/play?bvid=BV1vFkWzUESQ')).json()
  if (coll.ok === true && coll.season && Array.isArray(coll.season.episodes)) {
    ok(
      'BV ugc_season collection exposed',
      coll.season.episodes.length > 1 &&
        coll.season.episodes.every((e) => e.bvid && e.title) &&
        coll.season.episodes.some((e) => e.bvid === 'BV1vFkWzUESQ'),
      { title: coll.season.title, n: coll.season.episodes.length },
    )
  } else {
    console.log('SKIP BV ugc_season e2e（网络/风控/无合集）:', coll.error || JSON.stringify(coll).slice(0, 160))
  }
  // 未开播季（ss358611）应像 B 站网页一样回退到第一个 PV，而不是让连播随机跳一支。
  const unair = await (await fetch(base + '/dsh-bili/play?ss=358611&hd=0&p=1')).json()
  if (unair.ok === true && unair.section === true) {
    ok(
      'unreleased season falls back to first PV',
      unair.sectionFallback === true && unair.epId > 0 && /PV|预告|花絮/.test(String(unair.epTitle || '')),
      { epTitle: unair.epTitle, epId: unair.epId },
    )
  } else {
    console.log('SKIP unreleased-season PV fallback e2e（网络/风控/已上线）:', unair.error || JSON.stringify(unair).slice(0, 160))
  }
}

// ⑦ 0.15.0 列表页「番剧」入口：索引/最近更新匿名可用；正在追未登录返回 needAuth。
{
  ok('config exposes pgc list route', typeof cfg.pgc === 'string' && cfg.pgc.includes('/dsh-bili/pgc'), cfg.pgc)
  const pgcIndex = await (
    await fetch(base + '/dsh-bili/pgc?mode=index&seasonType=1&order=2&page=1&count=5')
  ).json()
  if (pgcIndex.ok === true && Array.isArray(pgcIndex.list) && pgcIndex.list.length > 0) {
    const first = pgcIndex.list[0]
    ok(
      'pgc index returns mapped season rows',
      first.kind === 'pgc' &&
        first.seasonId > 0 &&
        typeof first.title === 'string' &&
        first.title.length > 0 &&
        /^https:\/\//.test(String(first.cover || '')) &&
        typeof first.pid === 'number',
      first,
    )
    ok(
      'pgc index has more pages',
      pgcIndex.hasMore === true && typeof pgcIndex.total === 'number',
      { hasMore: pgcIndex.hasMore, total: pgcIndex.total },
    )
  } else {
    console.log('SKIP pgc index e2e（网络/风控）:', pgcIndex.error || JSON.stringify(pgcIndex).slice(0, 160))
  }

  const pgcMovie = await (await fetch(base + '/dsh-bili/pgc?mode=index&seasonType=2&order=0&page=1&count=3')).json()
  if (pgcMovie.ok === true && Array.isArray(pgcMovie.list)) {
    ok(
      'pgc index supports movie category',
      pgcMovie.list.length > 0 && pgcMovie.list.every((x) => x.seasonType === 2),
      pgcMovie.list.slice(0, 3).map((x) => [x.title, x.seasonType]),
    )
  } else {
    console.log('SKIP pgc movie index e2e（网络/风控）:', pgcMovie.error || JSON.stringify(pgcMovie).slice(0, 160))
  }

  const pgcFollow = await (await fetch(base + '/dsh-bili/pgc?mode=follow&type=1&page=1&count=5')).json()
  ok(
    'pgc follow requires login when logged out',
    pgcFollow.ok === true && pgcFollow.needAuth === true && Array.isArray(pgcFollow.list) && pgcFollow.list.length === 0,
    pgcFollow,
  )
}

console.log(`\n${pass} checks passed`)
server.close()
try {
  fsx.rmSync(TMP_HOME, { recursive: true, force: true })
} catch {
  /* ignore */
}
