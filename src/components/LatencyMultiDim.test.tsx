import { describe, expect, test } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { LatencyDimToggle } from './LatencyDimToggle'
import { NetworkDiagBadges } from './NetworkDiagBadges'
import { NodeCard } from './NodeCard'
import { NodeTable } from './NodeTable'
import { NodeDetail } from './NodeDetail'
import {
  EMPTY_DIAGNOSIS,
  diagnoseNetwork,
  hydrateSummaryTracks,
  type LatencySummaryKv,
  type NodeLatencyBundle,
} from '../utils/latencySummary'
import type { Node } from '../types'

const HOUR = 3_600_000
const END_HOUR = Date.UTC(2026, 11, 7, 10, 0, 0)

function makeNode(overrides: Partial<Node> = {}): Node {
  return {
    uuid: 'u-hk-1',
    source: 'main',
    online: true,
    meta: {
      name: 'HK-BGP-01',
      region: 'HK',
      tags: [],
      hidden: false,
      virtualization: 'KVM',
      lat: null,
      lng: null,
      order: 0,
      price: 0,
      priceUnit: '$',
      priceCycle: 30,
      expireTime: '',
      trafficResetDay: 1,
      trafficBillingMode: 'dual',
    },
    static: {},
    dynamic: { uuid: 'u-hk-1', timestamp: END_HOUR, cpu_usage: 12 },
    history: [],
    ...overrides,
  }
}

function makeSummary(dims: LatencySummaryKv['dims']): LatencySummaryKv {
  return { v: 1, updatedAt: END_HOUR + 60_000, stepMs: HOUR, endHour: END_HOUR, dims }
}

function empty24(last: [number | null, number, number]) {
  return Array.from({ length: 24 }, (_, i) => (i === 23 ? last : null))
}

