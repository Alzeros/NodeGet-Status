import { REGION_BASELINE } from './cn'
import type { LatencyType, TaskQueryResult } from '../types'

export type LatencyIpVersion = 'v4' | 'v6'

// 运营商固定配色：电信蓝、移动绿、联通红，保证 ICMP / TCP / v6 曲线配色全局一致
export const ISP_COLORS: Record<IspKey, string> = {
  ct: '#3b82f6',
  cm: '#10b981',
  cu: '#ef4444',
}

// 非三网自定义探测任务使用不与三网撞色的兜底色板
const FALLBACK_COLORS = [
  '#8b5cf6',
  '#f59e0b',
  '#06b6d4',
  '#ec4899',
  '#14b8a6',
]

const V6_TOKEN_RE = /(?:^|[^a-z0-9]|ping|tcp|ip)v6(?:$|[^a-z0-9])/i

function extractTargetText(taskEventType: unknown): string {
  if (!taskEventType) return ''
  if (typeof taskEventType === 'string') return taskEventType
  if (typeof taskEventType !== 'object') return ''
  const obj = taskEventType as Record<string, unknown>
  const val = obj.tcp_ping ?? obj.ping ?? obj.target ?? obj.host
  if (typeof val === 'string') return val
  if (Array.isArray(val)) return val.map(v => String(v ?? '')).join(':')
  if (val && typeof val === 'object') {
    const nested = val as Record<string, unknown>
    return String(nested.host ?? nested.target ?? nested.ip ?? nested.addr ?? '')
  }
  return ''
}

function looksLikeIpv6Target(target: string): boolean {
  if (!target) return false
  // 含两个及以上冒号即为 IPv6 字面量（IPv4:port 仅 1 个冒号）
  const colons = target.match(/:/g)?.length ?? 0
  if (colons >= 2) return true
  return V6_TOKEN_RE.test(target)
}

export function detectIpVersion(
  row: Pick<TaskQueryResult, 'cron_source' | 'task_event_type'>,
): LatencyIpVersion {
  const target = extractTargetText(row.task_event_type)
  if (looksLikeIpv6Target(target)) return 'v6'
  const source = row.cron_source || ''
  if (V6_TOKEN_RE.test(source)) return 'v6'
  return 'v4'
}

export function latencyColor(name: string) {
  const isp = detectIsp(name)
  if (isp) return ISP_COLORS[isp]
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return FALLBACK_COLORS[h % FALLBACK_COLORS.length]
}

export function normalizeTs(ts: number) {
  return ts < 1_000_000_000_000 ? ts * 1000 : ts
}

function pickValue(row: TaskQueryResult, type: LatencyType): number | null {
  const v = row.task_event_result?.[type]
  return row.success && typeof v === 'number' ? v : null
}

function seriesNames(rows: TaskQueryResult[]) {
  const set = new Set<string>()
  for (const r of rows) set.add(r.cron_source || '未知')
  return [...set].sort((a, b) => a.localeCompare(b))
}

export interface ChartPoint {
  t: number
  [series: string]: number | null
}

const SOURCE_PREFIX_RE =
  /^(?:(?:tcp[_-]?ping|tcping|icmp[_-]?ping|ping)(?:[_-]?(?:ip)?v[46])?|(?:ip)?v[46])(?:[\s_-]+|(?=\p{Script=Han}))/iu
const TRAILING_V4_RE = /(?:[\s_-]*)(?:ip)?v4$/i
const TRAILING_V6_RE = /(?:[\s_-]*)(?:ip)?v6$/i

/** 去掉任务名开头冗余的 ping / tcping / v4 / v6 前缀，IPv6 统一在末尾标 v6（如 重庆移动 / 重庆移动v6） */
export function formatLatencySourceLabel(name: string, ipVersion: LatencyIpVersion): string {
  let label = name.trim()
  for (let i = 0; i < 3; i++) {
    const next = label.replace(SOURCE_PREFIX_RE, '').trim()
    if (!next || next === label) break
    label = next
  }
  label = label.replace(TRAILING_V4_RE, '').trim() || name
  if (ipVersion === 'v6') {
    label = TRAILING_V6_RE.test(label) ? label.replace(TRAILING_V6_RE, 'v6') : `${label}v6`
  }
  return label
}

export interface ChartSeries {
  name: string
  label: string
  color: string
  ipVersion: LatencyIpVersion
}

// 计算数组的 p 分位数（0-1）
function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
  return sorted[idx]
}

