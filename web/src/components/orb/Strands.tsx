import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { FULLSCREEN_VERTEX, compileProgram, releaseProgram } from './orbGfx'
import './Strands.css'

const PALETTE_SIZE = 7

export const STRANDS_DEFAULT_COLORS = ['#d95b56', '#ba5046', '#ffa24c', '#ffe0b3', '#93f1ff', '#3569fa', '#193d9b']

export interface StrandsProps {
  /** Colours of the strands, in order: red top edge, orange, amber, warm white core, cyan, blue, deep blue. */
  colors?: string[]
  color?: string
  accent?: string
  count?: number
  speed?: number
  amplitude?: number
  waviness?: number
  energy?: number
  thickness?: number
  spread?: number
  glow?: number
  taper?: number
  intensity?: number
  saturation?: number
  hueShift?: number
  scale?: number
  glass?: boolean
  glassSize?: number
  refraction?: number
  rim?: number
  dispersion?: number
  listening?: boolean
  level?: number
  interactive?: boolean
  clickPulse?: boolean
  intro?: boolean
  lightMode?: boolean
  opacity?: number
  maxDevicePixelRatio?: number
  className?: string
  style?: CSSProperties
}

const toRgb = (hex: string): [number, number, number] => {
  let raw = String(hex).replace('#', '').trim()
  if (raw.length === 3) raw = raw.replace(/(.)/g, '$1$1')
  const parsed = parseInt(raw.slice(0, 6), 16)
  if (!Number.isFinite(parsed)) return [1, 1, 1]
  return [((parsed >> 16) & 255) / 255, ((parsed >> 8) & 255) / 255, (parsed & 255) / 255]
}

const toHex = (rgb: number[]) =>
  '#' + rgb.map((value) => Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, '0')).join('')

const mixHex = (first: string, second: string, amount: number) => {
  const a = toRgb(first)
  const b = toRgb(second)
  return toHex(a.map((value, index) => value + (b[index] - value) * amount))
}

