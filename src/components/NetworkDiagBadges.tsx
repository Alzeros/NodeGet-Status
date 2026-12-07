import { Badge } from './ui/badge'
import { cn } from '../utils/cn'
import type { LatencyDim, NetworkDiagnosis } from '../utils/latencySummary'

export interface NetworkDiagBadgesProps {
  diagnosis?: NetworkDiagnosis
  compact?: boolean
  onSelectDim?: (dim: LatencyDim) => void
  className?: string
}

/**
 * 仅在跨维度诊断出 TCP 异常时浮出的诊断徽章，健康节点不渲染任何内容。
 */
export function NetworkDiagBadges({
  diagnosis,
  compact = false,
  onSelectDim,
  className,
}: NetworkDiagBadgesProps) {
  if (!diagnosis || diagnosis.level === 'ok' || !diagnosis.label) return null

  const isBlocked = diagnosis.level === 'tcp_blocked'
  const diagColor = isBlocked
    ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/25'
    : 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/25'
  const sizeClass = compact ? 'text-[10px] px-1 py-0' : 'text-[10px] px-1.5 py-0'

  return (
    <span className={cn('inline-flex flex-wrap items-center gap-1 shrink-0', className)}>
      {onSelectDim ? (
        <button
          type="button"
          onClick={e => {
            e.preventDefault()
            e.stopPropagation()
            onSelectDim('v4_tcp')
          }}
          title={diagnosis.detail ? `${diagnosis.detail}（点击查看 IPv4 TCP）` : '点击查看 IPv4 TCP'}
          className={cn(
            'inline-flex items-center rounded-full border font-medium leading-tight transition-opacity hover:opacity-80',
            sizeClass,
            diagColor,
          )}
        >
          {diagnosis.label}
        </button>
      ) : (
        <Badge
          variant="outline"
          title={diagnosis.detail ?? undefined}
          className={cn('font-medium leading-tight', sizeClass, diagColor)}
        >
          {diagnosis.label}
        </Badge>
      )}
      {diagnosis.v6Available &&
        (onSelectDim ? (
          <button
            type="button"
            onClick={e => {
              e.preventDefault()
              e.stopPropagation()
              onSelectDim('v6_tcp')
            }}
            title="IPv4 TCP 异常，但 IPv6 TCP 仍正常可达（点击查看 IPv6 TCP）"
            className={cn(
              'inline-flex items-center rounded-full border font-medium leading-tight transition-opacity hover:opacity-80 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/25',
              sizeClass,
            )}
          >
            v6 可用
          </button>
        ) : (
          <Badge
            variant="outline"
            title="IPv4 TCP 异常，但 IPv6 TCP 仍正常可达"
            className={cn(
              'font-medium leading-tight bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/25',
              sizeClass,
            )}
          >
            v6 可用
          </Badge>
        ))}
    </span>
  )
}
