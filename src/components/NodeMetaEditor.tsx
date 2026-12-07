import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  ChevronDown,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  RotateCcw,
  Save,
  Trash2,
  X,
} from 'lucide-react'
import type { BackendPool } from '../api/pool'
import { RpcError } from '../api/client'
import { kvDeleteKey, kvGetMulti, kvSetValue } from '../api/methods'
import type { AdminSession } from '../hooks/useAdminAuth'
import type { Node } from '../types'
import { displayName } from '../utils/derive'
import { bytes } from '../utils/format'
import { cn } from '../utils/cn'
import {
  EDITABLE_META_KEYS,
  EDITABLE_META_LABELS,
  applyOpsToRawMap,
  applyTemplate,
  assertEditableMetaOp,
  diffMetaChanges,
  isEditableMetaKey,
  parseTrafficLimit,
  rawKvToForm,
  validateMetaForm,
  type MetaFormState,
  type MetaPatchOp,
  type RawMetaMap,
} from '../utils/metaEditor'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Flag } from './Flag'
import { DistroLogo } from './DistroLogo'
import { StatusDot } from './StatusDot'

export interface NodeMetaEditorProps {
  node: Node
  allNodes: Node[]
  allTags: string[]
  pool: BackendPool | null
  session: AdminSession | null
  /** 顶层解锁弹窗打开时暂停本抽屉的 Esc 监听，避免按键穿透 */
  suspended?: boolean
  onNeedUnlock: (source: string, hint: string) => void
  onInvalidateSession: (source: string, reason: string) => void
  onSaved: (source: string, uuid: string, summary?: string) => Promise<void>
  onClose: () => void
}

interface FailedOp {
  op: MetaPatchOp
  message: string
}

const VIRT_PRESETS = ['KVM', 'LXC', 'OpenVZ', 'Docker']
const CURRENCY_PRESETS = ['¥', '$', '€', '£', 'HK$']
const CYCLE_PRESETS = [
  { label: '月付 (30)', value: '30' },
  { label: '季付 (90)', value: '90' },
  { label: '半年 (180)', value: '180' },
  { label: '年付 (365)', value: '365' },
]

async function fetchRawMeta(
  pool: BackendPool,
  source: string,
  uuid: string,
): Promise<RawMetaMap> {
  const entry = pool.entries.find(e => e.name === source)
  if (!entry) throw new Error(`找不到主控连接：${source}`)

  let rows: { namespace: string; key: string; value: unknown }[] = []
  try {
    rows = (await kvGetMulti(entry.client, EDITABLE_META_KEYS.map(key => ({ namespace: uuid, key })))) ?? []
  } catch {
    const fallback = await Promise.allSettled(
      EDITABLE_META_KEYS.map(key => kvGetMulti(entry.client, [{ namespace: uuid, key }])),
    )
    let anyFulfilled = false
    for (const r of fallback) {
      if (r.status === 'fulfilled') {
        anyFulfilled = true
        if (r.value) rows.push(...r.value)
      }
    }
    if (!anyFulfilled) throw new Error('读取节点元数据失败，请检查网络连接')
  }

  const raw: RawMetaMap = {}
  for (const row of rows) {
    if (!row || row.value == null) continue
    if (isEditableMetaKey(row.key)) raw[row.key] = row.value
  }
  return raw
}

