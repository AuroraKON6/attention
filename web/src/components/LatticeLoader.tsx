/* Original Attention lattice loader — MIT licensed, authored for this project. */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'

import '../styles/lattice-loader.css'

export type LatticeStatus = 'working' | 'done' | 'error'
export type LatticePatternName =
  | 'arrow'
  | 'dots'
  | 'orbit'
  | 'ripple'
  | 'snake'
  | 'spiral'
  | 'sweep'
  | 'spin'
  | 'rain'
  | 'pulse'
export type LatticeGrid = 3 | 4

export interface LatticePattern {
  cells: (number | null)[]
  loop?: number
  scale?: number
  lit?: 0.25 | 0.35 | 0.45 | 0.62
}

export interface LatticeLoaderProps {
  label?: string
  doneLabel?: string
  errorLabel?: string
  status?: LatticeStatus
  pattern?: LatticePatternName | LatticePattern
  grid?: LatticeGrid
  shape?: 'square' | 'round'
  color?: string
  doneColor?: string
  errorColor?: string
  cellSize?: number
  gap?: number
  fontSize?: number
  step?: number
  idleOpacity?: number
  glow?: boolean
  glowColor?: string
  showTimer?: boolean
  elapsed?: number
  className?: string
  style?: CSSProperties
}

interface PatternSpec {
  cells: (number | null)[]
  loop: number
  scale: number
  lit?: number
}

// Original Attention lattice choreography: prism peaks, wave criss-cross,
// orbital rings and pulse crowns authored around the 01-Peak mark. Units are
// frame offsets (in steps) into each pattern's own loop.
const PATTERN_LIBRARY: Record<LatticePatternName, Partial<Record<LatticeGrid, PatternSpec>>> = {
  arrow: { 3: { cells: [5.4, 3.0, 5.4, 2.2, 0, 2.2, 4.4, 6.2, 4.4], loop: 6.4, scale: 1.15, lit: 0.45 } },
  dots: { 3: { cells: [1.6, 0, 1.6, 0.8, 1.6, 0.8, 1.6, 0, 1.6], loop: 2.6, scale: 2.0, lit: 0.35 } },
  ripple: { 3: { cells: [0, 1.8, 3.6, 0.6, 2.4, 4.2, 1.2, 3.0, 4.8], loop: 4.6, scale: 1.3, lit: 0.45 } },
  spiral: { 3: { cells: [6.4, 4.8, 3.2, 7.6, 1.6, 0.8, 5.6, 2.4, 0], loop: 8.8, scale: 1.25, lit: 0.35 } },
  orbit: {
    3: { cells: [0, 2.4, 5.1, 3.6, 7.4, 1.3, 4.8, 6.1, 2.0], loop: 8.2, scale: 1.2, lit: 0.35 },
    4: {
      cells: [null, 0, 2, null, 12, 3, 5, 4, 14, 7, 9, 6, null, 8, 10, null],
      loop: 7.4,
      scale: 1.15,
      lit: 0.45,
    },
  },
  snake: {
    3: { cells: [0, 2.6, 5.2, 1.3, 3.9, 6.5, 2.6, 5.2, 7.8], loop: 8.4, scale: 0.95, lit: 0.35 },
    4: {
      cells: [0, 2.2, 4.4, 6.6, 1.1, 3.3, 5.5, 7.7, 2.2, 4.4, 6.6, 8.8, 3.3, 5.5, 7.7, 9.9],
      loop: 11.2,
      scale: 0.9,
      lit: 0.25,
    },
  },
  sweep: { 4: { cells: [0, 1.2, 2.4, 3.6, 0.9, 2.1, 3.3, 4.5, 1.8, 3.0, 4.2, 5.4, 2.7, 3.9, 5.1, 6.3], loop: 4.8, scale: 0.95, lit: 0.45 } },
  spin: {
    4: {
      cells: [0, 1.4, 2.8, 4.2, 1.4, 0, 4.2, 2.8, 2.8, 4.2, 0, 1.4, 4.2, 2.8, 1.4, 0],
      loop: 3.6,
      scale: 1.45,
      lit: 0.35,
    },
  },
  rain: { 4: { cells: [0, 1.2, 2.4, 3.6, 1.5, 2.7, 3.9, 0.3, 3.0, 4.2, 5.4, 4.8, 4.5, 5.7, 6.9, 7.2], loop: 4.2, scale: 1.1, lit: 0.35 } },
  pulse: { 4: { cells: [0, 0, 0, 0, 0, 2.6, 2.6, 0, 0, 2.6, 2.6, 0, 0, 0, 0, 0], loop: 2.0, scale: 1.8, lit: 0.45 } },
}

const FALLBACK_PATTERN: Record<LatticeGrid, LatticePatternName> = { 3: 'orbit', 4: 'sweep' }

// Terminal glyphs: a prism peak for done, a split X for error.
const CHECK_MARKS: Record<LatticeGrid, Record<'done' | 'error', number[]>> = {
  3: { done: [0, 1, 2, 4, 7], error: [0, 2, 3, 5, 6, 8] },
  4: { done: [1, 2, 5, 6, 9, 10, 13, 14], error: [0, 1, 2, 3, 4, 7, 8, 11, 12, 13, 14, 15] },
}

