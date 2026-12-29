import { useId, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { ChevronDown } from 'lucide-react'
import '../styles/context-meter.css'

export interface ContextItem {
  label: string
  tokens: number
  color?: string
  displayValue?: string
  detailText?: string
  unitPercent?: number
  over?: boolean
  percentText?: string
}

export interface ContextMeterProps {
  items?: readonly ContextItem[]
  limit?: number
  title?: string
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  onSelect?: (item: ContextItem | null) => void
  segments?: number
  showRemaining?: boolean
  width?: CSSProperties['width']
  summaryHeadline?: string
  summaryCaption?: string
  remainingLabel?: string
  remainingValue?: string
  over?: boolean
  radius?: number
  duration?: number
  color?: string
  surfaceColor?: string
  className?: string
  style?: CSSProperties
}

const ACCENTS = ['#688dff', '#3ec8ab', '#ffb254', '#c68fff']

const positive = (value: number) => (Number.isFinite(value) ? Math.max(0, value) : 0)
const formatNumber = (value: number) => value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })
const percentLabel = (value: number) => {
  const rounded = Math.round(positive(value))
  return rounded > 999 ? '999%+' : `${rounded}%`
}

interface Entry extends ContextItem {
  color: string
  end: number
  pct: number
}

export function ContextMeter({
  items = [],
  limit = 128000,
  title = '上下文用量',
  defaultOpen = false,
  onOpenChange,
  onSelect,
  segments = 48,
  showRemaining = true,
  width = 320,
  radius = 22,
  duration = 360,
  surfaceColor,
  color,
  summaryHeadline,
  summaryCaption,
  remainingLabel,
  remainingValue,
  over: overProp = false,
  className = '',
  style,
}: ContextMeterProps) {
  const [open, setOpen] = useState(defaultOpen)
  const [hoverIndex, setHoverIndex] = useState(-1)
  const [focusIndex, setFocusIndex] = useState(-1)
  const [pinnedIndex, setPinnedIndex] = useState(-1)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const clipId = useId()

  const ceiling = Math.max(1, positive(limit))
  const tickCount = Math.max(16, Math.min(96, Math.round(positive(segments))))

  let running = 0
  const entries: Entry[] = items.map((item, index) => {
    const tokens = positive(item.tokens)
    running += tokens
    return {
      ...item,
      tokens,
      color: item.color ?? ACCENTS[index % ACCENTS.length],
      end: running / ceiling,
      pct: positive(item.unitPercent ?? (item.tokens / ceiling) * 100),
    }
  })

  const spotlightIndex = hoverIndex >= 0 ? hoverIndex : focusIndex >= 0 ? focusIndex : pinnedIndex
  const spotlight = entries[spotlightIndex]
  const perItemPercents = entries.length > 0 && entries.every((entry) => entry.unitPercent != null)
  const overallValue = entries.length === 0
    ? 0
    : perItemPercents
      ? entries.reduce((sum, entry) => sum + positive(entry.unitPercent ?? 0), 0) / entries.length
      : (running / ceiling) * 100
  const overall = percentLabel(overallValue)
  const figure = spotlight ? spotlight.percentText || percentLabel(spotlight.pct) : overall
  const over = running > ceiling || overProp || entries.some((entry) => entry.over)
  const figureOver = spotlight ? Boolean(spotlight.over) : over
  const remainingName = remainingLabel ?? (over ? '超出额度' : '剩余额度')
  const remainingAmount = remainingValue ?? `${formatNumber(Math.abs(ceiling - running))} tokens`
  const headline = spotlight?.label ?? summaryHeadline ?? title
  const caption = spotlight
    ? spotlight.detailText ?? spotlight.displayValue ?? `${formatNumber(spotlight.tokens)} tokens`
    : summaryCaption ?? `${formatNumber(running)} / ${formatNumber(ceiling)} tokens`

  function toggle() {
    if (open) {
      setHoverIndex(-1)
      setFocusIndex(-1)
      setPinnedIndex(-1)
      if (pinnedIndex !== -1) onSelect?.(null)
    }
    setOpen(!open)
    onOpenChange?.(!open)
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape' || !open) return
    event.preventDefault()
    toggle()
    toggleRef.current?.focus({ preventScroll: true })
  }

  return (
    <div
      className={`context-meter ${className}`.trim()}
      data-open={open}
      data-over={over}
      style={{
        width,
        '--cm-ink': color,
        '--cm-bg': surfaceColor,
        '--cm-radius': `${radius}px`,
        '--cm-time': `${positive(duration)}ms`,
        ...style,
      } as CSSProperties}
      onKeyDown={onKeyDown}
    >
      <div className="context-meter__panel">
        <button
          ref={toggleRef}
          type="button"
          className="context-meter__toggle"
          aria-expanded={open}
          aria-controls={clipId}
          aria-label={`${title}，${overall} 已用${over ? '，已超限' : ''}`}
          onClick={toggle}
        >
          <span className="context-meter__dial" aria-hidden="true">
            <svg viewBox="0 0 80 80" width="100%" height="100%">
              {Array.from({ length: tickCount }, (_, tick) => {
                const owner = entries.findIndex((entry) => entry.end > (tick + 0.5) / tickCount)
                const lit = Boolean(spotlight) && owner === spotlightIndex
                const delay = lit ? `${duration * 0.18 * tick / tickCount}ms` : undefined
                return (
                  <g key={tick} transform={`rotate(${(360 * tick) / tickCount} 40 40)`}>
                    <line
                      x1="40"
                      y1="4"
                      x2="40"
                      y2="13"
                      data-lit={lit ? '' : undefined}
                      stroke={entries[owner]?.color ?? 'var(--cm-empty)'}
                      strokeWidth={Math.min(5, 138 / tickCount)}
                      strokeLinecap="round"
                      opacity={spotlight && !lit ? 0.24 : 1}
                      style={delay ? { transitionDelay: delay } : undefined}
                    />
                  </g>
                )
              })}
            </svg>
            <span
              className="context-meter__percent"
              data-over={figureOver ? 'true' : undefined}
              data-long={figure.length > 4 ? 'true' : undefined}
            >
              {figure}
            </span>
          </span>
          <span className="context-meter__reading">
            <span className="context-meter__detail" aria-hidden={!open}>
              <span className="context-meter__name">{headline}</span>
              <span className="context-meter__sub">{caption}</span>
            </span>
            <span className="context-meter__name context-meter__compact" aria-hidden={open}>
              {overall} 已用
            </span>
          </span>
          <ChevronDown className="context-meter__chevron" size={17} strokeWidth={1.85} aria-hidden="true" />
        </button>
        <div className="context-meter__clip" aria-hidden={!open} id={clipId} inert={!open}>
          <div className="context-meter__body">
            <div className="context-meter__list">
              {entries.map((entry, index) => (
                <button
                  key={entry.label}
                  type="button"
                  className="context-meter__row"
                  data-active={spotlightIndex === index ? '' : undefined}
                  data-over={entry.over ? 'true' : undefined}
                  aria-pressed={pinnedIndex === index}
                  aria-description={entry.detailText}
                  onPointerEnter={(event) => { if (event.pointerType === 'mouse') setHoverIndex(index) }}
                  onPointerLeave={() => setHoverIndex(-1)}
                  onFocus={(event) => {
                    if (event.currentTarget.matches(':focus-visible')) {
                      setHoverIndex(-1)
                      setFocusIndex(index)
                    }
                  }}
                  onBlur={() => setFocusIndex(-1)}
                  onClick={() => {
                    const next = pinnedIndex === index ? -1 : index
                    setPinnedIndex(next)
                    onSelect?.(items[next] ?? null)
                  }}
                >
                  <span className="context-meter__swatch" style={{ background: entry.color }} />
                  <span className="context-meter__item">{entry.label}</span>
                  <span className="context-meter__bar">
                    <span
                      className="context-meter__fill"
                      style={{
                        background: entry.color,
                        width: open ? `${Math.min(100, entry.pct)}%` : '0%',
                        opacity: spotlight && spotlightIndex !== index ? 0.45 : 1,
                      }}
                    />
                  </span>
                  <span className="context-meter__count">
                    {entry.displayValue ?? formatNumber(entry.tokens)}
                  </span>
                </button>
              ))}
              {(showRemaining || over) && (
                <div
                  className="context-meter__remaining"
                  data-over={remainingName.includes('超出') ? 'true' : undefined}
                >
                  <span>{remainingName}</span>
                  <span>{remainingAmount}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export default ContextMeter
