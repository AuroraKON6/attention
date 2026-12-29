import type { GraphEdge, GraphNode, KnowledgeGraph } from '../../api/v3_graph'

export const labels = { document: '笔记', source: '资料', concept: '概念', tag: '标签聚类' }
export type Category = keyof typeof labels
export const categories = Object.keys(labels) as Category[]
export type Link = GraphEdge | { type: 'member'; source: string; target: string }
export type Network = { nodes: GraphNode[]; edges: Link[] }
export type Filter = { enabled: Set<Category>; folder: string; tag: string; related: boolean; hideIsolated: boolean }

export function category(node: GraphNode): Category {
  return node.type
}

export function defaults(concepts = false): Filter {
  return { enabled: new Set(concepts ? ['concept'] : categories), folder: '', tag: '', related: true, hideIsolated: false }
}

// Use server-resolved tag membership (NFKC + casefold), even for differently spelled labels.
export function filterGraph(data: KnowledgeGraph, { enabled, folder, tag, related, hideIsolated }: Filter): Network {
  const members = data.nodes.filter(n => n.type === 'tag')
  const tagged = new Set(members.find(t => t.title === tag)?.document_ids)
  const scoped = folder || tag
  const docs = new Set(data.nodes.filter(n => n.type === 'document' &&
    (!folder || n.folder_ids.includes(folder)) && (!tag || tagged.has(n.id))).map(n => n.id))
  const sources = new Set(data.edges.filter(e => e.type === 'citation' && docs.has(e.source)).map(e => e.target))
  const concepts = new Set(data.edges.filter(e => e.type === 'belongs' && sources.has(e.source)).map(e => e.target))
  const nodes = data.nodes.filter(n => {
    if (!enabled.has(category(n))) return false
    if (n.type === 'tag') return n.document_ids.some(id => docs.has(id))
    if (n.type === 'document') return docs.has(n.id)
    return !scoped || (n.type === 'source' ? sources : concepts).has(n.id)
  })
  const ids = new Set(nodes.map(n => n.id))
  const edges: Link[] = data.edges.filter(e => (related || e.type !== 'related') && ids.has(e.source) && ids.has(e.target))
  for (const t of members) {
    if (!ids.has(t.id)) continue
    for (const source of t.document_ids) {
      if (ids.has(source)) edges.push({ source, target: t.id, type: 'member' })
    }
  }
  if (!hideIsolated) return { nodes, edges }
  const linked = new Set(edges.flatMap(e => [e.source, e.target]))
  return { nodes: nodes.filter(n => linked.has(n.id)), edges }
}

export function oneHop(net: Network, id: string): Network {
  const ids = new Set([id])
  const edges = net.edges.filter(e => e.source === id || e.target === id)
  for (const e of edges) {
    ids.add(e.source)
    ids.add(e.target)
  }
  return { nodes: net.nodes.filter(n => ids.has(n.id)), edges }
}

export type Display = { threshold: number; arrows: boolean }

// Delay selection until a second tap is ruled out. Opening a drawer moves the hit target.
export function clicks(select: (id: string | null) => void, open: (id: string) => void) {
  let timer = 0, pending: string | null = null
  return {
    hit(id: string | null) {
      clearTimeout(timer)
      if (id && pending === id) {
        pending = null
        open(id)
      } else {
        pending = id
        timer = window.setTimeout(() => { pending = null; select(id) }, 265)
      }
    },
    cancel() { clearTimeout(timer); pending = null },
  }
}
