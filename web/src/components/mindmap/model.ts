export type MindNode = {
  id: string
  parent_id: string | null
  title: string
  summary: string
  kind: string
}

export type MindTree = {
  byId: Map<string, MindNode>
  children: Map<string, MindNode[]>
  roots: string[]
}

export type MindBox = MindNode & {
  depth: number
  x: number
  y: number
  w: number
  h: number
  pillW: number
  hasChildren: boolean
}

export type MindEdge = { source: string; target: string }

export type MindLayout = {
  boxes: MindBox[]
  edges: MindEdge[]
  width: number
  height: number
}

const PAD = 34
const COL_GAP = 72
const ROW_GAP = 14
const ROOT_PILL = 194
const LEVEL1_PILL = 168
const DEEP_PILL = 154
const ROOT_H = 48
const NODE_H = 40
const TOGGLE = 30

function str(value: unknown) {
  return typeof value === 'string' ? value : ''
}

/** Flat adapter from Studio Branch tree (`label/note/children`). */
export function fromBranch(root: { id: string; label: string; note: string; children: unknown[] } | null): MindNode[] {
  if (!root) return []
  const out: MindNode[] = []
  const seen = new Set<string>()
  const walk = (node: { id: string; label: string; note: string; children: unknown[] }, parent: string | null, prefix: string) => {
    const rawId = str(node.id) || prefix
    let id = rawId
    let n = 1
    while (seen.has(id)) id = rawId + '-' + ++n
    seen.add(id)
    out.push({
      id, parent_id: parent, title: str(node.label) || '节点', summary: str(node.note),
      kind: parent ? 'branch' : 'root',
    })
    const kids = Array.isArray(node.children) ? node.children : []
    kids.forEach((child, i) => {
      if (child && typeof child === 'object') walk(child as typeof node, id, id + '-' + i)
    })
  }
  walk(root, null, root.id || 'root')
  return out
}

/** Flat adapter from Graph `NoteMindMapData` (`title/summary/kind` + parent_id). */
export function fromNoteData(data: {
  root_id: string
  nodes: { id: string; parent_id: string | null; title: string; summary: string; kind: string }[]
}): MindNode[] {
  const out: MindNode[] = []
  const seen = new Set<string>()
  for (const node of data.nodes) {
    if (!node.id || seen.has(node.id)) continue
    seen.add(node.id)
    const isRoot = node.id === data.root_id || !node.parent_id
    out.push({
      id: node.id,
      parent_id: isRoot ? null : node.parent_id,
      title: str(node.title) || '节点',
      summary: str(node.summary),
      kind: isRoot ? 'root' : (str(node.kind) || 'heading'),
    })
  }
  return out
}

export function buildTree(nodes: MindNode[]): MindTree {
  const byId = new Map<string, MindNode>()
  for (const node of nodes) if (node.id && !byId.has(node.id)) byId.set(node.id, node)
  const children = new Map<string, MindNode[]>()
  for (const node of byId.values()) {
    if (!node.parent_id || node.parent_id === node.id || !byId.has(node.parent_id)) continue
    const list = children.get(node.parent_id) ?? []
    list.push(node)
    children.set(node.parent_id, list)
  }
  const roots: string[] = []
  for (const node of byId.values()) {
    if (!node.parent_id || node.parent_id === node.id || !byId.has(node.parent_id)) roots.push(node.id)
  }
  const seen = new Set<string>()
  const visit = (id: string) => {
    if (seen.has(id)) return
    seen.add(id)
    for (const kid of children.get(id) ?? []) visit(kid.id)
  }
  roots.forEach(visit)
  // Promote the first node of any disconnected/cyclic component to a visible root.
  for (const id of byId.keys()) {
    if (seen.has(id)) continue
    const node = byId.get(id)!
    if (node.parent_id) {
      const list = children.get(node.parent_id)
      if (list) children.set(node.parent_id, list.filter((kid) => kid.id !== id))
    }
    roots.push(id)
    visit(id)
  }
  return { byId, children, roots }
}

export function rootsOf(nodes: MindNode[]) {
  return buildTree(nodes).roots
}

export function expandableIds(nodes: MindNode[]) {
  const tree = buildTree(nodes)
  const out = new Set<string>()
  for (const [id, kids] of tree.children) if (kids.length) out.add(id)
  return out
}

