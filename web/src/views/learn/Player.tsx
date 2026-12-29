import { useEffect, useMemo, useRef, useState } from 'react'
import { MessageCircleQuestion, Pause, Play, ShieldCheck } from 'lucide-react'
import type { Node, PlaybackMode, SkipRange } from '../../api/types'
import type { SourceMeta } from '../../api'
import { Button } from '../../components/ui'
import { clock, cx } from '../../lib/format'
import { embedFor } from '../../lib/embed'
import { useShortcut } from '../../lib/shortcuts'

export function Player({
  source,
  nodes,
  mode,
  skips,
  duration,
  position,
  playing,
  activeNode,
  embedStart,
  disabled,
  onPlayToggle,
  onSeek,
  onAsk,
  onExternalTime,
  onExternalPlayState,
}: {
  source: SourceMeta
  nodes: Node[]
  mode: PlaybackMode
  skips: SkipRange[]
  duration: number
  position: number
  playing: boolean
  activeNode: Node | null
  embedStart: number | null
  disabled?: boolean
  onPlayToggle: () => void
  onSeek: (sec: number, opts?: { reload?: boolean }) => void
  onAsk: () => void
  /** Real progress reported by the official YouTube iframe (infoDelivery). */
  onExternalTime?: (sec: number) => void
  /** Real play/pause state reported by the official iframe. */
  onExternalPlayState?: (playing: boolean) => void
}) {
  const embed = useMemo(() => embedFor(source.url), [source.url])
  const [loaded, setLoaded] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const positionRef = useRef(position)
  positionRef.current = position
  const playingRef = useRef(playing)
  playingRef.current = playing
  const seekAt = useRef(0)
  // B 站没有可靠的 JS API：暂停/跳秒时以新的 t= 锚点重载 iframe。
  const [bili, setBili] = useState<{ start: number; autoplay: boolean } | null>(null)
  const timed = nodes.filter((n) => n.start_sec != null)
  const live = Boolean(embed && loaded && embedStart != null)
  useShortcut((key) => {
    if (key !== ' ' || disabled || !duration) return false
    onPlayToggle()
    return true
  })

  const ytCommand = (func: string, args: (number | boolean)[] = []) => {
    iframeRef.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args }), 'https://www.youtube-nocookie.com')
  }

  // Seed the Bilibili anchor whenever the parent asks for a fresh load
  // (facade click, deep link, smart-skip).
  const prevEmbedStart = useRef<number | null>(null)
  useEffect(() => {
    if (embed?.provider !== 'bilibili' || embedStart == null) {
      prevEmbedStart.current = embedStart
      setBili(null)
      return
    }
    if (prevEmbedStart.current === embedStart) return
    prevEmbedStart.current = embedStart
    setBili({ start: embedStart, autoplay: playingRef.current })
  }, [embed, embedStart])

  // Play/pause must reach the iframe, not just the local clock.
  const prevPlaying = useRef(playing)
  useEffect(() => {
    if (prevPlaying.current === playing) return
    prevPlaying.current = playing
    if (!live || !embed) return
    if (embed.provider === 'youtube') ytCommand(playing ? 'playVideo' : 'pauseVideo')
    else setBili({ start: Math.floor(positionRef.current), autoplay: playing })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, live, embed])

  // Seek must reach the iframe as well. A jump (> 1.5s between 0.25s ticks) is a seek.
  const prevPosition = useRef(position)
  useEffect(() => {
    const prev = prevPosition.current
    prevPosition.current = position
    if (!live || !embed || Math.abs(position - prev) < 1.5) return
    seekAt.current = performance.now()
    if (embed.provider === 'youtube') ytCommand('seekTo', [position, true])
    else setBili({ start: Math.floor(position), autoplay: playingRef.current })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [position, live, embed])

  // Subscribe to YouTube infoDelivery so the timeline follows the real video.
  useEffect(() => {
    if (embed?.provider !== 'youtube' || !loaded) return
    const onMessage = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow || e.origin !== 'https://www.youtube-nocookie.com') return
      let data: unknown
      try {
        data = typeof e.data === 'string' ? JSON.parse(e.data) : e.data
      } catch {
        return
      }
      if (!data || typeof data !== 'object') return
      const msg = data as { event?: string; info?: { currentTime?: unknown; playerState?: unknown } }
      if (msg.event !== 'infoDelivery' || !msg.info) return
      const t = msg.info.currentTime
      // Ignore the tail of a seek we just issued, otherwise it fights the drag.
      if (typeof t === 'number' && Number.isFinite(t) && performance.now() - seekAt.current > 800) {
        onExternalTime?.(t)
      }
      const st = msg.info.playerState
      if (typeof st === 'number') {
        if (st === 1) onExternalPlayState?.(true)
        else if (st === 0 || st === 2) onExternalPlayState?.(false)
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [embed, loaded, onExternalTime, onExternalPlayState])

  const listen = () => {
    if (embed?.provider !== 'youtube') return
    const ping = () =>
      iframeRef.current?.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: 'lumina' }), 'https://www.youtube-nocookie.com')
    // YouTube only emits infoDelivery after hearing the handshake; retry in case
    // onLoad fires before its player script is ready.
    ping()
    window.setTimeout(ping, 600)
    window.setTimeout(ping, 1600)
  }

  const frameSrc = !live || !embed
    ? null
    : embed.provider === 'bilibili'
      ? embed.src(bili?.start ?? embedStart!, { autoplay: bili?.autoplay ?? playing })
      : embed.src(embedStart!)

  return (
    <section className="player" aria-label="网课播放器">
      <div className="player-frame">
        {live && embed && frameSrc != null ? (
          <iframe
            ref={iframeRef}
            key={embed.provider === 'bilibili' ? `bili-${bili?.start ?? embedStart}-${bili?.autoplay ?? playing}` : `yt-${embedStart}`}
            title={source.title}
            src={frameSrc}
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
            onLoad={listen}
          />
        ) : (
          <div className="poster">
            <div className="poster-grid" aria-hidden />
            <div className="poster-meta">
              <span className="poster-provider">{embed ? embed.label : source.kind === 'course' ? '链接课程' : '图文资料'}</span>
              {activeNode && <span className="poster-concept">{activeNode.concept_key}</span>}
            </div>
            <div className="poster-title">{source.title}</div>
            {embed ? (
              <button
                className="poster-play"
                onClick={() => {
                  setLoaded(true)
                  onSeek(position, { reload: true })
                  // The iframe autoplays; the local clock must run with it.
                  if (!playing) onPlayToggle()
                }}
                aria-label="加载官方播放器"
              >
                <Play size={18} strokeWidth={2} fill="currentColor" />
              </button>
            ) : (
              <div className="poster-note">此资料没有视频源，时间轴按笔记原子顺序推进</div>
            )}
            {embed && (
              <div className="poster-foot">
                <ShieldCheck size={12} strokeWidth={1.8} />
                官方 embed 播放 · 不下载、不转存、不代理
              </div>
            )}
          </div>
        )}
      </div>

      <div className="player-bar">
        <Button
          variant="ghost"
          size="sm"
          icon={playing ? <Pause size={15} strokeWidth={2} /> : <Play size={15} strokeWidth={2} />}
          aria-label={playing ? '暂停' : '播放'}
          onClick={onPlayToggle}
          disabled={disabled || duration === 0}
        />
        <span className="player-time mono">
          {clock(position)} <span className="subtle">/ {clock(duration)}</span>
        </span>
        <Timeline
          duration={duration}
          position={position}
          nodes={timed}
          skips={mode === 'smart_skip' ? skips : []}
          onSeek={(s) => onSeek(s)}
          disabled={disabled || duration === 0}
        />
        <button className="ask-btn" onClick={onAsk} disabled={disabled}>
          <MessageCircleQuestion size={15} strokeWidth={1.9} />
          <span>暂停问这一秒</span>
        </button>
      </div>
      {mode === 'smart_skip' && (
        <div className="skip-legend">
          <span className="skip-swatch" />
          {skips.length ? `将跳过 ${skips.length} 段你已掌握的内容，悬停时间轴查看依据` : '暂无已掌握片段，智能跳播将完整播放'}
        </div>
      )}
    </section>
  )
}

