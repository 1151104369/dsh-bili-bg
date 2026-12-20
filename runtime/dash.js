/*
 * dsh-bili-bg — 浏览器端 MSE（Media Source Extensions）DASH 播放器。
 *
 * 这个文件是**脚本文本**（`kind:'script'`），不是模块，整个被宿主读出来塞进结构化
 * 注入行。因此：只用 ES5 级语法；绝不抛未捕获异常（求值失败会让页面起不来）。
 *
 * 它解决一件事：B 站 >720p 走 DASH 分轨（视频/音频两条 fMP4 m4s，各带 init 段），
 * `<video src>` 直接喂单文件 mp4 的路径拿不到。这里在**同一个 <video>** 上用 MSE 挂
 * video/audio 两个 SourceBuffer，由浏览器统一时间轴，保证音画同步：
 *   · 每条轨先 append 自己的 init 段（ftyp+moov），再按文件字节序 append 媒体分片
 *     （MSE 会把每个 moof/mdat 切成可用的媒体片段按 PTS 排进同一条时间轴）；
 *   · 播放中持续把分轨读进来 append（读一段 append 一段，天然"时间序 + init 先"）；
 *   · 边读边解析 moof/tfdt 建立「字节偏移 ↔ 片段时间」索引，供 seek 用；
 *   · seek：落在已缓冲范围内 → 交给 media element 原生快 seek（两轨一起定位，天然同步）；
 *     seek 到未缓冲处 → 对称 flush 两轨 Buffer，都从目标点之前最近的关键帧字节偏移重填；
 *   · 配额（buffer 回收）对两轨对称：当前播放点之前一段全部 remove，避免单轨占满；
 *   · playbackRate 由 media element 统一管（两轨共享同一时钟），本模块不自己计时。
 *
 * 任何 MSE 失败（不支持 / 构造失败 / append 报错 / 下载中断到无法恢复）都会通过
 * onFallback(reason) 通知上层 —— 上层应一键切回 720p 单文件 mp4 模式，绝不白屏。
 *
 * 暴露的纯解析函数（init 边界 / timescale / moof decode time）供 tests/mse.mjs 单测。
 */

