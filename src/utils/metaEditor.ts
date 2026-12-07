import type { NodeMeta, TrafficBillingMode } from '../types'
import { clampResetDay } from './trafficCycle'

/**
 * 允许前端管理员编辑的 15 个业务 metadata 白名单。
 * 严格排除 metadata_traffic_cycle:* / metadata_traffic_window / metadata_traffic_daily_utc8 等统计键。
 */
export const EDITABLE_META_KEYS = [
  'metadata_name',
  'metadata_region',
  'metadata_tags',
  'metadata_hidden',
  'metadata_virtualization',
  'metadata_latitude',
  'metadata_longitude',
  'metadata_order',
  'metadata_price',
  'metadata_price_unit',
  'metadata_price_cycle',
  'metadata_expire_time',
  'metadata_traffic_limit',
  'metadata_traffic_reset_day',
  'metadata_traffic_billing_mode',
] as const

export type EditableMetaKey = (typeof EDITABLE_META_KEYS)[number]

export type RawMetaMap = Partial<Record<EditableMetaKey, unknown>>

export const EDITABLE_META_LABELS: Record<EditableMetaKey, string> = {
  metadata_name: '节点名称',
  metadata_region: '地区代码',
  metadata_tags: '标签',
  metadata_hidden: '隐藏节点',
  metadata_virtualization: '虚拟化',
  metadata_latitude: '纬度',
  metadata_longitude: '经度',
  metadata_order: '排序权重',
  metadata_price: '价格',
  metadata_price_unit: '币种',
  metadata_price_cycle: '计费周期',
  metadata_expire_time: '到期日期',
  metadata_traffic_limit: '流量上限',
  metadata_traffic_reset_day: '流量重置日',
  metadata_traffic_billing_mode: '流量计费口径',
}

const EDITABLE_KEY_SET: ReadonlySet<string> = new Set(EDITABLE_META_KEYS)

export function isEditableMetaKey(key: string): key is EditableMetaKey {
  return EDITABLE_KEY_SET.has(key)
}

/**
 * 将原始值转为有限数字；null/undefined/boolean/空串/纯空白统一返回 NaN，
 * 避免 JavaScript 中 Number("") === 0 导致空字段误算为 0。
 */
export function toFiniteNumber(raw: unknown): number {
  if (raw == null || typeof raw === 'boolean') return Number.NaN
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : Number.NaN
  const s = String(raw).trim()
  if (!s) return Number.NaN
  const n = Number(s)
  return Number.isFinite(n) ? n : Number.NaN
}

/** 解析流量上限（字节数或人类可读字符串，如 "400GB" / "1TB" / "500GiB"） */
export function parseTrafficLimit(raw: unknown): number | undefined {
  if (raw == null || raw === '') return undefined
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : undefined

  const value = String(raw).trim()
  const match = value.match(/^(\d+(?:\.\d+)?)\s*([kmgtp]?i?b?|[kmgtp])?$/i)
  if (!match) return undefined

  const num = Number(match[1])
  if (!Number.isFinite(num) || num <= 0) return undefined

  const unit = (match[2] || 'b').toLowerCase()
  const powers: Record<string, number> = {
    b: 0,
    k: 1,
    kb: 1,
    kib: 1,
    m: 2,
    mb: 2,
    mib: 2,
    g: 3,
    gb: 3,
    gib: 3,
    t: 4,
    tb: 4,
    tib: 4,
    p: 5,
    pb: 5,
    pib: 5,
  }
  const power = powers[unit]
  return power == null ? undefined : num * 1024 ** power
}

export interface MetaFormState {
  name: string
  region: string
  tags: string[]
  hidden: boolean
  virtualization: string
  latitude: string
  longitude: string
  order: string
  price: string
  priceUnit: string
  priceCycle: string
  expireTime: string
  trafficLimit: string
  trafficResetDay: string
  trafficBillingMode: TrafficBillingMode
}

export type MetaFormErrors = Partial<Record<keyof MetaFormState, string>>

export type MetaPatchOp =
  | { type: 'set'; key: EditableMetaKey; value: unknown }
  | { type: 'delete'; key: EditableMetaKey }

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const t = String(item ?? '').trim()
    if (!t || seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  return out
}

function rawStr(value: unknown): string {
  return value == null ? '' : String(value)
}

function rawNumStr(value: unknown): string {
  const n = toFiniteNumber(value)
  return Number.isFinite(n) ? String(n) : ''
}

function isValidIsoDate(s: string): boolean {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const dt = new Date(Date.UTC(year, month - 1, day))
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  )
}

