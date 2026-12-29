import { useMemo } from 'react'
import type { MindmapNode, NoteMindMapData } from '../../api/v3_graph'
import { CollapsibleMindMap, type MindMapSelection as SharedSelection } from '../../components/mindmap/CollapsibleMindMap'
import { fromNoteData } from '../../components/mindmap/model'

export type MindmapSelection = SharedSelection

interface Props {
  data: NoteMindMapData
  selection: MindmapSelection
  onSelectNode: (id: string) => void
  onSelectEdge: (source: string, target: string) => void
}

/**
 * Knowledge-graph note mindmap, backed by the shared CollapsibleMindMap.
 * Starts with only root + first level visible; toggling never selects a node or edge,
 * so GraphInsight only reacts to node/edge body clicks.
 */
export function NoteMindMap({ data, selection, onSelectNode, onSelectEdge }: Props) {
  const nodes = useMemo(() => fromNoteData({
    root_id: data.root_id,
    nodes: data.nodes.map((node: MindmapNode) => ({
      id: node.id, parent_id: node.parent_id, title: node.title, summary: node.summary, kind: node.kind,
    })),
  }), [data])
  const rootTitle = data.nodes.find((node) => node.id === data.root_id)?.title || '笔记'
  return (
    <CollapsibleMindMap
      nodes={nodes}
      selection={selection}
      onSelectNode={onSelectNode}
      onSelectEdge={onSelectEdge}
      prefix="nmm"
      className="note-mindmap"
      ariaLabel={`${rootTitle} 思维导图`}
      emptyText="这篇笔记还没有可展开的节点。"
    />
  )
}
