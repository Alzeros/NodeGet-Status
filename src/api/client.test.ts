import { afterEach, describe, test, expect, vi } from 'vitest'
import { RpcClient, RpcError } from './client'

// 可控的 WebSocket 替身：何时握手成功、何时断开、回什么，都由测试决定
class FakeWebSocket {
  static readonly OPEN = 1
  static instances: FakeWebSocket[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []

  constructor(public url: string) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.readyState = 3
    this.onclose?.({ code: 1006 })
  }

  accept() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  replyLast(result: unknown) {
    const { id } = JSON.parse(this.sent[this.sent.length - 1])
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id, result }) })
  }

  replyLastError(code: number, message: string) {
    const { id } = JSON.parse(this.sent[this.sent.length - 1])
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) })
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  FakeWebSocket.instances = []
})

describe('RpcClient', () => {
  test('首连没握手就断开，重连成功后新的调用能正常发出', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const client = new RpcClient('wss://backend.example', 'token', 'test')
    const firstOpen = client.opened
    firstOpen.catch(() => {})
    FakeWebSocket.instances[0].close()
    await expect(firstOpen).rejects.toThrow()

    await vi.advanceTimersByTimeAsync(2000) // RECONNECT_DELAY_MS
    expect(FakeWebSocket.instances).toHaveLength(2)
    FakeWebSocket.instances[1].accept()

    const call = client.call<{ uuids: string[] }>('nodeget-server_list_all_agent_uuid')
    await vi.advanceTimersByTimeAsync(0)
    FakeWebSocket.instances[1].replyLast({ uuids: ['a'] })
    await expect(call).resolves.toEqual({ uuids: ['a'] })
    client.close()
  })

  test('RPC 返回错误时抛出带错误码的 RpcError', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const client = new RpcClient('wss://backend.example', 'ro-token', 'test')
    FakeWebSocket.instances[0].accept()

    const call = client.call('kv_set_value', { namespace: 'ns', key: 'metadata_name', value: 'x' })
    await Promise.resolve()
    FakeWebSocket.instances[0].replyLastError(102, 'Permission denied: Invalid credentials')

    await expect(call).rejects.toMatchObject({
      name: 'RpcError',
      code: 102,
      message: 'Permission denied: Invalid credentials',
    })
    await call.catch(err => {
      expect(err).toBeInstanceOf(RpcError)
    })
    client.close()
  })

  test('单次调用传入 tokenOverride 仅覆盖本次请求，不污染默认 token', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const client = new RpcClient('wss://backend.example', 'ro-token', 'test')
    FakeWebSocket.instances[0].accept()

    const p1 = client.call('kv_set_value', { namespace: 'ns', key: 'metadata_name', value: 'x' }, 10000, 'rw-token')
    await Promise.resolve()
    const sent1 = JSON.parse(FakeWebSocket.instances[0].sent[0])
    expect(sent1.params.token).toBe('rw-token')
    FakeWebSocket.instances[0].replyLast({ success: true })
    await expect(p1).resolves.toEqual({ success: true })

    const p2 = client.call('kv_get_value', { namespace: 'ns', key: 'metadata_name' })
    await Promise.resolve()
    const sent2 = JSON.parse(FakeWebSocket.instances[0].sent[1])
    expect(sent2.params.token).toBe('ro-token')
    FakeWebSocket.instances[0].replyLast('x')
    await expect(p2).resolves.toBe('x')
    client.close()
  })
})
