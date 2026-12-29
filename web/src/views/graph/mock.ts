import { api, docs } from '../../api'
import { ApiError } from '../../api/http'
import type { GraphNode, GraphEdge, KnowledgeGraph, IndexNoteMode } from '../../api/v3_graph'
import { linkKey } from '../../editor/keys'

// Project the existing in-memory dev library. Production has a single server-side snapshot.
export async function mockGraph(): Promise<KnowledgeGraph> {
  const [legacy, paths, sources] = await Promise.all([api.graph(), docs.paths(), docs.sources()])
  const folders = new Map<string, KnowledgeGraph['folders'][number]>()
  const tags = new Map<string, Extract<GraphNode, { type: 'tag' }>>()
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []
  const degree = { in_degree: 0, out_degree: 0, degree: 0 }
  const records = await Promise.all(paths.map(p => Promise.all([docs.get(p.id), docs.links(p.id)])))
  for (const [d, links] of records) {
    const crumbs = d.breadcrumbs ?? []
    const parts: string[] = []
    for (const f of crumbs) {
      parts.push(f.title)
      folders.set(f.id, { ...f, path: parts.join('/') })
    }
    nodes.push({ ...degree, type: 'document', id: d.id, title: d.title, tags: d.tags, folder_path: parts.join('/'),
      folder_ids: crumbs.map(f => f.id), summary: d.markdown.slice(0, 160), word_count: d.markdown.trim().length })
    for (const label of d.tags) {
      const id = 'tag:' + linkKey(label)
      if (!tags.has(id)) tags.set(id, { ...degree, id, type: 'tag', title: label, document_ids: [] })
      tags.get(id)!.document_ids.push(d.id)
    }
    for (const target of new Set(links.map(l => l.target_id))) {
      if (target) edges.push({ type: 'wikilink', source: d.id, target })
    }
  }
  for (const s of sources) nodes.push({ ...degree, type: 'source', id: s.source_id, title: s.title,
    kind: s.kind, annotation_count: 0, summary: '' })
  for (const n of legacy.nodes) nodes.push({ ...degree, type: 'concept', id: n.node_id, title: n.concept_key,
    source_id: n.source_id, health: n.health, mastery: n.retrievability, summary: n.body.slice(0, 160),
    due: Date.parse(n.next_review_at) <= Date.now(), next_review_at: n.next_review_at })
  for (const e of legacy.edges) {
    if (e.from_id) edges.push({ type: 'prereq', source: e.from_id, target: e.to_id })
  }
  const byId = new Map(nodes.map(n => [n.id, n]))
  for (const n of legacy.nodes) {
    if (byId.has(n.source_id)) edges.push({ type: 'belongs', source: n.source_id, target: n.node_id })
  }
  for (const edge of edges) {
    byId.get(edge.source)!.degree++
    byId.get(edge.target)!.degree++
    byId.get(edge.source)!.out_degree++
    byId.get(edge.target)!.in_degree++
  }
  return { nodes: [...nodes, ...tags.values()], edges, folders: [...folders.values()], tags: [...tags.values()].map(t => t.title),
    stats: { documents: paths.length, sources: sources.length, concepts: legacy.nodes.length, tags: tags.size, links: edges.length } }
}

export async function mockIndex(mode?: IndexNoteMode, baseRev?: number) {
  const title = '知识库索引'
  const { nodes, stats } = await mockGraph()
  const notes = nodes.filter(n => n.type === 'document')
  const sources = nodes.filter(n => n.type === 'source')
  const old = notes.find(n => !n.folder_path && n.title === title)
  const others = notes.filter(n => n !== old)
  const lines = ['# ' + title, '', '## 笔记', ...others.map(n =>
    '- [[' + (n.folder_path ? n.folder_path + '/' : '') + n.title + ']] ' + n.tags.map(t => '#' + t).join(' ')),
    '', '## 原始资料', ...sources.map(n => '- ' + n.kind + ' · ' + n.title), '', '## 核心概念']
  for (const source of sources) {
    const list = nodes.filter(n => n.type === 'concept' && n.source_id === source.id)
    if (list.length) lines.push('### ' + source.title, ...list.map(n => '- ' + n.title))
  }
  const markdown = lines.join('\n')
  const summary = { title, linked_notes: others.length, sources: stats.sources, concepts: stats.concepts, markdown }
  if (mode === 'preview') {
    const rev = old ? (await docs.get(old.id)).rev : 1
    return { ...summary, doc_id: old?.id ?? '', created: false, base_rev: rev, mode }
  }
  if (mode === 'copy') {
    const doc = await docs.create({ kind: 'note', title, markdown })
    return { ...summary, doc_id: doc.id, created: true, base_rev: doc.rev, mode }
  }
  if (mode === 'replace') {
    if (!old) throw new ApiError(409, 'revision_conflict', { rev: 0 })
    const current = await docs.get(old.id)
    if (baseRev !== current.rev) throw new ApiError(409, 'revision_conflict', { rev: current.rev })
    const doc = await docs.patch(old.id, { base_rev: current.rev, markdown })
    return { ...summary, doc_id: doc.id, created: false, base_rev: doc.rev, mode }
  }
  const doc = old ? await docs.patch(old.id, { base_rev: (await docs.get(old.id)).rev, markdown })
    : await docs.create({ kind: 'note', title, markdown })
  return { doc_id: doc.id, title, created: !old, linked_notes: others.length, sources: stats.sources, concepts: stats.concepts }
}
