import { useLayoutEffect, useRef, useState } from 'react'
import { Maximize2, Minus, Plus } from 'lucide-react'
import { fit, layout, type Point, type View } from './layout'
import { hit, paint, palette, type Highlights } from './paint'
import { clicks, type Display, type Network } from './model'
import { Simulation, type Forces } from './physics'

type Props = {
  graph: Network
  forces: Forces
  display: Display
  open: (id: string) => void
  selected: string | null
  matches: Set<string> | null
  result: string | null
  select: (id: string | null) => void
}

function attach(el: HTMLCanvasElement, graph: Network, previous: Map<string, Point>,
  onSelect: Props['select'], open: Props['open'], onZoom: (zoom: number) => void) {
  const ctx = el.getContext('2d')!
  let colors = palette(el)
  const scene = layout(graph, previous, el.clientWidth / Math.max(1, el.clientHeight))
  const sim = new Simulation(scene)
  const click = clicks(onSelect, open)
  let display: Display = { arrows: false, threshold: .68 }
  let width = 0, height = 0, frame = 0, glow = 0
  let warmup = previous.size ? 0 : 55
  let wheelZoom: { k: number; origin: Point } | null = null
  let automatic = true
  let userScaled = false
  let locate: string | null = null
  let view: View = { x: 0, y: 0, k: 1 }
  let dots: ReturnType<typeof paint>['dots'] = []
  const state: Highlights = { hover: null, selected: null, result: null, matches: null }
  const redraw = () => { if (!frame) frame = requestAnimationFrame(draw) }
  function draw(now: number) {
    frame = 0
    const start = performance.now()
    const aspect = width / Math.max(1, height)
    while (warmup > 0 && performance.now() - start < 5) {
      sim.step(aspect)
      warmup--
    }
    if (sim.running) sim.step(aspect)
    if (wheelZoom) {
      const delta = wheelZoom.k - view.k
      const done = Math.abs(delta) < .002
      zoom((view.k + delta * (done ? 1 : .32)) / view.k, wheelZoom.origin)
      if (done) wheelZoom = null
    }
    if (automatic) {
      view = fit(scene, width, height)
      if (warmup === 0 && !sim.running) automatic = false
    }
    const focus = locate || state.result || state.selected
    if (!userScaled && focus && view.k < .55) {
      view.k = 1.15
      locate = focus
      automatic = false
    }
    let centering = false
    if (!automatic && locate && (state.result === locate || state.selected === locate) && width > 0) {
      const p = scene.byId.get(locate)
      if (p) {
        const tx = width / 2 - p.x * view.k
        const ty = height / 2 - p.y * view.k
        view.x += (tx - view.x) * .28
        view.y += (ty - view.y) * .28
        centering = Math.hypot(tx - view.x, ty - view.y) > .8
      }
    }
    const pulse = Math.sin(Math.PI * Math.max(0, Math.min(1, (glow - now) / 340)))
    const host = el.getBoundingClientRect()
    const pad = 6
    const obstacles: { x: number; y: number; w: number; h: number }[] = []
    el.parentElement?.querySelectorAll('.kg-zoom, .kg-status').forEach(node => {
      const box = node.getBoundingClientRect()
      if (box.width < 1 || box.height < 1) return
      obstacles.push({
        x: box.left - host.left - pad, y: box.top - host.top - pad,
        w: box.width + pad * 2, h: box.height + pad * 2,
      })
    })
    const drawn = paint(ctx, scene, view, colors, width, height, state, display, pulse, obstacles)
    dots = drawn.dots
    el.dataset.labels = String(drawn.labels)
    el.dataset.hudOverlap = String(drawn.hudOverlap)
    el.dataset.zoom = String(Math.round(view.k * 100))
    el.dataset.settled = sim.running || wheelZoom || automatic || centering || drawn.fading ? '0' : '1'
    const probe = window as Window & {
      __graphNodes?: { title: string; x: number; y: number; r: number; labeled: boolean; label: { x: number; y: number; w: number; h: number } | null }[]
    }
    probe.__graphNodes = drawn.dots.map(d => ({
      title: d.p.node.title, x: d.x, y: d.y, r: d.r, labeled: d.label != null,
      label: d.label ? { x: d.label.x, y: d.label.y, w: d.label.w, h: d.label.h } : null,
    }))
    onZoom(Math.round(view.k * 100))
    if (sim.running || drawn.fading || now < glow || wheelZoom || centering || automatic) redraw()
  }
  const reset = () => {
    wheelZoom = null
    locate = null
    userScaled = false
    automatic = true
    redraw()
  }
  const resize = () => {
    const nextW = el.clientWidth
    const nextH = el.clientHeight
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    if (!automatic && width > 0 && height > 0) {
      view.x += (nextW - width) / 2
      view.y += (nextH - height) / 2
    }
    width = nextW
    height = nextH
    el.width = Math.round(width * dpr)
    el.height = Math.round(height * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    redraw()
  }
  const ro = new ResizeObserver(resize)
  ro.observe(el)
  const observer = new MutationObserver(() => {
    colors = palette(el)
    redraw()
  })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  resize()

  const local = (e: PointerEvent | WheelEvent) => {
    const box = el.getBoundingClientRect()
    return { x: e.clientX - box.left, y: e.clientY - box.top }
  }
  const zoom = (factor: number, origin = { x: width / 2, y: height / 2 }, next = origin) => {
    automatic = false
    userScaled = true
    locate = null
    const k = Math.min(5, Math.max(.008, view.k * factor))
    view.x = next.x - (origin.x - view.x) * k / view.k
    view.y = next.y - (origin.y - view.y) * k / view.k
    view.k = k
    redraw()
  }
  const pointers = new Map<number, Point>()
  const pinch = () => {
    const [a, b] = pointers.values()
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) }
  }
  let drag: { start: Point; node: ReturnType<typeof hit>; origin: Point; moved: boolean } | undefined
  const down = (e: PointerEvent) => {
    if (e.button !== 0) return
    wheelZoom = null
    el.setPointerCapture(e.pointerId)
    const start = local(e)
    pointers.set(e.pointerId, start)
    const node = hit(dots, start, e.pointerType !== 'mouse')
    if (drag?.node) drag.node.fixed = false
    if (node && pointers.size === 1) node.fixed = true
    state.hover = node?.node.id ?? null
    drag = pointers.size === 1 ? { start, node, moved: false, origin: { x: (node ?? view).x, y: (node ?? view).y } } : undefined
    redraw()
  }
  const move = (e: PointerEvent) => {
    const pos = local(e)
    if (!pointers.has(e.pointerId)) {
      if (pointers.size || e.pointerType === 'touch') return
      const id = hit(dots, pos, false)?.node.id ?? null
      if (state.hover !== id) {
        state.hover = id
        if (id) glow = performance.now() + 340
        el.style.cursor = id ? 'pointer' : 'grab'
        redraw()
      }
      return
    }
    const previous = pointers.size === 2 ? pinch() : null
    pointers.set(e.pointerId, pos)
    if (previous) {
      const current = pinch()
      zoom(current.d / previous.d, previous, current)
      return
    }
    if (!drag || pointers.size !== 1) return
    const dx = pos.x - drag.start.x, dy = pos.y - drag.start.y
    if (!drag.moved && Math.hypot(dx, dy) < 5) return
    automatic = false
    locate = null
    drag.moved = true
    el.style.cursor = 'grabbing'
    if (drag.node) {
      const p = drag.node
      p.x = drag.origin.x + dx / view.k
      p.y = drag.origin.y + dy / view.k
      p.fixed = true
      sim.dragWake()
    } else {
      view.x = drag.origin.x + dx
      view.y = drag.origin.y + dy
    }
    redraw()
  }
  const up = (e: PointerEvent) => {
    if (!pointers.delete(e.pointerId)) return
    if (drag?.node) {
      drag.node.fixed = false
      if (drag.moved) sim.dragWake()
    }
    if (e.type === 'pointerup' && drag && !drag.moved) click.hit(drag.node?.node.id ?? null)
    if (drag?.moved || e.pointerType === 'touch') state.hover = null
    drag = undefined
    el.style.cursor = 'grab'
    redraw()
  }
  const leave = () => {
    state.hover = null
    redraw()
  }
  const wheel = (e: WheelEvent) => {
    e.preventDefault()
    const k = (wheelZoom?.k ?? view.k) * Math.exp(-e.deltaY * (e.deltaMode ? .035 : .0018))
    wheelZoom = { k: Math.min(5, Math.max(.008, k)), origin: local(e) }
    el.dataset.settled = '0'
    redraw()
  }
  const controller = new AbortController()
  const options = { signal: controller.signal }
  el.addEventListener('pointerdown', down, options)
  el.addEventListener('pointermove', move, options)
  el.addEventListener('pointerup', up, options)
  el.addEventListener('pointercancel', up, options)
  el.addEventListener('lostpointercapture', up, options)
  el.addEventListener('pointerleave', leave, options)
  el.addEventListener('wheel', wheel, { ...options, passive: false })
  return {
    zoom, reset,
    configure(forces: Forces, next: Display) {
      display = next
      if (sim.forces !== forces) sim.wake(forces)
      redraw()
    },
    update(selected: string | null, result: string | null, matches: Set<string> | null) {
      const picked = selected !== state.selected
      if (result !== state.result) {
        locate = result
        state.hover = null
        if (result && !userScaled && view.k < .55) view.k = 1.15
      } else if (picked) state.hover = null
      if (!result && picked && selected && !userScaled && view.k < .55) {
        locate = selected
        view.k = 1.15
      }
      Object.assign(state, { selected, result, matches })
      redraw()
    },
    destroy() {
      click.cancel()
      previous.clear()
      for (const p of scene.particles) previous.set(p.node.id, { x: p.x, y: p.y })
      controller.abort()
      ro.disconnect()
      observer.disconnect()
      cancelAnimationFrame(frame)
    },
  }
}

