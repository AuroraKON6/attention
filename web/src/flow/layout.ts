import dagre from '@dagrejs/dagre'
import { FLOW_SIZES, edgeLabelPlate, type FlowDoc, type FlowNode } from './model'

export interface FlowPoint {
  x: number
  y: number
}

export type FlowPositions = Record<string, FlowPoint>

const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/

/** Conservative width estimate for an edge label plate (CJK aware, wraps at 220px). */
export function edgeLabelWidth(label?: string): number {
  if (!label) return 0
  let width = 0
  for (const ch of Array.from(label)) width += CJK.test(ch) ? 12 : 7
  return Math.min(240, Math.ceil(width + 20))
}

export function layoutSpacing(doc: FlowDoc): { nodesep: number; ranksep: number } {
  let maxLabelWidth = 0
  for (const edge of doc.edges) maxLabelWidth = Math.max(maxLabelWidth, edgeLabelWidth(edge.label))
  if (!maxLabelWidth) return { nodesep: 36, ranksep: 56 }
  return {
    nodesep: 36,
    ranksep: doc.direction === 'LR'
      ? Math.max(88, maxLabelWidth + 44)
      : Math.max(72, 80),
  }
}

/** Calculates top-left coordinates for every node with Dagre. */
export function computeDagreLayout(doc: FlowDoc): FlowPositions {
  const graph = new dagre.graphlib.Graph()
  const spacing = layoutSpacing(doc)
  graph.setGraph({ rankdir: doc.direction, nodesep: spacing.nodesep, ranksep: spacing.ranksep, marginx: 24, marginy: 24 })
  graph.setDefaultEdgeLabel(() => ({}))
  for (const node of doc.nodes) {
    const size = FLOW_SIZES[node.type]
    graph.setNode(node.id, { width: size.w, height: size.h })
  }
  for (const edge of doc.edges) {
    if (graph.hasNode(edge.from) && graph.hasNode(edge.to)) {
      graph.setEdge(edge.from, edge.to, { minlen: 1, label: edge.label ?? '' })
    }
  }
  dagre.layout(graph)
  const positions: FlowPositions = {}
  for (const node of doc.nodes) {
    const box = graph.node(node.id)
    const size = FLOW_SIZES[node.type]
    if (!box) {
      positions[node.id] = { x: 0, y: 0 }
      continue
    }
    positions[node.id] = {
      x: Math.round((box.x - size.w / 2) * 100) / 100,
      y: Math.round((box.y - size.h / 2) * 100) / 100,
    }
  }
  return positions
}

/**
 * View positions: stored coordinates win only when every node already has one,
 * otherwise Dagre lays out the whole graph for display without persisting it.
 */
export function resolveFlowPositions(doc: FlowDoc): FlowPositions {
  if (doc.nodes.every((node) => node.pos)) {
    const positions: FlowPositions = {}
    for (const node of doc.nodes) positions[node.id] = { ...node.pos! }
    return positions
  }
  const layout = computeDagreLayout(doc)
  const positions: FlowPositions = {}
  for (const node of doc.nodes) positions[node.id] = node.pos ? { ...node.pos } : (layout[node.id] ?? { x: 0, y: 0 })
  return positions
}

export function autoLayoutDoc(doc: FlowDoc): FlowDoc {
  const positions = computeDagreLayout(doc)
  return {
    ...doc,
    nodes: doc.nodes.map((node) => ({ ...node, pos: positions[node.id] ?? { x: 0, y: 0 } })),
  }
}

export interface FlowBounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
  width: number
  height: number
}

export function flowBounds(doc: FlowDoc, positions: FlowPositions, padding = 24): FlowBounds {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const node of doc.nodes) {
    const pos = positions[node.id] ?? { x: 0, y: 0 }
    const size = FLOW_SIZES[node.type]
    minX = Math.min(minX, pos.x)
    minY = Math.min(minY, pos.y)
    maxX = Math.max(maxX, pos.x + size.w)
    maxY = Math.max(maxY, pos.y + size.h)
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: padding * 2, maxY: padding * 2, width: padding * 2, height: padding * 2 }
  }
  const width = Math.max(1, maxX - minX + padding * 2)
  const height = Math.max(1, maxY - minY + padding * 2)
  return { minX, minY, maxX, maxY, width: Math.ceil(width), height: Math.ceil(height) }
}

export function positionsWithFallback(doc: FlowDoc): Map<string, FlowPoint> {
  const resolved = resolveFlowPositions(doc)
  return new Map(doc.nodes.map((node: FlowNode) => [node.id, resolved[node.id] ?? { x: 0, y: 0 }]))
}


export interface FlowRoute {
  points: FlowPoint[]
  labelCenter?: FlowPoint
}

interface FlowRect { x: number; y: number; w: number; h: number }

function nodeRect(node: FlowNode, positions: FlowPositions): FlowRect {
  const pos = positions[node.id] ?? { x: 0, y: 0 }
  const size = FLOW_SIZES[node.type]
  return { x: pos.x, y: pos.y, w: size.w, h: size.h }
}

function rectsOverlap(a: FlowRect, b: FlowRect, pad = 0.5) {
  return a.x < b.x + b.w - pad && a.x + a.w > b.x + pad && a.y < b.y + b.h - pad && a.y + a.h > b.y + pad
}

