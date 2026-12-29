import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FileText, Layers, Plus, RefreshCw, Sparkles, X } from 'lucide-react'
import { studio, type JobMode, type StudioKind, type StudioSource, type Work } from '../../../api/v3_studio'
import { ApiError } from '../../../api/http'
import { useApp } from '../../../state/app'
import { useAsync } from '../../../lib/hooks'
import { failText } from '../read'
import { kindLabel, kindMeta } from '../tools'
import { KindConfig } from './configs'
import { UsageFooter } from './UsageFooter'
import { hydrateOptions, defaultOptions, modeFor, type StudioOptions } from './options'
import '../../../styles/studio-config.css'

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

const TITLES: Record<StudioKind, string> = {
  audio: '自定义音频概览', slides: '自定义演示文稿', video: '自定义视频概览', mindmap: '自定义思维导图',
  report: '创建报告', flashcards: '抽认卡', quiz: '测验', infographic: '自定义信息图', website: '自定义网站', comic: '创建漫画',
}

function validate(kind: StudioKind, options: StudioOptions, picked: Set<string>, loading: boolean) {
  if (loading) return null
  if (picked.size === 0) return '请至少选择 1 份来源。'
  if (picked.size > 50) return '最多选择 50 份来源。'
  const o = options as unknown as Record<string, unknown>
  if (kind === 'slides') {
    const pages = Number(o.page_count)
    if (!Number.isFinite(pages) || pages < 3 || pages > 20) return '页数需要在 3–20 之间。'
    if (o.duration_minutes != null) {
      const mins = Number(o.duration_minutes)
      if (!Number.isFinite(mins) || mins < 3 || mins > 60) return '时长需要在 3–60 分钟之间，或留空使用默认。'
    }
  }
  if (kind === 'comic') {
    const panels = Number(o.panels)
    if (!Number.isFinite(panels) || panels < 2 || panels > 8) return '漫画格数需要在 2–8 之间。'
  }
  if (kind === 'quiz') {
    const types = o.question_types
    if (!Array.isArray(types) || types.length < 1 || types.length > 4) return '请至少选择 1 种问题类型。'
  }
  if (kind === 'report') {
    const format = o.format
    const template = o.template
    if (format === 'interactive' && !['learning_overview', 'custom'].includes(String(template))) return '互动式报告仅支持学习概览或自定义模板。'
    if (format === 'document' && template === 'learning_overview') return '学习概览模板仅用于互动式报告。'
  }
  return null
}

function savedInstruction(work: Work | null) {
  const cfg = work?.config_json
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return ''
  const value = (cfg as Record<string, unknown>).instruction
  return typeof value === 'string' ? value : ''
}

