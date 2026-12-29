import { useEffect, useRef, useState } from 'react'
import { RefreshCw, Sparkles } from 'lucide-react'
import { vibe, type VibeMentalModel, type VibeSuggestions, type VibeTopicSummary } from '../../api/v3_vibe'
import { ApiError } from '../../api'
import { navigate } from '../../lib/hooks'
import { BrandLoader } from '../../components/BrandLoader'
import { useApp } from '../../state/app'
import { sanitizeSvg } from './sanitizeSvg'
import '../../styles/vibe.css'

export function VibeHomePanels({ userId, onAsk, onOpen }: {
  userId: string
  onAsk: (question: string) => void
  onOpen: (topicId: string, page?: string, qa?: string) => void
}) {
  const { version } = useApp()
  const [topics, setTopics] = useState<VibeTopicSummary[]>([])
  const [models, setModels] = useState<VibeMentalModel[]>([])
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [armed, setArmed] = useState<string | null>(null)
  const [suggestions, setSuggestions] = useState<VibeSuggestions>()
  const [sugState, setSugState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [sugReload, setSugReload] = useState(0)
  const [restartTick, setRestartTick] = useState(0)
  const forceRefresh = useRef(false)
  const sugCtrl = useRef<AbortController | null>(null)

  useEffect(() => {
    const ctrl = new AbortController()
    setTopics([])
    setModels([])
    setSuggestions(undefined)
    setSugState('loading')
    setArmed(null)
    setState('loading')
    vibe.list(ctrl.signal).then(
      data => { if (!ctrl.signal.aborted) { setTopics(data.topics); setModels(data.models); setState('ready') } },
      (e: unknown) => { if (!ctrl.signal.aborted) setState(e instanceof ApiError && e.status === 404 ? 'ready' : 'error') },
    )
    return () => ctrl.abort()
  }, [userId])

  useEffect(() => {
    const restart = () => setRestartTick(tick => tick + 1)
    window.addEventListener('attention:desktop-restarted', restart)
    return () => window.removeEventListener('attention:desktop-restarted', restart)
  }, [])

  useEffect(() => {
    const ctrl = new AbortController()
    sugCtrl.current?.abort()
    sugCtrl.current = ctrl
    const refresh = forceRefresh.current
    forceRefresh.current = false
    setSugState('loading')
    vibe.suggestions(refresh, ctrl.signal).then(
      data => {
        if (ctrl.signal.aborted) return
        setSuggestions(data)
        setSugState('ready')
      },
      () => {
        if (!ctrl.signal.aborted) setSugState('error')
      },
    )
    return () => {
      ctrl.abort()
      if (sugCtrl.current === ctrl) sugCtrl.current = null
    }
  }, [userId, version, sugReload, restartTick])

  function refreshSuggestions() {
    forceRefresh.current = true
    setSugReload(tick => tick + 1)
  }

  useEffect(() => {
    if (!armed) return
    const timer = window.setTimeout(() => setArmed(null), 4000)
    const down = (e: PointerEvent) => {
      if (!(e.target as Element).closest?.('[data-del]')) setArmed(null)
    }
    document.addEventListener('pointerdown', down)
    return () => { window.clearTimeout(timer); document.removeEventListener('pointerdown', down) }
  }, [armed])

  async function remove(id: string) {
    if (armed !== id) { setArmed(id); return }
    setArmed(null)
    try {
      await vibe.remove(id)
      setTopics(list => list.filter(t => t.id !== id))
      setModels(list => list.filter(m => m.topic_id !== id))
    } catch { setState('error') }
  }

  const items = suggestions?.items ?? []
  const emptyLibrary = suggestions?.empty_library === true
  return <div className="vibe-scope vibe-home">
    {state === 'loading' && <div className="vibe-hint"><BrandLoader variant="panel" label="正在读取学习记录…" /></div>}
    {state === 'error' && <p className="vibe-hint">学习记录暂时读不到，仍可以从一个问题开始。</p>}
    {state !== 'loading' && topics.length === 0 && emptyLibrary && (
      <div className="vibe-suggest-empty" role="status">
        <Sparkles size={15} strokeWidth={1.8} aria-hidden />
        <span>导入资料或写下第一篇笔记后，这里会结合你的内容生成专属 AI 学习提示</span>
        <button type="button" className="vibe-suggest-go" onClick={() => navigate('learn')}>去工作台导入资料</button>
      </div>
    )}
    {items.length > 0 && (
      <section className="vibe-suggestions" aria-label="按你的资料生成的 AI 学习提示">
        <div className="vibe-suggestions-head">
          <span><Sparkles size={13} strokeWidth={1.8} aria-hidden /> 根据你的笔记与资料生成</span>
          <button type="button" className="vibe-refresh" onClick={refreshSuggestions} disabled={sugState === 'loading'}
            aria-label="换一批学习提示" title="换一批">
            <RefreshCw size={12} strokeWidth={1.8} aria-hidden /> 换一批
          </button>
        </div>
        <div className="vibe-starters">
          {items.map(q => <button key={q} type="button" className="vibe-pill" onClick={() => onAsk(q)}>{q}</button>)}
        </div>
      </section>
    )}
    {sugState === 'error' && items.length === 0 && topics.length === 0 && !emptyLibrary && (
      <p className="vibe-hint">学习提示暂时不可用。
        <button type="button" className="vibe-refresh" onClick={refreshSuggestions}>重试</button>
      </p>
    )}
    {topics.length > 0 && <section aria-label="我的学习">
      <h2>我的学习</h2>
      <div className="vibe-cards">
        {topics.map(t => <article key={t.id} className="vibe-topic">
          <button type="button" className="vibe-topic-open" onClick={() => onOpen(t.id)}>
            <b>{t.title}</b>
            <span>{t.last || t.scope || '还没有问题'}</span>
            <small>{t.count} 个问题{t.preparing ? ' · 准备中' : ''}</small>
          </button>
          <button type="button" data-del={t.id} className={armed === t.id ? 'vibe-del arm' : 'vibe-del'} aria-label={armed === t.id ? '确定删除' : '删除 ' + t.title}
            onClick={() => void remove(t.id)}>{armed === t.id ? '确定删除' : '删除'}</button>
        </article>)}
      </div>
    </section>}
    {models.length > 0 && <section aria-label="思维模型">
      <h2>思维模型</h2>
      <div className="vibe-gallery">
        {models.map((m, i) => <button key={m.topic_id + m.qa_id + m.block_index} type="button" className="vibe-model" onClick={() => onOpen(m.topic_id, m.thread, m.qa_id)}>
          <span className="vibe-model-svg" dangerouslySetInnerHTML={{ __html: sanitizeSvg(m.svg, 'home' + i) }} />
          <b>{m.title || m.topic_title}</b>
          <small>{m.topic_title}</small>
        </button>)}
      </div>
    </section>}
  </div>
}
