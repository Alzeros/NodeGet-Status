import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import worker from './latency-summary-worker.js'
import {
  LATENCY_SUMMARY_KV_KEY,
  diagnoseNetwork,
  hydrateSummaryTracks,
  parseLatencySummaryKv,
} from '../src/utils/latencySummary.ts'

const HOUR = 3_600_000
const MIN = 60_000
const UUID = 'node-1'
const T_BASE = Date.UTC(2026, 11, 7, 10, 0, 0)

let kv
let calls
let uuids
let taskRows
let nextTaskId
let failKvRead
let queryOrder

function pushRow({
  uuid = UUID,
  timestamp,
  type = 'ping',
  target,
  cron_source,
  ms,
  success = ms != null,
}) {
  const id = nextTaskId++
  taskRows.push({
    task_id: id,
    uuid,
    timestamp,
    success,
    cron_source,
    task_event_type: { [type]: target },
    task_event_result: success && ms != null ? { [type]: ms } : null,
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  kv = new Map()
  calls = []
  uuids = [UUID]
  taskRows = []
  nextTaskId = 1
  failKvRead = false
  queryOrder = 'desc'

  globalThis.nodeget = async (method, params) => {
    calls.push({ method, params })
    switch (method) {
      case 'nodeget-server_list_all_agent_uuid':
        return { result: { uuids } }
      case 'kv_get_multi_value':
        if (failKvRead) return { error: { message: 'db busy' } }
        return {
          result: params.namespace_key.map(({ namespace, key }) => ({
            namespace,
            key,
            value: kv.get(`${namespace}|${key}`) ?? null,
          })),
        }
      case 'kv_set_value':
        kv.set(`${params.namespace}|${params.key}`, params.value)
        return { result: true }
      case 'task_query': {
        const conds = params.task_data_query?.condition ?? []
        const uuidCond = conds.find(c => 'uuid' in c)?.uuid
        const typeCond = conds.find(c => 'type' in c)?.type
        const range = conds.find(c => 'timestamp_from_to' in c)?.timestamp_from_to
        const matched = taskRows
          .filter(r => (!uuidCond || r.uuid === uuidCond))
          .filter(r => (!typeCond || typeCond in r.task_event_type))
          .filter(r => (!range || (r.timestamp >= range[0] && r.timestamp <= range[1])))
          .sort((a, b) =>
            queryOrder === 'desc'
              ? b.timestamp - a.timestamp || b.task_id - a.task_id
              : a.timestamp - b.timestamp || a.task_id - b.task_id,
          )
        // 模拟真实主控单次返回最多 1000 行（真实主控按时间倒序返回）
        return { result: matched.slice(0, 1000) }
      }
      default:
        return { error: { message: `unknown method ${method}` } }
    }
  }
})

afterEach(() => {
  vi.useRealTimers()
  delete globalThis.nodeget
})

async function run(now) {
  vi.setSystemTime(now)
  calls.length = 0
  const res = await worker.onCall({ token: 't' })
  expect(res.error).toBeUndefined()
  return res
}

function readSummary(uuid = UUID) {
  return parseLatencySummaryKv(kv.get(`${uuid}|${LATENCY_SUMMARY_KV_KEY}`))
}

describe('latency-summary-worker 预聚合与增量冻结', () => {
  test('首次冷启动聚合三维（v4_icmp / v4_tcp / v6_tcp）三网 24h 小时桶，并与前端解析与诊断完全互通', async () => {
    const hPrev = T_BASE - 3 * HOUR
    const hCur = T_BASE

    // 3 小时前：v4_icmp 与 v4_tcp 都正常
    pushRow({ timestamp: hPrev + MIN, type: 'ping', target: 'cq-cm-v4.ip.zstaticcdn.com', cron_source: 'ping-重庆移动', ms: 60 })
    pushRow({ timestamp: hPrev + 2 * MIN, type: 'ping', target: 'cq-cm-v4.ip.zstaticcdn.com', cron_source: 'ping-重庆移动', ms: 80 })
    pushRow({ timestamp: hPrev + MIN, type: 'tcp_ping', target: 'cq-cm-v4.ip.zstaticcdn.com:443', cron_source: 'tcping-v4-重庆移动', ms: 65 })

    // 当前小时：v4_icmp 正常，v4_tcp 全挂（10 条），v6_tcp 正常（5 条）
    for (let i = 0; i < 10; i++) {
      pushRow({ timestamp: hCur + i * MIN, type: 'ping', target: 'cq-cm-v4.ip.zstaticcdn.com', cron_source: 'ping-重庆移动', ms: 62 })
      pushRow({ timestamp: hCur + i * MIN, type: 'tcp_ping', target: 'cq-cm-v4.ip.zstaticcdn.com:443', cron_source: 'tcping-v4-重庆移动', ms: null, success: false })
    }
    for (let i = 0; i < 5; i++) {
      pushRow({ timestamp: hCur + i * MIN, type: 'tcp_ping', target: 'example.com:443', cron_source: 'tcpingv6-重庆移动', ms: 85.4 })
    }

    const res = await run(hCur + 15 * MIN)
    expect(res).toMatchObject({ updated: 1, total: 1 })

    const summary = readSummary()
    expect(summary).not.toBeNull()
    expect(summary.endHour).toBe(hCur)
    expect(summary.dims.v4_icmp?.cm?.[20]).toEqual([70, 0, 2]) // hPrev = endHour - 3h → index 20
    expect(summary.dims.v4_icmp?.cm?.[23]).toEqual([62, 0, 10])
    expect(summary.dims.v4_tcp?.cm?.[20]).toEqual([65, 0, 1])
    expect(summary.dims.v4_tcp?.cm?.[23]).toEqual([null, 10, 10]) // 100% 丢包 avg 为 null
    expect(summary.dims.v6_tcp?.cm?.[23]).toEqual([85.4, 0, 5])

    // 端到端喂给前端 hydrate + diagnose
    const hydrated = hydrateSummaryTracks(summary, 'HK', hCur + 15 * MIN)
    const diag = diagnoseNetwork(hydrated, true)
    expect(diag.level).toBe('tcp_blocked')
    expect(diag.v6Available).toBe(true)
  })

  test('热运行只查最近 2 小时窗口，并完整保留 2 小时前已冻结的历史桶', async () => {
    const hOld = T_BASE - 5 * HOUR
    const hCur = T_BASE
    pushRow({ timestamp: hOld + MIN, type: 'ping', target: '221.5.203.98', cron_source: 'ping-重庆联通', ms: 123.4 })
    pushRow({ timestamp: hCur + MIN, type: 'ping', target: '221.5.203.98', cron_source: 'ping-重庆联通', ms: 90 })

    // 首次冷启动写入
    await run(hCur + 5 * MIN)
    expect(readSummary().dims.v4_icmp?.cu?.[18]).toEqual([123.4, 0, 1])

    // 模拟旧数据已经被从 task 表清掉（或热运行不扫描它）
    taskRows = taskRows.filter(r => r.timestamp >= hCur - HOUR)
    pushRow({ timestamp: hCur + 6 * MIN, type: 'ping', target: '221.5.203.98', cron_source: 'ping-重庆联通', ms: 110 })

    // 5 分钟后热运行
    await run(hCur + 10 * MIN)
    const queryRanges = calls
      .filter(c => c.method === 'task_query')
      .map(c => c.params.task_data_query.condition.find(x => 'timestamp_from_to' in x).timestamp_from_to)

    expect(queryRanges.length).toBe(2) // ping + tcp_ping 各 1 次
    for (const [from] of queryRanges) {
      expect(from).toBe(hCur - HOUR) // 只回溯 2 小时（当前小时 + 上一小时）
    }

    const updated = readSummary()
    // 5 小时前的冻结桶仍在
    expect(updated.dims.v4_icmp?.cu?.[18]).toEqual([123.4, 0, 1])
    // 当前小时重算后为 (90 + 110) / 2 = 100，无重复计数
    expect(updated.dims.v4_icmp?.cu?.[23]).toEqual([100, 0, 2])
  })

  test('超过 1000 行时在真实后端 DESC 倒序与 ASC 正序下都能正确翻页且同毫秒不漏不重', async () => {
    const hCur = T_BASE
    // 注入 1250 条 tcp_ping（触发单块内翻页），其中边界第 1000/1001 条故意同毫秒
    for (let i = 0; i < 1250; i++) {
      const ts = hCur + Math.floor(i / 2) * 1000
      pushRow({
        timestamp: ts,
        type: 'tcp_ping',
        target: 'cq-cm-v4.ip.zstaticcdn.com:443',
        cron_source: 'tcping-v4-重庆移动',
        ms: 50,
      })
    }

    // 默认 DESC（真实主控顺序）
    queryOrder = 'desc'
    await run(hCur + 20 * MIN)
    expect(readSummary().dims.v4_tcp?.cm?.[23]).toEqual([50, 0, 1250])

    // 切换 ASC 也同样完整
    kv.clear()
    queryOrder = 'asc'
    await run(hCur + 20 * MIN)
    expect(readSummary().dims.v4_tcp?.cm?.[23]).toEqual([50, 0, 1250])
  })

  test('长时间停机恢复时自动补扫缺失的小时缺口', async () => {
    const h0 = T_BASE - 6 * HOUR
    pushRow({ timestamp: h0 + MIN, type: 'ping', target: '222.176.94.226', cron_source: 'ping-重庆电信', ms: 40 })
    await run(h0 + 10 * MIN)

    // 停机 4 小时后恢复，期间 h0+2h 有新数据
    const hMid = h0 + 2 * HOUR
    const hNow = h0 + 4 * HOUR
    pushRow({ timestamp: hMid + MIN, type: 'ping', target: '222.176.94.226', cron_source: 'ping-重庆电信', ms: 55 })
    pushRow({ timestamp: hNow + MIN, type: 'ping', target: '222.176.94.226', cron_source: 'ping-重庆电信', ms: 60 })

    await run(hNow + 5 * MIN)
    const summary = readSummary()
    expect(summary.endHour).toBe(hNow)
    expect(summary.dims.v4_icmp?.ct?.[19]).toEqual([40, 0, 1]) // h0 = hNow - 4h → index 19
    expect(summary.dims.v4_icmp?.ct?.[21]).toEqual([55, 0, 1]) // hMid = hNow - 2h → index 21
    expect(summary.dims.v4_icmp?.ct?.[23]).toEqual([60, 0, 1]) // hNow → index 23
  })

  test('KV 预读失败时整轮中止，绝不覆盖清空既有历史桶', async () => {
    failKvRead = true
    vi.setSystemTime(T_BASE)
    const res = await worker.onCall({ token: 't' })
    expect(res.ok).toBe(false)
    expect(calls.filter(c => c.method === 'kv_set_value')).toHaveLength(0)
  })
})
