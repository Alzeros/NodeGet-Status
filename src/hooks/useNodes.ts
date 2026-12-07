import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { BackendPool } from '../api/pool'
import { dynamicSummaryMulti, kvGetMulti, listAgentUuids, staticDataMulti, taskQuery } from '../api/methods'
import type { LatencyTracks } from '../utils/latency'
import { createLatencyPoller } from '../utils/latencyLoader'
import {
  EMPTY_DIAGNOSIS,
  diagnoseNetwork,
  hasTracksData,
  hydrateSummaryTracks,
  type LatencySummaryKv,
  type NodeLatencyBundle,
} from '../utils/latencySummary'
import { billedTraffic } from '../utils/derive'
import { isOnline } from '../utils/status'
import { currentCycleId } from '../utils/trafficCycle'
import { EDITABLE_META_KEYS, parseMeta } from '../utils/metaEditor'
import { createDailyHistoryRefresh, createDailyTrafficReceiver, parseDailyHistory, parseDailyWindow, previewDailyTraffic } from '../utils/dailyTrafficState'
import type { DailyTrafficDay, DynamicSummary, HistorySample, MonthlyTraffic, Node, NodeMeta, SiteConfig } from '../types'

type Agent = Pick<Node, 'uuid' | 'source' | 'meta' | 'static'>

interface BackendError {
  source: string
  error: unknown
}

const STATIC_FIELDS = ['cpu', 'system']
const DYNAMIC_FIELDS = [
  'cpu_usage',
  'used_memory',
  'total_memory',
  'available_memory',
  'used_swap',
  'total_swap',
  'total_space',
  'available_space',
  'read_speed',
  'write_speed',
  'receive_speed',
  'transmit_speed',
  'total_received',
  'total_transmitted',
  'load_one',
  'load_five',
  'load_fifteen',
  'uptime',
  'boot_time',
  'process_count',
  'tcp_connections',
  'udp_connections',
]
const META_KEYS = EDITABLE_META_KEYS
const DYN_INTERVAL_MS = 2000
const LATENCY_INTERVAL_MS = 30_000
const LATENCY_QUERY_TIMEOUT = 10_000
// 节点列表是整页的入口，拿不到就什么都拉不了、页面一直停在「暂无节点」。
// 首连抖动、后端正忙都会让它超时，按退避重试几次再报错
const LIST_RETRY_DELAYS_MS = [2000, 5000, 10_000]
const HISTORY_LIMIT = 60
const TRAFFIC_CYCLE_KEY_PREFIX = 'metadata_traffic_cycle:'
// dayUtc8 固定 UTC+8；month 仍沿用主控原口径，二者都由 Worker 写入。
const TRAFFIC_WINDOW_KEY = 'metadata_traffic_window'
// 与旧 UTC/主控日历史隔离；慢轮询之外，发现新日桶会立即补读。
const TRAFFIC_DAILY_KEY = 'metadata_traffic_daily_utc8'
const DAILY_HISTORY_INTERVAL_MS = 15 * 60_000
// 切回前台时，距上次读取超过这个时长才补读
const DAILY_HISTORY_STALE_MS = 5 * 60_000

interface MonthlyTrafficRecord {
  cycleId: string
  received: number
  transmitted: number
  lastReceived?: number
  lastTransmitted?: number
  startedAt: number
  updatedAt: number
}

function emptyMeta(): NodeMeta {
  return {
    name: '',
    region: '',
    tags: [],
    hidden: false,
    virtualization: '',
    lat: null,
    lng: null,
    order: 0,
    price: 0,
    priceUnit: '$',
    priceCycle: 30,
    expireTime: '',
    trafficResetDay: 1,
    trafficBillingMode: 'dual',
  }
}

function blankAgent(uuid: string, source: string): Agent {
  return { uuid, source, meta: emptyMeta(), static: {} }
}

function monthlyTrafficMapKey(source: string, uuid: string) {
  return `${source}:${uuid}`
}

function trafficCycleKvKey(cycleId: string) {
  return `${TRAFFIC_CYCLE_KEY_PREFIX}${cycleId}`
}

