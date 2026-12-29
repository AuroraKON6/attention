import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { PromptBar } from '../../components/PromptBar'
import { PromptAgentSources } from '../../components/PromptAgentSources'
import { agentRequestFields, agentSourcesIssue, type AgentSourcesState } from '../indexAgent'
import type { Capabilities } from '../../api/v3_ai'
import { LatticeLoader } from '../../components/LatticeLoader'
import { vibe, type VibeAnchor, type VibeCitation, type VibeQA, type VibeTopic } from '../../api/v3_vibe'
import type { SearchScope } from '../../api/v3types'
import { navigate } from '../../lib/hooks'
import { openMembershipModal } from '../../lib/paywall'
import { openLocator } from '../../reader/shared'
import { useApp } from '../../state/app'
import { OFFLINE_AI_MESSAGE } from '../../state/desktopAuth'
import { drainVibeResults, startVibeAsk, stopVibeAsk, useVibeSession, vibeFailure } from '../../state/vibeStream'
import { liveBlocks, trimRange } from './parser'
import { headOf, isTag, mergeMarks, nestedThreads, pageLabel, pageNotes, pageQAs, pathTo, retellThreads, TAG_COLORS, TAG_LABELS, type TagColor } from './vibeTree'
import { useStepMemory, VibeAnswer, VibeProse, VibeStreamBlocks, type ProseAnchor } from './VibeViews'
import { VibeMap } from './VibeMap'
import '../../styles/vibe.css'

type Choice = { key: string; name: string; icon?: ReactNode; description?: string; tag?: string }
type Extra = { thread?: string; anchor?: VibeAnchor | null; retell?: { qa: string } | null; card?: boolean; model?: string; scope?: string; effort?: number }
type Bar = { qa: string; part: 'a' | 'q'; start: number; end: number; full: string; mark?: number; top: number; left: number }

const SCOPES = new Set(['all', 'document', 'source', 'node', 'annotation'])
const asScope = (value: string): SearchScope => (SCOPES.has(value) ? value as SearchScope : 'all')
const tid = (prefix: string) => prefix + Math.random().toString(36).slice(2, 10)

function partOf(node: Node | null) {
  const el = node instanceof Element ? node : node?.parentElement
  return el?.closest<HTMLElement>('[data-part]') ?? null
}
function absOffset(part: HTMLElement, node: Node, off: number) {
  let total = 0
  for (const root of part.querySelectorAll<HTMLElement>('[data-vibe-text]')) {
    if (root.contains(node)) {
      const range = document.createRange()
      range.setStart(root, 0)
      range.setEnd(node, off)
      return total + range.toString().length
    }
    total += root.textContent?.length ?? 0
  }
  return total
}
function fullOf(part: HTMLElement) {
  return [...part.querySelectorAll('[data-vibe-text]')].map(n => n.textContent ?? '').join('')
}

