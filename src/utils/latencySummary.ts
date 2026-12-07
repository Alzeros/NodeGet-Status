import {
  ISP_CONFIG,
  classifyTrackBlock,
  detectIpVersion,
  resolveRegionBaseline,
  type IspKey,
  type LatencyIpVersion,
  type LatencyTracks,
  type TrackBlock,
} from './latency'
import type { LatencyType, TaskQueryResult } from '../types'

export { detectIpVersion, type LatencyIpVersion }

export type LatencyDim = 'v4_tcp' | 'v4_icmp' | 'v6_tcp'
export type LatencyIpFilter = 'all' | 'v4' | 'v6'

export const LATENCY_DIMS: readonly LatencyDim[] = ['v4_icmp', 'v4_tcp', 'v6_tcp'] as const

export const LATENCY_DIM_META: Record<
  LatencyDim,
  { label: string; shortLabel: string; emptyHint: string }
> = {
  v4_tcp: {
    label: 'IPv4 TCP',
    shortLabel: 'v4 TCP',
    emptyHint: '此服务器未开启 IPv4 TCP 监控',
  },
  v4_icmp: {
    label: 'IPv4 ICMP',
    shortLabel: 'v4 ICMP',
    emptyHint: '此服务器未开启 IPv4 ICMP 监控',
  },
  v6_tcp: {
    label: 'IPv6 TCP',
    shortLabel: 'v6 TCP',
    emptyHint: '此服务器未开启 IPv6 TCP 监控',
  },
}

export const LATENCY_SUMMARY_KV_KEY = 'metadata_latency_24h'

export type CompactBucket = [avgMs: number | null, lossCount: number, totalCount: number] | null

export interface LatencySummaryKv {
  v: 1
  updatedAt: number
  stepMs: number
  endHour: number
  dims: Partial<Record<LatencyDim, Partial<Record<IspKey, CompactBucket[]>>>>
}

export type NetworkDiagnosisLevel = 'ok' | 'tcp_degraded' | 'tcp_blocked'

export interface NetworkDiagnosis {
  level: NetworkDiagnosisLevel
  v6Available: boolean
  label: string | null
  detail: string | null
  recentLoss: Partial<Record<LatencyDim, number>>
}

export interface NodeLatencyBundle {
  dims: Partial<Record<LatencyDim, LatencyTracks>>
  diagnosis: NetworkDiagnosis
  source: 'kv' | 'legacy'
  updatedAt?: number
}

const ISP_KEYS: readonly IspKey[] = ['cm', 'cu', 'ct']
const ISP_CN: Record<IspKey, string> = { cm: '移动', cu: '联通', ct: '电信' }
const BUCKET_COUNT = 24

export function detectTaskProtocol(
  row: Pick<TaskQueryResult, 'task_event_type' | 'task_event_result'>,
): LatencyType | null {
  const et = row.task_event_type
  if (et && typeof et === 'object') {
    if ('tcp_ping' in et) return 'tcp_ping'
    if ('ping' in et) return 'ping'
  }
  const er = row.task_event_result
  if (er && typeof er === 'object') {
    if ('tcp_ping' in er) return 'tcp_ping'
    if ('ping' in er) return 'ping'
  }
  return null
}

export function classifyLatencyDim(
  row: Pick<TaskQueryResult, 'cron_source' | 'task_event_type' | 'task_event_result'>,
): LatencyDim | null {
  const proto = detectTaskProtocol(row)
  if (!proto) return null
  const ipVer = detectIpVersion(row)
  if (proto === 'tcp_ping') return ipVer === 'v6' ? 'v6_tcp' : 'v4_tcp'
  if (proto === 'ping') return ipVer === 'v4' ? 'v4_icmp' : null
  return null
}

function sanitizeBucket(item: unknown): CompactBucket {
  if (item == null || !Array.isArray(item) || item.length < 3) return null
  const avgRaw = item[0]
  const loss = Number(item[1])
  const total = Number(item[2])
  if (!Number.isFinite(loss) || !Number.isFinite(total) || total <= 0 || loss < 0) return null
  const avg = avgRaw == null ? null : Number(avgRaw)
  if (avg !== null && (!Number.isFinite(avg) || avg < 0)) return null
  return [avg, Math.min(Math.trunc(loss), Math.trunc(total)), Math.trunc(total)]
}