function toTrafficRecord(value: Partial<MonthlyTrafficRecord>, cycleId: string): MonthlyTrafficRecord {
  return {
    cycleId,
    received: Number(value.received) || 0,
    transmitted: Number(value.transmitted) || 0,
    lastReceived: Number.isFinite(value.lastReceived) ? Number(value.lastReceived) : undefined,
    lastTransmitted: Number.isFinite(value.lastTransmitted) ? Number(value.lastTransmitted) : undefined,
    startedAt: Number(value.startedAt) || Date.now(),
    updatedAt: Number(value.updatedAt) || 0,
  }
}

function parseMonthlyTrafficRecord(raw: unknown, cycleId: string): MonthlyTrafficRecord | null {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!value || typeof value !== 'object') return null
    const record = value as Partial<MonthlyTrafficRecord>
    if (record.cycleId !== cycleId) return null
    return toTrafficRecord(record, cycleId)
  } catch {
    return null
  }
}

/**
 * 自然月窗口继续采用主控写下的 id，不受固定 UTC+8 日统计影响。
 */
function parseTrafficWindow(raw: unknown): MonthlyTraffic | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const window = raw as Partial<MonthlyTrafficRecord> & { id?: unknown }
  const id = typeof window.id === 'string' ? window.id : ''
  if (!id) return undefined
  return toMonthlyTraffic(toTrafficRecord(window, id))
}

/**
 * metadata_traffic_window：只消费新 dayUtc8 和原 month，不回退旧 day。
 * 靠结构识别，不依赖后端回显 KV key。
 */
function parseTrafficWindows(raw: unknown): { day?: MonthlyTraffic; month?: MonthlyTraffic } {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!value || typeof value !== 'object') return {}
    const record = value as { month?: unknown }
    return { day: parseDailyWindow(value), month: parseTrafficWindow(record.month) }
  } catch {
    return {}
  }
}

function mergeTraffic(
  setter: Dispatch<SetStateAction<Map<string, MonthlyTraffic>>>,
  updates: Map<string, MonthlyTraffic>,
) {
  if (!updates.size) return
  setter(prev => {
    const next = new Map(prev)
    for (const [key, value] of updates) next.set(key, value)
    return next
  })
}

function validTotal(value?: number | null) {
  return Number.isFinite(value) && value! >= 0 ? value! : undefined
}

function toMonthlyTraffic(record: MonthlyTrafficRecord): MonthlyTraffic {
  const received = validTotal(record.received) ?? 0
  const transmitted = validTotal(record.transmitted) ?? 0
  return {
    cycleId: record.cycleId,
    received,
    transmitted,
    lastReceived: record.lastReceived,
    lastTransmitted: record.lastTransmitted,
    total: received + transmitted,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
  }
}

function trafficDelta(current: number | undefined, previous: number | undefined) {
  if (current == null || previous == null) return 0
  // 计数器回退（重启/网卡重置）：丢弃这段间隙，避免把重启前后的用量叠加虚高。
  return current >= previous ? current - previous : 0
}

function previewMonthlyTraffic(record: MonthlyTraffic, row: DynamicSummary | null): MonthlyTraffic {
  if (!row) return record

  const currentReceived = validTotal(row.total_received)
  const currentTransmitted = validTotal(row.total_transmitted)
  const received = record.received + trafficDelta(currentReceived, record.lastReceived)
  const transmitted = record.transmitted + trafficDelta(currentTransmitted, record.lastTransmitted)

  return {
    ...record,
    received,
    transmitted,
    total: received + transmitted,
  }
}

function sampleFrom(row: DynamicSummary): HistorySample {
  const memTotal = row.total_memory || 0
  const diskTotal = row.total_space || 0
  return {
    t: row.timestamp,
    cpu: row.cpu_usage ?? null,
    mem: memTotal && row.used_memory != null ? (row.used_memory / memTotal) * 100 : null,
    disk:
      diskTotal && row.available_space != null
        ? ((diskTotal - row.available_space) / diskTotal) * 100
        : null,
    netIn: row.receive_speed ?? 0,
    netOut: row.transmit_speed ?? 0,
  }
}

