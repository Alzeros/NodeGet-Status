import { useEffect, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, CheckCircle2, Eye, EyeOff, KeyRound, Loader2, Lock, ShieldCheck, X } from 'lucide-react'
import { Button } from './ui/button'
import { Input } from './ui/input'
import type { AdminSession, UnlockResult } from '../hooks/useAdminAuth'

export interface AdminUnlockModalProps {
  sources: string[]
  sessions: Record<string, AdminSession>
  initialSource?: string
  hint?: string | null
  onUnlock: (source: string, token: string, remember: boolean) => Promise<UnlockResult>
  onLock: (source?: string) => void
  onClose: () => void
}

export function AdminUnlockModal({
  sources,
  sessions,
  initialSource,
  hint,
  onUnlock,
  onLock,
  onClose,
}: AdminUnlockModalProps) {
  const [source, setSource] = useState(() => initialSource || sources[0] || '')
  const [token, setToken] = useState('')
  const [showToken, setShowToken] = useState(false)
  const [remember, setRemember] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [replacing, setReplacing] = useState(false)

  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose, submitting])

  useEffect(() => {
    if (!source && sources[0]) setSource(sources[0])
  }, [source, sources])

  const currentSession = source ? sessions[source] ?? null : null
  const showForm = !currentSession || replacing

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!source || submitting) return
    setSubmitting(true)
    setError(null)
    const res = await onUnlock(source, token, remember)
    setSubmitting(false)
    if (res.ok) {
      setToken('')
      setReplacing(false)
      onClose()
    } else if ('error' in res) {
      setError(res.error)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="管理员模式解锁"
    >
      <div
        className="absolute inset-0 bg-black/45 backdrop-blur-[2px] animate-in fade-in duration-150"
        onClick={() => !submitting && onClose()}
      />
      <div className="relative w-full max-w-md rounded-2xl border border-border bg-card text-card-foreground shadow-2xl p-5 animate-in fade-in zoom-in-95 duration-150">
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-border/60">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-primary/10 text-primary shrink-0">
              {currentSession ? <ShieldCheck className="h-4 w-4" /> : <KeyRound className="h-4 w-4" />}
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold leading-tight">
                {currentSession ? '管理员模式已解锁' : '管理员模式解锁'}
              </h2>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                双 Token 隔离 · 写权限仅在本地浏览器生效
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label="关闭"
            className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 space-y-4">
          {hint && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{hint}</span>
            </div>
          )}

          {sources.length > 1 && (
            <div>
              <label htmlFor="admin-source-select" className="block text-xs font-medium text-muted-foreground mb-1.5">
                目标主控
              </label>
              <select
                id="admin-source-select"
                value={source}
                onChange={e => {
                  setSource(e.target.value)
                  setError(null)
                  setReplacing(false)
                }}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {sources.map(s => (
                  <option key={s} value={s}>
                    {s} {sessions[s] ? '（已解锁）' : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          {currentSession && !replacing && (
            <div className="space-y-3">
              <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-3 space-y-1.5 text-xs">
                <div className="flex items-center gap-1.5 font-medium text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  <span>当前具备 metadata_* 写入权限</span>
                </div>
                <div className="text-muted-foreground space-y-1 font-mono text-[11px]">
                  {currentSession.tokenKey && <div>Token Key: {currentSession.tokenKey}</div>}
                  {currentSession.username && <div>身份: {currentSession.username}</div>}
                  <div>
                    删除权限: {currentSession.canDelete ? '支持清空可选字段' : '未开通（仅可修改）'}
                  </div>
                  <div>
                    本地存储: {currentSession.persisted ? '记住在本机 (localStorage)' : '仅本次会话 (sessionStorage)'}
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setReplacing(true)}>
                  更换 Token
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => {
                    onLock(sources.length > 1 ? source : undefined)
                    onClose()
                  }}
                  className="gap-1.5"
                >
                  <Lock className="h-3.5 w-3.5" />
                  锁定并清除
                </Button>
              </div>
            </div>
          )}

          {showForm && (
            <form onSubmit={handleSubmit} className="space-y-3.5">
              {/* 供浏览器密码管理器按站点+主控区分凭据 */}
              <input
                type="text"
                name="username"
                autoComplete="username"
                value={`nodeget-admin:${source}`}
                readOnly
                tabIndex={-1}
                aria-hidden="true"
                className="sr-only"
              />

              <div>
                <label htmlFor="admin-token-input" className="block text-xs font-medium text-muted-foreground mb-1.5">
                  写权限 Token（格式 <code className="font-mono">key:secret</code>）
                </label>
                <div className="relative">
                  <Input
                    id="admin-token-input"
                    name="password"
                    type={showToken ? 'text' : 'password'}
                    autoComplete="current-password"
                    autoFocus
                    value={token}
                    onChange={e => {
                      setToken(e.target.value)
                      if (error) setError(null)
                    }}
                    placeholder="粘贴带 metadata_* 写入权限的 Token"
                    disabled={submitting}
                    className="pr-9 font-mono text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken(v => !v)}
                    aria-label={showToken ? '隐藏 Token' : '显示 Token'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground transition-colors"
                  >
                    {showToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>

              <label className="flex items-start gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={remember}
                  onChange={e => setRemember(e.target.checked)}
                  disabled={submitting}
                  className="mt-0.5 rounded border-input accent-primary"
                />
                <span className="text-xs text-muted-foreground leading-relaxed">
                  在此设备记住（存入 <code className="font-mono text-[11px]">localStorage</code>；默认关闭标签页即清除，请勿在公共电脑勾选）
                </span>
              </label>

              {error && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                {replacing && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setReplacing(false)
                      setError(null)
                    }}
                    disabled={submitting}
                  >
                    取消
                  </Button>
                )}
                <Button type="submit" size="sm" disabled={submitting || !token.trim()} className="gap-1.5">
                  {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {submitting ? '校验权限中…' : '验证并解锁'}
                </Button>
              </div>
            </form>
          )}

          <p className="text-[11px] text-muted-foreground/75 leading-relaxed pt-2 border-t border-border/50">
            公开探针页始终使用只读 Token；此处输入的写 Token 仅通过主控 <code className="font-mono">token_get</code> 验证权限，绝不写入配置或暴露给其他访客。快捷键：<kbd className="rounded border border-border px-1 py-0.5 font-mono text-[10px]">Ctrl/⌘+Shift+M</kbd>
          </p>
        </div>
      </div>
    </div>,
    document.body,
  )
}
