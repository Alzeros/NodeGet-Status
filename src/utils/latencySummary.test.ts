import { describe, expect, test } from 'vitest'
import {
  LATENCY_SUMMARY_KV_KEY,
  classifyLatencyDim,
  detectIpVersion,
  detectTaskProtocol,
  diagnoseNetwork,
  filterRowsByIpVersion,
  getAvailableLatencyDims,
  hydrateSummaryTracks,
  parseLatencySummaryKv,
  pickNodeDefaultDim,
  type CompactBucket,
  type LatencySummaryKv,
  type NodeLatencyBundle,
} from './latencySummary'
import type { TaskQueryResult } from '../types'

const HOUR = 3_600_000
const END_HOUR = Date.UTC(2026, 11, 7, 7, 0, 0)

function makeTask(partial: Partial<TaskQueryResult>): TaskQueryResult {
  return {
    task_id: 1,
    timestamp: END_HOUR + 60_000,
    uuid: 'u1',
    success: true,
    cron_source: 'ping-重庆移动',
    task_event_type: { ping: 'cq-cm-v4.ip.zstaticcdn.com' },
    task_event_result: { ping: 45 },
    ...partial,
  }
}

function empty24(overrides: Record<number, CompactBucket> = {}): CompactBucket[] {
  const arr: CompactBucket[] = Array.from({ length: 24 }, () => null)
  for (const [idx, val] of Object.entries(overrides)) {
    arr[Number(idx)] = val
  }
  return arr
}

describe('detectIpVersion & detectTaskProtocol & classifyLatencyDim', () => {
  test('通过目标 IPv6 字面量、v6 域名或 cron_source 识别 IPv6', () => {
    expect(
      detectIpVersion({
        cron_source: 'tcping-重庆移动',
        task_event_type: { tcp_ping: '[2409:8c44:2:ff16:8000:0:b00:86]:443' },
      }),
    ).toBe('v6')

    expect(
      detectIpVersion({
        cron_source: 'tcping-重庆联通',
        task_event_type: { tcp_ping: 'cq-cu-v6.ip.zstaticcdn.com:443' },
      }),
    ).toBe('v6')

    expect(
      detectIpVersion({
        cron_source: 'tcping-v6-重庆电信',
        task_event_type: { tcp_ping: 'example.com:443' },
      }),
    ).toBe('v6')

    expect(
      detectIpVersion({
        cron_source: '重庆电信v6',
        task_event_type: undefined,
      }),
    ).toBe('v6')

    expect(
      detectIpVersion({
        cron_source: 'tcpingv6-重庆移动',
        task_event_type: { tcp_ping: 'example.com:443' },
      }),
    ).toBe('v6')

    expect(
      detectIpVersion({
        cron_source: 'pingv6-重庆联通',
        task_event_type: undefined,
      }),
    ).toBe('v6')
  })

  test('IPv4 带端口地址和普通域名不会被误判为 IPv6', () => {
    expect(
      detectIpVersion({
        cron_source: 'tcping-v4-重庆电信',
        task_event_type: { tcp_ping: '219.152.188.41:443' },
      }),
    ).toBe('v4')

    expect(
      detectIpVersion({
        cron_source: 'ping-重庆联通',
        task_event_type: { ping: '221.5.203.98' },
      }),
    ).toBe('v4')

    expect(
      detectIpVersion({
        cron_source: 'tcping-dev60-移动',
        task_event_type: { tcp_ping: '1.1.1.1:443' },
      }),
    ).toBe('v4')
  })

  test('同时支持 tcp_ping 字符串和对象/数组载荷识别协议与维度', () => {
    const v4Icmp = makeTask({
      cron_source: 'ping-重庆移动',
      task_event_type: { ping: 'cq-cm-v4.ip.zstaticcdn.com' },
      task_event_result: { ping: 60 },
    })
    expect(detectTaskProtocol(v4Icmp)).toBe('ping')
    expect(classifyLatencyDim(v4Icmp)).toBe('v4_icmp')

    const v4Tcp = makeTask({
      cron_source: 'tcping-v4-重庆联通',
      task_event_type: { tcp_ping: 'cq-cu-v4.ip.zstaticcdn.com:443' },
      task_event_result: { tcp_ping: 72 },
    })
    expect(detectTaskProtocol(v4Tcp)).toBe('tcp_ping')
    expect(classifyLatencyDim(v4Tcp)).toBe('v4_tcp')

    const v6TcpFail = makeTask({
      cron_source: 'tcping-v6-重庆电信',
      success: false,
      task_event_type: { tcp_ping: 'cq-ct-v6.ip.zstaticcdn.com:443' },
      task_event_result: null,
    })
    expect(detectTaskProtocol(v6TcpFail)).toBe('tcp_ping')
    expect(classifyLatencyDim(v6TcpFail)).toBe('v6_tcp')

    // 失败行无 task_event_type 且结果为空时返回 null
    const unknown = makeTask({
      task_event_type: undefined,
      task_event_result: null,
    })
    expect(detectTaskProtocol(unknown)).toBeNull()
    expect(classifyLatencyDim(unknown)).toBeNull()
  })
})

