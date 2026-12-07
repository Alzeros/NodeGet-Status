import { describe, expect, test } from 'vitest'
import {
  clearAllStoredAdminTokens,
  loadStoredAdminTokens,
  matchKvPattern,
  parseTokenCapabilities,
  removeStoredAdminToken,
  saveStoredAdminToken,
} from './adminAuth'
import type { TokenInfo } from '../types'

const SAMPLE_KEYS = ['metadata_name', 'metadata_region', 'metadata_price', 'metadata_traffic_limit']

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    key(index: number) {
      return [...map.keys()][index] ?? null
    },
    removeItem(key: string) {
      map.delete(key)
    },
    setItem(key: string, value: string) {
      map.set(key, String(value))
    },
  }
}

describe('matchKvPattern', () => {
  test('支持通配符与精确匹配，并转义正则特殊字符', () => {
    expect(matchKvPattern('metadata_*', 'metadata_name')).toBe(true)
    expect(matchKvPattern('metadata_*', 'metadata_traffic_limit')).toBe(true)
    expect(matchKvPattern('metadata_*', 'other_key')).toBe(false)
    expect(matchKvPattern('*', 'anything')).toBe(true)
    expect(matchKvPattern('metadata_name', 'metadata_name')).toBe(true)
    expect(matchKvPattern('metadata_name', 'metadata_name2')).toBe(false)
    expect(matchKvPattern('a.b_*', 'a.b_1')).toBe(true)
    expect(matchKvPattern('a.b_*', 'axb_1')).toBe(false)
  })
})

describe('parseTokenCapabilities', () => {
  const NOW = Date.UTC(2026, 11, 7, 12, 0, 0)

  test('Super Token（空 token_limit）拥有完整读写删权限', () => {
    const info: TokenInfo = {
      token_key: 'rootKey',
      username: 'root',
      timestamp_from: null,
      timestamp_to: null,
      token_limit: [],
    }
    expect(parseTokenCapabilities(info, SAMPLE_KEYS, NOW)).toEqual({
      valid: true,
      canWriteMeta: true,
      canDeleteMeta: true,
      isSuper: true,
      tokenKey: 'rootKey',
      username: 'root',
      expiresAt: null,
    })
  })

  test('含 global scope 下 metadata_* write 与 delete 的常规 Token 通过校验', () => {
    const info: TokenInfo = {
      token_key: 'testTokenKey001',
      username: 'admin-meta',
      timestamp_from: null,
      timestamp_to: null,
      token_limit: [
        {
          scopes: ['global'],
          permissions: [
            { kv: { read: 'metadata_*' } },
            { kv: { write: 'metadata_*' } },
            { kv: { delete: 'metadata_*' } },
          ],
        },
      ],
    }
    const res = parseTokenCapabilities(info, SAMPLE_KEYS, NOW)
    expect(res.valid).toBe(true)
    expect(res.canWriteMeta).toBe(true)
    expect(res.canDeleteMeta).toBe(true)
    expect(res.isSuper).toBe(false)
  })

  test('仅含 read 权限的只读 Token 被拒绝并给出明确原因', () => {
    const info: TokenInfo = {
      token_key: 'roKey',
      token_limit: [
        {
          scopes: ['global'],
          permissions: [{ kv: { read: 'metadata_*' } }],
        },
      ],
    }
    const res = parseTokenCapabilities(info, SAMPLE_KEYS, NOW)
    expect(res.valid).toBe(false)
    expect(res.canWriteMeta).toBe(false)
    expect(res.reason).toContain('写入权限')
  })

  test('有 write 权限但缺少 delete 权限时允许解锁并标记 canDeleteMeta=false', () => {
    const info: TokenInfo = {
      token_key: 'writeOnly',
      token_limit: [
        {
          scopes: ['global'],
          permissions: [{ kv: { write: 'metadata_*' } }],
        },
      ],
    }
    const res = parseTokenCapabilities(info, SAMPLE_KEYS, NOW)
    expect(res.valid).toBe(true)
    expect(res.canWriteMeta).toBe(true)
    expect(res.canDeleteMeta).toBe(false)
  })

  test('非 global scope 的权限不足以覆盖全部节点时拒绝解锁', () => {
    const info: TokenInfo = {
      token_key: 'scoped',
      token_limit: [
        {
          scopes: ['only-one-uuid'],
          permissions: [{ kv: { write: 'metadata_*' } }, { kv: { delete: 'metadata_*' } }],
        },
      ],
    }
    const res = parseTokenCapabilities(info, SAMPLE_KEYS, NOW)
    expect(res.valid).toBe(false)
    expect(res.canWriteMeta).toBe(false)
  })

  test('校验 timestamp_from 与 timestamp_to（兼容秒与毫秒时间戳）', () => {
    const expiredSec: TokenInfo = {
      token_limit: [],
      timestamp_to: Math.floor((NOW - 60_000) / 1000),
    }
    expect(parseTokenCapabilities(expiredSec, SAMPLE_KEYS, NOW)).toMatchObject({
      valid: false,
      reason: 'Token 已过期',
    })

    const notYetActiveMs: TokenInfo = {
      token_limit: [],
      timestamp_from: NOW + 60_000,
    }
    expect(parseTokenCapabilities(notYetActiveMs, SAMPLE_KEYS, NOW)).toMatchObject({
      valid: false,
      reason: 'Token 尚未生效',
    })

    const activeMs: TokenInfo = {
      token_limit: [],
      timestamp_from: NOW - 60_000,
      timestamp_to: NOW + 3600_000,
    }
    expect(parseTokenCapabilities(activeMs, SAMPLE_KEYS, NOW)).toMatchObject({
      valid: true,
      expiresAt: NOW + 3600_000,
    })
  })
})

describe('admin token storage', () => {
  test('默认存 sessionStorage，切换记住本机时互斥迁移到 localStorage，锁定后全清', () => {
    const session = createMemoryStorage()
    const local = createMemoryStorage()
    const stores = { session, local }

    saveStoredAdminToken('master-1', 'tok-session', false, stores)
    expect(loadStoredAdminTokens(stores)).toEqual({
      'master-1': { token: 'tok-session', persisted: false },
    })
    expect(local.length).toBe(0)

    saveStoredAdminToken('master-1', 'tok-local', true, stores)
    expect(loadStoredAdminTokens(stores)).toEqual({
      'master-1': { token: 'tok-local', persisted: true },
    })
    expect(session.getItem('nodeget.adminTokens')).toBeNull()

    saveStoredAdminToken('master-2', 'tok-2', false, stores)
    removeStoredAdminToken('master-1', stores)
    expect(loadStoredAdminTokens(stores)).toEqual({
      'master-2': { token: 'tok-2', persisted: false },
    })

    clearAllStoredAdminTokens(stores)
    expect(loadStoredAdminTokens(stores)).toEqual({})
  })
})
