import {
  cloneElement, createContext, isValidElement, useContext, useEffect, useId, useLayoutEffect,
  useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import '../styles/warm-tooltip.css'

type Side = 'top' | 'bottom'
type Spec = { content: ReactNode; shortcut?: string; side?: Side; arrow?: boolean }
type Live = Spec & { el: HTMLElement; seq: number }
type Api = {
  active: HTMLElement | null
  tipId: string
  show(el: HTMLElement, spec: Spec): void
  hide(el: HTMLElement): void
  enter(el: HTMLElement, spec: Spec): void
  leave(el: HTMLElement): void
  press(el: HTMLElement, spec: Spec): void
  release(el: HTMLElement): void
}

const Ctx = createContext<Api | null>(null)
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))
const EDGE = 8
const GAP = 10

export interface WarmTooltipGroupProps {
  children: ReactNode
  /** Cold-start delay before the first bubble appears (ms). */
  delay?: number
  /** Grace period that keeps the shared bubble warm between adjacent triggers (ms). */
  warmWindow?: number
  /** Spring travel duration between anchors (ms). */
  travel?: number
  /** Max tilt in degrees while travelling. */
  lean?: number
  /** Touch long-press duration (ms). */
  longPress?: number
}

/** One Portal bubble shared by every `<WarmTooltip>` inside. */
export function WarmTooltipGroup({
  children, delay = 400, warmWindow = 300, travel = 320, lean = 8, longPress = 450,
}: WarmTooltipGroupProps) {
  const tipId = 'wt' + useId().replace(/\W/g, '')
  const [live, setLive] = useState<Live | null>(null)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState<HTMLElement | null>(null)
  const S = useRef({
    seq: 0, live: null as Live | null, open: false, warmUntil: 0,
    t: [0, 0, 0, 0],
    pending: null as [HTMLElement, Spec] | null,
    pressed: null as [HTMLElement, boolean] | null,
    cfg: { delay, warmWindow, longPress },
  })
  S.current.cfg = { delay, warmWindow, longPress }
  const clear = (i: number) => { clearTimeout(S.current.t[i]); S.current.t[i] = 0 }

  const close = () => {
    clear(0); clear(1); clear(2)
    const s = S.current
    s.pending = null; s.pressed = null; s.open = false
    setOpen(false); setActive(null)
    clearTimeout(s.t[3])
    s.t[3] = window.setTimeout(() => {
      if (s.open) return
      s.live = null
      setLive(null)
    }, 190)
  }
  const show = (el: HTMLElement, spec: Spec) => {
    clear(0); clear(1)
    const s = S.current
    clearTimeout(s.t[3])
    const next: Live = { ...spec, el, seq: ++s.seq }
    s.live = next; s.open = true
    s.warmUntil = performance.now() + s.cfg.warmWindow
    setLive(next); setOpen(true); setActive(el)
  }
  const enter = (el: HTMLElement, spec: Spec) => {
    clear(1)
    const s = S.current
    if (s.open || performance.now() < s.warmUntil) return show(el, spec)
    clear(0)
    s.pending = [el, spec]
    s.t[0] = window.setTimeout(() => {
      const p = s.pending
      s.pending = null; s.t[0] = 0
      if (p && p[0] === el) show(el, spec)
    }, s.cfg.delay)
  }
  const leave = (el: HTMLElement) => {
    const s = S.current
    if (s.pending?.[0] === el) { clear(0); s.pending = null }
    if (s.live?.el === el && s.open) {
      clear(1)
      s.t[1] = window.setTimeout(() => {
        s.t[1] = 0
        if (s.live?.el === el) close()
      }, s.cfg.warmWindow)
    }
  }
  const press = (el: HTMLElement, spec: Spec) => {
    clear(2)
    const s = S.current
    s.pressed = [el, false]
    s.t[2] = window.setTimeout(() => {
      s.t[2] = 0
      const p = s.pressed
      if (p && p[0] === el) { p[1] = true; show(el, spec) }
    }, s.cfg.longPress)
  }
  const release = (el: HTMLElement) => {
    const s = S.current
    clear(2)
    const p = s.pressed
    s.pressed = null
    if (!p || p[0] !== el || !p[1]) return
    clear(1)
    s.t[1] = window.setTimeout(() => {
      s.t[1] = 0
      if (s.live?.el === el) close()
    }, 140)
  }
  const hide = (el: HTMLElement) => {
    if (S.current.live?.el === el) close()
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && S.current.open) close() }
    const onBlur = () => { if (S.current.open) close() }
    addEventListener('keydown', onKey, true)
    addEventListener('blur', onBlur)
    return () => {
      removeEventListener('keydown', onKey, true)
      removeEventListener('blur', onBlur)
      for (const id of S.current.t) clearTimeout(id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const api: Api = { active, tipId, show, hide, enter, leave, press, release }
  return (
    <Ctx.Provider value={api}>
      {children}
      {live && createPortal(
        <Bubble tip={live} open={open} id={tipId} travel={travel} lean={lean} dismiss={close} />,
        document.body,
      )}
    </Ctx.Provider>
  )
}

export interface WarmTooltipProps extends Spec {
  children: ReactNode
}

/** Wraps one trigger; all instances inside a group share the single animated bubble. */
export function WarmTooltip({ content, shortcut, side = 'top', arrow = true, children }: WarmTooltipProps) {
  const g = useContext(Ctx)
  const ref = useRef<HTMLSpanElement>(null)
  if (!g) return <>{children}</>
  const spec: Spec = { content, shortcut, side, arrow }
  const on = g.active !== null && g.active === ref.current
  const kid = isValidElement<{ 'aria-describedby'?: string }>(children)
    ? cloneElement(children, { 'aria-describedby': on ? g.tipId : undefined })
    : children
  const touchEnd = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (e.pointerType === 'touch' && ref.current) g.release(ref.current)
  }
  return (
    <span
      ref={ref}
      className="warm-tip-anchor"
      onPointerEnter={(e) => { if (e.pointerType !== 'touch' && ref.current) g.enter(ref.current, spec) }}
      onPointerLeave={(e) => {
        if (!ref.current) return
        if (e.pointerType === 'touch') g.release(ref.current)
        else g.leave(ref.current)
      }}
      onPointerDown={(e) => { if (e.pointerType === 'touch' && ref.current) g.press(ref.current, spec) }}
      onPointerUp={touchEnd}
      onPointerCancel={touchEnd}
      onFocus={(e) => {
        const target = e.target as HTMLElement | null
        if (ref.current && target?.matches?.(':focus-visible')) g.show(ref.current, spec)
      }}
      onBlur={() => { if (ref.current) g.hide(ref.current) }}
    >
      {kid}
    </span>
  )
}

