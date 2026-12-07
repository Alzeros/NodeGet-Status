import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, Eye, EyeOff, Loader2, Server, SlidersHorizontal } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from './components/ui/alert'
import { useConfig } from './hooks/useConfig'
import { useNodes } from './hooks/useNodes'
import { useAdminAuth } from './hooks/useAdminAuth'
import { Background } from './components/Background'
import { Navbar } from './components/Navbar'
import { Footer } from './components/Footer'
import { GlobalStats, CircularProgress } from './components/GlobalStats'
import { NodeCard } from './components/NodeCard'
import { NodeTable } from './components/NodeTable'
import { LayoutToggle } from './components/LayoutToggle'
import { Search } from './components/Search'
import { SortMenu } from './components/SortMenu'
import { NodeDetail } from './components/NodeDetail'
import { StatsView } from './components/StatsView'
import { NodeCardSkeletonGrid } from './components/NodeCardSkeleton'
import { TagFilter } from './components/TagFilter'
import { RegionFilter } from './components/RegionFilter'
import { AdminUnlockModal } from './components/AdminUnlockModal'
import { NodeMetaEditor } from './components/NodeMetaEditor'
import { cn, getStatusColor } from './utils/cn'

const WorldMap = lazy(() =>
  import('./components/WorldMap').then(m => ({ default: m.WorldMap })),
)
import { useStableStatus } from './hooks/useStableStatus'
import { deriveUsage, displayName } from './utils/derive'
import { avgLatency } from './utils/latency'
import { pickNodeDefaultDim } from './utils/latencySummary'
import { remainingDays } from './utils/cost'
import { computeGlobalStats } from './utils/globalStats'
import { SORT_NATURAL_DIR } from './utils/tableSort'
import { isEnabledView } from './components/ViewToggle'
import type { Node, NodeLayout, Sort, SortDir, View } from './types'
import type { NodeStatusCategory } from './utils/stableStatus'

const DEFAULT_LOGO = `${import.meta.env.BASE_URL}logo.png`
const VIEW_KEY = 'nodeget.view'
const LAYOUT_KEY = 'nodeget.layout'
const SORT_KEY = 'nodeget.sort'
const SORT_DIR_KEY = 'nodeget.sortDir'

function initialView(): View {
  const v = localStorage.getItem(VIEW_KEY)
  return isEnabledView(v) ? v : 'nodes'
}

function initialLayout(): NodeLayout {
  const v = localStorage.getItem(LAYOUT_KEY)
  if (v === 'cards' || v === 'table') return v
  // 旧版把卡片/表格存成顶层视图：沿用用户上次停在哪种
  return localStorage.getItem(VIEW_KEY) === 'table' ? 'table' : 'cards'
}

function initialSort(): Sort {
  const v = localStorage.getItem(SORT_KEY)
  return v && v in SORT_NATURAL_DIR ? (v as Sort) : 'default'
}

function initialSortDir(): SortDir {
  const v = localStorage.getItem(SORT_DIR_KEY)
  if (v === 'asc' || v === 'desc') return v
  return SORT_NATURAL_DIR[initialSort()]
}

function readHash() {
  return decodeURIComponent(window.location.hash.slice(1)) || null
}

// 缺值节点无论升降序都沉底：升序看延迟时，没开监控的机器不该霸占榜首
function cmpNum(va: number | null | undefined, vb: number | null | undefined, asc: boolean) {
  const fa = va != null && Number.isFinite(va)
  const fb = vb != null && Number.isFinite(vb)
  if (!fa || !fb) return fa === fb ? 0 : fa ? -1 : 1
  return asc ? (va as number) - (vb as number) : (vb as number) - (va as number)
}

// 异常优先排序的严重度：告警类排在离线前——它们还活着、需要人马上处理
const SEVERITY: Record<NodeStatusCategory, number> = { normal: 0, offline: 1, warning: 2, risk: 3 }