describe('parseLatencySummaryKv & hydrateSummaryTracks', () => {
  test('KV key 常量固定为 metadata_latency_24h', () => {
    expect(LATENCY_SUMMARY_KV_KEY).toBe('metadata_latency_24h')
  })

  test('解析合法 JSON 字符串和对象，拒绝非法载荷', () => {
    const payload: LatencySummaryKv = {
      v: 1,
      updatedAt: END_HOUR + 300_000,
      stepMs: HOUR,
      endHour: END_HOUR,
      dims: {
        v4_tcp: { cm: empty24({ 23: [75.4, 0, 60] }) },
      },
    }
    expect(parseLatencySummaryKv(JSON.stringify(payload))).toEqual(payload)
    expect(parseLatencySummaryKv(payload)).toEqual(payload)
    expect(parseLatencySummaryKv(null)).toBeNull()
    expect(parseLatencySummaryKv('{bad')).toBeNull()
    expect(parseLatencySummaryKv({ v: 2, updatedAt: 1, stepMs: HOUR, endHour: END_HOUR, dims: {} })).toBeNull()
    expect(parseLatencySummaryKv({ v: 1, updatedAt: 1, stepMs: 0, endHour: END_HOUR, dims: {} })).toBeNull()
  })

  test('按节点 region 实时判色，且 100% 丢包保留 avg=null 并标红', () => {
    const payload: LatencySummaryKv = {
      v: 1,
      updatedAt: END_HOUR + 300_000,
      stepMs: HOUR,
      endHour: END_HOUR,
      dims: {
        v4_tcp: {
          cm: empty24({
            21: [70, 0, 60], // HK 基线 80ms → 绿
            22: [120, 0, 60], // HK > 80ms → 黄
            23: [null, 60, 60], // 100% 丢包 → 红，avg 为 null
          }),
        },
      },
    }

    const hk = hydrateSummaryTracks(payload, 'HK', END_HOUR + 300_000)
    const hkBlocks = hk.v4_tcp?.cm?.blocks
    expect(hkBlocks).toHaveLength(24)
    expect(hkBlocks?.[21]).toMatchObject({ t: END_HOUR - 2 * HOUR, status: 'green', avg: 70, lossCount: 0, total: 60 })
    expect(hkBlocks?.[22]).toMatchObject({ t: END_HOUR - HOUR, status: 'yellow', avg: 120, lossCount: 0, total: 60 })
    expect(hkBlocks?.[23]).toMatchObject({ t: END_HOUR, status: 'red', avg: null, lossCount: 60, total: 60 })
    expect(hkBlocks?.[0]).toMatchObject({ t: END_HOUR - 23 * HOUR, status: 'empty', avg: null, total: 0 })

    // 同一份数据切到 US（基线 200ms）：120ms 立即变绿，说明颜色由前端按 region 动态计算
    const us = hydrateSummaryTracks(payload, 'US', END_HOUR + 300_000)
    expect(us.v4_tcp?.cm?.blocks[22]?.status).toBe('green')
  })

  test('当前时间跨过新整点但 Worker 尚未跑时，旧桶左移并在最右侧补空桶', () => {
    const payload: LatencySummaryKv = {
      v: 1,
      updatedAt: END_HOUR + 300_000,
      stepMs: HOUR,
      endHour: END_HOUR,
      dims: {
        v4_icmp: {
          cu: empty24({ 23: [50, 0, 60] }),
        },
      },
    }

    const shifted = hydrateSummaryTracks(payload, 'HK', END_HOUR + 2 * HOUR + 10_000)
    const blocks = shifted.v4_icmp?.cu?.blocks
    expect(blocks?.[21]).toMatchObject({ t: END_HOUR, status: 'green', avg: 50 })
    expect(blocks?.[22]).toMatchObject({ t: END_HOUR + HOUR, status: 'empty' })
    expect(blocks?.[23]).toMatchObject({ t: END_HOUR + 2 * HOUR, status: 'empty' })
  })
})

