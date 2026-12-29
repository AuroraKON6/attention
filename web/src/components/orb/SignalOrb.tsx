import { useEffect, useRef, type CSSProperties } from 'react'
import { FULLSCREEN_VERTEX, compileProgram, hexRgb, releaseProgram } from './orbGfx'
import './SignalOrb.css'

export type SignalOrbState = 'idle' | 'listening' | 'thinking' | 'speaking'

export interface SignalOrbProps {
  state?: SignalOrbState
  /** Optional audio amplitude, 0..1. Omit for the built-in listening/speech rhythm. */
  level?: number
  /** Deep colour of the cloud, in hex. */
  color?: string
  /** Sky colour above the cloud, in hex. */
  highlight?: string
  /** Diameter in pixels, limited by the parent width. */
  size?: number
  speed?: number
  intensity?: number
  sensitivity?: number
  followPointer?: boolean
  paused?: boolean
  onClick?: () => void
  ariaLabel?: string
  className?: string
}

const MOODS: Record<SignalOrbState, [number, number, number]> = {
  idle: [0.23, 0.06, 0.0],
  listening: [0.46, 0.21, 0.35],
  thinking: [0.84, 0.94, 0.14],
  speaking: [0.87, 0.1, 1.0],
}

const ORB_FRAGMENT = `#version 300 es
precision highp float;
uniform float time;
uniform float spin;
uniform float viewport;
uniform vec3 deepTone;
uniform vec3 skyTone;
uniform vec2 pointer;
uniform vec4 mode;
out vec4 fragColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float n00 = hash21(i);
  float n10 = hash21(i + vec2(1.0, 0.0));
  float n01 = hash21(i + vec2(0.0, 1.0));
  float n11 = hash21(i + vec2(1.0, 1.0));
  return mix(mix(n00, n10, f.x), mix(n01, n11, f.x), f.y);
}

float fbm(vec2 p) {
  float sum = 0.0;
  float amp = 0.55;
  mat2 rot = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 5; i++) {
    sum += amp * valueNoise(p);
    p = rot * p * 2.03 + 17.1;
    amp *= 0.5;
  }
  return sum;
}

void main() {
  vec2 pos = (gl_FragCoord.xy / viewport) * 2.0 - 1.0;
  float energy = mode.x;
  float swirl = mode.y;
  float voice = mode.z;
  float gain = mode.w;
  float dist = length(pos);
  float radius = 0.82 + energy * 0.13 + swirl * 0.02 + 0.008 * sin(time * 1.7);
  float mask = 1.0 - smoothstep(radius - 0.014, radius, dist);
  if (mask <= 0.0) { fragColor = vec4(0.0); return; }

  vec2 q = pos / radius;
  float dome = sqrt(max(0.0, 1.0 - dot(q, q)));
  q -= pointer * (0.045 + 0.13 * dome);
  float angle = swirl * 1.1 * dome - spin + 0.16 * sin(time * 0.63);
  float cs = cos(angle), sn = sin(angle);
  vec2 twisted = vec2(cs * q.x - sn * q.y, sn * q.x + cs * q.y);
  vec2 flow = twisted * (1.0 + 0.35 * (1.0 - dome));
  flow.y += sin(flow.x * 3.1 + time * 1.25) * (0.16 + energy * 0.2);
  flow.x += 0.14 * sin(flow.y * 2.4 + time * 0.8);
  float warp = fbm(flow * 1.15 + vec2(time * 0.11, -time * 0.07));
  float veins = fbm(flow * 3.4 + warp * 1.3 - vec2(time * 0.06, time * 0.03));
  float band = flow.y + (veins - 0.5) * 0.82 + (warp - 0.5) * 0.6
    - voice * energy * (0.24 + 0.18 * cos(flow.x * 4.2 + time * 2.6));
  float tide = smoothstep(-0.55, 0.55, band);
  vec3 ink = deepTone * 0.42;
  vec3 body = mix(ink, deepTone, smoothstep(-0.7, -0.05, band));
  body = mix(body, skyTone, 0.82 * smoothstep(0.05, 0.72, band + warp * 0.35));
  float cream = smoothstep(0.34, 0.92, band + (veins - 0.5) * 0.5);
  body = mix(body, mix(skyTone, vec3(1.0), 0.85), cream * 0.88);
  float ridge = exp(-abs(band - 0.16) * 7.5) * (0.22 + 0.5 * warp);
  body = mix(body, mix(skyTone, vec3(1.0), 0.45), ridge * 0.55);
  body = mix(body, deepTone, 0.28 * (1.0 - tide) * smoothstep(0.45, -0.5, band));
  body = mix(body, vec3(1.0), 0.16 * dome * dome);
  body = pow(max(body, vec3(0.001)), vec3(1.0 / max(0.05, gain)));
  body += (hash21(gl_FragCoord.xy) - 0.5) * 0.07;
  vec3 finalColor = clamp(body, 0.0, 1.0);
  fragColor = vec4(finalColor * mask, mask);
}`