function boxFor(depth: number, hasChildren: boolean) {
  const pillW = depth === 0 ? ROOT_PILL : depth === 1 ? LEVEL1_PILL : DEEP_PILL
  return { pillW, w: pillW + (hasChildren ? TOGGLE : 0), h: depth === 0 ? ROOT_H : NODE_H }
}

type Measured = {
  id: string
  depth: number
  node: MindNode
  hasChildren: boolean
  pillW: number
  w: number
  h: number
  height: number
  kids: Measured[]
}

/** Computes visible subtree height for the current expanded set. */
function measure(id: string, depth: number, tree: MindTree, expanded: Set<string>, seen: Set<string>): Measured | null {
  if (seen.has(id)) return null
  const node = tree.byId.get(id)
  if (!node) return null
  seen.add(id)
  const childNodes = tree.children.get(id) ?? []
  const hasChildren = childNodes.length > 0
  const size = boxFor(depth, hasChildren)
  const kids: Measured[] = []
  if (hasChildren && expanded.has(id)) {
    for (const child of childNodes) {
      const m = measure(child.id, depth + 1, tree, expanded, seen)
      if (m) kids.push(m)
    }
  }
  let height = size.h
  if (kids.length) {
    const total = kids.reduce((sum, kid) => sum + kid.height, 0) + ROW_GAP * (kids.length - 1)
    height = Math.max(height, total)
  }
  return { id, depth, node, hasChildren, ...size, height, kids }
}

function place(sub: Measured, top: number, out: { boxes: MindBox[]; edges: MindEdge[] }, edges: MindEdge[]) {
  const x = PAD + sub.depth * (DEEP_PILL + COL_GAP)
  const center = top + sub.height / 2
  out.boxes.push({
    ...sub.node, depth: sub.depth, x, y: center - sub.h / 2, w: sub.w, h: sub.h,
    pillW: sub.pillW, hasChildren: sub.hasChildren,
  })
  if (!sub.kids.length) return
  const total = sub.kids.reduce((sum, kid) => sum + kid.height, 0) + ROW_GAP * (sub.kids.length - 1)
  let cursor = top + (sub.height - total) / 2
  for (const kid of sub.kids) {
    edges.push({ source: sub.id, target: kid.id })
    place(kid, cursor, out, edges)
    cursor += kid.height + ROW_GAP
  }
}

export function layoutMindmap(nodes: MindNode[], expanded: Set<string>, extraRoots?: string[]): MindLayout {
  const tree = buildTree(nodes)
  const rootIds = extraRoots?.length ? extraRoots : tree.roots
  const seen = new Set<string>()
  const measured: Measured[] = []
  for (const id of rootIds) {
    const m = measure(id, 0, tree, expanded, seen)
    if (m) measured.push(m)
  }
  const total = measured.reduce((sum, m) => sum + m.height, 0) + ROW_GAP * Math.max(0, measured.length - 1)
  let cursor = PAD
  const out = { boxes: [] as MindBox[], edges: [] as MindEdge[] }
  const edges: MindEdge[] = []
  for (const root of measured) {
    place(root, cursor, out, edges)
    cursor += root.height + ROW_GAP
  }
  let width = 240
  let height = 120
  for (const box of out.boxes) {
    width = Math.max(width, box.x + box.w + PAD)
    height = Math.max(height, box.y + box.h + PAD)
  }
  height = Math.max(height, total + PAD * 2)
  // Keep edges only between boxes that were laid out (defensive against cycles).
  const laid = new Set(out.boxes.map((b) => b.id))
  return {
    boxes: out.boxes,
    edges: edges.filter((e) => laid.has(e.source) && laid.has(e.target)),
    width,
    height,
  }
}

export function edgePath(parent: MindBox, child: MindBox) {
  const x1 = parent.x + parent.w
  const y1 = parent.y + parent.h / 2
  const x2 = child.x
  const y2 = child.y + child.h / 2
  const bend = Math.max(34, (x2 - x1) * 0.46)
  return `M${x1} ${y1} C${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
}

export const PALETTE_LIGHT = ['#f3e5da', '#e3eee7', '#e9e6f4', '#f3ecd5', '#dfeef1']
export const PALETTE_DARK = ['#3d2a21', '#243a32', '#2c2d48', '#3b3425', '#233a3f']
export const INK_LIGHT = ['#7c3f28', '#1f5e4d', '#49448a', '#7a5a16', '#1c5a6b']
export const INK_DARK = ['#f0b093', '#9fe0c7', '#c3c4ff', '#e8cf8f', '#a6e0ef']