export function NodeMetaEditor({
  node,
  allNodes,
  allTags,
  pool,
  session,
  suspended = false,
  onNeedUnlock,
  onInvalidateSession,
  onSaved,
  onClose,
}: NodeMetaEditorProps) {
  const [loadingRaw, setLoadingRaw] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [rawSnapshot, setRawSnapshot] = useState<RawMetaMap>({})
  const [form, setForm] = useState<MetaFormState>(() => rawKvToForm({}))
  const [tagDraft, setTagDraft] = useState('')
  const [coordsOpen, setCoordsOpen] = useState(false)
  const [templateLoading, setTemplateLoading] = useState(false)
  const [templateNotice, setTemplateNotice] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveFailures, setSaveFailures] = useState<FailedOp[]>([])
  const [confirmDiscard, setConfirmDiscard] = useState(false)

  // 锁定背景滚动：仅挂/卸各执行一次
  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [])

  const loadInitial = useCallback(async () => {
    if (!pool) {
      setLoadError('主控尚未连接')
      setLoadingRaw(false)
      return
    }
    setLoadingRaw(true)
    setLoadError(null)
    setSaveFailures([])
    setTemplateNotice(null)
    setConfirmDiscard(false)
    try {
      const raw = await fetchRawMeta(pool, node.source, node.uuid)
      setRawSnapshot(raw)
      const nextForm = rawKvToForm(raw)
      setForm(nextForm)
      setCoordsOpen(Boolean(nextForm.latitude || nextForm.longitude))
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingRaw(false)
    }
  }, [pool, node.source, node.uuid])

  useEffect(() => {
    loadInitial()
  }, [loadInitial])

  const canDelete = session?.canDelete ?? true
  const errors = useMemo(() => validateMetaForm(form), [form])
  const hasValidationErrors = Object.keys(errors).length > 0
  const ops = useMemo(
    () => (loadingRaw || loadError ? [] : diffMetaChanges(rawSnapshot, form, { canDelete })),
    [loadingRaw, loadError, rawSnapshot, form, canDelete],
  )
  const setCount = ops.filter(o => o.type === 'set').length
  const deleteOps = ops.filter(o => o.type === 'delete')
  const blockedDeletes = session && !session.canDelete ? deleteOps : []
  const dirty = ops.length > 0

  const requestClose = useCallback(() => {
    if (saving) return
    if (dirty) setConfirmDiscard(true)
    else onClose()
  }, [saving, dirty, onClose])

  useEffect(() => {
    if (suspended) return
    const onKey = (e: KeyboardEvent | globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') requestClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [requestClose, suspended])

  const templateCandidates = useMemo(
    () =>
      allNodes
        .filter(n => n.source === node.source && n.uuid !== node.uuid)
        .sort((a, b) => displayName(a).localeCompare(displayName(b))),
    [allNodes, node.source, node.uuid],
  )

  const handleApplyTemplate = async (templateUuid: string) => {
    if (!templateUuid || !pool) return
    const target = templateCandidates.find(n => n.uuid === templateUuid)
    if (!target) return
    setTemplateLoading(true)
    setTemplateNotice(null)
    try {
      const tplRaw = await fetchRawMeta(pool, target.source, target.uuid)
      setForm(prev => applyTemplate(prev, tplRaw))
      if (tplRaw.metadata_latitude != null || tplRaw.metadata_longitude != null) {
        setCoordsOpen(true)
      }
      setTemplateNotice(
        `已套用「${displayName(target)}」的 11 项通用配置（保留名称、排序、隐藏与到期日），核对后点保存生效`,
      )
    } catch (err) {
      setTemplateNotice(`读取模板失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setTemplateLoading(false)
    }
  }

  const updateField = <K extends keyof MetaFormState>(key: K, value: MetaFormState[K]) => {
    setForm(prev => ({ ...prev, [key]: value }))
    setConfirmDiscard(false)
    if (saveFailures.length) setSaveFailures([])
  }

  const addTagsFromInput = (raw: string) => {
    const pieces = raw
      .split(/[,，]/)
      .map(s => s.trim())
      .filter(Boolean)
    if (!pieces.length) return
    setForm(prev => {
      const set = new Set(prev.tags)
      const next = [...prev.tags]
      for (const p of pieces) {
        if (!set.has(p)) {
          set.add(p)
          next.push(p)
        }
      }
      return { ...prev, tags: next }
    })
    setTagDraft('')
    setConfirmDiscard(false)
  }

  const removeTag = (tag: string) => {
    updateField('tags', form.tags.filter(t => t !== tag))
  }

  const onTagKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
      e.preventDefault()
      addTagsFromInput(tagDraft)
    } else if (e.key === 'Backspace' && !tagDraft && form.tags.length > 0) {
      removeTag(form.tags[form.tags.length - 1])
    }
  }

  const parsedLimitBytes = useMemo(
    () => (form.trafficLimit.trim() ? parseTrafficLimit(form.trafficLimit.trim()) : undefined),
    [form.trafficLimit],
  )

  const unusedExistingTags = useMemo(
    () => allTags.filter(t => !form.tags.includes(t)),
    [allTags, form.tags],
  )

  const handleSave = async () => {
    if (saving || hasValidationErrors || ops.length === 0 || blockedDeletes.length > 0) return
    if (!session) {
      onNeedUnlock(node.source, '请先解锁管理员写权限 Token 再保存')
      return
    }
    const entry = pool?.entries.find(e => e.name === node.source)
    if (!entry) {
      setSaveFailures([{ op: ops[0], message: '主控尚未连接，请稍后重试' }])
      return
    }

    // 提交前二次白名单断言
    for (const op of ops) assertEditableMetaOp(op)

    setSaving(true)
    setSaveFailures([])

    const results = await Promise.allSettled(
      ops.map(async op => {
        if (op.type === 'set') {
          await kvSetValue(entry.client, node.uuid, op.key, op.value, session.token)
        } else {
          await kvDeleteKey(entry.client, node.uuid, op.key, session.token)
        }
        return op
      }),
    )

    const succeeded: MetaPatchOp[] = []
    const failed: FailedOp[] = []
    let authRevoked = false

    results.forEach((res, idx) => {
      const op = ops[idx]
      if (res.status === 'fulfilled') {
        succeeded.push(op)
      } else {
        const err = res.reason
        if (err instanceof RpcError && err.code === 102) authRevoked = true
        failed.push({
          op,
          message: err instanceof Error ? err.message : String(err),
        })
      }
    })

    if (succeeded.length > 0) {
      setRawSnapshot(prev => applyOpsToRawMap(prev, succeeded))
      const summary = [
        succeeded.filter(o => o.type === 'set').length
          ? `更新 ${succeeded.filter(o => o.type === 'set').length} 项`
          : '',
        succeeded.filter(o => o.type === 'delete').length
          ? `删除 ${succeeded.filter(o => o.type === 'delete').length} 项`
          : '',
      ]
        .filter(Boolean)
        .join(' · ')
      await onSaved(node.source, node.uuid, failed.length === 0 ? `已保存「${form.name.trim() || displayName(node)}」（${summary}）` : undefined)
    }

    setSaving(false)

    if (authRevoked) {
      onInvalidateSession(node.source, '管理员 Token 已失效或权限不足，请重新解锁后继续保存')
      setSaveFailures(failed)
      return
    }

    if (failed.length > 0) {
      setSaveFailures(failed)
      return
    }

    onClose()
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50"
      role="dialog"
      aria-modal="true"
      aria-label={`编辑元数据：${displayName(node)}`}
    >
      <div
        className="absolute inset-0 bg-black/40 animate-in fade-in duration-200"
        onClick={requestClose}
      />
      <aside className="absolute inset-y-0 right-0 w-full sm:w-[560px] bg-card text-card-foreground border-l border-border shadow-2xl animate-in slide-in-from-right duration-200 flex flex-col">
        {/* 顶部固定头 */}
        <div className="shrink-0 px-4 sm:px-5 py-3.5 border-b border-border/60 flex items-center gap-2 min-w-0">
          <StatusDot online={node.online} />
          <DistroLogo node={node} className="w-5 h-5 shrink-0 object-contain" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold truncate" title={displayName(node)}>
              编辑元数据 · {displayName(node)}
            </h2>
            <div className="font-mono text-[10px] text-muted-foreground truncate">
              {node.uuid}
            </div>
          </div>
          <button
            type="button"
            onClick={requestClose}
            disabled={saving}
            aria-label="关闭"
            className="shrink-0 rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 未保存关闭二次确认条 */}
        {confirmDiscard && (
          <div className="shrink-0 px-4 sm:px-5 py-2.5 bg-amber-500/10 border-b border-amber-500/30 flex items-center justify-between gap-3 text-xs">
            <span className="text-amber-700 dark:text-amber-300">
              当前有 {ops.length} 项未保存改动，确定放弃并关闭？
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setConfirmDiscard(false)}>
                继续编辑
              </Button>
              <Button type="button" size="sm" variant="destructive" className="h-7 px-2.5 text-xs" onClick={onClose}>
                放弃改动
              </Button>
            </div>
          </div>
        )}

        {/* Token 失效时保留表单草稿，提示重新解锁 */}
        {!session && (
          <div className="shrink-0 px-4 sm:px-5 py-2.5 bg-rose-500/10 border-b border-rose-500/30 flex items-center justify-between gap-3 text-xs">
            <span className="text-rose-600 dark:text-rose-400">
              管理员会话已锁定或失效，表单草稿已保留，重新解锁即可保存。
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-xs gap-1 shrink-0"
              onClick={() => onNeedUnlock(node.source, '请重新输入管理员写权限 Token 以保存当前草稿')}
            >
              <KeyRound className="h-3 w-3" />
              重新解锁
            </Button>
          </div>
        )}

        {/* 主滚动表单区 */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-5">
          {loadingRaw ? (
            <div className="py-20 flex flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin text-primary" />
              <span>正在读取节点原始 KV 元数据…</span>
            </div>
          ) : loadError ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-center">
              <AlertTriangle className="h-6 w-6 text-amber-500" />
              <div className="text-xs text-muted-foreground">{loadError}</div>
              <Button type="button" size="sm" variant="outline" onClick={loadInitial} className="gap-1.5">
                <RotateCcw className="h-3.5 w-3.5" />
                重新读取
              </Button>
            </div>
          ) : (
            <>
              {/* 从已有节点套用模板 */}
              {templateCandidates.length > 0 && (
                <div className="rounded-xl border border-border/60 bg-secondary/20 p-3 space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground/90">
                    <Copy className="h-3.5 w-3.5 text-primary shrink-0" />
                    <span>从已有节点套用模板</span>
                    {templateLoading && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground ml-1" />}
                  </div>
                  <select
                    aria-label="选择参考节点套用模板"
                    value=""
                    disabled={templateLoading || saving}
                    onChange={e => handleApplyTemplate(e.target.value)}
                    className="flex h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <option value="">选择参考节点（复制地区、标签、价格、流量等 11 项通用配置）…</option>
                    {templateCandidates.map(n => (
                      <option key={n.uuid} value={n.uuid}>
                        {n.meta?.region ? `[${n.meta.region.toUpperCase()}] ` : ''}
                        {displayName(n)}
                        {n.meta?.hidden ? ' (隐藏)' : ''}
                      </option>
                    ))}
                  </select>
                  {templateNotice && (
                    <div className="text-[11px] text-primary leading-relaxed">{templateNotice}</div>
                  )}
                </div>
              )}

              {/* 分组 1：基础信息 */}
              <FormSection title="基础信息">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Field label="节点名称" hint="metadata_name" className="sm:col-span-2">
                    <Input
                      value={form.name}
                      onChange={e => updateField('name', e.target.value)}
                      placeholder="例如：洛杉矶-LazyCat"
                      disabled={saving}
                    />
                  </Field>

                  <Field label="地区代码" hint="ISO 两位码" error={errors.region}>
                    <div className="flex items-center gap-2">
                      <Input
                        value={form.region}
                        onChange={e => updateField('region', e.target.value.toUpperCase().slice(0, 2))}
                        placeholder="US / HK / JP"
                        disabled={saving}
                        className="font-mono uppercase"
                      />
                      <div className="w-8 h-9 rounded-md border border-border/60 flex items-center justify-center shrink-0 bg-secondary/20">
                        {form.region.trim().length === 2 ? (
                          <Flag code={form.region.trim().toUpperCase()} />
                        ) : (
                          <span className="text-[10px] text-muted-foreground">—</span>
                        )}
                      </div>
                    </div>
                  </Field>

                  <Field label="排序权重" hint="越小越靠前" error={errors.order}>
                    <Input
                      type="number"
                      step={1}
                      value={form.order}
                      onChange={e => updateField('order', e.target.value)}
                      placeholder="默认 0"
                      disabled={saving}
                      className="font-mono"
                    />
                  </Field>

                  <Field label="虚拟化" hint="metadata_virtualization" className="sm:col-span-2">
                    <Input
                      value={form.virtualization}
                      onChange={e => updateField('virtualization', e.target.value)}
                      placeholder="留空则使用探针自动上报"
                      disabled={saving}
                    />
                    <div className="flex flex-wrap gap-1.5 mt-1.5">
                      {VIRT_PRESETS.map(v => (
                        <ChipButton
                          key={v}
                          active={form.virtualization.trim().toLowerCase() === v.toLowerCase()}
                          onClick={() => updateField('virtualization', v)}
                          disabled={saving}
                        >
                          {v}
                        </ChipButton>
                      ))}
                    </div>
                  </Field>

                  <div className="sm:col-span-2 flex items-center justify-between rounded-lg border border-border/60 px-3 py-2.5">
                    <div>
                      <div className="text-xs font-medium">隐藏节点</div>
                      <div className="text-[11px] text-muted-foreground">
                        开启后对公网访客隐藏，管理模式下仍可查看与编辑
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={form.hidden}
                      disabled={saving}
                      onClick={() => updateField('hidden', !form.hidden)}
                      className={cn(
                        'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
                        form.hidden ? 'bg-primary' : 'bg-muted',
                      )}
                    >
                      <span
                        className={cn(
                          'inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform',
                          form.hidden ? 'translate-x-4' : 'translate-x-0.5',
                        )}
                      />
                    </button>
                  </div>

                  <Field label="标签" hint="回车或逗号添加" className="sm:col-span-2">
                    <div className="flex flex-wrap gap-1.5 mb-2">
                      {form.tags.map(t => (
                        <Badge key={t} variant="secondary" className="gap-1 pr-1 text-xs">
                          <span>{t}</span>
                          <button
                            type="button"
                            onClick={() => removeTag(t)}
                            disabled={saving}
                            aria-label={`移除标签 ${t}`}
                            className="rounded-full p-0.5 hover:bg-foreground/10"
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                        </Badge>
                      ))}
                    </div>
                    <div className="flex gap-2">
                      <Input
                        value={tagDraft}
                        onChange={e => setTagDraft(e.target.value)}
                        onKeyDown={onTagKeyDown}
                        placeholder="输入标签后按回车添加"
                        disabled={saving}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={saving || !tagDraft.trim()}
                        onClick={() => addTagsFromInput(tagDraft)}
                        className="shrink-0 gap-1"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        添加
                      </Button>
                    </div>
                    {unusedExistingTags.length > 0 && (
                      <div className="mt-2 flex flex-wrap items-center gap-1">
                        <span className="text-[10px] text-muted-foreground mr-1">已有标签：</span>
                        {unusedExistingTags.map(t => (
                          <ChipButton key={t} onClick={() => addTagsFromInput(t)} disabled={saving}>
                            + {t}
                          </ChipButton>
                        ))}
                      </div>
                    )}
                  </Field>
                </div>
              </FormSection>

              {/* 分组 2：费用与到期 */}
              <FormSection title="费用与到期">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Field label="整期价格" hint="metadata_price" error={errors.price}>
                    <Input
                      type="number"
                      step="any"
                      min={0}
                      value={form.price}
                      onChange={e => updateField('price', e.target.value)}
                      placeholder="例如：7.2"
                      disabled={saving}
                      className="font-mono"
                    />
                  </Field>

                  <Field label="币种符号" hint="默认 $">
                    <Input
                      value={form.priceUnit}
                      onChange={e => updateField('priceUnit', e.target.value)}
                      placeholder="¥ / $ / €"
                      disabled={saving}
                    />
                    <div className="flex flex-wrap gap-1 mt-1.5">
                      {CURRENCY_PRESETS.map(c => (
                        <ChipButton
                          key={c}
                          active={form.priceUnit.trim() === c}
                          onClick={() => updateField('priceUnit', c)}
                          disabled={saving}
                        >
                          {c}
                        </ChipButton>
                      ))}
                    </div>
                  </Field>

                  <Field label="计费周期（天）" hint="默认 30" error={errors.priceCycle}>
                    <Input
                      type="number"
                      step={1}
                      min={1}
                      value={form.priceCycle}
                      onChange={e => updateField('priceCycle', e.target.value)}
                      placeholder="30"
                      disabled={saving}
                      className="font-mono"
                    />
                    <div className="flex flex-wrap gap-1 mt-1.5">
                      {CYCLE_PRESETS.map(p => (
                        <ChipButton
                          key={p.value}
                          active={form.priceCycle.trim() === p.value}
                          onClick={() => updateField('priceCycle', p.value)}
                          disabled={saving}
                        >
                          {p.label}
                        </ChipButton>
                      ))}
                    </div>
                  </Field>

                  <Field label="到期日期" hint="YYYY-MM-DD" error={errors.expireTime}>
                    <div className="flex items-center gap-1.5">
                      <Input
                        type="date"
                        value={form.expireTime}
                        onChange={e => updateField('expireTime', e.target.value)}
                        disabled={saving}
                        className="font-mono"
                      />
                      {form.expireTime && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          disabled={saving}
                          onClick={() => updateField('expireTime', '')}
                          title="清空到期日期"
                          aria-label="清空到期日期"
                          className="shrink-0 text-muted-foreground hover:text-destructive"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </Field>
                </div>
              </FormSection>

              {/* 分组 3：流量配额 */}
              <FormSection title="流量配额">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Field
                    label="流量上限"
                    hint="如 400GB / 1TB"
                    error={errors.trafficLimit}
                    helper={
                      parsedLimitBytes != null
                        ? `解析容量：${bytes(parsedLimitBytes)}`
                        : !form.trafficLimit.trim()
                          ? '留空时前端默认按 500 GiB 展示（不会写入主控）'
                          : undefined
                    }
                  >
                    <Input
                      value={form.trafficLimit}
                      onChange={e => updateField('trafficLimit', e.target.value)}
                      placeholder="例如：400GB"
                      disabled={saving}
                      className="font-mono"
                    />
                  </Field>

                  <Field label="流量重置日" hint="每月 1~31 号" error={errors.trafficResetDay}>
                    <Input
                      type="number"
                      step={1}
                      min={1}
                      max={31}
                      value={form.trafficResetDay}
                      onChange={e => updateField('trafficResetDay', e.target.value)}
                      placeholder="默认 1"
                      disabled={saving}
                      className="font-mono"
                    />
                  </Field>

                  <Field label="计费口径" hint="metadata_traffic_billing_mode" className="sm:col-span-2">
                    <div className="grid grid-cols-2 gap-2">
                      {([
                        { value: 'dual' as const, title: '双向合计 (dual)', desc: '上行 + 下行计入额度' },
                        { value: 'max' as const, title: '单向计费 (max)', desc: '取上/下行较大者计入' },
                      ]).map(opt => (
                        <button
                          key={opt.value}
                          type="button"
                          disabled={saving}
                          onClick={() => updateField('trafficBillingMode', opt.value)}
                          className={cn(
                            'rounded-lg border px-3 py-2 text-left transition-colors',
                            form.trafficBillingMode === opt.value
                              ? 'border-primary bg-primary/10 text-foreground'
                              : 'border-border/60 hover:bg-secondary/40 text-muted-foreground',
                          )}
                        >
                          <div className="text-xs font-medium text-foreground">{opt.title}</div>
                          <div className="text-[10px] text-muted-foreground mt-0.5">{opt.desc}</div>
                        </button>
                      ))}
                    </div>
                  </Field>
                </div>
              </FormSection>

              {/* 分组 4：地图坐标（可折叠） */}
              <div className="rounded-xl border border-border/60 overflow-hidden">
                <button
                  type="button"
                  onClick={() => setCoordsOpen(o => !o)}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs hover:bg-secondary/30 transition-colors"
                >
                  <span className="font-medium text-muted-foreground">地图坐标（可选）</span>
                  <span className="flex items-center gap-2 text-[11px] font-mono text-muted-foreground">
                    <span>
                      {form.latitude && form.longitude ? `${form.latitude}, ${form.longitude}` : '未设置'}
                    </span>
                    <ChevronDown
                      className={cn('h-3.5 w-3.5 transition-transform duration-200', coordsOpen ? 'rotate-0' : '-rotate-90')}
                    />
                  </span>
                </button>
                {coordsOpen && (
                  <div className="px-3.5 pb-3.5 pt-2 border-t border-border/50 space-y-3">
                    <p className="text-[11px] text-muted-foreground">
                      节点名称包含城市名（如“洛杉矶-xxx”）时地图会优先按城市落点，坐标仅作备选。
                    </p>
                    <div className="grid grid-cols-2 gap-3">
                      <Field label="纬度 (lat)" hint="-90 ~ 90" error={errors.latitude}>
                        <Input
                          type="number"
                          step="any"
                          value={form.latitude}
                          onChange={e => updateField('latitude', e.target.value)}
                          placeholder="34.05223"
                          disabled={saving}
                          className="font-mono"
                        />
                      </Field>
                      <Field label="经度 (lng)" hint="-180 ~ 180" error={errors.longitude}>
                        <Input
                          type="number"
                          step="any"
                          value={form.longitude}
                          onChange={e => updateField('longitude', e.target.value)}
                          placeholder="-118.24368"
                          disabled={saving}
                          className="font-mono"
                        />
                      </Field>
                    </div>
                    {(form.latitude || form.longitude) && (
                      <div className="flex justify-end">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={saving}
                          className="h-7 text-xs text-muted-foreground hover:text-destructive gap-1"
                          onClick={() => {
                            updateField('latitude', '')
                            updateField('longitude', '')
                          }}
                        >
                          <Trash2 className="h-3 w-3" />
                          清空坐标
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* 缺少删除权限拦截提示 */}
              {blockedDeletes.length > 0 && (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300 space-y-1">
                  <div className="font-medium flex items-center gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>当前 Token 缺少 Delete: metadata_* 权限，无法清空以下已存在的字段：</span>
                  </div>
                  <div className="pl-5 text-[11px]">
                    {blockedDeletes.map(o => EDITABLE_META_LABELS[o.key]).join('、')}
                  </div>
                </div>
              )}

              {/* 部分失败明细 */}
              {saveFailures.length > 0 && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-400 space-y-1.5">
                  <div className="font-medium flex items-center gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{saveFailures.length} 项写入失败（已成功项已刷新，点击重试仅补发失败项）：</span>
                  </div>
                  <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
                    {saveFailures.map(f => (
                      <li key={f.op.key}>
                        <b>{EDITABLE_META_LABELS[f.op.key]}</b>：{f.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>

        {/* 底部固定操作栏 */}
        <div className="shrink-0 px-4 sm:px-5 py-3 border-t border-border/60 bg-card flex items-center justify-between gap-3">
          <div className="text-xs text-muted-foreground min-w-0 truncate">
            {loadingRaw ? (
              '读取中…'
            ) : loadError ? (
              '读取失败'
            ) : hasValidationErrors ? (
              <span className="text-rose-500">请先修正表单中的校验错误</span>
            ) : ops.length === 0 ? (
              '暂无改动'
            ) : (
              <span className="text-foreground font-medium">
                {[
                  setCount > 0 ? `将更新 ${setCount} 项` : '',
                  deleteOps.length > 0 ? `删除 ${deleteOps.length} 项` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {dirty && !saving && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setForm(rawKvToForm(rawSnapshot))
                  setSaveFailures([])
                  setTemplateNotice(null)
                  setConfirmDiscard(false)
                }}
              >
                重置
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              disabled={
                loadingRaw ||
                Boolean(loadError) ||
                saving ||
                hasValidationErrors ||
                ops.length === 0 ||
                blockedDeletes.length > 0 ||
                !session
              }
              onClick={handleSave}
              className="gap-1.5"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              {saving ? '保存中…' : saveFailures.length > 0 ? '重试保存' : '保存更改'}
            </Button>
          </div>
        </div>
      </aside>
    </div>,
    document.body,
  )
}

function FormSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-xl border border-border/60 p-3.5 space-y-3">
      <div className="text-[11px] font-medium text-muted-foreground tracking-wide">{title}</div>
      {children}
    </div>
  )
}

function Field({
  label,
  hint,
  error,
  helper,
  className,
  children,
}: {
  label: string
  hint?: string
  error?: string
  helper?: string
  className?: string
  children: ReactNode
}) {
  return (
    <div className={cn('min-w-0', className)}>
      <div className="flex items-baseline justify-between gap-2 mb-1">
        <label className="text-xs font-medium text-foreground/90">{label}</label>
        {hint && <span className="text-[10px] font-mono text-muted-foreground/70 truncate">{hint}</span>}
      </div>
      {children}
      {error ? (
        <div className="text-[11px] text-rose-500 mt-1">{error}</div>
      ) : helper ? (
        <div className="text-[11px] text-muted-foreground mt-1">{helper}</div>
      ) : null}
    </div>
  )
}

function ChipButton({
  active,
  disabled,
  onClick,
  children,
}: {
  active?: boolean
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'px-2 py-0.5 rounded-md text-[11px] border transition-colors',
        active
          ? 'bg-primary text-primary-foreground border-primary'
          : 'bg-secondary/40 text-foreground/80 border-transparent hover:bg-secondary/80',
      )}
    >
      {children}
    </button>
  )
}