describe('diagnoseNetwork 跨维度异常诊断', () => {
  function hydrate(dims: LatencySummaryKv['dims'], now = END_HOUR + 600_000) {
    return hydrateSummaryTracks(
      { v: 1, updatedAt: now, stepMs: HOUR, endHour: END_HOUR, dims },
      'US',
      now,
    )
  }

  test('在线节点：v4 ICMP 正常且 v4 TCP 近期全断 → 疑似 TCP 阻断', () => {
    const dims = hydrate({
      v4_icmp: {
        cm: empty24({ 22: [160, 0, 60], 23: [162, 0, 15] }),
        cu: empty24({ 22: [155, 0, 60], 23: [158, 0, 15] }),
        ct: empty24({ 22: [170, 1, 60], 23: [172, 0, 15] }),
      },
      v4_tcp: {
        // 15 分钟前刚被墙：上一小时正常，当前小时 15/15 全丢
        cm: empty24({ 22: [165, 0, 60], 23: [null, 15, 15] }),
        cu: empty24({ 22: [160, 0, 60], 23: [null, 15, 15] }),
        ct: empty24({ 22: [175, 0, 60], 23: [null, 15, 15] }),
      },
    })

    const diag = diagnoseNetwork(dims, true)
    expect(diag.level).toBe('tcp_blocked')
    expect(diag.label).toBe('疑似 TCP 阻断')
    expect(diag.v6Available).toBe(false)
    expect(diag.detail).toContain('ICMP')
    expect(diag.detail).toContain('TCP')
  })

  test('v4 TCP 被阻断但 v6 TCP 正常 → 同时标记 v6Available=true', () => {
    const dims = hydrate({
      v4_icmp: {
        cm: empty24({ 23: [150, 0, 20] }),
        cu: empty24({ 23: [150, 0, 20] }),
      },
      v4_tcp: {
        cm: empty24({ 23: [null, 20, 20] }),
        cu: empty24({ 23: [null, 20, 20] }),
      },
      v6_tcp: {
        cm: empty24({ 23: [160, 0, 20] }),
        cu: empty24({ 23: [165, 1, 20] }),
      },
    })

    const diag = diagnoseNetwork(dims, true)
    expect(diag.level).toBe('tcp_blocked')
    expect(diag.v6Available).toBe(true)
  })

  test('单网 TCP 被阻断（例如仅电信全丢，ICMP 正常）→ 标记 TCP 高丢包', () => {
    const dims = hydrate({
      v4_icmp: {
        cm: empty24({ 23: [150, 0, 20] }),
        cu: empty24({ 23: [150, 0, 20] }),
        ct: empty24({ 23: [150, 0, 20] }),
      },
      v4_tcp: {
        cm: empty24({ 23: [155, 0, 20] }),
        cu: empty24({ 23: [155, 0, 20] }),
        ct: empty24({ 23: [null, 20, 20] }),
      },
    })

    const diag = diagnoseNetwork(dims, true)
    expect(diag.level).toBe('tcp_degraded')
    expect(diag.label).toBe('TCP 高丢包')
  })

  test('跨整点刚采到 1 条随机丢包（< 5 条）时合并上一小时，不误报', () => {
    const dims = hydrate({
      v4_icmp: {
        cm: empty24({ 22: [150, 0, 60], 23: [150, 0, 1] }),
        cu: empty24({ 22: [150, 0, 60], 23: [150, 0, 1] }),
      },
      v4_tcp: {
        cm: empty24({ 22: [155, 0, 60], 23: [null, 1, 1] }),
        cu: empty24({ 22: [155, 0, 60], 23: [null, 1, 1] }),
      },
    })

    const diag = diagnoseNetwork(dims, true)
    expect(diag.level).toBe('ok')
    expect(diag.label).toBeNull()
  })

  test('ICMP 与 TCP 同时高丢包（线路/宿主机本身断网）不误判为 TCP 阻断', () => {
    const dims = hydrate({
      v4_icmp: {
        cm: empty24({ 23: [null, 20, 20] }),
        cu: empty24({ 23: [null, 20, 20] }),
      },
      v4_tcp: {
        cm: empty24({ 23: [null, 20, 20] }),
        cu: empty24({ 23: [null, 20, 20] }),
      },
    })

    expect(diagnoseNetwork(dims, true).level).toBe('ok')
  })

  test('离线节点永远不报 TCP 阻断', () => {
    const dims = hydrate({
      v4_icmp: { cm: empty24({ 23: [150, 0, 20] }) },
      v4_tcp: { cm: empty24({ 23: [null, 20, 20] }) },
    })

    expect(diagnoseNetwork(dims, false)).toMatchObject({
      level: 'ok',
      v6Available: false,
      label: null,
    })
  })
})

