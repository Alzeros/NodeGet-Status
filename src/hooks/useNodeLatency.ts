import { useEffect, useRef, useState } from 'react'
import { taskQuery } from '../api/methods'
import type { BackendPool } from '../api/pool'
import type { TaskQueryResult } from '../types'
import { normalizeTs } from '../utils/latency'
import type { LatencyBuffer } from '../utils/latencyBuffer'
import { fetchLazyNodeLatency } from '../utils/latencyLoader'

export type LatencyTimeRange = '1h' | '6h' | '24h'

export interface UseNodeLatencyOptions {
  pingEnabled?: boolean
  tcpEnabled?: boolean
}

const TIME_RANGES = {
  '1h': { windowMs: 60 * 60 * 1000, refreshMs: 10_000 },
  '6h': { windowMs: 6 * 60 * 60 * 1000, refreshMs: 30_000 },
  '24h': { windowMs: 24 * 60 * 60 * 1000, refreshMs: 60_000 },
}

const QUERY_TIMEOUT_MS = 20_000
// 单次查询后端返回上限（实测打满 1000 即被截断）
const PAGE_MAX_ROWS = 1000
// 一轮查询最多翻多少页，防止后端异常时烧资源
const MAX_PAGES = 20

function clean(rows: TaskQueryResult[] | undefined): TaskQueryResult[] {
  return (rows ?? [])
    .filter(r => r.cron_source && r.cron_source !== '未知')
    .sort((a, b) => normalizeTs(a.timestamp) - normalizeTs(b.timestamp))
}

// 按窗口 [from, to] 拉数据；如果某次返回打满 PAGE_MAX_ROWS，
// 说明被后端上限截断，翻页继续直到窗口覆盖完整或翻页上限。
// 用 maxTs + task_id 去重，避免同毫秒多条记录在页边界被漏掉。
async function queryFull(
  entry: BackendPool['entries'][number],
  uuid: string,
  window: [number, number],
  type: 'ping' | 'tcp_ping',
  isCancelled: () => boolean,
): Promise<TaskQueryResult[]> {
  const byId = new Map<number, TaskQueryResult>()
  let cursorFrom = window[0]
  for (let page = 0; page < MAX_PAGES; page++) {
    if (isCancelled()) break
    const rows = await taskQuery(
      entry.client,
      [{ uuid }, { timestamp_from_to: [cursorFrom, window[1]] }, { type }],
      QUERY_TIMEOUT_MS,
    )
    if (isCancelled()) break
    if (rows.length === 0) break

    let added = 0
    let maxTs = cursorFrom
    for (const r of rows) {
      const ts = normalizeTs(r.timestamp)
      if (ts > maxTs) maxTs = ts
      if (!byId.has(r.task_id)) {
        byId.set(r.task_id, r)
        added++
      }
    }

    if (rows.length < PAGE_MAX_ROWS) break
    if (added === 0 || maxTs <= cursorFrom) break
    cursorFrom = maxTs
  }
  return [...byId.values()]
}

export function useNodeLatency(
  pool: BackendPool | null,
  source: string | null,
  uuid: string | null,
  timeRange: LatencyTimeRange = '1h',
  options: UseNodeLatencyOptions = {},
) {
  const { pingEnabled = true, tcpEnabled = true } = options
  const [pingData, setPingData] = useState<TaskQueryResult[]>([])
  const [tcpData, setTcpData] = useState<TaskQueryResult[]>([])
  const [pingLoading, setPingLoading] = useState(false)
  const [tcpLoading, setTcpLoading] = useState(false)
  const [initialized, setInitialized] = useState(false)

  // 同节点同时间窗折叠再展开时复用增量缓存，避免整窗重拉
  const scopeKey = `${source ?? ''}|${uuid ?? ''}|${timeRange}`
  const scopeRef = useRef(scopeKey)
  const pingBufRef = useRef<LatencyBuffer | undefined>(undefined)
  const tcpBufRef = useRef<LatencyBuffer | undefined>(undefined)

  useEffect(() => {
    if (scopeRef.current !== scopeKey) {
      scopeRef.current = scopeKey
      pingBufRef.current = undefined
      tcpBufRef.current = undefined
      setPingData([])
      setTcpData([])
      setInitialized(false)
    }
  }, [scopeKey])

  useEffect(() => {
    if (!pool || !source || !uuid || (!pingEnabled && !tcpEnabled)) {
      setPingLoading(false)
      setTcpLoading(false)
      return
    }
    const entry = pool.entries.find(e => e.name === source)
    if (!entry) return

    let cancelled = false
    const isCancelled = () => cancelled

    const { windowMs, refreshMs } = TIME_RANGES[timeRange]
    let busy = false

    const fetchOnce = async () => {
      if (document.hidden || busy) return
      busy = true
      const now = Date.now()
      if (pingEnabled) setPingLoading(true)
      if (tcpEnabled) setTcpLoading(true)

      const res = await fetchLazyNodeLatency({
        uuid,
        now,
        windowMs,
        pingEnabled,
        tcpEnabled,
        pingBuf: pingBufRef.current,
        tcpBuf: tcpBufRef.current,
        query: (win, type) => queryFull(entry, uuid, win, type, isCancelled),
      })
      busy = false

      if (cancelled) return
      if (res.pingFetched && res.pingBuf) {
        pingBufRef.current = res.pingBuf
        setPingData(clean(res.pingBuf.rows))
      }
      if (res.tcpFetched && res.tcpBuf) {
        tcpBufRef.current = res.tcpBuf
        setTcpData(clean(res.tcpBuf.rows))
      }
      setPingLoading(false)
      setTcpLoading(false)
      setInitialized(true)
    }

    const onVisible = () => {
      if (document.visibilityState === 'visible') fetchOnce()
    }
    document.addEventListener('visibilitychange', onVisible)

    fetchOnce()
    const timer = setInterval(fetchOnce, refreshMs)
    return () => {
      cancelled = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [pool, source, uuid, timeRange, pingEnabled, tcpEnabled])

  return {
    pingData,
    tcpData,
    loading: pingLoading || tcpLoading,
    pingLoading,
    tcpLoading,
    initialized,
  }
}
