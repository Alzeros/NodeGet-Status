/*
 * NodeGet 24h multi-dimension latency summary worker.
 *
 * 在 NodeGet 主控新建 JS Worker，建议命名：latency_summary_worker
 * 再建定时任务触发该 Worker，推荐频率：每 5 分钟一次（0 *\/5 * * * *）
 * 任务参数示例：{"token":"<具有只读任务查询 + KV 写入权限的 Token>"}
 *
 * 每台节点写入 1 个紧凑 KV：metadata_latency_24h（~1.5–2.4 KB/台）
 * 结构：
 *   {
 *     v: 1,
 *     updatedAt: <ms>,
 *     stepMs: 3600000,
 *     endHour: <最新整点 UTC ms>,
 *     dims: {
 *       v4_icmp?: { cm?: CompactBucket[], cu?: ..., ct?: ... },
 *       v4_tcp?:  { cm?: CompactBucket[], cu?: ..., ct?: ... },
 *       v6_tcp?:  { cm?: CompactBucket[], cu?: ..., ct?: ... }
 *     }
 *   }
 * 其中 CompactBucket 为 [avgMs | null, lossCount, totalCount] | null（长度固定 24）。
 * 已结束超过 2 小时的历史桶直接复用冻结值，每轮仅重算最近 2 小时，避免反复扫全量 task 表。
 */

const DEFAULT_TOKEN = ''
const SUMMARY_KV_KEY = 'metadata_latency_24h'
const STEP_MS = 3_600_000
const WINDOW_HOURS = 24
const HOT_HOURS = 2
const CHUNK_HOURS = 2
const CHUNK_MS = CHUNK_HOURS * STEP_MS
const PAGE_MAX_ROWS = 1000
const MAX_PAGES = 20
const READ_CHUNK = 100
const NODE_CONCURRENCY = 2

const DIMS = ['v4_icmp', 'v4_tcp', 'v6_tcp']
const ISPS = ['cm', 'cu', 'ct']
const V6_TOKEN_RE = /(?:^|[^a-z0-9]|ping|tcp|ip)v6(?:$|[^a-z0-9])/i

function resolveToken(params = {}, env = {}) {
  return params?.token || env?.DEFAULT_TOKEN || DEFAULT_TOKEN
}

function normalizeTs(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n)) return 0
  return n < 1_000_000_000_000 ? n * 1000 : n
}

function round1(n) {
  return Math.round(n * 10) / 10
}

function detectIsp(source) {
  const s = String(source || '').toUpperCase()
  if (s.includes('CM') || s.includes('移动') || s.includes('MOBILE')) return 'cm'
  if (s.includes('CU') || s.includes('联通') || s.includes('UNICOM')) return 'cu'
  if (s.includes('CT') || s.includes('电信') || s.includes('TELECOM')) return 'ct'
  return null
}

function extractTargetText(taskEventType) {
  if (!taskEventType) return ''
  if (typeof taskEventType === 'string') return taskEventType
  if (typeof taskEventType !== 'object') return ''
  const val = taskEventType.tcp_ping ?? taskEventType.ping ?? taskEventType.target ?? taskEventType.host
  if (typeof val === 'string') return val
  if (Array.isArray(val)) return val.map(v => String(v ?? '')).join(':')
  if (val && typeof val === 'object') {
    return String(val.host ?? val.target ?? val.ip ?? val.addr ?? '')
  }
  return ''
}

function looksLikeIpv6Target(target) {
  if (!target) return false
  const colons = (target.match(/:/g) || []).length
  if (colons >= 2) return true
  return V6_TOKEN_RE.test(target)
}

function detectIpVersion(row) {
  const target = extractTargetText(row?.task_event_type)
  if (looksLikeIpv6Target(target)) return 'v6'
  if (V6_TOKEN_RE.test(String(row?.cron_source || ''))) return 'v6'
  return 'v4'
}

function classifyDim(row, fallbackType) {
  const et = row?.task_event_type
  const er = row?.task_event_result
  let proto = fallbackType || null
  if (et && typeof et === 'object') {
    if ('tcp_ping' in et) proto = 'tcp_ping'
    else if ('ping' in et) proto = 'ping'
  } else if (er && typeof er === 'object') {
    if ('tcp_ping' in er) proto = 'tcp_ping'
    else if ('ping' in er) proto = 'ping'
  }
  if (!proto) return null
  const ipVer = detectIpVersion(row)
  if (proto === 'tcp_ping') return ipVer === 'v6' ? 'v6_tcp' : 'v4_tcp'
  if (proto === 'ping') return ipVer === 'v4' ? 'v4_icmp' : null
  return null
}

