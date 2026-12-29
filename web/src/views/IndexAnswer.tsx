import { ArrowUpRight, FileText, Highlighter, NotebookPen, PlayCircle, RotateCw, Sparkles, Square, Volume2 } from 'lucide-react'
import { apiMode } from '../api'
import type { Answer, Capabilities, Citation } from '../api/v3_ai'
import type { AgentCoverage } from '../api/v3_agent'
import type { SearchChannel, SearchHitV3, SearchTarget } from '../api/v3types'
import { sentenceSupport } from '../lib/sentenceSupport'
import { LatticeLoader } from '../components/LatticeLoader'
import { RichMarkdown } from '../components/RichMarkdown'
import { Button, Skeleton } from '../components/ui'
import { clock, cx, highlight } from '../lib/format'
import { useReadAloud } from '../lib/tts'
import { navigate } from '../lib/hooks'
import { openLocator } from '../reader/shared'
import { useApp } from '../state/app'

export type Filter = 'all' | SearchChannel

export const CHANNELS: { value: SearchChannel; label: string; icon: typeof FileText }[] = [
  { value: 'document', label: '笔记', icon: NotebookPen },
  { value: 'source', label: '资料', icon: FileText },
  { value: 'node', label: '课程节点', icon: PlayCircle },
  { value: 'annotation', label: '摘录', icon: Highlighter },
]

export type Generation = {
  pending?: boolean
  elapsed?: number
  result?: Answer
  error?: string
  status?: string
  draft?: string
  /** V14-20: current stream run id + its citation set, for in-stream [n] validation. */
  runId?: string
  streamCitations?: Citation[]
  coverage?: AgentCoverage
}

