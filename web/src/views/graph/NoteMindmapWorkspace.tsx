import { useEffect, useMemo, useRef, useState } from 'react'
import { ExternalLink, LocateFixed, RotateCw } from 'lucide-react'
import { fetchMindmap, type NoteMindMapData } from '../../api/v3_graph'
import { BrandLoader } from '../../components/BrandLoader'
import { Button } from '../../components/ui'
import { GraphInsight, type GraphInsightTarget } from './GraphInsight'
import { NoteMindMap, type MindmapSelection } from './NoteMindMap'

export function NoteMindmapWorkspace({ docId, onOpenDoc }: {
  docId: string
  onOpenDoc: (docId: string, offset?: number) => void
}) {
  const [data, setData] = useState<NoteMindMapData>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [selection, setSelection] = useState<MindmapSelection>(null)
  const [local, setLocal] = useState(false)
  const seqRef = useRef(0)

  useEffect(() => {
    setSelection(null); setLocal(false); setData(undefined); setError(false); setLoading(true)
    if (!docId) { setLoading(false); return }
    const controller = new AbortController()
    const seq = ++seqRef.current
    fetchMindmap(docId, controller.signal).then(next => {
      if (controller.signal.aborted || seq !== seqRef.current) return
      setData(next); setLoading(false)
    }).catch(cause => {
      if (controller.signal.aborted || seq !== seqRef.current) return
      if ((cause as { name?: string })?.name === 'AbortError') return
      setError(true); setLoading(false)
    })
    return () => { controller.abort() }
  }, [docId, attempt])

  const byId = useMemo(() => new Map((data?.nodes ?? []).map(node => [node.id, node])), [data])
  const target = useMemo<GraphInsightTarget | null>(() => {
    if (!data || !selection) return null
    if (selection.kind === 'node') {
      const node = byId.get(selection.id)
      return node ? { kind: 'node', id: node.id, label: node.title, detail: node.summary } : null
    }
    const source = byId.get(selection.source)
    const destination = byId.get(selection.target)
    if (!source || !destination) return null
    return {
      kind: 'edge', source: source.id, target: destination.id,
      sourceLabel: source.title, targetLabel: destination.title,
    }
  }, [data, selection, byId])

  const localData = useMemo<NoteMindMapData | undefined>(() => {
    if (!local || !data || !selection) return data
    const keep = new Set<string>()
    if (selection.kind === 'node') {
      const node = byId.get(selection.id)
      if (!node) return data
      keep.add(node.id)
      if (node.parent_id && byId.has(node.parent_id)) keep.add(node.parent_id)
      for (const item of data.nodes) if (item.parent_id === node.id) keep.add(item.id)
    } else {
      keep.add(selection.source); keep.add(selection.target)
    }
    return {
      ...data,
      nodes: data.nodes.filter(node => keep.has(node.id)),
      edges: data.edges.filter(edge => keep.has(edge.source) && keep.has(edge.target)),
    }
  }, [local, data, selection, byId])

  const closeInsight = () => { setSelection(null); setLocal(false) }
  const reload = () => setAttempt(value => value + 1)

  if (loading) return <>
    <div className="nmm-main"><div className="kg-center" aria-busy="true"><BrandLoader variant="panel" label="正在梳理思维导图…" /></div></div>
    <GraphInsight view="note" docId={docId} target={null}/>
  </>
  if (error) return <>
    <div className="nmm-main"><div className="kg-center">
      <h2>思维导图加载失败</h2>
      <Button icon={<RotateCw size={15}/>} onClick={reload}>重试</Button>
    </div></div>
    <GraphInsight view="note" docId={docId} target={null}/>
  </>
  if (!data || !data.nodes.length) return <>
    <div className="nmm-main"><div className="kg-center">
      <h2>还没有可查看的笔记</h2>
      <p>先在工作台创建或导入一篇笔记。</p>
    </div></div>
    <GraphInsight view="note" docId={docId} target={null}/>
  </>
  return <>
    <div className="nmm-main">
      <div className="nmm-toolbar">
        <div className="nmm-info">
          <strong>{data.nodes[0]?.title || '笔记'}</strong>
          <small>{data.nodes.length} 个节点 · 版本 {data.rev}</small>
        </div>
        <div className="nmm-actions">
          <Button variant="ghost" size="sm" icon={<ExternalLink size={15}/>} onClick={() => onOpenDoc(data.doc_id)}>打开全文</Button>
          <Button variant={local ? 'soft' : 'ghost'} size="sm" icon={<LocateFixed size={15}/>} aria-pressed={local}
            disabled={!selection} title="只看当前选中节点与直接相连的层级" onClick={() => setLocal(value => !value)}>局部视图</Button>
        </div>
      </div>
      <NoteMindMap data={localData ?? data} selection={selection}
        onSelectNode={id => setSelection({ kind: 'node', id })}
        onSelectEdge={(source, target) => setSelection({ kind: 'edge', source, target })}/>
    </div>
    <GraphInsight view="note" docId={data.doc_id} rev={data.rev} target={target} onClose={closeInsight}
      onSaved={nextRev => setData(previous => previous ? { ...previous, rev: nextRev } : previous)}/>
  </>
}
