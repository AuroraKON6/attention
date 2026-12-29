import { useEffect, useRef, useState, type ReactNode } from 'react'
import { BookmarkPlus, BookOpen, RefreshCw, Sparkles, X } from 'lucide-react'
import { ApiError, docs } from '../../api'
import { graphInsight, type GraphInsightCitation, type GraphInsightRequest, type GraphInsightResult } from '../../api/v3_graph'
import { BrandLoader } from '../../components/BrandLoader'
import { Button } from '../../components/ui'
import { navigate } from '../../lib/hooks'
import { isMembershipError, openMembershipModal } from '../../lib/paywall'
import { useApp } from '../../state/app'

export type GraphInsightTarget =
  | { kind: 'node'; id: string; label?: string; detail?: string }
  | { kind: 'edge'; source: string; target: string; sourceLabel?: string; targetLabel?: string }

interface Props {
  view: 'note' | 'library'
  docId?: string
  rev?: number
  target: GraphInsightTarget | null
  onClose?: () => void
  onSaved?: (rev: number) => void
}

function inline(text: string): ReactNode[] {
  const parts: ReactNode[] = []
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g
  let last = 0
  let key = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text))) {
    if (match.index > last) parts.push(text.slice(last, match.index))
    const token = match[0]
    if (token.startsWith('**')) parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>)
    else if (token.startsWith('`')) parts.push(<code key={key++}>{token.slice(1, -1)}</code>)
    else parts.push(<em key={key++}>{token.slice(1, -1)}</em>)
    last = match.index + token.length
  }
  if (last < text.length) parts.push(text.slice(last))
  return parts
}

