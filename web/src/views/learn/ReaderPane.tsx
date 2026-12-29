import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CopyPlus, Settings2, Sparkles, X } from 'lucide-react'
import { api, ApiError, type SourceMeta } from '../../api'
import type { PlaybackMode } from '../../api/types'
import { reader, readerError, type Annotation, type Excerpt, type Locator, type Place, type SelectionIntent, type Source, type Unit } from '../../api/v3_reader'
import { v14, type DraftCard, type OriginV1, type OutboundPreview } from '../../api/v14'
import { Banner, Button } from '../../components/ui'
import { BrandLoader } from '../../components/BrandLoader'
import { useAsync } from '../../lib/hooks'
import { recordOutbound } from '../../lib/outboundAudit'
import { openMembershipModal } from '../../lib/paywall'
import { useEscape } from '../../lib/shortcuts'
import { useApp } from '../../state/app'
import { OFFLINE_AI_MESSAGE } from '../../state/desktopAuth'
import { usePluginEnabled } from '../../lib/settingsFlags'
import { annotate, insert, type ReaderProps } from '../../reader/shared'
import { onRev, syncRev } from '../../reader/ink'
import type { AskContext } from '../companion/AskPanel'
import { Preflight } from './Preflight'
import { SourceMenu } from './SourcePane'
import { LiveNotes } from './LiveNotes'
import ConceptButton from './ConceptButton'

const PdfReader = lazy(() => import('../../reader/pdf/PdfReader'))
const ArticleReader = lazy(() => import('../../reader/article/ArticleReader'))
const VideoReader = lazy(() => import('../../reader/video/VideoReader'))
const AskPanel = lazy(() => import('../companion/AskPanel'))
const ImportDialog = lazy(() => import('./ImportDialog'))
const CardDraftBox = lazy(() => import('./CardDraftBox'))
const OutboundPreviewDialog = lazy(() => import('../../components/OutboundPreviewDialog'))

/** V14-19: build a verified-looking origin object from a selection (server re-checks verbatim). */
function originOf(excerpt: Excerpt, detail: Source): OriginV1 | null {
  if (!excerpt.anchor?.type) return null
  const { v: _v, snapshot_hash: _h, ...rest } = excerpt.anchor
  const locator = rest as Locator
  const page = typeof (locator as { page?: unknown }).page === 'number' ? (locator as { page: number }).page : undefined
  const from = typeof (locator as { from?: unknown }).from === 'number' ? (locator as { from: number }).from : undefined
  const to = typeof (locator as { to?: unknown }).to === 'number' ? (locator as { to: number }).to : undefined
  return {
    v: 1, source_id: detail.source_id, doc_id: null, locator, rev: detail.snapshot_hash,
    excerpt: excerpt.quote || '',
    ...(page != null ? { page } : {}),
    ...(from != null ? { utf16_start: from } : {}),
    ...(to != null ? { utf16_end: to } : {}),
  }
}

/** V14-19: blank one deterministic keyword so the draft starts as a single-blank cloze card. */
function draftCard(quote: string): DraftCard {
  const chars = Array.from(quote.trim())
  const start = chars.findIndex((c) => /[一-鿿A-Za-z0-9]/.test(c))
  if (start < 0) return { front: quote.trim(), back: '', tag: '' }
  let len = 2
  while (start + len < chars.length && len < 4 && /[一-鿿A-Za-z0-9]/.test(chars[start + len])) len++
  const answer = chars.slice(start, start + len).join('')
  const front = chars.slice(0, start).join('') + '____' + chars.slice(start + len).join('')
  return { front, back: answer, tag: '' }
}

const TRANSCRIBE_PROMPT = '请逐字转写图框中的文字，只输出识别到的文字，不要解释。'
const tempKey = (sourceId: string) => 'lumina.reader.temp:' + sourceId
function readTempIds(sourceId: string): Set<string> {
  try {
    const raw = JSON.parse(sessionStorage.getItem(tempKey(sourceId)) ?? '[]') as unknown
    return new Set(Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [])
  } catch { return new Set() }
}
function writeTempIds(sourceId: string, ids: Set<string>) {
  try { sessionStorage.setItem(tempKey(sourceId), JSON.stringify([...ids])) } catch { /* storage unavailable */ }
}

