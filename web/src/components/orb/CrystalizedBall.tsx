import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { BALL_PRESETS, type CrystalMotion, type CrystalPresetName, type CrystalShape } from './crystalPresets'
import { FULLSCREEN_VERTEX, compileProgram, hexRgb, releaseProgram } from './orbGfx'
import type { SignalOrbState } from './SignalOrb'
import './CrystalizedBall.css'

export interface CrystalizedBallProps {
  preset?: CrystalPresetName
  color?: string
  theme?: 'dark' | 'light'
  /** Diameter of the ball as a fraction of the smaller side of the container. */
  size?: number
  strands?: number
  crackle?: number
  flares?: number
  glow?: number
  sparks?: number
  particleCount?: number
  fill?: number
  motion?: CrystalMotion
  particleShape?: CrystalShape
  depth?: number
  sway?: number
  twinkle?: number
  haze?: number
  speed?: number
  dustSpeed?: number
  interactive?: boolean
  hoverStrength?: number
  intro?: boolean
  paused?: boolean
  /** Optional voice state; drives speed/crackle/glow energy when supplied. */
  state?: SignalOrbState
  level?: number
  className?: string
  style?: CSSProperties
}

interface CrystalSettings {
  light: boolean
  tint: string
  size: number
  fill: number
  crackle: number
  glow: number
  dust: number
  speed: number
  hueMix: number
  interactive: boolean
  hoverStrength: number
  intro: boolean
  paused: boolean
  motion: number
  twinkle: number
  haze: number
  dustSpeed: number
  strands: number
  flares: number
  sparks: number
  particleShape: number
  depth: number
  sway: number
}

