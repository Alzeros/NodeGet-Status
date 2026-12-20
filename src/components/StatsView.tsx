import { useEffect, useMemo, useState } from 'react'
import { Activity, ArrowLeftRight, Coins, ShieldAlert } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { bytes } from '../utils/format'
import { deriveUsage, displayName } from '../utils/derive'
import { remainingDays } from '../utils/cost'
import { cn, loadColor } from '../utils/cn'
import { Flag } from './Flag'
import { currencyCode, convert, getUsdRates } from '../utils/currency'
import { currentCycleId, localMonthId, msUntilNextReset, nextCycleStartId, resetCountdownLabel, utc8DateId } from '../utils/trafficCycle'
import { buildDailyBars, DAILY_CHART_DAYS } from '../utils/dailyTraffic'
import { DailyTrafficChart } from './DailyTrafficChart'
import type { Node } from '../types'
import type { NodeStatusCategory } from '../utils/stableStatus'

/*
 * 数据分析视图：纯前端聚合，数据源与其它视图同源（App 传入的 nodes）。
 * 视觉上走"排行榜 + 内嵌进度条"的密集列表，而不是稀疏的大画布柱状图——
 * 探针页一屏几十台机器，榜单比图表的信息密度高得多。
 * 榜单默认展示前 TOP_N 行、可滚动看全量：机器有几十台，硬截断会让第 11 名之后
 * 完全无法访问，而分析页恰恰是"找异常机器"的地方。
 */

const TOP_N = 10

/*
 * 榜单视口高度：行高 20px（排名徽章）+ 行距 8px，10 整行 = 272px，
 * 再露出第 11 行的上半截（约 292px）——固定高度容器最大的坑是"看不出能滚"，
 * 截半行比任何提示文案都直白。带列头的两个榜（成本/倒计时）把列头一起放进
 * 滚动区用 sticky 固定：列头和行同容器同宽，滚动条出现时天然对齐。
 */
const RANK_VIEW_H = 292

interface Props {
  nodes: Node[]
  statuses: Map<string, NodeStatusCategory>
  showSource: boolean
}

type Metric = 'cpu' | 'mem' | 'disk' | 'bandwidth'

const METRICS: { key: Metric; label: string }[] = [
  { key: 'cpu', label: 'CPU' },
  { key: 'mem', label: '内存' },
  { key: 'disk', label: '磁盘' },
  { key: 'bandwidth', label: '带宽' },
]

/*
 * 流量榜的四个口径。前两个是"共享时间窗"——每台机器统计的是同一个自然日/自然月，
 * 榜单横向可比；后两个来自各自的计费周期：
 *   cycle    看额度用了多少（可比性差：各家重置日不同，有的刚过 3 天有的已 28 天）
 *   cycleAvg 把周期用量摊成日均，抹掉周期长短差异，也能横向比
 * today/month 依赖主控采样 worker 写 metadata_traffic_window，cycle/cycleAvg 用老数据即可。
 */
type TrafficMode = 'today' | 'month' | 'cycle' | 'cycleAvg'

const TRAFFIC_MODES: {
  key: TrafficMode
  label: string
  subtitle: string
  note: string
}[] = [
  {
    key: 'today',
    label: '今日',
    subtitle: 'UTC+8 自然日 · 跨机器可比',
    note: '统计 UTC+8 当天零点至今的上下行合计，所有机器同一时间窗',
  },
  {
    key: 'month',
    label: '当月',
    subtitle: '自然月 · 跨机器可比',
    note: '统计本月 1 号至今的上下行合计，不看各家计费重置日',
  },
  {
    key: 'cycle',
    label: '本周期',
    subtitle: '按各自计费周期累计',
    note: '各机器重置日不同，周期已走的天数也不同——看额度用量准，横向比大小不准',
  },
  {
    key: 'cycleAvg',
    label: '周期日均',
    subtitle: '周期用量 ÷ 已统计天数',
    note: '把周期用量摊成每天多少，抹掉周期长短差异后再比',
  },
]

const DAY_MS = 86400000

/** 30 天内到期明细最多列出多少台：两列各 8 行，高度与同排另两栏大致齐平；超出的只报数量 */
const EXPIRE_LIST_MAX = 16

function Card({
  title,
  subtitle,
  children,
  className,
}: {
  title: string
  subtitle?: string
  children: React.ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'rounded-2xl p-4 sm:p-5 bg-card text-card-foreground card-soft hover:translate-y-0 flex flex-col',
        className,
      )}
    >
      <div className="flex items-baseline justify-between mb-3.5">
        <h3 className="text-sm font-semibold">{title}</h3>
        {subtitle && <span className="text-[11px] text-muted-foreground">{subtitle}</span>}
      </div>
      {children}
    </div>
  )
}

/** 图表里每行的名字：多主控时带来源前缀，单主控保持干净 */
function nodeLabel(n: Node, showSource: boolean) {
  const name = displayName(n)
  return showSource ? `${n.source}·${name}` : name
}

/** 地区代码：规整成两位大写字母，无效值返回 null（Flag 组件自身也会兜底） */
function regionOf(n: Node) {
  const code = n.meta?.region?.trim().toUpperCase()
  return code && /^[A-Z]{2}$/.test(code) ? code : null
}

/** 带宽值：上下行合计（与 GlobalStats 的 totalBandwidth 同口径） */
function bandwidthOf(n: Node) {
  const u = deriveUsage(n)
  return (u.netIn ?? 0) + (u.netOut ?? 0)
}

