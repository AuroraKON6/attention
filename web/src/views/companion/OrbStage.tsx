import { useEffect, useRef, type RefObject } from 'react'
import type { Emotion } from '../../api/types'
import type { Voice } from './useTutor'

type RGB = [number, number, number]

interface Mood {
  speed: number
  amp: number
  scale: number
  glow: number
}

const MOODS: Record<string, Mood> = {
  neutral: { speed: 1, amp: 1, scale: 1, glow: 1 },
  encouraging: { speed: 1.18, amp: 1.15, scale: 1.04, glow: 1.2 },
  happy: { speed: 1.45, amp: 1.35, scale: 1.05, glow: 1.25 },
  thinking: { speed: 0.55, amp: 0.7, scale: 0.98, glow: 0.85 },
  surprised: { speed: 1.3, amp: 1.2, scale: 1.1, glow: 1.35 },
  concerned: { speed: 0.75, amp: 0.8, scale: 0.95, glow: 0.8 },
}

const rgba = ([r, g, b]: RGB, a: number) => `rgba(${r},${g},${b},${a})`
const mix = (a: number, b: number, t: number) => a + (b - a) * t

/**
 * Default companion presence when no .vrm is loaded: a breathing orb drawn from translucent waves. Driven in real time by `avatar_emotion` and `avatar_viseme`.
 */
