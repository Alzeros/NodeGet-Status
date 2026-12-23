import { afterEach, beforeEach, describe, test, expect, vi } from 'vitest'
import {
  ISP_COLORS,
  buildLatencyChart,
  buildLatencyTracks,
  computeLatencyStats,
  formatIspLatencyTitle,
  formatIspLatencyTriplet,
  formatLatencySourceLabel,
  latencyColor,
} from './latency'
import type { TaskQueryResult } from '../types'

const HOUR = 3_600_000
const T0 = Date.UTC(2026, 9, 12, 12, 0, 0)

function row(ping: number | null, task_id = 1): TaskQueryResult {
  return {
    task_id,
    timestamp: T0 - 60_000 - task_id * 1000,
    uuid: 'node-mo',
    success: ping !== null,
    error_message: ping === null ? 'timeout' : null,
    cron_source: 'ping-重庆移动',
    task_event_type: { ping: 'cq-cm.example' },
    task_event_result: ping === null ? null : { ping },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('buildLatencyTracks 地区判色', () => {
  test.each([
    { region: 'MO', ping: 199 },
    { region: 'MO', ping: 200 },
    { region: 'mo', ping: 200 },
    { region: ' MO ', ping: 200 },
  ])('澳门 $region 在 $ping ms、零丢包时显示黄色', ({ region, ping }) => {
    const block = buildLatencyTracks([row(ping)], region, 24, HOUR).cm?.blocks.at(-1)

    expect(block).toMatchObject({
      status: 'yellow',
      className: 'bg-amber-500',
      avg: ping,
      lossCount: 0,
      total: 1,
    })
  })

  test.each([
    { ping: 80, status: 'green' },
    { ping: 81, status: 'yellow' },
    { ping: 500, status: 'yellow' },
    { ping: 501, status: 'red' },
  ])('澳门 $ping ms 时为 $status，使用 80ms 基线并保留红色阈值', ({ ping, status }) => {
    const block = buildLatencyTracks([row(ping)], 'MO', 24, HOUR).cm?.blocks.at(-1)

    expect(block?.status).toBe(status)
  })

  test.each([
    { region: 'MY', ping: 120, status: 'green' },
    { region: 'MY', ping: 121, status: 'yellow' },
    { region: 'TH', ping: 120, status: 'green' },
    { region: 'TH', ping: 121, status: 'yellow' },
    { region: 'VN', ping: 120, status: 'green' },
    { region: 'VN', ping: 121, status: 'yellow' },
    { region: 'PH', ping: 120, status: 'green' },
    { region: 'PH', ping: 121, status: 'yellow' },
    { region: 'KH', ping: 120, status: 'green' },
    { region: 'KH', ping: 121, status: 'yellow' },
    { region: 'ID', ping: 150, status: 'green' },
    { region: 'ID', ping: 151, status: 'yellow' },
    { region: 'AU', ping: 200, status: 'green' },
    { region: 'AU', ping: 201, status: 'yellow' },
  ])('东南亚及澳大利亚 $region 在 $ping ms、零丢包时显示 $status', ({ region, ping, status }) => {
    const block = buildLatencyTracks([row(ping)], region, 24, HOUR).cm?.blocks.at(-1)

    expect(block?.status).toBe(status)
  })

  test.each([
    { region: 'HK', ping: 200, status: 'yellow' },
    { region: 'CN', ping: 200, status: 'yellow' },
    { region: 'TW', ping: 200, status: 'yellow' },
    { region: 'SG', ping: 113, status: 'green' },
    { region: 'SG', ping: 125, status: 'green' },
    { region: 'SG', ping: 126, status: 'yellow' },
    { region: 'IS', ping: 320, status: 'green' },
    { region: 'IS', ping: 321, status: 'yellow' },
    { region: 'DE', ping: 250, status: 'green' },
    { region: 'DE', ping: 251, status: 'yellow' },
    { region: 'GB', ping: 250, status: 'green' },
    { region: 'FR', ping: 250, status: 'green' },
    { region: 'ES', ping: 260, status: 'green' },
    { region: 'ES', ping: 261, status: 'yellow' },
    { region: 'RU', ping: 150, status: 'green' },
    { region: 'RU', ping: 151, status: 'yellow' },
    { region: 'US', ping: 200, status: 'green' },
    { region: 'ZZ', ping: 250, status: 'green' },
    { region: 'ZZ', ping: 251, status: 'yellow' },
    { region: undefined, ping: 200, status: 'green' },
  ])('其余地区基线与默认规则：$region / $ping ms 为 $status', ({ region, ping, status }) => {
    const block = buildLatencyTracks([row(ping)], region, 24, HOUR).cm?.blocks.at(-1)

    expect(block?.status).toBe(status)
  })

  test.each([
    { lossCount: 1, status: 'green' },
    { lossCount: 2, status: 'yellow' },
    { lossCount: 9, status: 'yellow' },
    { lossCount: 10, status: 'red' },
    { lossCount: 100, status: 'red' },
  ])('澳门低延迟、丢包 $lossCount% 时保持 $status', ({ lossCount, status }) => {
    const rows = Array.from({ length: 100 }, (_, i) => row(i < lossCount ? null : 60, i + 1))
    const block = buildLatencyTracks(rows, 'MO', 24, HOUR).cm?.blocks.at(-1)

    expect(block).toMatchObject({ status, lossCount, total: 100 })
  })
})

describe('运营商配色绑定与 IPv4/IPv6 线型元数据', () => {
  test('电信固定蓝、移动固定绿、联通固定红，跨 ping/tcping/tcpingv6 一致', () => {
    expect(latencyColor('ping-重庆电信')).toBe(ISP_COLORS.ct)
    expect(latencyColor('tcping-重庆电信')).toBe(ISP_COLORS.ct)
    expect(latencyColor('tcpingv6-重庆电信')).toBe(ISP_COLORS.ct)
    expect(ISP_COLORS.ct).toBe('#3b82f6')

    expect(latencyColor('ping-重庆移动')).toBe(ISP_COLORS.cm)
    expect(latencyColor('tcping-重庆移动')).toBe(ISP_COLORS.cm)
    expect(latencyColor('tcpingv6-重庆移动')).toBe(ISP_COLORS.cm)
    expect(ISP_COLORS.cm).toBe('#10b981')

    expect(latencyColor('ping-重庆联通')).toBe(ISP_COLORS.cu)
    expect(latencyColor('tcping-重庆联通')).toBe(ISP_COLORS.cu)
    expect(latencyColor('tcpingv6-重庆联通')).toBe(ISP_COLORS.cu)
    expect(ISP_COLORS.cu).toBe('#ef4444')

    // 非三网任务不与蓝/绿/红撞色
    expect(Object.values(ISP_COLORS)).not.toContain(latencyColor('ping-cloudflare'))
  })

  test('buildLatencyChart 与 computeLatencyStats 同时绑定运营商颜色和 IPv4/IPv6 版本', () => {
    const rows: TaskQueryResult[] = [
      {
        task_id: 1,
        timestamp: T0 - 60_000,
        uuid: 'u1',
        success: true,
        cron_source: 'tcping-重庆电信',
        task_event_type: { tcp_ping: 'cq-ct-v4.ip.zstaticcdn.com:443' },
        task_event_result: { tcp_ping: 85 },
      },
      {
        task_id: 2,
        timestamp: T0 - 60_000,
        uuid: 'u1',
        success: true,
        cron_source: 'tcpingv6-重庆电信',
        task_event_type: { tcp_ping: 'cq-ct-v6.ip.zstaticcdn.com:443' },
        task_event_result: { tcp_ping: 93 },
      },
      {
        task_id: 3,
        timestamp: T0 - 60_000,
        uuid: 'u1',
        success: true,
        cron_source: 'tcping-重庆移动',
        task_event_type: { tcp_ping: 'cq-cm-v4.ip.zstaticcdn.com:443' },
        task_event_result: { tcp_ping: 86 },
      },
      {
        task_id: 4,
        timestamp: T0 - 60_000,
        uuid: 'u1',
        success: true,
        cron_source: 'tcping-重庆联通-自定义',
        task_event_type: { tcp_ping: '[2409:8c44::1]:443' },
        task_event_result: { tcp_ping: 64 },
      },
    ]

    const chart = buildLatencyChart(rows, 'tcp_ping')
    expect(chart.series).toEqual([
      { name: 'tcping-重庆移动', label: '重庆移动', color: '#10b981', ipVersion: 'v4' },
      { name: 'tcping-重庆电信', label: '重庆电信', color: '#3b82f6', ipVersion: 'v4' },
      { name: 'tcping-重庆联通-自定义', label: '重庆联通-自定义v6', color: '#ef4444', ipVersion: 'v6' },
      { name: 'tcpingv6-重庆电信', label: '重庆电信v6', color: '#3b82f6', ipVersion: 'v6' },
    ])

    // 即使 v6 延迟最低（64ms），也严格按固定顺序：IPv4(移动→联通→电信) 再 IPv6(移动→联通→电信)，不按延迟跳动
    const stats = computeLatencyStats(rows, 'tcp_ping')
    expect(stats.map(s => s.label)).toEqual([
      '重庆移动',
      '重庆电信',
      '重庆联通-自定义v6',
      '重庆电信v6',
    ])
    const byName = Object.fromEntries(stats.map(s => [s.name, s]))
    expect(byName['tcping-重庆电信']).toMatchObject({ label: '重庆电信', color: '#3b82f6', ipVersion: 'v4' })
    expect(byName['tcpingv6-重庆电信']).toMatchObject({ label: '重庆电信v6', color: '#3b82f6', ipVersion: 'v6' })
    expect(byName['tcping-重庆移动']).toMatchObject({ label: '重庆移动', color: '#10b981', ipVersion: 'v4' })
    expect(byName['tcping-重庆联通-自定义']).toMatchObject({ label: '重庆联通-自定义v6', color: '#ef4444', ipVersion: 'v6' })
  })

  test('formatLatencySourceLabel 清理 ping/tcping 前缀并统一在末尾标注 v6', () => {
    expect(formatLatencySourceLabel('ping-重庆移动', 'v4')).toBe('重庆移动')
    expect(formatLatencySourceLabel('tcping-重庆联通', 'v4')).toBe('重庆联通')
    expect(formatLatencySourceLabel('tcping-v4-重庆电信', 'v4')).toBe('重庆电信')
    expect(formatLatencySourceLabel('tcpingv6-重庆移动', 'v6')).toBe('重庆移动v6')
    expect(formatLatencySourceLabel('tcping-v6-重庆电信', 'v6')).toBe('重庆电信v6')
    expect(formatLatencySourceLabel('tcping-ipv6-重庆联通', 'v6')).toBe('重庆联通v6')
    expect(formatLatencySourceLabel('重庆电信v6', 'v6')).toBe('重庆电信v6')
    expect(formatLatencySourceLabel('tcping-重庆联通-ipv6', 'v6')).toBe('重庆联通v6')
    expect(formatLatencySourceLabel('tcping', 'v4')).toBe('tcping')
  })

  test('formatIspLatencyTriplet 按 CM/CU/CT 顺序输出三网均值，缺失网段用 — 占位', () => {
    const mkTrack = (isp: 'cm' | 'cu' | 'ct', avg: number | null) => ({
      isp,
      label: isp,
      shortLabel: isp.toUpperCase(),
      blocks: [
        {
          t: T0,
          status: avg == null ? ('red' as const) : ('green' as const),
          className: '',
          avg,
          lossCount: avg == null ? 10 : 0,
          total: 10,
        },
      ],
    })

    expect(
      formatIspLatencyTriplet({
        cm: mkTrack('cm', 198.2),
        cu: mkTrack('cu', 154.6),
        ct: mkTrack('ct', 182.9),
      }),
    ).toBe('198/155/183ms')

    expect(
      formatIspLatencyTriplet({
        cm: mkTrack('cm', 50),
        cu: mkTrack('cu', 52),
      }),
    ).toBe('50/52/—ms')

    expect(
      formatIspLatencyTitle({
        cm: mkTrack('cm', 50),
        cu: mkTrack('cu', 52),
      }),
    ).toBe('24h 均值 (CM/CU/CT)：移动 50ms · 联通 52ms · 电信 —')

    expect(
      formatIspLatencyTriplet({
        cm: mkTrack('cm', null),
        cu: mkTrack('cu', null),
      }),
    ).toBeNull()
  })
})
