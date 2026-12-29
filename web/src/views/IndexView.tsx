import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Library, RotateCw, SearchX, Sparkles } from 'lucide-react'
import { ApiError, docs } from '../api'
import { agentApi, type AgentDone } from '../api/v3_agent'
import { ai, type Answer, type Citation } from '../api/v3_ai'
import type { OutboundPreview } from '../api/v14'
import { vibe } from '../api/v3_vibe'
import type { SearchChannel, SearchHitV3 } from '../api/v3types'
import { PromptBar } from '../components/PromptBar'
import { PromptAgentSources } from '../components/PromptAgentSources'
import { BrandLoader } from '../components/BrandLoader'
import { Banner, Button, Empty, Segmented } from '../components/ui'
import { ThemeToggle } from '../components/Shell'
import { cx } from '../lib/format'
import { navigate, useAsync } from '../lib/hooks'
import { recordOutbound } from '../lib/outboundAudit'
import { notifyMembershipError, openMembershipModal } from '../lib/paywall'
import { usePluginEnabled, useSettingValue } from '../lib/settingsFlags'
import { useShortcut } from '../lib/shortcuts'
import { useApp } from '../state/app'
import { OFFLINE_AI_MESSAGE } from '../state/desktopAuth'
import { CHANNELS, HitCard, SearchAnswer, localAnswer, type Filter, type Generation } from './IndexAnswer'
import { agentRequestFields, agentSourcesIssue, initialAgentSources } from './indexAgent'
import { buildPreviewRequest, type PreviewRequest } from './indexPreview'
import '../styles/index-view.css'
import '../styles/index-ai.css'

const VibeWorkspace = lazy(() => import('./vibe/VibeWorkspace').then(m => ({ default: m.VibeWorkspace })))
const VibeHomePanels = lazy(() => import('./vibe/VibeHomePanels').then(m => ({ default: m.VibeHomePanels })))
const OutboundPreviewDialog = lazy(() => import('../components/OutboundPreviewDialog'))

const SCOPES = [
  { key: 'all', name: '全部内容', icon: <Library size={16} /> },
  ...CHANNELS.map(({ value, label, icon: Icon }) => ({ key: value, name: '仅' + label, icon: <Icon size={16} /> })),
]
const COMMANDS = [
  { key: 'summary', name: '/总结', description: '汇总核心要点并标注出处' },
  { key: 'mistakes', name: '/易错点', description: '提炼高频易错点与概念辨析' },
  { key: 'compare', name: '/对比', description: '对比不同笔记和资料中的异同' },
  { key: 'quiz', name: '/出题', description: '基于命中的资料出 3 道自测题' },
]
const EFFORTS = ['快速', '标准', '深入', '极致']
const CONFIGURE_MODEL = '__configure_relay__'
const guidance = ['请简要概括。', '', '请分点说明并给出依据。', '请深入分析，交叉核对来源，指出分歧和局限。']