describe('getAvailableLatencyDims & pickNodeDefaultDim & filterRowsByIpVersion', () => {
  const emptyDiag = { level: 'ok' as const, v6Available: false, label: null, detail: null, recentLoss: {} }
  const sampleTrack = { cm: { isp: 'cm' as const, label: '移动', shortLabel: 'CM', blocks: [] } }

  test('按单机可用维度返回子集，默认优先 v4_icmp 并在缺失时回退', () => {
    expect(getAvailableLatencyDims(undefined)).toEqual([])
    expect(pickNodeDefaultDim(undefined)).toBe('v4_icmp')

    const icmpOnly: NodeLatencyBundle = {
      dims: { v4_icmp: sampleTrack },
      diagnosis: emptyDiag,
      source: 'legacy',
    }
    expect(getAvailableLatencyDims(icmpOnly)).toEqual(['v4_icmp'])
    expect(pickNodeDefaultDim(icmpOnly)).toBe('v4_icmp')

    const multi: NodeLatencyBundle = {
      dims: { v4_icmp: sampleTrack, v4_tcp: sampleTrack, v6_tcp: sampleTrack },
      diagnosis: emptyDiag,
      source: 'kv',
    }
    expect(getAvailableLatencyDims(multi)).toEqual(['v4_icmp', 'v4_tcp', 'v6_tcp'])
    expect(pickNodeDefaultDim(multi)).toBe('v4_icmp')

    const tcpOnly: NodeLatencyBundle = {
      dims: { v4_tcp: sampleTrack, v6_tcp: sampleTrack },
      diagnosis: emptyDiag,
      source: 'kv',
    }
    expect(getAvailableLatencyDims(tcpOnly)).toEqual(['v4_tcp', 'v6_tcp'])
    expect(pickNodeDefaultDim(tcpOnly)).toBe('v4_tcp')

    const v6Only: NodeLatencyBundle = {
      dims: { v6_tcp: sampleTrack },
      diagnosis: emptyDiag,
      source: 'kv',
    }
    expect(getAvailableLatencyDims(v6Only)).toEqual(['v6_tcp'])
    expect(pickNodeDefaultDim(v6Only)).toBe('v6_tcp')
  })

  test('filterRowsByIpVersion 正确拆分 IPv4 与 IPv6 原始明细行', () => {
    const rows = [
      makeTask({ task_id: 1, cron_source: 'tcping-v4-重庆移动', task_event_type: { tcp_ping: 'cq-cm-v4.ip.zstaticcdn.com:443' } }),
      makeTask({ task_id: 2, cron_source: 'tcping-v6-重庆移动', task_event_type: { tcp_ping: 'cq-cm-v6.ip.zstaticcdn.com:443' } }),
    ]
    expect(filterRowsByIpVersion(rows, 'all')).toHaveLength(2)
    expect(filterRowsByIpVersion(rows, 'v4').map(r => r.task_id)).toEqual([1])
    expect(filterRowsByIpVersion(rows, 'v6').map(r => r.task_id)).toEqual([2])
  })
})
