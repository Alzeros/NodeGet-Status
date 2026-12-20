import { describe, expect, test, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { HistorySample, Node } from '../types'
import { StatsView } from './StatsView'

// SSR 不测浮层几何；只将布局 effect 换为同样不在服务端执行的 effect，避免 React 的预期警告。
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return { ...react, useLayoutEffect: react.useEffect }
})

function node(name: string, current: number, history: number[]): Node {
  const samples: HistorySample[] = history.map((cpu, i) => ({
    t: i,
    cpu,
    mem: null,
    disk: null,
    netIn: 0,
    netOut: 0,
  }))
  return {
    uuid: name,
    source: 'main',
    online: true,
    static: {},
    dynamic: { uuid: name, timestamp: 1, cpu_usage: current },
    history: samples,
    meta: { name, region: '', price: 0, priceCycle: 30, expireTime: '' },
  } as Node
}

function rankSection(html: string) {
  return html.slice(html.indexOf('资源占用排行'), html.indexOf('成本排行'))
}

describe('资源占用排行', () => {
  test('按当前瞬时值排序，历史样本不参与', () => {
    // 历史均值高、当前值低的机器不该排前面：榜单要和显示的数值一致
    const spiky = node('spiky-node', 20, [90, 90, 90, 90])
    const steady = node('steady-node', 60, [10, 10, 10, 10])
    const ranking = rankSection(renderToStaticMarkup(<StatsView nodes={[spiky, steady]} statuses={new Map()} showSource={false} />))

    expect(ranking.indexOf('steady-node')).toBeLessThan(ranking.indexOf('spiky-node'))
    expect(ranking).toContain('60.0%')
    expect(ranking).toContain('20.0%')
  })
})
