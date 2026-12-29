import { memo, useId, useRef, useState, type KeyboardEvent as RKeyboardEvent, type PointerEvent as RPointerEvent } from 'react'
import { Coffee, Leaf } from 'lucide-react'

export function duration(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
}

const MIN_MINUTES = 1
const MAX_MINUTES = 99
const clampMinutes = (value: number) => Math.max(MIN_MINUTES, Math.min(MAX_MINUTES, Math.round(value)))

// A small linocut landscape. Use the same silhouette at every width, independent of the dial.
const Landscape = memo(function Landscape() {
  const pine = useId()
  return <svg className="pomo-landscape" viewBox="0 0 620 340" preserveAspectRatio="none" aria-hidden>
    <defs>
      <path id={pine} d="M0 0l-4 12 2-1-5 9 3-1-6 10 4-1-7 12 5-2-7 11 13-2v8h4v-8l12 2-7-11 5 2-7-12 5 1-7-10 3 1-5-9 2 1z"/>
    </defs>
    <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity=".63">
      <path d="M69 118q6-1 10 4 2-8 10-10m-41 23q6 0 8 4 1-5 7-7m37 1q5-2 9 2 0-5 6-7"/>
    </g>
    <path fill="currentColor" opacity=".065" d="M0 188l37-16 29-21 16 8 51-30 55 30 113 70 123-52 41-14 27-22 15 6 51-24 17 8 45-35v169H0Z"/>
    <path fill="currentColor" opacity=".1" d="M0 138l56 30 24 9 53 28 102 42 154-23 86-42 25-5 24-19 12 2 44-32 40 21v120H0Z"/>
    <path fill="currentColor" opacity=".12" d="M0 181q34 4 67 22t110 31l85 25 124-15 52-21 45-10 58-27 79-17v111H0Z"/>
    <path fill="var(--lake)" d="M0 256h620v84H0z"/>
    <g fill="none" stroke="currentColor" opacity=".19" strokeLinecap="round">
      <path d="M40 291h95m-26-6h71m-82 18h26m322-10h62m-51-8h71m-18 18h47m-492 9h36m366 2h23"/>
    </g>
    {[0,1].map(side => <g key={side} transform={side ? 'translate(620 -28) scale(-.88 1.11)' : ''} fill="currentColor">
      <g opacity=".27">
        <path d="M0 190q23 13 66 36 29 15 47 15t64 16l57 13H0z"/>
        {Array.from({ length: 75 }, (_, i) => {
          const x = i * 2.16
          const y = 197 + 67 * Math.sin(x / 107)
          const s = (0.38 + 0.17 * Math.cos(i * 17 + side)) * (1 - x / 195)
          return <use key={i} href={'#' + pine} transform={`translate(${x} ${y - 43 * s}) scale(${s * .65} ${s})`}/>
        })}
      </g>
      <g opacity=".6">
        <path d="M0 241l41 17 35 4 17 10 39 5 21 6H0z"/>
        {Array.from({ length: 24 }, (_, i) => {
          const x = i * 5 + 1
          const s = (1.02 + 0.52 * Math.sin(13.9 * i + side) + .3 * Math.sin(8.8 * i + .4)) * (1 - x / 133)
          return <use key={i} href={'#' + pine} transform={`translate(${x} ${249 + x * .28 - 47 * s}) scale(${s * .69} ${s})`}/>
        })}
      </g>
    </g>)}
  </svg>
})

const ticks = Array.from({ length: 60 }, (_, i) =>
  <path key={i} d={i % 5 ? 'M160 27v4' : 'M160 27v9'} transform={`rotate(${i * 6} 160 160)`}
    strokeWidth={i % 5 ? 1 : 2} opacity={i % 5 ? .26 : .52}/>)

interface Props {
  seconds: number
  total: number
  resting: boolean
  running: boolean
  label: string
  completed: number
  editable?: boolean
  minutes?: number
  onMinutesChange?: (minutes: number) => void
}