export function useNodes(config: SiteConfig | null) {
  const [agents, setAgents] = useState<Map<string, Agent>>(new Map())
  const [live, setLive] = useState<Map<string, DynamicSummary>>(new Map())
  const [history, setHistory] = useState<Map<string, HistorySample[]>>(new Map())
  const [errors, setErrors] = useState<BackendError[]>([])
  const [loading, setLoading] = useState(true)
  // 元数据(节点名/地区/标签)是否已到齐。uuid 列表先到、元数据后到，
  // 期间 displayName() 只能显示 uuid 前 8 位；用它驱动骨架屏遮住这段闪烁。
  const [metaHydrated, setMetaHydrated] = useState(false)
  const [tick, setTick] = useState(0)
  const [pool, setPool] = useState<BackendPool | null>(null)
  const [latencySummaries, setLatencySummaries] = useState<Map<string, LatencySummaryKv>>(new Map())
  const [legacyLatencyTracks, setLegacyLatencyTracks] = useState<Map<string, LatencyTracks>>(new Map())
  const [monthlyTraffic, setMonthlyTraffic] = useState<Map<string, MonthlyTraffic>>(new Map())
  const [dailyTraffic, setDailyTraffic] = useState<Map<string, MonthlyTraffic>>(new Map())
  const [calendarMonthTraffic, setCalendarMonthTraffic] = useState<Map<string, MonthlyTraffic>>(new Map())
  const [dailyHistory, setDailyHistory] = useState<Map<string, DailyTrafficDay[]>>(new Map())

  const agentsRef = useRef(agents)
  useEffect(() => { agentsRef.current = agents }, [agents])
  const poolRef = useRef<BackendPool | null>(null)
  useEffect(() => { poolRef.current = pool }, [pool])

  useEffect(() => {
    setErrors([])
    setMetaHydrated(false)
    // 新配置使用新一代日缓存，不与上一 effect 的响应或版本基线混合。
    setDailyTraffic(new Map())
    setDailyHistory(new Map())
    setLatencySummaries(new Map())
    setLegacyLatencyTracks(new Map())
    // config.json 还没到：保持 loading。
    // 否则这里会把 loading 置为 false 且再不置回，导致 config 到达后
    // hasNodes 仍为 false、loading 已 false —— 页面闪现一下"暂无节点"，
    // 首屏骨架屏也因此永远不显示。
    if (!config) return
    if (!config.site_tokens?.length) {
      setLoading(false)
      setMetaHydrated(true)
      return
    }
    setLoading(true)
    const pool = new BackendPool(config.site_tokens)
    setPool(pool)
    const sourceUuids = new Map<string, string[]>()
    let disposed = false
    const loadMonthlyTraffic = async (
      entry: { name: string; client: BackendPool['entries'][number]['client'] },
      rows: DynamicSummary[],
    ) => {
      const now = new Date()
      const cycleByUuid = new Map<string, string>()
      const items: { namespace: string; key: string }[] = []
      for (const row of rows) {
        if (!row.uuid) continue
        const resetDay = agentsRef.current.get(row.uuid)?.meta?.trafficResetDay ?? 1
        const cycleId = currentCycleId(resetDay, now)
        cycleByUuid.set(row.uuid, cycleId)
        items.push({ namespace: row.uuid, key: trafficCycleKvKey(cycleId) })
        items.push({ namespace: row.uuid, key: TRAFFIC_WINDOW_KEY })
      }
      if (!items.length) return

      const records = await kvGetMulti(entry.client, items).catch(() => [])
      const cycleUpdates = new Map<string, MonthlyTraffic>()
      const dayUpdates = new Map<string, MonthlyTraffic>()
      const monthUpdates = new Map<string, MonthlyTraffic>()
      for (const row of records) {
        const mapKey = monthlyTrafficMapKey(entry.name, row.namespace)
        // 先按窗口结构试：命中就是 metadata_traffic_window，不必依赖后端回显 key
        const windows = parseTrafficWindows(row.value)
        if (windows.day || windows.month) {
          if (windows.day) dayUpdates.set(mapKey, windows.day)
          if (windows.month) monthUpdates.set(mapKey, windows.month)
          continue
        }
        const cycleId = cycleByUuid.get(row.namespace)
        if (!cycleId) continue
        const record = parseMonthlyTrafficRecord(row.value, cycleId)
        if (!record) continue
        cycleUpdates.set(mapKey, toMonthlyTraffic(record))
      }

      mergeTraffic(setMonthlyTraffic, cycleUpdates)
      mergeTraffic(setCalendarMonthTraffic, monthUpdates)
      dailyReceiver.accept(dayUpdates).catch(() => {})
    }

    let dailyLoadedAt = 0
    const loadDailyHistory = async () => {
      if (disposed) return
      const results = await Promise.allSettled(
        pool.entries.map(async entry => {
          const uuids = sourceUuids.get(entry.name) || []
          if (!uuids.length) return
          const rows = await kvGetMulti(entry.client, uuids.map(u => ({ namespace: u, key: TRAFFIC_DAILY_KEY })))
          const updates = new Map<string, DailyTrafficDay[]>()
          for (const row of rows || []) {
            const days = parseDailyHistory(row?.value)
            if (days) updates.set(monthlyTrafficMapKey(entry.name, row.namespace), days)
          }
          if (!disposed && updates.size) setDailyHistory(prev => disposed ? prev : new Map([...prev, ...updates]))
        }),
      )
      // 所有主控都结束后才放开 inflight；任一失败都保留下次 observe 的重试能力。
      const failed = results.find(result => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
      dailyLoadedAt = Date.now()
    }
    const dailyRefresh = createDailyHistoryRefresh(loadDailyHistory)
    const dailyReceiver = createDailyTrafficReceiver(setDailyTraffic, (key, id) =>
      document.hidden ? Promise.resolve() : dailyRefresh.observe(key, id),
    )
    const refreshDailyHistory = () => {
      // 不让跳过的后台读取被协调器误记为成功。
      if (!document.hidden && !disposed) dailyRefresh.refresh().catch(() => {})
    }

    const listUuidsWithRetry = async (client: BackendPool['entries'][number]['client']) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await listAgentUuids(client)
        } catch (e) {
          const delay = LIST_RETRY_DELAYS_MS[attempt]
          if (delay == null || disposed) throw e
          await new Promise(resolve => setTimeout(resolve, delay))
        }
      }
    }

    const bootstrap = async () => {
      const agentsRes = await pool.fanout(listUuidsWithRetry)
      setErrors(prev => [...prev, ...agentsRes.errors])

      const seed = new Map<string, Agent>()
      for (const { source, rows } of agentsRes.ok) {
        const uuids = rows ?? []
        sourceUuids.set(source, uuids)
        for (const uuid of uuids) seed.set(uuid, blankAgent(uuid, source))
      }
      setAgents(seed)

      // 每日流量历史：与元数据并行，不阻塞 loading
      if (!disposed) {
        refreshDailyHistory()
        dailyTimer = setInterval(refreshDailyHistory, DAILY_HISTORY_INTERVAL_MS)
      }

      // 并行获取元数据/静态数据、动态数据、延迟数据
      const metaStaticTask = Promise.all(
        pool.entries.map(async entry => {
          const uuids = sourceUuids.get(entry.name) || []
          if (!uuids.length) return

          const kvItems = uuids.flatMap(u => META_KEYS.map(k => ({ namespace: u, key: k })))
          const [meta, stat] = await Promise.allSettled([
            kvGetMulti(entry.client, kvItems),
            staticDataMulti(entry.client, uuids, STATIC_FIELDS),
          ])

          let metaRows: { namespace: string; key: string; value: unknown }[] = []
          if (meta.status === 'fulfilled' && meta.value) {
            metaRows = meta.value
          } else {
            // 批量请求失败，降级为逐个 key 请求
            const fallback = await Promise.allSettled(
              META_KEYS.map(key =>
                kvGetMulti(
                  entry.client,
                  uuids.map(u => ({ namespace: u, key })),
                ),
              ),
            )
            for (const result of fallback) {
              if (result.status === 'fulfilled' && result.value) {
                metaRows.push(...result.value)
              }
            }
          }

          setAgents(prev => {
            const next = new Map(prev)
            const grouped = new Map<string, Record<string, unknown>>()
            for (const row of metaRows) {
              if (!row || row.value == null) continue
              let bucket = grouped.get(row.namespace)
              if (!bucket) grouped.set(row.namespace, (bucket = {}))
              bucket[row.key] = row.value
            }
            for (const uuid of uuids) {
              const cur = next.get(uuid) ?? blankAgent(uuid, entry.name)
              next.set(uuid, { ...cur, meta: parseMeta(grouped.get(uuid) ?? {}) })
            }
            if (stat.status === 'fulfilled' && stat.value) {
              for (const row of stat.value) {
                if (!row.uuid) continue
                const cur = next.get(row.uuid) ?? blankAgent(row.uuid, entry.name)
                next.set(row.uuid, { ...cur, static: row })
              }
            }
            return next
          })
        }),
      ).finally(() => setMetaHydrated(true))

      // 动态数据首次加载——它决定何时解除 loading
      const dynamicFirstLoad = tickDynamic().then(() => setLoading(false))

      // 延迟数据首次加载——不阻塞 loading，并行跑
      tickLatency().catch(() => {})
      latTimer = setInterval(tickLatency, LATENCY_INTERVAL_MS)

      await Promise.all([metaStaticTask, dynamicFirstLoad])
    }

    const tickDynamic = async () => {
      const updates: DynamicSummary[] = []
      await Promise.allSettled(
        pool.entries.map(async entry => {
          const uuids = sourceUuids.get(entry.name) || []
          if (!uuids.length) return
          try {
            const rows = await dynamicSummaryMulti(entry.client, uuids, DYNAMIC_FIELDS)
            for (const row of rows || []) updates.push(row)
            loadMonthlyTraffic(entry, rows || []).catch(() => {})
          } catch {}
        }),
      )
      if (!updates.length) return

      setLive(prev => {
        const next = new Map(prev)
        for (const row of updates) next.set(row.uuid, row)
        return next
      })
      setHistory(prev => {
        const next = new Map(prev)
        for (const row of updates) {
          const arr = next.get(row.uuid) || []
          const sample = sampleFrom(row)
          const dedup = arr.length && arr[arr.length - 1].t === sample.t ? arr : arr.concat(sample)
          next.set(row.uuid, dedup.slice(-HISTORY_LIMIT))
        }
        return next
      })
    }

    // 每个主控源独立维护一份 KV 优先 + legacy 增量回退拉取器
    const latencyPollers = new Map<string, ReturnType<typeof createLatencyPoller>>()
    for (const entry of pool.entries) {
      latencyPollers.set(
        entry.name,
        createLatencyPoller({
          kvGet: items => kvGetMulti(entry.client, items),
          taskQuery: conditions => taskQuery(entry.client, conditions, LATENCY_QUERY_TIMEOUT),
        }),
      )
    }
    let latencyBusy = false

    const tickLatency = async () => {
      // 后台标签页不刷，切回前台由 onVisible 补一轮；上一轮没跑完也不叠加，免得把慢后端越压越死
      if (!pool || document.hidden || latencyBusy) return
      latencyBusy = true
      const now = Date.now()
      const kvUpdates = new Map<string, LatencySummaryKv>()
      const legacyUpdates = new Map<string, LatencyTracks>()

      try {
        await Promise.allSettled(
          pool.entries.map(async entry => {
            const uuids = sourceUuids.get(entry.name) || []
            if (!uuids.length) return
            const poller = latencyPollers.get(entry.name)
            if (!poller) return
            const res = await poller.pollSource({
              source: entry.name,
              uuids,
              now,
              getRegion: uuid => agentsRef.current.get(uuid)?.meta?.region,
            })
            if (res.skipped) return
            for (const [u, s] of res.kvUpdates) kvUpdates.set(u, s)
            for (const [u, t] of res.legacyUpdates) legacyUpdates.set(u, t)
          }),
        )
      } finally {
        latencyBusy = false
      }

      if (!disposed && kvUpdates.size > 0) {
        setLatencySummaries(prev => new Map([...prev, ...kvUpdates]))
      }
      if (!disposed && legacyUpdates.size > 0) {
        setLegacyLatencyTracks(prev => new Map([...prev, ...legacyUpdates]))
      }
    }

    let latTimer: ReturnType<typeof setInterval> | null = null
    let dailyTimer: ReturnType<typeof setInterval> | null = null

    bootstrap()
      .catch((e: unknown) => {
        setErrors(prev => [...prev, { source: '*', error: e }])
        setLoading(false)
        // 失败时也要放行，否则骨架屏会一直转
        setMetaHydrated(true)
      })

    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      tickDynamic()
      tickLatency().catch(() => {})
      if (Date.now() - dailyLoadedAt > DAILY_HISTORY_STALE_MS) refreshDailyHistory()
    }
    document.addEventListener('visibilitychange', onVisible)

    const dynTimer = setInterval(tickDynamic, DYN_INTERVAL_MS)
    const clockTimer = setInterval(() => setTick(t => t + 1), 5000)

    return () => {
      disposed = true
      dailyReceiver.dispose()
      clearInterval(dynTimer)
      clearInterval(clockTimer)
      if (latTimer) clearInterval(latTimer)
      if (dailyTimer) clearInterval(dailyTimer)
      document.removeEventListener('visibilitychange', onVisible)
      setPool(null)
      pool.close()
    }
  }, [config])

  const nodes = useMemo(() => {
    const now = Date.now()
    const dailyNow = new Date(now)
    const out = new Map<string, Node>()
    for (const [uuid, a] of agents) {
      const dyn = live.get(uuid) || null
      const mapKey = monthlyTrafficMapKey(a.source, uuid)
      const traffic = monthlyTraffic.get(mapKey)
      const trafficLimit = a.meta?.trafficLimit
      const trafficBillingMode = a.meta?.trafficBillingMode ?? 'dual'
      const trafficPreview = traffic ? previewMonthlyTraffic(traffic, dyn) : undefined
      // 计费口径用量：单向计费取上/下行较大者，双向计费为合计；percent 与 limit 的对比都用它
      const billed = trafficPreview
        ? billedTraffic(trafficPreview.received, trafficPreview.transmitted, trafficBillingMode)
        : undefined
      const nodeMonthlyTraffic = trafficPreview
        ? {
            ...trafficPreview,
            limit: trafficLimit,
            billed,
            percent:
              trafficLimit && trafficLimit > 0 && billed != null
                ? (billed / trafficLimit) * 100
                : undefined,
          }
        : undefined
      // 日窗口先检查 UTC+8 今天再预览；5 秒时钟即使未收到新桶也会清掉过期日。自然月不变。
      const dayRecord = dailyTraffic.get(mapKey)
      const monthRecord = calendarMonthTraffic.get(mapKey)
      out.set(uuid, {
        ...a,
        dynamic: dyn,
        history: history.get(uuid) || [],
        online: isOnline(dyn?.timestamp, now),
        monthlyTraffic: nodeMonthlyTraffic,
        dailyTraffic: previewDailyTraffic(dayRecord, dyn, dailyNow),
        calendarMonthTraffic: monthRecord ? previewMonthlyTraffic(monthRecord, dyn) : undefined,
        dailyHistory: dailyHistory.get(mapKey),
      })
    }
    return out
  }, [agents, live, history, monthlyTraffic, dailyTraffic, calendarMonthTraffic, dailyHistory, tick])

  /** 编辑器保存后单点刷新目标节点的 15 项业务 metadata，并在重置日变更时同步重刷周期流量 */
  const refreshNodeMeta = useCallback(async (source: string, uuid: string) => {
    const activePool = poolRef.current
    const entry = activePool?.entries.find(e => e.name === source)
    if (!entry) return

    let rows: { namespace: string; key: string; value: unknown }[] = []
    try {
      rows = (await kvGetMulti(entry.client, META_KEYS.map(key => ({ namespace: uuid, key })))) ?? []
    } catch {
      const fallback = await Promise.allSettled(
        META_KEYS.map(key => kvGetMulti(entry.client, [{ namespace: uuid, key }])),
      )
      for (const r of fallback) {
        if (r.status === 'fulfilled' && r.value) rows.push(...r.value)
      }
    }

    const bucket: Record<string, unknown> = {}
    for (const row of rows) {
      if (!row || row.value == null) continue
      bucket[row.key] = row.value
    }
    const prevResetDay = agentsRef.current.get(uuid)?.meta?.trafficResetDay ?? 1
    const nextMeta = parseMeta(bucket)

    setAgents(prev => {
      const cur = prev.get(uuid) ?? blankAgent(uuid, source)
      const next = new Map(prev)
      next.set(uuid, { ...cur, meta: nextMeta })
      return next
    })

    if (nextMeta.trafficResetDay !== prevResetDay) {
      const cycleId = currentCycleId(nextMeta.trafficResetDay, new Date())
      const mapKey = monthlyTrafficMapKey(source, uuid)
      try {
        const res = await kvGetMulti(entry.client, [{ namespace: uuid, key: trafficCycleKvKey(cycleId) }])
        const record = res?.[0] ? parseMonthlyTrafficRecord(res[0].value, cycleId) : null
        setMonthlyTraffic(prev => {
          const next = new Map(prev)
          if (record) next.set(mapKey, toMonthlyTraffic(record))
          else next.delete(mapKey)
          return next
        })
      } catch { /* 下一次 2 秒动态轮询会自动补拉 */ }
    }
  }, [])

  // 仅在节点在线状态实际翻转时才换新引用，避免 2 秒动态刷新击穿 NodeCard 的 memo
  const onlineCacheRef = useRef<Map<string, boolean>>(new Map())
  const onlineByUuid = useMemo(() => {
    const prev = onlineCacheRef.current
    let changed = prev.size !== nodes.size
    if (!changed) {
      for (const [uuid, n] of nodes) {
        if (prev.get(uuid) !== n.online) {
          changed = true
          break
        }
      }
    }
    if (!changed) return prev
    const next = new Map<string, boolean>()
    for (const [uuid, n] of nodes) next.set(uuid, n.online)
    onlineCacheRef.current = next
    return next
  }, [nodes])

  const hourSlot = useMemo(() => Math.floor(Date.now() / 3_600_000), [tick])

  const latencyBundles = useMemo(() => {
    const now = hourSlot * 3_600_000
    const out = new Map<string, NodeLatencyBundle>()
    for (const [uuid, agent] of agents) {
      const online = onlineByUuid.get(uuid) ?? false
      const summary = latencySummaries.get(uuid)
      if (summary) {
        const dims = hydrateSummaryTracks(summary, agent.meta?.region, now)
        out.set(uuid, {
          dims,
          diagnosis: diagnoseNetwork(dims, online),
          source: 'kv',
          updatedAt: summary.updatedAt,
        })
        continue
      }
      const legacy = legacyLatencyTracks.get(uuid)
      if (legacy) {
        out.set(uuid, {
          dims: hasTracksData(legacy) ? { v4_icmp: legacy } : {},
          diagnosis: EMPTY_DIAGNOSIS,
          source: 'legacy',
        })
      }
    }
    return out
  }, [agents, onlineByUuid, latencySummaries, legacyLatencyTracks, hourSlot])

  const latencyTracks = useMemo(() => {
    const out = new Map<string, LatencyTracks>()
    for (const [uuid, bundle] of latencyBundles) {
      const tracks = bundle.dims.v4_tcp ?? bundle.dims.v4_icmp ?? bundle.dims.v6_tcp
      if (tracks) out.set(uuid, tracks)
    }
    return out
  }, [latencyBundles])

  return { nodes, errors, loading, pool, latencyTracks, latencyBundles, metaHydrated, refreshNodeMeta }
}