export function preview(hit: { snippet: string; channel?: SearchHitV3['channel']; kind?: string }) {
  if (hit.kind === 'file' || hit.kind === 'web' || hit.channel !== 'document') return hit.snippet
  return hit.snippet.replace(/!?\[([^\]\n]+)\]\(lumina:\/\/[^)\s]*\)?/g, '$1')
    .replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, title, alias) => alias || title)
    .replace(/^(?:#{1,6}|>)\s+/gm, '')
}

export function localAnswer(hits: SearchHitV3[], query: string, effort: number): Answer {
  const words = new Intl.Segmenter('zh-CN', { granularity: 'word' }).segment(query.toLowerCase())
  const terms = [...new Set(Array.from(words).filter(w => w.isWordLike).map(w => w.segment))]
  const score = (sentence: string) => terms.reduce((n, term) => n + (sentence.includes(term) ? term.length : 0), 0)
  const citations: Citation[] = hits.slice(0, [2, 4, 6, 8][effort]).map((h, i) => {
    const channel = CHANNELS.find(c => c.value === h.channel)
    return { ...h, index: i + 1, title: h.title || channel?.label || '资料' }
  })
  const points = new Map<string, string>()
  for (const c of citations) {
    const text = preview(c).replace(/\[(\d+)\]/g, '【$1】')
    const sentences = text.split(/(?<=[。！？])|\n+/).map(s => s.trim()).filter(Boolean)
    const ranked = sentences.map((s, i) => ({ i, relevance: score(s.toLowerCase()) }))
      .sort((a, b) => b.relevance - a.relevance)
    const point = ranked.slice(0, effort < 2 ? 1 : 2).sort((a, b) => a.i - b.i)
      .map(({ i }) => sentences[i]).join(' ') || c.title
    points.set(point, (points.get(point) ?? '') + '[' + c.index + ']')
  }
  const answer = [...points].map(([text, refs]) => '• ' + text + ' ' + refs).join('\n')
  return { answer: answer || '没有找到可引用的内容，请换个关键词或扩大检索范围。', mode: 'local', provider: 'local', model: 'local', citations, hits }
}

function openTarget(t: SearchTarget, fail: () => void) {
  if ('doc_id' in t) navigate('learn', { doc: t.doc_id, offset: t.offset })
  else if ('annotation_id' in t) void openLocator(t.annotation_id).catch(fail)
  else {
    const loc = t.locator as { type?: string; start_ms?: number } | undefined
    const seconds = loc?.type === 'video' && typeof loc.start_ms === 'number'
      ? loc.start_ms / 1000 : apiMode === 'mock' ? t.start_sec ?? undefined : undefined
    navigate('learn', { source: t.source_id, node: t.node_id, t: seconds })
  }
}

export function SearchAnswer({ generation, titles, local, modelName, capabilities, ttsEnabled, ask }: {
  titles: Map<string, string>
  generation: Generation; local: boolean; modelName: string; capabilities?: Capabilities; ttsEnabled: boolean; ask: () => void
}) {
  const { toast } = useApp()
  const { result, pending, elapsed, error, status, draft, runId, streamCitations, coverage } = generation
  const cited = result?.citations.filter(c => result.answer.includes('[' + c.index + ']')) ?? []
  const support = result ? (result.support?.length ? result.support : sentenceSupport(result.answer, result.citations)) : []
  const pendingVerify = support.filter(s => !s.supported).length
  const speech = useReadAloud(result?.answer.replace(/\[\d+\]/g, '') ?? '', toast, !local && capabilities?.tts_enabled)
  const used = result?.model ? (result.model === 'local' ? '本地提炼' : result.model) : (local ? '本地提炼' : modelName)

  function title(c: Citation) {
    if (c.kind === 'file') return c.title || c.locator?.path || '本地文件'
    if (c.kind === 'web' || c.url) return c.title || c.url || '网页来源'
    if (!local) return c.title
    const t = c.target
    if (!t) return c.title
    return titles.get('doc_id' in t ? t.doc_id : t.source_id) ?? c.title
  }

  function visit(c: Citation) {
    if (c.kind === 'file') {
      toast('引用文件：' + (c.locator?.path ?? c.title))
      return
    }
    if (c.kind === 'web' || c.url) {
      toast('网页来源：' + (c.url ?? c.title))
      return
    }
    if (!c.target) {
      toast('无法打开这条来源，请检查权限并重试')
      return
    }
    openTarget(c.target, () => toast('无法打开这条摘录，请检查权限并重试'))
  }

  return <section className="index-ai" aria-label="AI 综合回答">
    <header>
      <h2><Sparkles size={17} aria-hidden />AI 综合回答</h2>
      <span className="index-ai-model" title={used}>{used}</span>
      {(pending || result || error) && <LatticeLoader label={pending ? status || '思考中' : '思考中'} doneLabel="思考完成" errorLabel="生成失败"
        status={pending ? 'working' : error ? 'error' : 'done'} elapsed={elapsed} pattern="orbit" grid={3}
        cellSize={5} fontSize={13} shape="round" showTimer />}
    </header>
    {pending ? (draft ? <div className="index-ai-text" aria-live="polite">
      <RichMarkdown text={draft} onCite={(index, label) => {
        // V14-20: a complete [n] is clickable only within the CURRENT run's citation
        // set; half numbers / 0 / out-of-range / stale runs render inert.
        const c = runId && Number.isInteger(index) && index >= 1
          ? streamCitations?.find((item) => item.index === index) : undefined
        if (!c) return label
        return <button type="button" className="index-ai-ref" data-stream-cite={c.index} title={title(c) + ' · ' + preview(c)}
          aria-label={'打开引用 ' + c.index + ' ' + title(c)} onClick={() => visit(c)}>{label}</button>
      }} />
    </div> : <div className="index-ai-wait" aria-hidden>
      <Skeleton /><Skeleton w="80%" />
    </div>) : result ? <>
      {coverage && (coverage.truncated || coverage.uncovered_pages.length > 0) && (
        <p className="index-ai-coverage" data-coverage role="status">
          证据覆盖：纳入 {coverage.included_pages.length} 页
          {coverage.uncovered_pages.length > 0 && ` · 未覆盖 ${coverage.uncovered_pages.join('、')} 页`}
          {coverage.truncated && ' · 证据已截断，请勿当作全文结论'}
        </p>
      )}
      <div className="index-ai-text" aria-live="polite">
        <RichMarkdown text={result.answer} onCite={(index, label) => {
          const c = result.citations.find((item) => item.index === index)
          if (!c) return label
          return <button type="button" className="index-ai-ref" title={title(c) + ' · ' + preview(c)}
            aria-label={'打开引用 ' + c.index + ' ' + title(c)} onClick={() => visit(c)}>{label}</button>
        }} />
      </div>
      {support.length > 0 && (
        <details className="index-ai-support" data-sentence-support open={pendingVerify > 0}>
          <summary>逐句核对 · {pendingVerify > 0 ? `${pendingVerify} 句待核对` : '全部有证据支撑'}</summary>
          <ul>
            {support.map((s, i) => (
              <li key={i} className={s.supported ? 'is-supported' : 'is-verify'} data-supported={s.supported ? 'true' : 'false'}>
                <span className="index-ai-support-badge">{s.supported ? 'supported' : '待核对'}</span>
                <span>{s.text}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <footer>
        <span>{result.mode === 'model' ? `AI 生成 · ${used}，请核对原文` : '本地提炼'} · {cited.length} 条来源</span>
        <Button type="button" size="sm" variant="soft" onClick={speech.toggle} disabled={!ttsEnabled}
          title={!ttsEnabled ? 'TTS 语音朗读已在「设置 → 聊天与语音」中关闭' : !local && capabilities?.tts_enabled ? '云端朗读消耗 1 次 AI 额度' : '朗读回答'}
          icon={speech.active ? <Square size={14} /> : <Volume2 size={15} />}>{speech.label}</Button>
      </footer>
      {cited.length > 0 && <details className="index-ai-sources">
        <summary>查看引用来源</summary>
        {cited.map(c => <button key={c.index} type="button" onClick={() => visit(c)}>
          <strong>[{c.index}] {title(c)}</strong><span>{preview(c)}</span>
        </button>)}
      </details>}
    </> : <footer>
      {error ? <span role="alert">{error}</span>
        : <span>{local ? '提炼相关片段，不消耗 AI 额度。' : '最多引用 8 条结果，云端回答消耗 1 次 AI 额度。'}</span>}
      <Button type="button" size="sm" variant="primary" onClick={ask}
        icon={error ? <RotateCw size={14} /> : <Sparkles size={14} />}>{error ? '重试' : '让 AI 综合回答'}</Button>
    </footer>}
  </section>
}

export function HitCard({ hit, terms, titles }: { hit: SearchHitV3; terms: string[]; titles: Map<string, string> }) {
  const { toast } = useApp()
  const meta = CHANNELS.find((c) => c.value === hit.channel) ?? CHANNELS[0]
  const Icon = meta.icon
  const t = hit.target
  const sourceTitle = 'source_id' in t ? titles.get(t.source_id) : 'doc_id' in t ? titles.get(t.doc_id) : undefined
  const at = 'start_sec' in t && t.start_sec != null ? t.start_sec : null
  return (
    <li className="hit">
      <button className="hit-main" type="button" onClick={() => openTarget(hit.target, () => toast('无法打开这条摘录，请检查权限并重试'))}>
        <span className="hit-head">
          <span className={cx('pill', hit.channel === 'document' && 'pill-accent')}>
            <Icon size={11} />
            {meta.label}
          </span>
          {(hit.title ?? sourceTitle) && <span className="hit-concept">{hit.title ?? sourceTitle}</span>}
        </span>
        <span className="hit-snippet">
          {highlight(preview(hit), terms).map((s, i) => (s.hit ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>))}
        </span>
        <span className="hit-foot">
          {sourceTitle && hit.title && <span className="hit-source">{sourceTitle}</span>}
          <span className="hit-jump">
            {at != null ? `跳到 ${clock(at)}` : '打开'}
            <ArrowUpRight size={13} strokeWidth={1.8} />
          </span>
        </span>
      </button>
    </li>
  )
}
