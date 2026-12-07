import { ArrowDown, ArrowUp, Clock, EyeOff, Info, Pencil, type LucideIcon } from 'lucide-react'
import { Badge } from './ui/badge'
import { Card } from './ui/card'
import { Progress } from './ui/progress'
import { Flag } from './Flag'
import { StatusDot } from './StatusDot'
import { DistroLogo } from './DistroLogo'
import { bytes, pct, relativeAge, uptime } from '../utils/format'
import { cpuLabel, deriveUsage, displayName, osLabel, virtLabel } from '../utils/derive'
import { daysUntilNextReset, nextCycleStartId } from '../utils/trafficCycle'
import { cn, loadColor } from '../utils/cn'
import type { IspKey } from '../utils/latency'
import {
  LATENCY_DIM_META,
  getAvailableLatencyDims,
  hasTracksData,
  pickNodeDefaultDim,
  type LatencyDim,
  type NodeLatencyBundle,
} from '../utils/latencySummary'
import { UptimeBar } from './UptimeBar'
import { LatencyDimToggle } from './LatencyDimToggle'
import { NetworkDiagBadges } from './NetworkDiagBadges'
import type { Node } from '../types'
import type { ReactNode } from 'react'
import { memo, useState } from 'react'
import type { NodeStatusCategory, AbnormalCounters } from '../utils/stableStatus'
import { getStatusReasons } from '../utils/stableStatus'

export interface NodeCardProps {
  node: Node
  latencyBundle?: NodeLatencyBundle
  status?: NodeStatusCategory
  counters?: AbnormalCounters
  onEdit?: (node: Node) => void
}

function nodeCardEqual(prev: NodeCardProps, next: NodeCardProps) {
  if (prev.status !== next.status) return false
  if (prev.latencyBundle !== next.latencyBundle) return false
  if (prev.counters !== next.counters) return false
  if (prev.onEdit !== next.onEdit) return false
  const pn = prev.node, nn = next.node
  return pn.uuid === nn.uuid
    && pn.online === nn.online
    && pn.dynamic === nn.dynamic
    && pn.monthlyTraffic === nn.monthlyTraffic
    && pn.meta === nn.meta
}

