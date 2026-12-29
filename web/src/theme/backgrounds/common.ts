import { useEffect, useState, type CSSProperties } from 'react'
import type { BackgroundTheme } from './types'

export const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

export const smoother = (value: number): number => {
  const x = clamp(value, 0, 1)
  return x * x * x * (x * (x * 6 - 15) + 10)
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  } catch {
    return false
  }
}

/** Combines the explicit layer prop with the OS preference, including live changes. */
export function useStillMotion(reducedMotion?: boolean): boolean {
  const [systemStill, setSystemStill] = useState(() => prefersReducedMotion())
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined
    let query: MediaQueryList
    try {
      query = window.matchMedia('(prefers-reduced-motion: reduce)')
    } catch {
      return undefined
    }
    const update = () => setSystemStill(query.matches)
    update()
    query.addEventListener?.('change', update)
    return () => query.removeEventListener?.('change', update)
  }, [])
  return Boolean(reducedMotion) || systemStill
}

export function parseColor(value: string | undefined, fallback: [number, number, number] = [1, 1, 1]): [number, number, number] {
  const text = String(value ?? '').trim()
  if (!text) return fallback
  const hex = /^#?([\da-f]{3}|[\da-f]{6})$/i.exec(text)
  if (hex) {
    const full = hex[1].length === 3 ? hex[1].replace(/./g, (digit) => digit + digit) : hex[1]
    return [0, 2, 4].map((index) => parseInt(full.slice(index, index + 2), 16) / 255) as [number, number, number]
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text)
  if (rgb) {
    return [clamp(parseFloat(rgb[1]) / 255, 0, 1), clamp(parseFloat(rgb[2]) / 255, 0, 1), clamp(parseFloat(rgb[3]) / 255, 0, 1)]
  }
  return fallback
}

/** Probes WebGL2 on a throwaway context and immediately releases it. Never throws. */
export function probeWebGL2(): boolean {
  if (typeof document === 'undefined') return false
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2')
    if (!gl) return false
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return true
  } catch {
    return false
  }
}

export function acquireWebGL2(canvas: HTMLCanvasElement, attrs?: WebGLContextAttributes): WebGL2RenderingContext | null {
  if (!probeWebGL2()) return null
  try {
    return (canvas.getContext('webgl2', attrs) as WebGL2RenderingContext | null) ?? null
  } catch {
    return null
  }
}

export function releaseWebGL(gl: WebGL2RenderingContext | null | undefined): void {
  if (!gl) return
  try {
    if (!gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext()
  } catch {
    /* context teardown must stay silent */
  }
}

export interface LifecycleHandlers {
  onResize: () => void
  onIntersect: (visible: boolean) => void
  onPageHidden: (hidden: boolean) => void
}

/** Registers ResizeObserver, IntersectionObserver and visibilitychange; returns a full cleanup. */
export function bindLifecycle(element: Element, handlers: LifecycleHandlers): () => void {
  let resize: ResizeObserver | null = null
  let intersection: IntersectionObserver | null = null
  try {
    resize = new ResizeObserver(() => handlers.onResize())
    resize.observe(element)
  } catch {
    resize = null
  }
  try {
    intersection = new IntersectionObserver((entries) => {
      handlers.onIntersect(entries.some((entry) => entry.isIntersecting))
    })
    intersection.observe(element)
  } catch {
    intersection = null
  }
  const onVisibility = () => handlers.onPageHidden(document.hidden)
  document.addEventListener('visibilitychange', onVisibility)
  return () => {
    resize?.disconnect()
    intersection?.disconnect()
    document.removeEventListener('visibilitychange', onVisibility)
  }
}

export function rootFallbackStyle(theme: BackgroundTheme, gradient: string, opacity = 1): CSSProperties {
  return {
    background: gradient,
    opacity: clamp(opacity, 0, 1),
    backgroundColor: theme === 'light' ? '#FAF9F5' : '#1A1917',
  }
}

export function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader
  gl.deleteShader(shader)
  return null
}

export function linkProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram | null {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource)
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
  const program = gl.createProgram()
  if (!vertex || !fragment || !program) {
    if (vertex) gl.deleteShader(vertex)
    if (fragment) gl.deleteShader(fragment)
    if (program) gl.deleteProgram(program)
    return null
  }
  gl.attachShader(program, vertex)
  gl.attachShader(program, fragment)
  gl.linkProgram(program)
  gl.deleteShader(vertex)
  gl.deleteShader(fragment)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program)
    return null
  }
  return program
}

export function uniformLocations(gl: WebGL2RenderingContext, program: WebGLProgram, names: string[]): Record<string, WebGLUniformLocation | null> {
  const locations: Record<string, WebGLUniformLocation | null> = {}
  for (const name of names) locations[name] = gl.getUniformLocation(program, name)
  return locations
}