describe('多维网络组件渲染', () => {
  test('LatencyDimToggle 支持自定义维度子集并标记当前选中项', () => {
    const html = renderToStaticMarkup(
      <LatencyDimToggle value="v4_icmp" dims={['v4_icmp', 'v4_tcp']} onChange={() => {}} size="xs" />,
    )
    expect(html).toContain('v4 ICMP')
    expect(html).toContain('v4 TCP')
    expect(html).not.toContain('v6 TCP')
    expect(html).toContain('aria-checked="true"')
  })

  test('仅开启 v4 ICMP 的节点卡片不显示维度切换器，保持精简标题', () => {
    const dims = hydrateSummaryTracks(
      makeSummary({
        v4_icmp: { cm: empty24([60, 0, 20]) },
      }),
      'HK',
      END_HOUR + 60_000,
    )
    const bundle: NodeLatencyBundle = {
      dims,
      diagnosis: diagnoseNetwork(dims, true),
      source: 'kv',
    }
    const html = renderToStaticMarkup(<NodeCard node={makeNode()} latencyBundle={bundle} />)
    expect(html).toContain('网络质量 (24h)')
    expect(html).not.toContain('role="radiogroup"')
    expect(html).not.toContain('v4 TCP')
    expect(html).not.toContain('v6 TCP')
  })

  test('开启多维的节点卡片仅展示自身可用维度切换器，默认选中 v4 ICMP，健康时不显示诊断徽章', () => {
    const dims = hydrateSummaryTracks(
      makeSummary({
        v4_icmp: { cm: empty24([60, 0, 20]) },
        v4_tcp: { cm: empty24([65, 0, 20]) },
      }),
      'HK',
      END_HOUR + 60_000,
    )
    const diag = diagnoseNetwork(dims, true)
    expect(diag.level).toBe('ok')
    const bundle: NodeLatencyBundle = { dims, diagnosis: diag, source: 'kv' }

    const html = renderToStaticMarkup(<NodeCard node={makeNode()} latencyBundle={bundle} />)
    expect(html).toContain('role="radiogroup"')
    expect(html).toContain('v4 ICMP')
    expect(html).toContain('v4 TCP')
    expect(html).not.toContain('v6 TCP')
    expect(html).not.toContain('疑似 TCP 阻断')
    expect(html).not.toContain('TCP 高丢包')
    expect(html).not.toContain('v6 可用')
  })

  test('TCP 阻断且 v6 可用时，卡片内同时展示三维切换器与「疑似 TCP 阻断」「v6 可用」徽章', () => {
    const dims = hydrateSummaryTracks(
      makeSummary({
        v4_icmp: { cm: empty24([60, 0, 20]), cu: empty24([62, 0, 20]) },
        v4_tcp: { cm: empty24([null, 20, 20]), cu: empty24([null, 20, 20]) },
        v6_tcp: { cm: empty24([72, 0, 20]), cu: empty24([75, 0, 20]) },
      }),
      'HK',
      END_HOUR + 60_000,
    )
    const bundle: NodeLatencyBundle = {
      dims,
      diagnosis: diagnoseNetwork(dims, true),
      source: 'kv',
    }

    const html = renderToStaticMarkup(<NodeCard node={makeNode()} latencyBundle={bundle} />)
    expect(html).toContain('v4 ICMP')
    expect(html).toContain('v4 TCP')
    expect(html).toContain('v6 TCP')
    expect(html).toContain('疑似 TCP 阻断')
    expect(html).toContain('v6 可用')
  })

  test('完全未开启监控的节点卡片显示空状态提示', () => {
    const html = renderToStaticMarkup(<NodeCard node={makeNode()} latencyBundle={undefined} />)
    expect(html).toContain('此服务器未开启网络质量监控')
    expect(html).not.toContain('role="radiogroup"')
  })

  test('NetworkDiagBadges 在 ok 状态下不渲染任何内容', () => {
    expect(renderToStaticMarkup(<NetworkDiagBadges diagnosis={EMPTY_DIAGNOSIS} />)).toBe('')
  })

  test('NodeTable 展示默认维度延迟、多维悬浮汇总与诊断徽章', () => {
    const dims = hydrateSummaryTracks(
      makeSummary({
        v4_icmp: { cm: empty24([50, 0, 20]), cu: empty24([52, 0, 20]) },
        v4_tcp: { cm: empty24([null, 20, 20]), cu: empty24([null, 20, 20]) },
        v6_tcp: { cm: empty24([78, 0, 20]) },
      }),
      'HK',
      END_HOUR + 60_000,
    )
    const bundle: NodeLatencyBundle = {
      dims,
      diagnosis: diagnoseNetwork(dims, true),
      source: 'kv',
    }
    const html = renderToStaticMarkup(
      <NodeTable
        nodes={[makeNode()]}
        latencyBundles={new Map([['u-hk-1', bundle]])}
        statuses={new Map([['u-hk-1', 'normal']])}
        counters={new Map()}
        sort="default"
        sortDir="asc"
        onSort={() => {}}
        onOpen={() => {}}
        showSource={false}
      />,
    )
    expect(html).toContain('延迟 24h')
    expect(html).toContain('51 ms')
    expect(html).toContain('v4 ICMP (CM/CU/CT): 50/52/—ms · v4 TCP (CM/CU/CT): 无回包 · v6 TCP (CM/CU/CT): 78/—/—ms')
    expect(html).toContain('疑似 TCP 阻断')
    expect(html).toContain('v6 可用')
  })

  test('NodeDetail 仅渲染该节点实际开启的维度，不展示未开启空卡片', () => {
    const dims = hydrateSummaryTracks(
      makeSummary({
        v4_icmp: { cm: empty24([50, 0, 20]), cu: empty24([52, 0, 20]) },
        v4_tcp: { cm: empty24([null, 20, 20]), cu: empty24([null, 20, 20]) },
      }),
      'HK',
      END_HOUR + 60_000,
    )
    const bundle: NodeLatencyBundle = {
      dims,
      diagnosis: diagnoseNetwork(dims, true),
      source: 'kv',
    }
    const html = renderToStaticMarkup(
      <NodeDetail
        node={makeNode()}
        onClose={() => {}}
        pool={null}
        latencyBundle={bundle}
      />,
    )
    expect(html).toContain('网络质量总览 (24h)')
    expect(html).toContain('IPv4 ICMP')
    expect(html).toContain('均值 50/52/—ms')
    expect(html).toContain('IPv4 TCP')
    expect(html).not.toContain('IPv6 TCP')
    expect(html).toContain('疑似 TCP 阻断')
    expect(html).toContain('展开按需加载')
  })
})