interface Props {
  source: SourceMeta
  params: URLSearchParams
  lead?: ReactNode
  bar?: ReactNode
  onClose: () => void
  onCopyToNote: (title: string, markdown: string) => Promise<void>
  onOpenSource: (sid: string, node?: string) => void
  reserve: () => (markdown?: string) => void
  restore: () => void
}

export default function ReaderPane(props: Props) {
  const id = props.source.id
  const data = useAsync(() => Promise.all([reader.detail(id), reader.units(id)]), [id])
  if (data.error != null || !data.data?.[1].length) return <section className="source-pane">
    <header className="pane-head">{props.lead}<span className="pane-title">{props.source.title}</span>
      <div className="pane-actions">{props.bar}<Button onClick={props.onClose}>关闭</Button></div>
    </header>
    {data.loading ? <BrandLoader variant="panel" label="正在读取资料…" /> : <Banner title={data.error ? readerError(data.error) : '这份资料暂无正文'}
      action={<Button onClick={data.reload}>重试</Button>} />}
  </section>
  return <Reading {...props} detail={data.data[0]} units={data.data[1]} />
}

function useProgress(source: Source) {
  const { toast } = useApp()
  const [node, setNode] = useState(source.resume?.node_id)
  const [remote, setRemote] = useState<Place>()
  const save = useMemo(() => {
    let rev = source.reader_rev
    syncRev(source.source_id, rev)
    let pending: Place | undefined
    let last = JSON.stringify(source.resume)
    let busy = false, conflict = false
    let timer: number
    function adopt(next: number) {
      if (next > rev) {
        rev = next
        conflict = false
      }
    }
    async function flush() {
      clearTimeout(timer)
      if (busy || conflict || !pending) return
      const current = pending
      pending = undefined
      busy = true
      try {
        const result = await reader.resume(source.source_id, rev, current)
        rev = result.reader_rev
        syncRev(source.source_id, rev)
        last = JSON.stringify(result.resume)
      } catch (e) {
        if (e instanceof ApiError && e.isConflict) {
          conflict = true
          toast('其他设备更新了阅读位置，刷新后可继续同步。')
        } else toast('阅读位置未同步，联网后继续阅读可重试。')
      } finally {
        busy = false
        if (pending) void flush()
      }
    }
    function update(place: Place) {
      clearTimeout(timer)
      pending = !busy && last === JSON.stringify(place) ? undefined : place
      timer = window.setTimeout(flush, 650)
    }
    function refresh() {
      if (pending || busy) return
      void reader.detail(source.source_id).then(next => {
        if (!pending && !busy && next.reader_rev > rev && next.resume) {
          rev = next.reader_rev
          syncRev(source.source_id, rev)
          conflict = false
          last = JSON.stringify(next.resume)
          setRemote(next.resume)
        }
      }, () => {})
    }
    return { update, flush, refresh, adopt }
  }, [source, toast])
  useEffect(() => {
    const off = onRev(source.source_id, save.adopt)
    window.addEventListener('pagehide', save.flush)
    window.addEventListener('focus', save.refresh)
    return () => {
      off()
      window.removeEventListener('pagehide', save.flush)
      window.removeEventListener('focus', save.refresh)
      void save.flush()
    }
  }, [save, source.source_id])
  const progress = useCallback((place: Place) => {
    setNode(place.node_id)
    save.update(place)
  }, [save])
  return { node, remote, progress }
}

