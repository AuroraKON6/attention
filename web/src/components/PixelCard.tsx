import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import '../styles/pixel-card.css'

export type PixelCardVariant = 'default' | 'blue' | 'yellow' | 'pink' | 'terracotta'
export type PixelCardShape = 'square' | 'circle' | 'diamond'
export type PixelCardOrigin = 'center' | 'pointer'
export type PixelCardTrigger = 'hover' | 'click' | 'always'
export type PixelCardTheme = 'dark' | 'light'

export interface PixelCardProps {
  variant?: PixelCardVariant
  colors?: string[] | string
  gap?: number
  speed?: number
  pixelSize?: number
  shape?: PixelCardShape
  origin?: PixelCardOrigin
  revealDuration?: number
  introDelay?: number
  spotlight?: boolean
  glow?: boolean
  glowColor?: string
  opacity?: number
  fade?: number
  trigger?: PixelCardTrigger
  clickPulse?: boolean
  intro?: boolean
  noFocus?: boolean
  theme?: PixelCardTheme
  radius?: number | string
  className?: string
  style?: CSSProperties
  children?: ReactNode
}

interface Palette { light: readonly string[]; dark: readonly string[]; glowLight: string; glowDark: string }

const PALETTES: Record<PixelCardVariant, Palette> = {
  default: { light: ['#8a8076', '#b4a99c', '#d0c6b8'], dark: ['#f2ede6', '#c9c0b6', '#8b8278'], glowLight: '#c96442', glowDark: '#f2ede6' },
  blue: { light: ['#3b6ef5', '#6f97ff', '#9db8ff'], dark: ['#5b86ff', '#8aa8ff', '#3b6ef5'], glowLight: '#4f7cff', glowDark: '#4f7cff' },
  yellow: { light: ['#d99a06', '#f2b950', '#ffd77a'], dark: ['#ffd54f', '#ffe082', '#f6b93b'], glowLight: '#e0a015', glowDark: '#ffd54f' },
  pink: { light: ['#d24763', '#ef6f8d', '#f7a1b4'], dark: ['#ff4d8d', '#ff85b3', '#e63677'], glowLight: '#e04f7d', glowDark: '#ff4d8d' },
  terracotta: { light: ['#c96442', '#e08b6c', '#f2c4a2'], dark: ['#f6c49e', '#e08b6c', '#c96442'], glowLight: '#e08b6c', glowDark: '#f6c49e' },
}

const TAU = Math.PI * 2
const FADE_OUT_MS = 420
const PULSE_MS = 680
const PIXEL_BUDGET = 5200

