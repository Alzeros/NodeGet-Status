import { describe, expect, test } from 'vitest'
import {
  EDITABLE_META_KEYS,
  applyOpsToRawMap,
  applyTemplate,
  assertEditableMetaOp,
  diffMetaChanges,
  isEditableMetaKey,
  parseMeta,
  parseTrafficLimit,
  rawKvToForm,
  toFiniteNumber,
  validateMetaForm,
  type RawMetaMap,
} from './metaEditor'

describe('whitelist & helpers', () => {
  test('白名单严格锁定 15 个业务字段，拒绝任何流量统计 key', () => {
    expect(EDITABLE_META_KEYS).toHaveLength(15)
    expect(isEditableMetaKey('metadata_name')).toBe(true)
    expect(isEditableMetaKey('metadata_traffic_limit')).toBe(true)
    expect(isEditableMetaKey('metadata_traffic_cycle:2026-12-01')).toBe(false)
    expect(isEditableMetaKey('metadata_traffic_window')).toBe(false)
    expect(isEditableMetaKey('metadata_traffic_daily_utc8')).toBe(false)
    expect(isEditableMetaKey('__nodeget_namespace_marker__')).toBe(false)

    expect(() =>
      assertEditableMetaOp({ type: 'delete', key: 'metadata_traffic_window' as never }),
    ).toThrow(/白名单/)
  })

  test('toFiniteNumber 将空串与空白视为 NaN 而非 0', () => {
    expect(Number.isNaN(toFiniteNumber(''))).toBe(true)
    expect(Number.isNaN(toFiniteNumber('   '))).toBe(true)
    expect(Number.isNaN(toFiniteNumber(null))).toBe(true)
    expect(Number.isNaN(toFiniteNumber(undefined))).toBe(true)
    expect(Number.isNaN(toFiniteNumber(false))).toBe(true)
    expect(toFiniteNumber(0)).toBe(0)
    expect(toFiniteNumber('0')).toBe(0)
    expect(toFiniteNumber('34.05223')).toBe(34.05223)
    expect(toFiniteNumber(-118.24)).toBe(-118.24)
  })

  test('parseTrafficLimit 正确解析人类可读流量字符串', () => {
    expect(parseTrafficLimit('400GB')).toBe(400 * 1024 ** 3)
    expect(parseTrafficLimit('1.5 TB')).toBe(1.5 * 1024 ** 4)
    expect(parseTrafficLimit('500')).toBe(500)
    expect(parseTrafficLimit('')).toBeUndefined()
    expect(parseTrafficLimit('abc')).toBeUndefined()
    expect(parseTrafficLimit('-10GB')).toBeUndefined()
  })
})

describe('rawKvToForm', () => {
  test('未设置流量上限等字段时保持空串，绝不混入前端默认 500GB', () => {
    const form = rawKvToForm({})
    expect(form).toEqual({
      name: '',
      region: '',
      tags: [],
      hidden: false,
      virtualization: '',
      latitude: '',
      longitude: '',
      order: '',
      price: '',
      priceUnit: '',
      priceCycle: '',
      expireTime: '',
      trafficLimit: '',
      trafficResetDay: '',
      trafficBillingMode: 'dual',
    })
  })

  test('准确还原退役节点的实测原始 KV 结构', () => {
    const raw: RawMetaMap = {
      metadata_name: '洛杉矶-LazyCat-Pre',
      metadata_region: 'us',
      metadata_tags: ['CN2', 'CN2', '  ', 'BGP'],
      metadata_hidden: false,
      metadata_virtualization: null,
      metadata_latitude: 34.05223,
      metadata_longitude: -118.24368,
      metadata_order: 8,
      metadata_price: 7.2,
      metadata_price_unit: '¥',
      metadata_price_cycle: 30,
      metadata_expire_time: '2026-12-16',
      metadata_traffic_limit: '400GB',
      metadata_traffic_reset_day: 17,
      metadata_traffic_billing_mode: null,
    }
    const form = rawKvToForm(raw)
    expect(form.name).toBe('洛杉矶-LazyCat-Pre')
    expect(form.region).toBe('US')
    expect(form.tags).toEqual(['CN2', 'BGP'])
    expect(form.virtualization).toBe('')
    expect(form.latitude).toBe('34.05223')
    expect(form.longitude).toBe('-118.24368')
    expect(form.price).toBe('7.2')
    expect(form.trafficLimit).toBe('400GB')
    expect(form.trafficBillingMode).toBe('dual')
  })
})

describe('validateMetaForm', () => {
  test('空表单与合法表单校验通过', () => {
    expect(validateMetaForm(rawKvToForm({}))).toEqual({})
    expect(
      validateMetaForm(
        rawKvToForm({
          metadata_name: '香港-1',
          metadata_region: 'HK',
          metadata_order: 1,
          metadata_price: 9.9,
          metadata_price_cycle: 30,
          metadata_expire_time: '2027-02-28',
          metadata_traffic_limit: '1TB',
          metadata_traffic_reset_day: 15,
          metadata_latitude: 22.3,
          metadata_longitude: 114.2,
        }),
      ),
    ).toEqual({})
  })

  test('捕获非法地区码、日期、流量上限、重置日与成对/越界经纬度', () => {
    const errors = validateMetaForm({
      ...rawKvToForm({}),
      region: 'USA',
      order: '1.5',
      price: '-5',
      priceCycle: '0',
      expireTime: '2026-02-30',
      trafficLimit: '500XB',
      trafficResetDay: '32',
      latitude: '95',
      longitude: '',
    })
    expect(errors.region).toBeTruthy()
    expect(errors.order).toBeTruthy()
    expect(errors.price).toBeTruthy()
    expect(errors.priceCycle).toBeTruthy()
    expect(errors.expireTime).toBeTruthy()
    expect(errors.trafficLimit).toBeTruthy()
    expect(errors.trafficResetDay).toBeTruthy()
    expect(errors.latitude).toBeTruthy()
    expect(errors.longitude).toBeTruthy()
  })
})

