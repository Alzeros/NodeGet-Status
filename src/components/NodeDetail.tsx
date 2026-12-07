import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowRight, ChevronDown, ChevronUp, EyeOff, Pencil } from 'lucide-react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Card } from './ui/card'
import { Flag } from './Flag'
import { StatusDot } from './StatusDot'
import { DistroLogo } from './DistroLogo'
import { UptimeBar } from './UptimeBar'
import { NetworkDiagBadges } from './NetworkDiagBadges'
import { bytes, pct, relativeAge, uptime } from '../utils/format'
import { deriveUsage, displayName, osLabel, virtLabel } from '../utils/derive'
import { cycleProgress, hasCost, remainingDays, remainingValue } from '../utils/cost'
import { currentCycleId, daysUntilNextReset, nextCycleStartId } from '../utils/trafficCycle'
import { cn, strokeColor } from '../utils/cn'
import { getStatusReasons } from '../utils/stableStatus'
import type { NodeStatusCategory, AbnormalCounters } from '../utils/stableStatus'
import {
  buildLatencyChart,
  preprocessLatencyData,
  computeLatencyStats,
  formatIspLatencyTitle,
  formatIspLatencyTriplet,
  type IspKey,
  type LatencyStats,
} from '../utils/latency'
import {
  LATENCY_DIM_META,
  filterRowsByIpVersion,
  getAvailableLatencyDims,
  type LatencyIpFilter,
  type NodeLatencyBundle,
} from '../utils/latencySummary'
import { useNodeLatency, type LatencyTimeRange } from '../hooks/useNodeLatency'
import type { BackendPool } from '../api/pool'
import type { HistorySample, LatencyType, Node, NodeMeta, TaskQueryResult } from '../types'

const TOOLTIP_STYLE = {
  background: 'hsl(var(--popover))',
  border: '1px solid hsl(var(--border))',
  borderRadius: 6,
  fontSize: 11,
}

interface Props {
  node: Node | null
  onClose: () => void
  showSource?: boolean
  pool: BackendPool | null
  /** 24h 预聚合三维延迟与诊断结果（零请求即可渲染总览） */
  latencyBundle?: NodeLatencyBundle
  /** 传入时在头部显示异常原因徽章（如「CPU 高负载」） */
  status?: NodeStatusCategory
  counters?: AbnormalCounters
  /** 管理模式下打开 metadata 编辑器 */
  onEdit?: () => void
  /** 顶层编辑器或弹窗打开时暂停 Esc 返回 */
  suspended?: boolean
}

const OVERVIEW_ISPS: IspKey[] = ['cm', 'cu', 'ct']
const EMPTY_OVERVIEW_BLOCKS = Array.from({ length: 24 }, () => null)