type Recognition = new () => {
  lang: string
  start(): void
  abort(): void
  onresult: (event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void
  onerror: () => void
  onend: () => void
}

function useDictation() {
  const { toast } = useApp()
  const browser = window as Window & { SpeechRecognition?: Recognition; webkitSpeechRecognition?: Recognition }
  const Recognizer = browser.SpeechRecognition ?? browser.webkitSpeechRecognition
  if (!Recognizer) return undefined
  return (signal: AbortSignal) => new Promise<string>(resolve => {
    let recognition: InstanceType<typeof Recognizer>
    try { recognition = new Recognizer() } catch {
      toast('无法启动语音识别，请改用键盘输入。')
      resolve('')
      return
    }
    recognition.lang = 'zh-CN'
    const cancel = () => {
      recognition.abort()
      resolve('')
    }
    signal.addEventListener('abort', cancel, { once: true })
    recognition.onresult = event => resolve(event.results[0][0].transcript)
    recognition.onend = () => {
      signal.removeEventListener('abort', cancel)
      resolve('')
    }
    recognition.onerror = () => {
      if (!signal.aborted) toast('口述失败，请检查麦克风权限或改用键盘输入。')
      recognition.onend()
    }
    try { recognition.start() } catch { recognition.onerror() }
  })
}

function failure(e: unknown) {
  if (e instanceof ApiError && (e.status === 402 || e.code === 'membership_required')) return '此功能需要会员权益，请升级后继续使用。'
  if (e instanceof ApiError && e.isQuota) return '今日 AI 额度已达上限，仍可查看下方检索结果。'
  if (e instanceof ApiError && e.status === 401) return '登录已过期，请重新登录。'
  if (e instanceof ApiError && e.status === 422) return '请缩短问题后重试。'
  return '暂时无法生成回答，请稍后重试。'
}

async function searchLibrary(query: string, filter: Filter) {
  // The server ranks each scope separately. Filtering only the top 40 global hits can lose scoped matches.
  const [all, scoped] = await Promise.all([
    docs.search(query, 'all', 40), filter === 'all' ? undefined : docs.search(query, filter, 40),
  ])
  return { all, hits: scoped ?? all }
}

export function IndexView({ params }: { params: URLSearchParams }) {
  const { sources, version, me, authUser, toast, aiRequiresMembership, offline } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  const vibeEnabled = usePluginEnabled(userId, 'vibe')
  const defaultModel = useSettingValue(userId, 'agentModel', '')
  const ttsEnabled = useSettingValue(userId, 'ttsEnabled', true)
  const topicId = vibeEnabled ? (params.get('topic') ?? '') : ''
  const [input, setInput] = useState(params.get('q') ?? '')
  const [query, setQuery] = useState(params.get('q') ?? '')
  const [filter, setFilter] = useState<Filter>('all')
  const box = useRef<HTMLTextAreaElement>(null)
  const [effort, setEffort] = useState(1)
  const [picked, setPicked] = useState<string | null>(null)
  const [generation, setGeneration] = useState<Generation>({})
  const [agentSources, setAgentSources] = useState(initialAgentSources)
  const [preview, setPreview] = useState<PreviewRequest | null>(null)
  const previewReq = useRef<PreviewRequest | null>(null)
  const lastOutbound = useRef<OutboundPreview | null>(null)
  const run = useRef<AbortController | null>(null)
  const openCtl = useRef<AbortController | null>(null)
  const pending = useRef<{ topic: string; user: string; question: string; model: string; scope: Filter; effort: number } | null>(null)
  const seenUser = useRef<string | null>(null)
  const [opening, setOpening] = useState(false)
  const [capTick, setCapTick] = useState(0)
  const dictate = useDictation()

  function reset() {
    run.current?.abort()
    run.current = null
    setGeneration({})
    setPreview(null)
    previewReq.current = null
    lastOutbound.current = null
  }
  useEffect(() => () => { run.current?.abort(); openCtl.current?.abort() }, [])
  useEffect(() => {
    const t = window.setTimeout(() => setQuery(input.trim()), 280)
    return () => window.clearTimeout(t)
  }, [input])

  useEffect(() => {
    if (topicId) return
    window.history.replaceState(null, '', `#/index${query ? `?q=${encodeURIComponent(query)}` : ''}`)
  }, [query, topicId])

  useShortcut((key) => {
    if (topicId || key !== '/') return false
    box.current?.focus()
    return true
  })

  useEffect(() => {
    const refresh = () => setCapTick(tick => tick + 1)
    window.addEventListener('attention:desktop-restarted', refresh)
    return () => window.removeEventListener('attention:desktop-restarted', refresh)
  }, [])
  const capabilities = useAsync(ai.capabilities, [capTick, userId])
  const cloud = capabilities.data?.configured
  const listed = capabilities.data?.chat_models?.filter(item => item.id) ?? []
  const cloudModels = (listed.length ? listed : capabilities.data?.chat_model ? [{ id: capabilities.data.chat_model, tag: '云端' }] : [])
    .map(item => ({ key: item.id, name: item.id, tag: item.tag || '云端' }))
  const configureRelay = {
    key: CONFIGURE_MODEL,
    name: '连接 AI 中转服务',
    tag: '解锁云端模型',
    description: window.attentionDesktop
      ? '填写 Mac mini 中转地址与口令，启用 8 款百炼模型'
      : '服务端配置百炼密钥后可切换多款云端模型',
  }
  const models = [
    ...(cloud ? cloudModels : []),
    { key: 'local', name: '本地提炼', tag: cloud ? '零额度' : '本地' },
    ...(!cloud ? [configureRelay] : []),
  ]
  const cloudKey = cloudModels.map(item => item.key).join(',')
  useEffect(() => {
    if (!cloud) {
      setPicked(prev => (prev && prev !== 'local' && prev !== CONFIGURE_MODEL ? null : prev))
      return
    }
    const first = cloudModels[0]?.key
    if (!first) return
    const available = new Set(cloudKey.split(','))
    const preferred = defaultModel && available.has(defaultModel) ? defaultModel : first
    setPicked(prev => (!prev || prev === 'local' || prev === CONFIGURE_MODEL || !available.has(prev) ? preferred : prev))
  }, [cloud, cloudKey, userId, defaultModel])
  const active = picked && picked !== CONFIGURE_MODEL && models.some(item => item.key === picked)
    ? picked : (cloud && cloudModels[0] ? cloudModels[0].key : 'local')
  const localMode = active === 'local'
  const [results, setResults] = useState<{
    all: SearchHitV3[]; hits: SearchHitV3[]; loading?: boolean; error?: unknown
  }>({ all: [], hits: [] })
  const lookup = useRef<{ q: string; filter: Filter; version: number; promise: ReturnType<typeof searchLibrary> } | null>(null)
  const search = useCallback((q: string, refresh = false) => {
    const current = lookup.current
    if (!refresh && current?.q === q && current.filter === filter && current.version === version) return current.promise
    const promise = searchLibrary(q, filter)
    lookup.current = { q, filter, version, promise }
    setResults(prev => ({ ...prev, loading: true, error: undefined }))
    promise.then(
      data => { if (lookup.current?.promise === promise) setResults(data) },
      error => { if (lookup.current?.promise === promise) setResults({ all: [], hits: [], error }) },
    )
    return promise
  }, [filter, version])

  useEffect(() => {
    if (query && !topicId) search(query)
    else {
      lookup.current = null
      setResults({ all: [], hits: [] })
    }
  }, [query, search, topicId])
  useLayoutEffect(() => {
    const prev = seenUser.current
    seenUser.current = userId
    if (!prev || prev === userId) return
    run.current?.abort()
    openCtl.current?.abort()
    pending.current = null
    setInput('')
    setQuery('')
    setPicked(null)
    setGeneration({})
    setAgentSources(initialAgentSources())
    lookup.current = null
    setResults({ all: [], hits: [] })
    if (topicId) navigate('index')
  }, [userId, topicId])

  const { all, hits } = results
  const notes = useAsync(() => docs.paths(), [version], hits.some(h => h.channel === 'document'))
  const titles = useMemo(() => {
    const m = new Map(sources.map((s) => [s.id, s.title]))
    for (const n of notes.data ?? []) m.set(n.id, n.path.replace(/^\//, ''))
    return m
  }, [sources, notes.data])
  const counts = useMemo(() => {
    const c: Partial<Record<SearchChannel, number>> = {}
    for (const h of all) c[h.channel] = (c[h.channel] ?? 0) + 1
    if (filter !== 'all') c[filter] = hits.length
    return c
  }, [all, filter, hits])
  const searched = query.length > 0
  const terms = [query, ...query.split(/\s+/)].filter(Boolean)
  const shown = CHANNELS.filter((c) => counts[c.value] || filter === c.value)
  function changeFilter(next: Filter) {
    if (filter !== next) { reset(); setFilter(next) }
  }

  function outboundRecord(item: OutboundPreview, status: 'confirmed' | 'sent' | 'stale' | 'cancelled') {
    if (!userId) return
    recordOutbound({
      purpose: item.purpose || 'search_answer', service: item.service, chars: item.chars,
      images: item.images, speech_chars: item.speech_chars, context_hash: item.context_hash, status,
    }, userId)
  }

  function questionOf(text: string): string {
    const extra = guidance[effort]
    return extra && text.length + extra.length < 3000 ? text + '\n' + extra : text
  }

  /** V14-21: every cloud ask first previews the exact outbound selection (zero model call). */
  function startAsk() {
    const text = input.trim()
    if (!text || run.current) return
    if (offline) { toast(OFFLINE_AI_MESSAGE); return }
    if (aiRequiresMembership) { openMembershipModal({ feature: '全库 AI 综合回答' }); return }
    if (agentSources.mode !== 'library' || agentSources.webSearch) {
      const issue = agentSourcesIssue(agentSources, capabilities.data, active === 'local')
      if (issue) { toast(issue); return }
    }
    if (localMode || !capabilities.data?.configured) { void ask(); return }
    const req = buildPreviewRequest({
      question: questionOf(text), active, filter, agentSources, capabilities: capabilities.data,
    })
    previewReq.current = req
    setPreview(req)
  }

  async function ask(refresh = false, contextHash?: string, presetQuestion?: string) {
    const text = input.trim()
    if (!text || run.current) return
    if (offline) { toast(OFFLINE_AI_MESSAGE); return }
    if (aiRequiresMembership) { openMembershipModal({ feature: '全库 AI 综合回答' }); return }
    if (agentSources.mode !== 'library' || agentSources.webSearch) {
      const issue = agentSourcesIssue(agentSources, capabilities.data, active === 'local')
      if (issue) { toast(issue); return }
    }
    const request = run.current = new AbortController()
    const start = performance.now()
    const elapsed = () => (performance.now() - start) / 1000
    setGeneration({ pending: true, status: '思考中', draft: '' })
    setQuery(text)
    try {
      const question = presetQuestion ?? questionOf(text)
      const matches = search(text, refresh || Boolean(results.error))
      if (!cloud) setPicked('local')
      if (active === 'local') {
        const result = localAnswer((await matches).hits, text, effort)
        if (!request.signal.aborted) setGeneration({ result, elapsed: elapsed() })
        return
      }
      const fields = agentRequestFields(agentSources)
      const canFallback = agentSources.mode === 'library' && !agentSources.webSearch
      const fallback = async () => {
        const result = await ai.ask(question, filter, {
          signal: request.signal, model: active, ...(contextHash ? { context_hash: contextHash } : {}),
        })
        if (!request.signal.aborted) {
          setGeneration({ result, elapsed: elapsed(), coverage: result.coverage })
          if (lastOutbound.current) { outboundRecord(lastOutbound.current, 'sent'); lastOutbound.current = null }
        }
      }
      const direct = canFallback && (capabilities.data?.ai_mode === 'custom' || capabilities.data?.agent_available !== true)
      if (direct) { await fallback(); return }
      let done: AgentDone | null = null
      let actualModel: string | undefined
      let streamError: { detail?: string; status?: number } | null = null
      const localRunId = 'run_' + Math.random().toString(36).slice(2) + Date.now().toString(36)
      try {
        await agentApi.askStream({
          question, ...fields, scope: filter, effort, model: active,
          ...(contextHash ? { context_hash: contextHash } : {}),
        }, {
          onMeta: meta => {
            actualModel = meta.model
            if (!request.signal.aborted) setGeneration(g => (g.pending
              ? { ...g, runId: meta.run_id ?? localRunId, streamCitations: (meta.citations ?? []) as Citation[] }
              : g))
          },
          onStatus: status => {
            if (!request.signal.aborted) setGeneration(g => (g.pending ? { ...g, status: status || g.status } : g))
          },
          onDelta: chunk => {
            if (!request.signal.aborted) setGeneration(g => (g.pending ? { ...g, draft: (g.draft ?? '') + chunk } : g))
          },
          onDone: payload => { done = payload },
          onError: payload => { streamError = payload },
        }, request.signal)
      } catch (e) {
        if (request.signal.aborted) return
        if (canFallback && e instanceof ApiError && e.status === 503) {
          await fallback()
          return
        }
        throw e
      }
      if (request.signal.aborted) return
      const failed = streamError as { detail?: string; status?: number } | null
      const payloadDone = done as AgentDone | null
      if (failed || !payloadDone) {
        const code = failed?.status
        const detail = failed?.detail ?? 'interrupted'
        if (canFallback && (code === 503 || detail === 'agent_unavailable')) {
          await fallback()
          return
        }
        if (code === 402 || detail === 'membership_required') {
          notifyMembershipError(402, { detail: 'membership_required' }, '全库 AI 综合回答')
          setGeneration({ error: '此功能需要会员权益，请升级后继续使用。', elapsed: elapsed() })
        } else if (code === 401 || detail === 'unauthorized') {
          setGeneration({ error: '登录已过期，请重新登录。', elapsed: elapsed() })
        } else if (code === 429 || detail === 'ai_quota') {
          setGeneration({ error: '今日 AI 次数已用完，仍可查看下方检索结果。', elapsed: elapsed() })
        } else {
          setGeneration({ error: '暂时无法生成回答，请稍后重试。', elapsed: elapsed() })
        }
        return
      }
      const result: Answer = {
        answer: payloadDone.answer,
        mode: 'model',
        provider: 'bailian',
        model: payloadDone.model ?? actualModel,
        citations: (payloadDone.citations ?? []) as Citation[],
        hits: payloadDone.hits ?? [],
        ...(payloadDone.support ? { support: payloadDone.support } : {}),
      }
      setGeneration({
        result, elapsed: elapsed(), coverage: payloadDone.coverage, runId: payloadDone.run_id ?? localRunId,
      })
      if (lastOutbound.current) { outboundRecord(lastOutbound.current, 'sent'); lastOutbound.current = null }
    } catch (e) {
      if (request.signal.aborted) return
      if (e instanceof ApiError && e.status === 409 && e.code === 'outbound_preview_stale') {
        // Material/rev/target changed between preview and execution: force a fresh confirmation.
        if (lastOutbound.current) outboundRecord(lastOutbound.current, 'stale')
        lastOutbound.current = null
        setGeneration({})
        const base = previewReq.current
        setPreview({
          ...(base ?? { purpose: 'search_answer', scope: filter }),
          question: presetQuestion ?? base?.question ?? questionOf(text),
          notice: '外发材料、版本或目标服务已变化（409 outbound_preview_stale），请重新确认。',
        })
        return
      }
      if (!request.signal.aborted) setGeneration({ error: failure(e), elapsed: elapsed() })
    } finally {
      if (run.current === request) run.current = null
    }
  }

  function confirmPreview(hash: string, item: OutboundPreview) {
    const req = preview ?? previewReq.current
    if (req) previewReq.current = req
    lastOutbound.current = item
    outboundRecord(item, 'confirmed')
    const question = req?.question ?? questionOf(input.trim())
    setPreview(null)
    void ask(false, hash, question)
  }

  function cancelPreview() {
    if (lastOutbound.current) outboundRecord(lastOutbound.current, 'cancelled')
    lastOutbound.current = null
    setPreview(null)
  }

  function configureRelaySettings() {
    if (window.attentionDesktop) {
      window.dispatchEvent(new CustomEvent('attention:open-desktop-settings'))
      return
    }
    toast('当前为网页端：请在服务端配置百炼密钥后刷新，即可切换多款云端模型。')
  }

  function chooseModel(key: string) {
    if (key === CONFIGURE_MODEL) {
      configureRelaySettings()
      return
    }
    reset()
    setPicked(key)
  }

  async function startVibe(text?: string) {
    if (!vibeEnabled) { await ask(); return }
    const question = (text ?? input).trim().slice(0, 4000)
    if (!question || openCtl.current) return
    if (offline) { toast(OFFLINE_AI_MESSAGE); return }
    if (aiRequiresMembership) { openMembershipModal({ feature: 'Vibe 图解学习' }); return }
    if (agentSources.mode !== 'library' || agentSources.webSearch) {
      const issue = agentSourcesIssue(agentSources, capabilities.data, active === 'local')
      if (issue) { toast(issue); return }
    }
    const ctrl = new AbortController()
    openCtl.current = ctrl
    setOpening(true)
    try {
      const { topic } = await vibe.create(question, ctrl.signal)
      if (ctrl.signal.aborted) return
      pending.current = { topic: topic.id, question, model: active, scope: filter, effort, user: userId }
      navigate('index', { topic: topic.id })
    } catch (e) {
      if (ctrl.signal.aborted) return
      const offline = !(e instanceof ApiError) || e.isNetwork || e.status >= 500
      toast(e instanceof ApiError && e.status === 404 ? '图解学习服务还没就绪' : offline ? '无法连接后端服务。' : failure(e))
    } finally {
      if (openCtl.current === ctrl) { openCtl.current = null; setOpening(false) }
    }
  }

  if (topicId && (!userId || (seenUser.current && seenUser.current !== userId))) return null
  if (topicId) return (
    <div className="page index-page vibe-host">
      <Suspense fallback={<div className="index-vibe-banner"><BrandLoader variant="panel" label="正在打开学习主题…" /></div>}>
        <VibeWorkspace key={userId + ':' + topicId} topicId={topicId} userId={userId}
          takePending={() => {
            const ask = pending.current
            pending.current = null
            return ask?.topic === topicId && ask.user === userId ? ask : null
          }}
          initialPage={params.get('page') ?? ''} initialQa={params.get('qa') ?? ''}
          onHome={() => { setInput(''); setQuery(''); navigate('index') }}
          sources={SCOPES} commands={COMMANDS} models={models} model={active}
          onModelChange={chooseModel} efforts={EFFORTS} effort={effort} onEffortChange={setEffort}
          scope={filter} onScopeChange={key => changeFilter(key as Filter)}
          agentSources={agentSources} onAgentSourcesChange={setAgentSources}
          capabilities={capabilities.data} />
      </Suspense>
    </div>
  )

  return (
    <div className="page index-page">
      <div className={cx('index-wrap', searched && 'is-searched')}>
        <div className="index-mobile-head only-mobile">
          <span className="page-title">全库 AI</span>
          <ThemeToggle />
        </div>
        {!searched && (
          <div className="index-hero">
            <Sparkles className="index-spark" size={30} strokeWidth={1.6} aria-hidden />
            <h1>想学什么？</h1>
            <p>{vibeEnabled ? '按回车开启 Vibe Learning 图解学习，输入关键词同步检索笔记与资料。' : '输入关键词检索笔记与资料，按回车查看标准 AI 综合回答。'}</p>
          </div>
        )}

        <PromptBar inputRef={box} autoFocus inputClassName="search-input" value={input}
          placeholder="搜索标题、原文，或输入一个问题…"
          onValueChange={text => { reset(); setInput(text) }}
          scope={filter} onScopeChange={key => changeFilter(key as Filter)} sources={SCOPES} commands={COMMANDS}
          models={models} model={active}
          onModelChange={chooseModel}
          efforts={EFFORTS} effort={effort} onEffortChange={setEffort}
          onDictate={dictate} busy={!!generation.pending || opening} onSend={() => void startVibe()} onStop={() => { reset(); openCtl.current?.abort() }}
          agentPanel={<PromptAgentSources state={agentSources} onChange={setAgentSources} onError={toast} variant="index" />} />
        {!searched && <div className="index-hints">
          <span><kbd>@</kbd> 选择范围</span><span><kbd>/</kbd> 快捷指令</span><span><kbd>⇧ Enter</kbd> 换行</span>
        </div>}
        {!searched && !aiRequiresMembership && vibeEnabled && <Suspense fallback={null}>
          <VibeHomePanels key={userId} userId={userId} onAsk={q => void startVibe(q)} onOpen={(topic, page, qa) => navigate('index', { topic, page, qa })} />
        </Suspense>}

        {searched && (
          <>
            {vibeEnabled ? (
              <div className="index-vibe-banner">
                <span>按 Enter 用 Vibe Learning 图解学习</span>
                <Button size="sm" variant="primary" onClick={() => void startVibe()}>开始图解学习</Button>
              </div>
            ) : (
              <div className="index-vibe-banner is-off" data-vibe-off>
                <span>Vibe 图解已在「设置 → 插件」中关闭，当前使用标准库内检索与 AI 回答。</span>
              </div>
            )}
            {all.length > 0 && (
              <div className="index-toolbar">
                <Segmented
                  size="sm"
                  label="结果类型"
                  value={filter}
                  onChange={changeFilter}
                  options={[
                    { value: 'all', label: `全部 ${all.length}` },
                    ...shown.map((c) => ({ value: c.value, label: `${c.label} ${counts[c.value] ?? 0}` })),
                  ]}
                />
              </div>
            )}

            {input.trim() === query && (generation.pending || generation.result || generation.error ||
              agentSources.mode !== 'library' ||
              (hits.length > 0 && !results.loading && !results.error)) && (
              <SearchAnswer generation={generation} titles={titles} local={localMode} modelName={models.find(item => item.key === active)?.name ?? '本地提炼'}
                capabilities={capabilities.data} ttsEnabled={ttsEnabled} ask={startAsk} />
            )}

            {results.error != null ? (
              <Banner
                tone="danger"
                title="检索失败"
                action={
                  <Button size="sm" variant="secondary" icon={<RotateCw size={13} />} onClick={() => search(query, true)}>
                    重试
                  </Button>
                }
              >
                {results.error instanceof ApiError && results.error.isNetwork ? '无法连接后端服务。' : '检索服务暂时不可用，请稍后再试。'}
              </Banner>
            ) : results.loading && !all.length ? (
              <div className="hits" aria-busy="true">
                <BrandLoader variant="panel" label="正在检索笔记库…" />
              </div>
            ) : hits.length === 0 ? (
              <Empty icon={<SearchX size={18} strokeWidth={1.5} />} title="没有找到相关内容">
                换一个更短的关键词{filter !== 'all' && '，或切换到「全部」'}。
              </Empty>
            ) : (
              <ol className={cx('hits', results.loading && 'is-stale')}>
                {hits.map((h, i) => (
                  <HitCard key={`${h.channel}:${i}:${h.snippet.slice(0, 24)}`} hit={h} terms={terms} titles={titles} />
                ))}
              </ol>
            )}
          </>
        )}
      </div>
        {preview && (
          <Suspense fallback={null}>
            <OutboundPreviewDialog purpose={preview.purpose} query={preview.question} notice={preview.notice}
              target={preview.target} scope={preview.scope} source={preview.source}
              uploadIds={preview.uploadIds} grantIds={preview.grantIds} webSearch={preview.webSearch}
              onCancel={cancelPreview} onConfirm={confirmPreview} />
          </Suspense>
        )}
    </div>
  )
}