const CRYSTAL_FRAGMENT = `#version 300 es
precision highp float;
uniform float uTime;
uniform vec2 uRes;
uniform vec3 uDeep;
uniform vec3 uGlow;
uniform vec3 uSpark;
uniform vec4 uLook;
uniform vec4 uShape;
uniform vec4 uExtra;
uniform vec4 uForm;
uniform vec2 uPointer;
out vec4 fragColor;

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.5);
  return fract(p.x * p.y);
}
vec2 hash22(vec2 p) {
  float n = hash21(p);
  return vec2(n, hash21(p + n + 19.19));
}
void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / min(uRes.x, uRes.y);
  vec2 p = uv * 2.0;
  float fill = uLook.x, crackle = uLook.y, glow = uLook.z, intro = uLook.w;
  float depthK = clamp(uForm.x, 0.0, 1.0), sway = clamp(uForm.y, 0.0, 1.5), hazeK = clamp(uForm.z, 0.0, 1.5);
  float lightK = clamp(uForm.w, 0.0, 1.0);
  float strands = max(uExtra.x, 1.0), flares = max(uExtra.y, 0.0), sparks = max(uExtra.z, 0.0);
  float roundShape = step(0.5, uExtra.w);
  float motion = uShape.z;
  vec2 swayVec = vec2(sin(uTime * 0.43 + motion * 1.7), cos(uTime * 0.31 + motion * 1.3));
  vec2 warped = p - uPointer * 0.07 - swayVec * sway * 0.05;
  float radius = length(warped);
  float R = clamp(uShape.x, 0.3, 1.0) * (0.78 + 0.1 * fill) * mix(0.55, 1.0, intro);
  float inside = 1.0 - smoothstep(R - 0.018, R + 0.004, radius);
  float halo = exp(-max(0.0, radius - R) * 9.0) * 0.36 * glow;
  float haze = exp(-max(0.0, radius - R) * mix(5.0, 1.7, clamp(hazeK, 0.0, 1.0))) * 0.22 * glow * hazeK;
  if (inside <= 0.0 && halo <= 0.002 && haze <= 0.002) { fragColor = vec4(0.0); return; }

  float spin = uTime * (0.16 + uShape.z * 0.18) + sway * 0.09 * cos(motion * 1.3);
  float cs = cos(spin), sn = sin(spin);
  vec2 fp = vec2(cs * warped.x - sn * warped.y, sn * warped.x + cs * warped.y);
  float ang = atan(fp.y, fp.x);
  float rr = length(fp);
  vec2 gem = vec2(ang * 2.4 + rr * 2.1, rr * 5.2 - ang * 0.8);
  vec2 cell = floor(gem);
  float facetTone = hash21(cell * 1.7 + 3.1);
  vec2 jitter = hash22(cell) - 0.5;
  float edgeDist = min(min(fract(gem.x), 1.0 - fract(gem.x)), min(fract(gem.y), 1.0 - fract(gem.y)));
  float seam = smoothstep(0.0, 0.065, edgeDist + 0.03);
  float dn = clamp(radius / max(R, 0.001), 0.0, 1.0);
  float depth = sqrt(max(0.0, 1.0 - dn * dn));
  float lightDir = dot(normalize(vec2(-0.6, 0.75)), normalize(warped + vec2(0.0001)));
  float facetLight = 0.42 + 0.36 * facetTone + 0.22 * lightDir + 0.18 * jitter.x;
  float strandBand = 0.5 + 0.5 * cos(ang * strands + rr * (2.0 + strands * 0.35) + uTime * 0.24);
  float strandLine = pow(strandBand, 5.0);

  vec3 body = mix(uDeep * (0.42 + 0.3 * depthK), uDeep, facetTone);
  body += vec3(0.14, 0.12, 0.10) * lightK * (0.35 + 0.65 * facetTone);
  body = mix(body, uGlow, smoothstep(0.35, 0.95, facetTone + 0.25 * depth) * (0.55 + 0.45 * fill));
  body = mix(body, uSpark, pow(max(facetLight, 0.0), 3.2) * 0.55 * crackle);
  body += mix(uGlow, uSpark, 0.35) * strandLine * 0.32 * (0.35 + 0.65 * fill);
  float flareWave = pow(max(0.0, 1.0 - abs(fract(ang * 0.15915 + 0.11) * 2.0 - 1.0)), 6.0);
  float flareBand = smoothstep(R * 0.35, R, radius) * (1.0 - smoothstep(R, R + 0.035, radius));
  body += mix(uGlow, vec3(1.0), 0.45) * flareWave * flareBand * 0.85 * flares;
  body *= mix(1.0, 0.55 + 0.7 * depth, depthK) * (0.72 + 0.34 * seam);
  body += uGlow * exp(-radius * radius * 4.6) * 0.55 * glow;
  float rim = smoothstep(R - 0.08, R, radius);
  body = mix(body, mix(uGlow, vec3(1.0), 0.35), rim * 0.6);
  vec2 specPos = vec2(-0.24 + 0.05 * depthK, 0.26 - 0.04 * sway) * R;
  float spec = exp(-dot(warped - specPos, warped - specPos) * 34.0);
  body += vec3(1.0) * spec * 0.55;

  float dust = 0.0;
  float dustTune = clamp(uShape.w, 0.0, 2.5);
  float twinkleGain = mix(0.2, 1.5, clamp(dustTune * 0.5, 0.0, 1.0));
  vec2 drift = vec2(sin(motion * 1.7 + uTime * 0.3), cos(motion * 1.3 + uTime * 0.24)) * (0.55 + 0.85 * sway);
  for (int layer = 0; layer < 3; layer++) {
    float fl = float(layer);
    vec2 dp = fp * (4.0 + fl * 2.5) + drift * (0.25 + fl * 0.2) * (0.4 + uShape.z * 0.3);
    dp += vec2(uTime * (0.05 + fl * 0.03), -uTime * (0.08 + fl * 0.04));
    vec2 dcell = floor(dp);
    vec2 dpos = hash22(dcell + fl * 7.7);
    vec2 dd = fract(dp) - dpos;
    float d = mix(max(abs(dd.x), abs(dd.y)) * 1.9, length(dd), roundShape);
    float twinkle = 0.5 + 0.5 * sin(uTime * (1.3 + fl * 0.6) * (0.5 + dustTune) + dpos.x * 6.2831);
    dust += exp(-d * 16.0) * twinkleGain * (0.35 + 0.65 * twinkle) * (0.62 - fl * 0.14);
  }
  dust *= smoothstep(R * 0.98, R * 0.45, radius) * glow * uShape.y;
  body += mix(uSpark, vec3(1.0), 0.4) * dust * 1.4;
  float sheen = 0.5 + 0.5 * sin(uTime * 1.8 + radius * 11.0 + ang * 2.0);
  body += mix(uSpark, vec3(1.0), 0.5) * sheen * 0.095 * dustTune * (1.0 - smoothstep(R * 0.3, R, radius));
  float sparkCell = hash21(floor(fp * 17.0) + 5.3);
  float sparkDot = smoothstep(0.985 - sparks * 0.055, 0.997, sparkCell) * smoothstep(R * 1.02, R * 0.72, radius);
  body += mix(uSpark, vec3(1.0), 0.6) * sparkDot * 1.15 * clamp(sparks, 0.0, 1.5);
  body = clamp(body, 0.0, 1.0);

  vec3 col = body * inside + uGlow * halo * (1.0 - inside) + uGlow * haze * (1.0 - inside);
  float alpha = clamp(inside + max(halo, haze) * (1.0 - inside), 0.0, 1.0);
  fragColor = vec4(col, alpha);
}`

