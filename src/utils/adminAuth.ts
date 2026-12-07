import type { TokenInfo } from '../types'

export const ADMIN_STORAGE_KEY = 'nodeget.adminTokens'

export interface TokenCapabilities {
  valid: boolean
  reason?: string
  canWriteMeta: boolean
  canDeleteMeta: boolean
  isSuper: boolean
  tokenKey?: string
  username?: string
  expiresAt: number | null
}

export interface StoredAdminToken {
  token: string
  persisted: boolean
}

export interface StoragePair {
  session?: Storage | null
  local?: Storage | null
}

function normalizeTsMs(ts: number | null | undefined): number | null {
  if (ts == null || !Number.isFinite(ts)) return null
  return ts < 1_000_000_000_000 ? ts * 1000 : ts
}

/** 将 NodeGet KV 权限通配模式（如 "metadata_*"、"*"）匹配到具体 key */
export function matchKvPattern(pattern: string, key: string): boolean {
  if (!pattern) return false
  if (pattern === '*') return true
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`).test(key)
}

/**
 * 解析 NodeGet `token_get` 返回的权限结构，判定是否可用于编辑全部业务 metadata。
 * 纯函数，无副作用，可复用于解锁校验与刷新静默复验。
 */
export function parseTokenCapabilities(
  info: TokenInfo | null | undefined,
  requiredKeys: readonly string[],
  nowMs = Date.now(),
): TokenCapabilities {
  if (!info || typeof info !== 'object') {
    return {
      valid: false,
      reason: '无法解析 Token 信息',
      canWriteMeta: false,
      canDeleteMeta: false,
      isSuper: false,
      expiresAt: null,
    }
  }

  const fromMs = normalizeTsMs(info.timestamp_from)
  const toMs = normalizeTsMs(info.timestamp_to)
  const base = {
    tokenKey: typeof info.token_key === 'string' ? info.token_key : undefined,
    username: typeof info.username === 'string' ? info.username : undefined,
    expiresAt: toMs,
  }

  if (fromMs != null && nowMs < fromMs) {
    return {
      ...base,
      valid: false,
      reason: 'Token 尚未生效',
      canWriteMeta: false,
      canDeleteMeta: false,
      isSuper: false,
    }
  }

  if (toMs != null && nowMs > toMs) {
    return {
      ...base,
      valid: false,
      reason: 'Token 已过期',
      canWriteMeta: false,
      canDeleteMeta: false,
      isSuper: false,
    }
  }

  // Super Token：数据库中固定 token_limit 为空数组，可绕过所有权限限制
  if (Array.isArray(info.token_limit) && info.token_limit.length === 0) {
    return {
      ...base,
      valid: true,
      canWriteMeta: true,
      canDeleteMeta: true,
      isSuper: true,
    }
  }

  const writePatterns: string[] = []
  const deletePatterns: string[] = []

  for (const rule of info.token_limit ?? []) {
    const scopes = Array.isArray(rule?.scopes) ? rule.scopes : []
    const coversAllNodes = scopes.some(s => {
      const v = String(s).trim().toLowerCase()
      return v === 'global' || v === '*'
    })
    if (!coversAllNodes) continue

    for (const perm of rule.permissions ?? []) {
      if (!perm || typeof perm !== 'object') continue
      const kv = perm.kv
      if (!kv || typeof kv !== 'object') continue
      const kvObj = kv as Record<string, unknown>
      if (typeof kvObj.write === 'string') writePatterns.push(kvObj.write)
      if (typeof kvObj.delete === 'string') deletePatterns.push(kvObj.delete)
    }
  }

  const canWriteMeta =
    requiredKeys.length > 0 &&
    requiredKeys.every(key => writePatterns.some(pattern => matchKvPattern(pattern, key)))
  const canDeleteMeta =
    requiredKeys.length > 0 &&
    requiredKeys.every(key => deletePatterns.some(pattern => matchKvPattern(pattern, key)))

  if (!canWriteMeta) {
    return {
      ...base,
      valid: false,
      reason: '该 Token 缺少 metadata_* 写入权限，请勿使用只读 Token',
      canWriteMeta: false,
      canDeleteMeta: false,
      isSuper: false,
    }
  }

  return {
    ...base,
    valid: true,
    canWriteMeta: true,
    canDeleteMeta,
    isSuper: false,
  }
}

function defaultStores(stores?: StoragePair): { session: Storage | null; local: Storage | null } {
  if (stores) {
    return {
      session: stores.session ?? null,
      local: stores.local ?? null,
    }
  }
  const safe = (getter: () => Storage) => {
    try {
      return getter()
    } catch {
      return null
    }
  }
  return {
    session: safe(() => globalThis.sessionStorage),
    local: safe(() => globalThis.localStorage),
  }
}

function readMap(storage: Storage | null): Record<string, string> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(ADMIN_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim()) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function writeMap(storage: Storage | null, map: Record<string, string>) {
  if (!storage) return
  try {
    if (Object.keys(map).length === 0) storage.removeItem(ADMIN_STORAGE_KEY)
    else storage.setItem(ADMIN_STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* 隐私模式或空间已满时忽略持久化失败，仅保留内存态 */
  }
}

export function loadStoredAdminTokens(stores?: StoragePair): Record<string, StoredAdminToken> {
  const { session, local } = defaultStores(stores)
  const out: Record<string, StoredAdminToken> = {}
  for (const [source, token] of Object.entries(readMap(local))) {
    out[source] = { token, persisted: true }
  }
  for (const [source, token] of Object.entries(readMap(session))) {
    out[source] = { token, persisted: false }
  }
  return out
}

export function saveStoredAdminToken(
  source: string,
  token: string,
  remember: boolean,
  stores?: StoragePair,
) {
  const { session, local } = defaultStores(stores)
  const sessionMap = readMap(session)
  const localMap = readMap(local)
  if (remember) {
    localMap[source] = token
    delete sessionMap[source]
  } else {
    sessionMap[source] = token
    delete localMap[source]
  }
  writeMap(session, sessionMap)
  writeMap(local, localMap)
}

export function removeStoredAdminToken(source: string, stores?: StoragePair) {
  const { session, local } = defaultStores(stores)
  const sessionMap = readMap(session)
  const localMap = readMap(local)
  delete sessionMap[source]
  delete localMap[source]
  writeMap(session, sessionMap)
  writeMap(local, localMap)
}

export function clearAllStoredAdminTokens(stores?: StoragePair) {
  const { session, local } = defaultStores(stores)
  try {
    session?.removeItem(ADMIN_STORAGE_KEY)
  } catch { /* ignore */ }
  try {
    local?.removeItem(ADMIN_STORAGE_KEY)
  } catch { /* ignore */ }
}
