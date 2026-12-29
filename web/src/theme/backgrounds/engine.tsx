import { useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { bindLifecycle, clamp, rootFallbackStyle, useStillMotion } from './common'
import { fallbackGradient } from './fallbacks'
import type { BackgroundTheme } from './types'
import './backgrounds.css'

export interface PointerState { x: number; y: number; has: boolean }
export interface BurstView { x: number; y: number; age: number }
export interface PaintScene {
  ctx: CanvasRenderingContext2D
  width: number
  height: number
  time: number
  theme: BackgroundTheme
  reduced: boolean
  pointer: PointerState
  bursts: BurstView[]
}
export type PaintSceneFn = (scene: PaintScene) => void

export const TWO_PI = Math.PI * 2
export const STATIC_TIME = 6.4
const BURST_LIFETIME = 1.7
const MAX_DPR = 1.5

export const mix = (low: number, high: number, amount: number) => low + (high - low) * amount
export const fract = (value: number) => value - Math.floor(value)

/** Deterministic 2D hash in [0, 1) — no Math.random inside render loops. */
export function hash2(x: number, y: number): number {
  const value = Math.sin(x * 127.1 + y * 311.7) * 43758.5453
  return value - Math.floor(value)
}

function triplet(color: string): string {
  const text = color.trim()
  if (!text.startsWith('#')) return text
  const raw = text.slice(1)
  const full = raw.length === 3 ? raw.replace(/./g, (char) => char + char) : raw
  if (!/^[0-9a-f]{6}$/i.test(full)) return '128, 128, 128'
  const value = parseInt(full, 16)
  return `${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}`
}

export function rgba(rgb: string, alpha: number): string {
  return `rgba(${triplet(rgb)}, ${clamp(alpha, 0, 1).toFixed(3)})`
}

export function paintBackdrop(ctx: CanvasRenderingContext2D, width: number, height: number, stops: [number, string][], angle = 0) {
  const cx = width / 2, cy = height / 2
  const reach = Math.abs(Math.cos(angle)) * width / 2 + Math.abs(Math.sin(angle)) * height / 2
  const dx = Math.cos(angle) * reach, dy = Math.sin(angle) * reach
  const gradient = ctx.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy)
  for (const [offset, color] of stops) gradient.addColorStop(offset, color)
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, width, height)
}

export function softBlob(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string, alpha: number) {
  const tone = triplet(color)
  const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius)
  gradient.addColorStop(0, rgba(tone, alpha))
  gradient.addColorStop(1, rgba(tone, 0))
  ctx.fillStyle = gradient
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, TWO_PI)
  ctx.fill()
}

export interface PointerPalette {
  /** RGB triplet strings for the localized pointer response. */
  accent: { light: string; dark: string }
  core: { light: string; dark: string }
  radius?: number
  strength?: number
}

/**
 * Pointer-following aura and click ripple shared by every procedural skin.
 * Both effects are radially symmetric and radius-limited so their change
 * energy stays centred on the pointer position.
 */
export function paintPointerResponse(scene: PaintScene, palette: PointerPalette) {
  const { ctx, pointer, bursts, theme, reduced } = scene
  if (reduced) return
  const dark = theme === 'dark'
  const accent = dark ? palette.accent.dark : palette.accent.light
  const core = dark ? palette.core.dark : palette.core.light
  const strength = palette.strength ?? 1
  const auraRadius = 190 * (palette.radius ?? 1)

  ctx.save()
  if (pointer.has) {
    const halo = ctx.createRadialGradient(pointer.x, pointer.y, 0, pointer.x, pointer.y, auraRadius)
    halo.addColorStop(0, rgba(core, 0.52 * strength))
    halo.addColorStop(0.2, rgba(accent, 0.54 * strength))
    halo.addColorStop(0.6, rgba(accent, 0.22 * strength))
    halo.addColorStop(1, rgba(accent, 0))
    ctx.fillStyle = halo
    ctx.beginPath()
    ctx.arc(pointer.x, pointer.y, auraRadius, 0, TWO_PI)
    ctx.fill()
  }
  for (const burst of bursts) {
    const progress = clamp(burst.age / BURST_LIFETIME, 0, 1)
    const fade = (1 - progress) * (1 - progress * 0.35)
    const fillRadius = 150 * (0.55 + 0.45 * Math.min(1, progress * 3))
    const glow = ctx.createRadialGradient(burst.x, burst.y, 0, burst.x, burst.y, fillRadius)
    glow.addColorStop(0, rgba(core, 0.72 * fade * strength))
    glow.addColorStop(0.35, rgba(accent, 0.62 * fade * strength))
    glow.addColorStop(1, rgba(accent, 0))
    ctx.fillStyle = glow
    ctx.beginPath()
    ctx.arc(burst.x, burst.y, fillRadius, 0, TWO_PI)
    ctx.fill()
    const ringRadius = 12 + burst.age * 85
    if (ringRadius < 175) {
      ctx.strokeStyle = rgba(core, 0.85 * fade * strength)
      ctx.lineWidth = 5
      ctx.beginPath()
      ctx.arc(burst.x, burst.y, ringRadius, 0, TWO_PI)
      ctx.stroke()
    }
  }
  ctx.restore()
}

