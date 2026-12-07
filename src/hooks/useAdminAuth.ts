import { useCallback, useEffect, useRef, useState } from 'react'
import type { BackendPool } from '../api/pool'
import { RpcError } from '../api/client'
import { tokenGet } from '../api/methods'
import {
  clearAllStoredAdminTokens,
  loadStoredAdminTokens,
  parseTokenCapabilities,
  removeStoredAdminToken,
  saveStoredAdminToken,
} from '../utils/adminAuth'
import { EDITABLE_META_KEYS } from '../utils/metaEditor'

export interface AdminSession {
  source: string
  token: string
  tokenKey?: string
  username?: string
  canDelete: boolean
  isSuper: boolean
  expiresAt: number | null
  persisted: boolean
}

export type UnlockResult =
  | { ok: true; session: AdminSession }
  | { ok: false; error: string }

/**
 * 管理员双 Token 会话管理：
 * - 解锁时通过 `token_get` 做零副作用权限自检（拒绝无效 Token 与只读 Token）
 * - 默认存 sessionStorage，显式勾选「记住本机」时互斥存 localStorage
 * - 页面刷新后静默复验缓存 Token，失效（102/过期/降权）自动清除
 */
export function useAdminAuth(pool: BackendPool | null) {
  const [sessions, setSessions] = useState<Record<string, AdminSession>>({})
  const [rehydrating, setRehydrating] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const poolRef = useRef<BackendPool | null>(pool)
  useEffect(() => {
    poolRef.current = pool
  }, [pool])

  useEffect(() => {
    setSessions({})
    if (!pool || !pool.entries.length) {
      setRehydrating(false)
      return
    }

    const stored = loadStoredAdminTokens()
    const pairs = Object.entries(stored).filter(([source]) =>
      pool.entries.some(e => e.name === source),
    )
    if (pairs.length === 0) {
      setRehydrating(false)
      return
    }

    let cancelled = false
    setRehydrating(true)

    Promise.all(
      pairs.map(async ([source, item]) => {
        const entry = pool.entries.find(e => e.name === source)
        if (!entry) return null
        try {
          const info = await tokenGet(entry.client, item.token)
          const caps = parseTokenCapabilities(info, EDITABLE_META_KEYS)
          if (!caps.valid) {
            removeStoredAdminToken(source)
            return { expired: source } as const
          }
          const session: AdminSession = {
            source,
            token: item.token,
            tokenKey: caps.tokenKey,
            username: caps.username,
            canDelete: caps.canDeleteMeta,
            isSuper: caps.isSuper,
            expiresAt: caps.expiresAt,
            persisted: item.persisted,
          }
          return { session } as const
        } catch (err) {
          // 仅在主控明确拒绝凭证（code 102）时清掉缓存；网络抖动保留缓存供下次复验
          if (err instanceof RpcError && err.code === 102) {
            removeStoredAdminToken(source)
            return { expired: source } as const
          }
          return null
        }
      }),
    ).then(results => {
      if (cancelled) return
      const next: Record<string, AdminSession> = {}
      for (const r of results) {
        if (r && 'session' in r && r.session) next[r.session.source] = r.session
      }
      setSessions(next)
      setRehydrating(false)
    })

    return () => {
      cancelled = true
    }
  }, [pool])

  const unlock = useCallback(
    async (source: string, rawToken: string, remember: boolean): Promise<UnlockResult> => {
      const token = rawToken.trim()
      if (!token) return { ok: false, error: '请输入管理员写权限 Token' }

      const entry = poolRef.current?.entries.find(e => e.name === source)
      if (!entry) return { ok: false, error: '主控尚未连接，请稍后重试' }

      try {
        const info = await tokenGet(entry.client, token)
        const caps = parseTokenCapabilities(info, EDITABLE_META_KEYS)
        if (!caps.valid) {
          return { ok: false, error: caps.reason || '该 Token 缺少 metadata_* 写入权限' }
        }
        const session: AdminSession = {
          source,
          token,
          tokenKey: caps.tokenKey,
          username: caps.username,
          canDelete: caps.canDeleteMeta,
          isSuper: caps.isSuper,
          expiresAt: caps.expiresAt,
          persisted: remember,
        }
        saveStoredAdminToken(source, token, remember)
        setSessions(prev => ({ ...prev, [source]: session }))
        setNotice(null)
        return { ok: true, session }
      } catch (err) {
        if (err instanceof RpcError && err.code === 102) {
          return { ok: false, error: 'Token 无效或凭证错误' }
        }
        const msg = err instanceof Error ? err.message : '校验失败，请检查网络连接'
        return { ok: false, error: msg }
      }
    },
    [],
  )

  const lock = useCallback((source?: string) => {
    if (source) {
      removeStoredAdminToken(source)
      setSessions(prev => {
        if (!(source in prev)) return prev
        const next = { ...prev }
        delete next[source]
        return next
      })
    } else {
      clearAllStoredAdminTokens()
      setSessions({})
    }
    setNotice(null)
  }, [])

  const invalidate = useCallback((source: string, reason?: string) => {
    removeStoredAdminToken(source)
    setSessions(prev => {
      if (!(source in prev)) return prev
      const next = { ...prev }
      delete next[source]
      return next
    })
    setNotice(reason ?? '管理员 Token 已失效，请重新解锁')
  }, [])

  const getSession = useCallback(
    (source: string) => sessions[source] ?? null,
    [sessions],
  )

  const unlocked = Object.keys(sessions).length > 0

  return {
    sessions,
    unlocked,
    rehydrating,
    notice,
    clearNotice: useCallback(() => setNotice(null), []),
    unlock,
    lock,
    invalidate,
    getSession,
  }
}