function Timeline({
  duration,
  position,
  nodes,
  skips,
  onSeek,
  disabled,
}: {
  duration: number
  position: number
  nodes: Node[]
  skips: SkipRange[]
  onSeek: (sec: number) => void
  disabled?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const dragging = useRef(false)
  const pct = (s: number) => `${duration ? Math.min(100, (s / duration) * 100) : 0}%`

  const at = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect()
    return Math.max(0, Math.min(duration, ((clientX - r.left) / r.width) * duration))
  }
  const hoverNode = hover != null ? nodes.find((n) => hover >= n.start_sec! && hover < (n.end_sec ?? Infinity)) : null
  const hoverSkip = hover != null ? skips.find((s) => hover >= s.start_sec && hover < s.end_sec) : null

  return (
    <div
      ref={ref}
      className={cx('timeline', disabled && 'is-disabled')}
      role="slider"
      aria-label="播放进度"
      aria-valuemin={0}
      aria-valuemax={duration}
      aria-valuenow={Math.floor(position)}
      aria-valuetext={clock(position)}
      tabIndex={disabled ? -1 : 0}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') onSeek(Math.min(duration, position + 5))
        if (e.key === 'ArrowLeft') onSeek(Math.max(0, position - 5))
      }}
      onPointerDown={(e) => {
        if (disabled) return
        dragging.current = true
        e.currentTarget.setPointerCapture(e.pointerId)
        onSeek(at(e.clientX))
      }}
      onPointerMove={(e) => {
        if (disabled) return
        const s = at(e.clientX)
        setHover(s)
        if (dragging.current) onSeek(s)
      }}
      onPointerUp={() => (dragging.current = false)}
      onPointerLeave={() => setHover(null)}
    >
      <div className="tl-track">
        <div className="tl-fill" style={{ width: pct(position) }} />
        {skips.map((s) => (
          <div key={s.node_id} className="tl-skip" style={{ left: pct(s.start_sec), width: `calc(${pct(s.end_sec)} - ${pct(s.start_sec)})` }} />
        ))}
        {nodes.slice(1).map((n) => (
          <i key={n.node_id} className="tl-tick" style={{ left: pct(n.start_sec!) }} />
        ))}
      </div>
      <div className="tl-head" style={{ left: pct(position) }} />
      {hover != null && (
        <div className="tl-tip" style={{ left: pct(hover) }}>
          <span className="mono">{clock(hover)}</span>
          {hoverNode && <span>{hoverNode.concept_key}</span>}
          {hoverSkip && <span className="tl-tip-skip">{hoverSkip.reason}</span>}
        </div>
      )}
    </div>
  )
}
