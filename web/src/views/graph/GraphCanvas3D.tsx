import { useEffect, useRef, useState } from 'react'
import { Maximize2, Minus, Orbit, Pause, Plus, RotateCcw } from 'lucide-react'
import * as THREE from 'three'
import { layout3D } from './layout3d'
import { Orbit3D } from './orbit3d'
import { GraphScene3D, type Highlights3D, type ProjectedLabel } from './scene3d'
import { readTheme3D } from './textures3d'
import { clicks, type Display, type Network } from './model'

type Props = {
  graph: Network
  open: (id: string) => void
  display: Display
  selected: string | null
  matches: Set<string> | null
  result: string | null
  select: (id: string | null) => void
  onFallback2D?: () => void
}

type Stage3D = {
  zoom: (factor: number) => void
  reset: () => void
  toggleRotate: () => void
  update: (selected: string | null, result: string | null, matches: Set<string> | null, display: Display) => void
  destroy: () => void
}

function hasWebGL(): boolean {
  try {
    const probe = document.createElement('canvas')
    const gl = probe.getContext('webgl2') || probe.getContext('webgl')
    if (!gl) return false
    const ext = gl.getExtension('WEBGL_lose_context')
    ext?.loseContext()
    return true
  } catch {
    return false
  }
}

function syncLabels(host: HTMLDivElement, pool: HTMLDivElement[], labels: ProjectedLabel[]) {
  while (pool.length < labels.length) {
    const el = document.createElement('div')
    el.className = 'kg-label'
    const dot = document.createElement('span')
    dot.className = 'kg-label-dot'
    const text = document.createElement('span')
    text.className = 'kg-label-text'
    el.append(dot, text)
    host.append(el)
    pool.push(el)
  }
  for (let i = 0; i < pool.length; i++) {
    const el = pool[i]
    if (i >= labels.length) {
      el.style.display = 'none'
      continue
    }
    const item = labels[i]
    el.style.display = ''
    el.style.transform = `translate3d(${item.x}px, ${item.y}px, 0) translate(-50%, 0) scale(${item.scale.toFixed(3)})`
    el.style.opacity = item.opacity.toFixed(3)
    el.style.zIndex = String(item.zIndex)
    el.dataset.tier = item.tier
    const dot = el.firstChild as HTMLSpanElement
    const text = el.lastChild as HTMLSpanElement
    dot.style.background = item.color
    if (text.textContent !== item.text) text.textContent = item.text
  }
}

function mount3D(
  wrap: HTMLDivElement,
  canvas: HTMLCanvasElement,
  labelHost: HTMLDivElement,
  graph: Network,
  onSelect: Props['select'],
  onOpen: Props['open'],
  onScale: (pct: number) => void,
  onRotate: (active: boolean) => void,
  onFallback?: () => void,
): Stage3D | null {
  if (!hasWebGL()) {
    onFallback?.()
    return null
  }
  let renderer: THREE.WebGLRenderer
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    })
  } catch {
    onFallback?.()
    return null
  }

  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1))
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.06

  const camera = new THREE.PerspectiveCamera(44, 1, 0.25, 420)
  const data = layout3D(graph)
  const theme = readTheme3D(wrap)
  const scene3d = new GraphScene3D(renderer, data, theme)

  const state: Highlights3D = { hover: null, selected: null, result: null, matches: null, display: { arrows: false, threshold: .68 } }
  const labelPool: HTMLDivElement[] = []
  let width = Math.max(1, wrap.clientWidth)
  let height = Math.max(1, wrap.clientHeight)
  let raf = 0
  let destroyed = false
  let lastTime = performance.now()
  let lastScale = -1
  let lastRotate = true

  const notifyRotate = (next: boolean) => {
    if (next !== lastRotate) {
      lastRotate = next
      onRotate(next)
    }
  }

  const click = clicks(onSelect, onOpen)
  const orbit = new Orbit3D(canvas, camera, {
    onClick(x, y, touch) {
      const hitId = scene3d.pick(x, y, width, height, camera, touch)
      if (hitId) {
        orbit.setAutoRotate(false)
        notifyRotate(false)
      }
      click.hit(hitId)
    },
    onHover(x, y) {
      const hitId = scene3d.pick(x, y, width, height, camera, false)
      if (hitId !== state.hover) {
        state.hover = hitId
        if (hitId) {
          orbit.setAutoRotate(false)
          notifyRotate(false)
        }
        canvas.style.cursor = hitId ? 'pointer' : 'grab'
        scene3d.applyHighlights(state)
        schedule()
      }
    },
    onLeave() {
      if (state.hover) {
        state.hover = null
        canvas.style.cursor = 'grab'
        scene3d.applyHighlights(state)
        schedule()
      }
    },
    onInteract() {
      notifyRotate(false)
      schedule()
    },
  })
  lastRotate = orbit.autoRotate
  onRotate(orbit.autoRotate)

  const resize = (immediateFit = false) => {
    width = Math.max(1, wrap.clientWidth)
    height = Math.max(1, wrap.clientHeight)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    renderer.setSize(width, height, false)
    if (immediateFit || (!state.selected && !state.result)) {
      orbit.fit(data.center, data.radius, camera.aspect, true)
    }
  }
  resize(true)

  const ro = new ResizeObserver(() => { resize(false); schedule() })
  ro.observe(wrap)

  const mo = new MutationObserver(() => {
    scene3d.applyTheme(readTheme3D(wrap))
    scene3d.applyHighlights(state)
    schedule()
  })
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

  const controller = new AbortController()
  const cleanup = () => {
    if (destroyed) return
    destroyed = true
    cancelAnimationFrame(raf)
    raf = 0
    controller.abort()
    ro.disconnect()
    mo.disconnect()
    click.cancel()
    orbit.dispose()
    scene3d.dispose()
    renderer.dispose()
    labelHost.replaceChildren()
    labelPool.length = 0
  }

  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault()
    cleanup()
    onFallback?.()
  }, { signal: controller.signal })

  const frame = (now: number) => {
    raf = 0
    if (destroyed) return
    const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000))
    lastTime = now
    orbit.step(dt)
    scene3d.animate(dt)
    renderer.render(scene3d.scene, camera)
    const projected = scene3d.projectLabels(camera, width, height, state, orbit.zoomPercent() / 100)
    syncLabels(labelHost, labelPool, projected)
    const pct = orbit.zoomPercent()
    if (pct !== lastScale) {
      lastScale = pct
      onScale(pct)
    }
    if (orbit.moving || scene3d.animating) schedule()
  }

  const schedule = () => {
    if (!destroyed && !raf) {
      raf = requestAnimationFrame(frame)
    }
  }
  for (const name of ['pointermove', 'wheel']) canvas.addEventListener(name, schedule, { signal: controller.signal })
  schedule()

  return {
    zoom(factor: number) {
      if (destroyed) return
      orbit.zoomBy(factor)
      notifyRotate(orbit.autoRotate)
    },
    reset() {
      if (destroyed) return
      orbit.fit(data.center, data.radius, camera.aspect, false)
      schedule()
      notifyRotate(orbit.autoRotate)
    },
    toggleRotate() {
      if (destroyed) return
      const next = !orbit.autoRotate
      orbit.setAutoRotate(next)
      schedule()
      notifyRotate(next)
    },
    update(selected, result, matches, display) {
      state.display = display
      schedule()
      if (destroyed) return
      const targetId = result || selected
      const changed = selected !== state.selected || result !== state.result
      state.selected = selected
      state.result = result
      state.matches = matches
      if (changed) state.hover = null
      scene3d.applyHighlights(state)
      if (changed && targetId) {
        const pos = scene3d.nodePosition(targetId)
        if (pos) {
          orbit.flyTo(pos)
          notifyRotate(false)
        }
      }
    },
    destroy: cleanup,
  }
}