export function App() {
  const { config, error: configError } = useConfig()
  const { nodes, errors, loading, pool, latencyBundles, metaHydrated, refreshNodeMeta } = useNodes(config)
  const admin = useAdminAuth(pool)
  const { counters: stableCounters, statuses: stableStatuses } = useStableStatus(nodes)
  const bandwidthHistoryRef = useRef<number[]>([])
  const trafficHistoryRef = useRef<number[]>([])
  const netInHistoryRef = useRef<number[]>([])

  const globalStats = useMemo(() => {
    const r = computeGlobalStats(nodes, stableStatuses)

    // 滚动历史窗口：实时带宽 / 周期流量 / 下行速率三条 Sparkline 的数据源。
    // 仅当值变化时入栈，满 20 点滚动淘汰。
    const bwHistory = bandwidthHistoryRef.current
    if (bwHistory.length === 0 || bwHistory[bwHistory.length - 1] !== r.totalBandwidth) {
      bwHistory.push(r.totalBandwidth)
      if (bwHistory.length > 20) bwHistory.shift()
    }
    const trHistory = trafficHistoryRef.current
    if (trHistory.length === 0 || trHistory[trHistory.length - 1] !== r.totalTraffic) {
      trHistory.push(r.totalTraffic)
      if (trHistory.length > 20) trHistory.shift()
    }
    const niHistory = netInHistoryRef.current
    if (niHistory.length === 0 || niHistory[niHistory.length - 1] !== r.totalNetIn) {
      niHistory.push(r.totalNetIn)
      if (niHistory.length > 20) niHistory.shift()
    }

    return r
  }, [nodes, stableStatuses])

  const [view, setView] = useState<View>(initialView)
  const [layout, setLayout] = useState<NodeLayout>(initialLayout)
  const [sort, setSort] = useState<Sort>(initialSort)
  const [sortDir, setSortDir] = useState<SortDir>(initialSortDir)
  const [query, setQuery] = useState('')
  const [activeTag, setActiveTag] = useState<string | null>(null)
  const [activeRegion, setActiveRegion] = useState<string | null>(null)
  const [activeStatus, setActiveStatus] = useState<NodeStatusCategory | null>(null)
  const [selected, setSelected] = useState<string | null>(readHash)
  const [regionsExpanded, setRegionsExpanded] = useState(true)
  const [statusExpanded, setStatusExpanded] = useState(true)
  // 移动端筛选面板默认收起：地区 chip 常有 10+ 个，展开会把节点卡挤出首屏
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false)
  const [showHidden, setShowHidden] = useState(true)
  const [unlockModal, setUnlockModal] = useState<{ open: boolean; source?: string; hint?: string | null }>({ open: false })
  const [editingUuid, setEditingUuid] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  // 地图是满幅视图：不占左侧筛选栏，筛选改用顶部折叠面板
  const fullBleed = view === 'map'

  // 解锁进入管理模式时默认开启「含隐藏」，方便编辑新机或找回隐藏节点
  const prevUnlockedRef = useRef(false)
  useEffect(() => {
    if (admin.unlocked && !prevUnlockedRef.current) setShowHidden(true)
    prevUnlockedRef.current = admin.unlocked
  }, [admin.unlocked])

  // 全局快捷键 Ctrl/Cmd + Shift + M 唤出管理员解锁弹窗（输入态不拦截）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.key.toLowerCase() !== 'm') return
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      e.preventDefault()
      setUnlockModal({ open: true })
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 3500)
    return () => clearTimeout(t)
  }, [toast])

  const includeHidden = admin.unlocked && showHidden

  const hiddenCount = useMemo(() => {
    let n = 0
    for (const item of nodes.values()) if (item.meta?.hidden) n++
    return n
  }, [nodes])

  useEffect(() => {
    localStorage.setItem(VIEW_KEY, view)
  }, [view])

  useEffect(() => {
    localStorage.setItem(LAYOUT_KEY, layout)
  }, [layout])

  useEffect(() => {
    localStorage.setItem(SORT_KEY, sort)
  }, [sort])

  useEffect(() => {
    localStorage.setItem(SORT_DIR_KEY, sortDir)
  }, [sortDir])

  useEffect(() => {
    if (selected) window.scrollTo({ top: 0, behavior: 'instant' })
  }, [selected])

  useEffect(() => {
    const onHash = () => setSelected(readHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => {
    const target = selected ? `#${encodeURIComponent(selected)}` : ''
    if (window.location.hash === target) return
    if (selected) {
      window.location.hash = encodeURIComponent(selected)
    } else {
      history.replaceState(null, '', window.location.pathname + window.location.search)
    }
  }, [selected])

  const allTags = useMemo(() => {
    const set = new Set<string>()
    for (const n of nodes.values()) {
      if (!includeHidden && n.meta?.hidden) continue
      for (const t of n.meta?.tags ?? []) set.add(t)
    }
    return [...set].sort()
  }, [nodes, includeHidden])

  const editorAllTags = useMemo(() => {
    const set = new Set<string>()
    for (const n of nodes.values()) {
      for (const t of n.meta?.tags ?? []) set.add(t)
    }
    return [...set].sort()
  }, [nodes])

  const regions = useMemo(() => {
    const map = new Map<string, number>()
    let total = 0
    for (const n of nodes.values()) {
      if (!includeHidden && n.meta?.hidden) continue
      total++
      const code = n.meta?.region?.trim().toUpperCase()
      if (!code || !/^[A-Z]{2}$/.test(code)) continue
      map.set(code, (map.get(code) ?? 0) + 1)
    }
    const list = [...map.entries()]
      .map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
    return { list, total }
  }, [nodes, includeHidden])

  useEffect(() => {
    if (activeTag && !allTags.includes(activeTag)) setActiveTag(null)
  }, [allTags, activeTag])

  useEffect(() => {
    if (activeRegion && !regions.list.some(r => r.code === activeRegion)) setActiveRegion(null)
  }, [regions, activeRegion])

  // 搜索框只在节点页：分析和地图不显示它，也就不该被一个看不见的搜索词悄悄筛掉机器
  const activeQuery = view === 'nodes' ? query.trim().toLowerCase() : ''

  const list = useMemo(() => {
    let arr = [...nodes.values()].filter(n => includeHidden || !n.meta?.hidden)
    if (activeTag) arr = arr.filter(n => n.meta?.tags?.includes(activeTag))
    if (activeRegion) {
      arr = arr.filter(n => n.meta?.region?.trim().toUpperCase() === activeRegion)
    }
    if (activeStatus) {
      arr = arr.filter(n => (stableStatuses.get(n.uuid) ?? 'normal') === activeStatus)
    }

    const q = activeQuery
    if (q) {
      arr = arr.filter(n => {
        const hay = [
          n.uuid,
          n.source,
          n.meta?.name,
          n.meta?.region,
          n.meta?.virtualization,
          n.static?.system?.system_host_name,
          n.static?.system?.system_name,
          ...(n.meta?.tags ?? []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return hay.includes(q)
      })
    }

    const rank = new Map(regions.list.map((r, i) => [r.code, i]))
    // 延迟/到期在比较器里现算太浪费（延迟要扫 3×24 个块，到期要解析日期），先算好查表
    const latencyOf =
      sort === 'latency'
        ? new Map(
            arr.map(n => {
              const bundle = latencyBundles.get(n.uuid)
              return [n.uuid, avgLatency(bundle?.dims[pickNodeDefaultDim(bundle)])]
            }),
          )
        : null
    const daysOf =
      sort === 'expire'
        ? new Map(arr.map(n => [n.uuid, remainingDays(n.meta?.expireTime ?? '')]))
        : null

    const asc = sortDir === 'asc'

    return arr.sort((a, b) => {
      // "异常优先"是唯一让离线浮上来的排序：其余排序沿用离线沉底（与方向无关）
      if (sort !== 'status' && a.online !== b.online) return a.online ? -1 : 1

      const ua = deriveUsage(a)
      const ub = deriveUsage(b)
      let cmp = 0
      if (sort === 'cpu') cmp = cmpNum(ua.cpu, ub.cpu, asc)
      else if (sort === 'mem') cmp = cmpNum(ua.mem, ub.mem, asc)
      else if (sort === 'disk') cmp = cmpNum(ua.disk, ub.disk, asc)
      else if (sort === 'netIn') cmp = cmpNum(ua.netIn, ub.netIn, asc)
      else if (sort === 'netOut') cmp = cmpNum(ua.netOut, ub.netOut, asc)
      else if (sort === 'uptime') cmp = cmpNum(ua.uptime, ub.uptime, asc)
      else if (sort === 'traffic') cmp = cmpNum(a.monthlyTraffic?.total, b.monthlyTraffic?.total, asc)
      else if (sort === 'trafficPct')
        cmp = cmpNum(a.monthlyTraffic?.percent, b.monthlyTraffic?.percent, asc)
      else if (sort === 'status') {
        const sa = SEVERITY[stableStatuses.get(a.uuid) ?? 'normal']
        const sb = SEVERITY[stableStatuses.get(b.uuid) ?? 'normal']
        cmp = asc ? sa - sb : sb - sa
      }
      else if (sort === 'latency') cmp = cmpNum(latencyOf!.get(a.uuid), latencyOf!.get(b.uuid), asc)
      else if (sort === 'expire') cmp = cmpNum(daysOf!.get(a.uuid), daysOf!.get(b.uuid), asc)
      else if (sort === 'region') {
        const ar = rank.get(a.meta?.region?.trim().toUpperCase() || '')
        const br = rank.get(b.meta?.region?.trim().toUpperCase() || '')
        cmp = cmpNum(ar, br, asc)
      }
      else if (sort === 'name') {
        cmp = displayName(a).localeCompare(displayName(b))
        if (!asc) cmp = -cmp
      }
      else if (sort === 'default') {
        cmp = (a.meta?.order ?? 0) - (b.meta?.order ?? 0)
        if (!asc) cmp = -cmp
      }

      return cmp || displayName(a).localeCompare(displayName(b))
    })
  }, [nodes, includeHidden, activeQuery, activeTag, activeRegion, activeStatus, sort, sortDir, regions, stableStatuses, latencyBundles])

  // 大盘视图（分析/地图）严格保持仅统计公开节点，解锁前后统计口径不跳变
  const publicList = useMemo(() => list.filter(n => !n.meta?.hidden), [list])

  const filteredStatusCounts = useMemo(() => {
    let arr = [...nodes.values()].filter(n => includeHidden || !n.meta?.hidden)
    if (activeTag) arr = arr.filter(n => n.meta?.tags?.includes(activeTag))
    if (activeRegion) {
      arr = arr.filter(n => n.meta?.region?.trim().toUpperCase() === activeRegion)
    }
    const q = activeQuery
    if (q) {
      arr = arr.filter(n => {
        const hay = [
          n.uuid, n.source, n.meta?.name, n.meta?.region,
          n.meta?.virtualization, n.static?.system?.system_host_name,
          n.static?.system?.system_name, ...(n.meta?.tags ?? []),
        ].filter(Boolean).join(' ').toLowerCase()
        return hay.includes(q)
      })
    }
    const counts = { normal: 0, warning: 0, risk: 0, offline: 0 }
    for (const n of arr) {
      const cat = stableStatuses.get(n.uuid) ?? 'normal'
      counts[cat]++
    }
    return counts
  }, [nodes, includeHidden, activeTag, activeRegion, activeQuery, stableStatuses])

  const selectedNode = selected ? nodes.get(selected) || null : null
  const editingNode = editingUuid ? nodes.get(editingUuid) || null : null
  const allNodesList = useMemo(() => [...nodes.values()], [nodes])
  const siteSources = useMemo(
    () => (config?.site_tokens ?? []).map(t => t.name),
    [config],
  )
  const openEditor = useCallback((node: Node) => setEditingUuid(node.uuid), [])
  const canEditNode = useCallback((node: Node) => Boolean(admin.getSession(node.source)), [admin.getSession])
  const handleMetaSaved = useCallback(
    async (source: string, uuid: string, summary?: string) => {
      await refreshNodeMeta(source, uuid)
      if (summary) setToast(summary)
    },
    [refreshNodeMeta],
  )
  const onSort = (v: Sort, d: SortDir) => {
    setSort(v)
    setSortDir(d)
  }
  const clearFilters = () => {
    setQuery('')
    setActiveTag(null)
    setActiveRegion(null)
    setActiveStatus(null)
  }

  const changeView = (v: View) => setView(v)

  if (configError) {
    return (
      <div className="min-h-screen flex items-center justify-center p-8">
        <Alert variant="destructive" className="max-w-lg">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>加载 config.json 失败</AlertTitle>
          <AlertDescription>{String(configError.message || configError)}</AlertDescription>
        </Alert>
      </div>
    )
  }

  if (!config) {
    return (
      <div className="min-h-screen flex items-center justify-center text-muted-foreground">
        加载中…
      </div>
    )
  }

  const logo = config.user_preferences.site_logo || DEFAULT_LOGO
  const hasErrors = errors.length > 0
  const hasNodes = globalStats.totalCount > 0 || (includeHidden && nodes.size > 0)
  // uuid 列表已到但元数据未到：此时节点名只能显示 uuid 前 8 位，
  // 先用骨架屏顶住，避免"哈希 → 真实名"的闪烁。
  const hydrating = hasNodes && !metaHydrated
  const hasResults = list.length > 0
  const hasPublicResults = publicList.length > 0
  const noResults = hasNodes && !hydrating && (view === 'nodes' ? !hasResults : !hasPublicResults)
  const showInitialLoading = !hasNodes && loading && !hasErrors
  const showNoNodes = !hasNodes && (!loading || hasErrors)
  // 移动端折叠面板收起时，用角标提示当前生效的筛选条数
  const activeFilterCount = [activeRegion, activeTag, activeStatus].filter(Boolean).length
  const isFiltered = activeFilterCount > 0 || query.trim() !== ''
  const emptyState = (
    <div className="py-20 flex flex-col items-center gap-3 text-center text-muted-foreground">
      <div className="text-sm">暂无匹配节点</div>
      <button
        type="button"
        onClick={clearFilters}
        className="rounded-md border border-border px-3 py-1.5 text-xs text-foreground hover:bg-accent transition-colors"
      >
        清除筛选
      </button>
    </div>
  )

  return (
    <div className="min-h-screen flex flex-col">
      <Background />
      <Navbar
        siteName={config.user_preferences.site_name || '你没设置'}
        logo={logo}
        view={view}
        onView={changeView}
        adminUnlocked={admin.unlocked}
        onAdminStatusClick={() => setUnlockModal({ open: true })}
        onAdminLock={() => admin.lock()}
      />

      <main className="flex-1 w-full max-w-[1600px] mx-auto px-6 sm:px-8 lg:px-12 xl:px-16 py-6 sm:py-8">
        <div className="flex gap-6">
          {/* 左侧固定侧边栏 - 仅卡片视图、仅 lg 以上显示 */}
          {hasNodes && !fullBleed && (
            <aside className="hidden lg:block w-[260px] shrink-0">
              <div className="sticky top-[60px] space-y-3 max-h-[calc(100vh-80px)] overflow-y-auto sidebar-scroll pb-4">
                {/* 节点状态与地区筛选合并卡片 */}
                <div className="rounded-2xl p-4 bg-card text-card-foreground card-soft hover:translate-y-0">
                  <div className="flex items-center gap-2 mb-2">
                    <Server className="shrink-0 h-4 w-4 text-emerald-500" strokeWidth={1.5} />
                    <span className="text-[11px] text-muted-foreground font-medium">节点状态</span>
                  </div>
                  {(() => {
                    const statusColor = getStatusColor(globalStats.onlineCount, globalStats.totalCount)
                    return (
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-1">
                          <span className={cn("text-2xl font-bold tabular-nums", statusColor.text)}>
                            {globalStats.onlineCount}
                          </span>
                          <span className="text-lg text-gray-400 dark:text-gray-500 font-normal tabular-nums">/ {globalStats.totalCount}</span>
                        </div>
                        <CircularProgress
                          value={globalStats.totalCount > 0 ? globalStats.onlineCount / globalStats.totalCount : 0}
                          colorClass={statusColor.ring}
                          size={36}
                        />
                      </div>
                    )
                  })()}
                  <div className="flex items-center justify-between mt-1 text-[10px] text-muted-foreground/60 leading-none">
                    <span>Online</span>
                    <span>解锁地区: {globalStats.regionCount} 个</span>
                  </div>

                  {regions.list.length > 0 && (
                    <div className="mt-4 pt-4 border-t border-[#f0f0f0] dark:border-border/20">
                      <button
                        type="button"
                        onClick={() => setRegionsExpanded(e => !e)}
                        className="flex items-center justify-between w-full text-[11px] text-muted-foreground font-medium hover:text-foreground transition-colors group"
                      >
                        <span>地区筛选</span>
                        <ChevronDown className={cn("h-3.5 w-3.5 text-muted-foreground/60 group-hover:text-foreground transition-transform duration-200", regionsExpanded ? "rotate-0" : "-rotate-90")} />
                      </button>

                      <div className={cn(
                        "grid transition-[grid-template-rows,opacity,margin] duration-200 ease-in-out",
                        regionsExpanded ? "grid-rows-[1fr] opacity-100 mt-3" : "grid-rows-[0fr] opacity-0 pointer-events-none mt-0"
                      )}>
                        <div className="overflow-hidden">
                          <RegionFilter
                            regions={regions.list}
                            total={regions.total}
                            active={activeRegion}
                            onChange={setActiveRegion}
                            layout="vertical"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="mt-4 pt-4 border-t border-[#f0f0f0] dark:border-border/20">
                    <button
                      type="button"
                      onClick={() => setStatusExpanded(e => !e)}
                      className="flex items-center justify-between w-full text-[11px] text-muted-foreground font-medium hover:text-foreground transition-colors group"
                    >
                      <span>状态筛选</span>
                      <ChevronDown className={cn("h-3.5 w-3.5 text-muted-foreground/60 group-hover:text-foreground transition-transform duration-200", statusExpanded ? "rotate-0" : "-rotate-90")} />
                    </button>

                    <div className={cn(
                      "grid transition-[grid-template-rows,opacity,margin] duration-200 ease-in-out",
                      statusExpanded ? "grid-rows-[1fr] opacity-100 mt-3" : "grid-rows-[0fr] opacity-0 pointer-events-none mt-0"
                    )}>
                      <div className="overflow-hidden">
                        <div className="grid grid-cols-2 gap-1.5">
                          {([
                            { key: 'normal' as const, label: '正常', dot: 'bg-emerald-500' },
                            { key: 'warning' as const, label: '注意', dot: 'bg-amber-500' },
                            { key: 'risk' as const, label: '风险', dot: 'bg-rose-500' },
                            { key: 'offline' as const, label: '离线', dot: 'bg-gray-400' },
                          ]).map(({ key, label, dot }) => (
                            <button
                              key={key}
                              type="button"
                              onClick={() => setActiveStatus(activeStatus === key ? null : key)}
                              className={cn(
                                'flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg border border-transparent transition-all duration-200 w-full',
                                activeStatus === key
                                  ? 'bg-primary text-primary-foreground shadow-sm'
                                  : 'bg-secondary/40 text-foreground/80 hover:bg-secondary/80'
                              )}
                            >
                              <span className={cn("w-2 h-2 rounded-full shrink-0", activeStatus === key ? 'bg-white/80' : dot)} />
                              <span>{label}</span>
                              <span className="text-[10px] font-bold opacity-70 ml-auto">{filteredStatusCounts[key]}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <GlobalStats
                  onlineCount={globalStats.onlineCount}
                  totalCount={globalStats.totalCount}
                  totalNetIn={globalStats.totalNetIn}
                  totalNetOut={globalStats.totalNetOut}
                  totalTrafficIn={globalStats.totalTrafficIn}
                  totalTrafficOut={globalStats.totalTrafficOut}
                  regionCount={globalStats.regionCount}
                  bandwidthHistory={[...bandwidthHistoryRef.current]}
                  trafficHistory={[...trafficHistoryRef.current]}
                  netInHistory={[...netInHistoryRef.current]}
                  layout="vertical"
                  excludeOverview
                  excludeRegionCount
                />

                {allTags.length > 0 && (
                  <div className="rounded-2xl p-4 bg-card text-card-foreground card-soft hover:translate-y-0">
                    <h3 className="text-[11px] text-muted-foreground mb-2 font-medium">标签筛选</h3>
                    <TagFilter tags={allTags} active={activeTag} onChange={setActiveTag} />
                  </div>
                )}
              </div>
            </aside>
          )}

          {/* 右侧主内容区 */}
          <div className="flex-1 min-w-0">
            {!selectedNode ? (
              <div className="flex flex-col gap-6 animate-in fade-in duration-200">
                {/* 小屏幕下显示原始堆叠布局；满幅视图自带聚合信息，不再重复 */}
                {hasNodes && !fullBleed && (
                  <div className="lg:hidden">
                    <GlobalStats
                      onlineCount={globalStats.onlineCount}
                      totalCount={globalStats.totalCount}
                      totalNetIn={globalStats.totalNetIn}
                      totalNetOut={globalStats.totalNetOut}
                      totalTrafficIn={globalStats.totalTrafficIn}
                      totalTrafficOut={globalStats.totalTrafficOut}
                      regionCount={globalStats.regionCount}
                      bandwidthHistory={[...bandwidthHistoryRef.current]}
                      trafficHistory={[...trafficHistoryRef.current]}
                      netInHistory={[...netInHistoryRef.current]}
                    />
                  </div>
                )}
                {hasNodes && (
                  <div className={fullBleed ? undefined : 'lg:hidden'}>
                    {/* 地区/标签/状态三组筛选收进一个可折叠面板：移动端用它替代侧边栏，
                        地图这类满幅视图则在所有宽度下都用它。
                        地区 chip 常有 10+ 个，平铺会把内容挤到首屏之外。 */}
                    <button
                      type="button"
                      onClick={() => setMobileFiltersOpen(o => !o)}
                      className="flex items-center justify-between w-full text-xs text-muted-foreground font-medium hover:text-foreground transition-colors group"
                      aria-expanded={mobileFiltersOpen}
                    >
                      <span className="flex items-center gap-2">
                        <SlidersHorizontal className="h-3.5 w-3.5" />
                        <span>筛选</span>
                        {activeFilterCount > 0 && (
                          <span className="rounded-full bg-primary/15 text-primary px-1.5 py-0.5 text-[10px] font-semibold leading-none tabular-nums">
                            {activeFilterCount}
                          </span>
                        )}
                      </span>
                      <ChevronDown
                        className={cn(
                          'h-3.5 w-3.5 text-muted-foreground/60 group-hover:text-foreground transition-transform duration-200',
                          mobileFiltersOpen ? 'rotate-0' : '-rotate-90',
                        )}
                      />
                    </button>

                    <div
                      className={cn(
                        'grid transition-[grid-template-rows,opacity,margin] duration-200 ease-in-out',
                        mobileFiltersOpen
                          ? 'grid-rows-[1fr] opacity-100 mt-3'
                          : 'grid-rows-[0fr] opacity-0 pointer-events-none mt-0',
                      )}
                    >
                      <div className="overflow-hidden">
                        <div className="flex flex-col gap-4">
                          {regions.list.length > 0 && (
                            <div>
                              <div className="text-[11px] text-muted-foreground font-medium mb-2">地区</div>
                              <RegionFilter
                                regions={regions.list}
                                total={regions.total}
                                active={activeRegion}
                                onChange={setActiveRegion}
                                // 满幅视图的筛选条是横向的，窄栏才用竖排网格
                                layout={fullBleed ? 'horizontal' : 'vertical'}
                              />
                            </div>
                          )}

                          {allTags.length > 0 && (
                            <div>
                              <div className="text-[11px] text-muted-foreground font-medium mb-2">标签</div>
                              <TagFilter tags={allTags} active={activeTag} onChange={setActiveTag} />
                            </div>
                          )}

                          <div>
                            <div className="flex items-center justify-between mb-2">
                              <span className="text-[11px] text-muted-foreground font-medium">状态</span>
                              {activeStatus && (
                                <button
                                  type="button"
                                  onClick={() => setActiveStatus(null)}
                                  className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                                >
                                  清除
                                </button>
                              )}
                            </div>
                            <div className={cn(fullBleed ? 'flex flex-wrap gap-2' : 'grid grid-cols-2 gap-1.5')}>
                              {([
                                { key: 'normal' as const, label: '正常', dot: 'bg-emerald-500' },
                                { key: 'warning' as const, label: '注意', dot: 'bg-amber-500' },
                                { key: 'risk' as const, label: '风险', dot: 'bg-rose-500' },
                                { key: 'offline' as const, label: '离线', dot: 'bg-gray-400' },
                              ]).map(({ key, label, dot }) => (
                                <button
                                  key={key}
                                  type="button"
                                  onClick={() => setActiveStatus(activeStatus === key ? null : key)}
                                  className={cn(
                                    'flex items-center gap-1.5 px-2.5 py-1.5 text-xs border border-transparent transition-all duration-200',
                                    fullBleed ? 'rounded-full' : 'rounded-lg w-full',
                                    activeStatus === key
                                      ? 'bg-primary text-primary-foreground shadow-sm'
                                      : 'bg-secondary/40 text-foreground/80 hover:bg-secondary/80'
                                  )}
                                >
                                  <span className={cn("w-2 h-2 rounded-full shrink-0", activeStatus === key ? 'bg-white/80' : dot)} />
                                  <span>{label}</span>
                                  <span className="text-[10px] font-bold opacity-70 ml-auto tabular-nums">{filteredStatusCounts[key]}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {showInitialLoading && <NodeCardSkeletonGrid count={6} />}

                {hydrating && <NodeCardSkeletonGrid count={Math.min(nodes.size, 12)} />}

                {showNoNodes && (
                  <div className="py-20 text-center text-muted-foreground">暂无节点</div>
                )}

                {noResults && view !== 'nodes' && emptyState}

                {hasNodes && !hydrating && view === 'nodes' && (
                  <div className="flex flex-col gap-3">
                    {/* 搜索和排序只有这一页用得上，从导航栏挪到这里，和布局开关一排；
                        搜不到时这行也得在，不然没法改搜索词 */}
                    <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                      <Search value={query} onChange={setQuery} className="w-full sm:w-64 md:w-64" />
                      <SortMenu value={sort} dir={sortDir} onChange={onSort} align="left" />
                      {admin.unlocked && hiddenCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setShowHidden(v => !v)}
                          className={cn(
                            'inline-flex items-center gap-1.5 h-9 px-2.5 rounded-md border text-xs transition-colors',
                            showHidden
                              ? 'border-primary/40 bg-primary/10 text-primary font-medium'
                              : 'border-input bg-background text-muted-foreground hover:bg-accent hover:text-foreground',
                          )}
                          title={showHidden ? '点击仅看公开节点' : '点击同时显示隐藏节点'}
                        >
                          {showHidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                          <span>含隐藏 ({hiddenCount})</span>
                        </button>
                      )}
                      <span className="ml-auto text-xs text-muted-foreground tabular-nums">
                        {isFiltered ? `显示 ${list.length} / ${regions.total} 台` : `共 ${list.length} 台`}
                      </span>
                      <LayoutToggle value={layout} onChange={setLayout} />
                    </div>
                    {noResults ? (
                      emptyState
                    ) : layout === 'cards' ? (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                        {list.map(n => (
                          <NodeCard
                            key={n.uuid}
                            node={n}
                            latencyBundle={latencyBundles.get(n.uuid)}
                            status={stableStatuses.get(n.uuid)}
                            counters={stableCounters.get(n.uuid)}
                            onEdit={admin.getSession(n.source) ? openEditor : undefined}
                          />
                        ))}
                      </div>
                    ) : (
                      <NodeTable
                        nodes={list}
                        latencyBundles={latencyBundles}
                        statuses={stableStatuses}
                        counters={stableCounters}
                        sort={sort}
                        sortDir={sortDir}
                        onSort={onSort}
                        onOpen={setSelected}
                        showSource={(config.site_tokens?.length ?? 0) > 1}
                        canEdit={admin.unlocked ? canEditNode : undefined}
                        onEdit={admin.unlocked ? openEditor : undefined}
                      />
                    )}
                  </div>
                )}
                {hasPublicResults && !hydrating && view === 'stats' && (
                  <StatsView
                    nodes={publicList}
                    statuses={stableStatuses}
                    showSource={(config.site_tokens?.length ?? 0) > 1}
                  />
                )}
                {hasPublicResults && !hydrating && view === 'map' && (
                  <Suspense
                    fallback={
                      <div className="py-24 flex items-center justify-center text-sm text-muted-foreground">
                        <Loader2 className="h-5 w-5 animate-spin mr-2" /> 加载地图中…
                      </div>
                    }
                  >
                    <WorldMap
                      nodes={publicList}
                      statuses={stableStatuses}
                      onPickRegion={code => {
                        setActiveRegion(code)
                        changeView('nodes')
                      }}
                    />
                  </Suspense>
                )}

                {hasErrors && (
                  <Alert variant="warning">
                    <AlertTriangle className="h-4 w-4" />
                    <AlertTitle>{errors.length} 个后端错误</AlertTitle>
                    <AlertDescription>
                      <ul className="list-disc pl-5 space-y-1 mt-2">
                        {errors.map((e, i) => (
                          <li key={i}>
                            <b>{e.source}</b>：
                            {e.error instanceof Error ? e.error.message : String(e.error)}
                          </li>
                        ))}
                      </ul>
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            ) : (
              <NodeDetail
                node={selectedNode}
                onClose={() => {
                  setSelected(null)
                  window.scrollTo({ top: 0, behavior: 'instant' })
                }}
                showSource={(config.site_tokens?.length ?? 0) > 1}
                pool={pool}
                latencyBundle={latencyBundles.get(selectedNode.uuid)}
                status={stableStatuses.get(selectedNode.uuid)}
                counters={stableCounters.get(selectedNode.uuid)}
                onEdit={admin.getSession(selectedNode.source) ? () => openEditor(selectedNode) : undefined}
                suspended={Boolean(editingNode) || unlockModal.open}
              />
            )}
          </div>
        </div>
      </main>

      <Footer
        text={config.user_preferences.footer}
        repo={config.repository}
        dist_page={config.dist_page}
        adminUnlocked={admin.unlocked}
        onAdminClick={() => setUnlockModal({ open: true })}
      />

      {editingNode && (
        <NodeMetaEditor
          key={editingNode.uuid}
          node={editingNode}
          allNodes={allNodesList}
          allTags={editorAllTags}
          pool={pool}
          session={admin.getSession(editingNode.source)}
          suspended={unlockModal.open}
          onNeedUnlock={(source, hint) => setUnlockModal({ open: true, source, hint })}
          onInvalidateSession={(source, reason) => admin.invalidate(source, reason)}
          onSaved={handleMetaSaved}
          onClose={() => setEditingUuid(null)}
        />
      )}

      {unlockModal.open && (
        <AdminUnlockModal
          sources={siteSources}
          sessions={admin.sessions}
          initialSource={unlockModal.source}
          hint={unlockModal.hint ?? admin.notice}
          onUnlock={admin.unlock}
          onLock={admin.lock}
          onClose={() => {
            setUnlockModal({ open: false })
            admin.clearNotice()
          }}
        />
      )}

      {toast && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-[70] flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-card/95 backdrop-blur-md px-3.5 py-2.5 text-xs font-medium text-foreground shadow-lg animate-in fade-in slide-in-from-bottom-2 duration-200"
        >
          <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  )
}