/** 将主控原始 KV 记录解析为前端展示用的 NodeMeta（含默认兜底值） */
export function parseMeta(raw: Record<string, unknown>): NodeMeta {
  const lat = toFiniteNumber(raw.metadata_latitude)
  const lng = toFiniteNumber(raw.metadata_longitude)
  const order = toFiniteNumber(raw.metadata_order)
  const price = toFiniteNumber(raw.metadata_price)
  const cycle = toFiniteNumber(raw.metadata_price_cycle)
  const resetDay = toFiniteNumber(raw.metadata_traffic_reset_day)
  const trafficLimit = parseTrafficLimit(raw.metadata_traffic_limit) ?? (500 * 1024 ** 3)
  // 单向计费开关：主控 metadata 填 "max" 生效，其余一律双向
  const billingRaw = String(raw.metadata_traffic_billing_mode ?? '').trim().toLowerCase()
  return {
    name: raw.metadata_name ? String(raw.metadata_name) : '',
    region: raw.metadata_region ? String(raw.metadata_region) : '',
    tags: Array.isArray(raw.metadata_tags) ? raw.metadata_tags.filter(Boolean) : [],
    hidden: Boolean(raw.metadata_hidden),
    virtualization: raw.metadata_virtualization ? String(raw.metadata_virtualization) : '',
    lat: Number.isFinite(lat) ? lat : null,
    lng: Number.isFinite(lng) ? lng : null,
    order: Number.isFinite(order) ? order : 0,
    price: Number.isFinite(price) ? price : 0,
    priceUnit: raw.metadata_price_unit ? String(raw.metadata_price_unit) : '$',
    priceCycle: Number.isFinite(cycle) && cycle > 0 ? cycle : 30,
    expireTime: raw.metadata_expire_time ? String(raw.metadata_expire_time) : '',
    trafficLimit,
    trafficResetDay: clampResetDay(Number.isFinite(resetDay) ? resetDay : 1),
    trafficBillingMode: billingRaw === 'max' ? 'max' : 'dual',
  }
}

/** 将主控原始 KV 映射转为编辑表单态（严格保留空值，不注入展示兜底默认值） */
export function rawKvToForm(raw: RawMetaMap): MetaFormState {
  const billingRaw = String(raw.metadata_traffic_billing_mode ?? '').trim().toLowerCase()
  return {
    name: rawStr(raw.metadata_name),
    region: rawStr(raw.metadata_region).trim().toUpperCase(),
    tags: normalizeTags(raw.metadata_tags),
    hidden: Boolean(raw.metadata_hidden),
    virtualization: rawStr(raw.metadata_virtualization),
    latitude: rawNumStr(raw.metadata_latitude),
    longitude: rawNumStr(raw.metadata_longitude),
    order: rawNumStr(raw.metadata_order),
    price: rawNumStr(raw.metadata_price),
    priceUnit: rawStr(raw.metadata_price_unit),
    priceCycle: rawNumStr(raw.metadata_price_cycle),
    expireTime: rawStr(raw.metadata_expire_time).trim(),
    trafficLimit: rawStr(raw.metadata_traffic_limit).trim(),
    trafficResetDay: rawNumStr(raw.metadata_traffic_reset_day),
    trafficBillingMode: billingRaw === 'max' ? 'max' : 'dual',
  }
}

/** 校验全部表单字段，无错误时返回空对象 */
export function validateMetaForm(form: MetaFormState): MetaFormErrors {
  const errors: MetaFormErrors = {}

  const region = form.region.trim().toUpperCase()
  if (region && !/^[A-Z]{2}$/.test(region)) {
    errors.region = '地区需为 2 位国家/地区代码（如 US、HK、JP）'
  }

  const orderStr = form.order.trim()
  if (orderStr) {
    const n = toFiniteNumber(orderStr)
    if (!Number.isInteger(n)) errors.order = '排序权重需为整数'
  }

  const priceStr = form.price.trim()
  if (priceStr) {
    const n = toFiniteNumber(priceStr)
    if (!Number.isFinite(n) || n < 0) errors.price = '价格需为非负数字'
  }

  const cycleStr = form.priceCycle.trim()
  if (cycleStr) {
    const n = toFiniteNumber(cycleStr)
    if (!Number.isInteger(n) || n < 1) errors.priceCycle = '计费周期需为大于 0 的整数天数'
  }

  const expire = form.expireTime.trim()
  if (expire && !isValidIsoDate(expire)) {
    errors.expireTime = '到期日期需为有效的 YYYY-MM-DD'
  }

  const limitStr = form.trafficLimit.trim()
  if (limitStr && parseTrafficLimit(limitStr) == null) {
    errors.trafficLimit = '格式示例：400GB、1TB、500GiB'
  }

  const resetStr = form.trafficResetDay.trim()
  if (resetStr) {
    const n = toFiniteNumber(resetStr)
    if (!Number.isInteger(n) || n < 1 || n > 31) {
      errors.trafficResetDay = '重置日需为 1~31 之间的整数'
    }
  }

  const latStr = form.latitude.trim()
  const lngStr = form.longitude.trim()
  if (latStr && !lngStr) {
    errors.longitude = '经度与纬度需同时填写或同时留空'
  } else if (!latStr && lngStr) {
    errors.latitude = '经度与纬度需同时填写或同时留空'
  }
  if (latStr) {
    const lat = toFiniteNumber(latStr)
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      errors.latitude = '纬度范围为 -90 ~ 90'
    }
  }
  if (lngStr) {
    const lng = toFiniteNumber(lngStr)
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
      errors.longitude = '经度范围为 -180 ~ 180'
    }
  }

  return errors
}