const STATE_ENERGY: Record<SignalOrbState, number> = { idle: 0.18, listening: 0.45, thinking: 0.55, speaking: 0.9 }
const STATE_SPEED: Record<SignalOrbState, number> = { idle: 0.78, listening: 1, thinking: 1.12, speaking: 1.28 }
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

function lighten(hex: string, amount: number): string {
  const raw = hex.replace('#', '')
  if (!/^[0-9a-f]{6}$/i.test(raw)) return '#ffffff'
  const value = parseInt(raw, 16)
  const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255]
  return '#' + channels.map((channel) => Math.round(channel + (255 - channel) * amount).toString(16).padStart(2, '0')).join('')
}

interface Engine {
  wake: () => void
  dispose: () => void
}

function createEngine(container: HTMLDivElement, read: () => CrystalSettings): Engine | null {
  const canvas = document.createElement('canvas')
  canvas.style.display = 'block'
  canvas.style.width = '100%'
  canvas.style.height = '100%'
  canvas.setAttribute('aria-hidden', 'true')
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false })
  if (!gl) return null
  container.appendChild(canvas)
  let program = compileProgram(gl, FULLSCREEN_VERTEX, CRYSTAL_FRAGMENT)
  if (!program) {
    canvas.remove()
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return null
  }
  const loc: Record<string, WebGLUniformLocation | null> = {}
  for (const name of ['uTime', 'uRes', 'uDeep', 'uGlow', 'uSpark', 'uLook', 'uShape', 'uExtra', 'uForm', 'uPointer']) {
    loc[name] = gl.getUniformLocation(program, name)
  }
  const reduceQuery = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null
  const state = {
    time: 0, intro: 0, last: 0, raf: 0, width: 1, height: 1,
    visible: typeof IntersectionObserver === 'undefined', hidden: document.hidden, lost: false,
    pointerX: 0, pointerY: 0, targetX: 0, targetY: 0, pulse: 0,
  }
  container.dataset.ready = ''

  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const width = Math.max(1, Math.round(container.clientWidth * dpr))
    const height = Math.max(1, Math.round(container.clientHeight * dpr))
    if (width !== state.width || height !== state.height) {
      state.width = width
      state.height = height
      canvas.width = width
      canvas.height = height
    }
  }

  const draw = () => {
    if (state.lost || !program) return
    const cfg = read()
    const deep = hexRgb(cfg.tint, [0.95, 0.36, 0.82])
    const glow = hexRgb(lighten(cfg.tint, 0.45), [1, 0.8, 0.92])
    const spark = hexRgb(cfg.light ? '#ffffff' : lighten(cfg.tint, 0.72), [1, 1, 1])
    gl.viewport(0, 0, state.width, state.height)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.uniform1f(loc.uTime, state.time)
    gl.uniform2f(loc.uRes, state.width, state.height)
    gl.uniform3fv(loc.uDeep, deep)
    gl.uniform3fv(loc.uGlow, glow)
    gl.uniform3fv(loc.uSpark, spark)
    gl.uniform4f(loc.uLook, cfg.fill, cfg.crackle, cfg.glow, state.intro)
    gl.uniform4f(loc.uShape, cfg.size, clamp(cfg.dust / 18000, 0.2, 1.2), cfg.motion * 0.6 + cfg.hueMix, cfg.twinkle + cfg.dustSpeed * 0.5)
    gl.uniform4f(loc.uExtra, clamp(cfg.strands, 1, 12), clamp(cfg.flares, 0, 2), clamp(cfg.sparks, 0, 2), cfg.particleShape)
    gl.uniform4f(loc.uForm, clamp(cfg.depth, 0, 1), clamp(cfg.sway, 0, 1.5), clamp(cfg.haze, 0, 1.5), cfg.light ? 1 : 0)
    gl.uniform2f(loc.uPointer, state.pointerX, state.pointerY)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  const halt = () => {
    if (state.raf) cancelAnimationFrame(state.raf)
    state.raf = 0
    state.last = 0
  }

  const frame = (now: number) => {
    state.raf = 0
    if (state.lost || state.hidden || !state.visible) return
    const cfg = read()
    const dt = state.last ? clamp((now - state.last) / 1000, 0, 0.05) : 0.016
    state.last = now
    const still = Boolean(reduceQuery?.matches) || cfg.paused
    if (!still) {
      state.time += dt * cfg.speed
      state.pulse *= Math.exp(-dt * 2.4)
    }
    state.intro = cfg.intro
      ? Math.min(1, state.intro + dt * 2.6)
      : 1
    state.pointerX += (state.targetX - state.pointerX) * (1 - Math.exp(-dt * 6))
    state.pointerY += (state.targetY - state.pointerY) * (1 - Math.exp(-dt * 6))
    draw()
    if (!still) state.raf = requestAnimationFrame(frame)
  }

  const wake = () => {
    if (state.lost || state.hidden || !state.visible || !program) return
    resize()
    if (!state.raf) {
      state.last = 0
      state.raf = requestAnimationFrame(frame)
    }
  }

  const localPoint = (event: PointerEvent): [number, number] => {
    const box = container.getBoundingClientRect()
    const span = Math.min(box.width, box.height) || 1
    return [
      ((event.clientX - box.left - box.width / 2) / (span / 2)) * 0.5,
      (-(event.clientY - box.top - box.height / 2) / (span / 2)) * 0.5,
    ]
  }
  const onMove = (event: PointerEvent) => {
    const cfg = read()
    if (!cfg.interactive) return
    const [x, y] = localPoint(event)
    state.targetX = clamp(x, -0.7, 0.7) * cfg.hoverStrength
    state.targetY = clamp(y, -0.7, 0.7) * cfg.hoverStrength
    wake()
  }
  const onLeave = () => { state.targetX = 0; state.targetY = 0; wake() }
  const onDown = () => { state.pulse = Math.min(1, state.pulse + 0.6); wake() }
  const onLost = (event: Event) => { event.preventDefault(); state.lost = true; halt(); program = null; delete container.dataset.ready }
  const onRestored = () => {
    state.lost = false
    program = compileProgram(gl, FULLSCREEN_VERTEX, CRYSTAL_FRAGMENT)
    if (program) { container.dataset.ready = ''; wake() }
  }
  const onVisibility = () => {
    state.hidden = document.hidden
    if (state.hidden) halt()
    else wake()
  }

  const resizer = new ResizeObserver(() => { resize(); draw() })
  resizer.observe(container)
  let intersection: IntersectionObserver | null = null
  if (typeof IntersectionObserver !== 'undefined') {
    intersection = new IntersectionObserver((entries) => {
      state.visible = entries[entries.length - 1].isIntersecting
      if (state.visible) wake()
      else halt()
    })
    intersection.observe(container)
  }
  canvas.addEventListener('webglcontextlost', onLost)
  canvas.addEventListener('webglcontextrestored', onRestored)
  container.addEventListener('pointermove', onMove)
  container.addEventListener('pointerleave', onLeave)
  container.addEventListener('pointerdown', onDown)
  document.addEventListener('visibilitychange', onVisibility)
  reduceQuery?.addEventListener?.('change', wake)
  resize()
  draw()
  wake()

  const dispose = () => {
    halt()
    container.removeEventListener('pointermove', onMove)
    container.removeEventListener('pointerleave', onLeave)
    container.removeEventListener('pointerdown', onDown)
    document.removeEventListener('visibilitychange', onVisibility)
    reduceQuery?.removeEventListener?.('change', wake)
    resizer.disconnect()
    intersection?.disconnect()
    canvas.removeEventListener('webglcontextlost', onLost)
    canvas.removeEventListener('webglcontextrestored', onRestored)
    releaseProgram(gl, program)
    program = null
    delete container.dataset.ready
    try { gl.getExtension('WEBGL_lose_context')?.loseContext() } catch { /* context already gone */ }
    canvas.remove()
  }
  return { wake, dispose }
}

