import {
  createContext, useContext, useEffect, useMemo, useRef, useState,
  type MutableRefObject, type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow,
  getBezierPath,
  type Connection, type Edge, type EdgeChange, type EdgeProps, type EdgeTypes,
  type Node, type NodeChange, type NodeProps, type NodeTypes, type OnEdgesChange,
  type OnNodesChange, type ReactFlowInstance,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { FLOW_SIZES, type FlowDirection, type FlowDoc, type FlowNodeType } from './model'
import { layoutEdgeRoutes, type FlowPositions, type FlowPoint } from './layout'
import '../styles/flow.css'

export interface FlowLiveDraft {
  kind: 'node' | 'edge'
  id: string
  value: string
}

interface FlowCanvasContextValue {
  direction: FlowDirection
  editingNodeId: string | null
  editingEdgeId: string | null
  edgeDraft: string
  liveDraftRef: MutableRefObject<FlowLiveDraft | null>
  startNodeEdit: (id: string, label: string) => void
  endNodeEdit: () => void
  startEdgeEdit: (id: string, label: string) => void
  setEdgeDraft: (value: string) => void
  commitEdge: (id: string) => void
  commitNodeLabel: (id: string, label: string) => void
}

const FlowCanvasContext = createContext<FlowCanvasContextValue | null>(null)

export type FlowRfNode = Node<{ label: string; nodeType: FlowNodeType }>
export type FlowRfEdge = Edge<{ label?: string; points?: FlowPoint[]; labelCenter?: FlowPoint }>
type RfNode = FlowRfNode
type RfEdge = FlowRfEdge

function FlowNodeView({ id, data }: NodeProps<RfNode>) {
  const ctx = useContext(FlowCanvasContext)!
  const type = (data.nodeType ?? 'process') as FlowNodeType
  const size = FLOW_SIZES[type]
  const editing = ctx.editingNodeId === id
  const [draft, setDraft] = useState(data.label ?? '')
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!editing) return
    setDraft(data.label ?? '')
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [data.label, editing])
  const commit = () => {
    const clean = draft.trim()
    ctx.endNodeEdit()
    if (clean && clean !== data.label) ctx.commitNodeLabel(id, Array.from(clean).slice(0, 80).join(''))
    else setDraft(data.label ?? '')
  }
  const stop = (event: ReactMouseEvent) => event.stopPropagation()
  return (
    <div className={`flow-node type-${type}`} data-flow-node-id={id} data-node-type={type}
      onDoubleClick={(event) => { event.stopPropagation(); ctx.startNodeEdit(id, data.label ?? '') }}>
      {ctx.direction === 'LR' ? (
        <>
          <Handle type="target" position={Position.Left} />
          <Handle type="source" position={Position.Right} />
        </>
      ) : (
        <>
          <Handle type="target" position={Position.Top} />
          <Handle type="source" position={Position.Bottom} />
        </>
      )}
      <svg className="flow-node-bg" viewBox={`0 0 ${size.w} ${size.h}`} preserveAspectRatio="none" aria-hidden>
        {type === 'start_end' && <rect className="flow-node-shape" x="0" y="0" width={size.w} height={size.h} rx={size.h / 2} />}
        {type === 'process' && <rect className="flow-node-shape" x="0" y="0" width={size.w} height={size.h} rx="10" />}
        {type === 'decision' && <polygon className="flow-node-shape" points={`${size.w / 2},0 ${size.w},${size.h / 2} ${size.w / 2},${size.h} 0,${size.h / 2}`} />}
        {type === 'io' && <polygon className="flow-node-shape" points={`14,0 ${size.w},0 ${size.w - 14},${size.h} 0,${size.h}`} />}
      </svg>
      {editing ? (
        <input ref={inputRef} className="flow-node-input nodrag" data-flow-node-input value={draft}
          maxLength={80} aria-label="节点文字"
          onClick={stop} onMouseDown={stop}
          onChange={(event) => {
            const value = event.target.value
            setDraft(value)
            ctx.liveDraftRef.current = { kind: 'node', id, value }
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') { event.preventDefault(); commit() }
          }} />
      ) : (
        <span className="flow-node-text">{data.label}</span>
      )}
    </div>
  )
}