/** Map a user's primary / accent colour onto the seven strand roles. */
function paletteFrom(color: string, accent: string): string[] {
  return [
    mixHex(accent, color, 0.25),
    mixHex(accent, color, 0.55),
    mixHex(accent, '#ffffff', 0.22),
    mixHex('#fff7ef', accent, 0.22),
    mixHex(accent, '#ffffff', 0.62),
    color,
    mixHex(color, '#000000', 0.36),
  ]
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

const STRANDS_FRAGMENT = `#version 300 es
precision highp float;
uniform float uTime;
uniform vec2 uRes;
uniform float uLevel;
uniform vec3 uPalette[7];
uniform vec4 uLook;
uniform vec4 uMotion;
uniform vec4 uShape;
uniform vec4 uExtras;
uniform float uDispersion;
uniform float uCount;
uniform float uAmplitude;
uniform float uIntensity;
uniform float uGlassSize;
out vec4 fragColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
vec3 rgb2hsv(vec3 c) {
  vec4 k = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, k.wz), vec4(c.gb, k.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}
vec3 hsv2rgb(vec3 c) {
  vec3 p = abs(fract(c.xxx + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0);
  return c.z * mix(vec3(1.0), clamp(p - 1.0, 0.0, 1.0), c.y);
}
vec3 toned(vec3 c) {
  vec3 hsv = rgb2hsv(c);
  hsv.x = fract(hsv.x + uExtras.y);
  hsv.y = clamp(hsv.y * max(uExtras.z, 0.0), 0.0, 1.0);
  return hsv2rgb(hsv);
}

vec3 ribbonField(vec2 p, float t, float spread, float thickness, float amplitude) {
  vec3 total = vec3(0.0);
  float tap = clamp(uExtras.x, 0.0, 1.5);
  float ribbonCount = clamp(uCount, 1.0, 7.0);
  for (int i = 0; i < 7; i++) {
    float fi = float(i);
    if (fi >= ribbonCount) break;
    float lane = ribbonCount > 1.0 ? (fi - (ribbonCount - 1.0) * 0.5) / ((ribbonCount - 1.0) * 0.5) : 0.0;
    float dir = mod(fi, 2.0) < 0.5 ? 1.0 : -1.0;
    float phase = t * (0.5 + fi * 0.085) * dir + fi * 1.31;
    float wave = sin(p.x * (1.65 + fi * 0.14) + phase + lane * 1.15) * 0.23 * amplitude;
    float current = sin(p.x * 0.85 - t * 0.42 * dir + fi * 0.9) * 0.15 * amplitude;
    float center = lane * 0.6 * spread + wave + current + uMotion.y * 0.16 * lane;
    float d = abs(p.y - center);
    float edgeDist = abs(p.x - uMotion.x * 0.15);
    float taperScale = mix(1.0, 0.42 + 0.9 * exp(-edgeDist * 0.9), tap);
    float span = mix(1.0, smoothstep(1.15, 0.2, edgeDist), tap);
    float width = (0.052 + thickness * 0.028) * taperScale * (0.82 + 0.34 * sin(p.x * 2.1 + fi * 1.63 + t * 0.55));
    float core = exp(-d * d / max(width * width, 0.0004));
    float halo = exp(-d * d / max(width * width * 18.0, 0.004)) * 0.3;
    float spreadIdx = ribbonCount > 1.0 ? fi * 6.0 / (ribbonCount - 1.0) : 3.0;
    int pi = int(floor(spreadIdx + 0.5));
    total += toned(uPalette[pi]) * (core + halo) * span;
  }
  return total;
}

void main() {
  vec2 q = (gl_FragCoord.xy - 0.5 * uRes) / min(uRes.x, uRes.y) * 2.0;
  float t = uTime;
  float intro = uMotion.z;
  float pulse = uMotion.w;
  float glassOn = uLook.x;
  float level = clamp(uLevel, 0.0, 1.2);
  vec2 p = q;
  p.x -= uMotion.x * 0.12;
  p.y -= uMotion.y * 0.1;
  float radius = length(p);
  float R = 0.44 * mix(0.55, 1.0, intro) * clamp(uShape.y, 0.45, 1.4) * clamp(uGlassSize, 0.25, 2.5);
  R *= 1.0 + 0.022 * sin(t * 1.3) + level * 0.1 * pulse;
  float sphere = 1.0 - smoothstep(R - 0.014, R + 0.004, radius);
  float rn = clamp(radius / max(R, 0.001), 0.0, 1.0);
  float dome = sqrt(max(0.0, 1.0 - rn * rn));

  float amp = (0.65 + uShape.z * 0.35) * clamp(uAmplitude, 0.0, 3.0);
  float intensityK = clamp(uIntensity, 0.0, 2.5);
  float refr = clamp(uExtras.w, 0.0, 2.5);
  float disp = clamp(uDispersion, 0.0, 2.0);
  vec3 outer = ribbonField(p, t, uShape.z, uLook.z, amp) * (0.55 + 0.55 * uLook.y) * intensityK;
  vec2 bent = p * (1.0 - 0.3 * refr * sphere) + normalize(p + vec2(1e-4)) * 0.17 * refr * sphere;
  vec2 ca = vec2(disp * 0.012, -disp * 0.006) * (0.35 + 0.65 * sphere);
  float innerGain = 1.22 * intensityK;
  vec3 inner = ribbonField(bent * 1.08, t * 0.92, uShape.z, uLook.z, amp) * innerGain;
  vec3 innerR = ribbonField((bent + ca) * 1.08, t * 0.92, uShape.z, uLook.z, amp) * innerGain;
  vec3 innerB = ribbonField((bent - ca) * 1.08, t * 0.92, uShape.z, uLook.z, amp) * innerGain;
  inner = vec3(innerR.r, inner.g, innerB.b);

  vec3 darkBody = mix(vec3(0.025, 0.032, 0.07), toned(uPalette[5]) * 0.42, 0.35 + 0.25 * dome);
  vec3 lightBody = mix(vec3(0.93, 0.9, 0.86), toned(uPalette[3]), 0.32);
  vec3 glassBody = mix(darkBody, lightBody, clamp(uShape.x, 0.0, 1.0));
  float fresnel = pow(1.0 - rn, 2.4) * glassOn * clamp(uShape.w, 0.0, 2.0);
  vec3 rimTone = mix(toned(uPalette[2]), toned(uPalette[4]), 0.5);
  vec2 glint = p - vec2(-0.16, 0.22) * R;
  float spec = exp(-dot(glint, glint) * 95.0) * glassOn;
  float innerGlow = 0.5 + 0.5 * sin(t * 1.7 + p.x * 3.0 + p.y * 2.0);

  vec3 glass = glassBody * glassOn * 0.72
    + inner * glassOn * (0.52 + 0.48 * dome) * (0.85 + 0.15 * innerGlow)
    + rimTone * fresnel * 0.85
    + vec3(1.0) * spec * 0.72;
  vec3 backdrop = outer * (1.0 - sphere * glassOn * 0.84);
  vec3 col = mix(outer, glass, sphere * glassOn) + backdrop * 0.35 * sphere * glassOn;
  col += (hash21(gl_FragCoord.xy + fract(t)) - 0.5) * 0.03;

  float boost = 0.9 + 0.25 * level + 0.25 * pulse;
  col = clamp(col * boost * uLook.w, 0.0, 1.0);
  float peak = max(col.r, max(col.g, col.b));
  float alpha = clamp(peak, 0.0, 1.0);
  fragColor = vec4(min(col, vec3(alpha)), alpha);
}`

interface StrandLook {
  palette: string[]
  count: number
  speed: number
  amplitude: number
  waviness: number
  thickness: number
  glow: number
  spread: number
  intensity: number
  opacity: number
  scale: number
  glass: boolean
  glassSize: number
  rim: number
  taper: number
  hueShift: number
  saturation: number
  refraction: number
  dispersion: number
  energy: number
  listening: boolean
  level: number | undefined
  interactive: boolean
  clickPulse: boolean
  intro: boolean
  lightMode: boolean
  maxDevicePixelRatio: number
}

function speechPulse(t: number) {
  const phrase = clamp((0.6 * Math.sin(t * 2.7) + 0.5 * Math.sin(t * 1.53 + 1.2) + 0.8) / 0.5, 0, 1)
  const syllable = Math.max(0, Math.sin(t * 17 + 1.6 * Math.sin(t * 5.3)))
  const stress = 0.6 + 0.4 * Math.sin(t * 3.7 + 0.7)
  return phrase * (0.35 + 0.65 * syllable) * (0.25 + stress)
}

export function Strands({
  colors,
  color,
  accent,
  count = 3,
  speed = 1,
  amplitude = 1,
  waviness = 1,
  thickness = 1,
  glow = 1,
  taper = 1,
  spread = 1,
  hueShift = 0,
  intensity = 1,
  saturation = 1,
  opacity = 1,
  scale = 1,
  glass = true,
  refraction = 1,
  dispersion = 1,
  glassSize = 1,
  rim = 1,
  energy = 0.65,
  listening = false,
  level,
  interactive = true,
  clickPulse = true,
  intro = true,
  lightMode = false,
  maxDevicePixelRatio = 2,
  className = '',
  style,
}: StrandsProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const resolved = useMemo(
    () => colors ?? (color || accent ? paletteFrom(color ?? accent!, accent ?? color!) : STRANDS_DEFAULT_COLORS),
    [colors, color, accent],
  )
  const lookRef = useRef<StrandLook>(null as unknown as StrandLook)
  const wakeRef = useRef<(() => void) | null>(null)
  lookRef.current = {
    palette: resolved, count, speed, amplitude, waviness, thickness, glow, spread, intensity, opacity,
    scale, glass, glassSize, rim, taper, hueShift, saturation, refraction, dispersion, energy, listening,
    level, interactive, clickPulse, intro, lightMode, maxDevicePixelRatio,
  }
  const [fallback, setFallback] = useState(false)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return undefined
    const canvas = document.createElement('canvas')
    canvas.style.display = 'block'
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    canvas.setAttribute('aria-hidden', 'true')
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false })
    if (!gl) {
      setFallback(true)
      return undefined
    }
    container.appendChild(canvas)
    let program = compileProgram(gl, FULLSCREEN_VERTEX, STRANDS_FRAGMENT)
    if (!program) {
      gl.getExtension('WEBGL_lose_context')?.loseContext()
      setFallback(true)
      return undefined
    }
    const loc: Record<string, WebGLUniformLocation | null> = {}
    for (const name of ['uTime', 'uRes', 'uLevel', 'uPalette', 'uLook', 'uMotion', 'uShape', 'uExtras', 'uDispersion', 'uCount', 'uAmplitude', 'uIntensity', 'uGlassSize']) {
      loc[name] = gl.getUniformLocation(program, name)
    }
    gl.disable(gl.BLEND)
    gl.clearColor(0, 0, 0, 0)
    container.dataset.ready = ''

    const reduceQuery = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null
    const state = {
      clock: 0, speechT: 0, pace: 0, activity: 0, hover: 0, hoverTarget: 0, burst: 0,
      leanX: 0, leanY: 0, leanTargetX: 0, leanTargetY: 0, pulse: 0, pulseV: 0,
      introClock: 0, width: 0, height: 0, visible: typeof IntersectionObserver === 'undefined',
      lost: false, raf: 0, last: 0, paletteKey: '', flat: new Float32Array(PALETTE_SIZE * 3),
    }

    const resize = () => {
      const look = lookRef.current
      const dpr = Math.min(window.devicePixelRatio || 1, Math.max(0.5, look.maxDevicePixelRatio))
      const width = Math.max(1, Math.round(container.clientWidth * dpr))
      const height = Math.max(1, Math.round(container.clientHeight * dpr))
      if (width !== state.width || height !== state.height) {
        state.width = width
        state.height = height
        canvas.width = width
        canvas.height = height
      }
    }

    const syncPalette = (list: string[]) => {
      const source = list.length ? list : STRANDS_DEFAULT_COLORS
      const key = source.join(',')
      if (key === state.paletteKey) return
      state.paletteKey = key
      const rgb = source.slice(0, 8).map(toRgb)
      for (let i = 0; i < PALETTE_SIZE; i += 1) {
        const pos = rgb.length > 1 ? (i / (PALETTE_SIZE - 1)) * (rgb.length - 1) : 0
        const low = Math.floor(pos)
        const high = Math.min(low + 1, rgb.length - 1)
        const mix = pos - low
        for (let channel = 0; channel < 3; channel += 1) {
          state.flat[i * 3 + channel] = rgb[low][channel] + (rgb[high][channel] - rgb[low][channel]) * mix
        }
      }
    }

    const draw = () => {
      if (state.lost || !program) return
      const look = lookRef.current
      syncPalette(Array.isArray(look.palette) ? look.palette : [])
      gl.viewport(0, 0, state.width, state.height)
      gl.uniform2f(loc.uRes, state.width, state.height)
      gl.uniform1f(loc.uTime, state.clock)
      gl.uniform1f(loc.uLevel, clamp(state.activity, 0, 1))
      gl.uniform3fv(loc.uPalette, state.flat)
      gl.uniform4f(loc.uLook, look.glass ? 1 : 0, look.glow, look.thickness, look.opacity)
      gl.uniform4f(loc.uMotion, state.leanX, state.leanY, state.introClock, state.pulse)
      gl.uniform4f(
        loc.uShape,
        look.lightMode ? 1 : 0,
        clamp(look.scale, 0.3, 1.6),
        clamp(look.spread * (0.6 + 0.4 * look.waviness), 0.3, 1.8),
        look.rim,
      )
      gl.uniform4f(loc.uExtras, look.taper, look.hueShift / 360, look.saturation, look.refraction)
      gl.uniform1f(loc.uDispersion, look.dispersion)
      gl.uniform1f(loc.uCount, look.count)
      gl.uniform1f(loc.uAmplitude, look.amplitude)
      gl.uniform1f(loc.uIntensity, look.intensity)
      gl.uniform1f(loc.uGlassSize, look.glassSize)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }

    const halt = () => {
      if (state.raf) cancelAnimationFrame(state.raf)
      state.raf = 0
    }

    const frame = (now: number) => {
      state.raf = 0
      if (state.lost || !program || !state.visible || document.hidden) return
      const look = lookRef.current
      const dt = state.last ? clamp((now - state.last) / 1000, 0, 0.05) : 0.016
      state.last = now
      const still = Boolean(reduceQuery?.matches)
      if (look.intro && !still) state.introClock = Math.min(1, state.introClock + dt / 1.4)
      else state.introClock = 1
      state.hover += (state.hoverTarget - state.hover) * (1 - Math.exp(-dt / (state.hoverTarget > state.hover ? 0.25 : 0.6)))
      state.leanX += (state.leanTargetX - state.leanX) * (1 - Math.exp(-dt / 0.35))
      state.leanY += (state.leanTargetY - state.leanY) * (1 - Math.exp(-dt / 0.35))
      state.pulseV += (-170 * state.pulse - 14 * state.pulseV) * dt
      state.pulse += state.pulseV * dt
      state.burst *= Math.exp(-dt / 0.45)
      if (look.listening && !still) state.speechT += dt
      const voice = typeof look.level === 'number'
        ? clamp(look.level, 0, 1)
        : look.listening && !still ? speechPulse(state.speechT) : 0
      const target = Math.min(1.2, Math.max(clamp(look.energy, 0, 1), voice) + state.hover * 0.18 + state.burst)
      state.activity += (target - state.activity) * (1 - Math.exp(-dt / (target > state.activity ? 0.12 : 0.4)))
      state.pace += (Math.min(1, state.activity) - state.pace) * (1 - Math.exp(-dt / 0.8))
      if (!still) state.clock += dt * look.speed * (0.6 + 1.6 * state.pace)
      draw()
      const settled = still &&
        Math.abs(state.activity - target) < 1e-3 &&
        Math.abs(state.pulse) < 1e-3 &&
        Math.abs(state.pulseV) < 1e-3 &&
        state.burst < 1e-3 &&
        Math.abs(state.hover - state.hoverTarget) < 1e-3 &&
        Math.abs(state.leanX - state.leanTargetX) < 1e-3 &&
        Math.abs(state.leanY - state.leanTargetY) < 1e-3
      if (!settled) state.raf = requestAnimationFrame(frame)
    }

    const wake = () => {
      if (!state.raf && state.visible && !state.lost && !document.hidden) {
        state.last = 0
        state.raf = requestAnimationFrame(frame)
      }
    }
    wakeRef.current = wake

    const local = (event: PointerEvent): [number, number] => {
      const box = container.getBoundingClientRect()
      const span = Math.min(box.width, box.height) || 1
      return [
        (event.clientX - box.left - box.width / 2) / (span / 2),
        (event.clientY - box.top - box.height / 2) / (span / 2),
      ]
    }
    const onMove = (event: PointerEvent) => {
      if (!lookRef.current.interactive) return
      const [x, y] = local(event)
      state.hoverTarget = clamp(1.6 - Math.hypot(x, y), 0, 1)
      state.leanTargetX = clamp(x, -1.2, 1.2) * 0.8
      state.leanTargetY = clamp(-y, -1.2, 1.2) * 0.8
      wake()
    }
    const onLeave = () => {
      state.hoverTarget = 0
      state.leanTargetX = 0
      state.leanTargetY = 0
      wake()
    }
    const onDown = () => {
      if (!lookRef.current.clickPulse) return
      state.pulseV += 5
      state.burst = Math.min(1.2, state.burst + 0.9)
      wake()
    }
    const onLost = (event: Event) => {
      event.preventDefault()
      state.lost = true
      halt()
    }
    const onRestored = () => {
      state.lost = false
      program = compileProgram(gl, FULLSCREEN_VERTEX, STRANDS_FRAGMENT)
      if (program) {
        for (const name of ['uTime', 'uRes', 'uLevel', 'uPalette', 'uLook', 'uMotion', 'uShape', 'uExtras', 'uDispersion', 'uCount', 'uAmplitude', 'uIntensity', 'uGlassSize']) {
          loc[name] = gl.getUniformLocation(program, name)
        }
        wake()
      }
    }
    const onVisibility = () => {
      if (document.hidden) halt()
      else wake()
    }

    canvas.addEventListener('webglcontextlost', onLost)
    canvas.addEventListener('webglcontextrestored', onRestored)
    container.addEventListener('pointermove', onMove)
    container.addEventListener('pointerleave', onLeave)
    container.addEventListener('pointerdown', onDown)
    document.addEventListener('visibilitychange', onVisibility)
    const resizer = new ResizeObserver(() => { resize(); draw() })
    resizer.observe(container)
    resize()
    let intersection: IntersectionObserver | null = null
    if (typeof IntersectionObserver !== 'undefined') {
      intersection = new IntersectionObserver((entries) => {
        state.visible = entries[entries.length - 1].isIntersecting
        if (state.visible) wake()
        else halt()
      })
      intersection.observe(container)
    }
    wake()

    return () => {
      halt()
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', onRestored)
      container.removeEventListener('pointermove', onMove)
      container.removeEventListener('pointerleave', onLeave)
      container.removeEventListener('pointerdown', onDown)
      document.removeEventListener('visibilitychange', onVisibility)
      resizer.disconnect()
      intersection?.disconnect()
      if (wakeRef.current === wake) wakeRef.current = null
      releaseProgram(gl, program)
      program = null
      delete container.dataset.ready
      gl.getExtension('WEBGL_lose_context')?.loseContext()
      canvas.remove()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    wakeRef.current?.()
  })

  return (
    <div
      ref={containerRef}
      className={`strands-container ${className}`.trim()}
      style={{ ...style, ['--orb-color' as string]: color, ['--orb-highlight' as string]: accent }}
      data-orb-fallback={fallback ? '' : undefined}
    >
      {fallback && <div className="orb-fallback-gradient" aria-hidden="true" />}
    </div>
  )
}

export default Strands
