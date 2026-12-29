import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react'
import { ChevronRight, Maximize2, Minus, Plus } from 'lucide-react'
import {
  buildTree, edgePath, expandableIds, layoutMindmap, type MindNode, type MindTree,
} from './model'
import { buildMindmapSvg, downloadPng, downloadSvg, safeFileName } from './export'
import '../../styles/collapsible-mindmap.css'

export type MindMapSelection =
  | { kind: 'node'; id: string }
  | { kind: 'edge'; source: string; target: string }
  | null

export interface CollapsibleMindMapProps {
  nodes: MindNode[]
  selection?: MindMapSelection | null
  onSelectNode?: (id: string) => void
  onSelectEdge?: (source: string, target: string) => void
  prefix?: 'cmm' | 'nmm'
  className?: string
  ariaLabel?: string
  emptyText?: string
}

function initialRoots(tree: MindTree) {
  return new Set(tree.roots)
}

function keyOf(tree: MindTree, nodes: MindNode[]) {
  return tree.roots.join(',') + '#' + nodes.map((n) => `${n.id}:${n.parent_id ?? ''}`).join('|')
}

export function CollapsibleMindMap({
  nodes, selection = null, onSelectNode, onSelectEdge,
  prefix = 'cmm', className = '', ariaLabel = '思维导图', emptyText = '这张思维导图还没有节点。',
}: CollapsibleMindMapProps) {
  const tree = useMemo(() => buildTree(nodes), [nodes])
  const dataKey = useMemo(() => keyOf(tree, nodes), [tree, nodes])
  const [expanded, setExpanded] = useState<Set<string>>(() => initialRoots(tree))
  const [view, setView] = useState({ x: 0, y: 0, k: 1 })
  const [panning, setPanning] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const panRef = useRef<{ pointerId: number; x: number; y: number; vx: number; vy: number } | null>(null)
  const fitNext = useRef(true)
  const interacted = useRef(false)

  const layout = useMemo(() => layoutMindmap(nodes, expanded), [nodes, expanded])
  const boxById = useMemo(() => new Map(layout.boxes.map((b) => [b.id, b])), [layout.boxes])

  useEffect(() => {
    setExpanded(new Set(tree.roots))
    fitNext.current = true
    interacted.current = false
  }, [dataKey, tree.roots])

  const fit = useCallback(() => {
    const el = viewportRef.current
    const w = el?.clientWidth || 720
    const h = el?.clientHeight || 480
    const k = Math.max(0.32, Math.min(1.02, Math.min((w - 28) / Math.max(1, layout.width), (h - 28) / Math.max(1, layout.height))))
    setView({ k, x: (w - layout.width * k) / 2, y: (h - layout.height * k) / 2 })
    interacted.current = false
  }, [layout.width, layout.height])

  useLayoutEffect(() => {
    if (!fitNext.current) return
    fitNext.current = false
    fit()
  }, [fit, dataKey, expanded])

  useEffect(() => {
    const el = viewportRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => { if (!interacted.current) fit() })
    ro.observe(el)
    return () => ro.disconnect()
  }, [fit, dataKey])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    function wheel(event: WheelEvent) {
      const host = viewportRef.current
      if (!host) return
      event.preventDefault()
      const rect = host.getBoundingClientRect()
      const px = event.clientX - rect.left
      const py = event.clientY - rect.top
      interacted.current = true
      setView((prev) => {
        const k = Math.max(0.3, Math.min(2.4, prev.k * Math.exp(-event.deltaY * 0.0015)))
        const scale = k / prev.k
        return { k, x: px - (px - prev.x) * scale, y: py - (py - prev.y) * scale }
      })
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [])

  function zoomBy(factor: number) {
    const el = viewportRef.current
    const w = el?.clientWidth || 720
    const h = el?.clientHeight || 480
    interacted.current = true
    setView((prev) => {
      const k = Math.max(0.3, Math.min(2.4, prev.k * factor))
      const scale = k / prev.k
      return { k, x: w / 2 - (w / 2 - prev.x) * scale, y: h / 2 - (h / 2 - prev.y) * scale }
    })
  }

  function down(event: RPointerEvent<HTMLDivElement>) {
    const target = event.target as Element
    if (target.closest('button, .cmm-edge-hit, .nmm-edge-hit, .cmm-zoom, .nmm-zoom, .cmm-edge, .nmm-edge')) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* capture unavailable */ }
    panRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, vx: view.x, vy: view.y }
    interacted.current = true
    setPanning(true)
  }

  function move(event: RPointerEvent<HTMLDivElement>) {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    setView((prev) => ({ ...prev, x: pan.vx + event.clientX - pan.x, y: pan.vy + event.clientY - pan.y }))
  }

  function up(event: RPointerEvent<HTMLDivElement>) {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
    panRef.current = null
    setPanning(false)
  }

  function toggle(id: string) {
    fitNext.current = true
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function expandAll() {
    fitNext.current = true
    setExpanded(expandableIds(nodes))
  }

  function collapseRoots() {
    fitNext.current = true
    setExpanded(new Set(tree.roots))
  }

  const rootTitle = nodes.find((n) => tree.roots.includes(n.id))?.title || '思维导图'
  function exportSvg() {
    try {
      const dark = document.documentElement.dataset.theme === 'dark'
      const svg = buildMindmapSvg({
        boxes: layout.boxes, edges: layout.edges, width: layout.width, height: layout.height, dark,
      })
      downloadSvg(svg, safeFileName(rootTitle + '-思维导图', 'svg'))
      setExportError(null)
    } catch { setExportError('SVG 导出失败，请重试。') }
  }

  function exportPng() {
    try {
      const dark = document.documentElement.dataset.theme === 'dark'
      const svg = buildMindmapSvg({
        boxes: layout.boxes, edges: layout.edges, width: layout.width, height: layout.height, dark,
      })
      downloadPng(svg, layout.width, layout.height, safeFileName(rootTitle + '-思维导图', 'png'), 2)
        .then(() => setExportError(null), () => setExportError('PNG 导出失败，请重试。'))
    } catch { setExportError('PNG 导出失败，请重试。') }
  }

  if (!nodes.length) {
    return <div className={`collapsible-mindmap ${className}`}><p className="cmm-empty">{emptyText}</p></div>
  }

  return (
    <div
      className={`collapsible-mindmap ${prefix}-root ${className}`}
      ref={viewportRef}
      aria-label={ariaLabel}
      data-mindmap={prefix === 'nmm' ? 'note' : 'studio'}
      data-panning={panning ? 'true' : 'false'}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
    >
      <div
        className={`${prefix}-stage cmm-stage`}
        style={{ width: layout.width, height: layout.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}
      >
        <svg className={`${prefix}-edges cmm-edges`} width={layout.width} height={layout.height} aria-hidden={false}>
          {layout.edges.map((edge, index) => {
            const parent = boxById.get(edge.source)
            const child = boxById.get(edge.target)
            if (!parent || !child) return null
            const d = edgePath(parent, child)
            const active = selection?.kind === 'edge' &&
              ((selection.source === edge.source && selection.target === edge.target) ||
                (selection.source === edge.target && selection.target === edge.source))
            const label = `${parent.title} 与 ${child.title}`
            return (
              <g
                key={edge.source + ':' + edge.target + ':' + index}
                className={`${prefix}-edge cmm-edge`}
                data-source={edge.source}
                data-target={edge.target}
                data-selected={active ? 'true' : 'false'}
              >
                <path className={`${prefix}-edge-line cmm-edge-line`} d={d} />
                {onSelectEdge && (
                  <path
                    className={`${prefix}-edge-hit cmm-edge-hit`}
                    d={d}
                    role="button"
                    tabIndex={0}
                    aria-label={`对比连线：${label}`}
                    onClick={(event) => { event.stopPropagation(); onSelectEdge(edge.source, edge.target) }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        onSelectEdge(edge.source, edge.target)
                      }
                    }}
                  />
                )}
              </g>
            )
          })}
        </svg>
        {layout.boxes.map((box) => {
          const isOpen = expanded.has(box.id)
          const active = selection?.kind === 'node' && selection.id === box.id
          return (
            <div
              key={box.id}
              className={`cmm-node-wrap ${prefix}-node-wrap`}
              data-node-id={box.id}
              data-depth={box.depth % 5}
              data-selected={active ? 'true' : 'false'}
              style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
            >
              <button
                type="button"
                className={`cmm-main ${prefix}-node`}
                data-node-id={box.id}
                data-kind={box.kind}
                data-depth={box.depth % 5}
                data-selected={active ? 'true' : 'false'}
                aria-pressed={active}
                title={box.summary ? box.title + '\n' + box.summary : box.title}
                style={{ width: box.pillW }}
                onClick={(event) => { event.stopPropagation(); onSelectNode?.(box.id) }}
              >
                <span className={`cmm-node-title ${prefix}-node-title`}>{box.title}</span>
                {box.summary && <span className={`cmm-node-summary ${prefix}-node-summary`}>{box.summary}</span>}
              </button>
              {box.hasChildren && (
                <button
                  type="button"
                  className={`cmm-toggle ${prefix}-toggle`}
                  data-node-id={box.id}
                  aria-expanded={isOpen}
                  aria-label={`${isOpen ? '收起' : '展开'}「${box.title}」`}
                  title={isOpen ? '收起分支' : '展开分支'}
                  onClick={(event) => { event.stopPropagation(); toggle(box.id) }}
                >
                  <ChevronRight size={14} aria-hidden className={isOpen ? 'is-open' : ''} />
                </button>
              )}
            </div>
          )
        })}
      </div>
      <div
        className={`cmm-zoom ${prefix}-zoom`}
        role="toolbar"
        aria-label="思维导图工具"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <button type="button" aria-label="全部展开" title="全部展开" onClick={expandAll}><span aria-hidden>⇥</span></button>
        <button type="button" aria-label="收起到第 1 层" title="收起到第 1 层" onClick={collapseRoots}><span aria-hidden>⇤</span></button>
        <button type="button" aria-label="适应画布" title="适应画布" onClick={fit}><Maximize2 size={15} /></button>
        <button type="button" aria-label="放大" title="放大" onClick={() => zoomBy(1.2)}><Plus size={15} /></button>
        <button type="button" aria-label="缩小" title="缩小" onClick={() => zoomBy(1 / 1.2)}><Minus size={15} /></button>
        <output title="当前缩放" aria-label="当前缩放">{Math.round(view.k * 100)}%</output>
        <button type="button" aria-label="导出 SVG" title="导出 SVG" onClick={exportSvg}><span aria-hidden>SVG</span></button>
        <button type="button" aria-label="导出 PNG" title="导出 PNG" onClick={exportPng}><span aria-hidden>PNG</span></button>
      </div>
      {exportError && <p className="cmm-export-error" role="alert">{exportError}</p>}
    </div>
  )
}