export interface EngineHandles {
  rootRef: RefObject<HTMLDivElement | null>
  canvasRef: RefObject<HTMLCanvasElement | null>
  fallback: boolean
}

/** Holds one detached WebGL2 probe context for the lifetime of the engine. */
function acquireProbeContext(): WebGL2RenderingContext | null {
  if (typeof document === 'undefined') return null
  try {
    const probe = document.createElement('canvas')
    return probe.getContext('webgl2')
  } catch {
    return null
  }
}

function releaseProbeContext(gl: WebGL2RenderingContext | null) {
  if (!gl) return
  try {
    if (!gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext()
  } catch {
    /* context already lost */
  }
}

export function useProceduralEngine(
  _skinId: string,
  paint: PaintSceneFn,
  theme: BackgroundTheme,
  reducedMotion?: boolean,
  _opacity = 1,
): EngineHandles {
  const still = useStillMotion(reducedMotion)
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const paintRef = useRef(paint)
  paintRef.current = paint
  const [probeContext] = useState<WebGL2RenderingContext | null>(() => acquireProbeContext())
  const fallback = probeContext === null
  useEffect(() => () => releaseProbeContext(probeContext), [probeContext])

  useEffect(() => {
    if (fallback) return undefined
    const root = rootRef.current
    const canvas = canvasRef.current
    if (!root || !canvas) return undefined
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined

    let raf = 0
    let active = true
    let inView = true
    let pageHidden = document.hidden
    let width = 1, height = 1, dpr = 1
    const pointer: PointerState = { x: 0, y: 0, has: false }
    const bursts: { x: number; y: number; at: number }[] = []
    const origin = still ? 0 : performance.now()

    const paintFrame = (nowMs: number, reduced: boolean) => {
      const time = reduced ? STATIC_TIME : Math.max(0, (nowMs - origin) / 1000)
      const activeBursts = reduced ? [] : bursts
        .map((burst) => ({ x: burst.x, y: burst.y, age: (nowMs - burst.at) / 1000 }))
        .filter((burst) => burst.age >= 0 && burst.age < BURST_LIFETIME)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.globalAlpha = 1
      ctx.globalCompositeOperation = 'source-over'
      paintRef.current({ ctx, width, height, time, theme, reduced, pointer, bursts: activeBursts })
    }

    const stop = () => {
      if (raf) cancelAnimationFrame(raf)
      raf = 0
    }

    const frame = (now: number) => {
      raf = 0
      if (!active) return
      paintFrame(now, false)
      schedule()
    }

    const schedule = () => {
      if (!active || still || !inView || pageHidden || raf) return
      raf = requestAnimationFrame(frame)
    }

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR)
      width = Math.max(1, Math.round(root.clientWidth || window.innerWidth))
      height = Math.max(1, Math.round(root.clientHeight || window.innerHeight))
      const pixelWidth = Math.max(1, Math.round(width * dpr))
      const pixelHeight = Math.max(1, Math.round(height * dpr))
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth
        canvas.height = pixelHeight
      }
    }

    const onMove = (event: PointerEvent) => {
      const box = root.getBoundingClientRect()
      pointer.x = event.clientX - box.left
      pointer.y = event.clientY - box.top
      pointer.has = true
    }
    const onDown = (event: PointerEvent) => {
      const box = root.getBoundingClientRect()
      const x = event.clientX - box.left
      const y = event.clientY - box.top
      pointer.x = x
      pointer.y = y
      pointer.has = true
      bursts.push({ x, y, at: performance.now() })
      if (bursts.length > 4) bursts.shift()
    }

    resize()
    if (still) paintFrame(origin + STATIC_TIME * 1000, true)
    else paintFrame(performance.now(), false)

    const unbind = bindLifecycle(root, {
      onResize: () => {
        resize()
        if (still) paintFrame(0, true)
        else if (!pageHidden && inView) paintFrame(performance.now(), false)
      },
      onIntersect: (visible) => {
        inView = visible
        if (visible) schedule()
        else stop()
      },
      onPageHidden: (hidden) => {
        pageHidden = hidden
        if (hidden) stop()
        else schedule()
      },
    })
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerdown', onDown, { passive: true })
    schedule()

    return () => {
      active = false
      stop()
      unbind()
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerdown', onDown)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [still, theme, fallback])

  return { rootRef, canvasRef, fallback }
}

export function EngineSurface({
  handles,
  skinId,
  theme,
  opacity = 1,
  extraClass = '',
  className = '',
  style,
}: {
  handles: EngineHandles
  skinId: string
  theme: BackgroundTheme
  opacity?: number
  extraClass?: string
  className?: string
  style?: CSSProperties
}) {
  const { rootRef, canvasRef, fallback } = handles
  return (
    <div
      ref={rootRef}
      className={`scifi-bg-root${extraClass ? ` ${extraClass}` : ''}`}
      data-fallback={fallback ? 'true' : 'false'}
      data-skin={skinId}
      style={{ ...rootFallbackStyle(theme, fallbackGradient(skinId, theme), opacity), ...style }}
    >
      {!fallback && (
        <canvas ref={canvasRef} className={`scifi-bg-canvas${className ? ` ${className}` : ''}`} aria-hidden="true" />
      )}
    </div>
  )
}
