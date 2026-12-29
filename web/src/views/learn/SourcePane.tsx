import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BookOpenText, Check, Clapperboard, CopyPlus, RotateCw, ScrollText, Settings2, Timer, X } from 'lucide-react'
import { api, ApiError } from '../../api'
import type { SourceMeta } from '../../api'
import type { Node, PlaybackMode } from '../../api/types'
import { Banner, Button, Empty } from '../../components/ui'
import { BrandLoader } from '../../components/BrandLoader'
import { clock, cx } from '../../lib/format'
import { useAsync } from '../../lib/hooks'
import { openMembershipModal } from '../../lib/paywall'
import { useEscape } from '../../lib/shortcuts'
import { companionBus } from '../../state/companion'
import { useApp } from '../../state/app'
import { LiveNotes, distinctHeading } from './LiveNotes'
import { Player } from './Player'
import { Preflight } from './Preflight'
import ConceptButton from './ConceptButton'
import '../../styles/player.css'
import '../../styles/live-notes.css'

const MODES: { value: PlaybackMode; label: string; hint: string }[] = [
  { value: 'full', label: '完整看课', hint: '默认，完整播放，不自动跳转' },
  { value: 'smart_skip', label: '智能跳播', hint: '只跳过时间范围明确的已掌握片段' },
  { value: 'digest', label: '精华速览', hint: '按概念首次出现顺序串讲' },
]

