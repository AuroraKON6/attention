import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type ReactNode,
} from 'react'
import '../styles/rubber-segment.css'

export interface RubberSegmentItem {
  value: string
  label?: ReactNode
  icon?: ReactNode
  disabled?: boolean
}

export interface RubberSegmentProps {
  items: Array<string | RubberSegmentItem>
  value?: string
  defaultValue?: string
  onChange?: (value: string, index: number) => void
  size?: 'sm' | 'md' | 'lg'
  radius?: number | string
  inset?: number
  equalSlots?: boolean
  stretch?: number
  squash?: number
  speed?: number
  glide?: number
  draggable?: boolean
  disabled?: boolean
  className?: string
  style?: CSSProperties
  'aria-label'?: string
  trackColor?: string
  thumbColor?: string
  textColor?: string
  activeTextColor?: string
}

interface Slot { x: number; w: number }
interface Physics { x: number; w: number; vx: number; vw: number; tx: number; tw: number; k: number; c: number; phase: 'idle' | 'stretch' | 'settle' | 'drag' }
interface DragState { pointerId: number; startX: number; baseX: number; baseW: number; trackW: number; samples: { t: number; x: number }[]; moved: boolean }
interface Controls { select: (index: number, style?: 'click' | 'release') => void; measure: () => void; switchTo: (index: number, style: 'click' | 'release') => void }

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export function normalizeItems(items: Array<string | RubberSegmentItem>): RubberSegmentItem[] {
  return items.map((item) => (typeof item === 'string' ? { value: item, label: item } : item))
}

/** iOS-style rubber band resistance for pulls past either edge. */
export function rubberBand(overflow: number, dimension: number, constant = 0.55): number {
  if (!overflow || dimension <= 0) return 0
  return Math.sign(overflow) * (1 - 1 / ((Math.abs(overflow) * constant) / dimension + 1)) * dimension
}

/** Inertial glide projection from release velocity (px/s) and glide time (s). */
export function projectVelocity(velocity: number, glide: number): number {
  return velocity * Math.max(0, glide)
}

export function velocityOf(samples: { t: number; x: number }[]): number {
  if (samples.length < 2) return 0
  const first = samples[0]
  const last = samples[samples.length - 1]
  const dt = (last.t - first.t) / 1000
  return dt > 0.001 ? (last.x - first.x) / dt : 0
}