interface Config {
  palette: string[]; gap: number; speed: number; pixelSize: number; shape: PixelCardShape; origin: PixelCardOrigin
  revealDuration: number; spotlight: boolean; glow: boolean; glowColor: string; opacity: number; fade: number
  trigger: PixelCardTrigger; clickPulse: boolean; intro: boolean; introDelay: number; noFocus: boolean; theme: PixelCardTheme
}
interface Particle { x: number; y: number; scale: number; alpha: number; phase: number; twinkle: number }
interface ColorLayer { color: string; particles: Particle[] }
interface Ripple { x: number; y: number; born: number }
interface Scene {
  host: HTMLDivElement; canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; config: Config
  width: number; height: number; dpr: number; layers: ColorLayer[]; raf: number
  active: boolean; hovered: boolean; focused: boolean; toggled: boolean; scanReveal: boolean; autoReveal: boolean
  autoUntil: number; startedAt: number; endedAt: number; originX: number; originY: number; originReach: number
  pointerX: number; pointerY: number; pointerInside: boolean; introAt: number | null; ripples: Ripple[]
  idle: boolean; onScreen: boolean; inView: boolean; reduced: boolean; disposed: boolean
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
const easeOut = (value: number) => 1 - (1 - value) ** 3

function detectTheme(): PixelCardTheme {
  if (typeof document === 'undefined') return 'light'
  const declared = document.documentElement?.dataset?.theme
  if (declared === 'dark' || declared === 'light') return declared
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}

function paletteList(override: string[] | string | undefined, variant: PixelCardVariant, theme: PixelCardTheme): string[] {
  let custom: string[] = []
  if (Array.isArray(override)) custom = override.filter((entry) => typeof entry === 'string' && entry.trim()).map((entry) => entry.trim())
  else if (typeof override === 'string') custom = override.split(',').map((entry) => entry.trim()).filter(Boolean)
  const chosen = PALETTES[variant] ?? PALETTES.default
  return custom.length ? custom : [...chosen[theme]]
}

function inkDot(ctx: CanvasRenderingContext2D, shape: PixelCardShape, x: number, y: number, size: number) {
  const half = size / 2
  if (shape === 'square') { ctx.fillRect(x - half, y - half, size, size); return }
  ctx.beginPath()
  if (shape === 'circle') ctx.arc(x, y, half, 0, TAU)
  else {
    ctx.moveTo(x, y - half); ctx.lineTo(x + half, y); ctx.lineTo(x, y + half); ctx.lineTo(x - half, y); ctx.closePath()
  }
  ctx.fill()
}

const reachFrom = (width: number, height: number, x: number, y: number) =>
  Math.max(1, Math.hypot(Math.max(x, width - x), Math.max(y, height - y)))

function reseed(scene: Scene) {
  const box = scene.host.getBoundingClientRect()
  const width = Math.max(0, Math.floor(box.width))
  const height = Math.max(0, Math.floor(box.height))
  const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1
  scene.width = width; scene.height = height; scene.dpr = dpr
  scene.canvas.width = Math.max(1, Math.round(width * dpr))
  scene.canvas.height = Math.max(1, Math.round(height * dpr))
  scene.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  scene.layers = []
  if (width <= 0 || height <= 0) return
  const config = scene.config
  const base = Math.max(1, config.gap)
  const rough = Math.ceil(width / base) * Math.ceil(height / base)
  const spacing = rough > PIXEL_BUDGET ? base * Math.sqrt(rough / PIXEL_BUDGET) : base
  const buckets = new Map<number, Particle[]>()
  for (let x = spacing / 2; x < width; x += spacing) {
    for (let y = spacing / 2; y < height; y += spacing) {
      const slot = Math.floor(Math.random() * config.palette.length)
      const particle: Particle = {
        x, y, scale: 0.72 + Math.random() * 0.56, alpha: 0.55 + Math.random() * 0.45,
        phase: Math.random(), twinkle: 0.5 + Math.random() * 0.8,
      }
      const bucket = buckets.get(slot)
      if (bucket) bucket.push(particle)
      else buckets.set(slot, [particle])
    }
  }
  scene.layers = [...buckets.entries()].map(([slot, particles]) => ({ color: config.palette[slot] ?? config.palette[0], particles }))
  if (!scene.active) { scene.originX = width / 2; scene.originY = height / 2 }
  scene.originReach = reachFrom(width, height, scene.originX, scene.originY)
}

function wantsActive(scene: Scene) {
  const { trigger, noFocus } = scene.config
  if (trigger === 'always') return true
  if (trigger === 'click') return scene.toggled
  return scene.hovered || (!noFocus && scene.focused)
}

function busyNow(scene: Scene, now: number) {
  if (scene.introAt !== null) return true
  if (scene.ripples.some((ripple) => now - ripple.born < PULSE_MS)) return true
  return scene.active || now - scene.endedAt < FADE_OUT_MS
}

function schedule(scene: Scene) {
  if (scene.disposed || scene.raf || !scene.idle || !scene.onScreen || !scene.inView) return
  if (scene.reduced) { scene.idle = false; render(scene, performance.now()); return }
  scene.raf = requestAnimationFrame((time) => tick(scene, time))
}

function begin(scene: Scene, now: number, options: { scan?: boolean; auto?: boolean } = {}) {
  const config = scene.config
  scene.active = true; scene.scanReveal = Boolean(options.scan); scene.autoReveal = Boolean(options.auto)
  scene.startedAt = now; scene.endedAt = Number.NEGATIVE_INFINITY
  if (scene.scanReveal) { scene.originX = 0; scene.originY = 0 }
  else if (config.origin === 'pointer' && scene.pointerInside) {
    scene.originX = clamp(scene.pointerX, 0, scene.width); scene.originY = clamp(scene.pointerY, 0, scene.height)
  } else { scene.originX = scene.width / 2; scene.originY = scene.height / 2 }
  scene.originReach = reachFrom(scene.width, scene.height, scene.originX, scene.originY)
  scene.autoUntil = now + config.revealDuration + 260
  scene.idle = true
  schedule(scene)
}

function finish(scene: Scene, now: number) {
  if (!scene.active) return
  scene.active = false; scene.autoReveal = false; scene.endedAt = now; scene.idle = true
  schedule(scene)
}

function reconcile(scene: Scene) {
  const now = performance.now()
  const wanted = wantsActive(scene)
  if (wanted && !scene.active) { scene.autoReveal = false; begin(scene, now) }
  else if (!wanted && scene.active) finish(scene, now)
}

function spawnRipple(scene: Scene, x: number, y: number) {
  if (scene.reduced) return
  const now = performance.now()
  scene.ripples = scene.ripples.filter((ripple) => now - ripple.born < PULSE_MS).slice(-2)
  scene.ripples.push({ x: clamp(x, 0, scene.width), y: clamp(y, 0, scene.height), born: now })
  scene.idle = true
  schedule(scene)
}

function tick(scene: Scene, now: number) {
  scene.raf = 0
  if (scene.disposed) return
  if (scene.introAt !== null && now >= scene.introAt) {
    scene.introAt = null
    begin(scene, now, { scan: true, auto: scene.config.trigger !== 'always' })
  }
  if (scene.active && scene.autoReveal && now >= scene.autoUntil && !scene.hovered && !scene.focused && !scene.toggled) {
    scene.autoReveal = false
    finish(scene, now)
  }
  if (!scene.onScreen || !scene.inView) { scene.idle = busyNow(scene, now); return }
  render(scene, now)
  if (busyNow(scene, now)) scene.raf = requestAnimationFrame((time) => tick(scene, time))
  else scene.idle = false
}

function render(scene: Scene, now: number) {
  const { ctx, config, width, height } = scene
  ctx.clearRect(0, 0, width, height)
  if (width <= 0 || height <= 0) return
  const still = scene.reduced
  const ripples = still ? [] : scene.ripples.filter((ripple) => now - ripple.born < PULSE_MS)
  scene.ripples = ripples
  const exitElapsed = now - scene.endedAt
  const exitAlpha = !scene.active && Number.isFinite(exitElapsed) && exitElapsed < FADE_OUT_MS
    ? 1 - easeOut(clamp(exitElapsed / FADE_OUT_MS, 0, 1)) : 0
  const paintDots = scene.active || (!still && exitAlpha > 0)
  if (!paintDots && ripples.length === 0) return
  const seconds = now / 1000
  const pace = Math.max(0, config.speed) / 35
  const revealElapsed = scene.active ? now - scene.startedAt : Math.max(0, scene.endedAt - scene.startedAt)
  const revealTotal = Math.max(80, config.revealDuration)
  const waveSpan = revealTotal * 0.58
  const dotFade = Math.max(40, revealTotal * 0.42)
  const spotRadius = Math.max(96, Math.min(width, height) * 0.52)
  const diagonal = Math.hypot(width, height)

  ctx.save()
  if (paintDots) {
    for (const layer of scene.layers) {
      ctx.fillStyle = layer.color
      for (const particle of layer.particles) {
        let born = 1
        if (!still) {
          const delay = scene.scanReveal
            ? (particle.x / Math.max(1, width)) * 0.68 + (particle.y / Math.max(1, height)) * 0.32
            : Math.hypot(particle.x - scene.originX, particle.y - scene.originY) / scene.originReach
          born = clamp((revealElapsed - delay * waveSpan) / dotFade, 0, 1)
        }
        if (born <= 0) continue
        const appear = easeOut(born)
        let size = config.pixelSize * particle.scale * appear
        let alpha = config.opacity * particle.alpha * appear
        if (scene.active && !still) {
          const shimmer = Math.sin(seconds * (2.1 + particle.twinkle * 1.7) * pace * TAU + particle.phase * TAU)
          size *= 0.72 + 0.28 * shimmer
          alpha *= 1 - config.fade * (0.5 - 0.5 * shimmer)
        } else if (!scene.active) { alpha *= exitAlpha; size *= 0.86 + 0.14 * exitAlpha }
        if (config.spotlight && scene.active && scene.pointerInside && !still) {
          const dx = particle.x - scene.pointerX
          const dy = particle.y - scene.pointerY
          const boost = Math.exp(-(dx * dx + dy * dy) / (2 * (spotRadius * 0.52) ** 2))
          if (boost > 0.025) {
            size *= 1 + 0.85 * boost
            alpha = Math.min(1, alpha * (1 + 0.9 * boost) + config.opacity * 0.35 * boost)
          }
        }
        for (const ripple of ripples) {
          const t = clamp((now - ripple.born) / PULSE_MS, 0, 1)
          const ring = easeOut(t) * diagonal * 0.72
          const band = (Math.hypot(particle.x - ripple.x, particle.y - ripple.y) - ring) / (26 + Math.min(width, height) * 0.09)
          const boost = Math.exp(-band * band) * (1 - t) * (1 - t)
          if (boost > 0.03) {
            size *= 1 + 0.95 * boost
            alpha = Math.min(1, alpha * (1 + 1.25 * boost) + config.opacity * 0.5 * boost)
          }
        }
        if (alpha <= 0.004 || size <= 0.06) continue
        ctx.globalAlpha = clamp(alpha, 0, 1)
        inkDot(ctx, config.shape, particle.x, particle.y, Math.min(size, config.pixelSize * 2.4 + 1))
      }
    }
  }
  if (!still && config.spotlight && scene.active && scene.pointerInside) {
    ctx.globalCompositeOperation = 'lighter'
    ctx.globalAlpha = 0.13
    const halo = ctx.createRadialGradient(scene.pointerX, scene.pointerY, 0, scene.pointerX, scene.pointerY, spotRadius * 1.1)
    halo.addColorStop(0, config.glowColor); halo.addColorStop(1, 'transparent')
    ctx.fillStyle = halo; ctx.fillRect(0, 0, width, height)
    ctx.globalCompositeOperation = 'source-over'
  }
  if (ripples.length > 0) {
    ctx.globalCompositeOperation = 'lighter'
    ctx.lineCap = 'round'
    for (const ripple of ripples) {
      const t = clamp((now - ripple.born) / PULSE_MS, 0, 1)
      ctx.globalAlpha = (1 - t) * 0.42
      ctx.strokeStyle = config.glowColor
      ctx.lineWidth = Math.max(1, 1.8 * (1 - t * 0.45))
      ctx.beginPath(); ctx.arc(ripple.x, ripple.y, easeOut(t) * diagonal * 0.72, 0, TAU); ctx.stroke()
    }
    ctx.globalCompositeOperation = 'source-over'
  }
  ctx.restore()
}

function wire(scene: Scene): () => void {
  const host = scene.host
  const doc = host.ownerDocument
  const trackPointer = (event: { clientX: number; clientY: number }) => {
    const box = host.getBoundingClientRect()
    scene.pointerX = event.clientX - box.left; scene.pointerY = event.clientY - box.top
    scene.pointerInside = scene.pointerX >= 0 && scene.pointerY >= 0 && scene.pointerX <= box.width && scene.pointerY <= box.height
  }
  const onEnter = (event: PointerEvent) => {
    trackPointer(event); scene.hovered = true; scene.autoReveal = false
    if (scene.config.trigger !== 'hover') return
    if (scene.active) { scene.idle = true; schedule(scene) } else begin(scene, performance.now())
  }
  const onMove = (event: PointerEvent) => {
    trackPointer(event)
    if (scene.active && scene.config.spotlight && !scene.reduced) { scene.idle = true; schedule(scene) }
  }
  const onLeave = () => {
    scene.pointerInside = false; scene.hovered = false
    if (scene.config.trigger === 'hover') reconcile(scene)
  }
  const onDown = (event: PointerEvent) => {
    trackPointer(event)
    if (!scene.config.clickPulse || (event.pointerType === 'mouse' && event.button !== 0)) return
    spawnRipple(scene, scene.pointerX, scene.pointerY)
  }
  const toggleClick = () => {
    const now = performance.now()
    scene.toggled = !scene.toggled; scene.autoReveal = false
    if (scene.toggled) begin(scene, now); else finish(scene, now)
  }
  const onClick = (event: MouseEvent) => {
    if (scene.config.trigger !== 'click') return
    trackPointer(event); toggleClick()
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.target !== host || scene.config.trigger !== 'click') return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault(); toggleClick()
  }
  const onFocusIn = () => {
    if (scene.config.noFocus) return
    scene.focused = true; scene.autoReveal = false; reconcile(scene)
  }
  const onFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget as Node | null
    if (next && host.contains(next)) return
    scene.focused = false
    if (scene.config.trigger === 'hover') reconcile(scene)
  }
  const onVisibility = () => {
    scene.onScreen = !doc.hidden
    if (doc.hidden) {
      if (scene.raf) cancelAnimationFrame(scene.raf)
      scene.raf = 0
    }
    scene.idle = !doc.hidden && scene.inView
    if (scene.idle) schedule(scene)
  }
  host.addEventListener('pointerenter', onEnter)
  host.addEventListener('pointermove', onMove)
  host.addEventListener('pointerleave', onLeave)
  host.addEventListener('pointercancel', onLeave)
  host.addEventListener('pointerdown', onDown)
  host.addEventListener('click', onClick)
  host.addEventListener('keydown', onKey)
  host.addEventListener('focusin', onFocusIn)
  host.addEventListener('focusout', onFocusOut)
  doc.addEventListener('visibilitychange', onVisibility)
  let observer: IntersectionObserver | null = null
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1]
      scene.inView = entry ? entry.isIntersecting : true
      if (!scene.inView) {
        if (scene.raf) cancelAnimationFrame(scene.raf)
        scene.raf = 0
        scene.idle = false
      } else {
        scene.idle = !doc.hidden
        schedule(scene)
      }
    }, { threshold: 0.01 })
    observer.observe(host)
  }
  const motionQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
  const onMotion = () => {
    scene.reduced = Boolean(motionQuery?.matches)
    if (scene.reduced) {
      if (scene.raf) cancelAnimationFrame(scene.raf)
      scene.raf = 0; scene.ripples = []; render(scene, performance.now()); scene.idle = false
    } else { scene.idle = true; schedule(scene) }
  }
  motionQuery?.addEventListener?.('change', onMotion)
  return () => {
    if (scene.raf) cancelAnimationFrame(scene.raf)
    scene.raf = 0; scene.idle = false; scene.disposed = true
    host.removeEventListener('pointerenter', onEnter)
    host.removeEventListener('pointermove', onMove)
    host.removeEventListener('pointerleave', onLeave)
    host.removeEventListener('pointercancel', onLeave)
    host.removeEventListener('pointerdown', onDown)
    host.removeEventListener('click', onClick)
    host.removeEventListener('keydown', onKey)
    host.removeEventListener('focusin', onFocusIn)
    host.removeEventListener('focusout', onFocusOut)
    doc.removeEventListener('visibilitychange', onVisibility)
    observer?.disconnect()
    motionQuery?.removeEventListener?.('change', onMotion)
  }
}