export function parseLatencySummaryKv(raw: unknown): LatencySummaryKv | null {
  try {
    const val = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!val || typeof val !== 'object') return null
    const obj = val as Record<string, unknown>
    if (obj.v !== 1) return null
    const updatedAt = Number(obj.updatedAt)
    const stepMs = Number(obj.stepMs)
    const endHour = Number(obj.endHour)
    if (
      !Number.isFinite(updatedAt) ||
      !Number.isFinite(stepMs) ||
      stepMs <= 0 ||
      !Number.isFinite(endHour) ||
      !obj.dims ||
      typeof obj.dims !== 'object'
    ) {
      return null
    }

    const rawDims = obj.dims as Record<string, unknown>
    const dims: LatencySummaryKv['dims'] = {}
    for (const dim of LATENCY_DIMS) {
      const rawIsps = rawDims[dim]
      if (!rawIsps || typeof rawIsps !== 'object') continue
      const ispMap: Partial<Record<IspKey, CompactBucket[]>> = {}
      let hasAnyIsp = false
      for (const isp of ISP_KEYS) {
        const arr = (rawIsps as Record<string, unknown>)[isp]
        if (!Array.isArray(arr) || !arr.length) continue
        ispMap[isp] = arr.slice(-BUCKET_COUNT).map(sanitizeBucket)
        hasAnyIsp = true
      }
      if (hasAnyIsp) dims[dim] = ispMap
    }

    return { v: 1, updatedAt, stepMs, endHour, dims }
  } catch {
    return null
  }
}

export function hydrateSummaryTracks(
  summary: LatencySummaryKv,
  region: string | null | undefined,
  now = Date.now(),
): Partial<Record<LatencyDim, LatencyTracks>> {
  const baseline = resolveRegionBaseline(region)
  const stepMs = summary.stepMs
  const currentHour = Math.floor(now / stepMs) * stepMs
  // 若服务器时钟略快于浏览器，直接以 summary.endHour 对齐，不倒退
  const targetEndHour = Math.max(summary.endHour, currentHour)
  const shift = Math.max(0, Math.round((targetEndHour - summary.endHour) / stepMs))
  const result: Partial<Record<LatencyDim, LatencyTracks>> = {}

  for (const dim of LATENCY_DIMS) {
    const dimIsps = summary.dims[dim]
    if (!dimIsps) continue
    const tracks: LatencyTracks = {}
    let hasTrack = false

    for (const isp of ISP_KEYS) {
      const rawBuckets = dimIsps[isp]
      if (!rawBuckets || !rawBuckets.length) continue
      const padded: CompactBucket[] = Array.from({ length: BUCKET_COUNT }, (_, idx) => {
        const srcIdx = idx + shift - (BUCKET_COUNT - rawBuckets.length)
        return srcIdx >= 0 && srcIdx < rawBuckets.length ? rawBuckets[srcIdx] : null
      })

      const blocks: TrackBlock[] = padded.map((entry, idx) => {
        const t = targetEndHour - (BUCKET_COUNT - 1 - idx) * stepMs
        if (!entry) return classifyTrackBlock(t, null, 0, 0, baseline)
        return classifyTrackBlock(t, entry[0], entry[1], entry[2], baseline)
      })

      const cfg = ISP_CONFIG[isp]
      tracks[isp] = {
        isp,
        label: cfg.label,
        shortLabel: cfg.shortLabel,
        blocks,
      }
      hasTrack = true
    }

    if (hasTrack) result[dim] = tracks
  }

  return result
}

interface RecentDimStats {
  total: number
  loss: number
  lossRate: number
  healthyIspCount: number
  blockedIsps: IspKey[]
}

const MIN_SINGLE_BUCKET_SAMPLES = 5

function recentWindowForTrack(blocks: TrackBlock[]): { loss: number; total: number } {
  const recent = blocks.slice(-2)
  const latest = recent[recent.length - 1]
  const prev = recent.length >= 2 ? recent[recent.length - 2] : undefined

  const latestValid = latest && latest.status !== 'empty' && latest.total > 0
  const prevValid = prev && prev.status !== 'empty' && prev.total > 0

  if (latestValid) {
    if (latest.total >= MIN_SINGLE_BUCKET_SAMPLES || !prevValid) {
      return { loss: latest.lossCount, total: latest.total }
    }
    return { loss: latest.lossCount + prev.lossCount, total: latest.total + prev.total }
  }
  if (prevValid) {
    return { loss: prev.lossCount, total: prev.total }
  }
  return { loss: 0, total: 0 }
}

