import { lazy, Suspense, useMemo, useState } from 'react'
import { BookPlus, FilePlus, Orbit, RotateCw } from 'lucide-react'
import { docs } from '../api'
import { ApiError } from '../api/http'
import { indexNote, knowledgeGraph, type GraphNode, type IndexNote, type KnowledgeGraph } from '../api/v3_graph'
import { Button, Dialog } from '../components/ui'
import { BrandLoader } from '../components/BrandLoader'
import { linkKey } from '../editor/keys'
import { navigate, useAsync } from '../lib/hooks'
import { useEscape } from '../lib/shortcuts'
import { useApp } from '../state/app'
import { GraphCanvas } from './graph/GraphCanvas'
import { GraphControls } from './graph/GraphControls'
import { GraphDetail } from './graph/GraphDetail'
import { NoteMindmapWorkspace } from './graph/NoteMindmapWorkspace'
import { defaultForces } from './graph/physics'
import { defaults, filterGraph, oneHop, type Filter } from './graph/model'
import '../styles/graph.css'

const ImportDialog = lazy(() => import('./learn/ImportDialog'))
const GraphCanvas3D = lazy(() => import('./graph/GraphCanvas3D'))

function EmptyLibrary() {
  const [adding, setAdding] = useState(false)
  const [creating, setCreating] = useState(false)
  const { toast } = useApp()
  const create = async () => {
    setCreating(true)
    try {
      const doc = await docs.create({ kind: 'note', title: '未命名笔记' })
      navigate('learn', { doc: doc.id })
    } catch {
      setCreating(false)
      toast('新建失败，请在工作台检查笔记库')
    }
  }
  return <div className="kg-center">
    <div className="kg-orbit"><Orbit size={38} strokeWidth={1.3} /></div>
    <h2>从第一篇笔记开始</h2>
    <p>用 [[双链]] 串起想法，摘录资料时，图谱会自动连回出处。</p>
    <div className="kg-actions">
      <Button variant="primary" icon={<FilePlus size={16} />} loading={creating} onClick={create}>新建第一篇笔记</Button>
      <Button icon={<BookPlus size={16} />} onClick={() => setAdding(true)}>添加资料</Button>
    </div>
    {adding && <Suspense fallback={<BrandLoader variant="inline" label="正在打开添加资料…" />}>
      <ImportDialog onClose={() => setAdding(false)} onImported={source => navigate('learn', { source })} />
    </Suspense>}
  </div>
}