interface Settings {
  state: SignalOrbState
  level: number | undefined
  color: string
  highlight: string
  speed: number
  intensity: number
  sensitivity: number
  followPointer: boolean
  paused: boolean
}

export function SignalOrb({
  state = 'thinking',
  level,
  size = 204,
  color = '#2852f5',
  highlight = '#7ec9ff',
  speed = 1,
  intensity = 1,
  sensitivity = 1,
  followPointer = true,
  paused = false,
  onClick,
  ariaLabel,
  className = '',
}: SignalOrbProps) {
  const clickable = Boolean(onClick)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const settingsRef = useRef<Settings>({ state, level, color, highlight, speed, intensity, sensitivity, followPointer, paused })
  const syncRef = useRef<() => void>(() => {})

  useEffect(() => {
    settingsRef.current = { state, level, color, highlight, speed, intensity, sensitivity, followPointer, paused }
    syncRef.current()
  }, [state, level, color, highlight, speed, intensity, sensitivity, followPointer, paused])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return undefined
    const gl = canvas.getContext('webgl2', { antialias: false, depth: false })
    if (!gl) return undefined
    const session = String((Number(canvas.dataset.orbSession) || 0) + 1)
    canvas.dataset.orbSession = session
    const reduceQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    let onScreen = true
    let raf = 0
    let previous = 0
    let clock = 0
    let spin = 0
    let cursorX = 0
    let cursorY = 0
    let easedX = 0
    let easedY = 0
    let program: WebGLProgram | null = null
    let uniforms: Record<string, WebGLUniformLocation | null> = {}
    let [pace, swirl, voice] = MOODS[settingsRef.current.state] ?? MOODS.thinking
    let energy = 0

    const halt = () => {
      cancelAnimationFrame(raf)
      raf = 0
      previous = 0
    }

    const paint = (now: number) => {
      raf = 0
      if (!onScreen || !program) return
      const options = settingsRef.current
      const still = reduceQuery.matches || options.paused
      const delta = previous ? Math.min(0.05, (now - previous) / 1000) : 0.016
      previous = now
      const blend = still ? 1 : 1 - Math.exp(-delta * 5.2)
      const [targetPace, targetSwirl, targetVoice] = MOODS[options.state] ?? MOODS.thinking
      pace += (targetPace - pace) * blend
      swirl += (targetSwirl - swirl) * blend
      voice += (targetVoice - voice) * blend
      const speech = 0.16 + 0.68 * Math.abs(Math.sin(8 * clock) * Math.sin(5.4 * clock + 0.72))
      const signal = options.level ??
        (options.state === 'speaking' ? speech : options.state === 'listening' ? 0.19 + 0.15 * Math.sin(clock * 5) : 0)
      energy += (Math.max(0, Math.min(1, signal * options.sensitivity)) - energy) *
        (still ? 1 : 1 - Math.exp(-delta * 16))
      if (!still) {
        const step = delta * pace * options.speed
        clock += step
        if (options.state === 'thinking') spin = (spin + 0.75 * step) % (Math.PI * 2)
        else {
          const wrapped = Math.atan2(Math.sin(spin), Math.cos(spin))
          spin = wrapped * Math.exp(-delta * 3.6)
        }
      }
      gl.uniform1f(uniforms.spin, spin)
      easedX += ((options.followPointer && !still ? cursorX : 0) - easedX) * blend
      easedY += ((options.followPointer && !still ? cursorY : 0) - easedY) * blend
      gl.uniform1f(uniforms.time, clock)
      gl.uniform2f(uniforms.pointer, easedX, easedY)
      gl.uniform4f(uniforms.mode, energy, swirl, voice, options.intensity)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      if (!still) raf = requestAnimationFrame(paint)
    }

    const sync = () => {
      if (!program) return
      const options = settingsRef.current
      gl.uniform3fv(uniforms.deepTone, hexRgb(options.color, [0.16, 0.32, 0.96]))
      gl.uniform3fv(uniforms.skyTone, hexRgb(options.highlight, [0.49, 0.79, 1]))
      if (onScreen && !raf) raf = requestAnimationFrame(paint)
    }

    const resize = () => {
      if (!program) return
      const side = Math.max(1, Math.min(900, Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 2))))
      canvas.width = side
      canvas.height = side
      gl.viewport(0, 0, side, side)
      gl.uniform1f(uniforms.viewport, side)
      sync()
    }

    const boot = () => {
      if (gl.isContextLost()) return
      program = compileProgram(gl, FULLSCREEN_VERTEX, ORB_FRAGMENT)
      if (!program) return
      uniforms = {}
      for (const name of ['time', 'spin', 'viewport', 'deepTone', 'skyTone', 'pointer', 'mode']) {
        uniforms[name] = gl.getUniformLocation(program, name)
      }
      resize()
      canvas.dataset.ready = ''
    }

    const onLost = (event: Event) => {
      event.preventDefault()
      halt()
      program = null
      delete canvas.dataset.ready
    }

    const onMove = (event: PointerEvent) => {
      if (!settingsRef.current.followPointer || reduceQuery.matches) return
      const box = canvas.getBoundingClientRect()
      cursorX = ((event.clientX - box.left) / box.width) * 2 - 1
      cursorY = 1 - ((event.clientY - box.top) / box.height) * 2
    }
    const onLeave = () => { cursorX = 0; cursorY = 0 }

    const resizer = new ResizeObserver(resize)
    const visibility = new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting
      if (onScreen) sync()
      else halt()
    })
    boot()
    syncRef.current = sync
    resizer.observe(canvas)
    visibility.observe(canvas)
    reduceQuery.addEventListener('change', sync)
    canvas.addEventListener('webglcontextlost', onLost)
    canvas.addEventListener('webglcontextrestored', boot)
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerleave', onLeave)
    return () => {
      syncRef.current = () => {}
      halt()
      resizer.disconnect()
      visibility.disconnect()
      reduceQuery.removeEventListener('change', sync)
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', boot)
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerleave', onLeave)
      releaseProgram(gl, program)
      program = null
      delete canvas.dataset.ready
      window.setTimeout(() => {
        if (canvas.dataset.orbSession === session) gl.getExtension('WEBGL_lose_context')?.loseContext()
      }, 0)
    }
  }, [clickable])

  const Tag = clickable ? 'button' : 'div'
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      role={onClick ? undefined : 'img'}
      aria-label={ariaLabel ?? `Assistant ${state}`}
      onClick={onClick}
      className={`signal-orb ${className}`}
      style={{ width: size, '--so-low': color, '--so-high': highlight } as CSSProperties}
    >
      <canvas ref={canvasRef} aria-hidden="true" className="signal-orb__surface" />
    </Tag>
  )
}

export default SignalOrb