export function VibeWorkspace({ topicId, userId, takePending, initialPage, initialQa, onHome, sources, commands, models, model, onModelChange, efforts, effort, onEffortChange, scope, onScopeChange, agentSources, onAgentSourcesChange, capabilities }: {
  topicId: string
  userId: string
  takePending: () => ({ question: string } & Extra) | null
  initialPage: string
  initialQa: string
  onHome: () => void
  sources: Choice[]
  commands: Choice[]
  models: Choice[]
  model: string
  onModelChange: (key: string) => void
  efforts: string[]
  effort: number
  onEffortChange: (index: number) => void
  scope: string
  onScopeChange: (key: string) => void
  agentSources: AgentSourcesState
  onAgentSourcesChange: (next: AgentSourcesState) => void
  capabilities?: Capabilities | null
}) {
  const { toast, bump, aiRequiresMembership, offline } = useApp()
  const [topic, setTopic] = useState<VibeTopic | null>(null)
  const [err, setErr] = useState('')
  const [page, setPage] = useState(initialPage)
  const [stack, setStack] = useState<string[]>([])
  const session = useVibeSession(userId, topicId)
  const stream = session.stream
  const error = err || session.error
  const [draft, setDraft] = useState<{ t: string; anchor?: VibeAnchor; retell?: { qa: string } } | null>(null)
  const [input, setInput] = useState('')
  const [cards, setCards] = useState<Record<string, string>>({})
  const [bar, setBar] = useState<Bar | null>(null)
  const [mapOn, setMapOn] = useState(false)
  const [colorFor, setColorFor] = useState<{ thread: string; top: number; left: number } | null>(null)
  const [retells, setRetells] = useState(false)
  const [reveal, setReveal] = useState(false)
  const [armed, setArmed] = useState<string | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const steps = useStepMemory()
  const lifetime = useRef<AbortController | null>(null)
  const latest = useRef<string | null>(null)
  const askRef = useRef<(q: string, extra?: Extra) => void>(() => {})
  const mainRef = useRef<HTMLElement>(null)
  const railRef = useRef<HTMLElement>(null)
  const box = useRef<HTMLTextAreaElement>(null)

  function replaceQa(qa: VibeQA) {
    setTopic(prev => prev && { ...prev, qas: prev.qas.map(item => item.id === qa.id ? qa : item) })
  }
  function take(qa: VibeQA, meta?: { title?: string; scope?: string; starters?: string[]; preparing?: boolean }) {
    latest.current = qa.id
    steps.finishPending(qa.id)
    setDraft(d => d?.t === qa.thread ? null : d)
    setTopic(prev => {
      if (!prev) return prev
      const qas = prev.qas.filter(item => item.id !== qa.id).concat(qa).sort((a, b) => a.at.localeCompare(b.at))
      return { ...prev, title: meta?.title || prev.title, scope: meta?.scope ?? prev.scope, starters: meta?.starters?.length ? meta.starters : prev.starters, preparing: meta?.preparing ?? false, qas }
    })
  }

  function ask(question: string, extra: Extra = {}) {
    const text = question.trim().slice(0, 4000)
    if (!text || stream) return
    if (offline) { toast(OFFLINE_AI_MESSAGE); return }
    if (aiRequiresMembership) { openMembershipModal({ feature: 'Vibe 图解学习' }); return }
    const chosenModel = extra.model ?? model
    const useSources = agentSources.mode !== 'library' || agentSources.webSearch
    if (useSources) {
      const issue = agentSourcesIssue(agentSources, capabilities, chosenModel === 'local')
      if (issue) { toast(issue); return }
    }
    const useAgent = useSources && chosenModel !== 'local'
    const fields = useAgent ? agentRequestFields(agentSources) : null
    const thread = extra.thread ?? page
    const started = startVibeAsk({
      topicId, userId, question: text, thread,
      anchor: extra.anchor ?? null, retell: extra.retell ?? null, card: extra.card ?? false,
      model: chosenModel, scope: asScope(extra.scope ?? scope), effort: extra.effort ?? effort,
      knownBefore: topic?.qas.length ?? 0,
      ...(fields ? { source: fields.source, uploadIds: fields.upload_ids ?? [],
        grantIds: fields.grant_ids ?? [], webSearch: fields.web_search } : {}),
    })
    if (!started) return
    setErr('')
    setRetells(false)
    setBar(null)
    steps.finishPending()
    if (thread === page) setInput('')
    else setCards(s => ({ ...s, [thread]: '' }))
  }
  askRef.current = ask

  useEffect(() => {
    const ctrl = new AbortController()
    lifetime.current = ctrl
    let alive = true
    setTopic(null)
    setErr('')
    setBar(null)
    setMapOn(false)
    setColorFor(null)
    setDraft(null)
    setPage(initialPage || '')
    setStack([])
    setRetells(false)
    void (async () => {
      try {
        const { topic: next } = await vibe.get(topicId, ctrl.signal)
        if (!alive) return
        setTopic(next)
        if (initialQa) requestAnimationFrame(() => document.getElementById('vibe-qa-' + initialQa)?.scrollIntoView({ block: 'center' }))
        const pending = takePending()
        if (pending) askRef.current(pending.question, pending)
      } catch (e) {
        if (alive && !ctrl.signal.aborted) setErr(vibeFailure(e))
      }
    })()
    const cancel = () => {
      alive = false
      ctrl.abort()
    }
    window.addEventListener('pagehide', cancel)
    return () => { window.removeEventListener('pagehide', cancel); cancel() }
  }, [topicId, userId, initialPage, initialQa])

  useEffect(() => {
    if (!topic || !session.results.length) return
    for (const item of drainVibeResults(userId, topicId)) take(item.qa, item.meta)
  }, [topic, session.results])

  useEffect(() => {
    const qs = new URLSearchParams({ topic: topicId })
    if (page) qs.set('page', page)
    const hash = '#/index?' + qs.toString()
    if (location.hash !== hash) history.replaceState(null, '', hash)
  }, [topicId, page])

  useLayoutEffect(() => {
    if (stream?.thread === page) mainRef.current?.querySelector('.vibe-pending')?.scrollIntoView({ block: 'nearest' })
    else if (latest.current) {
      const target = document.getElementById('vibe-qa-' + latest.current)
      if (target && mainRef.current && mainRef.current.scrollHeight > mainRef.current.clientHeight) {
        target.scrollIntoView({ block: 'start' })
      }
      latest.current = null
    }
  }, [stream?.thread, page])

  function go(next: string, qa?: string) {
    setColorFor(null)
    setArmed(null)
    setStack(s => next === page ? s : s.concat(page))
    setPage(next)
    setRetells(false)
    setReveal(false)
    setBar(null)
    setMapOn(false)
    if (qa) requestAnimationFrame(() => document.getElementById('vibe-qa-' + qa)?.scrollIntoView({ block: 'center' }))
  }
  function back() {
    if (!stack.length) { onHome(); return }
    setRetells(false)
    setReveal(false)
    setBar(null)
    setColorFor(null)
    setPage(stack[stack.length - 1])
    setStack(stack.slice(0, -1))
  }

  useEffect(() => {
    const root = mainRef.current
    if (!root) return
    const place = (next: Omit<Bar, 'top' | 'left'>, rect: DOMRect) => {
      const width = 148
      const top = rect.top < 64 ? rect.bottom + 8 : rect.top - 62
      setBar({ ...next, top: Math.max(8, top), left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.left + rect.width / 2 - width / 2)) })
    }
    const onUp = (e: Event) => {
      const target = e.target as Element | null
      if (target?.closest?.('.vibe-sel')) return
      const hl = target?.closest?.('.vibe-hl')
      if (hl && window.getSelection()?.isCollapsed) {
        const part = hl.closest('[data-part]')
        const qa = part?.closest('[data-qa]')?.getAttribute('data-qa') || ''
        if (qa) place({ qa, part: part?.getAttribute('data-part') === 'q' ? 'q' : 'a', start: 0, end: 0, full: '', mark: Number(hl.getAttribute('data-m') || 0) }, hl.getBoundingClientRect())
        return
      }
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || !sel.rangeCount) { setBar(null); return }
      const range = sel.getRangeAt(0)
      const part = partOf(range.startContainer)
      if (!part || part !== partOf(range.endContainer) || !sel.toString().trim()) { setBar(null); return }
      const qa = part.closest('[data-qa]')?.getAttribute('data-qa') || ''
      if (!qa) return
      place({
        qa, part: part.getAttribute('data-part') === 'q' ? 'q' : 'a',
        start: absOffset(part, range.startContainer, range.startOffset),
        end: absOffset(part, range.endContainer, range.endOffset),
        full: fullOf(part),
      }, range.getBoundingClientRect())
    }
    root.addEventListener('mouseup', onUp)
    root.addEventListener('touchend', onUp)
    document.addEventListener('keyup', onUp)
    return () => { root.removeEventListener('mouseup', onUp); root.removeEventListener('touchend', onUp); document.removeEventListener('keyup', onUp) }
  }, [topic, page, stream])

  useLayoutEffect(() => {
    const rail = railRef.current
    const main = mainRef.current
    if (!rail || !main) return
    const place = () => {
      const nodes = [...rail.querySelectorAll<HTMLElement>('.vibe-card')]
      if (!nodes.length || getComputedStyle(nodes[0]).position !== 'absolute') return
      const base = rail.getBoundingClientRect().top - rail.scrollTop
      let bottom = 0
      for (const c of nodes) {
        const anchor = main.querySelector('.vibe-cm[data-t="' + CSS.escape(c.dataset.t || '') + '"]')
          ?? main.querySelector('#vibe-qa-' + CSS.escape(c.dataset.qa || ''))
        const top = Math.max(bottom, (anchor?.getBoundingClientRect().top ?? base) - base - 8)
        c.style.top = Math.round(top) + 'px'
        bottom = top + c.offsetHeight + 10
      }
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(main)
    rail.querySelectorAll('.vibe-card').forEach(node => observer.observe(node))
    main.addEventListener('vibe-painted', place)
    main.addEventListener('scroll', place)
    return () => {
      observer.disconnect()
      main.removeEventListener('vibe-painted', place)
      main.removeEventListener('scroll', place)
    }
  }, [topic, page, active, stream, draft, retells])

  async function patch(qa: VibeQA, body: Parameters<typeof vibe.patch>[2]) {
    const signal = lifetime.current?.signal
    try { replaceQa((await vibe.patch(topicId, qa.id, body, signal)).qa) } catch (e) { if (!signal?.aborted) toast(vibeFailure(e)) }
  }
  async function paint(thread: string, color: string | null) {
    const head = topic && headOf(topic.qas, thread)
    if (!head) return
    setColorFor(null)
    await patch(head, { color })
  }
  async function onBar(act: 'note' | 'mark' | 'unmark') {
    const info = bar
    setBar(null)
    window.getSelection()?.removeAllRanges()
    if (!info || !topic) return
    const qa = topic.qas.find(item => item.id === info.qa)
    if (!qa) return
    if (act === 'unmark') {
      const key = info.part === 'q' ? 'qmarks' : 'marks'
      const next = (qa[key] ?? []).filter((_, i) => i !== info.mark)
      await patch(qa, { [key]: next })
      return
    }
    const [a, b] = trimRange(info.full, info.start, info.end)
    if (b <= a) return
    if (act === 'note') {
      const t = tid('th')
      setDraft({ t, anchor: { qa: qa.id, start: a, end: b, text: info.full.slice(a, b) } })
      setActive(t)
      return
    }
    const key = info.part === 'q' ? 'qmarks' : 'marks'
    const next = mergeMarks(qa[key], info.full, a, b)
    await patch(qa, { [key]: next })
  }

  if (!topic && !err) return <div className="vibe-scope vibe-app"><p className="vibe-hint">正在打开学习主题…</p></div>
  if (!topic) return <div className="vibe-scope vibe-app"><p className="vibe-hint">{err}</p><button type="button" onClick={onHome}>返回首页</button></div>

  const qas = pageQAs(topic.qas, page)
  const head = headOf(topic.qas, page)
  const notes = pageNotes(topic.qas, page)
  const shown = draft?.anchor && qas.some(q => q.id === draft.anchor?.qa) && !notes.some(n => n.thread === draft.t)
    ? notes.concat([{ thread: draft.t, anchor: draft.anchor, qa: draft.anchor.qa }]) : notes
  const anchorsFor = (qaId: string): ProseAnchor[] => shown.filter(n => n.qa === qaId).map(n => ({ ...n.anchor, t: n.thread, color: headOf(topic.qas, n.thread)?.color }))
  const pending = stream && <div className="vibe-pending">
    <p className="vibe-q">{stream.question}</p>
    <LatticeLoader label={stream.status || '思考中'} status="working" pattern="orbit" grid={3} cellSize={5} fontSize={13} shape="round" showTimer />
    <VibeStreamBlocks blocks={liveBlocks(stream.raw)} stepAt={stepMap(steps.stepAt, 'pending')} onStep={(i, n) => steps.set('pending:' + i, n)} />
  </div>
  const recall = Boolean(head?.retell)
  const blind = Boolean(draft?.retell && draft.t === page && !recall)
  const sourceId = head?.retell?.qa || (blind ? draft?.retell?.qa : undefined)
  const source = sourceId ? topic.qas.find(q => q.id === sourceId) : undefined

  return <div className="vibe-scope vibe-app">
    <header className="vibe-top">
      <button type="button" onClick={onHome}>主页</button>
      <button type="button" onClick={back}>返回</button>
      <nav className="vibe-crumbs" aria-label="在哪一页">
        <button type="button" onClick={() => go('')}>{topic.title}</button>
        {pathTo(topic.qas, page).map(t => <span key={t}><i>/</i><button type="button" onClick={() => go(t)}>{pageLabel(topic.qas, t, topic.title)}</button></span>)}
      </nav>
      <button type="button" onClick={() => { setRetells(v => !v); setMapOn(false) }}>复述</button>
      <button type="button" onClick={() => { setBar(null); setColorFor(null); setMapOn(true); setRetells(false) }}>地图</button>
      <button type="button" disabled={!qas.length} onClick={() => {
        const signal = lifetime.current?.signal
        void vibe.saveNote(topicId, page, signal).then(saved => {
          if (!signal?.aborted) { bump(); toast('已存为笔记「' + saved.title + '」') }
        }, e => { if (!signal?.aborted) toast(vibeFailure(e)) })
      }}>存为笔记</button>
    </header>
    <div className="vibe-body">
      <nav className="vibe-toc" aria-label="目录">
        <button type="button" aria-current={page === '' && !retells ? 'page' : undefined} onClick={() => go('')}>{topic.title}</button>
        <Toc qas={topic.qas} thread="" page={page} onGo={go} />
        {retellThreads(topic.qas).length > 0 && <button type="button" onClick={() => setRetells(true)}>复述合集</button>}
      </nav>
      <main ref={mainRef} className="vibe-main">
        <nav className="vibe-trail" aria-label="这一页是怎么来的"><p>这一页是怎么来的</p>
          <button type="button" onClick={() => go('')}>{topic.title}</button>
          {pathTo(topic.qas, page).map(t => <button key={t} type="button" onClick={() => go(t)}>{pageLabel(topic.qas, t, topic.title)}</button>)}
        </nav>
        {error && <p className="vibe-hint" role="alert">{error}</p>}
        {topic.scope && page === '' && <p className="vibe-scope-line">{topic.scope}</p>}
        {retells ? <section className="vibe-retells"><h2>复述</h2>
          {retellThreads(topic.qas).length === 0 && <p className="vibe-hint">还没有复述。点回答旁的图标，用自己的话讲一遍。</p>}
          <div className="vibe-cards">{retellThreads(topic.qas).map(t => {
            const item = headOf(topic.qas, t)
            const from = topic.qas.find(q => q.id === item?.retell?.qa)
            return <button key={t} type="button" className="vibe-topic" data-tag={isTag(item?.color) ? item?.color : undefined} onClick={() => go(t)}>
              <b>{from?.q || '复述'}</b><span>{pageQAs(topic.qas, t)[0]?.q || '还没开始讲'}</span>
            </button>
          })}</div>
        </section> : <>
          {recall || blind ? <div className="vibe-recall-head">
            <p>先不看原文，用自己的话讲讲这个模型。</p>
            {recall && source && <button type="button" onClick={() => setReveal(v => !v)}>{reveal ? '先自己讲' : '对照原文'}</button>}
            {recall && !source && <span>原回答找不到了</span>}
            {source && <button type="button" onClick={() => { const host = topic.qas.find(q => q.id === source.id); go(host?.thread || '', source.id) }}>看原回答</button>}
          </div> : null}
          {reveal && source && <VibeAnswer blocks={source.blocks} />}
          {qas.map(qa => <article key={qa.id} className="vibe-qa" data-qa={qa.id} id={'vibe-qa-' + qa.id}>
            <div className="vibe-q" data-part="q"><VibeProse text={qa.q} plain part="q" marks={qa.qmarks ?? []} /></div>
            <div className="vibe-a" data-part="a">
              <div className="vibe-answer-actions"><button type="button" className="vibe-retell" aria-label="用自己的话复述" onClick={() => {
                const found = retellThreads(topic.qas).find(t => headOf(topic.qas, t)?.retell?.qa === qa.id)
                if (found) go(found)
                else { const t = tid('rt'); setDraft({ t, retell: { qa: qa.id } }); go(t) }
              }}>复述</button>
              {isTag(qa.color) || head?.id === qa.id ? <button type="button" className="vibe-dot" data-tag={isTag((head?.id === qa.id ? head.color : qa.color) || null) ? (head?.id === qa.id ? head?.color : qa.color) || 'slate' : 'slate'} aria-label="给这一页标颜色"
                onClick={e => { const r = e.currentTarget.getBoundingClientRect(); setColorFor({ thread: qa.thread || page, top: Math.max(8, Math.min(innerHeight - 254, r.bottom + 6)), left: Math.max(8, Math.min(innerWidth - 310, r.right - 290)) }) }} /> : null}</div>
              <VibeAnswer blocks={qa.blocks} marks={qa.marks ?? []} anchors={anchorsFor(qa.id)} active={active} recall={Boolean(qa.retell) || recall}
                stepAt={stepMap(steps.stepAt, qa.id)} onStep={(i, n) => steps.set(qa.id + ':' + i, n)}
                onKeep={i => void patch(qa, { keep_block: { index: i, kept: !(qa.blocks[i] as { kept?: string }).kept } })} />
              {qa.interrupted && <p className="vibe-hint">这段回答中断了。</p>}
              {qa.citations?.length > 0 && <div className="vibe-cites">{qa.citations.map(c => <button key={c.index} type="button" onClick={() => openCite(c, toast)}>{c.index}. {c.title}</button>)}</div>}
            </div>
          </article>)}
          {page === '' && topic.starters.length > 0 && !stream && <div className="vibe-starters">{topic.starters.map(q => <button key={q} type="button" className="vibe-pill" onClick={() => ask(q)}>{q}</button>)}</div>}
          {stream?.thread === page && pending}
        </>}
      </main>
      <aside ref={railRef} className="vibe-rail" aria-label="备注">
        {shown.map(card => {
          const list = pageQAs(topic.qas, card.thread)
          const kids = nestedThreads(topic.qas, card.thread)
          return <section key={card.thread} className={'vibe-card' + (active === card.thread ? ' on' : '')} data-t={card.thread} data-qa={card.qa} data-tag={isTag(headOf(topic.qas, card.thread)?.color) ? headOf(topic.qas, card.thread)?.color ?? undefined : undefined} onClick={e => {
            setActive(card.thread)
            if (list.length && !(e.target as Element).closest('button,textarea')) go(card.thread)
          }}>
            <p className="vibe-quote">{card.anchor.text}</p>
            {list.map(item => <div key={item.id}><b>{item.q}</b><VibeStreamBlocks blocks={item.blocks} stepAt={stepMap(steps.stepAt, item.id)} onStep={(i, n) => steps.set(item.id + ':' + i, n)} /></div>)}
            {stream?.thread === card.thread && pending}
            <textarea value={cards[card.thread] ?? ''} placeholder="针对这段接着问" aria-label="针对这段接着问" onChange={e => setCards(s => ({ ...s, [card.thread]: e.target.value }))} />
            <div className="vibe-card-actions">
              {list.length > 0 && <button type="button" onClick={() => go(card.thread)}>展开</button>}
              <button type="button" disabled={!!stream || !cards[card.thread]?.trim()} onClick={() => ask(cards[card.thread] ?? '', { thread: card.thread, card: true, anchor: list.length ? null : card.anchor })}>追问</button>
              <button type="button" className={armed === card.thread ? 'arm' : ''} onClick={() => {
                if (armed !== card.thread) { setArmed(card.thread); return }
                if (!list.length) { setDraft(null); setArmed(null); return }
                const signal = lifetime.current?.signal
                void vibe.removeThread(topicId, card.thread, signal).then(res => {
                  const gone = new Set(res.deleted_ids)
                  setTopic(prev => prev && { ...prev, qas: prev.qas.filter(q => !gone.has(q.id)) })
                  if (page === card.thread || kids.includes(page)) go('')
                  setArmed(null)
                }, e => { if (!signal?.aborted) toast(vibeFailure(e)) })
              }}>{armed === card.thread ? (kids.length ? '连下面 ' + kids.length + ' 条一起删' : '确定删除') : '删除'}</button>
            </div>
          </section>
        })}
      </aside>
    </div>
    <div className="vibe-compose">
      <PromptBar inputRef={box} className="vibe-prompt" value={input} placeholder={recall || blind ? '用自己的话讲讲这个模型' : '想到什么就问'}
        onValueChange={setInput} scope={scope} onScopeChange={onScopeChange} sources={sources} commands={commands}
        models={models} model={model} onModelChange={onModelChange} efforts={efforts} effort={effort} onEffortChange={onEffortChange}
        busy={!!stream} onStop={() => stopVibeAsk(userId, topicId)} onSend={() => ask(input, { thread: page, retell: draft?.t === page && qas.length === 0 ? draft.retell : null })}
        agentPanel={<PromptAgentSources state={agentSources} onChange={onAgentSourcesChange} onError={toast} variant="vibe" />} />
    </div>
    {mapOn && <VibeMap qas={topic.qas} page={page} title={topic.title} onClose={() => setMapOn(false)} onJump={go} onColor={(thread, color) => void paint(thread, color)} />}
    {bar && <div className="vibe-sel" role="toolbar" aria-label="选中的这段" style={{ top: bar.top, left: bar.left }} onMouseDown={e => e.preventDefault()}>
      {bar.part === 'a' && bar.mark == null && <button type="button" onClick={() => void onBar('note')}>追问</button>}
      {bar.mark == null ? <button type="button" onClick={() => void onBar('mark')}>标记</button> : <button type="button" onClick={() => void onBar('unmark')}>取消标记</button>}
    </div>}
    {colorFor && <div className="vibe-pop" role="menu" aria-label="给这一页标颜色" style={{ top: colorFor.top, left: colorFor.left }}>
      {TAG_COLORS.map(c => <button key={c} type="button" data-tag={c} aria-label={TAG_LABELS[c as TagColor]} onClick={() => void paint(colorFor.thread, c)} />)}
      <button type="button" onClick={() => void paint(colorFor.thread, null)}>不标</button>
    </div>}
  </div>
}

function stepMap(memory: Record<string, number>, qa: string) {
  const out: Record<number, number> = {}
  for (const [key, value] of Object.entries(memory)) {
    if (key.startsWith(qa + ':')) out[Number(key.slice(qa.length + 1))] = value
  }
  return out
}

function Toc({ qas, thread, page, onGo }: { qas: VibeQA[]; thread: string; page: string; onGo: (thread: string) => void }) {
  const notes = pageNotes(qas, thread)
  if (!notes.length) return null
  return <ul>{notes.map(n => <li key={n.thread}>
    <button type="button" aria-current={page === n.thread ? 'page' : undefined} onClick={() => onGo(n.thread)}>{pageLabel(qas, n.thread, '')}</button>
    <Toc qas={qas} thread={n.thread} page={page} onGo={onGo} />
  </li>)}</ul>
}

function openCite(c: VibeCitation, toast: (msg: string) => void) {
  const t = c.target
  if ('doc_id' in t) navigate('learn', { doc: t.doc_id, offset: t.offset })
  else if ('annotation_id' in t) void openLocator(t.annotation_id).catch(() => toast('无法打开这条摘录'))
  else navigate('learn', { source: t.source_id, node: t.node_id, t: t.start_sec ?? undefined })
}
