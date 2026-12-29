import { useEffect, useMemo, useState } from 'react'
import { Button } from '../../components/ui'
import { RichText } from '../../components/RichText'
import { CollapsibleMindMap } from '../../components/mindmap/CollapsibleMindMap'
import { fromBranch } from '../../components/mindmap/model'
import type { Branch } from './read'

export function MindMapView({ root, onAsk }: { root: Branch | null; onAsk: (text: string) => void }) {
  const nodes = useMemo(() => fromBranch(root), [root])
  const [picked, setPicked] = useState<string | null>(root?.id ?? null)
  useEffect(() => { setPicked(root?.id ?? null) }, [root])
  const selected = nodes.find((node) => node.id === picked) ?? nodes[0]
  if (!root || !nodes.length) return <p className="studio-muted">这份导图还没有节点。</p>
  return (
    <div className="studio-map">
      <div className="studio-map-stage">
        <CollapsibleMindMap
          nodes={nodes}
          selection={selected ? { kind: 'node', id: selected.id } : null}
          onSelectNode={setPicked}
          prefix="cmm"
          className="studio-mindmap"
          ariaLabel="思维导图"
          emptyText="这份导图还没有节点。"
        />
      </div>
      {selected && (
        <div className="studio-map-detail">
          <strong>{selected.title}</strong>
          <RichText text={selected.summary || '这个节点没有更长的说明。'} />
          <Button
            type="button"
            variant="soft"
            onClick={() => onAsk(`请围绕「${selected.title}」继续讲清楚：${selected.summary || selected.title}`)}
          >就这个节点追问</Button>
        </div>
      )}
    </div>
  )
}