// 中值滤波：窗口大小为3，消除瞬时尖刺
function medianFilter(data: ChartPoint[], seriesNames: string[]): ChartPoint[] {
  if (data.length < 3) return data
  const result: ChartPoint[] = []

  for (let i = 0; i < data.length; i++) {
    const next: ChartPoint = { t: data[i].t }
    for (const name of seriesNames) {
      if (i === 0 || i === data.length - 1) {
        next[name] = data[i][name]
        continue
      }
      const window = [data[i - 1][name], data[i][name], data[i + 1][name]].filter(
        (v): v is number => v != null,
      )
      if (window.length < 3) {
        next[name] = data[i][name]
      } else {
        window.sort((a, b) => a - b)
        next[name] = window[1] // 中值
      }
    }
    result.push(next)
  }

  return result
}

// 均值平滑：每 windowSize 个点取均值，过滤微小跳变
function meanSmooth(
  data: ChartPoint[],
  seriesNames: string[],
  windowSize: number,
): ChartPoint[] {
  if (data.length < windowSize) return data
  const result: ChartPoint[] = []

  for (let i = 0; i < data.length; i += windowSize) {
    const window = data.slice(i, i + windowSize)
    const midIdx = Math.floor(window.length / 2)
    const next: ChartPoint = { t: window[midIdx].t }

    for (const name of seriesNames) {
      const vals = window
        .map(p => p[name])
        .filter((v): v is number => v != null)
      if (vals.length) {
        next[name] = vals.reduce((s, v) => s + v, 0) / vals.length
      } else {
        next[name] = null
      }
    }
    result.push(next)
  }

  return result
}

// 降采样：按时间窗口聚合，减少渲染点数量
function downsample(
  data: ChartPoint[],
  seriesNames: string[],
  targetPoints: number,
): ChartPoint[] {
  if (data.length <= targetPoints) return data

  const bucketSize = Math.ceil(data.length / targetPoints)
  const result: ChartPoint[] = []

  for (let i = 0; i < data.length; i += bucketSize) {
    const bucket = data.slice(i, i + bucketSize)
    const t = bucket[Math.floor(bucket.length / 2)].t
    const pt: ChartPoint = { t }

    for (const name of seriesNames) {
      const vals = bucket
        .map(p => p[name])
        .filter((v): v is number => v != null)
      if (vals.length) {
        vals.sort((a, b) => a - b)
        pt[name] = percentile(vals, 0.95) // 用 P95 作为聚合值，保留峰值特征但减少噪声
      } else {
        pt[name] = null
      }
    }
    result.push(pt)
  }

  return result
}

// 数据预处理管道：中值滤波 → 均值平滑 → 降采样
export function preprocessLatencyData(
  data: ChartPoint[],
  seriesNames: string[],
  timeRange: '1h' | '6h' | '24h',
): ChartPoint[] {
  // 1. 中值滤波消除瞬时尖刺
  let result = medianFilter(data, seriesNames)

  // 2. 1小时视图额外进行均值平滑（每3个点取均值），过滤微小跳变
  if (timeRange === '1h') {
    result = meanSmooth(result, seriesNames, 3)
  }

  // 3. 根据时间范围降采样（大幅减少1小时视图的渲染点数）
  const targetPoints = timeRange === '1h' ? 60 : timeRange === '6h' ? 150 : 300
  result = downsample(result, seriesNames, targetPoints)

  return result
}

function forwardFill(data: ChartPoint[], names: string[]) {
  const last: Record<string, number | null> = {}
  for (const n of names) last[n] = null
  for (const pt of data) {
    for (const n of names) {
      const v = pt[n]
      if (v == null) pt[n] = last[n]
      else last[n] = v
    }
  }
}

function seriesIpVersions(rows: TaskQueryResult[]): Map<string, LatencyIpVersion> {
  const map = new Map<string, LatencyIpVersion>()
  for (const r of rows) {
    const name = r.cron_source || '未知'
    if (map.get(name) === 'v6') continue
    map.set(name, detectIpVersion(r))
  }
  return map
}

const ISP_ORDER: Record<IspKey, number> = { cm: 0, cu: 1, ct: 2 }