function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks: ReactNode[] = []
  let list: string[] | null = null
  let ordered = false
  let paragraph: string[] = []
  const flushParagraph = () => {
    if (!paragraph.length) return
    blocks.push(<p key={blocks.length}>{paragraph.map((line, index) =>
      <span key={index}>{index > 0 && <br/>}{inline(line)}</span>)}</p>)
    paragraph = []
  }
  const flushList = () => {
    if (!list) return
    const items = list.map((item, index) => <li key={index}>{inline(item)}</li>)
    blocks.push(ordered
      ? <ol key={blocks.length}>{items}</ol>
      : <ul key={blocks.length}>{items}</ul>)
    list = null
  }
  for (const raw of lines) {
    const line = raw.trimEnd()
    if (!line.trim()) { flushParagraph(); flushList(); continue }
    const heading = line.match(/^(#{1,4})\s+(.*)$/)
    if (heading) {
      flushParagraph(); flushList()
      const level = heading[1].length
      const tag = level === 1 ? 'h3' : level === 2 ? 'h4' : 'h5'
      const children = inline(heading[2])
      blocks.push(tag === 'h3' ? <h3 key={blocks.length}>{children}</h3>
        : tag === 'h4' ? <h4 key={blocks.length}>{children}</h4>
          : <h5 key={blocks.length}>{children}</h5>)
      continue
    }
    if (/^---+$/.test(line.trim())) { flushParagraph(); flushList(); blocks.push(<hr key={blocks.length}/>); continue }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/)
    if (bullet) { flushParagraph(); if (!list) { list = []; ordered = false } list.push(bullet[1]); continue }
    const numbered = line.match(/^\s*\d+[.)、]\s+(.*)$/)
    if (numbered) { flushParagraph(); if (!list) { list = []; ordered = true } list.push(numbered[1]); continue }
    const quote = line.match(/^>\s?(.*)$/)
    if (quote) { flushParagraph(); flushList(); blocks.push(<blockquote key={blocks.length}>{inline(quote[1])}</blockquote>); continue }
    if (/^```/.test(line.trim())) { flushParagraph(); flushList(); continue }
    paragraph.push(line)
  }
  flushParagraph(); flushList()
  return <div className="gi-markdown">{blocks}</div>
}

export function GraphInsight({ view, docId, rev, target, onClose, onSaved }: Props) {
  const { aiRequiresMembership, toast } = useApp()
  const [answer, setAnswer] = useState<GraphInsightResult>()
  const [answerKey, setAnswerKey] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [blocked, setBlocked] = useState(false)
  const [asked, setAsked] = useState('')
  const [question, setQuestion] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [conflict, setConflict] = useState<{ rev: number | null } | null>(null)
  const [draft, setDraft] = useState('')
  const controllerRef = useRef<AbortController | undefined>(undefined)
  const seqRef = useRef(0)
  const revRef = useRef(rev)
  revRef.current = rev
  const targetKey = !target ? '' : target.kind === 'node' ? `node:${target.id}` : `edge:${target.source}:${target.target}`
  const nodeIds = !target ? [] : target.kind === 'node' ? [target.id] : [target.source, target.target]
  const visibleAnswer = answer && answerKey === targetKey ? answer : undefined
  const targetLabel = !target ? '' : target.kind === 'node'
    ? target.label || target.id
    : `${target.sourceLabel || target.source} ↔ ${target.targetLabel || target.target}`

  async function runSearch(query: string) {
    if (!target) return
    if (aiRequiresMembership) {
      setBlocked(true); setLoading(false); setAnswer(undefined); setAsked('')
      openMembershipModal({ feature: '知识图谱 AI 深讲' })
      return
    }
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    const seq = ++seqRef.current
    setLoading(true); setError(''); setBlocked(false); setAnswer(undefined); setAsked(query)
    try {
      const body: GraphInsightRequest = {
        view, node_ids: nodeIds,
        ...(query ? { question: query } : {}),
        ...(docId ? { doc_id: docId } : {}),
        ...(revRef.current != null ? { rev: revRef.current } : {}),
      }
      const keyForRequest = targetKey
      const response = await graphInsight(body, controller.signal)
      if (controller.signal.aborted || seq !== seqRef.current) return
      setAnswerKey(keyForRequest)
      setAnswer(response)
      setLoading(false)
    } catch (cause) {
      if (controller.signal.aborted || seq !== seqRef.current) return
      setLoading(false)
      if ((cause as { name?: string })?.name === 'AbortError') return
      if (cause instanceof ApiError && (cause.status === 402 || isMembershipError(cause))) {
        setBlocked(true); openMembershipModal({ feature: '知识图谱 AI 深讲' }); return
      }
      if (cause instanceof ApiError && cause.isConflict) { setError('笔记已在别处更新，请刷新思维导图后再试。'); return }
      if (cause instanceof ApiError && cause.isQuota) {
        setError(cause.code === 'ai_quota' ? '今日 AI 次数已用完，明天再试或开通会员。' : '请求过于频繁，请稍后再试。'); return
      }
      setError('关联深讲生成失败，请稍后重试。')
    }
  }

  useEffect(() => {
    setQuestion('')
    setAsked('')
    if (!target) {
      controllerRef.current?.abort()
      seqRef.current++
      setAnswer(undefined); setAnswerKey(''); setLoading(false); setError(''); setBlocked(false); setAsked('')
      return
    }
    void runSearch('')
    return () => { controllerRef.current?.abort() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, view, docId, aiRequiresMembership])

  function openCitation(citation: GraphInsightCitation) {
    const numeric = /^\d+$/.test(citation.block_id)
    if (citation.doc_id === docId || citation.doc_id.startsWith('doc_')) {
      navigate('learn', { doc: citation.doc_id, ...(numeric ? { offset: citation.block_id } : {}) })
    } else {
      navigate('learn', { source: citation.doc_id, node: citation.block_id })
    }
  }

  function buildBlock(): string {
    if (!visibleAnswer || !target) return ''
    const heading = target.kind === 'edge' ? `## 图谱异同对比 · ${targetLabel}` : `## 图谱深讲 · ${targetLabel}`
    const lines = [heading, '', visibleAnswer.markdown.trim()]
    if (asked) lines.push('', `> 追问：${asked}`)
    if (visibleAnswer.citations.length) {
      lines.push('', '> 出处：' + visibleAnswer.citations.map((c, i) => `[${i + 1}] ${c.label}（${c.doc_id}#${c.block_id}）`).join('；'))
    }
    return lines.join('\n') + '\n'
  }

  async function saveNote(retryRevision?: number) {
    if (!docId || !visibleAnswer || saving) return
    const block = retryRevision != null && draft ? draft : buildBlock()
    if (!block) return
    setDraft(block)
    setSaving(true); setSaveError('')
    try {
      const latest = await docs.get(docId)
      const base = retryRevision ?? revRef.current ?? latest.rev
      const baseMarkdown = (latest.markdown || '').replace(/\s+$/, '')
      const nextMarkdown = baseMarkdown ? baseMarkdown + '\n\n' + block.trim() : block.trim()
      const saved = await docs.patch(docId, { base_rev: base, markdown: nextMarkdown })
      revRef.current = saved.rev
      setConflict(null); setDraft(''); setSaveError('')
      onSaved?.(saved.rev)
      toast('已将本次深讲存回笔记')
    } catch (cause) {
      if (cause instanceof ApiError && cause.isConflict) {
        setConflict({ rev: cause.currentRev })
        setDraft(block)
      } else if (cause instanceof ApiError && cause.isQuota) {
        setSaveError('存回失败：存储空间不足或请求过于频繁。')
      } else if (cause instanceof ApiError && cause.status === 404) {
        setSaveError('存回失败：笔记不存在或已被删除。')
      } else {
        setSaveError('存回失败，请检查网络后重试；草稿已保留。')
      }
    } finally {
      setSaving(false)
    }
  }

  return <aside className="kg-panel gi-panel" aria-label="AI 关联深讲">
    <header className="gi-head">
      <div className="gi-title">
        <Sparkles size={16}/>
        <span>{target ? (target.kind === 'edge' ? '关联异同对比' : '关联深讲') : 'AI 关联深讲'}</span>
      </div>
      {visibleAnswer?.cached && <span className="gi-cached" role="status">已缓存 · 零耗额</span>}
      {docId && <Button variant="ghost" size="sm" aria-label="在笔记中打开全文" title="打开全文"
        icon={<BookOpen size={15}/>} onClick={() => navigate('learn', { doc: docId })}/>}
      {target && onClose && <button type="button" className="gi-close" aria-label="关闭关联深讲" onClick={onClose}><X size={17}/></button>}
    </header>
    <div className="gi-body">
      {!target && <div className="gi-empty">
        <Sparkles size={24}/>
        <h2>点选节点或连线</h2>
        <p>点击左侧任意节点或两点之间的连线，自动生成笔记原文之外的通俗深讲、直觉类比与异同对比。</p>
      </div>}
      {target && <div className="gi-target">
        <h2>{targetLabel}</h2>
        {target.kind === 'node' && target.detail && <p>{target.detail}</p>}
      </div>}
      {target && blocked && <div className="gi-blocked">
        <p>AI 关联深讲为会员专属能力，开通后可生成深讲与异同对比。</p>
        <Button variant="primary" onClick={() => openMembershipModal({ feature: '知识图谱 AI 深讲' })}>了解会员</Button>
      </div>}
      {target && loading && !visibleAnswer && !blocked && <div className="gi-loader" role="status">
        <BrandLoader variant="inline" label="正在生成关联深讲…" /><span>正在生成关联深讲…</span>
      </div>}
      {target && !loading && error && <div className="gi-error" role="alert">
        <p>{error}</p>
        <Button size="sm" icon={<RefreshCw size={14}/>} onClick={() => void runSearch(asked)}>重试</Button>
      </div>}
      {target && visibleAnswer && !blocked && <>
        {asked && <p className="gi-asked">追问：{asked}</p>}
        <Markdown text={visibleAnswer.markdown}/>
        {visibleAnswer.citations.length > 0 && <div className="gi-citations">
          <h3>出处引用</h3>
          {visibleAnswer.citations.map((citation, index) =>
            <button type="button" className="gi-citation" key={citation.doc_id + ':' + citation.block_id + ':' + index}
              onClick={() => openCitation(citation)} title={`${citation.label} · ${citation.doc_id}#${citation.block_id}`}>
              <span>[{index + 1}]</span>{citation.label}
            </button>)}
        </div>}
        {docId && <div className="gi-actions">
          <Button variant="primary" icon={<BookmarkPlus size={15}/>} loading={saving} disabled={saving || loading}
            onClick={() => void saveNote()}>一键存回笔记</Button>
        </div>}
        {saveError && <p className="gi-save-error" role="alert">{saveError}</p>}
      </>}
      {conflict && <div className="gi-conflict" role="alert">
        <strong>笔记已在别处更新{conflict.rev != null ? `（服务器版本 ${conflict.rev}）` : ''}，草稿已保留。</strong>
        <p>未覆盖服务器上的最新内容。可按最新版本重试，或复制下方草稿手动合并。</p>
        <textarea readOnly aria-label="已保留的存回草稿" rows={5} value={draft}/>
        <div className="gi-conflict-actions">
          <Button size="sm" variant="primary" loading={saving} disabled={saving || conflict.rev == null}
            onClick={() => void saveNote(conflict.rev ?? undefined)}>按最新版本重试</Button>
          <Button size="sm" variant="ghost" onClick={() => {
            const el = document.querySelector<HTMLTextAreaElement>('.gi-conflict textarea')
            if (el) el.select()
            void navigator.clipboard?.writeText(draft).catch(() => {})
            toast('草稿已选中，可复制')
          }}>复制草稿</Button>
        </div>
      </div>}
      {target && visibleAnswer && !blocked && <form className="gi-ask" onSubmit={event => {
        event.preventDefault()
        const q = question.trim()
        if (!q || loading) return
        setQuestion('')
        void runSearch(q)
      }}>
        <input aria-label="追问 AI 深讲" placeholder="继续追问：能举个生活中的例子吗？" maxLength={2000}
          value={question} disabled={loading} onChange={event => setQuestion(event.target.value)}/>
        <Button type="submit" size="sm" disabled={loading || !question.trim()}>追问</Button>
      </form>}
    </div>
  </aside>
}