const DEFAULTS = {
  gap: 5, speed: 35, pixelSize: 2, shape: 'square' as PixelCardShape, origin: 'center' as PixelCardOrigin,
  revealDuration: 700, spotlight: true, glow: true, opacity: 0.8, fade: 0.45, trigger: 'hover' as PixelCardTrigger,
  clickPulse: false, intro: false, introDelay: 160, noFocus: false,
}

export function PixelCard(props: PixelCardProps) {
  const {
    variant = 'default', colors, gap = DEFAULTS.gap, speed = DEFAULTS.speed, pixelSize = DEFAULTS.pixelSize,
    shape = DEFAULTS.shape, origin = DEFAULTS.origin, revealDuration = DEFAULTS.revealDuration,
    spotlight = DEFAULTS.spotlight, glow = DEFAULTS.glow, glowColor, opacity = DEFAULTS.opacity,
    fade = DEFAULTS.fade, trigger = DEFAULTS.trigger, clickPulse = DEFAULTS.clickPulse, intro = DEFAULTS.intro,
    introDelay = DEFAULTS.introDelay, noFocus = DEFAULTS.noFocus, theme, radius = 18, className, style, children,
  } = props
  const hostRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const sceneRef = useRef<Scene | null>(null)
  const [autoTheme, setAutoTheme] = useState<PixelCardTheme>(() => detectTheme())

  useEffect(() => {
    if (theme || typeof document === 'undefined') return undefined
    setAutoTheme(detectTheme())
    const watcher = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => setAutoTheme(detectTheme())) : null
    watcher?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const scheme = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)') : null
    const refresh = () => setAutoTheme(detectTheme())
    scheme?.addEventListener?.('change', refresh)
    return () => { watcher?.disconnect(); scheme?.removeEventListener?.('change', refresh) }
  }, [theme])

  const resolvedTheme: PixelCardTheme = theme ?? autoTheme
  const chosen = PALETTES[variant] ?? PALETTES.default
  const palette = paletteList(colors, variant, resolvedTheme)
  const resolvedGlow = glowColor?.trim() || (resolvedTheme === 'dark' ? chosen.glowDark : chosen.glowLight)
  const config: Config = {
    palette,
    gap: Number.isFinite(gap) ? Math.max(1, gap) : DEFAULTS.gap,
    speed: Number.isFinite(speed) ? Math.max(0, speed) : DEFAULTS.speed,
    pixelSize: Number.isFinite(pixelSize) ? Math.max(0.5, pixelSize) : DEFAULTS.pixelSize,
    shape, origin,
    revealDuration: Number.isFinite(revealDuration) ? Math.max(80, revealDuration) : DEFAULTS.revealDuration,
    spotlight, glow, glowColor: resolvedGlow,
    opacity: clamp(Number.isFinite(opacity) ? opacity : DEFAULTS.opacity, 0, 1),
    fade: clamp(Number.isFinite(fade) ? fade : DEFAULTS.fade, 0, 1),
    trigger, clickPulse, intro,
    introDelay: Number.isFinite(introDelay) ? Math.max(0, introDelay) : DEFAULTS.introDelay,
    noFocus, theme: resolvedTheme,
  }
  const configRef = useRef(config)
  configRef.current = config
  const signature = [
    variant, palette.join('|'), config.gap, config.speed, config.pixelSize, config.shape, config.origin,
    config.revealDuration, config.spotlight, config.glow, config.glowColor, config.opacity, config.fade,
    config.trigger, config.clickPulse, config.intro, config.introDelay, config.noFocus, config.theme,
  ].join('§')

  useEffect(() => {
    const host = hostRef.current
    const canvas = canvasRef.current
    if (!host || !canvas) return undefined
    let ctx: CanvasRenderingContext2D | null = null
    try { ctx = canvas.getContext('2d') } catch { ctx = null }
    if (!ctx) return undefined
    ctx.imageSmoothingEnabled = false
    const now = performance.now()
    const motion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
    const scene: Scene = {
      host, canvas, ctx, config: configRef.current, width: 0, height: 0, dpr: 1, layers: [], raf: 0,
      active: false, hovered: false, focused: false, toggled: false, scanReveal: false, autoReveal: false,
      autoUntil: 0, startedAt: Number.NEGATIVE_INFINITY, endedAt: Number.NEGATIVE_INFINITY,
      originX: 0, originY: 0, originReach: 1, pointerX: 0, pointerY: 0, pointerInside: false, introAt: null,
      ripples: [], idle: false, onScreen: host.ownerDocument ? !host.ownerDocument.hidden : true,
      inView: true, reduced: Boolean(motion?.matches), disposed: false,
    }
    sceneRef.current = scene
    reseed(scene)
    const unwire = wire(scene)
    let resizer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      resizer = new ResizeObserver(() => {
        if (scene.disposed) return
        reseed(scene)
        if (scene.reduced) render(scene, performance.now())
        else if (scene.idle || scene.active) { scene.idle = true; schedule(scene) }
      })
      resizer.observe(host)
    }
    const initial = configRef.current
    if (initial.trigger === 'always') {
      begin(scene, now, { scan: initial.intro && !scene.reduced })
    } else if (initial.intro && !scene.reduced) {
      if (initial.introDelay <= 0) begin(scene, now, { scan: true, auto: true })
      else { scene.introAt = now + initial.introDelay; scene.idle = true; schedule(scene) }
    } else if (scene.reduced) render(scene, now)
    return () => { unwire(); resizer?.disconnect(); sceneRef.current = null }
  }, [])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene || scene.disposed) return
    const before = scene.config
    const after = configRef.current
    scene.config = after
    const reseeded = before.palette.join('|') !== after.palette.join('|') || before.gap !== after.gap ||
      before.pixelSize !== after.pixelSize || before.theme !== after.theme
    if (reseeded) reseed(scene)
    if (before.trigger !== after.trigger || before.noFocus !== after.noFocus) {
      scene.toggled = false
      if (before.trigger !== after.trigger || after.noFocus) {
        scene.hovered = false; scene.focused = false; scene.autoReveal = false
        if (before.trigger !== after.trigger) scene.introAt = null
      }
    }
    const now = performance.now()
    const wanted = wantsActive(scene)
    if (wanted && !scene.active) begin(scene, now)
    else if (!wanted && scene.active) finish(scene, now)
    else if (scene.active || scene.reduced) { scene.idle = true; schedule(scene) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature])

  const vars = {
    '--pc-radius': typeof radius === 'number' ? `${radius}px` : radius,
    '--pc-glow': resolvedGlow,
  } as CSSProperties

  return (
    <div
      ref={hostRef}
      className={className ? `pixel-card ${className}` : 'pixel-card'}
      style={{ ...vars, ...style }}
      data-variant={variant}
      data-theme={resolvedTheme}
      data-glow={glow ? 'true' : 'false'}
      data-trigger={trigger}
      tabIndex={noFocus ? undefined : 0}
    >
      <canvas ref={canvasRef} className="pixel-card__canvas" aria-hidden="true" />
      <div className="pixel-card__content">{children}</div>
    </div>
  )
}

export default PixelCard