export function PomodoroRing({ seconds, total, resting, running, label, completed, editable, minutes, onMinutesChange }: Props) {
  const dialRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ pointerId: number; value: number } | null>(null)
  const [draft, setDraft] = useState<number | null>(null)
  const interactive = Boolean(editable && !resting && !running && onMinutesChange)
  const baseMinutes = clampMinutes(minutes ?? (Math.round(total / 60) || 25))
  const shownMinutes = interactive ? draft ?? baseMinutes : baseMinutes
  const progress = interactive
    ? Math.max(0.01, Math.min(1, shownMinutes / 100))
    : Math.min(1, total > 0 ? seconds / total : 0)
  const displaySeconds = interactive && draft != null ? draft * 60 : seconds
  const filled = completed && ((completed - 1) % 4) + 1
  const angle = progress * Math.PI * 2
  const handleX = 50 + Math.sin(angle) * 45.3125
  const handleY = 50 - Math.cos(angle) * 45.3125

  function pointMinutes(clientX: number, clientY: number): number {
    const el = dialRef.current
    if (!el) return baseMinutes
    const rect = el.getBoundingClientRect()
    const dx = clientX - (rect.left + rect.width / 2)
    const dy = clientY - (rect.top + rect.height / 2)
    const deg = (Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360
    return clampMinutes(deg / 3.6)
  }

  function down(event: RPointerEvent<HTMLDivElement>) {
    if (!interactive) return
    event.preventDefault()
    event.stopPropagation()
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* pointer capture unavailable */ }
    dragRef.current = { pointerId: event.pointerId, value: baseMinutes }
    setDraft(baseMinutes)
  }

  function move(event: RPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const next = pointMinutes(event.clientX, event.clientY)
    drag.value = next
    setDraft(next)
  }

  function up(event: RPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    event.stopPropagation()
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
    dragRef.current = null
    const value = drag.value
    setDraft(null)
    onMinutesChange?.(value)
  }

  function cancel(event: RPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
    dragRef.current = null
    setDraft(null)
  }

  function key(event: RKeyboardEvent<HTMLDivElement>) {
    if (!interactive) return
    let next = baseMinutes
    if (event.key === 'ArrowUp' || event.key === 'ArrowRight') next = clampMinutes(baseMinutes + 1)
    else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') next = clampMinutes(baseMinutes - 1)
    else if (event.key === 'Home') next = MIN_MINUTES
    else if (event.key === 'End') next = MAX_MINUTES
    else return
    event.preventDefault()
    event.stopPropagation()
    if (next !== baseMinutes) {
      setDraft(null)
      onMinutesChange?.(next)
    }
  }

  return <div className="pomo-scene">
    <Landscape/>
    <div className="pomo-dial" ref={dialRef} data-running={running} data-editable={interactive ? 'true' : 'false'}
      data-minutes={baseMinutes}>
      <svg viewBox="0 0 320 320" fill="none" aria-hidden>
        <circle cx="160" cy="160" r="145" fill="var(--dial)" stroke="var(--track)" strokeWidth="8"/>
        <g stroke="currentColor" strokeLinecap="round">{ticks}</g>
        <circle className="pomo-progress" cx="160" cy="160" r="145" stroke="currentColor" strokeWidth="8"
          pathLength="1" strokeDasharray="1" strokeDashoffset={1 - progress}
          transform="rotate(-90 160 160)" strokeLinecap="round"/>
        <circle className="pomo-tip" cx="160" cy="15" r="6" fill="currentColor" stroke="var(--surface)"
          strokeWidth="2.5" style={{ transform: `rotate(${progress * 360}deg)` }}/>
      </svg>
      {interactive && <div className="pomo-handle" role="slider" tabIndex={0} aria-label="拖动调整专注时长"
        aria-orientation="horizontal" aria-valuemin={MIN_MINUTES} aria-valuemax={MAX_MINUTES}
        aria-valuenow={shownMinutes} aria-valuetext={`${shownMinutes} 分钟`}
        style={{ left: `${handleX}%`, top: `${handleY}%` }}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} onKeyDown={key}>
        <span aria-hidden />
      </div>}
      <div className="pomo-face">
        <span className="pomo-state" role="status">{resting ? <Coffee size={16}/> : <Leaf size={16}/>}{label}</span>
        <span className="pomo-digits" data-wide={displaySeconds >= 6000} role="group" aria-label={`${label} ${duration(displaySeconds)}`}>{duration(displaySeconds)}</span>
        <span className="pomo-dots" aria-label={`今日完成 ${completed} 轮`} title={`今日完成 ${completed} 轮，每 4 轮长休`}>
          {[1,2,3,4].map(n => <i key={n} className={n <= filled ? 'filled' : undefined}/>)}
        </span>
      </div>
    </div>
  </div>
}