function Bubble({ tip, open, id, travel, lean, dismiss }: {
  tip: Live
  open: boolean
  id: string
  travel: number
  lean: number
  dismiss: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const S = useRef({
    x: 0, y: 0, vx: 0, vy: 0, rot: 0, vr: 0, tx: 0, ty: 0,
    raf: 0, last: 0, placed: false, seq: -1,
    prev: null as Live | null, center: 0, ghostT: 0,
    reduce: typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches,
    live: tip, travel, lean, dismiss,
  })
  S.current.live = tip
  S.current.travel = travel
  S.current.lean = lean
  S.current.dismiss = dismiss
  const [ghost, setGhost] = useState<Live | null>(null)

  const step = (now: number) => {
    const s = S.current
    const node = ref.current
    s.raf = 0
    if (!node) return
    const dt = s.last ? Math.min((now - s.last) / 1000, 0.04) : 1 / 60
    s.last = now
    const om = (2 * Math.PI) / (clamp(s.travel, 120, 1600) / 1000)
    const k = om * om
    const c = 1.64 * om
    s.vx += (k * (s.tx - s.x) - c * s.vx) * dt
    s.vy += (k * (s.ty - s.y) - c * s.vy) * dt
    s.x += s.vx * dt
    s.y += s.vy * dt
    const goal = s.reduce ? 0 : clamp(s.vx * 0.022, -s.lean, s.lean)
    s.vr += (160 * (goal - s.rot) - 22 * s.vr) * dt
    s.rot += s.vr * dt
    node.style.transform = `translate3d(${s.x.toFixed(2)}px,${s.y.toFixed(2)}px,0) rotate(${s.rot.toFixed(2)}deg)`
    if (Math.abs(s.tx - s.x) < 0.2 && Math.abs(s.ty - s.y) < 0.2 &&
      Math.abs(s.vx) < 0.6 && Math.abs(s.vy) < 0.6 && Math.abs(s.rot) < 0.05 && Math.abs(s.vr) < 0.2) {
      s.x = s.tx; s.y = s.ty; s.vx = s.vy = s.rot = s.vr = 0
      node.style.transform = `translate3d(${s.tx}px,${s.ty}px,0)`
    } else s.raf = requestAnimationFrame(step)
  }

  const place = (slide: boolean) => {
    const s = S.current
    const node = ref.current
    const t = s.live
    if (!node || !t) return
    const r = t.el.getBoundingClientRect()
    if (!t.el.isConnected || (!r.width && !r.height)) return s.dismiss()
    const bw = node.offsetWidth
    const bh = node.offsetHeight
    const cx = r.left + r.width / 2
    let nextSide: Side = t.side ?? 'top'
    let y = nextSide === 'top' ? r.top - bh - GAP : r.bottom + GAP
    if (nextSide === 'top' && y < EDGE && r.bottom + GAP + bh <= innerHeight - EDGE) {
      nextSide = 'bottom'
      y = r.bottom + GAP
    } else if (nextSide === 'bottom' && y + bh > innerHeight - EDGE && r.top - GAP - bh >= EDGE) {
      nextSide = 'top'
      y = r.top - bh - GAP
    }
    y = clamp(y, EDGE, Math.max(EDGE, innerHeight - bh - EDGE))
    const x = clamp(cx - bw / 2, EDGE, Math.max(EDGE, innerWidth - bw - EDGE))
    const ax = clamp(cx - x - 5.5, 11, Math.max(11, bw - 22))
    s.tx = x; s.ty = y
    node.dataset.side = nextSide
    node.style.setProperty('--tip-arrow-x', `${ax}px`)
    if (!s.placed || !slide || s.reduce) {
      s.placed = true
      s.x = x; s.y = y; s.vx = s.vy = s.rot = s.vr = 0
      node.style.transform = `translate3d(${x}px,${y}px,0)`
      return
    }
    if (!s.raf) { s.last = 0; s.raf = requestAnimationFrame(step) }
  }

  useLayoutEffect(() => {
    const s = S.current
    const prev = s.prev
    s.prev = tip
    if (prev && prev.seq !== tip.seq) {
      const a = prev.el.isConnected ? prev.el.getBoundingClientRect() : null
      const b = tip.el.isConnected ? tip.el.getBoundingClientRect() : null
      const ac = a ? a.left + a.width / 2 : s.center
      const bc = b ? b.left + b.width / 2 : ac
      s.center = bc
      if (ref.current) ref.current.style.setProperty('--tip-dir', String(bc >= ac ? 1 : -1))
      setGhost(prev)
      clearTimeout(s.ghostT)
      s.ghostT = window.setTimeout(() => setGhost(null), 190)
      place(true)
    } else if (!s.placed || s.seq !== tip.seq) {
      if (tip.el.isConnected) {
        const r = tip.el.getBoundingClientRect()
        s.center = r.left + r.width / 2
      }
      place(s.placed)
    }
    s.seq = tip.seq
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tip])

  useEffect(() => {
    if (!open) return
    const follow = () => place(true)
    addEventListener('scroll', follow, true)
    addEventListener('resize', follow)
    return () => {
      removeEventListener('scroll', follow, true)
      removeEventListener('resize', follow)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tip])

  useEffect(() => {
    if (!open && S.current.raf) {
      cancelAnimationFrame(S.current.raf)
      S.current.raf = 0
    }
  }, [open])

  useEffect(() => () => {
    cancelAnimationFrame(S.current.raf)
    clearTimeout(S.current.ghostT)
  }, [])

  const paneView = (t: Live, cls: string, key: string) => (
    <span key={key} className={`warm-tooltip__pane ${cls}`}>
      <span className="warm-tooltip__text">{t.content}</span>
      {t.shortcut && <kbd className="warm-tooltip__kbd">{t.shortcut}</kbd>}
    </span>
  )
  return (
    <div
      ref={ref}
      id={id}
      role="tooltip"
      className="warm-tooltip"
      data-open={open}
    >
      <div className="warm-tooltip__body">
        {ghost && paneView(ghost, 'is-prev', `g${ghost.seq}`)}
        {paneView(tip, 'is-cur', `c${tip.seq}`)}
      </div>
      {tip.arrow !== false && <span className="warm-tooltip__arrow" />}
    </div>
  )
}