/**
 * 价格榜行数据。所有金额已折算到主币种（targetCurrency）的**月均**口径
 * （日成本 × 30），跨机器可比——不受各节点计费周期长短影响。
 * originalCost/originalUnit 保留原币种的月均值供 tooltip 展示。
 */
interface PriceRow {
  name: string
  region: string | null    // 两位地区码，名称旁的国旗用
  monthlyCost: number      // 月均花费（主币种，已折算）
  originalMonthly: number  // 原币种的月均花费
  originalUnit: string     // 原币种符号
  originalCycle: number    // 原计费周期（天），tooltip 展示"¥xx/90天"用
  originalPrice: number    // 原币种的整期价格
  remaining: number | null // 流量剩余额度（%），无 limit 时 null
}

function buildPriceData(
  visible: Node[],
  showSource: boolean,
  usdRates: Record<string, number>,
  target: string, // ISO 代码，折算目标
): PriceRow[] {
  const rows: PriceRow[] = []
  for (const n of visible) {
    const meta = n.meta
    if (!meta || meta.price <= 0 || !meta.priceCycle) continue
    const unit = meta.priceUnit || '$'
    const code = currencyCode(unit)
    const monthlyOriginal = (meta.price / meta.priceCycle) * 30
    const billed = n.monthlyTraffic?.billed ?? 0
    const limit = n.monthlyTraffic?.limit
    const usedPct = limit && limit > 0 ? (billed / limit) * 100 : null
    rows.push({
      name: nodeLabel(n, showSource),
      region: regionOf(n),
      monthlyCost: convert(monthlyOriginal, code, target, usdRates),
      originalMonthly: monthlyOriginal,
      originalUnit: unit,
      originalCycle: meta.priceCycle,
      originalPrice: meta.price,
      remaining: usedPct != null ? Math.max(0, 100 - usedPct) : null,
    })
  }
  // 按月均花费降序：钱花在哪一目了然
  rows.sort((a, b) => b.monthlyCost - a.monthlyCost)
  return rows
}

/**
 * 流量重置榜行数据。回答的是"这几天该把大流量任务交给谁"：
 *   倒计时 —— 距下次重置还有多久，越短说明额度越早作废（用不掉就白扔）
 *   剩余额度 —— 还能跑多少，光快刷新但已经见底了也没法用
 * 两个维度缺一不可，所以都要列出来，而不是只排倒计时。
 */
interface ResetRow {
  name: string
  region: string | null
  ms: number               // 距下次重置的毫秒数，排序键
  text: string             // 倒计时文案
  freeBytes: number | null // 本周期剩余额度（字节），未设额度时 null
  resetAt: string          // 下次重置日 YYYY-MM-DD
  cycleRange: string       // 本周期区间 MM-DD ~ MM-DD
  online: boolean
}

/** MM-DD，榜单/详情的周期区间用短格式 */
function mmdd(id: string) {
  return id.length >= 10 ? id.slice(5) : id
}

function buildResetData(visible: Node[], showSource: boolean, now: Date): ResetRow[] {
  const rows: ResetRow[] = []
  for (const n of visible) {
    const meta = n.meta
    const mt = n.monthlyTraffic
    const limit = mt?.limit ?? (meta?.trafficLimit && meta.trafficLimit > 0 ? meta.trafficLimit : undefined)
    // 不限量的机器没有"归零重算"这回事，倒计时对它毫无意义，直接排除
    if (!limit || limit <= 0) continue
    const resetDay = meta?.trafficResetDay ?? 1
    const ms = msUntilNextReset(resetDay, now)
    const billed = mt?.billed ?? 0
    rows.push({
      name: nodeLabel(n, showSource),
      region: regionOf(n),
      ms,
      text: resetCountdownLabel(ms),
      freeBytes: Math.max(0, limit - billed),
      resetAt: nextCycleStartId(resetDay, now),
      cycleRange: `${mmdd(currentCycleId(resetDay, now))} ~ ${mmdd(nextCycleStartId(resetDay, now))}`,
      online: n.online,
    })
  }
  // 快重置的在最前；离线的沉底——列了也用不上，别占住榜首位置
  rows.sort((a, b) => (a.online === b.online ? a.ms - b.ms : a.online ? -1 : 1))
  return rows
}

/** 倒计时紧迫度配色：与"到期"明细同一套语义（红=最近要处理，琥珀=一周内），弱化期用常规色 */
function resetCountdownClass(ms: number) {
  if (ms <= DAY_MS) return 'text-rose-600'
  if (ms <= 3 * DAY_MS) return 'text-amber-600'
  return 'text-foreground/80'
}

/** 排名徽章：前三名高亮，其余弱化 */
function RankBadge({ rank }: { rank: number }) {
  return (
    <span
      className={cn(
        'shrink-0 w-5 h-5 rounded-md text-[10px] font-bold tabular-nums flex items-center justify-center',
        rank <= 3 ? 'bg-primary/10 text-primary' : 'bg-secondary/60 text-muted-foreground/70',
      )}
    >
      {rank}
    </span>
  )
}

/**
 * 排行榜行：排名 + 国旗 + 名称 + 内嵌进度条 + 右对齐数值。
 * barPct 传 0~100；barClass 决定进度条颜色（百分比指标用 loadColor，其余用主题色）。
 * 布局用 grid：名称列 minmax(0,1fr) 自动吃剩余空间（窄屏收、宽屏放），
 * 数值列固定宽。之前的定宽 flex 方案在窄屏溢出、宽屏拖尾。
 */
