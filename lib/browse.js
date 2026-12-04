/**
 * dsh-bili-bg — 目录浏览（宿主侧）。
 *
 * 面板里「选择目录」的树形组件走这里：**只列目录，不读文件内容、不做任何写操作**。
 * 存在的意义：Web 模式 / Linux 或 WSL 无头环境根本没有可见桌面，弹不了系统「另存为」，
 * 只能在页面里挑路径。
 *
 * 返回结构（JSON 友好）：
 *   { ok:true, path, parent, roots:[...], dirs:[{name,path}], error?, truncated? }
 *   - path 为空 / 不可访问 → path:'' + roots（Windows 盘符 / Linux 的 /、~、/mnt…），
 *     前端渲染成「选一个起点」。
 *   - parent 为 null 表示已经在根（`C:\` 或 `/`），前端把「上级」按钮禁用。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expandDir } from './download.js'

/** 一次最多返回多少个子目录（超大目录别把面板撑爆）。 */
const MAX_DIRS = 400

/**
 * 各平台的浏览起点（候选，未做存在性过滤——方便单测平台分支）。
 * 顺序即前端展示顺序：家目录最有用，放最前。
 */
export function rootsForPlatform(platform, homeDir) {
  const home = String(homeDir || os.homedir())
  if (platform === 'win32') {
    const drives = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => l + ':\\')
    return [home, path.join(home, 'Downloads'), ...drives]
  }
  if (platform === 'darwin') return [home, home + '/Downloads', '/Volumes', '/', '/opt', '/usr/local']
  return [home, home + '/Downloads', '/', '/mnt', '/media', '/srv', '/opt']
}

/** 过滤掉不存在 / 不是目录的候选，并去重。 */
export function listRoots(platform = process.platform, homeDir = os.homedir()) {
  const out = []
  const seen = new Set()
  for (const raw of rootsForPlatform(platform, homeDir)) {
    let p = String(raw || '')
    if (!p) continue
    if (!path.isAbsolute(p)) continue
    try {
      p = path.resolve(p)
    } catch {
      continue
    }
    const key = platform === 'win32' ? p.toLowerCase() : p
    if (seen.has(key)) continue
    try {
      if (!fs.statSync(p).isDirectory()) continue
    } catch {
      continue
    }
    seen.add(key)
    out.push({ name: p, path: p })
  }
  return out
}

/** 已到根（`C:\`、`/`）返回 null，否则返回上一级。 */
function parentOf(dir) {
  let parsed
  try {
    parsed = path.parse(dir)
  } catch {
    return null
  }
  if (dir === parsed.root) return null
  const up = path.dirname(dir)
  if (!up || up === dir) return null
  return up
}

/** 目录排序：隐藏项排后面，其余按自然序（2 < 10）。 */
function cmpEntry(a, b) {
  const ah = String(a.name).startsWith('.') ? 1 : 0
  const bh = String(b.name).startsWith('.') ? 1 : 0
  if (ah !== bh) return ah - bh
  return String(a.name).localeCompare(String(b.name), 'zh-Hans-CN', { numeric: true, sensitivity: 'base' })
}

/**
 * 列出某目录下的子目录。
 * @param {string} rawPath 绝对路径（支持 ~ / %VAR% / $VAR）；空 → 返回起点列表
 * @param {{platform?: string, homeDir?: string}} [opts]
 */
export function listDirs(rawPath, opts = {}) {
  const platform = opts.platform || process.platform
  const homeDir = opts.homeDir || os.homedir()
  const roots = listRoots(platform, homeDir)
  const wanted = expandDir(rawPath)
  if (!wanted) return { ok: true, path: '', parent: null, roots, dirs: [] }
  if (!path.isAbsolute(wanted)) {
    return { ok: true, path: '', parent: null, roots, dirs: [], error: '需要绝对路径' }
  }
  let dir = path.resolve(wanted)
  let missing = ''
  let stat = null
  try {
    stat = fs.statSync(dir)
  } catch {
    stat = null
  }
  if (!stat) {
    // 目录还不存在（常见：输入框里是「默认下载目录」但用户还没下过）→ 退到最近的已存在上级，
    // 让目录树仍能继续浏览，并把这件事作为提示带回前端。
    let probe = dir
    let up = parentOf(probe)
    let hops = 0
    let found = ''
    while (up && hops < 40) {
      try {
        if (fs.statSync(up).isDirectory()) {
          found = up
          break
        }
      } catch {
        /* 继续往上找 */
      }
      probe = up
      up = parentOf(probe)
      hops += 1
    }
    if (!found) return { ok: true, path: '', parent: null, roots, dirs: [], error: '目录不存在或不可访问：' + dir }
    missing = dir
    dir = found
    try {
      stat = fs.statSync(dir)
    } catch {
      return { ok: true, path: '', parent: null, roots, dirs: [], error: '目录不存在或不可访问：' + dir }
    }
  }
  // 传进来的是文件 → 退到它所在目录（用户可能从「最近文件」的路径粘过来）
  if (!stat.isDirectory()) dir = path.dirname(dir)

  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    return {
      ok: true,
      path: dir,
      parent: parentOf(dir),
      roots,
      dirs: [],
      error: '无法读取该目录（' + (e && (e.code || e.message) ? e.code || e.message : String(e)) + '）',
    }
  }

  const dirs = []
  for (const ent of entries) {
    let isDir = ent.isDirectory()
    if (!isDir && ent.isSymbolicLink()) {
      // 符号链接到目录的也算（Linux 上很常见，比如 ~/Projects -> /data/Projects）
      try {
        isDir = fs.statSync(path.join(dir, ent.name)).isDirectory()
      } catch {
        isDir = false
      }
    }
    if (isDir) dirs.push({ name: ent.name, path: path.join(dir, ent.name) })
  }
  dirs.sort(cmpEntry)
  const truncated = dirs.length > MAX_DIRS
  return {
    ok: true,
    path: dir,
    parent: parentOf(dir),
    roots,
    dirs: truncated ? dirs.slice(0, MAX_DIRS) : dirs,
    truncated,
    // 输入的那个目录不存在、已经跳到最近的上级：前端在列表上方提示一句即可
    error: missing ? '该目录还不存在，已跳到最近的上级（下载时会自动创建）' : undefined,
  }
}