function segmentHitsRect(a: FlowPoint, b: FlowPoint, rect: FlowRect, pad = 0.5) {
  const minX = rect.x - pad
  const maxX = rect.x + rect.w + pad
  const minY = rect.y - pad
  const maxY = rect.y + rect.h + pad
  let t0 = 0
  let t1 = 1
  const dx = b.x - a.x
  const dy = b.y - a.y
  const clip = (p: number, q: number) => {
    if (p === 0) return q >= 0
    const t = q / p
    if (p < 0) {
      if (t > t1) return false
      if (t > t0) t0 = t
    } else {
      if (t < t0) return false
      if (t < t1) t1 = t
    }
    return true
  }
  return clip(-dx, a.x - minX) && clip(dx, maxX - a.x) && clip(-dy, a.y - minY) && clip(dy, maxY - a.y)
}

function polylineMidpoint(points: FlowPoint[]): FlowPoint {
  const lengths: number[] = []
  let total = 0
  for (let i = 1; i < points.length; i++) {
    const len = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y)
    lengths.push(len)
    total += len
  }
  if (total === 0) return { ...points[0] }
  let remaining = total / 2
  for (let i = 1; i < points.length; i++) {
    const len = lengths[i - 1]
    if (remaining <= len || i === points.length - 1) {
      const ratio = len === 0 ? 0 : Math.min(1, remaining / len)
      return {
        x: points[i - 1].x + (points[i].x - points[i - 1].x) * ratio,
        y: points[i - 1].y + (points[i].y - points[i - 1].y) * ratio,
      }
    }
    remaining -= len
  }
  return { ...points[points.length - 1] }
}

/**
 * Computes edge geometry with obstacle avoidance and a collision-free label center.
 * Detours route around intermediate nodes (e.g. LR A->C skipping B) above/left of the graph.
 */
export function layoutEdgeRoutes(doc: FlowDoc, positions: FlowPositions): Record<string, FlowRoute> {
  const boxes = new Map(doc.nodes.map((node) => [node.id, nodeRect(node, positions)]))
  const out: Record<string, FlowRoute> = {}
  for (const edge of doc.edges) {
    const sb = boxes.get(edge.from)
    const tb = boxes.get(edge.to)
    if (!sb || !tb) continue
    const plate = edgeLabelPlate(edge.label)
    let start: FlowPoint
    let end: FlowPoint
    if (doc.direction === 'LR') {
      const forward = tb.x + tb.w / 2 >= sb.x + sb.w / 2
      start = { x: forward ? sb.x + sb.w : sb.x, y: sb.y + sb.h / 2 }
      end = { x: forward ? tb.x : tb.x + tb.w, y: tb.y + tb.h / 2 }
    } else {
      const forward = tb.y + tb.h / 2 >= sb.y + sb.h / 2
      start = { x: sb.x + sb.w / 2, y: forward ? sb.y + sb.h : sb.y }
      end = { x: tb.x + tb.w / 2, y: forward ? tb.y : tb.y + tb.h }
    }
    const obstacles = doc.nodes.filter((node) => node.id !== edge.from && node.id !== edge.to)
      .map((node) => ({ id: node.id, rect: boxes.get(node.id)! }))
    const all = doc.nodes.map((node) => ({ id: node.id, rect: boxes.get(node.id)! }))
    const valid = (points: FlowPoint[], labelCenter?: FlowPoint) => {
      for (let i = 1; i < points.length; i++) {
        for (const item of obstacles) if (segmentHitsRect(points[i - 1], points[i], item.rect)) return false
      }
      if (plate.width && labelCenter) {
        const labelRect = { x: labelCenter.x - plate.width / 2, y: labelCenter.y - plate.height / 2, w: plate.width, h: plate.height }
        for (const item of all) if (rectsOverlap(labelRect, item.rect)) return false
      }
      return true
    }
    let points: FlowPoint[] = [start, end]
    let labelCenter: FlowPoint | undefined = plate.width ? { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 } : undefined
    if (valid(points, labelCenter)) {
      out[edge.id] = { points, labelCenter }
      continue
    }
    const pad = 10
    if (doc.direction === 'LR') {
      const dir = end.x >= start.x ? 1 : -1
      const span = Math.abs(end.x - start.x)
      const near = Math.min(16, Math.max(4, span / 4))
      const xa = start.x + dir * near
      const xb = end.x - dir * near
      const minTop = Math.min(...all.map((item) => item.rect.y))
      let laneY = minTop - pad - (plate.height ? plate.height / 2 : 10)
      for (let attempt = 0; attempt < 6; attempt++) {
        points = [start, { x: xa, y: start.y }, { x: xa, y: laneY }, { x: xb, y: laneY }, { x: xb, y: end.y }, end]
        labelCenter = plate.width ? { x: (xa + xb) / 2, y: laneY } : undefined
        if (valid(points, labelCenter)) break
        laneY -= (plate.height || 24) + pad
      }
    } else {
      const dir = end.y >= start.y ? 1 : -1
      const span = Math.abs(end.y - start.y)
      const near = Math.min(16, Math.max(4, span / 4))
      const ya = start.y + dir * near
      const yb = end.y - dir * near
      const minLeft = Math.min(...all.map((item) => item.rect.x))
      let laneX = minLeft - pad - (plate.width ? plate.width / 2 : 10)
      for (let attempt = 0; attempt < 6; attempt++) {
        points = [start, { x: start.x, y: ya }, { x: laneX, y: ya }, { x: laneX, y: yb }, { x: end.x, y: yb }, end]
        labelCenter = plate.width ? { x: laneX, y: (ya + yb) / 2 } : undefined
        if (valid(points, labelCenter)) break
        laneX -= (plate.width || 24) + pad
      }
    }
    out[edge.id] = { points, labelCenter: labelCenter ?? (plate.width ? polylineMidpoint(points) : undefined) }
  }
  return out
}
