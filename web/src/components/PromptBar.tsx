import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties,
  type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { Check, ChevronDown, Mic, Plus, X } from 'lucide-react'
import { useMedia } from '../lib/hooks'
import '../styles/prompt-bar.css'

interface Choice { key: string; name: string; icon?: ReactNode; description?: string; tag?: string }
type MenuKind = 'at' | 'slash' | 'effort' | 'model'
interface OpenMenu { kind: MenuKind; start?: number; end?: number }
const MENU_LABELS: Record<MenuKind, string> = { at: '检索范围', slash: '快捷指令', model: '回答模型', effort: '思考深度' }

export interface PromptBarProps {
  value: string; onValueChange: (text: string) => void
  sources: Choice[]; scope: string; onScopeChange: (key: string) => void
  commands: Choice[]; models: Choice[]; model: string; onModelChange: (key: string) => void
  efforts: string[]; effort: number; onEffortChange: (index: number) => void
  onDictate?: (signal: AbortSignal) => Promise<string>
  busy: boolean; onSend: () => void; onStop: () => void
  background?: string; color?: string; menuBackground?: string; sparkColor?: string
  inputClassName?: string; placeholder?: string; autoFocus?: boolean
  inputRef?: RefObject<HTMLTextAreaElement | null>; className?: string
  /** Optional minimal agent source accessory rendered inside the field. */
  agentPanel?: ReactNode
}

/* ---------- Warm glass shimmer (original WebGL2 shader, no external assets) ---------- */

const GLASS_VERTEX = `#version 300 es
out vec2 vUv;
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = corner;
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`

