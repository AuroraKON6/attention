export const FLOW_FENCE_INFO = 'attention-flow'
export const FLOW_ERROR_TEXT = '流程图数据无法解析，已按代码块显示'
export const FLOW_MAX_NODES = 200
export const FLOW_MAX_EDGES = 400
export const FLOW_MAX_BYTES = 64 * 1024

export function flowByteLength(text: string) {
  return new TextEncoder().encode(text).length
}

export type FlowNodeType = 'start_end' | 'process' | 'decision' | 'io'
export type FlowDirection = 'TB' | 'LR'

export interface FlowNode {
  id: string
  type: FlowNodeType
  label: string
  pos?: { x: number; y: number }
}

export interface FlowEdge {
  id: string
  from: string
  to: string
  label?: string
}

export interface FlowDoc {
  version: 1
  direction: FlowDirection
  title?: string
  nodes: FlowNode[]
  edges: FlowEdge[]
}

export type FlowParseResult =
  | { ok: true; doc: FlowDoc }
  | { ok: false; error: string }

export const FLOW_NODE_TYPES: FlowNodeType[] = ['start_end', 'process', 'decision', 'io']
export const FLOW_TYPE_LABEL: Record<FlowNodeType, string> = {
  start_end: '开始/结束', process: '处理', decision: '判断', io: '输入/输出',
}
export const FLOW_SIZES: Record<FlowNodeType, { w: number; h: number }> = {
  start_end: { w: 120, h: 48 },
  process: { w: 150, h: 56 },
  decision: { w: 132, h: 76 },
  io: { w: 150, h: 56 },
}

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/
const MAX_POS = 100000

function points(text: string) {
  return Array.from(text).length
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parsePos(value: unknown): { x: number; y: number } | null | 'invalid' {
  if (value === undefined) return null
  if (!isRecord(value)) return 'invalid'
  const { x, y } = value
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return 'invalid'
  if (Math.abs(x) > MAX_POS || Math.abs(y) > MAX_POS) return 'invalid'
  return { x, y }
}

/** Validate arbitrary parsed JSON (unknown keys are dropped, fixed order is kept). */
export function validateFlow(value: unknown): FlowParseResult {
  try {
    if (!isRecord(value)) return { ok: false, error: 'invalid_root' }
    if (value.version !== 1) return { ok: false, error: 'unsupported_version' }
    const direction: FlowDirection = value.direction === undefined ? 'TB' : value.direction as FlowDirection
    if (direction !== 'TB' && direction !== 'LR') return { ok: false, error: 'invalid_direction' }
    let title: string | undefined
    if (value.title !== undefined) {
      if (typeof value.title !== 'string') return { ok: false, error: 'invalid_title' }
      const clean = value.title.trim()
      if (points(clean) > 80) return { ok: false, error: 'title_too_long' }
      if (clean) title = clean
    }
    if (!Array.isArray(value.nodes) || value.nodes.length < 1 || value.nodes.length > FLOW_MAX_NODES) {
      return { ok: false, error: 'invalid_nodes' }
    }
    const ids = new Set<string>()
    const nodes: FlowNode[] = []
    for (const item of value.nodes) {
      if (!isRecord(item)) return { ok: false, error: 'invalid_node' }
      if (typeof item.id !== 'string' || !ID_RE.test(item.id) || ids.has(item.id)) return { ok: false, error: 'invalid_node_id' }
      if (typeof item.type !== 'string' || !FLOW_NODE_TYPES.includes(item.type as FlowNodeType)) {
        return { ok: false, error: 'invalid_node_type' }
      }
      if (typeof item.label !== 'string') return { ok: false, error: 'invalid_node_label' }
      const label = item.label.trim()
      if (points(label) < 1 || points(label) > 80) return { ok: false, error: 'invalid_node_label' }
      const pos = parsePos(item.pos)
      if (pos === 'invalid') return { ok: false, error: 'invalid_node_pos' }
      ids.add(item.id)
      nodes.push({ id: item.id, type: item.type as FlowNodeType, label, ...(pos ? { pos } : {}) })
    }
    const rawEdges = value.edges === undefined ? [] : value.edges
    if (!Array.isArray(rawEdges) || rawEdges.length > FLOW_MAX_EDGES) return { ok: false, error: 'invalid_edges' }
    const edgeIds = new Set<string>()
    const edges: FlowEdge[] = []
    for (const item of rawEdges) {
      if (!isRecord(item)) return { ok: false, error: 'invalid_edge' }
      if (typeof item.id !== 'string' || !ID_RE.test(item.id) || edgeIds.has(item.id)) return { ok: false, error: 'invalid_edge_id' }
      if (typeof item.from !== 'string' || typeof item.to !== 'string' || !ids.has(item.from) || !ids.has(item.to)) {
        return { ok: false, error: 'invalid_edge_ref' }
      }
      if (item.from === item.to) return { ok: false, error: 'self_loop' }
      let label: string | undefined
      if (item.label !== undefined) {
        if (typeof item.label !== 'string') return { ok: false, error: 'invalid_edge_label' }
        const clean = item.label.trim()
        if (points(clean) > 60) return { ok: false, error: 'invalid_edge_label' }
        if (clean) label = clean
      }
      edgeIds.add(item.id)
      edges.push({ id: item.id, from: item.from, to: item.to, ...(label ? { label } : {}) })
    }
    const doc: FlowDoc = { version: 1, direction, ...(title ? { title } : {}), nodes, edges }
    if (flowByteLength(serializeFlow(doc)) > FLOW_MAX_BYTES) {
      return { ok: false, error: 'too_large' }
    }
    return { ok: true, doc }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'invalid' }
  }
}