/** Reads an existing course or text source next to the note: the v2 player and live notes, intact. */
export default function SourcePane({
  source,
  params,
  onClose,
  onCopyToNote,
  onOpenSource,
  lead,
  bar,
}: {
  source: SourceMeta
  params: URLSearchParams
  onClose: () => void
  onCopyToNote: (title: string, markdown: string) => Promise<void>
  onOpenSource: (sourceId: string, nodeId: string) => void
  reserve: () => (markdown?: string) => void
  lead?: ReactNode
  bar?: ReactNode
}) {
  const app = useApp()
  const { toast } = app
  const sourceId = source.id
  const [mode, setMode] = useState<PlaybackMode>('full')
  const [preflightOn, setPreflightOn] = useState(false)
  const [menu, setMenu] = useState(false)
  const [position, setPosition] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [embedStart, setEmbedStart] = useState<number | null>(null)
  const [copying, setCopying] = useState(false)

  const graph = useAsync(() => api.graph(), [sourceId, app.version])
  const preflight = useAsync(() => api.preflight(sourceId), [sourceId], preflightOn)
  const plan = useAsync(() => api.plan(sourceId, mode), [sourceId, mode, app.version], mode !== 'full')

  const nodes = useMemo(
    () => (graph.data?.nodes ?? []).filter((n) => n.source_id === sourceId).sort((a, b) => a.ordinal - b.ordinal),
    [graph.data, sourceId],
  )
  const duration = useMemo(() => nodes.reduce((m, n) => Math.max(m, n.end_sec ?? 0), 0), [nodes])
  const activeNode = useMemo(
    () => nodes.find((n) => n.start_sec != null && position >= n.start_sec && position < (n.end_sec ?? Infinity)) ?? null,
    [nodes, position],
  )
  const currentPlan = plan.data?.source_id === sourceId && plan.data.playback_mode === mode ? plan.data : undefined
  const skips = useMemo(() => (mode === 'smart_skip' ? currentPlan?.skip_ranges ?? [] : []), [currentPlan, mode])
  const focusId = params.get('node')

  useEffect(() => {
    setMode('full')
    setPreflightOn(false)
    setPosition(0)
    setPlaying(false)
    setEmbedStart(null)
  }, [sourceId])

  useEffect(() => {
    const t = params.get('t')
    if (t != null && t !== '') setPosition(Number(t))
  }, [params])

  const posRef = useRef(position)
  posRef.current = position
  const onEmbedTime = useCallback((sec: number) => {
    posRef.current = sec
    setPosition(sec)
  }, [])
  const onEmbedPlayState = useCallback((p: boolean) => setPlaying(p), [])

  // Local clock for the timeline and smart-skip; the official iframe stays the truth when it reports.
  useEffect(() => {
    if (!playing) return
    const id = window.setInterval(() => {
      let next = posRef.current + 0.25
      const hit = skips.find((s) => next >= s.start_sec && next < s.end_sec)
      if (hit) {
        next = hit.end_sec
        setEmbedStart((e) => (e == null ? e : next))
        toast(`已跳过 ${clock(hit.start_sec)}–${clock(hit.end_sec)} · ${hit.reason}`)
      }
      if (next >= duration) {
        next = duration
        setPlaying(false)
      }
      posRef.current = next
      setPosition(next)
    }, 250)
    return () => window.clearInterval(id)
  }, [playing, skips, duration, toast])

  // Context ticks only reach a tutor that the user explicitly turned on.
  const lastTick = useRef(0)
  useEffect(() => {
    if (!playing || !companionBus.active || Math.abs(position - lastTick.current) < 5) return
    lastTick.current = position
    companionBus.send((t) => t.tick(sourceId, position))
  }, [position, playing, sourceId])

  const seek = (sec: number, opts?: { reload?: boolean }) => {
    setPosition(sec)
    if (opts?.reload) setEmbedStart(Math.floor(sec))
  }

  const askTutor = (run: Parameters<typeof companionBus.send>[0]) => {
    if (app.aiRequiresMembership) { openMembershipModal({ feature: 'AI 语音伴学' }); return }
    if (!app.companion) {
      app.setCompanion(true)
      toast('已开启陪学模式')
    }
    companionBus.send(run)
  }

  const ask = () => {
    setPlaying(false)
    const label = `⏸ 暂停在 ${clock(position)}${activeNode ? ` · ${activeNode.concept_key}` : ''}`
    askTutor((t) => t.pausedAt(sourceId, position, label))
  }

  const openNode = async (nodeId: string) => {
    let target: Node | undefined = graph.data?.nodes.find((n) => n.node_id === nodeId)
    if (!target) {
      try {
        target = await api.node(nodeId)
      } catch {
        toast('找不到这条前置笔记')
        return
      }
    }
    onOpenSource(target.source_id, nodeId)
  }

  const copyToNote = async () => {
    setCopying(true)
    try {
      const body = nodes.map(n => distinctHeading(n) ? `## ${n.concept_key}\n\n${n.body}` : n.body).join('\n\n')
      const md = body.startsWith('# ') ? body : `# ${source.title}\n\n${body}`
      await onCopyToNote(source.title, md)
    } finally {
      setCopying(false)
      setMenu(false)
    }
  }

  const updateNode = (n: Node) => graph.setData((g) => (g ? { ...g, nodes: g.nodes.map((x) => (x.node_id === n.node_id ? n : x)) } : g))
  const err = graph.error ?? plan.error
  const quota = err instanceof ApiError && err.isQuota
  const video = source.kind === 'course'

  return (
    <section className="source-pane" aria-label={`资料：${source.title}`}>
      <header className="pane-head">
        {lead}
        {video ? <Clapperboard size={15} strokeWidth={1.7} className="subtle" /> : <BookOpenText size={15} strokeWidth={1.7} className="subtle" />}
        <span className="pane-title" title={source.title}>
          {source.title}
        </span>
        {mode !== 'full' && <span className="pill pill-accent">{MODES.find((m) => m.value === mode)?.label}</span>}
        <div className="pane-actions">
          <ConceptButton target={{ source_id: source.id }} title={source.title} />
          {bar}
          <div className="menu-anchor">
            <Button variant="ghost" size="sm" icon={<Settings2 size={15} strokeWidth={1.7} />} aria-label="资料选项" aria-expanded={menu} onClick={() => setMenu((m) => !m)} />
            {menu && (
              <SourceMenu
                video={video}
                mode={mode}
                preflightOn={preflightOn}
                copying={copying}
                canCopy={nodes.length > 0}
                onMode={(m) => {
                  setMode(m)
                  setMenu(false)
                }}
                onPreflight={() => {
                  setPreflightOn((v) => !v)
                  setMenu(false)
                }}
                onCopy={copyToNote}
                onClose={() => setMenu(false)}
              />
            )}
          </div>
          <Button variant="ghost" size="sm" icon={<X size={15} />} aria-label="关闭资料" title="关闭资料" onClick={onClose} />
        </div>
      </header>

      <div className="pane-scroll">
        <div className="source-body">
          {err != null && (
            <Banner
              tone={quota ? 'warn' : 'danger'}
              title={quota ? '本月额度已用完' : '资料数据加载失败'}
              action={
                <Button size="sm" variant="secondary" icon={<RotateCw size={13} />} onClick={() => (graph.reload(), plan.reload())}>
                  重试
                </Button>
              }
            >
              {quota ? '笔记与复习不受影响。' : err instanceof ApiError && err.isNetwork ? '无法连接服务，笔记仍可继续写。' : '服务暂时不可用，请稍后重试。'}
            </Banner>
          )}

          {preflightOn && preflight.data && <Preflight data={preflight.data} onOpenNode={openNode} />}
          {preflightOn && preflight.data && !preflight.data.gaps.length && <p className="source-hint">这份资料没有缺失的前置知识。</p>}

          {video && (
            <Player
              key={source.id}
              source={source}
              nodes={nodes}
              mode={mode}
              skips={skips}
              duration={duration}
              position={position}
              playing={playing}
              activeNode={activeNode}
              embedStart={embedStart}
              disabled={graph.loading || err != null}
              onPlayToggle={() => setPlaying((p) => !p)}
              onSeek={seek}
              onAsk={ask}
              onExternalTime={onEmbedTime}
              onExternalPlayState={onEmbedPlayState}
            />
          )}

          {mode === 'digest' && (
            <section className="digest">
              <div className="section-label">
                <ScrollText size={13} strokeWidth={1.8} />
                精华速览
              </div>
              {plan.loading ? (
                <div className="digest-loading" aria-busy="true">
                  <BrandLoader variant="inline" /> 正在整理精华速览…
                </div>
              ) : (
                <ol className="digest-list">
                  {currentPlan?.items.map((it, i) => (
                    <li key={it.node_id}>
                      <button className="digest-item" onClick={() => it.start_sec != null && seek(it.start_sec)}>
                        <span className="digest-idx mono">{String(i + 1).padStart(2, '0')}</span>
                        <span className="digest-text">{it.summary}</span>
                        <span className="digest-time mono">{clock(it.start_sec)}</span>
                      </button>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          )}

          {graph.loading && !graph.data ? (
            <div className="source-skel" aria-busy="true">
              <BrandLoader variant="panel" label="正在读取资料正文…" />
            </div>
          ) : nodes.length === 0 && !err ? (
            <Empty icon={<BookOpenText size={18} strokeWidth={1.5} />} title="这份资料还没有正文">
              仅保存了链接。补交字幕或章节文本后，这里会出现可编辑的分段笔记。
            </Empty>
          ) : (
            <LiveNotes
              nodes={nodes}
              activeId={activeNode?.node_id ?? null}
              focusId={focusId}
              onSeek={(s) => seek(s)}
              onChange={updateNode}
              onAskTutor={(text) => askTutor((t) => t.say(text))}
            />
          )}
        </div>
      </div>
    </section>
  )
}

export function SourceMenu({
  video,
  mode,
  preflightOn,
  copying,
  canCopy,
  onMode,
  onPreflight,
  onCopy,
  onClose,
}: {
  video: boolean
  mode: PlaybackMode
  preflightOn: boolean
  copying: boolean
  canCopy: boolean
  onMode: (m: PlaybackMode) => void
  onPreflight: () => void
  onCopy: () => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEscape(true, onClose)
  useEffect(() => {
    const close = (e: PointerEvent) => !ref.current?.parentElement?.contains(e.target as globalThis.Node) && onClose()
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [onClose])
  return (
    <div ref={ref} className="menu menu-right" role="menu">
      {video && (
        <>
          <div className="menu-group">播放方式</div>
          {MODES.map((m) => (
            <button key={m.value} role="menuitemradio" aria-checked={mode === m.value} className="menu-item" onClick={() => onMode(m.value)} title={m.hint}>
              <span className="menu-label">
                {m.label}
                <small>{m.hint}</small>
              </span>
              {mode === m.value && <Check size={14} className="menu-check" />}
            </button>
          ))}
          <div className="menu-sep" />
        </>
      )}
      <button role="menuitemcheckbox" aria-checked={preflightOn} className="menu-item" onClick={onPreflight}>
        <Timer size={14} strokeWidth={1.7} />
        <span className="menu-label">开课前预检</span>
        {preflightOn && <Check size={14} className="menu-check" />}
      </button>
      <button role="menuitem" className={cx('menu-item')} disabled={!canCopy || copying} onClick={onCopy}>
        <CopyPlus size={14} strokeWidth={1.7} />
        <span className="menu-label">复制为笔记</span>
      </button>
    </div>
  )
}