export function OrbStage({
  palette,
  emotion,
  voice,
  speaking,
}: {
  palette: RGB[]
  emotion: Emotion
  voice: RefObject<Voice>
  speaking: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const props = useRef({ palette, emotion, speaking })
  props.current = { palette, emotion, speaking }

  useEffect(() => {
    const el = canvas.current!
    const ctx = el.getContext('2d')!
    let raf = 0
    let w = 0
    let h = 0
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const mood: Mood = { ...MOODS.neutral }
    const pal: RGB[] = props.current.palette.map((c) => [...c] as RGB)
    let level = 0
    let phase = 0
    let last = performance.now()

    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      w = el.clientWidth
      h = el.clientHeight
      el.width = Math.round(w * dpr)
      el.height = Math.round(h * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(el)

    const blob = (cx: number, cy: number, r: number, amp: number, t: number, k: number) => {
      ctx.beginPath()
      const N = 120
      for (let i = 0; i <= N; i++) {
        const a = (i / N) * Math.PI * 2
        const d =
          Math.sin(a * 3 + t * 1.1 + k) * 0.55 + Math.sin(a * 5 - t * 1.6 + k * 2) * 0.3 + Math.sin(a * 2 + t * 0.7 - k) * 0.4
        const rr = r + d * amp
        const x = cx + Math.cos(a) * rr
        const y = cy + Math.sin(a) * rr
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.closePath()
    }

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame)
      if (!w || !h || now - last < (reduced ? 90 : props.current.speaking ? 14 : 30)) return
      const dt = Math.min(100, now - last) / 1000
      last = now
      const p = props.current
      const target = MOODS[p.emotion] ?? MOODS.neutral
      const ease = 1 - Math.exp(-dt * 4)
      mood.speed = mix(mood.speed, target.speed, ease)
      mood.amp = mix(mood.amp, target.amp, ease)
      mood.scale = mix(mood.scale, target.scale, ease)
      mood.glow = mix(mood.glow, target.glow, ease)
      p.palette.forEach((c, i) => c.forEach((v, j) => (pal[i][j] = mix(pal[i][j], v, ease))))

      const v = voice.current
      const decayed = v ? v.level * Math.exp(-(now - v.at) / 170) : 0
      level = mix(level, Math.max(decayed, p.speaking ? 0.12 : 0), 1 - Math.exp(-dt * 18))
      phase += dt * mood.speed * (reduced ? 0 : 1)
      const t = phase

      const dark = document.documentElement.dataset.theme === 'dark'
      ctx.clearRect(0, 0, w, h)
      const [A, B, C, D] = pal
      const cx = w / 2
      const breath = reduced ? 0 : Math.sin(t * 1.15)
      const cy = h * 0.43 + breath * 1.6
      const r = Math.min(w, h) * 0.23 * mood.scale * (1 + 0.025 * breath + level * 0.055)
      const wave = mood.amp * (reduced ? 0 : 1.8 + level * 4)

      const bloom = (x: number, y: number, radius: number, color: RGB, alpha: number) => {
        const glow = ctx.createRadialGradient(x, y, 0, x, y, radius)
        glow.addColorStop(0, rgba(color, alpha))
        glow.addColorStop(1, rgba(color, 0))
        ctx.fillStyle = glow
        ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2)
      }
      // A soft pool of reflected colour separates the orb from the caption.
      ctx.save()
      ctx.translate(cx, cy + r * 1.27)
      ctx.scale(1, 0.115)
      bloom(0, 0, r * 0.94, A, dark ? 0.35 : 0.2)
      ctx.restore()
      bloom(cx - r * 0.33, cy, r * 2.05, B, (dark ? 0.32 : 0.23) * mood.glow)
      bloom(cx + r * 0.38, cy + r * 0.08, r * 1.75, D, (dark ? 0.38 : 0.23) * mood.glow)

      const sheen = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r)
      sheen.addColorStop(0, rgba(C, 0.96))
      sheen.addColorStop(0.32, rgba(B, 0.94))
      sheen.addColorStop(0.68, rgba(A, 0.98))
      sheen.addColorStop(1, rgba(D, 0.95))
      for (let i = 2; i > 0; i--) {
        blob(cx, cy, r * (1 + i * (0.07 + 0.06 * level)), wave * 1.45, t, i * 1.7)
        ctx.lineWidth = 0.85
        ctx.strokeStyle = rgba(i === 1 ? B : D, 0.33 - i * 0.085 + level * 0.27)
        ctx.stroke()
      }
      blob(cx, cy, r, wave, t, 0.6)
      ctx.fillStyle = sheen
      ctx.fill()
      ctx.save()
      ctx.clip()
      ctx.translate(cx, cy)
      ctx.scale(r, r)
      bloom(0.64, 0.21, 1.18, D, 1)
      bloom(-0.6, -0.16, 0.95, B, 0.9)
      // Overlapping translucent swells with a luminous, feathered leading edge.
      ctx.globalCompositeOperation = 'screen'
      for (let i = 0; i < 4; i++) {
        ctx.save()
        ctx.rotate(i * 1.62 + Math.sin(t * 0.72 + i) * 0.55)
        const lift = 0.22 + 0.23 * Math.sin(t + i * 2.4) - level * 0.22
        const hue = [C, B, D, C][i]
        for (let j = 0; j < 9; j++) {
          const y = lift + j * 0.032
          ctx.beginPath()
          ctx.moveTo(-1.3, y - 0.52)
          ctx.bezierCurveTo(-0.42, y + 1.04, 0.36, y - 1.06, 1.3, y + 0.16)
          ctx.lineTo(1.3, 1.3)
          ctx.lineTo(-1.3, 1.3)
          ctx.closePath()
          const silk = ctx.createLinearGradient(0, y - 0.32, 0, y + 0.48)
          silk.addColorStop(0, rgba(hue, j === 0 ? 0.27 : 0.09))
          silk.addColorStop(1, rgba(hue, 0))
          ctx.fillStyle = silk
          ctx.fill()
        }
        ctx.restore()
      }
      bloom(-0.38, -0.54, 0.55, C, 0.62)
      const rim = ctx.createRadialGradient(0, 0, 0.73, 0, 0, 1.04)
      rim.addColorStop(0, rgba(C, 0))
      rim.addColorStop(0.78, rgba(C, 0.35))
      rim.addColorStop(1, rgba(C, 0.98))
      ctx.fillStyle = rim
      ctx.fillRect(-1.2, -1.2, 2.4, 2.4)
      ctx.restore()
    }
    raf = requestAnimationFrame(frame)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [voice])

  return <canvas ref={canvas} className="orb-canvas" aria-hidden />
}