function pickLatencyMs(row, type) {
  if (!row?.success) return null
  const val = row?.task_event_result?.[type]
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null
}

function sanitizeBucket(item) {
  if (!Array.isArray(item) || item.length < 3) return null
  const avgRaw = item[0]
  const loss = Number(item[1])
  const total = Number(item[2])
  if (!Number.isFinite(loss) || !Number.isFinite(total) || total <= 0 || loss < 0) return null
  const avg = avgRaw == null ? null : Number(avgRaw)
  if (avg !== null && (!Number.isFinite(avg) || avg < 0)) return null
  return [avg, Math.min(Math.trunc(loss), Math.trunc(total)), Math.trunc(total)]
}

function parseExistingSummary(raw) {
  try {
    const val = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!val || typeof val !== 'object') return null
    if (val.v !== 1 || val.stepMs !== STEP_MS) return null
    const endHour = Number(val.endHour)
    if (!Number.isFinite(endHour) || !val.dims || typeof val.dims !== 'object') return null

    const byDim = {}
    for (const dim of DIMS) {
      const dimObj = val.dims[dim]
      if (!dimObj || typeof dimObj !== 'object') continue
      for (const isp of ISPS) {
        const arr = dimObj[isp]
        if (!Array.isArray(arr) || !arr.length) continue
        const len = arr.length
        for (let i = 0; i < len; i++) {
          const b = sanitizeBucket(arr[i])
          if (!b) continue
          const hourTs = endHour - (len - 1 - i) * STEP_MS
          byDim[dim] ??= {}
          byDim[dim][isp] ??= new Map()
          byDim[dim][isp].set(hourTs, b)
        }
      }
    }
    return { endHour, byDim }
  } catch {
    return null
  }
}

async function call(method, params = {}, token = DEFAULT_TOKEN) {
  if (typeof nodeget !== 'function') {
    throw new Error('nodeget injected API is not available')
  }
  if (!token) {
    throw new Error('Missing token. Pass {"token":"..."} in task parameters or set DEFAULT_TOKEN in the script.')
  }
  const response = await nodeget(method, { token, ...params })
  if (response && typeof response === 'object' && 'error' in response && response.error) {
    throw new Error(`${method}: ${response.error.message || 'RPC error'} ${response.error.data || ''}`)
  }
  if (response && typeof response === 'object' && 'result' in response) {
    return response.result
  }
  return response
}

async function inBatches(items, size, fn) {
  const results = []
  for (let i = 0; i < items.length; i += size) {
    const settled = await Promise.allSettled(items.slice(i, i + size).map(fn))
    results.push(...settled)
  }
  return results
}

function ingestRow(freshAcc, r, type, windowStart, queryFromHour, currentHour) {
  if (!r?.cron_source || r.cron_source === '未知') return
  const isp = detectIsp(r.cron_source)
  if (!isp) return
  const dim = classifyDim(r, type)
  if (!dim) return
  const ts = normalizeTs(r.timestamp)
  const hourTs = Math.floor(ts / STEP_MS) * STEP_MS
  if (hourTs < queryFromHour || hourTs < windowStart || hourTs > currentHour) return

  freshAcc[dim] ??= {}
  freshAcc[dim][isp] ??= new Map()
  let acc = freshAcc[dim][isp].get(hourTs)
  if (!acc) {
    acc = { sum: 0, ok: 0, total: 0 }
    freshAcc[dim][isp].set(hourTs, acc)
  }
  acc.total++
  const ms = pickLatencyMs(r, type)
  if (ms != null) {
    acc.sum += ms
    acc.ok++
  }
}

function rowUniqueKey(r, ts) {
  if (r.task_id != null) return r.task_id
  if (r.id != null) return r.id
  return `${ts}:${r.cron_source || ''}`
}

/**
 * 分块流式拉取并直接累加进 freshAcc：
 * 1. 每块仅 2 小时（ping ≤ 360 行、tcp_ping ≤ 720 行），绝大多数单页即可拿全，热运行仍只有 1 块；
 * 2. 逐页流式累加并即刻释放原始行，峰值堆内存 < 1 MB（适配主控 JS Worker 8 MB 堆上限）；
 * 3. 单块超过 1000 行时自动识别后端返回顺序（DESC 或 ASC）翻页，并用边界毫秒 ID 集合避免重复或漏行。
 */
