import { useId, useMemo, type MouseEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { FLOW_ERROR_TEXT, FLOW_SIZES, parseFlow, type FlowDoc, type FlowNode } from './model'
import '../styles/flow.css'

export interface FlowPreviewProps {
  source: string
  onEdit: () => void
  onEditSource?: () => void
}

type Positions = Record<string, { x: number; y: number }>

function previewPositions(doc: FlowDoc): Positions {
  if (doc.nodes.every((node) => node.pos)) {
    const out: Positions = {}
    for (const node of doc.nodes) out[node.id] = { ...node.pos! }
    return out
  }
  const depth = new Map(doc.nodes.map((node) => [node.id, 0]))
  const ids = new Set(doc.nodes.map((node) => node.id))
  for (let pass = 0; pass < doc.nodes.length; pass++) {
    let changed = false
    for (const edge of doc.edges) {
      if (!ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) continue
      const next = Math.min(doc.nodes.length, (depth.get(edge.from) ?? 0) + 1)
      if (next > (depth.get(edge.to) ?? 0)) { depth.set(edge.to, next); changed = true }
    }
    if (!changed) break
  }
  if (doc.edges.length === 0) doc.nodes.forEach((node, index) => depth.set(node.id, index))
  const layers = new Map<number, FlowNode[]>()
  for (const node of doc.nodes) {
    const level = depth.get(node.id) ?? 0
    layers.set(level, [...(layers.get(level) ?? []), node])
  }
  const out: Positions = {}
  let cursor = 24
  for (const level of [...layers.keys()].sort((a, b) => a - b)) {
    const nodes = layers.get(level) ?? []
    if (doc.direction === 'LR') {
      const width = Math.max(...nodes.map((node) => FLOW_SIZES[node.type].w))
      let y = 24
      for (const node of nodes) {
        const size = FLOW_SIZES[node.type]
        out[node.id] = { x: cursor, y }
        y += size.h + 36
      }
      cursor += width + 56
    } else {
      const total = nodes.reduce((sum, node) => sum + FLOW_SIZES[node.type].w, 0) + Math.max(0, nodes.length - 1) * 36
      const maxH = Math.max(...nodes.map((node) => FLOW_SIZES[node.type].h))
      let x = Math.max(24, 420 - total / 2)
      for (const node of nodes) {
        const size = FLOW_SIZES[node.type]
        out[node.id] = { x, y: cursor + (maxH - size.h) / 2 }
        x += size.w + 36
      }
      cursor += maxH + 56
    }
  }
  return out
}

function shortLabel(label: string, max: number) {
  const chars = Array.from(label)
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : label
}

function PreviewSvg({ doc }: { doc: FlowDoc }) {
  const markerId = 'flow-preview-arrow-' + useId().replace(/[^A-Za-z0-9_-]/g, '')
  const positions = useMemo(() => previewPositions(doc), [doc])
  const byId = useMemo(() => new Map(doc.nodes.map((node) => [node.id, node])), [doc])
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const node of doc.nodes) {
    const pos = positions[node.id] ?? { x: 0, y: 0 }
    const size = FLOW_SIZES[node.type]
    minX = Math.min(minX, pos.x); minY = Math.min(minY, pos.y)
    maxX = Math.max(maxX, pos.x + size.w); maxY = Math.max(maxY, pos.y + size.h)
  }
  const pad = 24
  const width = Math.max(120, Math.ceil(maxX - minX + pad * 2))
  const height = Math.max(80, Math.ceil(maxY - minY + pad * 2))
  const ox = pad - minX
  const oy = pad - minY
  return (
    <svg className="flow-preview-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${doc.title || '流程图'} 预览`}>
      <defs>
        <marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 0 L10 5 L0 10 z" className="flow-edge-arrow" />
        </marker>
      </defs>
      <g>
        {doc.edges.map((edge) => {
          const source = byId.get(edge.from)
          const target = byId.get(edge.to)
          if (!source || !target) return null
          const sp = positions[source.id] ?? { x: 0, y: 0 }
          const tp = positions[target.id] ?? { x: 0, y: 0 }
          const ss = FLOW_SIZES[source.type]
          const ts = FLOW_SIZES[target.type]
          let x1: number
          let y1: number
          let x2: number
          let y2: number
          if (doc.direction === 'LR') {
            x1 = sp.x + ss.w + ox; y1 = sp.y + ss.h / 2 + oy
            x2 = tp.x + ox; y2 = tp.y + ts.h / 2 + oy
          } else {
            x1 = sp.x + ss.w / 2 + ox; y1 = sp.y + ss.h + oy
            x2 = tp.x + ts.w / 2 + ox; y2 = tp.y + oy
          }
          const bend = doc.direction === 'LR' ? Math.max(18, Math.abs(x2 - x1) * 0.4) : Math.max(18, Math.abs(y2 - y1) * 0.4)
          const d = doc.direction === 'LR'
            ? `M${x1} ${y1} C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`
            : `M${x1} ${y1} C${x1} ${y1 + bend} ${x2} ${y2 - bend} ${x2} ${y2}`
          const mx = (x1 + x2) / 2
          const my = (y1 + y2) / 2
          return (
            <g key={edge.id} className="flow-preview-edge">
              <path className="flow-edge-line" d={d} markerEnd={`url(#${markerId})`} />
              {edge.label && (
                <g className="flow-edge-tag">
                  <rect x={mx - 18} y={my - 10} width="36" height="20" rx="6" />
                  <text x={mx} y={my + 4} textAnchor="middle">{shortLabel(edge.label, 4)}</text>
                </g>
              )}
            </g>
          )
        })}
      </g>
      <g>
        {doc.nodes.map((node) => {
          const pos = positions[node.id] ?? { x: 0, y: 0 }
          const size = FLOW_SIZES[node.type]
          const x = pos.x + ox
          const y = pos.y + oy
          const cx = x + size.w / 2
          const cy = y + size.h / 2
          const label = shortLabel(node.label, node.type === 'decision' ? 6 : 8)
          return (
            <g key={node.id} className={`flow-preview-node type-${node.type}`}>
              {node.type === 'start_end' && <rect className="flow-node-shape" x={x} y={y} width={size.w} height={size.h} rx={size.h / 2} />}
              {node.type === 'process' && <rect className="flow-node-shape" x={x} y={y} width={size.w} height={size.h} rx="10" />}
              {node.type === 'decision' && <polygon className="flow-node-shape" points={`${cx},${y} ${x + size.w},${cy} ${cx},${y + size.h} ${x},${cy}`} />}
              {node.type === 'io' && <polygon className="flow-node-shape" points={`${x + 14},${y} ${x + size.w},${y} ${x + size.w - 14},${y + size.h} ${x},${y + size.h}`} />}
              <text className="flow-node-label" x={cx} y={cy + 4} textAnchor="middle">{label}</text>
            </g>
          )
        })}
      </g>
    </svg>
  )
}