function RankRow({
  rank,
  label,
  region,
  valueText,
  barPct,
  barClass,
  dim,
}: {
  rank: number
  label: string
  region?: string | null
  valueText: string
  barPct: number
  barClass: string
  dim?: boolean
}) {
  return (
    <div
      className={cn('grid items-center gap-2 group', dim && 'opacity-45')}
      style={{ gridTemplateColumns: '1.25rem minmax(0, 1fr) 3.5rem 4.5rem' }}
    >
      <RankBadge rank={rank} />
      <span className="flex items-center gap-1.5 text-xs min-w-0" title={label}>
        {region && <Flag code={region} className="shrink-0" />}
        <span className="truncate">{label}</span>
      </span>
      <div className="h-1.5 rounded-full bg-muted/80 overflow-hidden">
        <div
          className={cn('h-full rounded-full transition-all duration-500', barClass)}
          style={{ width: `${Math.min(100, Math.max(barPct, barPct > 0 ? 2 : 0))}%` }}
        />
      </div>
      <span className="text-right text-xs tabular-nums text-muted-foreground">
        {valueText}
      </span>
    </div>
  )
}

function KpiTile({
  icon: Icon,
  label,
  value,
  sub,
  subDetail,
  iconBg,
  valueClass,
}: {
  icon: LucideIcon
  label: string
  value: string
  sub?: string
  subDetail?: string
  iconBg: string
  valueClass?: string
}) {
  return (
    <div className="rounded-2xl p-4 bg-card text-card-foreground card-soft hover:translate-y-0 flex items-center gap-3.5">
      <div className={cn('shrink-0 w-10 h-10 rounded-xl flex items-center justify-center', iconBg)}>
        <Icon className="h-5 w-5" strokeWidth={1.75} />
      </div>
      <div className="min-w-0">
        <div className="text-[11px] text-muted-foreground">{label}</div>
        <div className={cn('text-xl font-bold tabular-nums leading-tight mt-0.5', valueClass)}>
          {value}
        </div>
        {sub && (
          <div
            className={cn('text-[10px] text-muted-foreground/70 mt-0.5', subDetail ? 'whitespace-normal break-words' : 'truncate')}
            title={subDetail ? `${sub} · ${subDetail}` : sub}
          >
            <div>{sub}</div>
            {subDetail && <div>{subDetail}</div>}
          </div>
        )}
      </div>
    </div>
  )
}