function diffStringField(
  ops: MetaPatchOp[],
  raw: RawMetaMap,
  key: EditableMetaKey,
  nextInput: string,
  transform?: (s: string) => string,
) {
  const rawHasKey = raw[key] != null
  const rawVal = rawHasKey ? (transform ? transform(String(raw[key]).trim()) : String(raw[key]).trim()) : ''
  const nextVal = transform ? transform(nextInput.trim()) : nextInput.trim()

  if (!nextVal) {
    if (rawHasKey) ops.push({ type: 'delete', key })
    return
  }
  if (!rawHasKey || nextVal !== rawVal) {
    ops.push({ type: 'set', key, value: nextVal })
  }
}

function diffNumberField(
  ops: MetaPatchOp[],
  raw: RawMetaMap,
  key: EditableMetaKey,
  nextInput: string,
) {
  const rawHasKey = raw[key] != null
  const rawNum = toFiniteNumber(raw[key])
  const nextNum = toFiniteNumber(nextInput)

  if (!Number.isFinite(nextNum)) {
    if (rawHasKey) ops.push({ type: 'delete', key })
    return
  }
  if (!Number.isFinite(rawNum) || nextNum !== rawNum) {
    ops.push({ type: 'set', key, value: nextNum })
  }
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/** 对比原始 KV 快照与当前表单，生成最小变更集 */
export function diffMetaChanges(
  raw: RawMetaMap,
  form: MetaFormState,
  opts?: { canDelete?: boolean },
): MetaPatchOp[] {
  const ops: MetaPatchOp[] = []

  diffStringField(ops, raw, 'metadata_name', form.name)
  diffStringField(ops, raw, 'metadata_region', form.region, s => s.toUpperCase())

  const rawTags = normalizeTags(raw.metadata_tags)
  const nextTags = normalizeTags(form.tags)
  if (!arraysEqual(rawTags, nextTags)) {
    ops.push({ type: 'set', key: 'metadata_tags', value: nextTags })
  }

  const rawHidden = Boolean(raw.metadata_hidden)
  if (form.hidden !== rawHidden) {
    ops.push({ type: 'set', key: 'metadata_hidden', value: form.hidden })
  }

  diffStringField(ops, raw, 'metadata_virtualization', form.virtualization)
  diffNumberField(ops, raw, 'metadata_latitude', form.latitude)
  diffNumberField(ops, raw, 'metadata_longitude', form.longitude)
  diffNumberField(ops, raw, 'metadata_order', form.order)
  diffNumberField(ops, raw, 'metadata_price', form.price)
  diffStringField(ops, raw, 'metadata_price_unit', form.priceUnit)
  diffNumberField(ops, raw, 'metadata_price_cycle', form.priceCycle)
  diffStringField(ops, raw, 'metadata_expire_time', form.expireTime)
  diffStringField(ops, raw, 'metadata_traffic_limit', form.trafficLimit)
  diffNumberField(ops, raw, 'metadata_traffic_reset_day', form.trafficResetDay)

  const rawMode: TrafficBillingMode =
    String(raw.metadata_traffic_billing_mode ?? '').trim().toLowerCase() === 'max' ? 'max' : 'dual'
  if (form.trafficBillingMode !== rawMode) {
    if (form.trafficBillingMode === 'max') {
      ops.push({ type: 'set', key: 'metadata_traffic_billing_mode', value: 'max' })
    } else if (opts?.canDelete !== false) {
      ops.push({ type: 'delete', key: 'metadata_traffic_billing_mode' })
    } else {
      ops.push({ type: 'set', key: 'metadata_traffic_billing_mode', value: 'dual' })
    }
  }

  return ops
}

/** 提交前白名单二次护栏：拒绝任何非 15 字段的写/删操作 */
export function assertEditableMetaOp(op: MetaPatchOp): void {
  if (!isEditableMetaKey(op.key)) {
    throw new Error(`拒绝操作非白名单 KV 键：${String(op.key)}`)
  }
}

/** 将已成功写入/删除的操作同步到原始快照副本，供部分失败重试更新基线 */
export function applyOpsToRawMap(raw: RawMetaMap, ops: MetaPatchOp[]): RawMetaMap {
  const next: RawMetaMap = { ...raw }
  for (const op of ops) {
    assertEditableMetaOp(op)
    if (op.type === 'set') next[op.key] = op.value
    else delete next[op.key]
  }
  return next
}

/**
 * 套用已有节点的通用配置模板（11 项）：
 * 保留当前节点的名称、排序权重、隐藏状态与到期日期不被覆盖。
 */
export function applyTemplate(current: MetaFormState, templateRaw: RawMetaMap): MetaFormState {
  const tpl = rawKvToForm(templateRaw)
  return {
    ...tpl,
    name: current.name,
    order: current.order,
    hidden: current.hidden,
    expireTime: current.expireTime,
  }
}