export const NodeCard = memo<NodeCardProps>(function NodeCard({
  node,
  latencyBundle,
  status,
  counters,
  onEdit,
}: NodeCardProps) {
  const [pickedDim, setPickedDim] = useState<LatencyDim | null>(null)
  const availableDims = getAvailableLatencyDims(latencyBundle)
  const defaultDim = pickNodeDefaultDim(latencyBundle)
  const activeDim: LatencyDim =
    pickedDim && hasTracksData(latencyBundle?.dims[pickedDim]) ? pickedDim : defaultDim
  const latencyTracks = latencyBundle?.dims[activeDim]
  const diagnosis = latencyBundle?.diagnosis
  const canSwitchDim = availableDims.length > 1
  // --- 动态变量占位符 ---
  const hostname = displayName(node)
  const osInfo = osLabel(node)
  const virtInfo = virtLabel(node)
  const flagCode = node.meta?.region
  const isOnline = node.online
  const tags = Array.isArray(node.meta?.tags) ? node.meta.tags : []

  // --- 使用率数据 ---
  const u = deriveUsage(node)
  const cpuInfo = cpuLabel(node)

  // --- 系统信息行 ---
  const systemInfo = [osInfo, virtInfo].filter(Boolean).join(' · ')

  // --- 网络质量行 ---
  const hasNetworkQuality = latencyTracks && (latencyTracks.cm || latencyTracks.cu || latencyTracks.ct)

  // --- 异常原因标签 ---
  const reasonBadges = (status === 'warning' || status === 'risk')
    ? getStatusReasons(node, counters)
    : []

  // --- 指标模板配置 (动态渲染) ---
  const monthlyTraffic = node.monthlyTraffic
  const trafficIn = monthlyTraffic?.received ?? 0
  const trafficOut = monthlyTraffic?.transmitted ?? 0
  const totalTraffic = trafficIn + trafficOut
  const trafficLimit = monthlyTraffic?.limit
  const trafficPercent = monthlyTraffic?.percent
  const trafficResetDay = node.meta?.trafficResetDay ?? 1
  const trafficResetIn = monthlyTraffic ? daysUntilNextReset(trafficResetDay) : null
  const isMaxBilling = node.meta?.trafficBillingMode === 'max'
  // X/limit 是「额度用了多少」，必须与进度条（percent）同口径——单向计费时用 max(上,下)，
  // 否则双向合计会虚高导致剩余额度失真。双向总量在 ↑↓ 里本就可见，title 再注明。
  const trafficBase =
    trafficLimit
      ? `${bytes(isMaxBilling ? monthlyTraffic?.billed ?? totalTraffic : totalTraffic)} / ${bytes(trafficLimit)}`
      : monthlyTraffic
        ? `周期: ${bytes(totalTraffic)}`
        : '等待定时采样'
  // 字符串版给 title；节点版给卡片内显示——天数那段必须走比例字体，
  // 等宽字体下「天」会按西文字符宽度补齐，把整行挤出卡片。
  const trafficDetail = trafficResetIn ? `${trafficBase} · ${trafficResetIn}` : trafficBase
  const trafficDetailNode: ReactNode = trafficResetIn ? (
    <>
      {trafficBase}
      <span className="font-sans font-medium text-foreground/70">
        <span className="mx-1 text-foreground/40">·</span>
        {trafficResetIn}
      </span>
    </>
  ) : (
    trafficBase
  )

  const resourceMetrics: ResourceMetricItem[] = [
    {
      id: 'cpu',
      label: 'CPU',
      value: u.cpu,
      detail: cpuInfo || null,
      detailTitle: cpuInfo || undefined,
    },
    {
      id: 'mem',
      label: '内存',
      value: u.mem,
      detail: u.memTotal ? `${bytes(u.memUsed)} / ${bytes(u.memTotal)}` : null,
    },
    {
      id: 'disk',
      label: '磁盘',
      value: u.disk,
      spacerNode: (
        <span>
          Swap: {bytes(node.dynamic?.used_swap)} / {bytes(node.dynamic?.total_swap)}
        </span>
      ),
      detail: u.diskTotal ? `${bytes(u.diskUsed)} / ${bytes(u.diskTotal)}` : null,
    },
    {
      id: 'traffic',
      label: '周期流量',
      valueNode: (
        <span title={trafficDetail}>
          <span className="text-emerald-500 font-sans">↑ {bytes(trafficOut)}</span>
          <span className="text-muted-foreground mx-1">|</span>
          <span className="text-blue-500 font-sans">↓ {bytes(trafficIn)}</span>
        </span>
      ),
      percent: trafficPercent,
      barClassName: loadColor(trafficPercent),
      detail: totalTraffic > 0 || trafficLimit || !monthlyTraffic ? trafficDetailNode : null,
      detailTitle: monthlyTraffic
        ? [
            isMaxBilling ? `单向计费：取上/下行较大者，双向累计 ${bytes(totalTraffic)}` : null,
            trafficLimit ? `上限 ${bytes(trafficLimit)}` : null,
            `周期: ${nextCycleStartId(trafficResetDay)} 00:00 重置`,
          ]
            .filter(Boolean)
            .join(' · ')
        : undefined,
    },

  ]

  return (
    <a href={`#${encodeURIComponent(node.uuid)}`} className="block">
      <Card
        className={cn(
          'p-4 flex flex-col gap-3',
          !isOnline && 'opacity-60',
          node.meta?.hidden && 'border-dashed opacity-75',
        )}
      >
        {/* Header */}
        <div className="flex items-center gap-2 flex-wrap">
          <StatusDot online={isOnline} status={status} />
          <DistroLogo node={node} className="w-5 h-5 shrink-0 object-contain" />
          <span className="font-semibold flex-1 min-w-0 truncate" title={hostname}>
            {hostname}
          </span>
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
          <Flag code={flagCode} className="shrink-0" />
          {onEdit && (
            <button
              type="button"
              onClick={e => {
                e.preventDefault()
                e.stopPropagation()
                onEdit(node)
              }}
              title="编辑元数据"
              aria-label={`编辑 ${hostname} 的元数据`}
              className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-primary transition-colors"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* System Info */}
        {systemInfo && (
          <div className="font-mono text-xs text-muted-foreground truncate" title={systemInfo}>
            {systemInfo}
          </div>
        )}

        {/* Resource Metrics */}
        <div className="flex flex-col gap-3.5">
          <div className="grid grid-cols-2 gap-x-4 gap-y-3">
            {resourceMetrics.map(m => (
              <ResourceRow
                key={m.id}
                label={m.label}
                valueNode={m.valueNode ?? <span className="tabular-nums">{pct(m.value)}</span>}
                percent={m.percent ?? m.value}
                barClassName={m.barClassName ?? loadColor(m.value)}
                barHeight={m.barHeight}
                detail={m.detail}
                detailTitle={m.detailTitle}
                align={m.align}
                stacked={m.id === 'traffic'}
                hasSpacer={m.id === 'disk'}
                spacerNode={m.spacerNode}
              />
            ))}
          </div>
          {/* 网络质量区域 — Uptime Robot 风格；仅开启多维探测的机器在卡片内显示切换 */}
          <div className="flex flex-col gap-[6px]">
            <div className="flex items-center justify-between gap-1.5 min-h-[20px]">
              <span className="text-xs text-muted-foreground truncate">
                {!canSwitchDim && availableDims.length === 1 && activeDim !== 'v4_icmp'
                  ? `网络质量 · ${LATENCY_DIM_META[activeDim].shortLabel} (24h)`
                  : '网络质量 (24h)'}
              </span>
              {canSwitchDim ? (
                <LatencyDimToggle
                  dims={availableDims}
                  value={activeDim}
                  onChange={setPickedDim}
                  size="xs"
                />
              ) : (
                <NetworkDiagBadges diagnosis={diagnosis} />
              )}
            </div>
            {canSwitchDim && diagnosis && diagnosis.level !== 'ok' && (
              <NetworkDiagBadges diagnosis={diagnosis} onSelectDim={setPickedDim} />
            )}
            {hasNetworkQuality ? (
              <div className="flex flex-col gap-[6px] w-full">
                {(['cm', 'cu', 'ct'] as IspKey[]).map(ispKey => {
                  const track = latencyTracks?.[ispKey]
                  const emptyBlocks: null[] = Array.from({ length: 24 }, () => null)
                  return (
                    <div key={ispKey} className="flex items-center gap-[6px]">
                      <span className="text-[10px] font-semibold text-muted-foreground w-7 shrink-0 text-center leading-none">
                        {track?.shortLabel ?? ispKey.toUpperCase()}
                      </span>
                      <div className="flex-1 min-w-0">
                        <UptimeBar
                          blocks={track?.blocks ?? emptyBlocks}
                          ispLabel={track?.label}
                          barHeight={10}
                          mode="latency"
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="h-[40px] flex items-center justify-center gap-1.5 text-muted-foreground/40">
                <Info className="h-3.5 w-3.5" />
                <span className="text-xs">此服务器未开启网络质量监控</span>
              </div>
            )}
          </div>
        </div>

        {/* Footer Stats */}
        <div className="pt-2.5 border-t border-dashed font-mono text-xs text-muted-foreground space-y-1.5">
          <div className="flex items-center gap-3">
            <Stat icon={ArrowDown} className="text-blue-500">{bytes(u.netIn || 0)}/s</Stat>
            <Stat icon={ArrowUp} className="text-emerald-500">{bytes(u.netOut || 0)}/s</Stat>
          </div>
          <div className="flex items-center gap-3">
            <Stat icon={Clock}>{uptime(u.uptime)}</Stat>
            <span className="ml-auto tabular-nums">{relativeAge(u.ts)}</span>
          </div>
        </div>

        {/* Tags */}
        {tags.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {tags.map(t => (
              <Badge key={t} variant="outline" className="text-[10px]">
                {t}
              </Badge>
            ))}
          </div>
        )}
      </Card>
    </a>
  )
})


// --- Sub Components ---

function Stat({ icon: Icon, children, className }: { icon: LucideIcon; children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1", className)}>
      <Icon className="h-3 w-3" />
      {children}
    </span>
  )
}

interface ResourceMetricItem {
  id: string
  label: string
  value?: number
  valueNode?: ReactNode
  percent?: number
  barClassName?: string
  barHeight?: string
  detail?: ReactNode | null
  detailTitle?: string
  align?: 'baseline' | 'start' | 'center'
  spacerNode?: ReactNode
}

function ResourceRow({
  label,
  valueNode,
  percent,
  barClassName,
  detail,
  detailTitle,
  barHeight = 'h-1.5',
  align = 'baseline',
  stacked = false,
  hasSpacer = false,
  spacerNode,
}: {
  label: string
  valueNode?: ReactNode
  percent?: number
  barClassName?: string
  detail?: ReactNode | null
  detailTitle?: string
  barHeight?: string
  align?: 'baseline' | 'start' | 'center'
  stacked?: boolean
  hasSpacer?: boolean
  spacerNode?: ReactNode
}) {
  const alignClass =
    align === 'start' ? 'items-start' : align === 'center' ? 'items-center' : 'items-baseline'
  return (
    <div className="min-w-0">
      {stacked ? (
        <div className="flex flex-col gap-0.5 text-xs w-full">
          <span className="text-muted-foreground shrink-0 whitespace-nowrap">{label}</span>
          <span className="text-left whitespace-nowrap overflow-hidden text-ellipsis">
            {valueNode}
          </span>
        </div>
      ) : (
        <div>
          <div className={cn('flex justify-between text-xs gap-2', alignClass)}>
            <span className="text-muted-foreground shrink-0 whitespace-nowrap">{label}</span>
            <span className="text-right whitespace-nowrap overflow-hidden text-ellipsis">
              {valueNode}
            </span>
          </div>
          {hasSpacer && (
            <div
              className={cn(
                'font-mono text-[11px] mt-0.5 text-muted-foreground/75 truncate',
                !spacerNode && 'select-none opacity-0',
              )}
            >
              {spacerNode || <>&nbsp;</>}
            </div>
          )}
        </div>
      )}
      {percent != null && (
        <Progress
          value={percent}
          indicatorClassName={barClassName || 'bg-muted-foreground/40'}
          className={cn('mt-1 w-full', barHeight)}
        />
      )}
      {detail && (
        <div
          className="font-mono text-[11px] text-muted-foreground mt-1 truncate"
          title={detailTitle}
        >
          {detail}
        </div>
      )}
    </div>
  )
}