function FlowEdgeView(props: EdgeProps<RfEdge>) {
  const ctx = useContext(FlowCanvasContext)!
  const routed = props.data?.points
  const [fallbackPath] = getBezierPath({
    sourceX: props.sourceX, sourceY: props.sourceY, sourcePosition: props.sourcePosition,
    targetX: props.targetX, targetY: props.targetY, targetPosition: props.targetPosition,
  })
  const path = routed && routed.length >= 2
    ? routed.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(' ')
    : fallbackPath
  const label = String(props.data?.label ?? '')
  const editing = ctx.editingEdgeId === props.id
  const labelX = props.data?.labelCenter?.x ?? (props.sourceX + props.targetX) / 2
  const labelY = props.data?.labelCenter?.y ?? (props.sourceY + props.targetY) / 2
  return (
    <>
      <BaseEdge id={props.id} path={path} markerEnd={props.markerEnd} interactionWidth={20} />
      <EdgeLabelRenderer>
        <div className={`flow-edge-label ${label ? '' : 'is-empty'} nodrag nopan`}
          data-flow-edge-id={props.id}
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          onClick={(event) => { event.stopPropagation(); ctx.startEdgeEdit(props.id, label) }}
          onDoubleClick={(event) => { event.stopPropagation(); ctx.startEdgeEdit(props.id, label) }}>
          {editing ? (
            <input className="flow-edge-input nodrag" data-flow-edge-input autoFocus value={ctx.edgeDraft}
              maxLength={60} aria-label="连线条件"
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => {
                const value = event.target.value
                ctx.liveDraftRef.current = { kind: 'edge', id: props.id, value }
                ctx.setEdgeDraft(value)
              }}
              onBlur={() => ctx.commitEdge(props.id)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') { event.preventDefault(); ctx.commitEdge(props.id) }
              }} />
          ) : (label || '+')}
        </div>
      </EdgeLabelRenderer>
    </>
  )
}

const nodeTypes: NodeTypes = {
  start_end: FlowNodeView,
  process: FlowNodeView,
  decision: FlowNodeView,
  io: FlowNodeView,
}
const edgeTypes: EdgeTypes = { flow: FlowEdgeView }

export interface FlowCanvasProps {
  doc: FlowDoc
  positions: FlowPositions
  fitToken: number
  liveDraftRef: MutableRefObject<FlowLiveDraft | null>
  onNodesChange: (changes: NodeChange<RfNode>[]) => void
  onEdgesChange: (changes: EdgeChange<RfEdge>[]) => void
  onConnect: (connection: Connection) => void
  onDragStart: (id: string) => void
  onDragStop: (id: string, position: { x: number; y: number }) => void
  onCommitNodeLabel: (id: string, label: string) => void
  onCommitEdgeLabel: (id: string, label: string) => void
}

