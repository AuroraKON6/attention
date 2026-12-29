/** Small original WebGL2 helpers shared by the Attention orb skins. MIT licensed. */

export function hexRgb(value: string | undefined, fallback: [number, number, number]): [number, number, number] {
  const raw = String(value ?? '').trim().replace('#', '')
  const full = raw.length === 3 ? raw.replace(/./g, (ch) => ch + ch) : raw
  if (!/^[0-9a-f]{6}$/i.test(full)) return fallback
  const parsed = parseInt(full, 16)
  return [((parsed >> 16) & 255) / 255, ((parsed >> 8) & 255) / 255, (parsed & 255) / 255]
}

export function compileProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram | null {
  const program = gl.createProgram()
  if (!program) return null
  const attach = (type: number, source: string) => {
    const shader = gl.createShader(type)
    if (!shader) return
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  attach(gl.VERTEX_SHADER, vertexSource)
  attach(gl.FRAGMENT_SHADER, fragmentSource)
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program)
    return null
  }
  gl.useProgram(program)
  return program
}

export function releaseProgram(gl: WebGL2RenderingContext, program: WebGLProgram | null) {
  if (!program) return
  try {
    gl.useProgram(null)
    gl.deleteProgram(program)
  } catch {
    /* context already lost */
  }
}

export const FULLSCREEN_VERTEX = `#version 300 es
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`