;(function (global) {
  'use strict'
  var NS = '__DSH_BILI_DASH__'
  if (global.__DSH_BILI_DASH__) return

  // ────────────────────────────── 小工具 ──────────────────────────────

  function noop() {}
  function u8(buf) {
    return buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer || buf || new ArrayBuffer(0))
  }
  function be32(buf, off) {
    return ((buf[off] << 24) >>> 0) + ((buf[off + 1] << 16) >>> 0) + ((buf[off + 2] << 8) >>> 0) + buf[off + 3]
  }
  function be64(buf, off) {
    var hi = be32(buf, off)
    var lo = be32(buf, off + 4)
    return hi * 4294967296 + lo
  }
  function clamp(v, a, b) {
    if (v < a) return a
    if (v > b) return b
    return v
  }

  /** 4 字节 box 类型是否都是可打印 ASCII（用于流错位时重新同步）。 */
  function isBoxType(type) {
    if (typeof type !== 'string' || type.length !== 4) return false
    for (var i = 0; i < 4; i += 1) {
      var c = type.charCodeAt(i)
      if (c < 0x20 || c > 0x7e) return false
    }
    return true
  }

  // ────────────────────────────── ISO BMFF 只读解析 ──────────────────────────────

  /**
   * 读 `off` 处的一个 box 头。返回 {size,type,header,contentOffset}；不够 8 字节返回 null。
   * size==0 表示延伸到文件尾；size==1 时用 8 字节大尺寸。
   */
  function boxHeaderAt(buf, off) {
    if (off + 8 > buf.length) return null
    var size = be32(buf, off)
    var type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7])
    var header = 8
    if (size === 1) {
      if (off + 16 > buf.length) return null
      header = 16
      size = be64(buf, off + 8)
    } else if (size === 0) {
      size = buf.length - off
    }
    return { size: size, type: type, header: header, contentOffset: off + header }
  }

  /**
   * 遍历 `start..start+length` 里的顶层 box，对每个调用 visit(h, off)。
   * visit 返回 false 时停止。返回是否被 visit 中断（用于找第一个匹配）。
   */
  function walkBoxes(bytes, start, length, visit) {
    var off = start
    var end = Math.min(bytes.length, start + length)
    var broke = false
    while (off + 8 <= end) {
      var h = boxHeaderAt(bytes, off)
      if (!h || h.size <= 0) break
      if (visit) {
        if (visit(h, off) === false) {
          broke = true
          break
        }
      }
      off += h.size
    }
    return broke
  }

  /**
   * 找 init 段结束的字节偏移（= moov box 的末尾）。fMP4 里 moov 放在最前（ftyp 之后），
   * init 段即 [0, moovEnd)。找不到返回 0。
   */
  function initEndOf(bytes) {
    var end = 0
    walkBoxes(bytes, 0, bytes.length, function (h, off) {
      if (h.type === 'moov') {
        // 用 box 的起始偏移 + size，对 8/16 字节头都成立（早先公式在 16 字节头时差 8）。
        end = off + h.size
        return false
      }
    })
    if (end > bytes.length) end = bytes.length
    return end
  }

  /** mdhd 里的 media timescale：fragment decode time 用它换秒。找不到回退 1000。 */
  function mediaTimescaleOf(bytes) {
    var ts = 0
    walkBoxes(bytes, 0, bytes.length, function (h) {
      if (h.type === 'moov') {
        walkBoxes(bytes, h.contentOffset, h.size, function (hh) {
          if (hh.type === 'trak') {
            walkBoxes(bytes, hh.contentOffset, hh.size, function (hhh) {
              if (hhh.type === 'mdia') {
                walkBoxes(bytes, hhh.contentOffset, hhh.size, function (hhhh) {
                  if (hhhh.type === 'mdhd') {
                    // version(1) + flags(3)，然后 4/8 字节 creation ... timescale(4)
                    var v = bytes[hhhh.contentOffset]
                    var base = hhhh.contentOffset + 4
                    if (v === 1) base += 16
                    else base += 8
                    ts = be32(bytes, base)
                    return false
                  }
                })
              }
            })
          }
        })
        return false
      }
    })
    return ts || 1000
  }

  /** 读单个 tfdt box 的 baseMediaDecodeTime（version/flags 之后）。 */
  function tfdtValue(bytes, versionOffset) {
    var v = bytes[versionOffset] & 0xff
    var valOff = versionOffset + 4
    return v === 1 ? be64(bytes, valOff) : be32(bytes, valOff)
  }

  /**
   * 从一段 moof 里取第一个 tfdt 的 decode time（整数，需 / timescale 得秒）。
   * 找不到返回 null。
   */
  function moofDecodeTime(moofBytes) {
    var found = null
    walkBoxes(moofBytes, 0, moofBytes.length, function (h) {
      if (h.type === 'moof') {
        walkBoxes(moofBytes, h.contentOffset, h.size, function (hh) {
          if (hh.type === 'traf') {
            walkBoxes(moofBytes, hh.contentOffset, hh.size, function (hhh) {
              if (hhh.type === 'tfdt') {
                found = tfdtValue(moofBytes, hhh.contentOffset)
                return false
              }
            })
          }
        })
        return false
      }
    })
    return found
  }

  /**
   * 从一段字节里找 moof box 的起始偏移（绝对偏移 = baseOffset + boxStart），
   * 挑**解码时间 <= target 的最近一个**；一个合适的都没有就返回第一个找到的 moof。
   * 用于硬 seek 后按估算偏移回填时，把起点修正到真正的 fragment 边界。
   * @returns {{off:number,t:number}|null}
   */
  function findMoofBoundary(bytes, baseOffset, timescale, target) {
    var best = null
    var first = null
    for (var p = 0; p + 8 <= bytes.length; p += 1) {
      if (bytes[p] !== 0x6d || bytes[p + 1] !== 0x6f || bytes[p + 2] !== 0x6f || bytes[p + 3] !== 0x66) continue
      var boxStart = p - 4
      if (boxStart < 0) continue
      var size = be32(bytes, boxStart)
      if (size < 16 || size > 16 * 1024 * 1024) continue
      if (boxStart + size > bytes.length) continue
      var dt
      try {
        dt = moofDecodeTime(bytes.subarray(boxStart, boxStart + size))
      } catch (e) {
        continue
      }
      if (dt === null) continue
      var t = dt / timescale
      if (first === null) first = { off: baseOffset + boxStart, t: t }
      if (t <= target + 0.5 && (!best || t > best.t)) best = { off: baseOffset + boxStart, t: t }
      if (t > target + 0.5 && best) break
    }
    return best || first
  }

  /**
   * 解析 sidx（Segment Index）box：B 站每个分轨的 init 段后面紧跟一个 sidx，里面记录了
   * 整个文件每个子分片的字节长度与时长。有了它，**任意时间的字节偏移可以精确算出**，
   * 不必靠「总字节数 × 时间比例」估算再去探测 moof 边界。
   *
   * @param {Uint8Array} bytes 含 sidx 的字节
   * @param {number} off sidx box 起始偏移
   * @returns {{timescale:number, earliest:number, firstOffset:number, sidxEnd:number, entries:Array<{size:number,dur:number}>}|null}
   */
  function parseSidx(bytes, off) {
    if (!bytes || off < 0 || off + 12 > bytes.length) return null
    var size = be32(bytes, off)
    if (size < 12 || off + size > bytes.length) return null
    var type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7])
    if (type !== 'sidx') return null
    var p = off + 8
    var version = bytes[p] & 0xff
    p += 4 // version + flags
    p += 4 // reference_ID
    var timescale = be32(bytes, p)
    p += 4
    var earliest
    var firstOffset
    if (version === 0) {
      earliest = be32(bytes, p)
      p += 4
      firstOffset = be32(bytes, p)
      p += 4
    } else {
      earliest = be64(bytes, p)
      p += 8
      firstOffset = be64(bytes, p)
      p += 8
    }
    p += 2 // reserved
    if (p + 2 > off + size) return null
    var count = (bytes[p] << 8) | bytes[p + 1]
    p += 2
    var entries = []
    for (var i = 0; i < count; i += 1) {
      if (p + 12 > off + size) break
      var ref = be32(bytes, p)
      p += 4
      var refSize = ref & 0x7fffffff
      var dur = be32(bytes, p)
      p += 4
      p += 4 // SAP start/type/delta
      if (refSize <= 0) continue
      entries.push({ size: refSize, dur: dur })
    }
    if (!entries.length) return null
    return {
      timescale: timescale || 1000,
      earliest: earliest,
      firstOffset: firstOffset,
      sidxEnd: off + size,
      entries: entries,
    }
  }

  /**
   * 从 sidx 精确算「目标时间所在子分片」的字节起始偏移（= 该分片的 moof 起点）。
   * 找不到就返回 null（调用方会退回 moof 扫描/估算）。
   */
  function sidxOffsetFor(sidx, target) {
    if (!sidx || !sidx.entries || !sidx.entries.length) return null
    var ts = sidx.timescale || 1000
    var base = sidx.sidxEnd + sidx.firstOffset
    var cumDur = 0
    var cumBytes = 0
    for (var i = 0; i < sidx.entries.length; i += 1) {
      var e = sidx.entries[i]
      var startT = (sidx.earliest + cumDur) / ts
      var endT = (sidx.earliest + cumDur + e.dur) / ts
      if (target < endT || i === sidx.entries.length - 1) {
        // 落在该分片内（或越过最后一个）：用该分片起点
        if (target < startT && i > 0) {
          // 目标在上一分片里（浮点边界），回退一片
          return { offset: base + cumBytes - sidx.entries[i - 1].size, t: startT }
        }
        return { offset: base + cumBytes, t: startT }
      }
      cumDur += e.dur
      cumBytes += e.size
    }
    return null
  }

  /**
   * 流式 box 切分器：把字节流切成**完整的 box**，回调 (type, bytes)。
   *
   * 为什么要它：MSE 的 ISO-BMFF 解析器是**有状态**的——如果 append 的字节停在某个
   * mdat 中间，解析器会一直等这个 mdat 的剩余字节。此时若因为 seek 改去 append 另一段
   * 从 moof 开始的字节，浏览器会把它当成上一个 mdat 的 payload → 解析错乱 →
   * `MEDIA_ERR_DECODE`（这正是真实浏览器里「拖到远处就回退」的根因）。
   * 所以上层只 append **完整的 fragment（moof + 后面的 mdat 一起）**，保证每次 append
   * 结束都落在 fragment 边界上；中途 seek 时丢弃未完成的 fragment 即可。
   */
  function makeBoxReader(onBox) {
    // 缓冲区按「容量」管理：buf[0..len) 有效、buf[i..len) 是尚未消费的数据。
    // 旧实现每来一个 chunk 都 new Uint8Array(buf.length + c.length) 整段拷贝；而一个 mdat 要
    // 收齐才交付 → 收一个大分片要拷贝 O(n²) 字节（4K HDR 的 4~8MB 分片会白搬上百 MB）。
    // 现在改成几何扩容 + 消费后 copyWithin 压缩：拷贝量 O(n) 摊还。
    // 注意：onBox 拿到的 boxBytes 是内部缓冲的视图，回调必须在返回前把需要保留的字节拷走
    //（attachBoxer 正是这么做的，并且只拷一次）。
    var buf = new Uint8Array(64 * 1024)
    var i = 0
    var len = 0
    var MAX_BOX = 512 * 1024 * 1024
    var total = 0 // 已完整解析并交给 onBox 的累计字节数（自上次 reset 起）

    function compact() {
      if (i <= 0) return
      if (i < len) buf.copyWithin(0, i, len)
      len -= i
      i = 0
    }

    function ensureRoom(need) {
      if (buf.length - len >= need) return
      compact()
      if (buf.length - len >= need) return
      var cap = buf.length > 0 ? buf.length : 64 * 1024
      while (cap - len < need) cap = Math.min(MAX_BOX + 64 * 1024, cap * 2)
      var next = new Uint8Array(cap)
      next.set(buf.subarray(0, len), 0)
      buf = next
    }

    function feed(chunk) {
      var c = u8(chunk)
      if (c.length === 0) return
      ensureRoom(c.length)
      buf.set(c, len)
      len += c.length
      process()
    }

    function process() {
      for (;;) {
        if (len - i < 8) break
        var size = ((buf[i] << 24) >>> 0) + ((buf[i + 1] << 16) >>> 0) + ((buf[i + 2] << 8) >>> 0) + buf[i + 3]
        var type = String.fromCharCode(buf[i + 4], buf[i + 5], buf[i + 6], buf[i + 7])
        if (!isBoxType(type)) {
          i += 1
          total += 1 // resync 逐字节滑过也要计入 total:续传偏移必须推进到下一个 box 头
          continue
        }
        var header = 8
        if (size === 1) {
          if (len - i < 16) break
          header = 16
          size = be64(buf, i + 8)
        } else if (size === 0) {
          size = header
        }
        if (size < header || size > MAX_BOX) {
          i += 8
          total += 8 // 非法头跳过同样计入 total(续传偏移一致性)
          continue
        }
        if (len - i < size) break // 还没收齐：先攒着，等后续 chunk
        var boxBytes = buf.subarray(i, i + size)
        try {
          onBox(type, boxBytes)
        } catch (e) {
          /* 回调异常不影响后续切分 */
        }
        i += size
        total += size
      }
      compact()
      // 大分片消费完后把超大容量缩回去，别长期占着几十 MB 的 backing store
      if (buf.length > 1024 * 1024 && len < 64 * 1024) {
        var shr = new Uint8Array(64 * 1024)
        if (len > 0) shr.set(buf.subarray(0, len), 0)
        buf = shr
      }
    }
    return {
      feed: feed,
      reset: function () {
        buf = new Uint8Array(64 * 1024)
        i = 0
        len = 0
        total = 0
      },
      /** 自本次流起点（reset 那一刻）起，已完整解析的累计字节数。续传用：该偏移一定
       * 落在「下一条完整 box 的起点」上——之前收到的 box 都已交给回调，半截的已丢弃。 */
      consumedBytes: function () {
        return total
      },
    }
  }

  // ────────────────────────────── 流扫描器 ──────────────────────────────
  //
  // 一边读一边把完整 box 从字节流里剥出来：moof（小）留着解析 tfdt 建索引；
  // 其它 box（mdat 等，可能很大）只消费 size，不缓存内容。这样内存有界。
  //
  // **关键：mdat 常比一次读进来的块大得多**（真实数据里视频 mdat ≈ 1.1MB，而流式
  // 读块通常 64KB）。所以「当前正在跳过的大 box 还剩多少字节」必须跨 feed 保持，
  // 否则会把 mdat 中段当成 box 头去解析、越读越乱（早先只索引到第一个 moof 就是这个 bug）。
  //
  // 偏移记账：head = buf[0] 在整个文件里的绝对偏移；任意字节的绝对偏移 = head + i。
  // 只有「丢弃已消费前缀」时才推进 head，读数/跳过大 box 都只动 i 和 skip。

  function makeScanner(timescale, onMoof, baseOffset) {
    var buf = new Uint8Array(0)
    var i = 0 // 读指针（相对 buf 起点）
    var head = Number(baseOffset) || 0 // buf[0] 的绝对偏移
    var skip = 0 // 当前非 moof box 还剩余多少 payload 字节要丢弃
    var MAX_MOOF = 16 * 1024 * 1024 // 单条 moof 上限，超过视为数据损坏、重新同步

    /** 丢掉 buf 里 [0, i) 已消费的前缀，推进 head。 */
    function trim() {
      if (i <= 0) return
      head += i
      buf = buf.subarray(i)
      i = 0
    }

    function feed(chunk) {
      var c = u8(chunk)
      if (c.length === 0) return
      trim()
      var next = new Uint8Array(buf.length + c.length)
      next.set(buf, 0)
      next.set(c, buf.length)
      buf = next
      process()
    }

    function process() {
      for (;;) {
        // ① 正在跳过大 box 的 payload：吃多少算多少，吃完再继续解析
        if (skip > 0) {
          var avail = buf.length - i
          if (avail <= 0) {
            trim()
            return
          }
          var take = skip < avail ? skip : avail
          i += take
          skip -= take
          if (skip > 0) {
            // 还没跳完，等下一块；此时把已消费前缀丢掉即可（head 前进，内存不涨）
            trim()
            return
          }
          trim()
          continue
        }

        // ② 需要完整的 box 头
        if (buf.length - i < 8) {
          trim()
          return
        }
        var size = ((buf[i] << 24) >>> 0) + ((buf[i + 1] << 16) >>> 0) + ((buf[i + 2] << 8) >>> 0) + buf[i + 3]
        var type = String.fromCharCode(buf[i + 4], buf[i + 5], buf[i + 6], buf[i + 7])
        // box 类型必须是 4 个可打印 ASCII；否则说明我们落在某个大 box 的 payload 里
        // （典型：硬 seek 后按估算偏移回填、起点不在 moof 边界）。逐字节滑到下一个
        // 像样的 box 头，重新同步——宁可慢一点，也别把 mdat 内容当索引。
        if (!isBoxType(type)) {
          i += 1
          trim()
          continue
        }
        var header = 8
        if (size === 1) {
          if (buf.length - i < 16) {
            trim()
            return
          }
          header = 16
          size = be64(buf, i + 8)
        } else if (size === 0) {
          // 尺寸 0 = 延伸到文件尾。fMP4 分片里不应出现；按头长度处理避免死循环。
          size = header
        }
        if (size < header) {
          // 头非法：跳 8 字节重新同步（不要让流卡死）
          i += 8
          trim()
          continue
        }

        if (type === 'moof') {
          if (size > MAX_MOOF) {
            // 明显不是真 moof：跳过这个头重新找
            i += header
            trim()
            continue
          }
          if (buf.length - i < size) {
            trim() // 等完整 moof
            return
          }
          var entryOff = head + i
          var moofBytes = buf.subarray(i, i + size)
          try {
            var dt = moofDecodeTime(moofBytes)
            if (dt !== null && onMoof) onMoof(entryOff, dt / timescale)
          } catch (e) {
            /* 解析失败忽略，不影响播放 */
          }
          i += size
          trim()
          continue
        }

        // ③ 非 moof：消费头，把 payload 交给 skip 跨块丢弃（不缓存）
        i += header
        skip = size - header
        trim()
        continue
      }
    }

    return {
      feed: feed,
      get consumed() {
        return head + i
      },
    }
  }

  /**
   * 最多读取 limit 字节就停（并 cancel 剩余流）。
   *
   * 关键：有些 CDN 会忽略 Range、直接 200 返回整条 m4s（可达数 GB）。若 init 探针用
   * `arrayBuffer()` 就会一直等到整个响应结束 → 20s 看门狗触发「高清初始化超时」。
   * 这里改成流式读、够数就 cancel，保证探针一定能在有限字节内结束。
   */
  function readAtMost(res, limit, stallMs) {
    var cap = Number(limit) > 0 ? Number(limit) : 0
    if (res && res.body && typeof res.body.getReader === 'function') {
      var reader = res.body.getReader()
      var chunks = []
      var total = 0
      function finish() {
        var out = new Uint8Array(total)
        var off = 0
        for (var i = 0; i < chunks.length; i += 1) {
          out.set(chunks[i], off)
          off += chunks[i].length
        }
        return out
      }
      // 单次读停滞（CDN 半死连接）不能无限等：超过 10s 没有任何新字节就中止并报错，
      // 让上层尽快回退，而不是等 20s 初始化看门狗给一个笼统的「超时」。
      var READ_STALL_MS = Number(stallMs) > 0 ? Number(stallMs) : 10000
      function step() {
        var settled = false
        var timer = null
        var guarded = new Promise(function (resolve, reject) {
          timer = global.setTimeout(function () {
            if (settled) return
            settled = true
            try {
              var cancelled = reader.cancel()
              if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(noop)
            } catch (e) {
              /* ignore */
            }
            reject(new Error('读取分轨数据停滞（' + Math.round(READ_STALL_MS / 1000) + 's 无新数据）'))
          }, READ_STALL_MS)
          reader.read().then(
            function (r) {
              if (settled) return
              settled = true
              global.clearTimeout(timer)
              resolve(r)
            },
            function (e) {
              if (settled) return
              settled = true
              global.clearTimeout(timer)
              reject(e)
            },
          )
        })
        return guarded.then(function (r) {
          if (r.done) return finish()
          var c = u8(r.value)
          chunks.push(c)
          total += c.length
          if (cap > 0 && total >= cap) {
            try {
              var cancelled2 = reader.cancel()
              if (cancelled2 && typeof cancelled2.catch === 'function') cancelled2.catch(noop)
            } catch (e) {
              /* ignore */
            }
            return finish()
          }
          return step()
        })
      }
      return step()
    }
    return (res && res.arrayBuffer ? res.arrayBuffer() : Promise.resolve(res)).then(function (ab) {
      var bytes = u8(ab)
      if (cap > 0 && bytes.length > cap) return bytes.subarray(0, cap)
      return bytes
    })
  }

  // ────────────────────────────── 播放器工厂 ──────────────────────────────
  //
  // opts:
  //   video       <video> 元素
  //   tracks      { video: {media,mimeType,codecs}, audio: {media,mimeType,codecs} }
  //   duration    视频总时长（秒）
  //   fetchFn     (url, init) => Promise<Response>；缺省 global.fetch
  //   horizon     预缓冲秒数（够用即可，主播背景不用拉太远）
  //   evictBehind 播放点之前保留秒数（配额回收时对称 remove）
  //   onStatus     (status, message) 状态回调
  //   onFallback   (reason) MSE 失败要回退 720p
  //   onError      (message)

  function create(opts) {
    if (!isObj(opts)) throw new Error('dash: opts required')
    var video = opts.video
    var tracks = opts.tracks
    var duration = Number(opts.duration) || 0
    var fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : global.fetch ? global.fetch.bind(global) : null
    var onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : noop
    var onFallback = typeof opts.onFallback === 'function' ? opts.onFallback : noop
    var onError = typeof opts.onError === 'function' ? opts.onError : noop
    var onSeeked = typeof opts.onSeeked === 'function' ? opts.onSeeked : noop
    var horizon = Number(opts.horizon) || 180
    var evictBehind = Number(opts.evictBehind) || 60
    // 停滞看门狗/重试参数(可注入,单测用快值):stallMs=无字节判停滞阈值,
    // retryDelayMs=重拉前等待,tickMs=看门狗轮询周期(evict 的回收节奏独立按 evictEveryMs 算)。
    var stallMs = Number(opts.stallMs) > 0 ? Number(opts.stallMs) : 20000
    var retryDelayMs = Number(opts.retryDelayMs) > 0 ? Number(opts.retryDelayMs) : 700
    var tickMs = Number(opts.tickMs) > 0 ? Number(opts.tickMs) : 500
    // 缓冲饿死看门狗：播放头之后不足 0.5s 持续 starveMs 就重新 seek 回填。
    // 但如果这期间还有字节进来（慢连接仍在组装 fragment），最多宽限到 starveHardMs，
    // 避免把正在下载的 fragment 反复掐断、永远拼不完；starveProgressMs 是「还在进数据」的新鲜度。
    var starveMs = Number(opts.starveMs) > 0 ? Number(opts.starveMs) : 1500
    var starveHardMs = Number(opts.starveHardMs) > 0 ? Number(opts.starveHardMs) : 4000
    var starveProgressMs = Number(opts.starveProgressMs) > 0 ? Number(opts.starveProgressMs) : 600
    // 吞吐看门狗（rateWindowMs 墙钟滑动窗口内 feedChunk 实收字节折算吞吐；宿主并行流是 2MiB 一块的
    // 突发投递，按单次 read 耗时算会把「等下一块」误判成慢）：
    // rateWindowMs=窗口长度；rateHoldMs=连续低于码率多久才换连接；
    // rateRatio=吞吐低于码率的这个比例算不足；rateMaxReconnects=连续换流仍无改善时的上限。
    var rateWindowMs = Number(opts.rateWindowMs) > 0 ? Number(opts.rateWindowMs) : 1500
    var rateHoldMs = Number(opts.rateHoldMs) > 0 ? Number(opts.rateHoldMs) : 500
    var rateRatio = Number(opts.rateRatio) > 0 ? Number(opts.rateRatio) : 0.75
    var rateMaxReconnects = Number(opts.rateMaxReconnects) > 0 ? Number(opts.rateMaxReconnects) : 3
    // seek 落地要带余量：目标点被两轨覆盖后，还要求目标之后「两轨交集」连续可播至少 seekLandAheadSec 秒
    // 才把 currentTime 落过去。目标常落在 5s 分片的后半截，只剩 0~2s 余量；一落地就播、下一片还没到 →
    // 播一下就卡。宁可多等不到一片的时间带着余量起播；最多等 seekLandMaxWaitMs，慢连接不干等。
    var seekLandAheadSec = Number(opts.seekLandAheadSec) > 0 ? Number(opts.seekLandAheadSec) : 4
    var seekLandMaxWaitMs = Number(opts.seekLandMaxWaitMs) > 0 ? Number(opts.seekLandMaxWaitMs) : 3000
    // 正常缓冲回收周期：remove 会让 MSE 解码器短暂重置，4K/HDR 下越少越好（30s）。
    var evictEveryMs = Number(opts.evictEveryMs) > 0 ? Number(opts.evictEveryMs) : 30000

    var destroyed = false
    var mediaSource = null
    var objectUrl = null
    var state = {} // kind -> {sb, initBytes, initEnd, timescale, scan, segIndex, appendQueue, appendBusy, bytesFetched, totalBytes, reader, firstAppend, drainResolvers}
    var order = ['video', 'audio']
    var pendingSeek = null
    var evictTimer = null
    var lastEvictAt = 0
    // 最近发生的关键动作（seek/回收/配额/读结束…），排障用；随 diag() 输出到 state.hdDiag
    var actionLog = []
    function logAct(e) {
      try {
        actionLog.push({ e: String(e), t: Math.round(currentTime() * 10) / 10, at: Date.now() })
        if (actionLog.length > 20) actionLog.shift()
      } catch (err) {
        /* ignore */
      }
    }

    function setStatus(s, m) {
      try {
        onStatus(s, m)
      } catch (e) {
        /* ignore */
      }
    }

    function bufferedOf(ts) {
      try {
        return ts.sb && ts.sb.buffered ? ts.sb.buffered : null
      } catch (e) {
        return null
      }
    }
    function bufferedEnd(ts) {
      var b = bufferedOf(ts)
      if (b && b.length > 0) {
        try {
          return b.end(b.length - 1)
        } catch (e) {
          return NaN
        }
      }
      return NaN
    }
    /** 包含时间 t 的那段 buffered range 的终点（用于「当前缓冲到哪」的背压计算）。 */
    function bufferedRangeEndAt(ts, t) {
      var b = bufferedOf(ts)
      if (!b) return NaN
      for (var i = 0; i < b.length; i += 1) {
        try {
          if (t >= b.start(i) - 0.25 && t <= b.end(i) + 0.001) return b.end(i)
        } catch (e) {
          /* ignore */
        }
      }
      return NaN
    }
    /** 播放头之后还有多少秒已缓冲（播放头不在任何 ready 区间内返回 -1）。 */
    function bufferedAhead(ts, t) {
      var end = bufferedRangeEndAt(ts, t)
      return isFinite(end) ? end - t : -1
    }
    function covers(ts, t) {
      var b = bufferedOf(ts)
      if (!b) return false
      for (var i = 0; i < b.length; i += 1) {
        try {
          if (t >= b.start(i) - 0.15 && t <= b.end(i) + 0.15) return true
        } catch (e) {
          /* ignore */
        }
      }
      return false
    }
    function currentTime() {
      try {
        var t = Number(video && video.currentTime)
        return isFinite(t) ? t : 0
      } catch (e) {
        return 0
      }
    }

    // ── MediaSource 装配 ──
    function attachMediaSource() {
      return new Promise(function (resolve, reject) {
        try {
          if (typeof global.MediaSource !== 'function') throw new Error('该环境不支持 MediaSource')
          mediaSource = new global.MediaSource()
        } catch (e) {
          reject(e)
          return
        }
        function onOpen() {
          cleanupOpen()
          resolve()
        }
        function onErr() {
          cleanupOpen()
          reject(new Error('MediaSource open 失败'))
        }
        function cleanupOpen() {
          if (mediaSource) {
            mediaSource.removeEventListener('sourceopen', onOpen)
            mediaSource.removeEventListener('error', onErr)
          }
        }
        mediaSource.addEventListener('sourceopen', onOpen)
        mediaSource.addEventListener('error', onErr)
        try {
          if (global.URL && typeof global.URL.createObjectURL === 'function') {
            objectUrl = global.URL.createObjectURL(mediaSource)
            video.src = objectUrl
          } else {
            // 老内核：video.src 直接给 MediaSource 已废弃，判定不可用
            reject(new Error('URL.createObjectURL 不可用，无法接 MediaSource'))
            return
          }
        } catch (e) {
          reject(e)
        }
      })
    }

    function addSourceBuffers() {
      for (var i = 0; i < order.length; i += 1) {
        var kind = order[i]
        var spec = tracks && tracks[kind]
        if (!spec || !spec.media) continue
        var mime = spec.mimeType || 'video/mp4'
        if (spec.codecs) mime += '; codecs="' + spec.codecs + '"'
        var sb
        try {
          sb = mediaSource.addSourceBuffer(mime)
        } catch (e) {
          // mime 不被支持 → 关键失败，回退
          fail('SourceBuffer 不支持 ' + mime + '：' + msgOf(e))
          return
        }
        var ts = {
          kind: kind,
          spec: spec,
          sb: sb,
          initBytes: null,
          initEnd: 0,
          // 初始化阶段遥测：卡住时能直接看出停在「拉 headers / 读 body / 解析 / append」哪一步。
          diagPhase: 'created',
          diagPhaseAt: Date.now(),
          timescale: 1000,
          sidx: null,
          scan: null,
          segIndex: [],
          appendQueue: [],
          appendBusy: false,
          drainResolvers: [],
          bytesFetched: 0,
          totalBytes: 0,
          reader: null,
          fetchToken: 0,
          firstAppend: false,
          triedOpen: false,
          // 播放码率（bps，来自 tracks.*.bandwidth；没有则不做吞吐判定）
          bandwidth: Number(spec.bandwidth) || 0,
          // 吞吐遥测：最近 rateWindowMs 内每次 feedChunk 收到的字节（按墙钟打点，{at,bytes}）
          rateWin: [],
          lastReadActivityAt: 0,
          lowRateSince: 0,
          slowReconnects: 0,
        }
        ts.scan = makeScanner(0, function (off, t) {
          ts.segIndex.push({ off: off, t: t })
        })
        attachBoxer(ts)
        wireSourceBuffer(ts)
        state[kind] = ts
      }
      if (!state.video) fail('没有可用的 video 分轨')
    }

    function wireSourceBuffer(ts) {
      ts.sb.addEventListener('updateend', function () {
        ts.appendBusy = false
        if (ts.drainResolvers.length) {
          var resolvers = ts.drainResolvers
          ts.drainResolvers = []
          for (var i = 0; i < resolvers.length; i += 1) resolvers[i]()
        }
        pumpAppends(ts)
        if (pendingSeek !== null && state.video) {
          var target = pendingSeek
          if (covers(state.video, target) && (!state.audio || covers(state.audio, target))) {
            // 覆盖了也先别急着落地：等目标后面攒出一点可播余量（见 pendingSeekCanLand）
            if (pendingSeekCanLand(target)) applyPendingSeek()
          }
        }
      })
      ts.sb.addEventListener('error', function () {
        if (!destroyed) {
          fail(
            'SourceBuffer 解码出错（' +
              ts.kind +
              (ts.lastAppend ? '，box=' + ts.lastAppend.box + '，len=' + ts.lastAppend.len + '，from=' + ts.lastAppend.from : '') +
              '）',
          )
        }
      })
    }

    // ── append 队列 ──
    function enqueueAppend(ts, bytes) {
      if (destroyed || !bytes || bytes.length === 0) return
      ts.appendQueue.push(bytes)
      pumpAppends(ts)
    }
    function pumpAppends(ts) {
      if (ts.appendBusy || ts.appendQueue.length === 0 || ts.sb.updating) return
      ts.appendBusy = true
      var bytes = ts.appendQueue.shift()
      ts.appendCount = (ts.appendCount || 0) + 1
      ts.lastAppend = {
        len: bytes.length,
        box: boxTypeAt(bytes, 0),
        at: Date.now(),
        from: ts.lastFetchFrom || 0,
      }
      try {
        ts.sb.appendBuffer(bytes)
        ts.firstAppend = true
        ts.quotaRetries = 0
      } catch (e) {
        ts.appendBusy = false
        if (e && e.name === 'QuotaExceededError') {
          // 配额不足：把当前块放回队首，异步强制回收后再重试。
          // 不能同步重试：evictSymmetrically 在 seeking/pendingSeek 或「无内容可删」时会同步
          // 回调 done() → pumpAppends → appendBuffer 又抛 Quota → 递归爆栈。
          // 这里用 setTimeout(0) 断开调用栈，并设重试上限；实在放不下就 fail 走回退。
          ts.quotaRetries = (ts.quotaRetries || 0) + 1
          logAct('quota')
          if (ts.quotaRetries > 6) {
            fail('MSE 配额不足：强制回收后仍无法 append（' + ts.kind + '，len=' + ts.lastAppend.len + '）')
            return
          }
          ts.appendQueue.unshift(bytes)
          global.setTimeout(function () {
            if (destroyed || ts.appendQueue[0] !== bytes) return
            // 以 pendingSeek（如有）为回收基准：seek 回填期间也能强制腾配额。
            var quotaAnchor = pendingSeek !== null ? pendingSeek : currentTime()
            evictSymmetrically(
              function () {
                pumpAppends(ts)
              },
              true,
              quotaAnchor,
            )
          }, 0)
          return
        }
        fail('append 失败（' + ts.kind + '，box=' + ts.lastAppend.box + '，from=' + ts.lastAppend.from + '）：' + msgOf(e))
      }
    }
    /** 读 bytes[0] 处的 box 类型（排障用）。 */
    function boxTypeAt(bytes, off) {
      if (!bytes || bytes.length < off + 8) return '?'
      return String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7])
    }
    function whenAppendsSettled(ts) {
      return new Promise(function (resolve) {
        if (!ts.appendBusy && ts.appendQueue.length === 0) {
          resolve()
          return
        }
        ts.drainResolvers.push(resolve)
      })
    }

    // ── 配额 / 对称回收 ──
    /** 等 SourceBuffer 空闲（没有 append/remove 在进行）。 */
    function whenIdle(ts) {
      if (!ts.sb.updating) return Promise.resolve()
      return new Promise(function (resolve) {
        ts.drainResolvers.push(resolve)
      })
    }
    /** 安全 remove：先等空闲再删，删完等 updateend。两轨用同一时间窗调用 → 对称。 */
    function removeRange(ts, a, b) {
      if (!(b > a)) return Promise.resolve()
      // 同一轨的 remove 必须串行：两次 remove 同时发，第二次会因 SourceBuffer updating
      // 抛 InvalidStateError，被 catch 吞掉 → 实际删除量小于预期。
      var prev = ts.removeChain || Promise.resolve()
      var next = prev
        .catch(noop)
        .then(function () {
          return whenIdle(ts)
        })
        .then(function () {
          try {
            ts.sb.remove(a, b)
          } catch (e) {
            return undefined
          }
          return waitDrain(ts)
        })
      ts.removeChain = next.catch(noop)
      return next
    }

    /**
     * 对称回收：两轨都只保留「播放点前 evictBehind 秒 ~ 后 horizon*2 秒」的窗口。
     * 既清掉播过的旧数据，也清掉 seek 后遗留在远处的旧 range（否则多次拖动后会累积占内存）。
     * 正在 seek（pendingSeek 未落）时跳过，避免把刚回填的目标分片删掉。
     */
    function evictSymmetrically(done, force, anchorTime) {
      if (destroyed) {
        if (typeof done === 'function') done()
        return
      }
      var forcedAnchor = typeof anchorTime === 'number' && isFinite(anchorTime) ? anchorTime : null
      if (forcedAnchor === null && (seeking || pendingSeek !== null)) {
        if (typeof done === 'function') done()
        return
      }
      var cur = forcedAnchor !== null ? forcedAnchor : currentTime()
      // 正常回收：保留「后方 evictBehind 秒 ~ 前方约 horizon」窗口。
      // force（QuotaExceeded 时）：把前方窗口收紧到 horizon/2，确保能立刻腾出配额。
      var lo = Math.max(0, cur - (force ? Math.min(evictBehind, 15) : evictBehind))
      var hi = cur + (force ? Math.max(horizon * 0.5, 15) : Math.max(horizon * 1.25 + 5, 60))
      var jobs = []
      for (var i = 0; i < order.length; i += 1) {
        var ts = state[order[i]]
        if (!ts) continue
        var endB = bufferedEnd(ts)
        if (!isFinite(endB) || endB <= 0) continue
        if (lo > 0.5) jobs.push(removeRange(ts, 0, lo))
        if (endB > hi + 1) jobs.push(removeRange(ts, hi, endB))
      }
      if (!jobs.length) {
        if (typeof done === 'function') done()
        return
      }
      logAct(force ? 'evict-force' : 'evict')
      Promise.all(jobs)
        .catch(noop)
        .then(function () {
          if (typeof done === 'function') done()
        })
    }
    function waitDrain(ts) {
      return new Promise(function (resolve) {
        if (!ts.sb.updating) {
          resolve()
          return
        }
        ts.drainResolvers.push(resolve)
      })
    }

    // ── 分轨：取 init → 建索引 → 流式 append ──
    var PROBE = 1 << 20 // 1 MiB 探针

    /**
     * 带超时的 fetch。**只等响应头**，不等整个 body——所以对「拉 init 探针」和
     * 「开始拉媒体流」都能兜住「请求永远不返回」的情况（例如 CORS 预检卡死时
     * fetch 会一直 pending；没有超时就会永远停在“高清播放中”却没有任何画面）。
     */
    function fetchOnce(url, init, timeoutMs) {
      if (!fetchFn) return Promise.reject(new Error('fetch 不可用'))
      var ms = Number(timeoutMs) || 20000
      return new Promise(function (resolve, reject) {
        var settled = false
        var timer = global.setTimeout(function () {
          if (settled) return
          settled = true
          reject(new Error('请求超时（' + Math.round(ms / 1000) + 's）'))
        }, ms)
        function done(fn) {
          return function (value) {
            if (settled) return
            settled = true
            try {
              global.clearTimeout(timer)
            } catch (e) {
              /* ignore */
            }
            fn(value)
          }
        }
        Promise.resolve(fetchFn(url, init)).then(done(resolve), done(reject))
      })
    }

    function fetchRange(url, start, end, ts) {
      if (!fetchFn) return Promise.reject(new Error('fetch 不可用'))
      var r = 'bytes=' + (start >= 0 ? start : 0) + '-'
      if (end !== undefined && end >= 0) r += end
      var limit = end !== undefined && end >= 0 ? end - (start >= 0 ? start : 0) + 1 : PROBE
      function phase(p) {
        if (!ts) return
        ts.diagPhase = p
        ts.diagPhaseAt = Date.now()
      }
      phase('fetch-headers')
      return fetchOnce(url, { cache: 'no-store', headers: { Range: r } }).then(function (res) {
        phase('read-body')
        if (!res || !res.ok) throw new Error('http ' + (res && res.status))
        return readAtMost(res, limit).then(function (ab) {
          phase('read-done')
          return ab
        })
      })
    }

    function fetchInit(ts) {
      return fetchRange(ts.spec.media, 0, PROBE, ts)
        .then(function (ab) {
          ts.diagPhase = 'parse-init'
          ts.diagPhaseAt = Date.now()
          var bytes = u8(ab)
          ts.diagBytes = bytes.length
          var initEnd = initEndOf(bytes)
          if (initEnd <= 0) throw new Error('该分轨没有可用 init 段')
          if (initEnd > bytes.length) {
            // 探针没装下整个 moov：按需补齐
            return fetchRange(ts.spec.media, 0, initEnd - 1, ts).then(function (fullAb) {
              var full = u8(fullAb)
              ts.initBytes = full.subarray(0, initEndOf(full) || initEnd)
              ts.initEnd = ts.initBytes.length
              ts.sidx = parseSidx(full, ts.initEnd)
            })
          }
          ts.initBytes = bytes.subarray(0, initEnd)
          ts.initEnd = initEnd
          // sidx 紧跟 moov 之后（initEnd 就是它的起点）；探针里一般已包含整个 sidx。
          ts.sidx = parseSidx(bytes, initEnd)
        })
        .then(function () {
          ts.timescale = mediaTimescaleOf(ts.initBytes) || 1000
          // 重置索引（基准 0；媒体流从 initEnd 起读时会把 initEnd 计入_consumed）
          resetScanner(ts, 0)
          ts.diagPhase = 'append-init'
          ts.diagPhaseAt = Date.now()
          enqueueAppend(ts, ts.initBytes)
          return whenAppendsSettled(ts).then(function () {
            ts.diagPhase = 'init-done'
            ts.diagPhaseAt = Date.now()
          })
        })
    }

    /** 以注册的 moof 回调重建 scanner 与索引，基准偏移 = base。 */
    function resetScanner(ts, base) {
      ts.segIndex = []
      ts.scan = makeScanner(ts.timescale, function (off, t) {
        ts.segIndex.push({ off: off, t: t })
      }, base)
    }

    /** 从绝对字节偏移 fromOffset 起流式拉取一条轨（媒体部分）。调用方需先 resetScanner(fromOffset)。 */
    function startTrackFetch(ts, fromOffset) {
      if (destroyed) return Promise.resolve()
      var token = (ts.fetchToken || 0) + 1
      ts.fetchToken = token
      ts.lastFetchFrom = fromOffset
      // 新连接：吞吐统计从零开始（窗口只统计这次连接实际 feedChunk 进来的字节）
      ts.rateWin = []
      ts.lastReadActivityAt = 0
      ts.lowRateSince = 0
      return fetchOnce(ts.spec.media, {
        cache: 'no-store',
        headers: { Range: 'bytes=' + fromOffset + '-' },
      })
        .then(function (res) {
          if (destroyed || ts.fetchToken !== token) {
            try {
              res && res.body && res.body.cancel && res.body.cancel()
            } catch (e) {
              /* ignore */
            }
            return
          }
          if (!res || !res.ok) throw new Error('http ' + (res && res.status))
          // 从文件中间续传时,响应**必须**是 206:某一跳若对 Range 回 200 全量,
          // boxer 会从文件头重新解析但基准偏移还是旧值——segIndex/续传偏移整体错位,
          // ftyp/moov 也会被追加进已初始化的 SourceBuffer 造成 decode error。
          // 与其带着错误基准"续传",不如按失败走重试/降级。
          var fromOffset = ts.lastFetchFrom || 0
          if (fromOffset > (ts.initEnd || 0) && res.status !== 206) {
            throw new Error('http ' + res.status + '（续传未获 206，偏移基准不可靠）')
          }
          if (res.headers && res.headers.get) {
            var cl = Number(res.headers.get('content-length'))
            if (isFinite(cl)) ts.totalBytes = fromOffset + cl
          }
              if (res.body && typeof res.body.getReader === 'function') {
            ts.reader = res.body.getReader()
            ts.lastBytesAt = Date.now() // 停滞看门狗：从建流起计时，20s 无首字节也算停滞
            return pumpReader(ts, token)
          }
          // 没有流式 body（代理兜底）→ 一次读完
          return res.arrayBuffer().then(function (ab) {
            if (destroyed || ts.fetchToken !== token) return
            ts.totalBytes = fromOffset + ab.byteLength
            feedChunk(ts, u8(ab))
            ts.readDone = true
            return whenAppendsSettled(ts).then(function () {
              maybeEndOfStream()
            })
          })
        })
        .catch(function (e) {
          // 被后续 seek 顶替掉的请求失败不算真失败；真正的连接失败也走原地续传
          //（给 CDN 抖动/DNS 抽风一次自愈机会，连续无进展才降级）。
          if (destroyed || ts.fetchToken !== token) return
          resumeTrackStream(ts, token, msgOf(e))
        })
    }

    /** 两条轨都读到文件尾、且 append 都排空后，告诉 MediaSource 结束——这样才会触发 ended/轮播。 */
    function maybeEndOfStream() {
      if (destroyed) return
      var pending = []
      for (var i = 0; i < order.length; i += 1) {
        var ts = state[order[i]]
        if (!ts) continue
        if (!ts.readDone) return
        pending.push(whenAppendsSettled(ts))
      }
      if (!pending.length) return
      Promise.all(pending).then(function () {
        if (destroyed) return
        try {
          if (mediaSource && mediaSource.readyState === 'open') mediaSource.endOfStream()
        } catch (e) {
          /* ignore */
        }
      })
    }

    /**
     * 流式拉取中断后的**原地续传**：从「下一条完整 box 的起点」重新拉取该轨，
     * 而不是像以前那样一断就整场降级 720p。长视频播几十分钟，CDN/代理/转发层
     * 任何一跳断流都可能发生；播放头手里还有 ~horizon 秒缓冲，有充足时间重连。
     *
     * 续传点 = 本次流起点(lastFetchFrom) + boxer 已完整解析的字节数：
     *   · 之前收到的 box 都已组装成完整 fragment append（不重复）；
     *   · 断流时半截的 fragment 从未 append 过，从它的 moof 起点重下（时间轴无空洞）。
     * 每有一次新字节进来就清零计数：只有「连续 N 次拉不到任何新数据」才真正降级。
     */
    function resumeTrackStream(ts, token, reason) {
      if (destroyed || ts.fetchToken !== token) return
      if ((ts.streamRetries || 0) >= 5) {
        fail('分轨下载中断：' + reason)
        return
      }
      global.setTimeout(function () {
        // 计数在真正开始重拉时才自增:期间若被 seek/停滞看门狗顶替(token 变化),
        // 这次调度作废,不应污染计数。
        if (destroyed || ts.fetchToken !== token) return
        ts.streamRetries = (ts.streamRetries || 0) + 1
        var resume = (ts.lastFetchFrom || 0) + (ts.boxer ? ts.boxer.consumedBytes() : 0)
        resetScanner(ts, resume)
        if (ts.boxer) ts.boxer.reset() // 丢掉半截 fragment，新流从同一偏移重新解析
        startTrackFetch(ts, resume)
      }, retryDelayMs)
    }

    /**
     * 拉流**停滞**看门狗：连接不报错也不吐数据（CDN 半死、代理挂住）时，reader.read()
     * 会永远悬着——缓冲耗尽后画面就冻住，而 error/续传路径永远不会被触发。
     * 在「预期有数据」（正在 read、不在背压等待）却 lastBytesAt 超过 20s 没有任何字节时，
     * 掐掉连接走原地续传；连续 3 次停滞（约 1 分钟完全无数据）才真正降级。
     * 由 scheduleEvict 的 5s 定时器顺带调用，不新增常驻定时器。
     */
    function checkStreamStall() {
      if (destroyed) return
      var now = Date.now()
      for (var i = 0; i < order.length; i += 1) {
        var ts = state[order[i]]
        if (!ts || !ts.reader || ts.expectingData !== true) continue
        if (!ts.lastBytesAt || now - ts.lastBytesAt <= stallMs) continue
        ts.stallCount = (ts.stallCount || 0) + 1
        if (ts.stallCount > 3) {
          fail('分轨停滞（' + Math.round((now - ts.lastBytesAt) / 1000) + 's 无数据）')
          return
        }
        resumeTrackStream(ts, abortTrackStream(ts), '停滞无数据')
      }
    }

    /**
     * 掐掉当前连接（不降级）：令牌 +1 让悬着的旧读循环全部作废（其 rejection/结果走 stale 被忽略），
     * 挂死的 body 流必须显式 cancel，否则 Chromium 会一直持有这条僵尸连接（反复重拉会累积多条）。
     * 返回新 token，供 resumeTrackStream / startTrackFetch 的调用方使用。
     */
    function abortTrackStream(ts) {
      ts.fetchToken = (ts.fetchToken || 0) + 1
      try {
        if (ts.reader && ts.reader.cancel) ts.reader.cancel()
      } catch (e) {
        /* ignore */
      }
      ts.reader = null
      ts.expectingData = false
      return ts.fetchToken
    }

    /**
     * 最近 rateWindowMs（墙钟滑动窗口）内实际收到的字节折算的吞吐，单位 bps。
     *
     * 为什么按墙钟窗口、而不是按「单次 read() 的耗时」：宿主现在用多连接并行流拉 HDR，给浏览器的是
     * 2MiB 一块的**突发**投递 —— 一次 read 可能等 0.5s 才到一小片、剩下 2MiB 瞬间到齐（耗时 0ms）。
     * 按单次 read 的耗时算会把「等下一块的时间」全记到那一小片头上 → 误判吞吐不足 → 换流 → 卡一下。
     * 按墙钟窗口算，突发投递的平均速率就是真实吞吐（2MiB/0.5s ≈ 33Mbps）。
     *
     * 窗口里没有字节、而且这段时间也没有在途读（例如一直卡在 append）→ 返回 null 不判定，
     * 避免把「没在读」误当成「读得慢」。
     */
    function currentThroughput(ts, now) {
      var w = ts.rateWin || []
      var cutoff = now - rateWindowMs
      var bytes = 0
      for (var i = w.length - 1; i >= 0; i -= 1) {
        if (w[i].at < cutoff) break
        bytes += w[i].bytes
      }
      if (bytes === 0 && (!ts.lastReadActivityAt || now - ts.lastReadActivityAt > rateWindowMs)) return null
      return (bytes * 8000) / rateWindowMs
    }

    /**
     * 吞吐看门狗：最近窗口的吞吐连续 rateHoldMs 低于播放码率的 rateRatio → 主动掐掉当前连接并
     * 原地续传（换一条 CDN 连接），不等缓冲耗光出现 waiting。只在真正播放、且该轨有活跃读循环时
     * 判定（背压等待/暂停/seek 回填的 probe 阶段都不算）。所有有码率信息的轨都看（视频为主）。
     * 连续换流 rateMaxReconnects 次仍没改善就停手，交给缓冲/停滞看门狗，避免对慢网络无限重连。
     */
    function checkThroughput() {
      if (destroyed) return
      var playing = video && video.paused !== true && video.ended !== true
      var now = Date.now()
      for (var i = 0; i < order.length; i += 1) {
        var ts = state[order[i]]
        if (!ts) continue
        if (!playing || !ts.reader || ts.expectingData !== true || !(ts.bandwidth > 0)) {
          ts.lowRateSince = 0
          continue
        }
        var bps = currentThroughput(ts, now)
        if (bps === null) {
          ts.lowRateSince = 0
          continue
        }
        if (bps >= ts.bandwidth * rateRatio) {
          // 吞吐恢复正常
          ts.lowRateSince = 0
          ts.slowReconnects = 0
          continue
        }
        if (!ts.lowRateSince) {
          ts.lowRateSince = now
          continue
        }
        if (now - ts.lowRateSince < rateHoldMs) continue
        if ((ts.slowReconnects || 0) >= rateMaxReconnects) continue
        ts.slowReconnects = (ts.slowReconnects || 0) + 1
        ts.lowRateSince = 0
        logAct('slow-rate')
        resumeTrackStream(ts, abortTrackStream(ts), '吞吐不足')
      }
    }

    /**
     * pendingSeek 长时间没落地（seek 后回填数据没跟上、reading 被背压等死等）→ 重新发起一次 seek。
     * 最多重试 2 次，随后就交给上层失败的兜底（不无限重试）。
     */
    function checkPendingSeekStall() {
      if (destroyed || pendingSeek === null || seeking) return
      var now = Date.now()
      if (!pendingSeekSince) pendingSeekSince = now
      if (now - pendingSeekSince < 12000) return
      if (pendingSeekRetries >= 2) {
        fail('seek 后回填超时：目标 ' + Math.round(pendingSeek * 10) / 10 + 's 一直未就绪')
        return
      }
      pendingSeekRetries += 1
      pendingSeekSince = now
      logAct('seek-retry')
      seekTo(pendingSeek, true)
    }

    /**
     * 播放卡在缓冲空洞：播放头之后几乎没数据（或播放头已不在任何 ready 区间），
     * 持续 starveMs（默认 1.5s）没有推进 → 从当前位置重新 seek 回填。
     * 若这期间仍有字节进来（慢连接正在组装下一个 fragment），宽限到 starveHardMs（默认 4s）：
     * 立刻掐断会丢掉半截 fragment，慢连接下可能永远拼不完（比多等一会儿更糟）。
     * 典型场景：seek 到远处后又拖回旧缓冲，旧 range 覆盖目标但末端就在眼前，
     * 后面一段从没被读取过 → 播完这点就永久停住；以及换到的 CDN 连接不吐数据。
     */
    var starveSince = 0
    function checkBufferStarvation() {
      if (destroyed || seeking || pendingSeek !== null) {
        starveSince = 0
        return
      }
      if (!video || video.paused || !state.video) {
        starveSince = 0
        return
      }
      var t = currentTime()
      if (!(t >= 2)) {
        starveSince = 0
        return
      }
      if (duration > 0 && t >= duration - 2) {
        starveSince = 0
        return
      }
      var ahead = bufferedAhead(state.video, t)
      if (ahead > 0.5) {
        starveSince = 0
        return
      }
      var now = Date.now()
      if (!starveSince) {
        starveSince = now
        return
      }
      var elapsed = now - starveSince
      if (elapsed < starveMs) return
      // 数据还在进来：给它把当前 fragment 下完的宽限，但不超过硬上限。
      var vts = state.video
      if (elapsed < starveHardMs && vts && vts.lastBytesAt && now - vts.lastBytesAt < starveProgressMs) return
      starveSince = 0
      logAct('starve-seek')
      seekTo(t + 0.05)
    }

    function pumpReader(ts, token) {
      function stale() {
        return destroyed || ts.fetchToken !== token || !ts.reader
      }
      function step() {
        if (stale()) return
        // 背压：只预缓冲「当前时间之后 horizon 秒」。B 站单个 m4s 覆盖整支视频（可达 GB 级），
        // 若不顾一切往下读，浏览器 MSE 配额很快耗尽 → QuotaExceeded/反复 remove-append →
        // 卡顿、黑屏、甚至 SourceBuffer 报错降级。用「包含播放头(或待跳转点)的那段 buffered 的
        // 终点」判断前方还有多少，避免 seek 后留下远处旧缓冲导致误判。
        var anchor = pendingSeek !== null ? pendingSeek : currentTime()
        var endAt = bufferedRangeEndAt(ts, anchor)
        // 只有 anchor 真正位于某个已缓冲区间内时才做背压。anchor 不在任何区间里
        // （往回 seek 到旧 range 之前，或落在两个 range 之间的 gap）时，任何「用别的
        // range 末端限流」的兜底都会把回填读循环等死（已实际复现过两种卡死）。
        // 未覆盖时一律允许读取，等 anchor 被覆盖后再按区间末端限流。
        if (isFinite(endAt) && endAt - anchor > horizon) {
          // 背压等待：此时没有在途 read，不该计入停滞看门狗。
          ts.expectingData = false
          global.setTimeout(step, 700)
          return
        }
        ts.expectingData = true
        ts.lastReadActivityAt = Date.now()
        ts.reader.read().then(
          function (r) {
            if (stale()) return
            ts.lastReadActivityAt = Date.now()
            if (r.done) {
              ts.reader = null
              ts.readDone = true
              logAct('read-done-' + ts.kind)
              whenAppendsSettled(ts).then(maybeEndOfStream)
              return
            }
            feedChunk(ts, u8(r.value))
            // 背压：等 append 队列排空再读下一块，避免内存无限膨胀
            whenAppendsSettled(ts).then(step)
          },
          function (e) {
            // 被后续 seek 取消/顶替的读循环，其 rejection 不应触发降级；
            // 真正的断流走原地续传：有新字节就清零计数，连续拉不到才降级。
            if (stale()) return
            // 先把死流的句柄/期望位清掉:否则下一个 tick 会把这条已死流再判一次停滞
            // (会计被污染,fail 阈值提前),停滞看门狗也可能对着旧 reader 操作。
            ts.reader = null
            ts.expectingData = false
            resumeTrackStream(ts, token, msgOf(e))
          },
        )
      }
      step()
      return whenAppendsSettled(ts)
    }

    function feedChunk(ts, bytes) {
      if (destroyed || !bytes || bytes.length === 0) return
      ts.bytesFetched += bytes.length
      // 有新字节进来就清零续传计数：只有「连续拉不到任何新数据」才累计到降级阈值。
      ts.streamRetries = 0
      ts.stallCount = 0
      ts.lastBytesAt = Date.now() // 停滞看门狗的活性心跳
      // 吞吐看门狗的滑动窗口：按实际 feedChunk 的字节与墙钟打点（突发投递也按平均值算）
      ts.rateWin.push({ at: ts.lastBytesAt, bytes: bytes.length })
      var winCut = ts.lastBytesAt - rateWindowMs * 2
      while (ts.rateWin.length > 1 && ts.rateWin[0].at < winCut) ts.rateWin.shift()
      try {
        ts.scan.feed(bytes) // 建 moof 时间索引（seek 用）
      } catch (e) {
        /* 索引失败不影响播放 */
      }
      // append 走「完整 fragment」组装器：只在 moof + 其 mdat 齐了才整段 append。
      try {
        ts.boxer.feed(bytes)
      } catch (e) {
        /* ignore */
      }
    }

    /** 把一条轨的 box 流组装成 fragment（moof + mdat），整段 append。 */
    function attachBoxer(ts) {
      var moofCopy = null
      ts.boxer = makeBoxReader(function (type, boxBytes) {
        if (type === 'moof') {
          moofCopy = Uint8Array.from(boxBytes)
          return
        }
        if (type === 'mdat') {
          if (!moofCopy) return // 没有对应 moof 的孤立 mdat：丢弃
          // boxBytes 是 boxer 内部缓冲的视图：直接在这里拼出最终要 append 的连续 fragment，
          // mdat 只拷这一次。旧实现先 Uint8Array.from(mdat) 再 new Uint8Array(total) 拼一遍，
          // 等于每个分片把最大的那段数据多搬一次。
          var out = new Uint8Array(moofCopy.length + boxBytes.length)
          out.set(moofCopy, 0)
          out.set(boxBytes, moofCopy.length)
          moofCopy = null
          enqueueAppend(ts, out)
          return
        }
        // sidx / styp / emsg / prft / free 等：不需要 append（MSE 只需要 init + 媒体分片）
      })
    }

    // ── 加载入口 ──
    function load() {
      if (!isObj(tracks)) {
        fail('tracks 缺失')
        return
      }
      setStatus('starting', '连接 MediaSource…')
      // 初始化看门狗：MediaSource/fetch 任意一步卡住（预检挂死、端口不通而不报错等）
      // 都要在限定时间内转成失败，从而让上层回退 720p；绝不能停在“高清播放中”没画面。
      var watchdog = global.setTimeout(function () {
        if (!destroyed && !loadSettled) fail('高清初始化超时（没能在 20 秒内开始缓冲）')
      }, 20000)
      var loadSettled = false
      attachMediaSource()
        .then(function () {
          if (destroyed) return
          addSourceBuffers()
          if (destroyed) return
          setStatus('buffering', '正在加载 init 段…')
          var inits = []
          for (var i = 0; i < order.length; i += 1) {
            var ts = state[order[i]]
            if (ts) inits.push(fetchInit(ts))
          }
          return Promise.all(inits).then(function () {
            if (destroyed) return
            loadSettled = true
            try {
              global.clearTimeout(watchdog)
            } catch (e) {
              /* ignore */
            }
            try {
              mediaSource.duration = duration > 0 ? duration : NaN
            } catch (e) {
              /* ignore */
            }
            setStatus('ready', 'init 就绪，开始缓冲')
            for (var j = 0; j < order.length; j += 1) {
              var t2 = state[order[j]]
              if (t2) {
                resetScanner(t2, t2.initEnd)
                startTrackFetch(t2, t2.initEnd)
              }
            }
            scheduleEvict()
          })
        })
        .catch(function (e) {
          loadSettled = true
          try {
            global.clearTimeout(watchdog)
          } catch (e2) {
            /* ignore */
          }
          if (!destroyed) fail('MSE 初始化失败：' + msgOf(e))
        })
    }

    function scheduleEvict() {
      if (evictTimer !== null) return
      lastEvictAt = Date.now()
      evictTimer = global.setInterval(function () {
        if (destroyed) {
          clearInterval(evictTimer)
          evictTimer = null
          return
        }
        checkStreamStall() // 停滞看门狗：暂停时拉流挂死也要能自愈，不挑播放状态
        checkPendingSeekStall() // seek 后 pendingSeek 一直没落地也要能自愈
        checkBufferStarvation() // 卡在缓冲空洞（播放头之后没数据）→ 重新 seek 回填
        checkThroughput() // 吞吐连续低于码率 → 主动换连接，不等缓冲耗光出现 waiting
        // 配额回收仍每 30s 一次，与看门狗轮询周期解耦（轮询缩到 0.5s 是为了更快响应饿死；
        // 若跟着每 6 个 tick 回收一次会变成 3s 一次 remove，4K/HDR 下解码器会被频繁重置）。
        var now = Date.now()
        if (video && !video.paused && now - lastEvictAt >= evictEveryMs) {
          lastEvictAt = now
          evictSymmetrically()
        }
      }, tickMs)
    }

    // ── seek ──
    // 拖动进度条/连续 seek 会短时间多次调用；硬 seek 要做两轨 flush+重填，不能并发。
    // 这里串行化：正在 seek 时只记住最后一个目标，完成后接着执行。
    var seeking = false
    var queuedSeek = null
    var pendingSeekSince = 0
    var pendingSeekRetries = 0
    // 两轨第一次覆盖 pendingSeek 目标的时刻（用于 seekLandMaxWaitMs 的兜底）
    var pendingSeekCoveredAt = 0

    function seekTo(t, isRetry) {
      var target = clamp(Number(t) || 0, 0, duration > 0 ? duration : 1e9)
      queuedSeek = target
      // 新的（用户）seek 重置看门狗计数；看门狗自己的重试不重置
      if (isRetry !== true) pendingSeekRetries = 0
      if (seeking) return
      runSeek()
    }

    function runSeek() {
      if (destroyed || queuedSeek === null) return
      var target = queuedSeek
      queuedSeek = null
      if (!state.video) {
        pendingSeek = target
        pendingSeekCoveredAt = 0
        return
      }
      var seekAheadV = bufferedAhead(state.video, target)
      var seekAheadA = state.audio ? bufferedAhead(state.audio, target) : 999
      // 「已覆盖」还要求目标之后至少有 2s 数据：目标若正好是旧缓冲的末尾（往回拖常见），
      // 直接跳过去会立刻播空卡住 —— 这种情况走回填，把目标之后的 gap 一起补上。
      if (seekAheadV >= 2 && seekAheadA >= 2) {
        logAct('seek-fast')
        try {
          video.fastSeek ? video.fastSeek(target) : (video.currentTime = target)
        } catch (e) {
          try {
            video.currentTime = target
          } catch (e2) {
            /* ignore */
          }
        }
        // 已覆盖的新目标落地：之前未落地的旧 pendingSeek 作废，否则回填完旧目标后
        // updateend 会 applyPendingSeek 把用户拽回旧位置。
        if (pendingSeek !== null) {
          pendingSeek = null
          pendingSeekSince = 0
          pendingSeekCoveredAt = 0
        }
        notifySeeked(target)
        pendingSeekRetries = 0
        // 已缓冲范围内是瞬时的；若期间又来了新目标，继续处理
        if (queuedSeek !== null) global.setTimeout(runSeek, 0)
        return
      }
      // 未缓冲：两轨都从目标分片重新拉取（不清空已有 buffer，见 refillTrack）
      logAct('seek-refill')
      seeking = true
      pendingSeek = target
      pendingSeekSince = Date.now()
      pendingSeekCoveredAt = 0
      var v = state.video
      var a = state.audio
      var waits = []
      waits.push(refillTrack(v, target))
      if (a) waits.push(refillTrack(a, target))
      Promise.all(waits)
        .catch(noop)
        .then(function () {
          if (destroyed) return
          seeking = false
          // 硬 seek 完成（已经开始重填）；若拖动期间又有新目标，继续处理最新的
          if (queuedSeek !== null) runSeek()
        })
    }

    /**
     * 目标时间之前最近的已建分片偏移；有精确 moof 索引就返回 exact=true，
     * 否则按总字节占比估算（exact=false，调用方会再探 moof 边界修正）。
     */
    function refillOffset(ts, target) {
      // ① 首选 sidx：精确到子分片的字节偏移（B 站每个分轨都带，覆盖整个文件）。
      var sidxHit = sidxOffsetFor(ts.sidx, target)
      if (sidxHit && isFinite(sidxHit.offset) && sidxHit.offset >= ts.initEnd) {
        return { offset: Math.floor(sidxHit.offset), exact: true }
      }
      // ② 退而用已扫描到的 moof 索引（覆盖已流式下载过的区域）。
      var best = null
      for (var i = 0; i < ts.segIndex.length; i += 1) {
        var e = ts.segIndex[i]
        if (e.t <= target && (!best || e.t > best.t)) best = e
      }
      if (best) return { offset: best.off, exact: true }
      // ③ 都没有：按总字节占比估算（调用方会再探 moof 边界修正）。
      if (duration > 0 && ts.totalBytes > 0) {
        var est = Math.max(ts.initEnd, Math.floor((target / duration) * ts.totalBytes))
        return { offset: est, exact: false }
      }
      return { offset: ts.initEnd, exact: false }
    }

    /**
     * seek 到未缓冲区域的回填。**不做整条 flush / abort / 重放 init**——早先那样做在真实
     * 浏览器里会引发 remove 与 append 竞争、重复 init、清空 buffer 后画面变黑再等到数据：
     * 表现为「拖动后长时间没画面，恢复后还停在旧进度」，甚至 SourceBuffer 报错触发降级。
     *
     * 现在保留已缓冲数据，只做三件事：
     *   ① 停掉旧流（令牌自增，旧回调全部失效，不会误报“下载中断”）；
     *   ② 用 sidx/索引精确定位目标分片的字节偏移；
     *   ③ 从该偏移重新流式拉取并 append（MSE 允许乱序/不连续 append，会自己建新 buffer range）。
     * 目标点被缓冲覆盖后由 updateend 里的 applyPendingSeek 把 currentTime 落到目标。
     */
    function refillTrack(ts, target) {
      if (!ts) return Promise.resolve()
      try {
        if (ts.reader) ts.reader.cancel && ts.reader.cancel()
      } catch (e) {
        /* ignore */
      }
      ts.reader = null
      ts.fetchToken = (ts.fetchToken || 0) + 1
      ts.appendQueue = []
      ts.readDone = false
      // 丢弃未组装完的 fragment，保证下一次 append 一定从完整 fragment 边界开始。
      if (ts.boxer) ts.boxer.reset()
      var refill = refillOffset(ts, target)
      var pick = refill.exact
        ? Promise.resolve(refill.offset)
        : probeMoofBoundary(ts, refill.offset, target).catch(function () {
            return refill.offset
          })
      return pick.then(function (offset) {
        if (destroyed) return
        resetScanner(ts, offset)
        startTrackFetch(ts, offset)
      })
    }

    /**
     * 从估算偏移拉一小段，在字节里搜 'moof' 并解析其 tfdt，挑**时间 <= target 的最近一个**
     * 的 box 起点作为真正回填点；一个都没有就返回第一个找到的 moof。
     */
    function probeMoofBoundary(ts, estimate, target) {
      var PROBE_BYTES = 512 * 1024
      var start = Math.max(ts.initEnd, estimate)
      return fetchOnce(ts.spec.media, {
        cache: 'no-store',
        headers: { Range: 'bytes=' + start + '-' + (start + PROBE_BYTES - 1) },
      })
        .then(function (res) {
          if (!res || !res.ok) throw new Error('probe http ' + (res && res.status))
          return readAtMost(res, PROBE_BYTES)
        })
        .then(function (ab) {
          var bytes = u8(ab)
          var pick = findMoofBoundary(bytes, start, ts.timescale, target)
          if (!pick) throw new Error('probe 未找到 moof 边界')
          return pick.off
        })
    }

    /**
     * pendingSeek 目标已被两轨覆盖之后，是否已经可以「带着余量落地」：
     *   · 目标之后两轨交集还连续可播 ≥ seekLandAheadSec 秒 → 可以；
     *   · 已经接近片尾（后面没那么多内容可缓冲）→ 可以；
     *   · 从第一次覆盖起已经等了 seekLandMaxWaitMs（连接慢/没有更多分片）→ 也别干等，落地。
     * 不满足时返回 false，等下一次 updateend（后续分片 append 完）再判断。
     */
    function pendingSeekCanLand(target) {
      var now = Date.now()
      if (!pendingSeekCoveredAt) pendingSeekCoveredAt = now
      if (duration > 0 && target >= duration - Math.max(seekLandAheadSec, 2) - 1) return true
      var endV = bufferedRangeEndAt(state.video, target)
      var endA = state.audio ? bufferedRangeEndAt(state.audio, target) : Infinity
      var ahead = Math.min(endV, endA) - target
      if (ahead >= seekLandAheadSec) return true
      return now - pendingSeekCoveredAt >= seekLandMaxWaitMs
    }

    function applyPendingSeek() {
      if (pendingSeek === null || !state.video) return
      var t = pendingSeek
      pendingSeek = null
      pendingSeekRetries = 0
      pendingSeekCoveredAt = 0
      try {
        // 用 currentTime 精确定位（两轨在同一 media element 上，会一起跳转，天然同步）。
        video.currentTime = t
      } catch (e) {
        try {
          video.fastSeek ? video.fastSeek(t) : (video.currentTime = t)
        } catch (e2) {
          /* ignore */
        }
      }
      notifySeeked(t)
    }

    /** 通知上层「seek 已落到目标」——循环播放回开头后要靠它再触发 play。 */
    function notifySeeked(t) {
      try {
        onSeeked(t)
      } catch (e) {
        /* ignore */
      }
    }

    // ── 失败 / 销毁 ──
    function msgOf(e) {
      return e && e.message ? e.message : String(e)
    }
    function fail(reason) {
      if (destroyed) return
      destroyed = true
      teardownInternal()
      setStatus('fallback', reason)
      try {
        onFallback(reason)
      } catch (e) {
        /* ignore */
      }
    }
    function teardownInternal() {
      if (evictTimer !== null) {
        clearInterval(evictTimer)
        evictTimer = null
      }
      for (var i = 0; i < order.length; i += 1) {
        var ts = state[order[i]]
        if (!ts) continue
        ts.reader = null
        ts.appendQueue = []
        ts.drainResolvers = []
      }
      try {
        if (mediaSource && mediaSource.readyState !== 'closed') mediaSource.endOfStream()
      } catch (e) {
        /* ignore */
      }
    }

    return {
      load: load,
      seek: seekTo,
      /** 是否正在做 seek / 回填（上层据此避免在回填中途再插一次 seek）。 */
      busy: function () {
        return !!(seeking || pendingSeek !== null)
      },
      /** 排障快照：各轨最近 append / 拉取偏移 / buffer 区间（诊断用，勿依赖）。 */
      diag: function () {
        var out = {}
        for (var i = 0; i < order.length; i += 1) {
          var ts = state[order[i]]
          if (!ts) continue
          var ranges = []
          var b = bufferedOf(ts)
          if (b) {
            for (var r = 0; r < b.length; r += 1) {
              try {
                ranges.push([b.start(r), b.end(r)])
              } catch (e) {
                /* ignore */
              }
            }
          }
          out[ts.kind] = {
            appends: ts.appendCount || 0,
            lastAppend: ts.lastAppend || null,
            lastFetchFrom: ts.lastFetchFrom || 0,
            bytesFetched: ts.bytesFetched || 0,
            phase: ts.diagPhase || '',
            phaseMs: ts.diagPhaseAt ? Date.now() - ts.diagPhaseAt : null,
            probeBytes: ts.diagBytes || 0,
            bufferedEnd: bufferedEnd(ts),
            // 完整的 buffered 区间列表 [[start,end],...]——上层进度条用两轨交集画缓冲层。
            ranges: ranges,
            initEnd: ts.initEnd,
            sidx: ts.sidx ? ts.sidx.entries.length : 0,
            // 停滞看门狗遥测:期望数据/最近字节年龄/停滞与重连计数(排障用)。
            expecting: ts.expectingData === true,
            bytesIdleMs: ts.lastBytesAt ? Date.now() - ts.lastBytesAt : null,
            stalls: ts.stallCount || 0,
            retries: ts.streamRetries || 0,
            reader: ts.reader ? 1 : 0,
            // 吞吐看门狗遥测：当前窗口吞吐（kbps，样本不足为 null）/ 连续主动换流次数。
            rateKbps: (function () {
              var bps = currentThroughput(ts, Date.now())
              return bps === null ? null : Math.round(bps / 1000)
            })(),
            slowReconnects: ts.slowReconnects || 0,
          }
        }
        out.pendingSeek = pendingSeek
        out.seeking = seeking
        out.libVersion = '1.0.2'
        out.log = actionLog.slice()
        return out
      },
      play: function () {
        try {
          if (video) video.play()
        } catch (e) {
          /* ignore */
        }
      },
      destroy: function () {
        destroyed = true
        teardownInternal()
        for (var i = 0; i < order.length; i += 1) {
          var ts = state[order[i]]
          if (!ts || !ts.sb) continue
          try {
            ts.sb.abort()
          } catch (e) {
            /* ignore */
          }
        }
        try {
          if (mediaSource && mediaSource.readyState === 'open') mediaSource.endOfStream()
        } catch (e) {
          /* ignore */
        }
        if (objectUrl && global.URL && global.URL.revokeObjectURL) {
          try {
            global.URL.revokeObjectURL(objectUrl)
          } catch (e) {
            /* ignore */
          }
        }
      },
    }
  }

  function isObj(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v)
  }

  global.__DSH_BILI_DASH__ = {
    version: '1.0.2',
    supported: function () {
      try {
        return typeof global.MediaSource === 'function' && !!(global.URL && typeof global.URL.createObjectURL === 'function')
      } catch (e) {
        return false
      }
    },
    create: create,
    // 纯解析工具（供单测 / 排查）
    _boxHeaderAt: boxHeaderAt,
    _initEndOf: initEndOf,
    _mediaTimescaleOf: mediaTimescaleOf,
    _moofDecodeTime: moofDecodeTime,
    _makeScanner: makeScanner,
    _makeBoxReader: makeBoxReader,
    _readAtMost: readAtMost,
    _findMoofBoundary: findMoofBoundary,
    _parseSidx: parseSidx,
    _sidxOffsetFor: sidxOffsetFor,
  }
})(typeof window !== 'undefined' ? window : globalThis)