export default function FlowCanvas({
  doc, positions, fitToken, liveDraftRef, onNodesChange, onEdgesChange, onConnect,
  onDragStart, onDragStop, onCommitNodeLabel, onCommitEdgeLabel,
}: FlowCanvasProps) {
  const selectedNodesRef = useRef<Set<string>>(new Set())
  const selectedEdgesRef = useRef<Set<string>>(new Set())
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null)
  const [editingEdgeId, setEditingEdgeId] = useState<string | null>(null)
  const [edgeDraft, setEdgeDraft] = useState('')
  const flowRef = useRef<ReactFlowInstance<RfNode, RfEdge> | null>(null)

  useEffect(() => {
    if (!fitToken) return
    const frame = requestAnimationFrame(() => {
      void flowRef.current?.fitView({ padding: '16%', duration: 160 })
    })
    return () => cancelAnimationFrame(frame)
  }, [fitToken])

  useEffect(() => {
    selectedNodesRef.current = new Set([...selectedNodesRef.current].filter((id) => doc.nodes.some((node) => node.id === id)))
    selectedEdgesRef.current = new Set([...selectedEdgesRef.current].filter((id) => doc.edges.some((edge) => edge.id === id)))
    if (editingEdgeId && !doc.edges.some((edge) => edge.id === editingEdgeId)) {
      setEditingEdgeId(null)
      if (liveDraftRef.current?.kind === 'edge' && liveDraftRef.current.id === editingEdgeId) liveDraftRef.current = null
    }
    if (editingNodeId && !doc.nodes.some((node) => node.id === editingNodeId)) {
      setEditingNodeId(null)
      if (liveDraftRef.current?.kind === 'node' && liveDraftRef.current.id === editingNodeId) liveDraftRef.current = null
    }
  }, [doc.nodes, doc.edges, editingEdgeId, editingNodeId, liveDraftRef])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Delete' && event.key !== 'Backspace') return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      const nodes = [...selectedNodesRef.current].map((id) => ({ id, type: 'remove' as const }))
      const edges = [...selectedEdgesRef.current].map((id) => ({ id, type: 'remove' as const }))
      if (!nodes.length && !edges.length) return
      event.preventDefault()
      event.stopPropagation()
      selectedNodesRef.current.clear()
      selectedEdgesRef.current.clear()
      if (nodes.length) onNodesChange(nodes as NodeChange<RfNode>[])
      if (edges.length) onEdgesChange(edges as EdgeChange<RfEdge>[])
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onNodesChange, onEdgesChange])

  const ctx = useMemo<FlowCanvasContextValue>(() => ({
    direction: doc.direction,
    editingNodeId,
    editingEdgeId,
    edgeDraft,
    liveDraftRef,
    startNodeEdit: (id, label) => {
      liveDraftRef.current = { kind: 'node', id, value: label }
      setEditingEdgeId(null)
      setEditingNodeId(id)
    },
    endNodeEdit: () => {
      if (liveDraftRef.current?.kind === 'node') liveDraftRef.current = null
      setEditingNodeId(null)
    },
    startEdgeEdit: (id, label) => {
      liveDraftRef.current = { kind: 'edge', id, value: label }
      setEditingNodeId(null)
      setEditingEdgeId(id)
      setEdgeDraft(label)
    },
    setEdgeDraft,
    commitEdge: (id) => {
      if (liveDraftRef.current?.kind === 'edge' && liveDraftRef.current.id === id) liveDraftRef.current = null
      setEditingEdgeId(null)
      const edge = doc.edges.find((item) => item.id === id)
      if (edge) onCommitEdgeLabel(id, edgeDraft.trim())
    },
    commitNodeLabel: (id, label) => {
      if (liveDraftRef.current?.kind === 'node' && liveDraftRef.current.id === id) liveDraftRef.current = null
      onCommitNodeLabel(id, label)
    },
  }), [doc.direction, doc.edges, editingNodeId, editingEdgeId, edgeDraft, liveDraftRef, onCommitEdgeLabel, onCommitNodeLabel])

  const routes = useMemo(() => layoutEdgeRoutes(doc, positions), [doc, positions])

  const nodes = useMemo<RfNode[]>(() => doc.nodes.map((node) => {
    const pos = positions[node.id] ?? { x: 0, y: 0 }
    const size = FLOW_SIZES[node.type]
    return {
      id: node.id,
      type: node.type,
      position: pos,
      data: { label: node.label, nodeType: node.type },
      style: { width: size.w, height: size.h },
    }
  }), [doc.nodes, positions])

  const edges = useMemo<RfEdge[]>(() => doc.edges.map((edge) => ({
    id: edge.id,
    type: 'flow',
    source: edge.from,
    target: edge.to,
    data: {
      label: edge.label,
      points: routes[edge.id]?.points,
      labelCenter: routes[edge.id]?.labelCenter,
    },
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: 'var(--text-3)' },
  })), [doc.edges, routes])

  const handleNodesChange: OnNodesChange<RfNode> = (changes) => {
    const rest = changes.toArray().filter((change) => change.type !== 'select')
    if (rest.length) onNodesChange(rest)
  }

  const handleEdgesChange: OnEdgesChange<RfEdge> = (changes) => {
    const rest = changes.toArray().filter((change) => change.type !== 'select')
    if (rest.length) onEdgesChange(rest)
  }

  return (
    <FlowCanvasContext.Provider value={ctx}>
      <div className="flow-canvas-wrap" data-flow-canvas>
        <ReactFlow<RfNode, RfEdge>
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onInit={(instance) => { flowRef.current = instance; requestAnimationFrame(() => instance.fitView({ padding: '16%' })) }}
          onNodesChange={handleNodesChange}
          onEdgesChange={handleEdgesChange}
          onConnect={onConnect}
          onNodeClick={(event, node) => {
            if (event.shiftKey) selectedNodesRef.current.add(node.id)
            else { selectedNodesRef.current = new Set([node.id]); selectedEdgesRef.current.clear() }
          }}
          onEdgeClick={(event, edge) => {
            if (event.shiftKey) selectedEdgesRef.current.add(edge.id)
            else { selectedEdgesRef.current = new Set([edge.id]); selectedNodesRef.current.clear() }
          }}
          onPaneClick={() => { selectedNodesRef.current.clear(); selectedEdgesRef.current.clear() }}
          onNodeDoubleClick={(_event, node) => {
            liveDraftRef.current = { kind: 'node', id: node.id, value: String(node.data.label ?? '') }
            setEditingEdgeId(null); setEditingNodeId(node.id)
          }}
          onEdgeDoubleClick={(_event, edge) => {
            const label = String(edge.data?.label ?? '')
            liveDraftRef.current = { kind: 'edge', id: edge.id, value: label }
            setEditingNodeId(null); setEditingEdgeId(edge.id); setEdgeDraft(label)
          }}
          onNodeDragStart={(_event, node) => onDragStart(node.id)}
          onNodeDragStop={(_event, node) => onDragStop(node.id, node.position)}
          fitView
          minZoom={0.25}
          maxZoom={2}
          deleteKeyCode={null}
          multiSelectionKeyCode="Shift"
          proOptions={{ hideAttribution: true }}
        />
      </div>
    </FlowCanvasContext.Provider>
  )
}
