import { apiMode } from './index'
import { createTransport } from './http'
import type { Health } from './types'
import type { SourceKindV3 } from './v3types'

type Base = { id: string; title: string; in_degree: number; out_degree: number; degree: number }
export type GraphNode = Base & (
  | { type: 'document'; folder_path: string; folder_ids: string[]; summary: string; tags: string[]; word_count: number }
  | { type: 'source'; kind: SourceKindV3; summary: string; annotation_count: number }
  | { type: 'concept'; source_id: string; summary: string; health: Health; mastery: number; due: boolean; next_review_at: string }
  | { type: 'tag'; document_ids: string[] }
)
export type GraphEdge = { source: string; target: string } & (
  | { type: 'wikilink' | 'prereq' | 'belongs' }
  | { type: 'related'; reason: string; weight: number }
  | { type: 'citation'; annotation_ids: string[] }
)
export interface KnowledgeGraph {
  nodes: GraphNode[]
  edges: GraphEdge[]
  stats: { documents: number; sources: number; concepts: number; tags: number; links: number }
  tags: string[]
  folders: { id: string; path: string; title: string }[]
}

const env = import.meta.env
const base = env.VITE_LUMINA_API_BASE ?? (env.PROD ? '' : '/api')
const user = new URLSearchParams(location.search).get('user') ?? env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, user)

export async function knowledgeGraph(): Promise<KnowledgeGraph> {
  if (apiMode === 'mock') return (await import('../views/graph/mock')).mockGraph()
  return transport.call('GET', '/v3/graph')
}

export type IndexNoteMode = 'preview' | 'copy' | 'replace'

export type IndexNote = {
  doc_id: string; title: string; created: boolean; linked_notes: number; sources: number; concepts: number
  /** Additive V14-09 fields: present for preview/copy/replace, absent on the legacy overwrite call. */
  markdown?: string; base_rev?: number; mode?: IndexNoteMode
}

/**
 * V14-09: preview first (zero writes), default to copy (a new root note), and only replace
 * the current index when the caller passes the `baseRev` it actually showed the user.
 * Calling with no mode keeps the legacy overwrite behaviour for old clients.
 */
export async function indexNote(mode?: IndexNoteMode, baseRev?: number): Promise<IndexNote> {
  if (apiMode === 'mock') return (await import('../views/graph/mock')).mockIndex(mode, baseRev)
  const body = mode === undefined ? undefined
    : { mode, ...(mode === 'replace' && baseRev !== undefined ? { base_rev: baseRev } : {}) }
  return transport.call('POST', '/v3/graph/index-note', body)
}

export interface MindmapNode {
  id: string
  parent_id: string | null
  title: string
  summary: string
  block_id: string
  kind: string
}

export interface MindmapEdge {
  source: string
  target: string
  type: 'contains'
}

export interface NoteMindMapData {
  doc_id: string
  rev: number
  root_id: string
  nodes: MindmapNode[]
  edges: MindmapEdge[]
}

export interface GraphInsightRequest {
  view: 'note' | 'library'
  doc_id?: string
  rev?: number
  node_ids: string[]
  model?: string
  question?: string
}

export interface GraphInsightCitation {
  doc_id: string
  block_id: string
  label: string
}

export interface GraphInsightResult {
  cache_key: string
  cached: boolean
  kind: 'explain' | 'compare'
  markdown: string
  citations: GraphInsightCitation[]
}

async function mockMindmap(docId: string): Promise<NoteMindMapData> {
  const doc = await (await import('./index')).docs.get(docId)
  const nodes: MindmapNode[] = [{ id: 'n0', parent_id: null, title: doc.title, summary: '', block_id: '0', kind: 'root' }]
  const edges: MindmapEdge[] = []
  const stack: { level: number; id: string }[] = [{ level: 0, id: 'n0' }]
  let offset = 0
  for (const line of doc.markdown.split('\n')) {
    const start = offset
    offset += line.length + 1
    const match = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (!match || nodes.length >= 300) continue
    const level = match[1].length
    while (stack.length > 1 && stack[stack.length - 1].level >= level) stack.pop()
    const id = 'n' + nodes.length
    nodes.push({
      id, parent_id: stack[stack.length - 1].id,
      title: match[2].replace(/[*_`~]|\[\[|\]\]/g, '').trim() || '章节',
      summary: '', block_id: String(start), kind: 'heading',
    })
    edges.push({ source: stack[stack.length - 1].id, target: id, type: 'contains' })
    stack.push({ level, id })
  }
  return { doc_id: docId, rev: doc.rev, root_id: 'n0', nodes, edges }
}

export async function fetchMindmap(docId: string, signal?: AbortSignal): Promise<NoteMindMapData> {
  if (apiMode === 'mock') return mockMindmap(docId)
  return transport.call('GET', '/v3/graph/mindmap', undefined, { doc_id: docId }, signal)
}

export async function graphInsight(body: GraphInsightRequest, signal?: AbortSignal): Promise<GraphInsightResult> {
  if (apiMode === 'mock') {
    const data = body.view === 'note' && body.doc_id ? await mockMindmap(body.doc_id) : null
    const picked = body.node_ids.map(id => data?.nodes.find(node => node.id === id)).filter(Boolean)
    const labels = picked.map(node => node!.title)
    const kind = body.node_ids.length === 2 ? 'compare' as const : 'explain' as const
    const markdown = kind === 'compare'
      ? `## 本地演示对比\n\n**${labels[0] ?? '节点 A'}** 与 **${labels[1] ?? '节点 B'}** 的异同可在接入模型后查看。`
      : `## 本地演示深讲\n\n围绕「${labels[0] ?? '节点'}」的通俗讲解可在接入模型后查看。`
    return {
      cache_key: 'mock:' + body.node_ids.join('|') + ':' + (body.question ?? ''),
      cached: false, kind, markdown,
      citations: picked.map(node => ({
        doc_id: body.doc_id ?? '', block_id: node!.block_id, label: node!.title,
      })),
    }
  }
  return transport.call('POST', '/v3/graph/insight', body, undefined, signal)
}
