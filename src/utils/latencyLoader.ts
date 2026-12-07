import { buildLatencyTracks, type LatencyTracks } from './latency'
import { mergeLatencyRows, nextFetchWindow, type LatencyBuffer } from './latencyBuffer'
import {
  LATENCY_SUMMARY_KV_KEY,
  parseLatencySummaryKv,
  type LatencySummaryKv,
} from './latencySummary'
import type { LatencyType, TaskQueryCondition, TaskQueryResult } from '../types'

const LATENCY_WINDOW_MS = 24 * 60 * 60 * 1000
const KV_POLL_MIN_INTERVAL_MS = 60_000
const LEGACY_BATCH_SIZE = 20

export interface LatencyPollerDeps {
  kvGet: (
    items: { namespace: string; key: string }[],
  ) => Promise<{ namespace: string; key: string; value: unknown }[]>
  taskQuery: (conditions: TaskQueryCondition[]) => Promise<TaskQueryResult[]>
}

export interface PollSourceInput {
  source: string
  uuids: string[]
  now: number
  getRegion: (uuid: string) => string | undefined
  /** 切回前台等场景强制刷新 KV */
  force?: boolean
}

export interface PollSourceResult {
  mode: 'kv' | 'legacy'
  skipped: boolean
  kvUpdates: Map<string, LatencySummaryKv>
  legacyUpdates: Map<string, LatencyTracks>
}

/**
 * 首屏/轮询延迟拉取器：
 * 1. 先批量读 1 次 metadata_latency_24h KV（~60–88 KB/全量节点）；
 * 2. 命中后锁定该主控为 KV 模式（60s 刷新一次），彻底跳过重型 task_query；
 * 3. 若某主控尚未部署预聚合 Worker（返回 0 条有效 KV），自动回退到原有 ping 增量查询；
 * 4. 已进入 KV 模式的主控偶发网络错误时不回退狂扫 task_query。
 */
export function createLatencyPoller(deps: LatencyPollerDeps) {
  const kvModeSources = new Set<string>()
  const lastKvPollAt = new Map<string, number>()
  const legacyBufs = new Map<string, LatencyBuffer>()

  async function pollSource(input: PollSourceInput): Promise<PollSourceResult> {
    const { source, uuids, now, getRegion, force = false } = input
    const kvUpdates = new Map<string, LatencySummaryKv>()
    const legacyUpdates = new Map<string, LatencyTracks>()

    if (!uuids.length) {
      return { mode: kvModeSources.has(source) ? 'kv' : 'legacy', skipped: true, kvUpdates, legacyUpdates }
    }

    const inKvMode = kvModeSources.has(source)
    const lastAt = lastKvPollAt.get(source) ?? 0
    if (inKvMode && !force && now - lastAt < KV_POLL_MIN_INTERVAL_MS) {
      return { mode: 'kv', skipped: true, kvUpdates, legacyUpdates }
    }

    let kvFailed = false
    try {
      const rows = await deps.kvGet(
        uuids.map(uuid => ({ namespace: uuid, key: LATENCY_SUMMARY_KV_KEY })),
      )
      for (const row of rows || []) {
        if (!row?.namespace) continue
        const parsed = parseLatencySummaryKv(row.value)
        if (parsed) kvUpdates.set(row.namespace, parsed)
      }
    } catch {
      kvFailed = true
    }

    if (kvUpdates.size > 0) {
      kvModeSources.add(source)
      lastKvPollAt.set(source, now)
      return { mode: 'kv', skipped: false, kvUpdates, legacyUpdates }
    }

    if (inKvMode) {
      // 曾确认过 KV 模式：临时网络报错或短暂空读不降级回退重型 task_query
      if (!kvFailed) lastKvPollAt.set(source, now)
      return { mode: 'kv', skipped: false, kvUpdates, legacyUpdates }
    }

    // 主控尚未部署 Worker：回退到原有 ping 增量查询
    for (let i = 0; i < uuids.length; i += LEGACY_BATCH_SIZE) {
      const batch = uuids.slice(i, i + LEGACY_BATCH_SIZE)
      const results = await Promise.allSettled(
        batch.map(async uuid => {
          const buf = legacyBufs.get(uuid)
          const rows = await deps.taskQuery([
            { uuid },
            { timestamp_from_to: nextFetchWindow(buf, now, LATENCY_WINDOW_MS) },
            { type: 'ping' },
            { limit: 6000 },
          ])
          const next = mergeLatencyRows(buf, rows, now, LATENCY_WINDOW_MS)
          legacyBufs.set(uuid, next)
          const tracks = buildLatencyTracks(next.rows, getRegion(uuid), 24, 3_600_000, now)
          return { uuid, tracks, hasData: next.rows.length > 0 }
        }),
      )
      for (const r of results) {
        if (r.status === 'fulfilled') {
          legacyUpdates.set(r.value.uuid, r.value.hasData ? r.value.tracks : {})
        }
      }
    }

    return { mode: 'legacy', skipped: false, kvUpdates, legacyUpdates }
  }

  return { pollSource }
}

export interface LazyNodeLatencyInput {
  uuid: string
  now: number
  windowMs: number
  pingEnabled: boolean
  tcpEnabled: boolean
  pingBuf?: LatencyBuffer
  tcpBuf?: LatencyBuffer
  query: (window: [number, number], type: LatencyType) => Promise<TaskQueryResult[]>
}

export interface LazyNodeLatencyResult {
  pingBuf?: LatencyBuffer
  tcpBuf?: LatencyBuffer
  pingFetched: boolean
  tcpFetched: boolean
}

export async function fetchLazyNodeLatency(
  input: LazyNodeLatencyInput,
): Promise<LazyNodeLatencyResult> {
  const { now, windowMs, pingEnabled, tcpEnabled, query } = input
  let { pingBuf, tcpBuf } = input
  let pingFetched = false
  let tcpFetched = false

  if (!pingEnabled && !tcpEnabled) {
    return { pingBuf, tcpBuf, pingFetched, tcpFetched }
  }

  const [pingResult, tcpResult] = await Promise.allSettled([
    pingEnabled
      ? query(nextFetchWindow(pingBuf, now, windowMs), 'ping')
      : Promise.resolve<TaskQueryResult[] | null>(null),
    tcpEnabled
      ? query(nextFetchWindow(tcpBuf, now, windowMs), 'tcp_ping')
      : Promise.resolve<TaskQueryResult[] | null>(null),
  ])

  if (pingEnabled && pingResult.status === 'fulfilled' && pingResult.value) {
    pingBuf = mergeLatencyRows(pingBuf, pingResult.value, now, windowMs)
    pingFetched = true
  }
  if (tcpEnabled && tcpResult.status === 'fulfilled' && tcpResult.value) {
    tcpBuf = mergeLatencyRows(tcpBuf, tcpResult.value, now, windowMs, true)
    tcpFetched = true
  }

  return { pingBuf, tcpBuf, pingFetched, tcpFetched }
}