function Reading({ detail, units, params, lead, bar, onClose, onCopyToNote, onOpenSource, reserve, restore }:
  Props & { detail: Source; units: Unit[] }) {
  const { toast, bump, aiRequiresMembership, me, authUser, offline, refreshSources } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  const glossEnabled = usePluginEnabled(userId, 'gloss')
  const id = detail.source_id
  const video = detail.kind === 'video'
  const notes = useAsync(() => reader.annotations(id), [id])
  const [parts, setParts] = useState<Excerpt[]>([])
  const [tempIds, setTempIds] = useState<Set<string>>(() => readTempIds(id))
  const [hint, setHint] = useState('')
  const [busy, setBusy] = useState(false)
  const [ask, setAsk] = useState<AskContext>()
  const [supplement, setSupplement] = useState(false)
  const [draftBox, setDraftBox] = useState(false)
  const [transcribeAt, setTranscribeAt] = useState<{ annotation: Annotation; page: number } | null>(null)
  const [transcribePage, setTranscribePage] = useState<number | null>(null)
  const [menu, setMenu] = useState(false)
  const [preflight, setPreflight] = useState(false)
  const [mode, setMode] = useState<PlaybackMode>('full')
  const [legacy, setLegacy] = useState(false)
  const pre = useAsync(() => api.preflight(id), [id], preflight)
  const graph = useAsync(() => api.graph(), [id], legacy)
  const { node, remote, progress } = useProgress(detail)
  const [target, setTarget] = useState<Place>()
  const [stale, setStale] = useState('')
  const aid = params.get('annotation')
  const focus = params.get('node')
  const t = params.get('t')
  const mounted = useRef(true)
  useEffect(() => { setTempIds(readTempIds(id)) }, [id])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    let active = true
    setStale('')
    if (aid) {
      setTarget(undefined)
      void reader.annotation(aid).then(a => {
        if (!active) return
        if (a.source_id !== id) return setStale('摘录与资料不匹配，请重新选择。')
        setTarget({ node_id: a.node_id, locator: a.anchor })
      }, e => { if (active) setStale(readerError(e)) })
    } else if (video && t != null && Number.isFinite(+t) && +t >= 0) {
      setTarget({ node_id: focus ?? units[0].node_id, locator: { type: 'video', start_ms: Math.round(+t * 1000) } })
    } else {
      const hlPage = Number(params.get('hl_page') || '') || null
      let hlRects: [number, number, number, number][] | null = null
      try {
        const raw = params.get('hl_rects')
        const parsed = raw ? JSON.parse(raw) : null
        if (Array.isArray(parsed) && parsed.every((r) => Array.isArray(r) && r.length === 4 && r.every((n) => typeof n === 'number'))) hlRects = parsed
      } catch { /* ignore malformed highlight coordinates */ }
      const u = units.find(unit => unit.node_id === focus)
        ?? (hlPage != null ? units.find(unit => unit.locator.type === 'pdf' && unit.locator.page === hlPage) : undefined)
      if (u) setTarget({
        node_id: u.node_id,
        locator: hlRects && u.locator.type === 'pdf' && (hlPage == null || u.locator.page === hlPage)
          ? { ...u.locator, rects: hlRects } : u.locator,
      })
      else if (detail.resume) setTarget(detail.resume)
    }
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, aid, focus, t, units, video, detail, aid ? params : null])
  useEffect(() => { if (remote) setTarget(remote) }, [remote])
  const select = (next: Excerpt[], message = '') => {
    if (busy || ask) return
    setParts(next)
    setHint(message)
  }
  function rememberTemp(ids: string[]) {
    setTempIds(prev => {
      const next = new Set(prev)
      for (const aid of ids) next.add(aid)
      writeTempIds(id, next)
      return next
    })
  }
  function closeAsk() { setAsk(undefined); setTranscribePage(null); restore() }
  function dismissBlank() { if (ask) closeAsk() }
  const clear = () => {
    setParts([])
    setHint('')
    const range = window.getSelection()
    if (range?.anchorNode && document.querySelector('.reader')?.contains(range.anchorNode)) range.removeAllRanges()
  }
  useEscape(Boolean(parts.length && !busy), clear)

  // V14-19: every selection action writes an intent; a plain highlight never builds a card.
  const INTENT: Record<string, SelectionIntent> = {
    insert: 'insert', ask: 'ask', explain: 'ask', save: 'highlight', highlight: 'highlight', card: 'card',
  }

  async function perform(action: 'insert' | 'ask' | 'explain' | 'save' | 'highlight' | 'card', batch = parts) {
    if ((action === 'ask' || action === 'explain' || action === 'card') && offline) {
      toast(OFFLINE_AI_MESSAGE)
      return
    }
    if (action === 'explain' && !glossEnabled) {
      toast('划词 AI 解释已在「设置 → 插件」中关闭')
      return
    }
    if ((action === 'ask' || action === 'explain' || action === 'card') && aiRequiresMembership) {
      openMembershipModal({ feature: action === 'explain' ? '划词 AI 解释' : action === 'card' ? 'AI 制卡' : 'AI 追问' })
      return
    }
    if (busy || !batch.length) return
    if (action === 'insert' && batch !== parts) setParts(batch)
    if (batch.some(p => p.image && p.image.size > 3 * 1024 ** 2)) return setHint('裁图超过 3 MiB，请缩小后重试。')
    const submit = action === 'insert' ? reserve() : null
    const tagged = batch.map(p => ({ ...p, intent: INTENT[action] }))
    setBusy(true)
    try {
      const saved = await annotate(tagged)
      submit?.(insert(saved))
      if (!mounted.current) return
      notes.reload()
      bump()
      if (action === 'ask' || action === 'explain') {
        rememberTemp(saved.map(a => a.id))
        setAsk({
          section: { source_id: id, node_id: saved[0].node_id }, items: saved,
          initial: action === 'explain' ? '请讲解选中的原文，并举一个例子。' : undefined,
        })
      }
      if (action === 'card') {
        const first = tagged[0]
        const origin = originOf(first, detail)
        try {
          await v14.createDraft({ cards: [draftCard(first.quote)], origin })
        } catch { /* draft generation is best-effort; the box still opens */ }
        setDraftBox(true)
      }
      if (action === 'save') toast('已存摘录')
      if (action === 'highlight') toast('已高亮（不会建卡）')
      clear()
    } catch (e) {
      submit?.()
      setParts(batch)
      setHint(readerError(e))
    } finally { setBusy(false) }
  }

  // V14-24: single-box transcription goes through the V14-21 outbound confirm before vision.
  // The local crop is stored as a hidden annotation first so the preview measures its real bytes.
  async function beginTranscribe() {
    if (busy || !parts.length || !parts[0].image) return
    const excerpt = parts[0]
    const page = typeof (excerpt.anchor as { page?: unknown }).page === 'number'
      ? (excerpt.anchor as { page: number }).page : 1
    setBusy(true)
    try {
      const saved = await annotate([{ ...excerpt, intent: 'ask' as SelectionIntent }])
      if (!mounted.current) return
      notes.reload()
      rememberTemp(saved.map(a => a.id))
      clear()
      setTranscribeAt({ annotation: saved[0], page })
    } catch (e) {
      toast(readerError(e))
    } finally {
      setBusy(false)
    }
  }

  function confirmTranscribe(contextHash: string, preview: OutboundPreview) {
    if (!transcribeAt) return
    const { annotation, page } = transcribeAt
    setTranscribeAt(null)
    recordOutbound({ purpose: 'vision', service: preview.service, chars: preview.chars,
      images: Math.max(1, preview.images), speech_chars: preview.speech_chars,
      context_hash: contextHash, status: 'confirmed' }, userId)
    setTranscribePage(page)
    setAsk({
      section: { source_id: id, node_id: annotation.node_id }, items: [annotation],
      initial: TRANSCRIBE_PROMPT,
    })
  }

  async function saveTranscript(text: string) {
    if (transcribePage == null || !text.trim()) return
    setTranscribePage(null)
    try {
      await v14.visionTranscribe(id, transcribePage, text.trim())
      refreshSources()
      bump()
      toast('已另存为「AI 转写·待核对」独立笔记，原 PDF 未改动')
    } catch {
      toast('AI 转写保存失败，请稍后重试')
    }
  }

  const annotations = useMemo(() => (notes.data ?? []).filter(a => {
    const isPoint = a.anchor.type === 'video' && a.anchor.cue_index == null
    return a.anchor.snapshot_hash === (isPoint ? detail.video_hash ?? detail.snapshot_hash : detail.snapshot_hash)
  }).filter(a => !tempIds.has(a.id)), [notes.data, detail, tempIds])
  const common: ReaderProps = { source: detail, units, annotations, target, progress,
    select, insert: batch => void perform('insert', batch), onBlank: dismissBlank }
  const section = { source_id: id, node_id: node ?? target?.node_id ?? units[0].node_id }
  const quote = parts.map(p => p.quote).join(' · ')
  const preview = parts[0]?.image
  const original = notes.data?.find(item => item.id === aid)
  const chapter = units.find(unit => unit.node_id === section.node_id)
  return <section className="source-pane reader" aria-label={'资料：' + detail.title}>
    <header className="pane-head">
      {lead}
      <span className="pane-title" title={detail.title}>{detail.title}</span>
      <div className="pane-actions">
        <ConceptButton target={{ source_id: id }} title={detail.title} />
        {detail.kind === 'article' && <Button size="sm" variant="ghost" aria-label="复制为笔记" title="复制为笔记"
          icon={<CopyPlus size={16} />} disabled={busy} onClick={async () => {
            setBusy(true)
            try { await onCopyToNote(detail.title, articleMarkdown(await reader.allUnits(units))) } finally { setBusy(false) }
          }} />}
        {bar}
        {video && <div className="menu-anchor">
          <Button variant="ghost" size="sm" aria-expanded={menu} aria-label="资料选项" icon={<Settings2 size={16} />}
            onClick={() => setMenu(m => !m)} />
          {menu && <SourceMenu video mode={mode} preflightOn={preflight} canCopy copying={false}
            onMode={m => { setMode(m); setMenu(false) }}
            onPreflight={() => { setPreflight(v => !v); setMenu(false) }}
            onCopy={() => {
              setMenu(false)
              void onCopyToNote(detail.title, units.map(u => u.body).join('\n\n'))
            }} onClose={() => setMenu(false)} />}
        </div>}
        <Button variant="ghost" size="sm" aria-label="关闭资料" icon={<X size={16} />} onClick={onClose} />
      </div>
    </header>
    {stale && <Banner tone="warn" title={stale} onClose={() => setStale('')}>{original?.quote}</Banner>}
    {notes.error != null && <button onClick={notes.reload}>摘录加载失败，点此重试</button>}
    {preflight && pre.data && (pre.data.gaps.length ? <Preflight data={pre.data} onOpenNode={async nid => {
      try { onOpenSource((await api.node(nid)).source_id, nid) } catch (e) { toast(readerError(e)) }
    }} /> : <p className="reader-hint">没有缺失的前置知识</p>)}
    {preflight && pre.error != null && <button onClick={pre.reload}>预检失败，点此重试</button>}
    <Suspense fallback={<BrandLoader variant="panel" label="正在打开阅读器…" />}>
      {detail.kind === 'pdf' ? <PdfReader {...common} /> : video ?
        <VideoReader {...common} mode={mode} supplement={() => setSupplement(true)} /> : <ArticleReader {...common} />}
    </Suspense>
    {legacy && <div className="reader-legacy pane-scroll">
      {graph.data && <LiveNotes nodes={graph.data.nodes.filter(n => n.source_id === id).sort((a, b) => a.ordinal - b.ordinal)}
        activeId={node ?? null} focusId={focus} onSeek={sec => setTarget({ node_id: section.node_id, locator: { type: 'video', start_ms: sec * 1000 } })}
        onChange={n => graph.setData(g => g && ({ ...g, nodes: g.nodes.map(m => m.node_id === n.node_id ? n : m) }))}
        onAskTutor={() => toast('请在原字幕中选择内容，再点「问 AI」。')} />}
      {graph.error != null && <button onClick={graph.reload}>重试加载活笔记</button>}
    </div>}
    {parts.length ? <div className="reader-selection">
      {preview && <LocalPreview image={preview} />}
      {hint && <p role="status">{hint}</p>}
      <p className="excerpt-line">{preview ? '本地预览 · 确认后才上传裁图' : quote || '时间点摘录'}</p>
      <div className="reader-tools">
        <Button variant="primary" disabled={busy} onClick={() => perform('insert')}>{preview ? '确认并插入当前笔记' : '插入当前笔记'}</Button>
        <Button variant="soft" disabled={busy} data-selection-highlight onClick={() => perform('highlight')}>高亮</Button>
        <Button variant="soft" disabled={busy} data-selection-card onClick={() => perform('card')}>做成卡</Button>
        {detail.kind === 'article' && glossEnabled && <Button variant="soft" icon={<Sparkles size={15} />} disabled={busy}
          onClick={() => perform('explain')}>AI 讲解</Button>}
        <Button variant="soft" disabled={busy} onClick={() => perform('ask')}>{preview ? '确认并问 AI' : '问 AI'}</Button>
        <Button variant="ghost" disabled={busy} onClick={() => perform('save')}>{preview ? '确认保存' : '存摘录'}</Button>
        {detail.capabilities?.image_mode && preview && (
          <Button variant="soft" disabled={busy} data-image-transcribe onClick={() => void beginTranscribe()}>
            AI 转写
          </Button>
        )}
        <Button variant="ghost" disabled={busy} icon={<X size={16} />} aria-label="取消摘录" onClick={clear} />
      </div>
    </div> : <footer className="reader-tools reader-footer">
      {video ? <Button variant="ghost" onClick={() => setLegacy(l => !l)}>{legacy ? '收起活笔记' : '活笔记'}</Button> :
        detail.capabilities?.image_mode ? <span>图页模式：框选区域后可「AI 转写」，结果另存为待核对笔记</span> :
        <span>划选文字即可摘录</span>}
      <Button variant="ghost" data-open-draft-box onClick={() => setDraftBox(true)}>制卡草稿箱</Button>
      <Button variant="soft" disabled={!chapter?.body.trim()} onClick={() => {
        if (offline) { toast(OFFLINE_AI_MESSAGE); return }
        if (aiRequiresMembership) { openMembershipModal({ feature: 'AI 助手' }); return }
        setAsk({ section })
      }}>考考我</Button>
    </footer>}
    <Suspense fallback={null}>
      {ask && createPortal(<AskPanel key={ask.items?.[0]?.id ?? ask.section.node_id} context={ask} close={closeAsk}
        onAnswer={transcribePage != null ? (answer) => { void saveTranscript(answer) } : undefined}
        write={(a, answer) => {
        reserve()(insert([a], answer))
        closeAsk()
      }} />, document.body)}
      {supplement && createPortal(<ImportDialog initialUrl={detail.url ?? ''} onClose={() => setSupplement(false)}
        onImported={sid => { setSupplement(false); onOpenSource(sid) }} />, document.body)}
      {draftBox && createPortal(<CardDraftBox onClose={() => setDraftBox(false)} />, document.body)}
      {transcribeAt && createPortal(
        <OutboundPreviewDialog purpose="vision" annotationId={transcribeAt.annotation.id} query={TRANSCRIBE_PROMPT}
          notice="单框转写会把所选图框发给视觉模型；确认前不会调用模型或扣量。"
          onCancel={() => setTranscribeAt(null)} onConfirm={(hash, preview) => confirmTranscribe(hash, preview)} />,
        document.body,
      )}
    </Suspense>
  </section>
}

function LocalPreview({ image }: { image: Blob }) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    const src = URL.createObjectURL(image)
    setUrl(src)
    return () => URL.revokeObjectURL(src)
  }, [image])
  return <img src={url} alt="仅本地裁图预览" />
}

function articleMarkdown(units: Unit[]) {
  return units.map(({ kind, level, number, body, language }) => {
    if (kind === 'heading') return '#'.repeat(level ?? 2) + ' ' + body
    if (kind === 'list') return '  '.repeat((level ?? 1) - 1) + (number == null ? '- ' : number + '. ') + body
    if (kind === 'quote') return body.replace(/^/gm, '> ')
    if (kind === 'code') {
      const length = (body.match(/`+/g) ?? []).reduce((n, x) => Math.max(n, x.length + 1), 3)
      const fence = '`'.repeat(length)
      return fence + (language ?? '') + '\n' + body + '\n' + fence
    }
    return body
  }).join('\n\n')
}