export function FlowPreview({ source, onEdit, onEditSource }: FlowPreviewProps) {
  const parsed = useMemo(() => parseFlow(source), [source])
  const onMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (!onEditSource) return
    if (event.target instanceof Element && event.target.closest('button,a,input,textarea,select')) return
    event.preventDefault()
    onEditSource()
  }
  if (!parsed.ok) {
    return (
      <div className="flow-fallback" onMouseDown={onMouseDown}>
        <pre data-flow-fallback>{source}</pre>
        <p role="status" data-flow-error>{FLOW_ERROR_TEXT}</p>
      </div>
    )
  }
  const doc = parsed.doc
  return (
    <div className="flow-preview-card" data-testid="flow-preview" data-flow-version={doc.version} onMouseDown={onMouseDown}>
      <div className="flow-preview-head">
        <span className="flow-preview-title">{doc.title || '流程图'}</span>
        <span className="flow-preview-meta">{doc.nodes.length} 个节点 · {doc.edges.length} 条连线</span>
        <button type="button" className="flow-preview-edit" data-flow-edit onClick={(event) => { event.stopPropagation(); onEdit() }}>
          编辑流程图
        </button>
      </div>
      <PreviewSvg doc={doc} />
    </div>
  )
}

export function mountFlowPreview(container: HTMLElement, props: FlowPreviewProps): () => void {
  const root = createRoot(container)
  root.render(<FlowPreview {...props} />)
  return () => root.unmount()
}

export default FlowPreview