const GLASS_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
uniform float time;
uniform float power;
uniform vec3 accent;
out vec4 outro;
float speck(vec2 cell) {
  vec3 mixer = fract(vec3(cell.xyx) * vec3(0.1031, 0.1030, 0.0973));
  mixer += dot(mixer, mixer.yzx + 33.33);
  return fract((mixer.x + mixer.y) * mixer.z);
}
float rippleNoise(vec2 p) {
  vec2 room = floor(p);
  vec2 corner = fract(p);
  corner = corner * corner * (3.0 - 2.0 * corner);
  float a = speck(room), b = speck(room + vec2(1.0, 0.0));
  float c = speck(room + vec2(0.0, 1.0)), d = speck(room + vec2(1.0, 1.0));
  return mix(mix(a, b, corner.x), mix(c, d, corner.x), corner.y);
}
void main() {
  vec2 uv = vUv;
  float horizon = smoothstep(1.0, 0.0, uv.y);
  float edge = pow(abs(uv.x * 2.0 - 1.0), 2.4);
  float arch = (uv.y + 0.18) / (0.34 + edge * 0.42 + power * 0.12);
  float wave = sin(arch * 5.4 + time * 1.15 + sin(uv.x * 5.0 - time * 0.6) * 0.9);
  float bands = 0.5 + 0.5 * wave;
  float sheen = pow(bands, 6.0);
  float drift = rippleNoise(vec2(uv.x * 5.0 + time * 0.22, uv.y * 3.2 - time * 0.14));
  float shimmer = sheen * (0.42 + 0.35 * drift) + 0.12 * drift;
  float strength = (0.2 + shimmer * 0.9) * (1.0 + power * 0.6);
  float falloff = exp(-arch * 1.55) * (1.0 - smoothstep(0.55, 1.0, uv.y)) * horizon;
  vec3 warm = mix(accent * vec3(0.78, 0.44, 0.26), accent, smoothstep(0.0, 0.75, strength));
  warm = mix(warm, vec3(1.0, 0.94, 0.87), smoothstep(0.75, 1.6, strength));
  float alpha = clamp(strength * falloff * 1.25, 0.0, 1.0);
  alpha += (speck(gl_FragCoord.xy) - 0.5) * 0.09 * smoothstep(0.0, 0.2, alpha);
  outro = vec4(warm, clamp(alpha, 0.0, 1.0));
}`

function parseAccent(canvas: HTMLCanvasElement): [number, number, number] {
  const match = getComputedStyle(canvas).color.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/)
  if (!match) return [217, 119, 87]
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function WarmGlass({ charge, reduce, sparkColor }: {
  charge: RefObject<number>; reduce: boolean; sparkColor: string
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return undefined
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, antialias: false, depth: false })
    if (!gl) return undefined
    const still = reduce
    let raf = 0, previous = 0, clock = 0, energy = 0
    let onScreen = false
    let program: WebGLProgram | null = null
    let uTime: WebGLUniformLocation | null = null
    let uPower: WebGLUniformLocation | null = null
    charge.current = still ? 0 : 1

    const build = () => {
      const next = gl.createProgram()
      if (!next) return false
      const addShader = (type: number, source: string) => {
        const shader = gl.createShader(type)
        if (!shader) return
        gl.shaderSource(shader, source); gl.compileShader(shader)
        gl.attachShader(next, shader); gl.deleteShader(shader)
      }
      addShader(gl.VERTEX_SHADER, GLASS_VERTEX)
      addShader(gl.FRAGMENT_SHADER, GLASS_FRAGMENT)
      gl.linkProgram(next)
      if (!gl.getProgramParameter(next, gl.LINK_STATUS)) { gl.deleteProgram(next); return false }
      program = next
      gl.useProgram(program)
      uTime = gl.getUniformLocation(program, 'time')
      uPower = gl.getUniformLocation(program, 'power')
      const [r, g, b] = parseAccent(canvas)
      gl.uniform3f(gl.getUniformLocation(program, 'accent'), r / 255, g / 255, b / 255)
      canvas.dataset.ready = 'true'
      return true
    }

    const render = (now: number) => {
      if (!onScreen || !program) return
      const delta = previous ? Math.min((now - previous) / 1000, 0.05) : 0
      previous = now
      charge.current *= Math.exp(-3.4 * delta)
      energy += (charge.current - energy) * (1 - Math.exp(-11 * delta))
      clock += delta * (0.55 + energy * 0.85)
      gl.uniform1f(uTime, clock)
      gl.uniform1f(uPower, energy)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }

    const frame = (now: number) => {
      raf = 0
      if (!onScreen || !program) return
      render(now)
      if (!still) raf = requestAnimationFrame(frame)
    }

    const sync = () => {
      cancelAnimationFrame(raf)
      raf = 0; previous = 0
      if (!program || !onScreen || document.hidden) return
      if (still) { render(performance.now()); return }
      raf = requestAnimationFrame(frame)
    }

    const onLost = (event: Event) => {
      event.preventDefault(); cancelAnimationFrame(raf); raf = 0
      program = null; delete canvas.dataset.ready
    }
    const onRestored = () => { if (build()) sync() }
    const observer = new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting
      if (onScreen) sync()
      else { cancelAnimationFrame(raf); raf = 0 }
    })
    observer.observe(canvas)
    document.addEventListener('visibilitychange', sync)
    canvas.addEventListener('webglcontextlost', onLost)
    canvas.addEventListener('webglcontextrestored', onRestored)
    if (build()) sync()

    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', sync)
      delete canvas.dataset.ready
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', onRestored)
      cancelAnimationFrame(raf)
      gl.useProgram(null)
      if (program) gl.deleteProgram(program)
      program = null
    }
  }, [charge, reduce, sparkColor])

  return <canvas ref={canvasRef} className="prompt-bar__light" width={1520} height={200} data-on="" aria-hidden="true" />
}

/* ---------- Send/stop glyph morph ---------- */

const ARROW_OUTLINE = [12, 4, 19, 11, 12.35, 4.35, 12.35, 20, 11.65, 20, 11.65, 4.35, 5, 11]
const STOP_OUTLINE = [12, 6, 18, 6, 18, 12, 18, 18, 6, 18, 6, 12, 6, 6]
const MORPH_MS = 240, SQUASH = 0.12, TILT = 8

function easeOutQuint(x: number) {
  let low = 0, high = 1
  for (let step = 0; step < 14; step += 1) {
    const mid = (low + high) / 2
    const curve = 3 * mid * (1 - mid) * (0.77 * (1 - mid) + 0.175 * mid) + mid ** 3
    if (curve < x) low = mid
    else high = mid
  }
  const t = (low + high) / 2
  return t * t * (3 - 2 * t)
}

function SendGlyph({ busy, reduce }: { busy: boolean; reduce: boolean }) {
  const pathRef = useRef<SVGPathElement>(null)
  const progressRef = useRef(0)

  useLayoutEffect(() => {
    const from = progressRef.current
    const target = Number(busy)
    const startedAt = performance.now()
    let raf = 0
    const paint = (now: number) => {
      const linear = reduce || from === target ? 1 : Math.max(0, (now - startedAt) / MORPH_MS)
      const t = progressRef.current = linear >= 1 ? target : from + (target - from) * easeOutQuint(linear)
      const coordinates = ARROW_OUTLINE.map((value, index) =>
        (value + (STOP_OUTLINE[index] - value) * t).toFixed(2)).join(' ')
      const node = pathRef.current
      if (node) {
        node.setAttribute('d', 'M' + coordinates + 'Z')
        const pulse = Math.sin(Math.PI * t)
        const scale = 1 - SQUASH * pulse
        const svg = node.ownerSVGElement
        if (svg) {
          svg.style.transform = linear >= 1
            ? '' : `rotate(${(busy ? TILT : -TILT) * pulse}deg) scale(${scale}, ${1 / scale})`
        }
      }
      if (linear < 1) raf = requestAnimationFrame(paint)
    }
    paint(startedAt)
    return () => cancelAnimationFrame(raf)
  }, [busy, reduce])

  return (
    <svg className="prompt-bar__glyph" viewBox="0 0 24 24" fill="currentColor"
      stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
      <path ref={pathRef} />
    </svg>
  )
}

/* ---------- PromptBar ---------- */

export function PromptBar({
  value, onValueChange, sources, scope, onScopeChange, commands, models, model, onModelChange,
  efforts, effort, onEffortChange, onDictate, busy, onSend, onStop, background, color,
  menuBackground, sparkColor = '#d97757', inputClassName = '', placeholder, autoFocus,
  inputRef, className = '', agentPanel,
}: PromptBarProps) {
  const reduce = useMedia('(prefers-reduced-motion: reduce)')
  const rootRef = useRef<HTMLDivElement>(null)
  const localInputRef = useRef<HTMLTextAreaElement>(null)
  const input = inputRef ?? localInputRef
  const menuRef = useRef<HTMLDivElement>(null)
  const chargeRef = useRef(0)
  const listenRef = useRef<AbortController | null>(null)
  const [menu, setMenu] = useState<OpenMenu | undefined>(undefined)
  const [cursor, setCursor] = useState(0)
  const [listening, setListening] = useState(false)
  const listId = useId()

  const menuKind = menu?.kind
  const chip = sources.find((source) => source.key === scope && source.key !== 'all')
  const selectedModel = models.find((entry) => entry.key === model) ?? models[0]
  const maxed = effort === efforts.length - 1
  const query = menu?.start == null ? '' : value.slice(menu.start + 1, menu.end).toLowerCase()
  const pool: Choice[] = menuKind === 'at' ? sources : menuKind === 'slash' ? commands : menuKind === 'model' ? models : []
  const rows = pool.filter((row) => row.name.toLowerCase().includes(query))
  const active = Math.min(cursor, rows.length - 1)
  const focusInput = () => input.current?.focus({ preventScroll: true })
  const closeMenu = () => setMenu(undefined)

  useLayoutEffect(() => {
    const textarea = input.current
    if (!textarea) return undefined
    const resize = () => {
      textarea.style.height = '0px'
      const height = textarea.scrollHeight
      textarea.style.height = Math.min(22 * 5, height) + 'px'
      textarea.style.overflowY = height > 22 * 5 ? 'auto' : 'hidden'
    }
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [input, value])

  useLayoutEffect(() => {
    const popup = menuRef.current
    if (!popup) return
    if (menuKind === 'effort') {
      popup.querySelector<HTMLElement>('[role=slider]')?.focus({ preventScroll: true })
      return
    }
    const row = popup.querySelector<HTMLElement>('[aria-selected=true]')
    const glow = popup.querySelector<HTMLElement>('.prompt-bar__glow')
    if (!row || !glow) return
    const top = row.offsetTop, height = row.offsetHeight
    if (top < popup.scrollTop) popup.scrollTop = top
    if (top + height > popup.scrollTop + popup.clientHeight) popup.scrollTop = top + height - popup.clientHeight
    Object.assign(glow.style, { top: top + 'px', height: height + 'px', opacity: 1 })
  }, [active, menuKind, query])

  useEffect(() => {
    if (!menuKind) return undefined
    const onOutside = (event: Event) => {
      if (!rootRef.current?.contains(event.target as Node)) setMenu(undefined)
    }
    document.addEventListener('pointerdown', onOutside)
    return () => document.removeEventListener('pointerdown', onOutside)
  }, [menuKind])

  useEffect(() => () => listenRef.current?.abort(), [])

  function toggle(next: MenuKind) {
    setCursor(next === 'model' ? Math.max(0, models.indexOf(selectedModel)) : 0)
    setMenu(menuKind === next ? undefined : { kind: next })
    if (next !== 'effort' || menuKind === next) focusInput()
  }

  function pick(row: Choice) {
    if (menuKind === 'model') onModelChange(row.key)
    if (menuKind === 'at') onScopeChange(row.key)
    if (menu?.start != null) {
      const prefix = value.slice(0, menu.start) + (menuKind === 'slash' ? row.description + ' ' : '')
      onValueChange(prefix + value.slice(menu.end))
      requestAnimationFrame(() => input.current?.setSelectionRange(prefix.length, prefix.length))
    }
    closeMenu()
    focusInput()
  }

  function handleEdit(element: HTMLTextAreaElement) {
    const caret = element.selectionStart
    const token = /(?:^|\s)([@/])([\p{L}\d_-]*)$/u.exec(element.value.slice(0, caret))
    onValueChange(element.value)
    setMenu(token ? { kind: token[1] === '@' ? 'at' : 'slash', start: caret - token[2].length - 1, end: caret } : undefined)
    setCursor(0)
    if (maxed && !reduce) chargeRef.current = Math.min(1, chargeRef.current + 0.38)
  }

  function submit() {
    closeMenu()
    if (!busy && value.trim()) onSend()
    focusInput()
  }

  function onInputKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.shiftKey) return
    if (menuKind && event.key === 'Escape') closeMenu()
    else if (menuKind && rows.length && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      setCursor((active + (event.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length)
    } else if (menuKind && rows.length && ['Enter', 'Tab'].includes(event.key)) pick(rows[active])
    else if (event.key === 'Enter') { if (!event.repeat) submit() }
    else return
    event.preventDefault()
  }

  function onEffortKey(event: KeyboardEvent) {
    const moves: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowUp: 1, ArrowRight: 1 }
    if (event.key in moves) onEffortChange(Math.min(efforts.length - 1, Math.max(0, effort + moves[event.key])))
    else if (event.key === 'Home') onEffortChange(0)
    else if (event.key === 'End') onEffortChange(efforts.length - 1)
    else if (['Escape', 'Enter', ' '].includes(event.key)) { closeMenu(); focusInput() }
    else return
    event.preventDefault()
  }

  function onEffortDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.type === 'pointerdown' && event.button === 0 && event.isPrimary) {
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    const rect = event.currentTarget.getBoundingClientRect()
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left - 14) / (rect.width - 28)))
    event.currentTarget.style.setProperty('--pb-drag', String(fraction))
    onEffortChange(Math.round(fraction * (efforts.length - 1)))
  }

  async function dictate() {
    closeMenu()
    if (listening) { listenRef.current?.abort(); return }
    const controller = listenRef.current = new AbortController()
    setListening(true)
    try {
      const text = await onDictate?.(controller.signal)
      if (text && input.current && !controller.signal.aborted) {
        onValueChange([input.current.value.trimEnd(), text].filter(Boolean).join(' '))
        focusInput()
      }
    } finally {
      listenRef.current = null
      setListening(false)
    }
  }

  return (
    <div
      ref={rootRef}
      className={`prompt-bar ${className}`.trim()}
      data-max={maxed ? '' : undefined}
      data-busy={busy ? '' : undefined}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) closeMenu()
      }}
      style={{
        '--pb-bg': background, '--pb-ink': color, '--pb-menu': menuBackground, '--pb-spark': sparkColor,
        '--pb-fill': `linear-gradient(110deg, color-mix(in srgb, ${sparkColor} 72%, #6a341c), ${sparkColor} 40%, color-mix(in srgb, ${sparkColor} 75%, white) 60%, ${sparkColor} 75%, color-mix(in srgb, ${sparkColor} 68%, #6a341c))`,
      } as CSSProperties}
    >
      {menuKind && (
        <div
          className="prompt-bar__menu" key={menuKind} id={listId} ref={menuRef} data-kind={menuKind}
          role={menuKind === 'effort' ? 'dialog' : rows.length ? 'listbox' : 'status'}
          aria-label={MENU_LABELS[menuKind]}
        >
          {menuKind === 'effort' ? (
            <>
              <div className="prompt-bar__level"><span key={effort}>{efforts[effort]}</span></div>
              <div
                className="prompt-bar__effort-track" role="slider" tabIndex={0} aria-label="思考深度"
                aria-valuemin={0} aria-valuemax={efforts.length - 1} aria-valuenow={effort}
                aria-valuetext={efforts[effort]} onKeyDown={onEffortKey}
                onPointerDown={onEffortDrag} onPointerMove={onEffortDrag}
                onLostPointerCapture={(event) => event.currentTarget.style.removeProperty('--pb-drag')}
                style={{ '--pb-position': `var(--pb-drag, ${effort / (efforts.length - 1)})` } as CSSProperties}
              >
                <span className="prompt-bar__rail">
                  <span className="prompt-bar__fill">
                    <span className="prompt-bar__tint" data-max={maxed ? '' : undefined} />
                  </span>
                  {efforts.map((label, index) => (
                    <span key={label} className="prompt-bar__tick" data-on={index <= effort ? '' : undefined}
                      style={{ left: (index * 100) / (efforts.length - 1) + '%' }} />
                  ))}
                  <span className="prompt-bar__thumb" />
                </span>
              </div>
            </>
          ) : (
            <>
              {rows.length
                ? <span className="prompt-bar__glow" aria-hidden="true" />
                : <div className="prompt-bar__empty">没有匹配项</div>}
              {rows.map((row, index) => (
                <button
                  key={row.key} type="button" role="option" tabIndex={-1} className="prompt-bar__row"
                  id={`${listId}-${index}`} aria-selected={index === active}
                  onMouseDown={(event) => event.preventDefault()} onClick={() => pick(row)}
                  onPointerMove={(event) => { if (event.pointerType === 'mouse') setCursor(index) }}
                >
                  {row.icon && <span className="prompt-bar__row-icon">{row.icon}</span>}
                  <span className="prompt-bar__row-name">{row.name}</span>
                  {row.description && <span className="prompt-bar__row-desc">{row.description}</span>}
                  {row.tag && <span className="prompt-bar__row-tag">{row.tag}</span>}
                  {menuKind !== 'slash' && (
                    <span className="prompt-bar__row-check"
                      data-on={(menuKind === 'at' ? scope : model) === row.key ? '' : undefined}>
                      <Check size={15} />
                    </span>
                  )}
                </button>
              ))}
            </>
          )}
        </div>
      )}
      <div
        className="prompt-bar__field"
        onClick={(event) => {
          if (!(event.target as Element).closest('button')) { closeMenu(); focusInput() }
        }}
      >
        {maxed && <WarmGlass charge={chargeRef} reduce={reduce} sparkColor={sparkColor} />}
        {chip && (
          <span className="prompt-bar__chip">
            {chip.icon}{chip.name}
            <button type="button" className="prompt-bar__chip-x" aria-label={`移除${chip.name}`}
              onClick={() => { closeMenu(); onScopeChange('all'); focusInput() }}>
              <X size={14} />
            </button>
          </span>
        )}
        <textarea
          ref={input} className={`prompt-bar__input ${inputClassName}`} rows={1} value={value}
          aria-label="全库检索" placeholder={listening ? '正在聆听…' : placeholder} autoFocus={autoFocus}
          aria-autocomplete="list" aria-controls={menuKind ? listId : undefined} enterKeyHint="send"
          aria-activedescendant={menuKind && menuKind !== 'effort' && active >= 0 ? `${listId}-${active}` : undefined}
          onFocus={() => setMenu((current) => (current?.kind === 'effort' ? undefined : current))}
          onChange={(event) => handleEdit(event.currentTarget)} onKeyDown={onInputKey}
        />
        {agentPanel}
        <div className="prompt-bar__bar">
          <button type="button" className="prompt-bar__tool" aria-label="选择范围" title="选择范围 (@)"
            aria-haspopup="listbox" aria-expanded={menuKind === 'at'} data-on={menuKind === 'at' ? '' : undefined}
            onClick={() => toggle('at')}><Plus size={20} /></button>
          {selectedModel && (
            <button type="button" className="prompt-bar__pick" aria-label="选择模型" title={selectedModel.name}
              aria-haspopup="listbox" aria-expanded={menuKind === 'model'}
              data-on={menuKind === 'model' ? '' : undefined} onClick={() => toggle('model')}>
              <span>{selectedModel.name}</span><ChevronDown size={14} />
            </button>
          )}
          <button type="button" className="prompt-bar__pick" aria-label="思考深度" title="思考深度"
            aria-haspopup="dialog" aria-expanded={menuKind === 'effort'}
            data-on={menuKind === 'effort' ? '' : undefined} data-max={maxed ? '' : undefined}
            onClick={() => toggle('effort')}><span>{efforts[effort]}</span></button>
          <span className="prompt-bar__spacer" />
          {onDictate && (
            <button type="button" className="prompt-bar__tool" aria-pressed={listening}
              aria-label={listening ? '停止口述' : '语音口述'} onClick={dictate}
              data-on={listening ? '' : undefined}>
              {listening
                ? <span className="prompt-bar__eq" aria-hidden="true"><i /><i /><i /></span>
                : <Mic size={19} />}
            </button>
          )}
          <button type="button" className="prompt-bar__send" disabled={!busy && !value.trim()}
            aria-label={busy ? '停止' : '发送'} onClick={busy ? onStop : submit}>
            <SendGlyph busy={busy} reduce={reduce} />
          </button>
        </div>
      </div>
    </div>
  )
}

export default PromptBar
