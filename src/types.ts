export interface NodeMeta {
  name: string
  region: string
  tags: string[]
  hidden: boolean
  virtualization: string
  lat: number | null
  lng: number | null
  order: number
  price: number
  priceUnit: string
  priceCycle: number
  expireTime: string
  trafficLimit?: number
  trafficResetDay: number
  /**
   * 流量计费口径。dual（默认）= 双向合计计入额度；max = 单向计费，
   * 取上/下行较大者计入额度（商家给的 limit 是单向额度）。
   * 主控 metadata 字段：metadata_traffic_billing_mode = "max"
   */
  trafficBillingMode: TrafficBillingMode
}

export type TrafficBillingMode = 'dual' | 'max'

export interface StaticSystem {
  system_name?: string
  system_host_name?: string
  system_kernel?: string
  system_kernel_version?: string
  system_os_version?: string
  system_os_long_version?: string
  distribution_id?: string
  arch?: string
  virtualization?: string
  cpu_arch?: string
  system_version?: string
}

export interface StaticCpu {
  brand?: string
  per_core?: { id: number; brand: string; frequency: number }[]
  physical_cores?: number
  logical_cores?: number
}

export interface StaticData {
  uuid?: string
  timestamp?: number
  system?: StaticSystem
  cpu?: StaticCpu
  gpu?: unknown[]
}

export interface DynamicSummary {
  uuid: string
  timestamp: number
  cpu_usage?: number
  used_memory?: number
  total_memory?: number
  available_memory?: number
  used_swap?: number
  total_swap?: number
  total_space?: number
  available_space?: number
  receive_speed?: number
  transmit_speed?: number
  total_received?: number
  total_transmitted?: number
  read_speed?: number
  write_speed?: number
  load_one?: number
  load_five?: number
  load_fifteen?: number
  uptime?: number
  boot_time?: number
  process_count?: number
  tcp_connections?: number
  udp_connections?: number
}

export interface HistorySample {
  t: number
  cpu: number | null
  mem: number | null
  disk: number | null
  netIn: number
  netOut: number
}

export interface Node {
  uuid: string
  source: string
  online: boolean
  meta: NodeMeta
  static: StaticData
  dynamic: DynamicSummary | null
  history: HistorySample[]
  monthlyTraffic?: MonthlyTraffic
  /**
   * 固定 UTC+8 今日窗口。cycleId 存 YYYY-MM-DD，只读取 metadata_traffic_window.dayUtc8。
   * 过期/未来窗口及尚未更新的 Worker 均为 undefined，不回退旧 day。
   */
  dailyTraffic?: MonthlyTraffic
  /** 主控原时区的自然月窗口用量，cycleId 存 YYYY-MM，不随 UTC+8 日统计改变。 */
  calendarMonthTraffic?: MonthlyTraffic
  /** 固定 UTC+8 日历史，按日期升序；图表只使用已结束日，今天看 dailyTraffic。 */
  dailyHistory?: DailyTrafficDay[]
}

/**
 * 一个 UTC+8 自然日的流量，由采样 Worker 写入 metadata_traffic_daily_utc8。
 * partial：边界采样缺失或只覆盖部分时段；reset：检测到计数器归零，部分用量无法恢复。
 */
export interface DailyTrafficDay {
  id: string
  received: number
  transmitted: number
  partial?: boolean
  reset?: boolean
}

export interface MonthlyTraffic {
  /** 窗口标识：计费周期桶存周期起始日，自然日/自然月桶存 YYYY-MM-DD / YYYY-MM */
  cycleId: string
  received: number
  transmitted: number
  lastReceived?: number
  lastTransmitted?: number
  total: number
  /** 计费口径用量：dual = total（双向），max = max(received, transmitted)。与 percent 同口径 */
  billed?: number
  limit?: number
  percent?: number
  startedAt: number
  updatedAt: number
  /** 仅 UTC+8 日窗口：同日载荷修订号，独立于真实采样 updatedAt；旧 Worker 可缺省。 */
  revision?: number
  /** UTC+8 日窗口的采样缺口/计数器重置标记；月与计费周期不受影响。 */
  partial?: boolean
  reset?: boolean
}

export interface ThemeConfig {
  "name": string
  "description":string
  "author"?: string
  "repository"?: string
  "dist_page"?: string;
  "user_preferences_form":{
    version:string,
    items:any[]
  },
  "version"?: string
  "license"?: string
}

export interface UserConfig {
  "user_preferences":{
    site_name?: string
    site_logo?: string
    footer?: string
  },
  site_tokens: { 
    name: string; 
    backend_url: string; 
    token: string 
  }[]
}

export type SiteConfig = ThemeConfig & UserConfig

export interface TaskQueryResult {
  task_id: number
  timestamp: number
  uuid: string
  success: boolean
  error_message?: string | null
  cron_source?: string
  task_event_type?: Record<string, string>
  task_event_result: Record<string, unknown> | null
}

export interface TaskQueryCondition {
  task_id?: number
  uuid?: string
  timestamp_from_to?: [number, number]
  timestamp_from?: number
  timestamp_to?: number
  is_success?: boolean
  is_failure?: boolean
  is_running?: boolean
  type?: string
  cron_source?: string
  limit?: number
  last?: null
}

export type View = 'nodes' | 'map' | 'stats'

/** 节点页的两种布局：卡片逐台浏览，表格一屏排查 */
export type NodeLayout = 'cards' | 'table'

export type SortDir = 'asc' | 'desc'

export type Sort =
  | 'default'
  | 'name'
  | 'region'
  | 'status'
  | 'latency'
  | 'cpu'
  | 'mem'
  | 'disk'
  | 'netIn'
  | 'netOut'
  | 'uptime'
  | 'traffic'
  | 'trafficPct'
  | 'expire'

export type LatencyType = 'ping' | 'tcp_ping'

export interface TokenLimitRule {
  scopes?: string[]
  permissions?: Array<Record<string, unknown>>
}

export interface TokenInfo {
  version?: number
  token_key?: string
  timestamp_from?: number | null
  timestamp_to?: number | null
  token_limit?: TokenLimitRule[]
  username?: string
}

export interface Usage {
  cpu?: number
  mem?: number
  memUsed: number
  memTotal: number
  disk?: number
  diskUsed: number
  diskTotal: number
  netIn?: number
  netOut?: number
  uptime?: number
  ts?: number
  trafficIn?: number
  trafficOut?: number
}