export function StatsView({ nodes, statuses, showSource }: Props) {
  const [metric, setMetric] = useState<Metric>('cpu')

  const visible = useMemo(() => nodes.filter(n => !n.meta?.hidden), [nodes])

  const kpi = useMemo(() => {
    let online = 0
    let totalIn = 0
    let totalOut = 0
    let trafficTotal = 0
    const statusCounts = { normal: 0, warning: 0, risk: 0, offline: 0 }
    const regions = new Map<string, { total: number; online: number }>()

    for (const n of visible) {
      const u = deriveUsage(n)
      if (n.online) {
        online++
        totalIn += u.netIn ?? 0
        totalOut += u.netOut ?? 0
      }
      trafficTotal += n.monthlyTraffic?.total ?? 0
      const cat = statuses.get(n.uuid) ?? 'normal'
      statusCounts[cat]++
      const code = n.meta?.region?.trim().toUpperCase() || '未知'
      const r = regions.get(code) || { total: 0, online: 0 }
      r.total++
      if (n.online) r.online++
      regions.set(code, r)
    }

    return {
      online,
      total: visible.length,
      totalIn,
      totalOut,
      trafficTotal,
      statusCounts,
      regions: [...regions.entries()]
        .map(([code, r]) => ({ code, ...r }))
        .sort((a, b) => b.total - a.total || a.code.localeCompare(b.code)),
    }
  }, [visible, statuses])

  const metricData = useMemo(() => {
    const items = visible.map(n => {
      const u = deriveUsage(n)
      const value =
        metric === 'cpu'
          ? u.cpu
          : metric === 'mem'
            ? u.mem
            : metric === 'disk'
              ? u.disk
              : bandwidthOf(n)
      return {
        uuid: n.uuid,
        name: nodeLabel(n, showSource),
        region: regionOf(n),
        value: value != null && Number.isFinite(value) ? value : 0,
        online: n.online,
      }
    })
    // 非在线节点沉底：榜单应反映"当前谁在吃资源"
    items.sort((a, b) => b.value - a.value || (a.online === b.online ? 0 : a.online ? -1 : 1))
    // 不截断：几十台机器只给看前 10 会让第 11 名之后彻底无法访问，
    // 展示高度由 rank-scroll 容器限住（默认约 10 行），其余滚动看
    return items
  }, [visible, metric, showSource])

  // 带宽榜的进度条按最大值归一；CPU/内存/磁盘天然是 0~100
  const metricMax = Math.max(...metricData.map(d => d.value), 1)

  // 窗口数据是否已就位，决定默认口径——worker 没更新时不该默认停在一张空榜上。
  // 不用 effect 纠正 state：数据晚到时这里自然重算，用户点过则以 trafficPick 为准
  const todayId = utc8DateId()
  const hasWindow = useMemo(
    () => ({
      today: visible.some(n => n.dailyTraffic?.cycleId === todayId),
      month: visible.some(n => n.calendarMonthTraffic),
    }),
    [visible, todayId],
  )
  const [trafficPick, setTrafficPick] = useState<TrafficMode | null>(null)
  const trafficMode: TrafficMode = trafficPick ?? (hasWindow.today ? 'today' : 'cycle')
  const trafficMeta = TRAFFIC_MODES.find(m => m.key === trafficMode) ?? TRAFFIC_MODES[0]

  const trafficData = useMemo(() => {
    const now = Date.now()
    const rows: { uuid: string; name: string; region: string | null; value: number }[] = []
    for (const n of visible) {
      const bucket =
        trafficMode === 'today'
          ? (n.dailyTraffic?.cycleId === todayId ? n.dailyTraffic : undefined)
          : trafficMode === 'month'
            ? n.calendarMonthTraffic
            : n.monthlyTraffic
      if (!bucket) continue
      let value = bucket.total
      if (trafficMode === 'cycleAvg') {
        // 分母取这份记录实际累计的时长，而不是周期总长——worker 中途上线时也算得对。
        // 不足 1 小时的新记录按 1 小时算，免得外推出天文数字
        value = bucket.total / (Math.max(now - bucket.startedAt, 3600_000) / DAY_MS)
      }
      if (value <= 0) continue
      rows.push({ uuid: n.uuid, name: nodeLabel(n, showSource), region: regionOf(n), value })
    }
    rows.sort((a, b) => b.value - a.value)
    return rows
  }, [visible, showSource, trafficMode, todayId])
  const trafficMax = Math.max(...trafficData.map(d => d.value), 1)

  // 今日固定 UTC+8；自然月仍展示主控原窗口，不随日统计迁移。
  const trafficWindowNote = useMemo(() => {
    if (trafficMode === 'today') return `统计窗口 ${todayId}（UTC+8）`
    if (trafficMode !== 'month') return ''
    const id = visible.find(n => n.calendarMonthTraffic)?.calendarMonthTraffic?.cycleId
    if (!id) return ''
    return id === localMonthId() ? `统计窗口 ${id}` : `统计窗口 ${id}（主控本地时区）`
  }, [visible, trafficMode, todayId])

  // 每日流量：已结束的日子来自 Worker 归档的历史，今天用实时窗口。
  const daily = useMemo(() => buildDailyBars(visible), [visible, todayId])

  // 流量重置倒计时榜。只看"有额度"的机器，与窗口数据无关，所以不受 worker 是否更新影响
  const resetRows = useMemo(
    () => buildResetData(visible, showSource, new Date()),
    [visible, showSource],
  )
  const resetStats = useMemo(() => {
    let within3 = 0
    let within7 = 0
    for (const r of resetRows) {
      if (r.ms <= 3 * DAY_MS) within3++
      if (r.ms <= 7 * DAY_MS) within7++
    }
    return { within3, within7 }
  }, [resetRows])
  // 上限同样放开：几十台设了额度的机器只列前 10 会把"下周该换谁"的那台藏起来。
  // 展示高度由 rank-scroll 容器限住，紧急的仍在前排，其余滚动可查。

  // 价格榜：scaleDays 决定展示折算（本周期=整期价格，日均/周均按日成本折算）
  // 汇率：确定主币种（本周期花费占比最高的币种），拉取 USD 基准汇率做交叉折算
  const [fx, setFx] = useState<{ rates: Record<string, number>; source: string; date: string } | null>(null)
  useEffect(() => {
    let cancelled = false
    getUsdRates().then(r => {
      if (!cancelled) setFx(r)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // 主币种：按原币种的本周期花费占比最大者（不经汇率，避免先有鸡还是先有蛋）
  const targetCurrency = useMemo(() => {
    const byCurrency = new Map<string, number>()
    for (const n of visible) {
      const meta = n.meta
      if (!meta || meta.price <= 0 || !meta.priceCycle) continue
      const code = currencyCode(meta.priceUnit || '$')
      byCurrency.set(code, (byCurrency.get(code) ?? 0) + meta.price)
    }
    let best = 'CNY'
    let bestTotal = -1
    for (const [code, total] of byCurrency) {
      if (total > bestTotal) {
        best = code
        bestTotal = total
      }
    }
    return best
  }, [visible])
  const targetSymbol = useMemo(() => {
    const map: Record<string, string> = {
      USD: '$', CNY: '¥', EUR: '€', GBP: '£', JPY: '¥', KRW: '₩', HKD: 'HK$', AUD: 'A$', CAD: 'C$', TWD: 'NT$', SGD: 'S$', INR: '₹',
    }
    return map[targetCurrency] || targetCurrency
  }, [targetCurrency])

  const priceData = useMemo(() => {
    if (!fx) return []
    return buildPriceData(visible, showSource, fx.rates, targetCurrency)
  }, [visible, showSource, fx, targetCurrency])
  // 月度总成本（主币种）+ 主币种符号；与榜单同口径（日成本×30）
  const monthlyCost = useMemo(() => {
    if (!fx) return { total: 0, count: 0 }
    let total = 0
    let count = 0
    for (const n of visible) {
      const meta = n.meta
      if (!meta || meta.price <= 0 || !meta.priceCycle) continue
      total += convert((meta.price / meta.priceCycle) * 30, currencyCode(meta.priceUnit || '$'), targetCurrency, fx.rates)
      count++
    }
    return { total, count }
  }, [visible, fx, targetCurrency])

  const expireBuckets = useMemo(() => {
    // 色板与排序理由见 global.css 的 --expire-*（暖=紧急 → 冷=安全，按相邻区分度定序）。
    // 颜色绑在桶上而不是绑在过滤后的下标上——空桶被 filter 掉时不能让剩下的重新上色
    const buckets = [
      { label: '已过期', min: -Infinity, max: 0, count: 0, color: 'var(--expire-1)' },
      { label: '7天内', min: 1, max: 7, count: 0, color: 'var(--expire-2)' },
      { label: '8~30天', min: 8, max: 30, count: 0, color: 'var(--expire-3)' },
      { label: '31~90天', min: 31, max: 90, count: 0, color: 'var(--expire-4)' },
      { label: '90天以上', min: 91, max: Infinity, count: 0, color: 'var(--expire-5)' },
    ]
    let withExpire = 0
    const expiring30: { name: string; region: string | null; days: number }[] = []
    for (const n of visible) {
      const days = remainingDays(n.meta?.expireTime ?? '')
      if (days == null) continue
      withExpire++
      if (days <= 30) {
        expiring30.push({ name: nodeLabel(n, showSource), region: regionOf(n), days })
      }
      for (const b of buckets) {
        if (days >= b.min && days <= b.max) {
          b.count++
          break
        }
      }
    }
    // 剩余天数升序：最紧急的排最前
    expiring30.sort((a, b) => a.days - b.days)
    return { buckets: buckets.filter(b => b.count > 0), withExpire, expiring30 }
  }, [visible, showSource])

  const abnormalCount = kpi.statusCounts.warning + kpi.statusCounts.risk + kpi.statusCounts.offline

  if (visible.length === 0) {
    return <div className="py-24 text-center text-sm text-muted-foreground">暂无节点数据</div>
  }

  return (
    <div className="flex flex-col gap-4">
      {/* KPI 行 */}
      <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
        <KpiTile
          icon={Activity}
          iconBg="bg-emerald-500/10 text-emerald-600"
          label="在线率"
          value={`${kpi.total ? Math.round((kpi.online / kpi.total) * 100) : 0}%`}
          sub={`${kpi.online} / ${kpi.total} 台在线`}
        />
        <KpiTile
          icon={ArrowLeftRight}
          iconBg="bg-blue-500/10 text-blue-600"
          label="实时带宽"
          value={bytes(kpi.totalIn + kpi.totalOut) + '/s'}
          sub={`↓${bytes(kpi.totalIn)} · ↑${bytes(kpi.totalOut)}`}
        />
        <KpiTile
          icon={Coins}
          iconBg="bg-amber-500/10 text-amber-600"
          label="月度成本"
          value={`${targetSymbol}${monthlyCost.total.toFixed(0)}`}
          sub={
            fx
              ? `${monthlyCost.count} 台计费 · 已按汇率折算`
              : '正在获取汇率…'
          }
          subDetail={fx ? `${fx.source} ${fx.date}` : undefined}
        />
        <KpiTile
          icon={ShieldAlert}
          iconBg={abnormalCount > 0 ? 'bg-amber-500/10 text-amber-600' : 'bg-emerald-500/10 text-emerald-600'}
          label="异常节点"
          value={String(abnormalCount)}
          sub={`注意 ${kpi.statusCounts.warning} · 风险 ${kpi.statusCounts.risk} · 离线 ${kpi.statusCounts.offline}`}
          valueClass={abnormalCount > 0 ? 'text-amber-600' : 'text-emerald-600'}
        />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
        {/* 资源占用榜：CPU/内存/磁盘/带宽 四个维度切换 */}
        <Card title="资源占用排行" subtitle={`默认前 ${TOP_N} · 可滚动 · 实时`} className="xl:col-span-3">
          <div className="flex flex-wrap gap-1.5 mb-3">
            {METRICS.map(m => (
              <button
                key={m.key}
                type="button"
                onClick={() => setMetric(m.key)}
                className={cn(
                  'px-2.5 py-1 text-xs rounded-full border border-transparent transition-all duration-200',
                  metric === m.key
                    ? 'bg-primary text-primary-foreground shadow-sm'
                    : 'bg-secondary/40 text-foreground/80 hover:bg-secondary/80',
                )}
              >
                {m.label}
              </button>
            ))}
          </div>
          <div className="rank-scroll flex flex-col gap-2" style={{ maxHeight: RANK_VIEW_H }}>
            {metricData.map((d, i) => {
              const isPct = metric !== 'bandwidth'
              return (
                <RankRow
                  key={d.uuid}
                  rank={i + 1}
                  label={d.name}
                  region={d.region}
                  dim={!d.online}
                  barPct={isPct ? d.value : (d.value / metricMax) * 100}
                  barClass={isPct ? loadColor(d.value) : 'bg-primary'}
                  valueText={isPct ? `${d.value.toFixed(1)}%` : bytes(d.value) + '/s'}
                />
              )
            })}
          </div>
          <div className="text-[10px] text-muted-foreground/70 mt-3">
            {metric === 'bandwidth'
              ? '按上下行速率之和排序，条长相对榜首归一'
              : '条色随负载变化：绿 <70% · 琥珀 70~90% · 红 ≥90%；非在线节点降透明度'}
          </div>
        </Card>

        {/* 成本榜：钱花在哪（月均，跨周期可比）+ 花得值不值（剩余量）。
            不画花费进度条：金额已降序排列，条长只是把右边的数字重复一遍，
            且 Top 10 金额接近时条长全挤在 85%~100%，零信息量。 */}
        <Card title="成本排行" subtitle={`默认前 ${TOP_N} · 可滚动 · 月均花费降序`} className="xl:col-span-2">
          {priceData.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground py-12">
              {fx ? '未配置价格的节点' : '正在获取汇率…'}
            </div>
          ) : (
            <>
              {/* 列头与行同容器：滚动条出现时列宽收缩，分开放会错列。
                  sticky 让列头在滚动时留在顶上，背景色盖住滚过去的行 */}
              <div className="rank-scroll flex flex-col gap-2 flex-1" style={{ maxHeight: RANK_VIEW_H }}>
                <div
                  className="rank-head grid items-center gap-2 text-[10px] text-muted-foreground/70"
                  style={{ gridTemplateColumns: '1.25rem minmax(0, 1fr) 3.5rem 5rem' }}
                >
                  <span />
                  <span>节点</span>
                  <span className="text-right" title="本周期剩余流量 ÷ 额度">
                    剩余
                  </span>
                  <span className="text-right">月均（占比）</span>
                </div>
                {priceData.map((d, i) => {
                  // 占比恒显示：省略规则（<1% 隐藏）曾导致同列忽有忽无
                  const share = monthlyCost.total > 0 ? (d.monthlyCost / monthlyCost.total) * 100 : 0
                  const r = d.remaining
                  return (
                    <div
                      key={d.name}
                      className="grid items-center gap-2"
                      style={{ gridTemplateColumns: '1.25rem minmax(0, 1fr) 3.5rem 5rem' }}
                    >
                      <RankBadge rank={i + 1} />
                      <span className="flex items-center gap-1.5 text-xs min-w-0" title={d.name}>
                        {d.region && <Flag code={d.region} className="shrink-0" />}
                        <span className="truncate">{d.name}</span>
                      </span>
                      <span className="flex justify-end">
                        {/* 剩余徽章：剩得少才是要警惕的（快超量/可能被刷），绿=余量充足是常态 */}
                        {r != null ? (
                          <span
                            className={cn(
                              'inline-block px-1.5 py-0.5 rounded text-[10px] tabular-nums font-semibold leading-none',
                              r <= 10
                                ? 'bg-rose-500/10 text-rose-600'
                                : r <= 30
                                  ? 'bg-amber-500/10 text-amber-600'
                                  : 'bg-emerald-500/10 text-emerald-600',
                            )}
                            title={`本周期流量剩余 ${r.toFixed(1)}%（≤10% 即将耗尽 · 10~30% 偏低 · >30% 充足）`}
                          >
                            {r.toFixed(1)}%
                          </span>
                        ) : (
                          <span className="text-[11px] tabular-nums text-muted-foreground/50" title="未设置流量额度">
                            —
                          </span>
                        )}
                      </span>
                      <span
                        className="text-xs tabular-nums font-semibold text-right whitespace-nowrap"
                        title={
                          currencyCode(d.originalUnit) === targetCurrency
                            ? `${d.originalUnit}${d.originalPrice.toFixed(2)} / ${d.originalCycle}天`
                            : `${d.originalUnit}${d.originalPrice.toFixed(2)} / ${d.originalCycle}天，按 ${fx?.source ?? ''} ${fx?.date ?? ''} 汇率折算`
                        }
                      >
                        {targetSymbol}
                        {d.monthlyCost >= 100 ? d.monthlyCost.toFixed(0) : d.monthlyCost.toFixed(2)}
                        <span className="text-muted-foreground/60 ml-1 text-[10px]">
                          ·{share.toFixed(1)}%
                        </span>
                      </span>
                    </div>
                  )
                })}
              </div>
            </>
          )}
          <div className="text-[10px] text-muted-foreground/70 mt-3">
            流量剩余 = 额度 − 本周期已用；月均 = 整期价格按周期天数折算，已统一换算为{targetSymbol}
            {fx && `（${fx.source} ${fx.date}）`}
          </div>
        </Card>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-5 gap-4">
        {/* 流量榜：自然日/自然月/计费周期/周期日均 四个口径切换 */}
        <Card title="流量排行" subtitle={`默认前 ${TOP_N} · 可滚动 · ${trafficMeta.subtitle}`} className="xl:col-span-3">
          <div className="flex flex-wrap gap-1.5 mb-3">
            {TRAFFIC_MODES.map(m => (
              <button
                key={m.key}
                type="button"
                onClick={() => setTrafficPick(m.key)}
                className={cn(
                  'px-2.5 py-1 text-xs rounded-full border border-transparent transition-all duration-200',
                  trafficMode === m.key
                    ? 'bg-primary text-primary-foreground shadow-sm'
                    : 'bg-secondary/40 text-foreground/80 hover:bg-secondary/80',
                )}
              >
                {m.label}
              </button>
            ))}
          </div>
          {trafficData.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-center text-sm text-muted-foreground py-12 px-4">
              {trafficMode === 'today' && !hasWindow.today
                ? '等待 UTC+8 日窗口更新；请确认所有主控已更新新版流量采样 Worker'
                : trafficMode === 'month' && !hasWindow.month
                  ? '该口径需要主控的流量采样 Worker 写入自然月窗口（scripts/monthly-traffic-worker.js），更新 Worker 后从那时起累计'
                  : '暂无流量数据'}
            </div>
          ) : (
            <div className="rank-scroll flex flex-col gap-2" style={{ maxHeight: RANK_VIEW_H }}>
              {trafficData.map((d, i) => (
                <RankRow
                  key={d.uuid}
                  rank={i + 1}
                  label={d.name}
                  region={d.region}
                  barPct={(d.value / trafficMax) * 100}
                  // 主题色而非琥珀：琥珀在本项目是保留的警告色（loadColor 70~90%、
                  // 到期"7天内"桶、状态汇总的"注意"），用在纯量级榜单上是挪用语义。
                  // 与资源榜"带宽"档同色——两者是同一种编码任务（字节量级，无状态含义）
                  barClass="bg-primary"
                  valueText={trafficMode === 'cycleAvg' ? `${bytes(d.value)}/天` : bytes(d.value)}
                />
              ))}
            </div>
          )}
          <div className="text-[10px] text-muted-foreground/70 mt-3">
            {trafficMeta.note}
            {trafficData.length > 0 && ' · 条长相对榜首归一'}
            {trafficWindowNote && ` · ${trafficWindowNote}`}
          </div>
        </Card>

        {/* 流量刷新倒计时：回答"这几天把大流量任务交给谁"。
            快重置（额度即将作废）+ 还有余额（吃得下）才是目标机器，两个维度都列出来，
            但不合成"可用分数"——加权分会把判断依据藏起来，让人只能信一个来路不明的排名。
            只按倒计时升序，离线的沉底。 */}
        <Card
          title="流量刷新倒计时"
          subtitle={
            resetRows.length === 0
              ? '未设置流量额度'
              : `3天内 ${resetStats.within3} 台 · 7天内 ${resetStats.within7} 台`
          }
          className="xl:col-span-2"
        >
          {resetRows.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-center text-sm text-muted-foreground py-12 px-4">
              节点均未设置流量额度
            </div>
          ) : (
            <>
              {/* 列头与行同容器（滚动条占宽时列头不跑偏）；sticky 保持列头在顶。
                  两个数值列（倒计时/剩余）不标名字，就会被当成同一件事 */}
              <div className="rank-scroll flex flex-col gap-2 flex-1" style={{ maxHeight: RANK_VIEW_H }}>
                <div
                  className="rank-head grid items-center gap-2 text-[10px] text-muted-foreground/70"
                  style={{ gridTemplateColumns: '1.25rem minmax(0, 1fr) 4.5rem 4.5rem' }}
                >
                  <span />
                  <span>节点</span>
                  <span className="text-right">倒计时</span>
                  <span className="text-right" title="额度 − 本周期已用">
                    剩余
                  </span>
                </div>
                {resetRows.map((d, i) => (
                  <div
                    key={d.name}
                    className={cn('grid items-center gap-2', !d.online && 'opacity-45')}
                    style={{ gridTemplateColumns: '1.25rem minmax(0, 1fr) 4.5rem 4.5rem' }}
                    title={`${d.name} · 周期 ${d.cycleRange} · ${d.resetAt} 00:00 重置`}
                  >
                    <RankBadge rank={i + 1} />
                    <span className="flex items-center gap-1.5 text-xs min-w-0">
                      {d.region && <Flag code={d.region} className="shrink-0" />}
                      <span className="truncate">{d.name}</span>
                    </span>
                    <span
                      className={cn(
                        'text-right text-xs font-semibold tabular-nums whitespace-nowrap',
                        resetCountdownClass(d.ms),
                      )}
                    >
                      {d.text}
                    </span>
                    <span className="text-right text-[11px] tabular-nums text-muted-foreground whitespace-nowrap">
                      {d.freeBytes != null ? bytes(d.freeBytes) : '—'}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
          <div className="text-[10px] text-muted-foreground/70 mt-3">
            按距下次重置升序，全部有额度的机器可滚动查看 · 红 = 24 小时内、琥珀 = 3 天内 · 剩余 = 额度 −
            本周期已用
          </div>
        </Card>

        {/* 每日流量：整行通栏，30 根柱子看趋势；分机器的明细在上面的流量排行 */}
        <Card
          title="每日流量"
          subtitle={daily ? `近 ${DAILY_CHART_DAYS} 天 · 全部机器上下行合计` : '需要主控的采样 Worker'}
          className="xl:col-span-5"
        >
          <DailyTrafficChart data={daily} showSource={showSource} />
        </Card>

        {/* 到期与状态：整行宽度拆成三栏——分桶概览 | 30 天内明细 | 状态汇总。
            此前是"左右两栏 + 底部通栏状态条"，在 1400px 上分桶条被拉成长带、
            图例数字甩到标签几百像素开外、底部四个数字各自浮在一片空地中间。
            三栏切分让每组内容各自待在一个够窄的容器里，横向宽度才成为帮助而不是负担。 */}
        <Card
          title="到期与状态"
          subtitle={expireBuckets.withExpire === 0 ? '未设置到期时间' : '按剩余天数分桶'}
          className="xl:col-span-5"
        >
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-x-8 gap-y-6">
            {expireBuckets.withExpire === 0 ? (
              <div className="xl:col-span-10 flex items-center justify-center text-sm text-muted-foreground py-12">
                节点均未设置到期时间
              </div>
            ) : (
              <>
                {/* 栏一：分桶条 + 图例 */}
                <div className="xl:col-span-4">
                  <div className="text-[11px] text-muted-foreground font-medium mb-2">剩余天数分布</div>
                  {/* 堆叠条：一段一桶，宽度按占比。
                      段间留 2px 卡片底色：色相相邻时缝隙能划清边界，也是亮色下
                      琥珀/青绿低于 3:1 时要求的辅助编码之一。
                      百分比宽度加 gap 会溢出，交给 flex 默认的按比例收缩吸收 */}
                  <div className="flex h-3 gap-0.5 rounded-full overflow-hidden bg-muted/80">
                    {expireBuckets.buckets.map(b => (
                      <div
                        key={b.label}
                        className="h-full transition-all duration-500"
                        style={{
                          width: `${(b.count / expireBuckets.withExpire) * 100}%`,
                          // 只有 1 台的桶占比不到 3%，会被压成看不见的窄缝、还被外圈圆角吃掉半截——
                          // 而"7天内"恰恰是最该被看见的那个。给个下限，失真不到 1%
                          minWidth: '6px',
                          backgroundColor: b.color,
                        }}
                        title={`${b.label} ${b.count} 台`}
                      />
                    ))}
                  </div>
                  {/* 图例：色块、标签、数字紧挨成一组，整组再按行流排。
                      原先是两列网格 + 数字右对齐，在整行宽度下标签和它的数字隔着
                      大半个屏幕，读者得横着扫过去配对——右对齐带来的数值可比性，
                      在只有四五个桶且上方已有堆叠条的情况下并不值这个代价 */}
                  <div className="flex flex-wrap gap-x-5 gap-y-2 mt-4">
                    {expireBuckets.buckets.map(b => (
                      <span key={b.label} className="inline-flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: b.color }} />
                        <span className="text-xs text-muted-foreground">{b.label}</span>
                        <span className="text-xs font-bold tabular-nums">{b.count}</span>
                      </span>
                    ))}
                  </div>
                </div>

                {/* 栏二：30 天内到期明细，最紧急的在前（含已过期） */}
                <div className="xl:col-span-6">
                  <div className="text-[11px] text-muted-foreground font-medium mb-2">
                    30 天内到期 · {expireBuckets.expiring30.length} 台
                  </div>
                  {expireBuckets.expiring30.length === 0 ? (
                    <div className="flex items-center justify-center text-xs text-muted-foreground py-6">
                      30 天内无节点到期
                    </div>
                  ) : (
                    <>
                      {/* 多列流式（CSS columns）而不是网格：先填满左列再换右列，
                          "最紧急在最前"的读序才保得住；网格是逐行铺的，会把第 2 紧急的
                          甩到右边去。
                          定量截断代替滚动容器——原先 max-h-48 会把某一行拦腰切一半，
                          看着像渲染坏了，而且超出部分连"还有多少台"都不交代 */}
                      <div className="sm:columns-2 gap-x-6">
                        {expireBuckets.expiring30.slice(0, EXPIRE_LIST_MAX).map(e => (
                          <div key={e.name} className="flex items-center gap-2 text-xs mb-1.5 break-inside-avoid">
                            <span className="flex-1 min-w-0 flex items-center gap-1.5" title={e.name}>
                              {e.region && <Flag code={e.region} className="shrink-0" />}
                              <span className="truncate">{e.name}</span>
                            </span>
                            <span
                              className={cn(
                                'shrink-0 tabular-nums font-medium',
                                e.days <= 0 ? 'text-rose-600' : e.days <= 7 ? 'text-amber-600' : 'text-muted-foreground',
                              )}
                            >
                              {e.days <= 0 ? '已过期' : `${e.days} 天`}
                            </span>
                          </div>
                        ))}
                      </div>
                      {expireBuckets.expiring30.length > EXPIRE_LIST_MAX && (
                        <div className="text-[10px] text-muted-foreground/70 mt-1.5">
                          仅列出最紧急的 {EXPIRE_LIST_MAX} 台，还有{' '}
                          {expireBuckets.expiring30.length - EXPIRE_LIST_MAX} 台在 30 天内到期
                        </div>
                      )}
                    </>
                  )}
                </div>
              </>
            )}

            {/* 栏三：状态汇总。窄栏竖排，标签与数字仍在同一视线内；
                宽屏用左细线与到期内容分隔——它回答的是另一个问题（健康度，不是到期） */}
            <div className="xl:col-span-2 border-t border-border/40 pt-5 xl:border-t-0 xl:pt-0 xl:border-l xl:pl-8">
              <div className="text-[11px] text-muted-foreground font-medium mb-2">节点状态</div>
              <div className="flex flex-col gap-2">
                {([
                  { label: '正常', count: kpi.statusCounts.normal, cls: 'text-emerald-600', dot: 'bg-emerald-500' },
                  { label: '注意', count: kpi.statusCounts.warning, cls: 'text-amber-600', dot: 'bg-amber-500' },
                  { label: '风险', count: kpi.statusCounts.risk, cls: 'text-rose-600', dot: 'bg-rose-500' },
                  { label: '离线', count: kpi.statusCounts.offline, cls: 'text-muted-foreground', dot: 'bg-muted-foreground/50' },
                ]).map(s => (
                  <div key={s.label} className="flex items-center gap-2">
                    <span className={cn('w-2 h-2 rounded-full shrink-0', s.dot)} />
                    <span className="text-xs text-muted-foreground flex-1">{s.label}</span>
                    <span className={cn('text-sm font-bold tabular-nums', s.cls)}>{s.count}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </Card>
      </div>
    </div>
  )
}