export function NodeDetail({
  node,
  onClose,
  showSource,
  pool,
  latencyBundle,
  status,
  counters,
  onEdit,
  suspended = false,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const [stuck, setStuck] = useState(false)
  const [timeRange, setTimeRange] = useState<LatencyTimeRange>('1h')
  const [tcpExpanded, setTcpExpanded] = useState(false)
  const [pingExpanded, setPingExpanded] = useState(false)
  const [tcpIpFilter, setTcpIpFilter] = useState<LatencyIpFilter>('all')
  const [smoothCurve, setSmoothCurve] = useState(true)

  useEffect(() => {
    setTcpIpFilter('all')
  }, [node?.uuid])

  useEffect(() => {
    if (!node || suspended) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
    }
  }, [node, onClose, suspended])

  useEffect(() => {
    setStuck(false)
    const onScroll = () => {
      const offsetTop = headerRef.current?.offsetTop ?? 60
      setStuck(window.scrollY > offsetTop - 60)
    }
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [node])

  // 仅当用户展开对应卡片时才查询原始 task_query，默认折叠零请求
  const { pingData, tcpData, pingLoading, tcpLoading } = useNodeLatency(
    pool,
    node?.source ?? null,
    node?.uuid ?? null,
    timeRange,
    { pingEnabled: pingExpanded, tcpEnabled: tcpExpanded },
  )

  const filteredTcpData = useMemo(
    () => filterRowsByIpVersion(tcpData, tcpIpFilter),
    [tcpData, tcpIpFilter],
  )

  if (!node) return null

  const diagnosis = latencyBundle?.diagnosis
  const availableOverviewDims = getAvailableLatencyDims(latencyBundle)
  const hasAnyOverviewDim = availableOverviewDims.length > 0

  const u = deriveUsage(node)
  const d = node.dynamic
  const s = node.static?.system
  const cpu = node.static?.cpu
  const tags = node.meta?.tags ?? []
  const virt = virtLabel(node)
  const swap =
    d?.total_swap && d.used_swap != null ? (d.used_swap / d.total_swap) * 100 : undefined
  const loadAvg =
    d?.load_one != null && d?.load_five != null && d?.load_fifteen != null
      ? `${d.load_one.toFixed(2)} / ${d.load_five.toFixed(2)} / ${d.load_fifteen.toFixed(2)}`
      : null
  const reasonBadges =
    status === 'warning' || status === 'risk' ? getStatusReasons(node, counters) : []
  const history = node.history || []
  const monthlyTraffic = node.monthlyTraffic
  const monthlyTrafficLimit = monthlyTraffic?.limit
  const monthlyTrafficPercent = monthlyTraffic?.percent
  const trafficResetDay = node.meta?.trafficResetDay ?? 1
  const isMaxBilling = node.meta?.trafficBillingMode === 'max'
  const cycleRangeLabel = `${mmdd(currentCycleId(trafficResetDay))} ~ ${mmdd(nextCycleStartId(trafficResetDay))}`
  // 只显示到天；精确重置时刻挂 title，不占版面。跟着探针数据刷新走，不额外起定时器
  const resetInDays = daysUntilNextReset(trafficResetDay)
  const resetAtLabel = nextCycleStartId(trafficResetDay)
  const monthlyTrafficBar =
    monthlyTrafficPercent == null
      ? 'bg-muted-foreground/40'
      : monthlyTrafficPercent >= 90
        ? 'bg-rose-500'
        : monthlyTrafficPercent >= 70
          ? 'bg-amber-500'
          : 'bg-emerald-500'

  return (
    <div
      ref={scrollRef}
      className="w-full bg-card text-card-foreground rounded-2xl animate-in slide-in-from-right fade-in duration-300 card-soft hover:translate-y-0"
    >
      <div
        ref={headerRef}
        className={`sticky top-[60px] z-10 rounded-t-2xl transition-[background-color,backdrop-filter,border-color] duration-200 bg-card/75 backdrop-blur-md ${
          stuck
            ? 'border-b border-border/30 shadow-sm'
            : 'border-b border-transparent'
        }`}
      >
        <div className="w-full px-4 sm:px-6 py-3 flex flex-wrap items-center gap-2 sm:gap-3">
          <Button variant="ghost" size="icon" onClick={onClose} aria-label="收起" className="shrink-0">
            <ArrowRight className="h-4 w-4" />
          </Button>
          <StatusDot online={node.online} />
          <DistroLogo node={node} className="w-5 h-5 shrink-0 object-contain" />
          <span className="font-semibold truncate min-w-0">{displayName(node)}</span>
          <Flag code={node.meta?.region} className="shrink-0" />
          {node.meta?.hidden && (
            <Badge variant="outline" className="text-[10px] font-medium px-1.5 py-0 gap-1 shrink-0 text-muted-foreground border-dashed">
              <EyeOff className="h-2.5 w-2.5" />
              已隐藏
            </Badge>
          )}
          {reasonBadges.length > 0 && (
            <div className="flex flex-wrap gap-1 shrink-0">
              {reasonBadges.map(r => {
                const color = status === 'risk'
                  ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/25'
                  : 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/25'
                return (
                  <Badge key={r.key} variant="outline" className={cn('text-[10px] font-medium px-1.5 py-0', color)}>
                    {r.display}
                  </Badge>
                )
              })}
            </div>
          )}
          <NetworkDiagBadges diagnosis={diagnosis} />
          <span className="hidden md:inline truncate text-xs font-mono text-muted-foreground">
            {node.uuid}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5 shrink-0">
            {node.meta?.region && <Badge variant="secondary">{node.meta.region}</Badge>}
            {showSource && (
              <Badge variant="secondary" className="hidden sm:inline-flex">
                {node.source}
              </Badge>
            )}
            {virt && <Badge variant="secondary">{virt}</Badge>}
            {tags.map(t => (
              <Badge key={t} variant="outline">
                {t}
              </Badge>
            ))}
            {onEdit && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onEdit}
                className="h-7 px-2.5 text-xs gap-1"
              >
                <Pencil className="h-3 w-3" />
                编辑元数据
              </Button>
            )}
          </div>
        </div>
      </div>

      <div className="w-full px-4 sm:px-6 py-6 sm:py-8 space-y-8">
        <Section title="资源">
          <div className="flex flex-wrap justify-around gap-4 sm:gap-6">
            <Ring label="CPU" value={u.cpu} sub={loadAvg ?? undefined} />
            <Ring
              label="内存"
              value={u.mem}
              sub={u.memTotal ? `${bytes(u.memUsed)} / ${bytes(u.memTotal)}` : undefined}
            />
            <Ring
              label="磁盘"
              value={u.disk}
              sub={u.diskTotal ? `${bytes(u.diskUsed)} / ${bytes(u.diskTotal)}` : undefined}
            />
            {swap != null && (
              <Ring
                label="Swap"
                value={swap}
                sub={`${bytes(d?.used_swap)} / ${bytes(d?.total_swap)}`}
              />
            )}
          </div>
        </Section>

        {history.length > 1 && (
          <Section title={`近 ${history.length * 2} 秒趋势`}>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <Spark
                data={history}
                dataKey="cpu"
                label="CPU %"
                stroke="#3b82f6"
                domain={[0, 100]}
                format={pct}
              />
              <Spark
                data={history}
                dataKey="mem"
                label="内存 %"
                stroke="#10b981"
                domain={[0, 100]}
                format={pct}
              />
              <Spark
                data={history}
                dataKey="netIn"
                label="下行"
                stroke="#8b5cf6"
                format={v => `${bytes(v)}/s`}
              />
              <Spark
                data={history}
                dataKey="netOut"
                label="上行"
                stroke="#f59e0b"
                format={v => `${bytes(v)}/s`}
              />
            </div>
          </Section>
        )}

        {/* 网络质量总览 (24h)：仅渲染此机器实际开启的维度，零额外请求 */}
        {hasAnyOverviewDim && (
          <Section title="网络质量总览 (24h)">
            {diagnosis && diagnosis.level !== 'ok' && (
              <div
                className={cn(
                  'mb-4 flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-xs',
                  diagnosis.level === 'tcp_blocked'
                    ? 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                    : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
                )}
              >
                <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                <div className="space-y-1 min-w-0">
                  <NetworkDiagBadges diagnosis={diagnosis} />
                  {diagnosis.detail && <div className="opacity-90">{diagnosis.detail}</div>}
                </div>
              </div>
            )}
            <div
              className={cn(
                'grid grid-cols-1 gap-4',
                availableOverviewDims.length === 2 && 'lg:grid-cols-2',
                availableOverviewDims.length >= 3 && 'lg:grid-cols-3',
              )}
            >
              {availableOverviewDims.map(dim => {
                const tracks = latencyBundle?.dims[dim]
                const triplet = formatIspLatencyTriplet(tracks)
                const tripletTitle = formatIspLatencyTitle(tracks)
                const loss = diagnosis?.recentLoss[dim]
                return (
                  <div key={dim} className="rounded-xl border border-border/60 p-3.5 flex flex-col gap-2.5 min-w-0">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs font-semibold shrink-0">{LATENCY_DIM_META[dim].label}</span>
                      <span
                        className="font-mono text-[11px] tabular-nums text-muted-foreground truncate"
                        title={tripletTitle}
                      >
                        {triplet ? `均值 ${triplet}` : '近期无回包'}
                        {loss != null && loss > 0 && (
                          <span className={cn('ml-1.5', loss >= 0.5 ? 'text-rose-500' : 'text-amber-500')}>
                            丢 {(loss * 100).toFixed(0)}%
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {OVERVIEW_ISPS.map(isp => {
                        const track = tracks?.[isp]
                        return (
                          <div key={isp} className="flex items-center gap-2">
                            <span className="w-7 shrink-0 text-[10px] font-semibold text-muted-foreground text-center">
                              {track?.shortLabel ?? isp.toUpperCase()}
                            </span>
                            <div className="flex-1 min-w-0">
                              <UptimeBar
                                blocks={track?.blocks ?? EMPTY_OVERVIEW_BLOCKS}
                                ispLabel={track?.label}
                                barHeight={10}
                                mode="latency"
                              />
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          </Section>
        )}

        {/* 时间范围选择器 + 平滑曲线开关（展开任意一个时显示） */}
        {(tcpExpanded || pingExpanded) && (
          <div className="flex items-center gap-3 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground">时间范围:</span>
              {(['1h', '6h', '24h'] as LatencyTimeRange[]).map(range => (
                <button
                  key={range}
                  onClick={() => setTimeRange(range)}
                  className={cn(
                    'px-2.5 py-1 text-xs rounded-md transition-colors',
                    timeRange === range
                      ? 'bg-primary text-primary-foreground font-medium'
                      : 'bg-muted text-muted-foreground hover:bg-muted/80',
                  )}
                >
                  {range === '1h' ? '1小时' : range === '6h' ? '6小时' : '24小时'}
                </button>
              ))}
            </div>
            <button
              onClick={() => setSmoothCurve(!smoothCurve)}
              className="flex items-center gap-2 ml-auto"
            >
              <span className="text-xs text-muted-foreground">平滑曲线</span>
              <div
                className={cn(
                  'relative w-9 h-5 rounded-full transition-colors',
                  smoothCurve ? 'bg-primary' : 'bg-muted',
                )}
              >
                <span
                  className={cn(
                    'absolute top-0.5 left-0.5 h-4 w-4 transform rounded-full bg-white transition-transform',
                    smoothCurve ? 'translate-x-4' : 'translate-x-0',
                  )}
                />
              </div>
            </button>
          </div>
        )}

        {/* TCP Ping 可折叠卡片（展开时懒加载） */}
        <Card className="overflow-hidden">
          <button
            onClick={() => setTcpExpanded(!tcpExpanded)}
            className="w-full flex items-center justify-between px-5 py-4 hover:bg-muted/50 transition-colors"
          >
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">TCP Ping</span>
              <span className="text-xs text-muted-foreground">
                {tcpExpanded
                  ? timeRange === '1h'
                    ? '近 1 小时'
                    : timeRange === '6h'
                      ? '近 6 小时'
                      : '近 24 小时'
                  : '展开按需加载'}
              </span>
            </div>
            {tcpExpanded ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
          </button>
          {tcpExpanded && (
            <div className="border-t">
              <div className="flex items-center justify-between gap-2 px-5 pt-4 pb-1 flex-wrap">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <span className="text-xs text-muted-foreground">IP 协议筛选</span>
                  <span className="inline-flex items-center gap-2 text-[11px] text-muted-foreground/75">
                    <span className="inline-flex items-center gap-1">
                      <svg width="14" height="4" viewBox="0 0 14 4" aria-hidden="true">
                        <line x1="0" y1="2" x2="14" y2="2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                      </svg>
                      IPv4
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <svg width="14" height="4" viewBox="0 0 14 4" aria-hidden="true">
                        <line x1="0" y1="2" x2="14" y2="2" stroke="currentColor" strokeWidth="1.8" strokeDasharray="3.5 2" />
                      </svg>
                      IPv6
                    </span>
                  </span>
                </div>
                <div className="inline-flex rounded-lg bg-secondary/40 p-0.5">
                  {([
                    { value: 'all' as const, label: '全部' },
                    { value: 'v4' as const, label: 'IPv4' },
                    { value: 'v6' as const, label: 'IPv6' },
                  ]).map(item => (
                    <button
                      key={item.value}
                      type="button"
                      onClick={() => setTcpIpFilter(item.value)}
                      className={cn(
                        'px-2.5 py-0.5 text-xs rounded-md transition-colors',
                        tcpIpFilter === item.value
                          ? 'bg-primary text-primary-foreground font-medium shadow-sm'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
              <LatencyBlock
                rows={filteredTcpData}
                type="tcp_ping"
                loading={tcpLoading}
                timeRangeLabel={timeRange === '1h' ? '近 1 小时' : timeRange === '6h' ? '近 6 小时' : '近 24 小时'}
                timeRange={timeRange}
                smoothCurve={smoothCurve}
              />
            </div>
          )}
        </Card>

        {/* Ping 可折叠卡片（展开时懒加载） */}
        <Card className="overflow-hidden">
          <button
            onClick={() => setPingExpanded(!pingExpanded)}
            className="w-full flex items-center justify-between px-5 py-4 hover:bg-muted/50 transition-colors"
          >
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium">ICMP Ping</span>
              <span className="text-xs text-muted-foreground">
                {pingExpanded
                  ? timeRange === '1h'
                    ? '近 1 小时'
                    : timeRange === '6h'
                      ? '近 6 小时'
                      : '近 24 小时'
                  : '展开按需加载'}
              </span>
            </div>
            {pingExpanded ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
          </button>
          {pingExpanded && (
            <div className="border-t">
              <LatencyBlock
                rows={pingData}
                type="ping"
                loading={pingLoading}
                timeRangeLabel={timeRange === '1h' ? '近 1 小时' : timeRange === '6h' ? '近 6 小时' : '近 24 小时'}
                timeRange={timeRange}
                smoothCurve={smoothCurve}
              />
            </div>
          )}
        </Card>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          <Section title="系统">
            <KV k="主机名" v={s?.system_host_name} />
            <KV k="操作系统" v={osLabel(node)} />
            <KV k="内核" v={s?.system_kernel || s?.system_kernel_version} />
            <KV k="CPU 架构" v={s?.arch || s?.cpu_arch} />
            <KV k="虚拟化" v={virt} />
            <KV k="CPU 型号" v={cpu?.brand || cpu?.per_core?.[0]?.brand} />
            <KV
              k="核心"
              v={
                cpu?.physical_cores != null
                  ? `${cpu.physical_cores} 物理 / ${cpu.logical_cores} 逻辑`
                  : cpu?.per_core?.length
                    ? `${cpu.per_core.length} 核`
                    : null
              }
            />
          </Section>

          <Section title="网络与负载">
            <KV k="统计周期" v={monthlyTraffic ? cycleRangeLabel : null} />
            <KV
              k="周期流量"
              v={
                monthlyTraffic ? (
                  <>
                    {monthlyTrafficLimit
                      ? `${bytes(isMaxBilling ? monthlyTraffic.billed ?? monthlyTraffic.total : monthlyTraffic.total)} / ${bytes(monthlyTrafficLimit)}`
                      : bytes(monthlyTraffic.total)}
                    <span
                      className="text-[11px] font-sans font-medium whitespace-nowrap text-foreground/70"
                      title={`${resetAtLabel} 00:00 重置`}
                    >
                      <span className="mx-1 text-foreground/40">·</span>
                      {resetInDays}
                    </span>
                  </>
                ) : null
              }
            />
            <KV k="周期接收" v={monthlyTraffic ? bytes(monthlyTraffic.received) : null} />
            <KV k="周期发送" v={monthlyTraffic ? bytes(monthlyTraffic.transmitted) : null} />
            <KV
              k="周期占比"
              v={monthlyTrafficPercent != null ? pct(monthlyTrafficPercent) : null}
            />
            <KV
              k="计费口径"
              v={
                isMaxBilling && monthlyTraffic
                  ? `单向（取上/下行较大者）· 双向累计 ${bytes(monthlyTraffic.total)}`
                  : null
              }
            />
            {monthlyTrafficPercent != null && (
              <div className="my-2 h-1.5 w-full rounded-full bg-muted overflow-hidden">
                <div
                  className={cn('h-full rounded-full transition-all', monthlyTrafficBar)}
                  style={{ width: `${Math.max(0, Math.min(100, monthlyTrafficPercent))}%` }}
                />
              </div>
            )}
            <KV k="累计接收" v={d?.total_received != null ? bytes(d.total_received) : null} />
            <KV k="累计发送" v={d?.total_transmitted != null ? bytes(d.total_transmitted) : null} />
            <KV k="磁盘读" v={d?.read_speed != null ? `${bytes(d.read_speed)}/s` : null} />
            <KV k="磁盘写" v={d?.write_speed != null ? `${bytes(d.write_speed)}/s` : null} />
            <KV k="进程数" v={d?.process_count} />
            <KV
              k="TCP / UDP"
              v={
                d?.tcp_connections != null || d?.udp_connections != null
                  ? `${d?.tcp_connections ?? '—'} / ${d?.udp_connections ?? '—'}`
                  : null
              }
            />
            <KV k="运行时长" v={uptime(d?.uptime)} />
            <KV k="数据更新" v={relativeAge(d?.timestamp)} />
          </Section>

          {hasCost(node.meta) && <CostSection meta={node.meta} />}
        </div>
      </div>
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card className="p-5 hover:translate-y-0">
      <div className="text-xs uppercase tracking-wide text-muted-foreground mb-3">{title}</div>
      {children}
    </Card>
  )
}

function KV({ k, v }: { k: string; v: ReactNode }) {
  if (v == null || v === '') return null
  return (
    <div className="flex justify-between gap-3 text-sm py-1">
      <span className="text-muted-foreground">{k}</span>
      <span className="font-mono text-right truncate">{v}</span>
    </div>
  )
}

function Ring({ label, value, sub }: { label: string; value?: number; sub?: string }) {
  const r = 40
  const c = 2 * Math.PI * r
  const v = Math.max(0, Math.min(100, value ?? 0))
  const hasValue = Number.isFinite(value)

  return (
    <div className="flex flex-col items-center gap-2 min-w-0">
      <div className="relative w-24 h-24 sm:w-28 sm:h-28">
        <svg viewBox="0 0 100 100" className="w-full h-full -rotate-90">
          <circle
            cx="50" cy="50" r={r}
            fill="none" strokeWidth={8}
            className="stroke-secondary"
          />
          {hasValue && (
            <circle
              cx="50" cy="50" r={r}
              fill="none" strokeWidth={8}
              className={strokeColor(value)}
              strokeDasharray={c}
              strokeDashoffset={c - (c * v) / 100}
              strokeLinecap="round"
              style={{ transition: 'stroke-dashoffset 400ms ease' }}
            />
          )}
        </svg>
        <div className="absolute inset-0 flex items-center justify-center text-base sm:text-lg font-semibold">
          {pct(value)}
        </div>
      </div>
      <div className="text-sm font-medium">{label}</div>
      {sub && (
        <div className="text-xs font-mono text-muted-foreground truncate max-w-full" title={sub}>
          {sub}
        </div>
      )}
    </div>
  )
}

interface SparkProps {
  data: HistorySample[]
  dataKey: keyof HistorySample
  label: string
  stroke: string
  domain?: [number, number]
  format: (v: number) => string
}

function Spark({ data, dataKey, label, stroke, domain, format }: SparkProps) {
  const last = Number(data.at(-1)?.[dataKey] ?? 0)
  const id = `g-${dataKey}`
  return (
    <div className="rounded-xl border border-border/40 bg-card/45 backdrop-blur-sm p-3">
      <div className="flex justify-between text-[11px] mb-1">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono">{format(last)}</span>
      </div>
      <div className="h-20">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={data} margin={{ top: 2, right: 0, left: 0, bottom: 0 }}>
            <defs>
              <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={stroke} stopOpacity={0.35} />
                <stop offset="100%" stopColor={stroke} stopOpacity={0} />
              </linearGradient>
            </defs>
            <XAxis dataKey="t" hide />
            <YAxis hide domain={domain ?? ['auto', 'auto']} />
            <Tooltip
              contentStyle={TOOLTIP_STYLE}
              labelFormatter={t => new Date(t).toLocaleTimeString()}
              formatter={(v: number) => [format(v), label]}
            />
            <Area
              type="monotone"
              dataKey={dataKey}
              stroke={stroke}
              strokeWidth={1.5}
              fill={`url(#${id})`}
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}

interface LatencyBlockProps {
  timeRangeLabel: string
  timeRange: LatencyTimeRange
  rows: TaskQueryResult[]
  type: LatencyType
  loading: boolean
  smoothCurve: boolean
}

const ms = (v: number) => `${v.toFixed(1)} ms`

function mmdd(isoDate: string) {
  const [, m, d] = isoDate.split('-')
  return `${m}-${d}`
}

function LatencyBlock({ timeRangeLabel, timeRange, rows, type, loading, smoothCurve }: LatencyBlockProps) {
  const raw = useMemo(() => buildLatencyChart(rows, type), [rows, type])
  const data = useMemo(() => {
    if (!smoothCurve) return raw.data
    // 中值滤波 + 降采样
    return preprocessLatencyData(raw.data, raw.series.map(s => s.name), timeRange)
  }, [raw, smoothCurve, timeRange])
  const series = raw.series
  const stats = useMemo(() => computeLatencyStats(rows, type), [rows, type])
  const [hidden, setHidden] = useState<Set<string>>(() => new Set())
  const empty = data.length === 0

  const visibleSeries = series.filter(s => !hidden.has(s.name))

  const toggle = (name: string) =>
    setHidden(prev => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })

  return (
    <div className="p-5">
      <div className="relative h-60">
        {empty && (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
            {loading ? '加载中…' : `暂无 ${type} 数据`}
          </div>
        )}
        {!empty && (
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <XAxis
                dataKey="t"
                type="number"
                domain={['dataMin', 'dataMax']}
                scale="time"
                tickFormatter={t => new Date(t).toLocaleTimeString()}
                tick={{ fontSize: 11 }}
                stroke="hsl(var(--muted-foreground))"
              />
              <YAxis
                tickFormatter={v => `${v}ms`}
                tick={{ fontSize: 11 }}
                stroke="hsl(var(--muted-foreground))"
                width={48}
                domain={['auto', 'auto']}
              />
              <CartesianGrid
                strokeDasharray="3 3"
                stroke="hsl(var(--muted-foreground) / 0.15)"
                vertical={false}
              />
              <Tooltip
                contentStyle={TOOLTIP_STYLE}
                labelFormatter={t => new Date(Number(t)).toLocaleTimeString()}
                formatter={(v: number) => ms(Number(v))}
              />
              {/* 渐变定义 */}
              <defs>
                {visibleSeries.map(s => (
                  <linearGradient key={s.name} id={`gradient-${s.name}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={s.color} stopOpacity={0.1} />
                    <stop offset="100%" stopColor={s.color} stopOpacity={0.02} />
                  </linearGradient>
                ))}
              </defs>
              {/* 面积填充 */}
              {visibleSeries.map(s => (
                <Area
                  key={`area-${s.name}`}
                  type="monotone"
                  dataKey={s.name}
                  fill={`url(#gradient-${s.name})`}
                  stroke="none"
                  isAnimationActive={false}
                />
              ))}
              {/* 线条：IPv4 实线、IPv6 虚线，颜色固定绑定运营商（电信蓝/移动绿/联通红） */}
              {visibleSeries.map(s => (
                <Line
                  key={`line-${s.name}`}
                  type="monotone"
                  dataKey={s.name}
                  name={s.label}
                  stroke={s.color}
                  strokeWidth={2}
                  strokeDasharray={s.ipVersion === 'v6' ? '5 3' : undefined}
                  dot={false}
                  activeDot={{ r: 5 }}
                  connectNulls
                  isAnimationActive={false}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        )}
        {!empty && loading && (
          <div className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
        )}
      </div>

      {stats.length > 0 && (
        <div className="mt-3 border-t pt-3">
          <div className="flex items-center px-2 pb-1 text-[11px] text-muted-foreground">
            <span className="flex-1">来源</span>
            <span className="w-20 text-right">平均延迟</span>
            <span className="w-16 text-right">抖动</span>
            <span className="w-14 text-right">丢包率</span>
          </div>
          <div className="space-y-0.5">
            {stats.map(s => (
              <LatencyStatsRow
                key={s.name}
                stat={s}
                hidden={hidden.has(s.name)}
                onToggle={() => toggle(s.name)}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function LatencyStatsRow({
  stat,
  hidden,
  onToggle,
}: {
  stat: LatencyStats
  hidden: boolean
  onToggle: () => void
}) {
  const { name, label, color, ipVersion, avg, jitter, lossRate } = stat
  const isV6 = ipVersion === 'v6'

  return (
    <div
      onClick={onToggle}
      title={name !== label ? name : undefined}
      className={cn(
        'flex items-center px-2 py-1 rounded-md text-xs cursor-pointer select-none transition-opacity hover:bg-muted/60',
        hidden && 'opacity-35',
      )}
    >
      <span className="flex items-center gap-2 flex-1 min-w-0">
        <svg width="20" height="6" viewBox="0 0 20 6" className="shrink-0" aria-hidden="true">
          <line
            x1="0"
            y1="3"
            x2="20"
            y2="3"
            stroke={color}
            strokeWidth="2"
            strokeDasharray={isV6 ? '4 2.5' : undefined}
            strokeLinecap={isV6 ? undefined : 'round'}
          />
        </svg>
        <span className="truncate">{label}</span>
      </span>
      <span className="w-20 text-right tabular-nums font-mono">
        {avg != null ? ms(avg) : '—'}
      </span>
      <span className="w-16 text-right tabular-nums font-mono">
        {jitter != null ? ms(jitter) : '—'}
      </span>
      <span
        className={cn(
          'w-14 text-right tabular-nums font-mono',
          lossRate >= 5 && 'text-red-500 font-medium',
        )}
      >
        {lossRate.toFixed(1)}%
      </span>
    </div>
  )
}

function CostSection({ meta }: { meta: NodeMeta }) {
  const days = remainingDays(meta.expireTime)
  const value = remainingValue(meta)
  const progress = cycleProgress(meta)
  const unit = meta.priceUnit || '$'

  let daysLabel: string
  let daysClass = ''
  if (days == null) daysLabel = '未设置'
  else if (days < 0) {
    daysLabel = `已过期 ${Math.abs(days)} 天`
    daysClass = 'text-red-500'
  } else if (days <= 7) {
    daysLabel = `${days} 天`
    daysClass = 'text-red-500'
  } else if (days <= 30) {
    daysLabel = `${days} 天`
    daysClass = 'text-orange-500'
  } else {
    daysLabel = `${days} 天`
  }

  const barColor =
    days == null || days < 0
      ? 'bg-muted-foreground/40'
      : days <= 7
        ? 'bg-red-500'
        : days <= 30
          ? 'bg-orange-500'
          : 'bg-emerald-500'

  return (
    <Section title="费用">
      <KV k="月费" v={meta.price > 0 ? `${unit}${meta.price} / ${meta.priceCycle} 天` : null} />
      <KV k="到期" v={meta.expireTime || null} />
      <KV k="剩余" v={<span className={daysClass}>{daysLabel}</span>} />
      <KV k="剩余价值" v={meta.price > 0 ? `${unit}${value.toFixed(2)}` : null} />

      {meta.expireTime && days != null && (
        <div className="mt-3 h-1.5 w-full rounded-full bg-muted overflow-hidden">
          <div
            className={cn('h-full rounded-full transition-all', barColor)}
            style={{ width: `${progress}%` }}
          />
        </div>
      )}
    </Section>
  )
}