function summarizeRecentDim(tracks?: LatencyTracks): RecentDimStats | null {
  if (!tracks) return null
  let total = 0
  let loss = 0
  let healthyIspCount = 0
  const blockedIsps: IspKey[] = []

  for (const isp of ISP_KEYS) {
    const track = tracks[isp]
    if (!track) continue
    const w = recentWindowForTrack(track.blocks)
    if (w.total <= 0) continue
    total += w.total
    loss += w.loss
    const rate = w.loss / w.total
    if (rate < 0.1) healthyIspCount++
    if (w.total >= 3 && rate >= 0.8) blockedIsps.push(isp)
  }

  if (total <= 0) return null
  return { total, loss, lossRate: loss / total, healthyIspCount, blockedIsps }
}

export const EMPTY_DIAGNOSIS: NetworkDiagnosis = {
  level: 'ok',
  v6Available: false,
  label: null,
  detail: null,
  recentLoss: {},
}

export function diagnoseNetwork(
  dims: Partial<Record<LatencyDim, LatencyTracks>>,
  online: boolean,
): NetworkDiagnosis {
  if (!online) return EMPTY_DIAGNOSIS

  const icmp = summarizeRecentDim(dims.v4_icmp)
  const tcp = summarizeRecentDim(dims.v4_tcp)
  const v6 = summarizeRecentDim(dims.v6_tcp)

  const recentLoss: Partial<Record<LatencyDim, number>> = {}
  if (icmp) recentLoss.v4_icmp = icmp.lossRate
  if (tcp) recentLoss.v4_tcp = tcp.lossRate
  if (v6) recentLoss.v6_tcp = v6.lossRate

  if (!icmp || !tcp || icmp.total < 5 || tcp.total < 5) {
    return { level: 'ok', v6Available: false, label: null, detail: null, recentLoss }
  }

  const icmpPct = (icmp.lossRate * 100).toFixed(0)
  const tcpPct = (tcp.lossRate * 100).toFixed(0)
  const blockedNames = tcp.blockedIsps.map(k => ISP_CN[k]).join('/')

  const icmpHealthy = icmp.lossRate < 0.2 && icmp.healthyIspCount >= 1
  const tcpSevere = tcp.lossRate >= 0.8 || tcp.blockedIsps.length >= 2

  if (icmpHealthy && tcpSevere) {
    const v6Available = Boolean(v6 && v6.total >= 3 && v6.lossRate < 0.2)
    const detail = [
      `近期 IPv4 ICMP 正常 (丢包 ${icmpPct}%)，但 IPv4 TCP 丢包 ${tcpPct}%${blockedNames ? `（${blockedNames}）` : ''}，疑似端口或 TCP 被阻断`,
      v6Available ? '；IPv6 TCP 仍正常可达' : '',
    ].join('')
    return {
      level: 'tcp_blocked',
      v6Available,
      label: '疑似 TCP 阻断',
      detail,
      recentLoss,
    }
  }

  const tcpDegraded = icmp.lossRate < 0.1 && (tcp.lossRate >= 0.3 || tcp.blockedIsps.length >= 1)
  if (tcpDegraded) {
    const v6Available = Boolean(v6 && v6.total >= 3 && v6.lossRate < 0.2)
    const detail = [
      `近期 IPv4 ICMP 正常 (丢包 ${icmpPct}%)，但 IPv4 TCP 丢包 ${tcpPct}%${blockedNames ? `（${blockedNames}不可达）` : ''}`,
      v6Available ? '；IPv6 TCP 正常可达' : '',
    ].join('')
    return {
      level: 'tcp_degraded',
      v6Available,
      label: 'TCP 高丢包',
      detail,
      recentLoss,
    }
  }

  return { level: 'ok', v6Available: false, label: null, detail: null, recentLoss }
}

export function hasTracksData(tracks?: LatencyTracks): boolean {
  if (!tracks) return false
  return Boolean(tracks.cm || tracks.cu || tracks.ct)
}

export function isLatencyDim(value: unknown): value is LatencyDim {
  return value === 'v4_tcp' || value === 'v4_icmp' || value === 'v6_tcp'
}

export function getAvailableLatencyDims(bundle?: NodeLatencyBundle): LatencyDim[] {
  if (!bundle) return []
  return LATENCY_DIMS.filter(dim => hasTracksData(bundle.dims[dim]))
}

export function pickNodeDefaultDim(bundle?: NodeLatencyBundle): LatencyDim {
  if (!bundle) return 'v4_icmp'
  for (const dim of LATENCY_DIMS) {
    if (hasTracksData(bundle.dims[dim])) return dim
  }
  return 'v4_icmp'
}

export function filterRowsByIpVersion(
  rows: TaskQueryResult[],
  filter: LatencyIpFilter,
): TaskQueryResult[] {
  if (filter === 'all') return rows
  return rows.filter(r => detectIpVersion(r) === filter)
}