describe('diffMetaChanges', () => {
  test('无改动时返回空数组（即使原始值为空或数字以字符串形式存在）', () => {
    expect(diffMetaChanges({}, rawKvToForm({}))).toEqual([])
    const raw: RawMetaMap = {
      metadata_name: 'Node A',
      metadata_order: '5',
      metadata_hidden: false,
      metadata_tags: [],
    }
    expect(diffMetaChanges(raw, rawKvToForm(raw))).toEqual([])
  })

  test('仅生成实际改动字段的 set 与 delete 操作', () => {
    const raw: RawMetaMap = {
      metadata_name: '旧名称',
      metadata_region: 'US',
      metadata_price: 10,
      metadata_expire_time: '2026-12-16',
      metadata_tags: ['A'],
    }
    const form = {
      ...rawKvToForm(raw),
      name: '新名称',
      price: '12.5',
      expireTime: '',
      tags: [],
      hidden: true,
      trafficLimit: '1TB',
    }
    const ops = diffMetaChanges(raw, form)
    expect(ops).toEqual([
      { type: 'set', key: 'metadata_name', value: '新名称' },
      { type: 'set', key: 'metadata_tags', value: [] },
      { type: 'set', key: 'metadata_hidden', value: true },
      { type: 'set', key: 'metadata_price', value: 12.5 },
      { type: 'delete', key: 'metadata_expire_time' },
      { type: 'set', key: 'metadata_traffic_limit', value: '1TB' },
    ])
  })

  test('billingMode 从 max 改回 dual：有 delete 权限时删除 key，无 delete 权限时写入 dual', () => {
    const raw: RawMetaMap = { metadata_traffic_billing_mode: 'max' }
    const form = { ...rawKvToForm(raw), trafficBillingMode: 'dual' as const }

    expect(diffMetaChanges(raw, form, { canDelete: true })).toEqual([
      { type: 'delete', key: 'metadata_traffic_billing_mode' },
    ])
    expect(diffMetaChanges(raw, form, { canDelete: false })).toEqual([
      { type: 'set', key: 'metadata_traffic_billing_mode', value: 'dual' },
    ])
  })

  test('applyOpsToRawMap 将成功操作同步回原始快照基线', () => {
    const raw: RawMetaMap = { metadata_name: '旧', metadata_expire_time: '2026-12-01' }
    const next = applyOpsToRawMap(raw, [
      { type: 'set', key: 'metadata_name', value: '新' },
      { type: 'delete', key: 'metadata_expire_time' },
    ])
    expect(next.metadata_name).toBe('新')
    expect(next.metadata_expire_time).toBeUndefined()
    expect(raw.metadata_name).toBe('旧')
  })
})

describe('applyTemplate', () => {
  test('复制 11 项通用字段，同时保留当前节点的名称、排序、隐藏与到期日', () => {
    const current = rawKvToForm({
      metadata_name: '新机-01',
      metadata_order: 99,
      metadata_hidden: true,
      metadata_expire_time: '2027-06-01',
    })
    const templateRaw: RawMetaMap = {
      metadata_name: '老模板机',
      metadata_region: 'JP',
      metadata_tags: ['IIJ', '东京'],
      metadata_hidden: false,
      metadata_virtualization: 'KVM',
      metadata_latitude: 35.68,
      metadata_longitude: 139.76,
      metadata_order: 1,
      metadata_price: 25,
      metadata_price_unit: '¥',
      metadata_price_cycle: 30,
      metadata_expire_time: '2026-01-01',
      metadata_traffic_limit: '1TB',
      metadata_traffic_reset_day: 15,
      metadata_traffic_billing_mode: 'max',
    }
    const merged = applyTemplate(current, templateRaw)
    expect(merged.name).toBe('新机-01')
    expect(merged.order).toBe('99')
    expect(merged.hidden).toBe(true)
    expect(merged.expireTime).toBe('2027-06-01')

    expect(merged.region).toBe('JP')
    expect(merged.tags).toEqual(['IIJ', '东京'])
    expect(merged.virtualization).toBe('KVM')
    expect(merged.latitude).toBe('35.68')
    expect(merged.longitude).toBe('139.76')
    expect(merged.price).toBe('25')
    expect(merged.priceUnit).toBe('¥')
    expect(merged.priceCycle).toBe('30')
    expect(merged.trafficLimit).toBe('1TB')
    expect(merged.trafficResetDay).toBe('15')
    expect(merged.trafficBillingMode).toBe('max')
  })
})

describe('parseMeta', () => {
  test('空字符串的数值字段不误算为 0（如经纬度空串保持 null）', () => {
    const meta = parseMeta({
      metadata_latitude: '',
      metadata_longitude: '   ',
      metadata_order: '',
      metadata_price: '',
      metadata_price_cycle: '',
      metadata_traffic_reset_day: '',
    })
    expect(meta.lat).toBeNull()
    expect(meta.lng).toBeNull()
    expect(meta.order).toBe(0)
    expect(meta.price).toBe(0)
    expect(meta.priceCycle).toBe(30)
    expect(meta.trafficResetDay).toBe(1)
  })
})