function compareLatencySeries(
  a: { name: string; ipVersion: LatencyIpVersion },
  b: { name: string; ipVersion: LatencyIpVersion },
) {
  // 1. IPv4 在前、IPv6 在后，保证单栈与双栈机器的前三行位置完全固定
  const ipDiff = (a.ipVersion === 'v6' ? 1 : 0) - (b.ipVersion === 'v6' ? 1 : 0)
  if (ipDiff !== 0) return ipDiff
  // 2. 运营商固定顺序：移动 → 联通 → 电信（与卡片和总览三网块条一致），其他自定义来源沉底
  const ia = detectIsp(a.name)
  const ib = detectIsp(b.name)
  const ispDiff = (ia ? ISP_ORDER[ia] : 99) - (ib ? ISP_ORDER[ib] : 99)
  if (ispDiff !== 0) return ispDiff
  return a.name.localeCompare(b.name)
}

export function buildLatencyChart(rows: TaskQueryResult[], type: LatencyType) {
  const names = seriesNames(rows)
  const ipBySeries = seriesIpVersions(rows)
  const series: ChartSeries[] = names
    .map(name => {
      const ipVersion = ipBySeries.get(name) ?? 'v4'
      return {
        name,
        label: formatLatencySourceLabel(name, ipVersion),
        color: latencyColor(name),
        ipVersion,
      }
    })
    .sort(compareLatencySeries)
  const byTs = new Map<number, ChartPoint>()

  for (const r of rows) {
    const t = normalizeTs(r.timestamp)
    let pt = byTs.get(t)
    if (!pt) {
      pt = { t }
      for (const n of names) pt[n] = null
      byTs.set(t, pt)
    }
    pt[r.cron_source || '未知'] = pickValue(r, type)
  }

  const data = [...byTs.values()].sort((a, b) => a.t - b.t)
  forwardFill(data, names)
  return { data, series }
}

export interface LatencyStats {
  name: string
  label: string
  color: string
  ipVersion: LatencyIpVersion
  avg: number | null
  jitter: number | null
  lossRate: number
}

export interface LatencyBlock {
  t: number
  status: 'green' | 'yellow' | 'red' | 'empty'
  className: string
  avg: number | null
  lossRate: number
  sourceDetails?: Record<string, { avg: number; lossRate: number; total: number; loss: number }>
}

// ── 三轨道 (CM/CU/CT) 数据结构 ──

export type IspKey = 'cm' | 'cu' | 'ct'

export interface TrackBlock {
  t: number
  status: 'green' | 'yellow' | 'red' | 'empty'
  className: string
  avg: number | null
  lossCount: number
  total: number
}

export interface LatencyTrack {
  isp: IspKey
  label: string
  shortLabel: string
  blocks: TrackBlock[]
}

export type LatencyTracks = Partial<Record<IspKey, LatencyTrack>>

/** 计算单条运营商轨道 24h 有效块的平均延迟；无有效样本返回 null */
export function avgTrackLatency(track?: LatencyTrack): number | null {
  if (!track) return null
  let sum = 0
  let count = 0
  for (const b of track.blocks) {
    if (b && b.status !== 'empty' && b.avg != null && b.avg > 0) {
      sum += b.avg
      count++
    }
  }
  return count > 0 ? sum / count : null
}

/** 按 CM / CU / CT 分别计算 24h 平均延迟 */
export function avgLatencyByIsp(tracks?: LatencyTracks): Record<IspKey, number | null> {
  return {
    cm: avgTrackLatency(tracks?.cm),
    cu: avgTrackLatency(tracks?.cu),
    ct: avgTrackLatency(tracks?.ct),
  }
}

/** 格式化为 CM/CU/CT 顺序的三网均值字符串（如 "198/155/183ms"）；三网均无有效数据时返回 null */
export function formatIspLatencyTriplet(tracks?: LatencyTracks): string | null {
  const { cm, cu, ct } = avgLatencyByIsp(tracks)
  if (cm == null && cu == null && ct == null) return null
  const fmt = (v: number | null) => (v != null ? v.toFixed(0) : '—')
  return `${fmt(cm)}/${fmt(cu)}/${fmt(ct)}ms`
}

/** 生成悬停提示文案，明确 CM/CU/CT 对应运营商 */
export function formatIspLatencyTitle(tracks?: LatencyTracks): string | undefined {
  const { cm, cu, ct } = avgLatencyByIsp(tracks)
  if (cm == null && cu == null && ct == null) return undefined
  const fmt = (v: number | null) => (v != null ? `${v.toFixed(0)}ms` : '—')
  return `24h 均值 (CM/CU/CT)：移动 ${fmt(cm)} · 联通 ${fmt(cu)} · 电信 ${fmt(ct)}`
}