export function RubberSegment({
  items: rawItems, value, defaultValue, onChange, size = 'md', radius = 12, inset = 3,
  equalSlots = false, stretch = 0.35, squash = 0.24, speed = 1, glide = 0.16,
  draggable = true, disabled = false, className, style, trackColor, thumbColor,
  textColor, activeTextColor, 'aria-label': ariaLabel,
}: RubberSegmentProps) {
  const items = useMemo(() => normalizeItems(rawItems), [rawItems])
  const controlled = value !== undefined
  const [uncontrolled, setUncontrolled] = useState(() => defaultValue ?? items[0]?.value ?? '')
  const currentValue = controlled ? value : uncontrolled
  const activeIndex = useMemo(() => {
    const found = items.findIndex((item) => item.value === currentValue)
    return found >= 0 ? found : 0
  }, [items, currentValue])
  const rootRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const slotsRef = useRef<Slot[]>([])
  const activeRef = useRef(activeIndex)
  const lastIndexRef = useRef(activeIndex)
  const pendingStyleRef = useRef<'click' | 'release'>('click')
  const dragMovedRef = useRef(false)
  const reducedRef = useRef(false)
  const itemsRef = useRef(items)
  const disabledRef = useRef(disabled)
  const stateRef = useRef({ controlled, onChange })
  const propsRef = useRef({ stretch, squash, speed, glide, radius, draggable })
  const controlsRef = useRef<Controls | null>(null)
  const physRef = useRef<Physics>({ x: 0, w: 0, vx: 0, vw: 0, tx: 0, tw: 0, k: 520, c: 44, phase: 'idle' })
  itemsRef.current = items
  disabledRef.current = disabled
  stateRef.current = { controlled, onChange }
  propsRef.current = { stretch, squash, speed, glide, radius, draggable }
  const radiusCss = typeof radius === 'number' ? `${radius}px` : radius
  const cssVars = {
    '--rs-inset': `${inset}px`, '--rs-radius': radiusCss,
    ...(trackColor ? { '--rs-track': trackColor } : null),
    ...(thumbColor ? { '--rs-thumb': thumbColor } : null),
    ...(textColor ? { '--rs-text': textColor } : null),
    ...(activeTextColor ? { '--rs-active-text': activeTextColor } : null),
    ...style,
  } as CSSProperties

  useLayoutEffect(() => {
    const root = rootRef.current
    const track = trackRef.current
    const thumb = thumbRef.current
    const overlay = overlayRef.current
    if (!root || !track || !thumb || !overlay) return
    let disposed = false
    let raf = 0
    let clickTimer = 0
    let activeDrag: DragState | null = null
    let lastFrame = 0
    let phaseStart = 0
    let slots: Slot[] = []
    const p = physRef.current
    p.phase = 'idle'
    p.vx = 0
    p.vw = 0
    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
    reducedRef.current = Boolean(media?.matches)
    const onReduced = (event: MediaQueryListEvent) => { reducedRef.current = event.matches }
    media?.addEventListener?.('change', onReduced)

    function apply() {
      if (disposed) return
      const trackW = track!.clientWidth
      const x = p.x
      const w = Math.max(0, p.w)
      thumb!.style.transform = `translate3d(${x.toFixed(2)}px, 0, 0)`
      thumb!.style.width = `${w.toFixed(2)}px`
      const left = clamp(x, 0, trackW)
      const right = clamp(x + w, 0, trackW)
      const clip = `inset(0 ${Math.max(0, trackW - right).toFixed(2)}px 0 ${left.toFixed(2)}px round ${radiusCss})`
      overlay!.style.clipPath = clip
      overlay!.style.setProperty('-webkit-clip-path', clip)
      thumb!.dataset.x = x.toFixed(2)
      thumb!.dataset.width = w.toFixed(2)
    }

    function stopRaf() {
      if (raf) { cancelAnimationFrame(raf); raf = 0 }
    }

    function setInstant(slot: Slot) {
      p.x = p.tx = slot.x
      p.w = p.tw = slot.w
      p.vx = 0
      p.vw = 0
      p.phase = 'idle'
      apply()
    }

    function applySpring(multiplier: number, dampingRatio: number) {
      const rate = Math.max(0.2, propsRef.current.speed)
      const k = 520 * multiplier * multiplier * rate
      p.k = k
      p.c = 2 * Math.sqrt(k) * dampingRatio
    }

    function substep(dt: number) {
      const steps = Math.max(1, Math.ceil(dt / 0.004))
      const h = dt / steps
      for (let i = 0; i < steps; i++) {
        const ax = -p.k * (p.x - p.tx) - p.c * p.vx
        p.vx += ax * h
        p.x += p.vx * h
        const aw = -p.k * (p.w - p.tw) - p.c * p.vw
        p.vw += aw * h
        p.w += p.vw * h
      }
    }

    function schedule() {
      if (raf || disposed) return
      lastFrame = performance.now()
      raf = requestAnimationFrame(frame)
    }

    function beginSettle(target: Slot, damping = 0) {
      p.tx = target.x
      p.tw = target.w
      applySpring(1, damping > 0 ? damping : Math.max(0.32, 1 - (propsRef.current.squash || 0) * 0.9))
      p.phase = 'settle'
      phaseStart = performance.now()
      if (reducedRef.current) setInstant(target)
      else schedule()
    }

    function beginStretch(target: Slot, from: Slot) {
      const stretchAmount = Math.max(0, propsRef.current.stretch || 0)
      const travel = Math.abs(target.x + target.w / 2 - (from.x + from.w / 2))
      const trackW = track!.clientWidth
      let left = Math.min(from.x, target.x)
      let right = Math.max(from.x + from.w, target.x + target.w)
      if (stretchAmount > 0 && travel > 0) {
        const grow = Math.min(Math.max(0, trackW - (right - left)), travel * stretchAmount * 0.35)
        left = Math.max(0, left - grow / 2)
        right = Math.min(trackW, right + grow / 2)
      }
      p.tx = left
      p.tw = Math.max(1, right - left)
      applySpring(1.25, 0.9)
      p.phase = 'stretch'
      phaseStart = performance.now()
      if (reducedRef.current) beginSettle(target)
      else schedule()
    }

    function frame(now: number) {
      raf = 0
      if (disposed) return
      const dt = clamp((now - lastFrame) / 1000, 0.001, 0.04)
      lastFrame = now
      substep(dt)
      apply()
      const settled = Math.abs(p.x - p.tx) < 0.35 && Math.abs(p.w - p.tw) < 0.35 && Math.abs(p.vx) < 8 && Math.abs(p.vw) < 8
      const elapsed = now - phaseStart
      if (p.phase === 'stretch') {
        if (settled || elapsed > 260) {
          const slot = slots[activeRef.current] ?? slots[0]
          if (slot) beginSettle(slot)
          else p.phase = 'idle'
        }
      } else if (settled || elapsed > 1200) {
        const slot = slots[activeRef.current] ?? slots[0]
        if (slot) { p.x = slot.x; p.w = slot.w }
        p.vx = 0
        p.vw = 0
        p.phase = 'idle'
        apply()
        return
      }
      if (p.phase === 'stretch' || p.phase === 'settle') schedule()
    }

    function switchTo(index: number, mode: 'click' | 'release') {
      const target = slotsRef.current[index] ?? slots[index]
      if (!target || p.phase === 'drag') return
      if (reducedRef.current) setInstant(target)
      else if (mode === 'click') beginStretch(target, { x: p.x, w: p.w })
      else beginSettle(target)
    }

    function measure() {
      if (disposed) return
      const trackRect = track!.getBoundingClientRect()
      const els = Array.from(track!.querySelectorAll<HTMLElement>('[data-rs-slot]'))
      if (!els.length) return
      slots = els.map((el) => {
        const rect = el.getBoundingClientRect()
        return { x: rect.left - trackRect.left, w: rect.width }
      })
      slotsRef.current = slots
      const slot = slots[activeRef.current] ?? slots[0]
      if (!slot) return
      if (p.phase === 'idle') setInstant(slot)
      else if (p.phase !== 'drag') { p.tx = slot.x; p.tw = slot.w }
    }

    function select(index: number, mode: 'click' | 'release' = 'click') {
      if (disabledRef.current) return
      const item = itemsRef.current[index]
      if (!item || item.disabled) return
      if (index === activeRef.current) {
        if (mode === 'release') {
          const slot = slotsRef.current[index]
          if (slot) beginSettle(slot)
        }
        return
      }
      pendingStyleRef.current = mode
      if (!stateRef.current.controlled) {
        activeRef.current = index
        lastIndexRef.current = index
        setUncontrolled(item.value)
        stateRef.current.onChange?.(item.value, index)
        switchTo(index, mode)
      } else {
        stateRef.current.onChange?.(item.value, index)
      }
    }

    function releaseDragTimer() {
      window.clearTimeout(clickTimer)
      clickTimer = window.setTimeout(() => { dragMovedRef.current = false }, 0)
    }

    function onPointerMove(event: PointerEvent) {
      const drag = activeDrag
      if (!drag || event.pointerId !== drag.pointerId) return
      const dx = event.clientX - drag.startX
      if (Math.abs(dx) > 4) { drag.moved = true; dragMovedRef.current = true }
      const baseW = drag.baseW
      const maxX = Math.max(0, drag.trackW - baseW)
      const raw = drag.baseX + dx
      const overflow = raw < 0 ? raw : raw > maxX ? raw - maxX : 0
      let x = raw
      let w = baseW
      if (overflow !== 0) {
        const damped = rubberBand(overflow, drag.trackW, 0.55)
        x = overflow < 0 ? damped : maxX + damped
        w = baseW + Math.min(baseW * 0.22, Math.abs(damped) * 0.18)
      }
      const now = performance.now()
      drag.samples.push({ t: now, x })
      while (drag.samples.length > 8 || (drag.samples.length > 2 && now - drag.samples[0].t > 120)) drag.samples.shift()
      p.x = x
      p.w = w
      p.vx = 0
      p.vw = 0
      apply()
    }

    function finishDrag(event: PointerEvent, cancelled: boolean) {
      const drag = activeDrag
      if (!drag || event.pointerId !== drag.pointerId) return
      activeDrag = null
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      try { track!.releasePointerCapture(event.pointerId) } catch { /* already released */ }
      const now = performance.now()
      while (drag.samples.length > 1 && now - drag.samples[0].t > 120) drag.samples.shift()
      drag.samples.push({ t: now, x: p.x })
      const projected = p.x + projectVelocity(velocityOf(drag.samples), propsRef.current.glide)
      const center = projected + p.w / 2
      const list = itemsRef.current
      let target = activeRef.current
      let best = Infinity
      slots.forEach((slot, index) => {
        if (list[index]?.disabled) return
        const distance = Math.abs(slot.x + slot.w / 2 - center)
        if (distance < best) { best = distance; target = index }
      })
      releaseDragTimer()
      if (!cancelled && drag.moved && target !== activeRef.current) {
        select(target, 'release')
        return
      }
      const slot = slots[activeRef.current] ?? slots[0]
      if (slot) {
        if (reducedRef.current) setInstant(slot)
        else beginSettle(slot, 0.85)
      }
    }

    function onPointerUp(event: PointerEvent) { finishDrag(event, false) }
    function onPointerCancel(event: PointerEvent) { finishDrag(event, true) }

    function onPointerDown(event: PointerEvent) {
      if (disabledRef.current || !propsRef.current.draggable || event.button !== 0) return
      const target = event.target as HTMLElement | null
      const slotEl = target?.closest?.('[data-rs-slot]') as HTMLElement | null
      const slotIndex = slotEl ? Number(slotEl.dataset.index) : activeRef.current
      if (slotIndex !== activeRef.current || !slotsRef.current[activeRef.current]) return
      event.preventDefault()
      root!.focus?.({ preventScroll: true })
      stopRaf()
      p.phase = 'drag'
      p.vx = 0
      p.vw = 0
      activeDrag = {
        pointerId: event.pointerId, startX: event.clientX, baseX: p.x, baseW: p.w,
        trackW: track!.clientWidth, samples: [{ t: performance.now(), x: p.x }], moved: false,
      }
      try { track!.setPointerCapture(event.pointerId) } catch { /* best-effort */ }
      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerUp)
      window.addEventListener('pointercancel', onPointerCancel)
    }

    controlsRef.current = { select, measure, switchTo }
    track.addEventListener('pointerdown', onPointerDown)
    measure()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => measure())
      observer.observe(track)
      track.querySelectorAll<HTMLElement>('[data-rs-slot]').forEach((el) => observer!.observe(el))
    }
    let alive = true
    document.fonts?.ready?.then(() => {
      if (alive && !disposed) measure()
    })
    return () => {
      alive = false
      disposed = true
      stopRaf()
      window.clearTimeout(clickTimer)
      activeDrag = null
      track.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      observer?.disconnect()
      media?.removeEventListener?.('change', onReduced)
      controlsRef.current = null
    }
    // Layout inputs only: physics reads live props and values through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length, equalSlots, size, inset, radiusCss])

  useEffect(() => {
    activeRef.current = activeIndex
    if (lastIndexRef.current === activeIndex) return
    lastIndexRef.current = activeIndex
    const mode = pendingStyleRef.current
    pendingStyleRef.current = 'click'
    controlsRef.current?.switchTo(activeIndex, mode)
  }, [activeIndex])

  const activate = (index: number, mode: 'click' | 'release' = 'click') => {
    if (dragMovedRef.current) return
    pendingStyleRef.current = mode
    controlsRef.current?.select(index, mode)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return
    const count = items.length
    if (!count) return
    const step = (direction: number) => {
      for (let offset = 1; offset <= count; offset++) {
        const index = (((activeIndex + direction * offset) % count) + count) % count
        if (!items[index]?.disabled) return index
      }
      return activeIndex
    }
    let next = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = step(1)
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = step(-1)
    else if (event.key === 'Home') next = items.findIndex((item) => !item.disabled)
    else if (event.key === 'End') {
      for (let index = count - 1; index >= 0; index--) {
        if (!items[index].disabled) { next = index; break }
      }
    } else return
    if (next < 0 || next === activeIndex) return
    event.preventDefault()
    activate(next, 'click')
  }

  const renderLabel = (item: RubberSegmentItem) => (
    <span className="rubber-segment__label">
      {item.icon}
      <span>{item.label ?? item.value}</span>
    </span>
  )

  return (
    <div
      ref={rootRef}
      className={['rubber-segment', `rubber-segment--${size}`, equalSlots && 'rubber-segment--equal', disabled && 'is-disabled', className]
        .filter(Boolean).join(' ')}
      role="radiogroup"
      aria-label={ariaLabel ?? '分段选择'}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      data-value={currentValue}
      data-disabled={disabled || undefined}
      style={cssVars}
      onKeyDown={onKeyDown}
    >
      <div ref={trackRef} className="rubber-segment__track">
        <div ref={thumbRef} className="rubber-segment__thumb" aria-hidden="true" />
        <div className="rubber-segment__items">
          {items.map((item, index) => (
            <button
              key={item.value}
              type="button"
              role="radio"
              aria-checked={index === activeIndex}
              aria-label={typeof item.label === 'string' ? item.label : item.value}
              tabIndex={-1}
              className="rubber-segment__item"
              data-rs-slot
              data-index={index}
              data-value={item.value}
              data-active={index === activeIndex || undefined}
              disabled={disabled || item.disabled}
              onClick={() => activate(index, 'click')}
            >
              {renderLabel(item)}
            </button>
          ))}
        </div>
        <div ref={overlayRef} className="rubber-segment__overlay" aria-hidden="true">
          <div className="rubber-segment__overlay-items">
            {items.map((item, index) => (
              <span key={item.value} className="rubber-segment__overlay-slot" data-index={index}>
                {renderLabel(item)}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

export default RubberSegment