export default function StudioConfigModal({
  kind, refs, draft = null, onClose, onCreated,
}: {
  kind: StudioKind
  refs: string[]
  draft?: Work | null
  onClose: () => void
  onCreated: (work: Work, mode: JobMode) => void
}) {
  const { toast } = useApp()
  const dialogRef = useRef<HTMLDivElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const [currentDraft, setCurrentDraft] = useState(draft)
  const [savedPatch, setSavedPatch] = useState<{ rev: number; signature: string } | null>(null)
  const [instruction, setInstruction] = useState(() => savedInstruction(draft))
  const [options, setOptions] = useState<StudioOptions>(() =>
    draft ? hydrateOptions(kind, draft.config_json) : defaultOptions(kind))
  const [picked, setPicked] = useState<Set<string>>(() => new Set(draft?.source_refs ?? refs))
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [entitlementUnavailable, setEntitlementUnavailable] = useState(false)
  const [entitlementReady, setEntitlementReady] = useState(false)
  const pendingRefresh = useRef<number | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const sourcesQ = useAsync(() => studio.sources(), [])
  const sources: StudioSource[] = sourcesQ.data?.items ?? []
  const sourceLoading = sourcesQ.loading && !sourcesQ.data
  const sourcesError = sourcesQ.error != null ? failText(sourcesQ.error) : null
  const meta = kindMeta(kind)
  const Icon = meta.icon
  const title = TITLES[kind] ?? `自定义${kindLabel(kind)}`
  const titleId = 'sc-title-' + kind

  const sourceError = useMemo(
    () => validate(kind, options, picked, sourceLoading),
    [kind, options, picked, sourceLoading],
  )
  const chosenSources = useMemo(() => sources.filter((s) => picked.has(s.ref)), [sources, picked])
  const totalChars = chosenSources.reduce((n, s) => n + s.chars, 0)
  const canGenerate = !sourceError

  useEffect(() => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const body = document.body
    const prevOverflow = body.style.overflow
    const prevPadding = body.style.paddingRight
    body.style.overflow = 'hidden'
    const focusTimer = window.setTimeout(() => dialogRef.current?.focus(), 0)
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
        return
      }
      if (e.key !== 'Tab') return
      const root = dialogRef.current
      if (!root) return
      const list = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0)
      if (!list.length) { e.preventDefault(); root.focus(); return }
      const first = list[0]
      const last = list[list.length - 1]
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const index = active ? list.indexOf(active) : -1
      if (e.shiftKey) {
        if (index <= 0) { e.preventDefault(); last.focus() }
      } else if (index === -1 || index >= list.length - 1) {
        e.preventDefault(); first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener('keydown', onKey)
      body.style.overflow = prevOverflow
      body.style.paddingRight = prevPadding
      previousFocus.current?.focus?.()
    }
  }, [onClose])

  async function submit(mode: JobMode) {
    if (busy) return
    if (mode !== 'draft' && (!entitlementReady || entitlementUnavailable)) return
    const problem = validate(kind, options, picked, false)
    if (problem) { setSubmitError(problem); return }
    if (mode === 'draft' && sourceError) return
    if (mode !== 'draft' && !canGenerate) return
    setBusy(true)
    setSubmitError(null)
    const refsList = [...picked]
    const instructionValue = instruction.trim().slice(0, 500) || null
    try {
      if (currentDraft) {
        const signature = JSON.stringify({ options, instruction: instructionValue, source_refs: refsList })
        let patched = currentDraft
        if (savedPatch?.rev !== currentDraft.rev || savedPatch.signature !== signature) {
          patched = await studio.patchConfig(currentDraft.id, {
            base_rev: currentDraft.rev, options, instruction: instructionValue, source_refs: refsList,
          })
          setCurrentDraft(patched)
          setSavedPatch({ rev: patched.rev, signature })
          setRefreshKey((n) => n + 1)
        }
        if (mode === 'draft') {
          toast('草稿已保存')
          onCreated(patched, 'draft')
        } else {
          const rendered = await studio.render(patched.id, { base_rev: patched.rev })
          toast('已开始生成')
          onCreated(rendered, 'generate')
        }
      } else {
        const target: JobMode = mode === 'draft' ? 'draft' : modeFor(kind, options)
        const work = await studio.createJob({
          studio_kind: kind, mode: target, source_refs: refsList,
          instruction: instructionValue, options,
        })
        if (mode === 'draft') toast('已保存到草稿')
        else toast(target === 'outline' ? '正在准备大纲，请稍候' : '已提交生成')
        onCreated(work, mode)
      }
      setRefreshKey((n) => n + 1)
    } catch (err) {
      const text = err instanceof ApiError && err.isConflict
        ? '作品已有最新版本，当前输入已保留；请关闭后重新打开草稿再生成。'
        : failText(err)
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 429)) {
        setEntitlementUnavailable(true)
        setEntitlementReady(false)
        setRefreshKey((n) => {
          const next = n + 1
          pendingRefresh.current = next
          return next
        })
      }
      setSubmitError(text)
      toast(text)
    } finally {
      setBusy(false)
    }
  }

  return createPortal(
    <div className="sc-scrim" data-kind={kind} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div
        className="sc-dialog"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-kind={kind}
        data-draft={currentDraft ? 'true' : 'false'}
        data-rev={currentDraft?.rev}
        tabIndex={-1}
      >
        <header className="sc-head">
          <div className="sc-head-title">
            <span className="sc-head-icon" style={{ ['--tile' as string]: meta.tint }} aria-hidden><Icon size={18} /></span>
            <h2 id={titleId}>{title}</h2>
          </div>
          <button type="button" className="sc-close" aria-label="关闭配置" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <div className="sc-body">
          {currentDraft && (
            <div className="sc-draft-note" role="status">
              <Layers size={14} aria-hidden />
              <span>正在继续编辑草稿「{currentDraft.title}」 · 保存配置不消耗 AI</span>
            </div>
          )}
          <KindConfig
            kind={kind}
            options={options}
            onOptions={setOptions}
            instruction={instruction}
            onInstruction={setInstruction}
            sources={sources}
            picked={picked}
            onPicked={setPicked}
            sourcesLoading={sourceLoading}
            sourcesError={null}
          />
          {sourcesQ.error != null && (
            <div className="sc-source-fail" role="alert">
              <span>来源列表载入失败：{sourcesError}</span>
              <button type="button" className="sc-link" onClick={sourcesQ.reload}>
                <RefreshCw size={13} aria-hidden /> 重试
              </button>
            </div>
          )}
          {chosenSources.length > 0 && (
            <p className="sc-source-summary">
              <Sparkles size={13} aria-hidden /> 已选 {chosenSources.length} 份来源 · {totalChars.toLocaleString('zh-CN')} 字
              {` · ${chosenSources.slice(0, 2).map((s) => s.title).join('、')}${chosenSources.length > 2 ? ' 等' : ''}`}
            </p>
          )}
          {submitError && <p className="sc-error sc-submit-error" role="alert"><FileText size={13} aria-hidden /> {submitError}</p>}
        </div>
        <UsageFooter
          kind={kind}
          options={options}
          refreshKey={refreshKey}
          busy={busy}
          canGenerate={canGenerate}
          sourceError={sourceError}
          instruction={instruction}
          entitlementUnavailable={entitlementUnavailable}
          onAccountLoaded={(healthy, refresh) => {
            if (pendingRefresh.current !== null && refresh < pendingRefresh.current) return
            pendingRefresh.current = null
            setEntitlementReady(healthy)
            if (healthy) setEntitlementUnavailable(false)
          }}
          onDraft={() => void submit('draft')}
          onGenerate={() => void submit('generate')}
        />
      </div>
    </div>,
    document.body,
  )
}

/** Used by StudioGrid's Suspense fallback while the lazy config bundle loads. */
export function ConfigFallback({ kind }: { kind: StudioKind }) {
  return createPortal(
    <div className="sc-scrim" data-kind={kind}>
      <div className="sc-dialog sc-dialog-loading" role="status" aria-label="正在打开配置">
        <Plus size={18} aria-hidden /> 正在打开{kindLabel(kind)}配置…
      </div>
    </div>,
    document.body,
  )
}