export function CrystalizedBall({
  preset = 'plasma',
  color,
  theme = 'dark',
  size = 0.7,
  strands,
  crackle,
  flares,
  glow,
  sparks,
  particleCount,
  fill,
  motion,
  particleShape,
  depth,
  sway,
  twinkle,
  haze,
  speed,
  dustSpeed,
  interactive = true,
  hoverStrength = 0.7,
  intro = true,
  paused = false,
  state,
  level,
  className = '',
  style,
}: CrystalizedBallProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const engineRef = useRef<Engine | null>(null)
  const settingsRef = useRef<CrystalSettings | null>(null)
  const [fallback, setFallback] = useState(false)

  const base = BALL_PRESETS[preset] ?? BALL_PRESETS.plasma
  const tint = color ?? base.color
  const light = theme === 'light'
  const energy = state ? clamp(level ?? STATE_ENERGY[state], 0, 1) : 0
  const pace = state ? STATE_SPEED[state] * (0.85 + 0.3 * energy) : 1
  const settings: CrystalSettings = {
    light,
    tint,
    size,
    fill: fill ?? base.fill,
    crackle: crackle ?? clamp(base.crackle + (state ? energy * 0.3 : 0), 0, 1.25),
    glow: glow ?? clamp(base.glow * (state ? 0.9 + 0.4 * energy : 1), 0, 1.6),
    dust: particleCount ?? base.particleCount,
    speed: (speed ?? 1) * pace * 0.62,
    hueMix: (motion ?? base.motion) === 'orbit' ? 1 : (motion ?? base.motion) === 'fall' ? 0.5 : 0.2,
    interactive,
    hoverStrength,
    intro,
    paused,
    motion: (motion ?? base.motion) === 'orbit' ? 3 : (motion ?? base.motion) === 'fall' ? 1 : (motion ?? base.motion) === 'drift' ? 2 : 0,
    twinkle: twinkle ?? base.twinkle,
    haze: haze ?? base.haze,
    dustSpeed: dustSpeed ?? clamp(base.dustSpeed * (state ? 0.85 + 0.35 * energy : 1), 0, 2.5),
    strands: clamp(strands ?? base.strands, 1, 12),
    flares: clamp(flares ?? base.flares, 0, 2),
    sparks: clamp(sparks ?? base.sparks, 0, 2),
    particleShape: (particleShape ?? base.particleShape) === 'round' ? 1 : 0,
    depth: clamp(depth ?? base.depth, 0, 1),
    sway: clamp(sway ?? base.sway, 0, 1.5),
  }
  settingsRef.current = settings

  useEffect(() => {
    engineRef.current?.wake()
  })

  useEffect(() => {
    const container = containerRef.current
    if (!container) return undefined
    const engine = createEngine(container, () => settingsRef.current ?? settings)
    if (!engine) {
      setFallback(true)
      return undefined
    }
    engineRef.current = engine
    return () => {
      engineRef.current = null
      engine.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div
      ref={containerRef}
      className={`crystalized-ball ${className}`.trim()}
      style={{ ...style, ['--orb-color' as string]: tint, ['--orb-highlight' as string]: color ?? tint }}
      data-orb-fallback={fallback ? '' : undefined}
    >
      {fallback && <div className="orb-fallback-gradient" aria-hidden="true" />}
    </div>
  )
}

export default CrystalizedBall