export default function GraphCanvas3D({ graph, selected, matches, result, select, open, display, onFallback2D }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const labelsRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<Stage3D | null>(null)
  const selectRef = useRef({ select, open })
  const fallbackRef = useRef(onFallback2D)
  const [scale, setScale] = useState(100)
  const [rotating, setRotating] = useState(true)

  useEffect(() => { selectRef.current = { select, open } }, [select, open])
  useEffect(() => { fallbackRef.current = onFallback2D }, [onFallback2D])

  useEffect(() => {
    const wrap = wrapRef.current
    const canvas = canvasRef.current
    const labels = labelsRef.current
    if (!wrap || !canvas || !labels) return
    const stage = mount3D(
      wrap,
      canvas,
      labels,
      graph,
      id => selectRef.current.select(id),
      id => selectRef.current.open(id),
      setScale,
      setRotating,
      () => fallbackRef.current?.(),
    )
    stageRef.current = stage
    return () => {
      stage?.destroy()
      stageRef.current = null
    }
  }, [graph])

  useEffect(() => {
    stageRef.current?.update(selected, result, matches, display)
  }, [graph, selected, result, matches, display])

  const edgeCount = graph.edges.length

  return (
    <div className="kg-map kg-map--3d" ref={wrapRef}>
      <canvas
        className="graph-canvas graph-canvas--3d"
        ref={canvasRef}
        aria-label="3D 知识星图，拖动 360° 旋转视角，滚轮或双指缩放，右键或双指平移，点击球体聚焦节点"
      />
      <div className="kg-labels" ref={labelsRef} aria-hidden="true" />
      <div className="kg-status">
        <span>{graph.nodes.length} 节点</span><i />
        <span>{edgeCount} 条关系</span>
      </div>
      <div className="kg-zoom kg-zoom--3d">
        <button
          aria-label={rotating ? '暂停自动旋转' : '开启自动旋转'}
          title={rotating ? '暂停自动旋转' : '开启自动旋转'}
          aria-pressed={rotating}
          onClick={() => stageRef.current?.toggleRotate()}
        >
          {rotating ? <Pause size={15} /> : <Orbit size={15} />}
        </button>
        <button aria-label="缩小" title="缩小视角" onClick={() => stageRef.current?.zoom(0.8)}><Minus size={16} /></button>
        <output>{scale}%</output>
        <button aria-label="放大" title="放大视角" onClick={() => stageRef.current?.zoom(1.25)}><Plus size={16} /></button>
        <button aria-label="复位 3D 视角" title="复位 3D 视角" onClick={() => stageRef.current?.reset()}><RotateCcw size={15} /></button>
        <button aria-label="适应画布" title="适应画布" onClick={() => stageRef.current?.reset()}><Maximize2 size={15} /></button>
      </div>
    </div>
  )
}