async function streamTasksIntoAcc({
  uuid,
  type,
  fromMs,
  toMs,
  token,
  freshAcc,
  windowStart,
  queryFromHour,
  currentHour,
}) {
  for (let chunkFrom = fromMs; chunkFrom <= toMs; chunkFrom += CHUNK_MS) {
    const chunkTo = Math.min(chunkFrom + CHUNK_MS - 1, toMs)
    let cursorFrom = chunkFrom
    let cursorTo = chunkTo
    let boundaryTs = null
    let boundarySeen = null

    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await call(
        'task_query',
        {
          task_data_query: {
            condition: [
              { uuid },
              { timestamp_from_to: [cursorFrom, cursorTo] },
              { type },
            ],
          },
        },
        token,
      )
      if (!Array.isArray(rows) || rows.length === 0) break

      let firstTs = null
      let lastTs = null
      let minTs = Infinity
      let maxTs = -Infinity
      let added = 0

      for (const r of rows) {
        if (!r) continue
        const ts = normalizeTs(r.timestamp)
        if (firstTs === null) firstTs = ts
        lastTs = ts
        if (ts < minTs) minTs = ts
        if (ts > maxTs) maxTs = ts

        const key = rowUniqueKey(r, ts)
        if (boundaryTs !== null && ts === boundaryTs && boundarySeen?.has(key)) continue
        ingestRow(freshAcc, r, type, windowStart, queryFromHour, currentHour)
        added++
      }

      if (rows.length < PAGE_MAX_ROWS) break
      if (added === 0 || minTs === maxTs || firstTs === null || lastTs === null) break

      const isDesc = firstTs > lastTs
      const nextBoundaryTs = isDesc ? minTs : maxTs
      const nextSeen =
        boundaryTs === nextBoundaryTs && boundarySeen ? new Set(boundarySeen) : new Set()
      for (const r of rows) {
        if (!r) continue
        const ts = normalizeTs(r.timestamp)
        if (ts === nextBoundaryTs) nextSeen.add(rowUniqueKey(r, ts))
      }

      boundaryTs = nextBoundaryTs
      boundarySeen = nextSeen
      if (isDesc) {
        if (nextBoundaryTs > cursorTo) break
        cursorTo = nextBoundaryTs
      } else {
        if (nextBoundaryTs < cursorFrom) break
        cursorFrom = nextBoundaryTs
      }
    }
  }
}

function buildNodeSummary({ existing, freshAcc, windowStart, currentHour, queryFromHour, now }) {
  const bucketMaps = {}

  // 1. 保留 [windowStart, queryFromHour) 区间内的历史冻结桶
  if (existing?.byDim) {
    for (const dim of DIMS) {
      const ispMaps = existing.byDim[dim]
      if (!ispMaps) continue
      for (const isp of ISPS) {
        const hourMap = ispMaps[isp]
        if (!hourMap) continue
        for (const [hourTs, bucket] of hourMap.entries()) {
          if (hourTs >= windowStart && hourTs < queryFromHour) {
            bucketMaps[dim] ??= {}
            bucketMaps[dim][isp] ??= new Map()
            bucketMaps[dim][isp].set(hourTs, bucket)
          }
        }
      }
    }
  }

  // 2. 合并 [queryFromHour, currentHour] 热窗口的精确重算结果（无双计、无漂移）
  for (const dim of DIMS) {
    const ispMaps = freshAcc[dim]
    if (!ispMaps) continue
    for (const isp of ISPS) {
      const hourMap = ispMaps[isp]
      if (!hourMap) continue
      bucketMaps[dim] ??= {}
      bucketMaps[dim][isp] ??= new Map()
      for (const [hourTs, acc] of hourMap.entries()) {
        if (acc.total <= 0) continue
        const avg = acc.ok > 0 ? round1(acc.sum / acc.ok) : null
        bucketMaps[dim][isp].set(hourTs, [avg, acc.total - acc.ok, acc.total])
      }
    }
  }

  // 3. 序列化为固定 24 槽紧凑数组
  const dims = {}
  let hasData = false
  for (const dim of DIMS) {
    const ispMaps = bucketMaps[dim]
    if (!ispMaps) continue
    const dimOut = {}
    let dimHasIsp = false
    for (const isp of ISPS) {
      const hourMap = ispMaps[isp]
      if (!hourMap || hourMap.size === 0) continue
      const arr = Array.from({ length: WINDOW_HOURS }, (_, idx) => {
        const hourTs = windowStart + idx * STEP_MS
        return hourMap.get(hourTs) ?? null
      })
      dimOut[isp] = arr
      dimHasIsp = true
      hasData = true
    }
    if (dimHasIsp) dims[dim] = dimOut
  }

  if (!hasData) return null

  return {
    v: 1,
    updatedAt: now,
    stepMs: STEP_MS,
    endHour: currentHour,
    dims,
  }
}