export function GraphCanvas({ graph, selected, matches, result, select, open, forces, display }: Props) {
  const el = useRef<HTMLCanvasElement>(null)
  const stage = useRef<ReturnType<typeof attach> | null>(null)
  const previous = useRef(new Map<string, Point>())
  const [scale, setScale] = useState(100)
  const callback = useRef({ select, open })
  useLayoutEffect(() => { callback.current = { select, open } }, [select, open])
  useLayoutEffect(() => {
    const view = attach(el.current!, graph, previous.current, id => callback.current.select(id),
      id => callback.current.open(id), setScale)
    stage.current = view
    return () => view.destroy()
  }, [graph])
  useLayoutEffect(() => { stage.current?.configure(forces, display) }, [graph, forces, display])
  useLayoutEffect(() => {
    stage.current?.update(selected, result, matches)
  }, [graph, selected, result, matches])

  return (
    <div className="kg-map">
      <canvas className="graph-canvas" ref={el} aria-label="知识图谱，拖动节点牵引邻居，双击打开全文，拖动画布平移，滚轮或双指缩放" />
      <div className="kg-status">
        <span>{graph.nodes.length} 节点</span><i />
        <span>{graph.edges.length} 条关系</span>
      </div>
      <div className="kg-zoom">
        <button aria-label="缩小" onClick={() => stage.current?.zoom(.8)}><Minus size={16} /></button>
        <output>{scale}%</output>
        <button aria-label="放大" onClick={() => stage.current?.zoom(1.25)}><Plus size={16} /></button>
        <button aria-label="适应画布" title="居中适应画布" onClick={() => stage.current?.reset()}><Maximize2 size={16} /></button>
      </div>
    </div>
  )
}