/** 聚合三网全部有效块的平均延迟，作为单值概览与排序依据；无数据返回 null */
export function avgLatency(tracks?: LatencyTracks): number | null {
  if (!tracks) return null
  let sum = 0
  let count = 0
  for (const key of ['cm', 'cu', 'ct'] as IspKey[]) {
    const track = tracks[key]
    if (!track) continue
    for (const b of track.blocks) {
      if (b && b.status !== 'empty' && b.avg != null && b.avg > 0) {
        sum += b.avg
        count++
      }
    }
  }
  return count > 0 ? sum / count : null
}

export const ISP_CONFIG: Record<IspKey, { label: string; shortLabel: string }> = {
  cm: { label: '移动', shortLabel: 'CM' },
  cu: { label: '联通', shortLabel: 'CU' },
  ct: { label: '电信', shortLabel: 'CT' },
}

export function resolveRegionBaseline(region: string | null | undefined): number {
  return REGION_BASELINE[region?.trim().toUpperCase() || ''] || REGION_BASELINE.DEFAULT
}

export function classifyTrackBlock(
  t: number,
  avg: number | null,
  lossCount: number,
  total: number,
  baseline: number,
): TrackBlock {
  if (total <= 0) {
    return {
      t,
      status: 'empty',
      className: 'bg-muted-foreground/5',
      avg: null,
      lossCount: 0,
      total: 0,
    }
  }
  const lossRate = lossCount / total
  const isRed = lossRate >= 0.1 || (avg != null && avg > 500)
  const isYellow = !isRed && (lossRate >= 0.02 || (avg != null && avg > baseline))
  const status: TrackBlock['status'] = isRed ? 'red' : isYellow ? 'yellow' : 'green'
  const className = isRed ? 'bg-rose-500' : isYellow ? 'bg-amber-500' : 'bg-emerald-500'
  return { t, status, className, avg, lossCount, total }
}

export function detectIsp(source: string): IspKey | null {
  const s = source.toUpperCase()
  if (s.includes('CM') || s.includes('移动') || s.includes('MOBILE')) return 'cm'
  if (s.includes('CU') || s.includes('联通') || s.includes('UNICOM')) return 'cu'
  if (s.includes('CT') || s.includes('电信') || s.includes('TELECOM')) return 'ct'
  return null
}

export function buildLatencyBlocks(
  rows: TaskQueryResult[],
  region: string | null | undefined,
  blockCount = 20,
  blockDurationMs = 30000,
): LatencyBlock[] {
  const now = Date.now()
  const baseline = REGION_BASELINE[region?.trim().toUpperCase() || ''] || REGION_BASELINE.DEFAULT

  const sources = [...new Set(rows.map(r => r.cron_source || '未知'))].sort()
  const blocks: LatencyBlock[] = []

  for (let i = 0; i < blockCount; i++) {
    const end = now - i * blockDurationMs
    const start = end - blockDurationMs

    const bucketRows = rows.filter(r => {
      const ts = normalizeTs(r.timestamp)
      return ts >= start && ts < end
    })

    if (!bucketRows.length) {
      blocks.push({
        t: start,
        status: 'empty',
        className: 'bg-muted-foreground/5',
        avg: null,
        lossRate: 0,
      })
      continue
    }

    let worstStatus: LatencyBlock['status'] = 'green'
    let worstClassName = 'bg-emerald-500'
    const sourceDetails: Record<string, { avg: number; lossRate: number; total: number; loss: number }> = {}
    let totalAvg = 0
    let totalLoss = 0
    let sourceCount = 0

    for (const source of sources) {
      const sourceRows = bucketRows.filter(r => (r.cron_source || '未知') === source)
      const vals: number[] = []
      for (const r of sourceRows) {
        const v = pickValue(r, 'ping')
        if (v != null) vals.push(v)
      }

      const lossCount = sourceRows.length - vals.length
      const lossRate = sourceRows.length
        ? (lossCount / sourceRows.length) * 100
        : 0
      const avg = vals.length
        ? vals.reduce((s, v) => s + v, 0) / vals.length
        : 0

      const R = avg / baseline
      const isRed = R > 1.5 || lossCount >= 2
      const isYellow = R > 1.1 || lossCount === 1

      let status: LatencyBlock['status']
      let className: string

      if (isRed) {
        status = 'red'
        className = 'bg-rose-500'
      } else if (isYellow) {
        status = 'yellow'
        className = 'bg-amber-500'
      } else {
        status = 'green'
        className = 'bg-emerald-500'
      }

      sourceDetails[source] = { avg, lossRate, total: sourceRows.length, loss: lossCount }
      totalAvg += avg
      totalLoss += lossRate
      sourceCount++

      if (status === 'red') {
        worstStatus = 'red'
        worstClassName = 'bg-rose-500'
      } else if (status === 'yellow' && worstStatus === 'green') {
        worstStatus = 'yellow'
        worstClassName = 'bg-amber-500'
      }
    }

    blocks.push({
      t: start,
      status: worstStatus,
      className: worstClassName,
      avg: sourceCount ? totalAvg / sourceCount : 0,
      lossRate: sourceCount ? totalLoss / sourceCount : 0,
      sourceDetails,
    })
  }

  return blocks.reverse()
}