function resolvePattern(
  pattern: LatticePatternName | LatticePattern,
  grid: LatticeGrid,
): Required<PatternSpec> {
  if (typeof pattern === 'string') {
    const entry = PATTERN_LIBRARY[pattern]?.[grid] ?? PATTERN_LIBRARY[FALLBACK_PATTERN[grid]][grid]
    return {
      cells: entry!.cells,
      loop: entry!.loop,
      scale: entry!.scale,
      lit: entry!.lit ?? 0.62,
    }
  }
  const cells = Array.from({ length: grid * grid }, (_, index) => pattern.cells[index] ?? null)
  let peak = 0
  for (const value of cells) {
    if (value != null && value > peak) peak = value
  }
  return {
    cells,
    loop: pattern.loop ?? peak + 4.2,
    scale: pattern.scale ?? 1,
    lit: pattern.lit ?? 0.62,
  }
}

const formatClock = (deci: number) =>
  deci < 600
    ? `${(deci / 10).toFixed(1)}s`
    : `${Math.floor(deci / 600)}m ${((deci % 600) / 10).toFixed(1)}s`

const spokenClock = (deci: number) =>
  deci < 600
    ? `${(deci / 10).toFixed(1)} 秒`
    : `${Math.floor(deci / 600)} 分 ${((deci % 600) / 10).toFixed(1)} 秒`

export function LatticeLoader({
  label = '思考中',
  doneLabel = '思考完成',
  errorLabel = '生成失败',
  status = 'working',
  pattern = 'orbit',
  grid = 3,
  shape = 'round',
  color = 'currentColor',
  doneColor = '#22c55e',
  errorColor = '#ef4444',
  cellSize = 6,
  gap = 2,
  fontSize = 14,
  step = 90,
  idleOpacity = 0.15,
  glow = false,
  glowColor = '',
  showTimer = true,
  elapsed,
  className = '',
  style,
}: LatticeLoaderProps) {
  const size: LatticeGrid = grid === 4 ? 4 : 3
  const pat = resolvePattern(pattern, size)
  const marks = CHECK_MARKS[size]
  const tick = step * pat.scale
  const cycle = Math.round(pat.loop * tick)

  const timerRef = useRef<HTMLSpanElement>(null)
  const tenthsRef = useRef(0)
  const lastMarkRef = useRef<'done' | 'error'>('done')
  useLayoutEffect(() => {
    if (status !== 'working') lastMarkRef.current = status
  }, [status])
  const visibleMark = status === 'working' ? lastMarkRef.current : status
  const [announce, setAnnounce] = useState(label)

  const paintClock = (deci: number) => {
    tenthsRef.current = deci
    if (timerRef.current) timerRef.current.textContent = formatClock(deci)
  }

  useLayoutEffect(() => {
    if (elapsed != null) {
      paintClock(Math.round(elapsed * 10))
      return undefined
    }
    if (status !== 'working') return undefined
    const startedAt = performance.now()
    paintClock(0)
    const id = window.setInterval(() => {
      paintClock(Math.floor((performance.now() - startedAt) / 100))
    }, 100)
    return () => window.clearInterval(id)
  }, [status, elapsed])

  useEffect(() => {
    if (status === 'working') setAnnounce(label)
    else setAnnounce(`${status === 'done' ? doneLabel : errorLabel}${showTimer ? ` ${spokenClock(tenthsRef.current)}` : ''}`)
  }, [status, label, doneLabel, errorLabel, showTimer, elapsed])

  useLayoutEffect(() => {
    if (showTimer) paintClock(tenthsRef.current)
  }, [showTimer])

  const markColor = status === 'error' ? errorColor : doneColor

  return (
    <span
      role="status"
      className={`lattice-loader${className ? ` ${className}` : ''}`}
      data-status={status}
      data-shape={shape}
      data-glow={glow ? '' : undefined}
      style={
        {
          '--ll-n': size,
          '--ll-cell': `${cellSize}px`,
          '--ll-gap': `${gap}px`,
          '--ll-font': `${fontSize}px`,
          '--ll-color': color,
          '--ll-mark': markColor,
          '--ll-idle': idleOpacity,
          '--ll-glow': glowColor || color,
          '--ll-mark-glow': glowColor || markColor,
          '--ll-cycle': `${cycle}ms`,
          ...style,
        } as CSSProperties
      }
    >
      <span className="lattice-loader__grid" aria-hidden="true">
        <span className="lattice-loader__layer lattice-loader__run">
          {pat.cells.map((unit, index) => (
            <span
              key={index}
              className="lattice-loader__cell"
              data-hole={unit == null ? '' : undefined}
              data-lit={pat.lit !== 0.62 ? Math.round(pat.lit * 100) : undefined}
              style={
                unit == null
                  ? undefined
                  : { animationDelay: `${Math.round(unit * tick) - cycle * 2}ms` }
              }
            />
          ))}
        </span>
        <span className="lattice-loader__layer lattice-loader__mark">
          {pat.cells.map((_, index) => (
            <span
              key={index}
              className="lattice-loader__cell"
              data-on={marks[visibleMark].includes(index) ? '' : undefined}
            />
          ))}
        </span>
      </span>
      <span className="lattice-loader__label" aria-hidden="true">
        <span className="lattice-loader__text" data-active={status === 'working' ? '' : undefined}>
          {label}
        </span>
        <span className="lattice-loader__text" data-active={status === 'done' ? '' : undefined}>
          {doneLabel}
        </span>
        <span className="lattice-loader__text" data-active={status === 'error' ? '' : undefined}>
          {errorLabel}
        </span>
      </span>
      {showTimer ? (
        <span ref={timerRef} className="lattice-loader__timer" aria-hidden="true">
          0.0s
        </span>
      ) : null}
      <span className="lattice-loader__sr">{announce}</span>
    </span>
  )
}

export default LatticeLoader
