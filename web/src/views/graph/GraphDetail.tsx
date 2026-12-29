import { ArrowRight, BookOpen, Folder, Layers, LocateFixed, Network, X } from 'lucide-react'
import type { GraphNode } from '../../api/v3_graph'
import { Button } from '../../components/ui'
import { navigate } from '../../lib/hooks'
import { pct, shortDate } from '../../lib/format'
import { category, labels, type Link } from './model'

type Props = {
  node: GraphNode
  nodes: Map<string, GraphNode>
  edges: Link[]
  select: (id: string | null) => void
  local: boolean
  toggle: () => void
  open: (id: string) => void
}

const relations = {
  wikilink: ['链接到', '链接自'], citation: ['引用资料', '引用笔记'], prereq: ['后续概念', '先修概念'],
  member: ['所属标签', '标签笔记'], belongs: ['资料中的概念', '所属资料'], related: ['自动关联', '自动关联'],
}

export function GraphDetail({ node, nodes, edges, select, local, toggle, open }: Props) {
  const groups = new Map<string, Link[]>()
  for (const edge of edges) {
    const label = relations[edge.type][edge.source === node.id ? 0 : 1]
    if (!groups.has(label)) groups.set(label, [])
    groups.get(label)!.push(edge)
  }
  return (
    <aside className="kg-panel" aria-label="节点详情">
      <header>
        <i style={{ background: 'var(--kg-' + category(node) + ')' }} />
        {node.type === 'tag' ? '标签' : labels[category(node)]}
        <button aria-label="关闭详情" onClick={() => select(null)}><X size={18} /></button>
      </header>
      <div className="kg-body" key={node.id}>
        <h2>{node.title}</h2>
        {node.type === 'document' && <>
          <p className="kg-meta"><Folder size={14} />{node.folder_path || '根目录'} · {node.word_count} 字</p>
          {!!node.tags.length && <div className="kg-tags">{node.tags.map(t => <span key={t}>#{t}</span>)}</div>}
        </>}
        {node.type === 'source' && <p className="kg-meta">{node.kind.toUpperCase()} · {node.annotation_count} 条摘录</p>}
        {node.type === 'concept' && <>
          <p className="kg-meta">{nodes.get(node.source_id)?.title}</p>
          <div className="kg-memory">
            <span>掌握度 {pct(node.mastery)}</span>
            <span>{node.due ? '已到期' : shortDate(node.next_review_at) + ' 复习'}</span>
            <progress max={1} value={node.mastery} />
          </div>
        </>}
        {node.type === 'tag' ? <p className="kg-meta">全库共 {node.document_ids.length} 篇笔记</p> :
          node.summary && <p className="kg-summary">{node.summary}</p>}
        <div className="kg-actions">
          <Button variant="primary" icon={<BookOpen size={16} />} onClick={() => open(node.id)}
            aria-label={node.type === 'document' ? '打开笔记' : undefined}>
            {node.type === 'tag' ? '查看标签下的笔记' : '打开全文'}
          </Button>
          {node.type === 'concept' && <Button icon={<Layers size={16} />} onClick={() => navigate('review')}>去复习</Button>}
        </div>
        <button className="kg-local" onClick={toggle}>
          <Network size={15} />{local ? '返回全局图谱' : '只看直接关联'}<ArrowRight size={15} />
        </button>
        {!edges.length && <p className="kg-none">当前范围内还没有直接关联</p>}
        {[...groups].map(([name, links]) => (
          <section key={name}>
            <h3><Network size={15} />{name} · {links.length}</h3>
            {links.map(edge => {
              const neighbor = nodes.get(edge.source === node.id ? edge.target : edge.source)!
              return <div className="kg-related" key={edge.type + neighbor.id}>
                <button title={neighbor.title} onClick={() => select(neighbor.id)}>
                  <i style={{ background: 'var(--kg-' + category(neighbor) + ')' }} />
                  <span>{neighbor.title}</span>
                  <small title={edge.type === 'related' ? edge.reason : undefined}>{edge.type === 'related' ? edge.reason : labels[category(neighbor)]}</small>
                </button>
                {edge.type === 'citation' && edge.annotation_ids.map((aid, index) => (
                  <button className="kg-replay" key={aid} onClick={() => navigate('learn', {
                    doc: edge.source, source: edge.target, annotation: aid,
                  })}>
                    <LocateFixed size={14} />回到出处{edge.annotation_ids.length > 1 && ' ' + (index + 1)}
                  </button>
                ))}
              </div>
            })}
          </section>
        ))}
      </div>
    </aside>
  )
}