async function syncLatencySummary(params = {}, env = {}) {
  const token = resolveToken(params, env)
  const now = Date.now()
  const currentHour = Math.floor(now / STEP_MS) * STEP_MS
  const windowStart = currentHour - (WINDOW_HOURS - 1) * STEP_MS
  const hotFromHour = Math.max(windowStart, currentHour - (HOT_HOURS - 1) * STEP_MS)

  const uuidResult = await call('nodeget-server_list_all_agent_uuid', {}, token)
  const uuids = uuidResult?.uuids || []
  if (!uuids.length) {
    return { updated: 0, skipped: 0, failed: 0, total: 0 }
  }

  // 批量预读现有 KV；读取失败必须中止，不能把读失败误当空基线覆盖历史桶
  const existingByUuid = new Map()
  for (let i = 0; i < uuids.length; i += READ_CHUNK) {
    const chunk = uuids.slice(i, i + READ_CHUNK)
    const rows = await call(
      'kv_get_multi_value',
      {
        namespace_key: chunk.map(uuid => ({ namespace: uuid, key: SUMMARY_KV_KEY })),
      },
      token,
    )
    for (const r of rows || []) {
      if (!r?.namespace) continue
      const parsed = parseExistingSummary(r.value)
      if (parsed) existingByUuid.set(r.namespace, parsed)
    }
  }

  let updated = 0
  let skipped = 0
  let failed = 0

  await inBatches(uuids, NODE_CONCURRENCY, async uuid => {
    try {
      const existing = existingByUuid.get(uuid) || null
      let queryFromHour
      if (!existing || existing.endHour < windowStart) {
        // 冷启动或停机超过 24 小时：全窗回填
        queryFromHour = windowStart
      } else {
        // 正常热运行只扫最近 2 小时；若曾短暂停机，自动拉宽到停机前的 endHour 补缺
        queryFromHour = Math.max(windowStart, Math.min(hotFromHour, existing.endHour))
      }

      const freshAcc = {}
      await streamTasksIntoAcc({
        uuid,
        type: 'ping',
        fromMs: queryFromHour,
        toMs: now,
        token,
        freshAcc,
        windowStart,
        queryFromHour,
        currentHour,
      })
      await streamTasksIntoAcc({
        uuid,
        type: 'tcp_ping',
        fromMs: queryFromHour,
        toMs: now,
        token,
        freshAcc,
        windowStart,
        queryFromHour,
        currentHour,
      })

      const summary = buildNodeSummary({
        existing,
        freshAcc,
        windowStart,
        currentHour,
        queryFromHour,
        now,
      })

      if (!summary) {
        skipped++
        return
      }

      await call(
        'kv_set_value',
        {
          namespace: uuid,
          key: SUMMARY_KV_KEY,
          value: JSON.stringify(summary),
        },
        token,
      )
      updated++
    } catch {
      failed++
    }
  })

  return { updated, skipped, failed, total: uuids.length, endHour: currentHour }
}

export default {
  async onCall(params, env) {
    try {
      return await syncLatencySummary(params, env)
    } catch (error) {
      return { ok: false, error: error?.message || String(error) }
    }
  },

  async onCron(params, env) {
    return syncLatencySummary(params, env)
  },

  async onRoute(request, env) {
    const url = new URL(request.url)
    const token =
      url.searchParams.get('token') ||
      request.headers.get('x-nodeget-token') ||
      env?.DEFAULT_TOKEN ||
      undefined
    const result = await syncLatencySummary({ token }, env)
    return new Response(JSON.stringify({ ok: true, result }), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    })
  },
}