export function buildLatencyTracks(
  rows: TaskQueryResult[],
  region: string | null | undefined,
  blockCount = 20,
  blockDurationMs = 180000,
  now = Date.now(),
): LatencyTracks {
  const baseline = resolveRegionBaseline(region)

  // 按 ISP 分类所有数据
  const ispRows: Record<IspKey, TaskQueryResult[]> = { cm: [], cu: [], ct: [] }
  for (const r of rows) {
    const isp = detectIsp(r.cron_source || '')
    if (isp) ispRows[isp].push(r)
  }

  const result: LatencyTracks = {}

  for (const isp of ['cm', 'cu', 'ct'] as IspKey[]) {
    const sourceRows = ispRows[isp]
    if (!sourceRows.length) continue

    const blocks: TrackBlock[] = []
    for (let i = 0; i < blockCount; i++) {
      const end = now - i * blockDurationMs
      const start = end - blockDurationMs

      const bucketRows = sourceRows.filter(r => {
        const ts = normalizeTs(r.timestamp)
        return ts >= start && ts < end
      })

      if (!bucketRows.length) {
        blocks.push({
          t: start,
          status: 'empty',
          className: 'bg-muted-foreground/5',
          avg: null,
          lossCount: 0,
          total: 0,
        })
        continue
      }

      const vals: number[] = []
      for (const r of bucketRows) {
        const v = pickValue(r, 'ping')
        if (v != null) vals.push(v)
      }

      const lossCount = bucketRows.length - vals.length
      const avg = vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : 0
      const lossRate = bucketRows.length > 0 ? lossCount / bucketRows.length : 0
      const isRed = lossRate >= 0.1 || avg > 500
      const isYellow = !isRed && (lossRate >= 0.02 || avg > baseline)

      let status: TrackBlock['status']
      let className: string

      if (isRed) {
        status = 'red'
        className = 'bg-rose-500'
      } else if (isYellow) {
        status = 'yellow'
        className = 'bg-amber-500'
      } else {
        status = 'green'
        className = 'bg-emerald-500'
      }

      blocks.push({
        t: start,
        status,
        className,
        avg,
        lossCount,
        total: bucketRows.length,
      })
    }

    const cfg = ISP_CONFIG[isp]
    result[isp] = {
      isp,
      label: cfg.label,
      shortLabel: cfg.shortLabel,
      blocks: blocks.reverse(),
    }
  }

  return result
}

export function computeLatencyStats(rows: TaskQueryResult[], type: LatencyType): LatencyStats[] {
  const ipBySeries = seriesIpVersions(rows)
  const stats = seriesNames(rows).map<LatencyStats>(name => {
    const list = rows.filter(r => (r.cron_source || '未知') === name)
    const vals: number[] = []
    for (const r of list) {
      const v = pickValue(r, type)
      if (v != null) vals.push(v)
    }

    const color = latencyColor(name)
    const ipVersion = ipBySeries.get(name) ?? 'v4'
    const label = formatLatencySourceLabel(name, ipVersion)
    const lossRate = list.length ? ((list.length - vals.length) / list.length) * 100 : 0
    if (!vals.length) return { name, label, color, ipVersion, avg: null, jitter: null, lossRate }

    const avg = vals.reduce((s, v) => s + v, 0) / vals.length
    const jitter =
      vals.length >= 2
        ? vals.slice(1).reduce((s, v, i) => s + Math.abs(v - vals[i]), 0) / (vals.length - 1)
        : null

    return { name, label, color, ipVersion, avg, jitter, lossRate }
  })

  return stats.sort(compareLatencySeries)
}
