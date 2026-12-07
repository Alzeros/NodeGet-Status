import { cn } from '../utils/cn'
import { LATENCY_DIMS, LATENCY_DIM_META, type LatencyDim } from '../utils/latencySummary'

const HINTS: Record<LatencyDim, string> = {
  v4_tcp: 'IPv4 TCP 探测：检测业务端口连通性与 GFW TCP 阻断',
  v4_icmp: 'IPv4 ICMP Ping：检测基础三网路由延迟与抖动',
  v6_tcp: 'IPv6 TCP 探测：检测双栈节点 IPv6 线路与端口可用性',
}

export interface LatencyDimToggleProps {
  value: LatencyDim
  onChange: (dim: LatencyDim) => void
  dims?: readonly LatencyDim[]
  size?: 'sm' | 'xs'
  availableDims?: Partial<Record<LatencyDim, boolean>>
  className?: string
}

/**
 * 局部网络探测维度切换器，与 LayoutToggle 保持一致的胶囊视觉语言。
 */
export function LatencyDimToggle({
  value,
  onChange,
  dims = LATENCY_DIMS,
  size = 'sm',
  availableDims,
  className,
}: LatencyDimToggleProps) {
  return (
    <div
      role="radiogroup"
      aria-label="网络探测维度"
      onClick={e => {
        e.preventDefault()
        e.stopPropagation()
      }}
      className={cn(
        'inline-flex items-center bg-secondary/40 p-0.5 shrink-0',
        size === 'xs' ? 'rounded-md' : 'rounded-lg',
        className,
      )}
    >
      {dims.map(dim => {
        const active = dim === value
        const unavailable = availableDims ? !availableDims[dim] : false
        return (
          <button
            key={dim}
            type="button"
            role="radio"
            aria-checked={active}
            title={HINTS[dim]}
            onClick={e => {
              e.preventDefault()
              e.stopPropagation()
              onChange(dim)
            }}
            className={cn(
              'inline-flex items-center font-medium whitespace-nowrap transition-colors',
              size === 'xs'
                ? 'rounded px-1.5 py-0.5 text-[10px] leading-tight'
                : 'rounded-md px-2.5 py-1 text-xs',
              active
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'text-muted-foreground hover:bg-secondary/80 hover:text-foreground',
              !active && unavailable && 'opacity-55',
            )}
          >
            {LATENCY_DIM_META[dim].shortLabel}
          </button>
        )
      })}
    </div>
  )
}
