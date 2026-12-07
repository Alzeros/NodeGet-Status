import { describe, expect, test, vi } from 'vitest'
import { createLatencyPoller, fetchLazyNodeLatency } from './latencyLoader'
import { LATENCY_SUMMARY_KV_KEY, type LatencySummaryKv } from './latencySummary'
import type { TaskQueryResult } from '../types'

const HOUR = 3_600_000
const T0 = Date.UTC(2026, 11, 7, 10, 0, 0)

function makeKvSummary(endHour = T0): LatencySummaryKv {
  return {
    v: 1,
    updatedAt: endHour + 60_000,
    stepMs: HOUR,
    endHour,
    dims: {
      v4_tcp: {
        cm: Array.from({ length: 24 }, (_, i) => (i === 23 ? [68.5, 0, 60] : null)),
      },
    },
  }
}

function makePingRow(uuid: string, ts: number, id = 1): TaskQueryResult {
  return {
    task_id: id,
    timestamp: ts,
    uuid,
    success: true,
    cron_source: 'ping-重庆移动',
    task_event_type: { ping: 'cq-cm-v4.ip.zstaticcdn.com' },
    task_event_result: { ping: 55 },
  }
}

describe('createLatencyPoller (KV 优先 + 优雅降级回退)', () => {
  test('KV 命中时仅发 1 次 kvGetMulti、完全不调用 taskQuery，并遵守 60s 节流', async () => {
    const kvGet = vi.fn().mockResolvedValue([
      { namespace: 'u1', key: LATENCY_SUMMARY_KV_KEY, value: JSON.stringify(makeKvSummary()) },
    ])
    const taskQuery = vi.fn()
    const poller = createLatencyPoller({ kvGet, taskQuery })

    const r1 = await poller.pollSource({
      source: 'main',
      uuids: ['u1', 'u2'],
      now: T0 + 10_000,
      getRegion: () => 'HK',
    })
    expect(kvGet).toHaveBeenCalledTimes(1)
    expect(taskQuery).not.toHaveBeenCalled()
    expect(r1.mode).toBe('kv')
    expect(r1.kvUpdates.get('u1')?.endHour).toBe(T0)

    // 30 秒后再调一次：KV 模式下跳过（未到 60s 间隔）
    const r2 = await poller.pollSource({
      source: 'main',
      uuids: ['u1', 'u2'],
      now: T0 + 40_000,
      getRegion: () => 'HK',
    })
    expect(r2.skipped).toBe(true)
    expect(kvGet).toHaveBeenCalledTimes(1)

    // 65 秒后再调一次：正常续拉 KV
    await poller.pollSource({
      source: 'main',
      uuids: ['u1', 'u2'],
      now: T0 + 75_000,
      getRegion: () => 'HK',
    })
    expect(kvGet).toHaveBeenCalledTimes(2)
    expect(taskQuery).not.toHaveBeenCalled()
  })

  test('主控未部署 Worker（KV 返回空）时自动回退到原有 ping taskQuery 增量模式', async () => {
    const kvGet = vi.fn().mockResolvedValue([
      { namespace: 'u1', key: LATENCY_SUMMARY_KV_KEY, value: null },
    ])
    const taskQuery = vi.fn().mockResolvedValue([makePingRow('u1', T0 - 60_000, 1)])
    const poller = createLatencyPoller({ kvGet, taskQuery })

    const r1 = await poller.pollSource({
      source: 'main',
      uuids: ['u1'],
      now: T0,
      getRegion: () => 'HK',
    })
    expect(r1.mode).toBe('legacy')
    expect(taskQuery).toHaveBeenCalledTimes(1)
    expect(r1.legacyUpdates.get('u1')?.cm?.blocks.at(-1)?.avg).toBe(55)
  })

  test('已确认 KV 模式的主控遇到临时 KV 网络抖动时，绝不回退狂扫 taskQuery', async () => {
    const kvGet = vi
      .fn()
      .mockResolvedValueOnce([
        { namespace: 'u1', key: LATENCY_SUMMARY_KV_KEY, value: JSON.stringify(makeKvSummary()) },
      ])
      .mockRejectedValueOnce(new Error('timeout'))
    const taskQuery = vi.fn()
    const poller = createLatencyPoller({ kvGet, taskQuery })

    await poller.pollSource({ source: 'main', uuids: ['u1'], now: T0, getRegion: () => 'HK' })
    const r2 = await poller.pollSource({
      source: 'main',
      uuids: ['u1'],
      now: T0 + 65_000,
      getRegion: () => 'HK',
    })

    expect(r2.mode).toBe('kv')
    expect(r2.kvUpdates.size).toBe(0)
    expect(taskQuery).not.toHaveBeenCalled()
  })
})

describe('fetchLazyNodeLatency (详情页按需懒加载)', () => {
  test('pingEnabled=false 且 tcpEnabled=false 时零请求', async () => {
    const query = vi.fn()
    const res = await fetchLazyNodeLatency({
      uuid: 'u1',
      now: T0,
      windowMs: HOUR,
      pingEnabled: false,
      tcpEnabled: false,
      query,
    })
    expect(query).not.toHaveBeenCalled()
    expect(res.pingFetched).toBe(false)
    expect(res.tcpFetched).toBe(false)
  })

  test('仅展开 TCP Ping 时只查询 tcp_ping，不查询 ping', async () => {
    const query = vi.fn().mockResolvedValue([
      {
        task_id: 10,
        timestamp: T0 - 10_000,
        uuid: 'u1',
        success: true,
        cron_source: 'tcping-v4-重庆移动',
        task_event_type: { tcp_ping: 'cq-cm-v4.ip.zstaticcdn.com:443' },
        task_event_result: { tcp_ping: 66 },
      } satisfies TaskQueryResult,
    ])
    const res = await fetchLazyNodeLatency({
      uuid: 'u1',
      now: T0,
      windowMs: HOUR,
      pingEnabled: false,
      tcpEnabled: true,
      query,
    })
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0][1]).toBe('tcp_ping')
    expect(res.pingFetched).toBe(false)
    expect(res.tcpFetched).toBe(true)
    expect(res.tcpBuf?.rows).toHaveLength(1)
  })
})