/** Parse fence source without ever throwing into React/CodeMirror. */
export function parseFlow(raw: string): FlowParseResult {
  try {
    return validateFlow(JSON.parse(raw.trim()))
  } catch {
    return { ok: false, error: 'invalid_json' }
  }
}

/** Canonical JSON text: fixed key order, 2-space indent, trailing newline. */
export function serializeFlow(doc: FlowDoc): string {
  const ordered = {
    version: 1 as const,
    direction: doc.direction,
    ...(doc.title ? { title: doc.title } : {}),
    nodes: doc.nodes.map((node) => ({
      id: node.id,
      type: node.type,
      label: node.label,
      ...(node.pos ? { pos: { x: node.pos.x, y: node.pos.y } } : {}),
    })),
    edges: doc.edges.map((edge) => ({
      id: edge.id,
      from: edge.from,
      to: edge.to,
      ...(edge.label ? { label: edge.label } : {}),
    })),
  }
  return JSON.stringify(ordered, null, 2) + '\n'
}

export interface FlowFenceBlock {
  /** Opening fence line start. */
  from: number
  /** End of the closing fence line. */
  to: number
  /** Opening fence line end (before newline). */
  openTo: number
  /** Closing fence line start. */
  closeFrom: number
  /** Content range between the opening newline and closing fence line start. */
  contentFrom: number
  contentTo: number
  raw: string
}

/** Line-based string boundary scan; never parses JSON or loads flow dependencies. */
export function scanFlowBlocks(text: string): FlowFenceBlock[] {
  const lines: { text: string; from: number; to: number; next: number }[] = []
  let offset = 0
  while (offset <= text.length) {
    const nl = text.indexOf('\n', offset)
    const to = nl === -1 ? text.length : nl
    lines.push({ text: text.slice(offset, to), from: offset, to, next: nl === -1 ? text.length : nl + 1 })
    if (nl === -1) break
    offset = nl + 1
  }
  const blocks: FlowFenceBlock[] = []
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].text.match(/^\s{0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)[ \t]*$/)
    if (!open || open[2] !== FLOW_FENCE_INFO) continue
    const char = open[1][0]
    const len = open[1].length
    let close = -1
    for (let j = i + 1; j < lines.length; j++) {
      const match = lines[j].text.match(/^\s{0,3}(`{3,}|~{3,})[ \t]*$/)
      if (match && match[1][0] === char && match[1].length >= len) { close = j; break }
    }
    if (close === -1) continue
    const openLine = lines[i]
    const closeLine = lines[close]
    const contentFrom = Math.min(openLine.next, closeLine.from)
    blocks.push({
      from: openLine.from,
      to: closeLine.to,
      openTo: openLine.to,
      closeFrom: closeLine.from,
      contentFrom,
      contentTo: closeLine.from,
      raw: text.slice(contentFrom, closeLine.from),
    })
    i = close
  }
  return blocks
}

export function nextFlowNodeId(doc: FlowDoc): string {
  const used = new Set(doc.nodes.map((node) => node.id))
  for (let i = 1; i <= FLOW_MAX_NODES + 1; i++) if (!used.has(`n${i}`)) return `n${i}`
  return `n${Date.now().toString(36)}`
}

export function nextFlowEdgeId(doc: FlowDoc): string {
  const used = new Set(doc.edges.map((edge) => edge.id))
  for (let i = 1; i <= FLOW_MAX_EDGES + 1; i++) if (!used.has(`e${i}`)) return `e${i}`
  return `e${Date.now().toString(36)}`
}

const LABEL_CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/

export function edgeLabelCharWidth(ch: string, fontSize = 11) {
  return LABEL_CJK.test(ch) ? fontSize : fontSize * 0.57
}

/** Full greedy wrap for 1..60 code-point edge labels (never truncates). */
export function wrapEdgeLabel(text: string, maxWidth = 220, fontSize = 11): string[] {
  const lines: string[] = []
  let line = ''
  let width = 0
  for (const ch of Array.from(text)) {
    const w = edgeLabelCharWidth(ch, fontSize)
    if (line && width + w > maxWidth) {
      lines.push(line)
      line = ''
      width = 0
    }
    line += ch
    width += w
  }
  if (line) lines.push(line)
  return lines.length ? lines : ['']
}

export function edgeLabelPlate(label?: string) {
  if (!label) return { lines: [] as string[], width: 0, height: 0 }
  const lines = wrapEdgeLabel(label)
  const textWidth = lines.reduce((max, line) => Math.max(max, Array.from(line).reduce((sum, ch) => sum + edgeLabelCharWidth(ch), 0)), 0)
  return { lines, width: Math.min(240, Math.ceil(textWidth + 16)), height: lines.length * 14 + 8 }
}

export function flowTemplate(): FlowDoc {
  return {
    version: 1,
    direction: 'TB',
    title: '流程图',
    nodes: [
      { id: 'n1', type: 'start_end', label: '打开页面' },
      { id: 'n2', type: 'process', label: '发送请求' },
      { id: 'n3', type: 'decision', label: '命中缓存？' },
      { id: 'n4', type: 'io', label: '读取响应' },
    ],
    edges: [
      { id: 'e1', from: 'n1', to: 'n2' },
      { id: 'e2', from: 'n2', to: 'n3' },
      { id: 'e3', from: 'n3', to: 'n4', label: '是' },
    ],
  }
}

export function templateBlock(): string {
  return '```' + FLOW_FENCE_INFO + '\n' + serializeFlow(flowTemplate()) + '```'
}