function Library({ data, params, reload }: { data: KnowledgeGraph; params: URLSearchParams; reload: () => void }) {
  const { toast } = useApp()
  const [busy, setBusy] = useState(false)
  const [settings, setSettings] = useState(false)
  const [forces, setForces] = useState(defaultForces)
  const [display, setDisplay] = useState({ threshold: .68, arrows: false })
  const [filter, setFilter] = useState(() => defaults(params.get('kind') === 'concept'))
  const [query, setQuery] = useState('')
  const [index, locate] = useState(0)
  const [id, setId] = useState(params.get('node'))
  const [local, setLocal] = useState(false)
  const [dim, setDim] = useState<'3d' | '2d'>(params.get('kind') === 'concept' ? '3d' : '2d')
  const [mode, setMode] = useState<'library' | 'mindmap'>(() =>
    params.get('view') === 'mindmap' || params.get('mode') === 'mindmap' ? 'mindmap' : 'library')
  const [docId, setDocId] = useState(() => params.get('doc') ?? '')
  const noteDocs = useMemo(() => data.nodes
    .filter((n): n is Extract<GraphNode, { type: 'document' }> => n.type === 'document')
    .map(n => ({ id: n.id, title: n.title, path: n.folder_path }))
    .sort((a, b) => a.path.localeCompare(b.path) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id)), [data])
  const activeDocId = noteDocs.some(doc => doc.id === docId) ? docId : noteDocs[0]?.id ?? ''
  const changeMode = (next: 'library' | 'mindmap') => {
    setMode(next)
    if (next === 'mindmap' && !noteDocs.some(doc => doc.id === docId) && noteDocs[0]) setDocId(noteDocs[0].id)
    if (next === 'library') setSettings(false)
  }
  const all = useMemo(() => new Map(data.nodes.map(n => [n.id, n])), [data])
  const network = useMemo(() => filterGraph(data, filter), [data, filter])
  const selected = network.nodes.find(n => n.id === id)
  const current = selected?.id ?? null
  const neighbors = useMemo(() => current ? oneHop(network, current) : null, [network, current])
  const visible = local && neighbors ? neighbors : network
  const term = linkKey(query)
  const results = useMemo(() => {
    if (!term) return visible.nodes
    return visible.nodes.filter(n => linkKey(n.title).includes(term) ||
      n.type === 'document' && n.tags.some(t => linkKey(t).includes(term)))
      .sort((a, b) => Number(linkKey(b.title) === term) - Number(linkKey(a.title) === term))
  }, [visible, term])
  const matches = useMemo(() => term ? new Set(results.map(n => n.id)) : null, [results, term])
  const search = (value: string) => { setQuery(value); locate(0) }
  const select = (next: string | null) => {
    search('')
    setId(next)
    if (next) setSettings(false)
    if (!next) setLocal(false)
  }
  const toggle = () => { search(''); setLocal(!local) }
  const change = (next: Filter) => { select(null); setFilter(next) }
  const open = (key: string) => {
    const node = all.get(key)
    if (!node) return
    if (node.type === 'tag') change({ ...defaults(), tag: node.title })
    else if (node.type === 'document') navigate('learn', { doc: key })
    else if (node.type === 'source') navigate('learn', { source: key })
    else navigate('learn', { source: node.source_id, node: key })
  }
  const [indexPreview, setIndexPreview] = useState<IndexNote | null>(null)
  const [indexBusy, setIndexBusy] = useState(false)
  // V14-09: always preview first (zero writes); the dialog defaults to copy and only an
  // explicit "replace" submits the base_rev the user actually saw.
  const generate = async () => {
    setBusy(true)
    try {
      setIndexPreview(await indexNote('preview'))
    } catch {
      toast('预览索引失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }
  const finishIndex = (note: IndexNote, verb: string) => {
    setIndexPreview(null)
    setFilter(defaults())
    setLocal(false)
    select(note.doc_id)
    reload()
    toast(<>{verb}《{note.title}》 · {note.linked_notes} 篇笔记
      <button className="kg-toast-open" onClick={() => navigate('learn', { doc: note.doc_id })}>打开全文</button></>)
  }
  const applyCopy = async () => {
    setIndexBusy(true)
    try {
      finishIndex(await indexNote('copy'), '已另存')
    } catch (err) {
      toast(err instanceof ApiError && err.isConflict ? '根目录中已有同名文件夹，请先改名'
        : err instanceof ApiError && err.isQuota ? '存储空间不足，索引未保存' : '另存索引失败，请稍后重试')
    } finally {
      setIndexBusy(false)
    }
  }
  const applyReplace = async () => {
    const baseRev = indexPreview?.base_rev
    if (baseRev === undefined) return
    setIndexBusy(true)
    try {
      finishIndex(await indexNote('replace', baseRev), '已替换')
    } catch (err) {
      if (err instanceof ApiError && err.isConflict && err.code === 'revision_conflict') {
        toast('索引已在别处更新，请刷新后重新预览再替换')
        try { setIndexPreview(await indexNote('preview')) } catch { setIndexPreview(null) }
      } else {
        toast(err instanceof ApiError && err.isQuota ? '存储空间不足，索引未保存' : '替换索引失败，请稍后重试')
      }
    } finally {
      setIndexBusy(false)
    }
  }
  useEscape(!!selected, () => select(null))
  useEscape(settings, () => setSettings(false))
  const canvasProps = { graph: visible, selected: current, matches, result: term && results[index]?.id || null,
    select, open, display }
  return <>
    <GraphControls data={data} filter={filter} change={change} local={local && !!selected}
      selected={!!selected} toggle={toggle} dim={dim} setDim={setDim} query={query} search={search} results={results}
      settings={settings} setSettings={setSettings} generate={generate} busy={busy}
      forces={forces} setForces={setForces} display={display} setDisplay={setDisplay}
      index={index} locate={locate} select={select} mode={mode} setMode={changeMode}
      noteDocs={noteDocs} docId={activeDocId} setDocId={setDocId} />
    <div className="kg-workspace" data-settings={mode === 'library' && settings}>
      {mode === 'mindmap' ? (
        activeDocId ? <NoteMindmapWorkspace key={activeDocId} docId={activeDocId}
            onOpenDoc={(id, offset) => navigate('learn', { doc: id, offset })}/>
          : <div className="kg-center"><h2>还没有可查看的笔记</h2><p>先在工作台创建或导入一篇笔记。</p></div>
      ) : visible.nodes.length ? (
        dim === '3d' ? (
          <Suspense fallback={<div className="kg-map kg-map--3d kg-center" aria-busy="true"><BrandLoader variant="panel" label="正在点亮 3D 星图…" /></div>}>
            <GraphCanvas3D {...canvasProps} onFallback2D={() => setDim('2d')} />
          </Suspense>
        ) : (
          <GraphCanvas {...canvasProps} forces={forces} />
        )
      ) : (
        <div className="kg-center">
          <Orbit size={30} strokeWidth={1.4} />
          <h2>这个范围内没有节点</h2>
          <Button onClick={() => change(defaults())}>重置筛选</Button>
        </div>
      )}
      {mode === 'library' && !settings && selected && neighbors && <GraphDetail node={selected} nodes={all} edges={neighbors.edges} select={select}
        local={local} toggle={toggle} open={open} />}
    </div>
    {indexPreview && (
      <Dialog title="预览知识库索引" onClose={() => { if (!indexBusy) setIndexPreview(null) }} footer={<>
        <Button variant="ghost" disabled={indexBusy} onClick={() => setIndexPreview(null)}>取消</Button>
        <Button variant="soft" disabled={indexBusy} onClick={() => void applyReplace()}>替换当前索引</Button>
        <Button variant="primary" loading={indexBusy} onClick={() => void applyCopy()}>另存为新索引</Button>
      </>}>
        <p>《{indexPreview.title}》 · {indexPreview.linked_notes} 篇笔记 · {indexPreview.sources} 份资料 · {indexPreview.concepts} 个概念
          {indexPreview.base_rev !== undefined && <span className="mono subtle"> · 当前版本 rev {indexPreview.base_rev}</span>}</p>
        <p className="subtle">默认另存为新索引，不覆盖现有索引。只有点击「替换当前索引」才会用下方预览内容替换所见版本。</p>
        <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '40vh', overflow: 'auto', margin: 0, fontSize: 12, lineHeight: 1.6 }}>{indexPreview.markdown ?? ''}</pre>
      </Dialog>
    )}
  </>
}

export function GraphView({ params }: { params: URLSearchParams }) {
  const { version } = useApp()
  const { data, error, reload } = useAsync(knowledgeGraph, [version])
  return (
    <div className="graph-page">
      {error ? <div className="kg-center">
        <h2>知识图谱加载失败</h2>
        <Button icon={<RotateCw size={15} />} onClick={reload}>重试</Button>
      </div> : !data ? <div className="kg-center" aria-busy="true"><BrandLoader variant="panel" label="正在整理关系…" /></div>
        : !data.nodes.length ? <EmptyLibrary /> : <Library key={params.toString()} data={data} params={params} reload={reload} />}
    </div>
  )
}
