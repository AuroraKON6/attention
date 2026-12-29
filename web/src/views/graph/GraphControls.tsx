import { useRef, useState } from 'react'
import { Box, Download, FileStack, FileText, Layers2, Network, RotateCcw, Search, Settings2, X } from 'lucide-react'
import { api } from '../../api'
import type { GraphNode, KnowledgeGraph } from '../../api/v3_graph'
import { useApp } from '../../state/app'
import { useEscape } from '../../lib/shortcuts'
import { defaultForces, type Forces } from './physics'
import { categories, category, labels, type Category, type Display, type Filter } from './model'

type Props = {
  data: KnowledgeGraph
  generate: () => void
  busy: boolean
  settings: boolean
  setSettings: (open: boolean) => void
  forces: Forces
  setForces: (f: Forces) => void
  display: Display
  setDisplay: (d: Display) => void
  filter: Filter
  change: (filter: Filter) => void
  local: boolean
  selected: boolean
  toggle: () => void
  dim: '3d' | '2d'
  setDim: (dim: '3d' | '2d') => void
  query: string
  search: (q: string) => void
  results: GraphNode[]
  index: number
  locate: (index: number) => void
  select: (id: string) => void
  mode: 'library' | 'mindmap'
  setMode: (mode: 'library' | 'mindmap') => void
  noteDocs: { id: string; title: string; path: string }[]
  docId: string
  setDocId: (id: string) => void
}

function SearchBox({ query, search, results, index, locate, select }: Props) {
  const [open, setOpen] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const clear = () => {
    search('')
    setOpen(false)
  }
  useEscape(open || !!query, clear)
  const choose = (n: GraphNode) => {
    setOpen(false)
    select(n.id)
    input.current?.blur()
  }
  const offset = Math.max(0, Math.min(index - 3, results.length - 8))
  return (
    <div className="kg-search" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false) }}>
      <Search size={16} />
      <input ref={input} aria-label="搜索节点" placeholder="搜索笔记、资料、概念…" value={query}
        onFocus={() => setOpen(true)}
        onChange={e => { search(e.target.value); setOpen(true) }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || !results.length) return
          if (e.key === 'Enter') choose(results[index])
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            setOpen(true)
            locate((index + results.length + (e.key === 'ArrowDown' ? 1 : -1)) % results.length)
          }
        }} />
      {query && <button aria-label="清除搜索" onClick={clear}><X size={15} /></button>}
      {open && (
        <div className="kg-results">
          <small>{query.trim() ? results.length ? '找到 ' + results.length + ' 个节点' : '当前范围没有匹配的节点' : '浏览当前范围'}</small>
          {results.slice(offset, offset + 8).map((n, i) => (
            <button key={n.id} onClick={() => choose(n)} data-active={index === offset + i} title={n.title}>
              <i style={{ background: 'var(--kg-' + category(n) + ')' }} />
              <span>{n.title}</span>
              <small>{n.type === 'document' && n.folder_path || labels[category(n)]}</small>
            </button>
          ))}
          {results.length > 8 && <div className="kg-pages">
            <button disabled={!index} onClick={() => locate(Math.max(0, index - 8))}>上一组</button>
            <span>{index + 1} / {results.length}</span>
            <button disabled={index === results.length - 1} onClick={() => locate(Math.min(results.length - 1, index + 8))}>下一组</button>
          </div>}
        </div>
      )}
    </div>
  )
}

function ExportNotes() {
  const [busy, setBusy] = useState(false)
  const { toast } = useApp()
  const download = async () => {
    setBusy(true)
    try {
      const link = document.createElement('a')
      link.href = URL.createObjectURL(await api.exportMarkdown())
      link.download = 'Lumina.md'
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    } catch {
      toast('课程笔记导出失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }
  return <button className="kg-export" title="导出课程笔记 Markdown" aria-label="导出课程笔记 Markdown"
    disabled={busy} onClick={download}><Download size={16} /></button>
}

const controls: Array<[keyof Forces, string]> = [
  ['center', '中心引力'], ['repel', '节点斥力'], ['link', '连线拉力'], ['distance', '连线长度'],
]

function Switch({ label, checked, toggle }: { label: string; checked: boolean; toggle: () => void }) {
  return <button className="kg-switch" role="switch" aria-checked={checked} onClick={toggle}>
    {label}<span />
  </button>
}

export function GraphControls(props: Props) {
  const { data, filter, change, local, selected, toggle, dim, setDim, settings, setSettings,
    generate, busy, display, setDisplay, forces, setForces, mode, setMode, noteDocs, docId, setDocId } = props
  const counts = new Map<string, number>()
  for (const n of data.nodes) counts.set(category(n), (counts.get(category(n)) ?? 0) + 1)
  const flip = (k: Category) => {
    const enabled = new Set(filter.enabled)
    if (enabled.has(k)) enabled.delete(k)
    else enabled.add(k)
    change({ ...filter, enabled })
  }
  return (
    <header className="graph-toolbar">
      <div className="kg-top">
        <h1>知识图谱</h1>
        <div className="kg-modes kg-view-mode" role="group" aria-label="图谱视图模式">
          <button aria-label="全库图谱" aria-pressed={mode === 'library'} onClick={() => setMode('library')}>
            <Layers2 size={15} /><span>全库图谱</span>
          </button>
          <button aria-label="单笔记思维导图" aria-pressed={mode === 'mindmap'} onClick={() => setMode('mindmap')}>
            <Network size={15} /><span>单笔记思维导图</span>
          </button>
        </div>
        {mode === 'mindmap' ? <label className="kg-note-pick">
          <FileText size={15} />
          <select aria-label="选择笔记" value={docId} disabled={!noteDocs.length} onChange={e => setDocId(e.target.value)}>
            {!noteDocs.length && <option value="">暂无笔记</option>}
            {noteDocs.map(doc => <option key={doc.id} value={doc.id} title={doc.path || doc.title}>{doc.title}</option>)}
          </select>
        </label> : <>
          <SearchBox {...props} />
          <button className="kg-generate" onClick={generate} disabled={busy} aria-label="生成索引笔记"
            title="在根目录生成或更新《知识库索引》，替换同名笔记正文">
            <FileStack size={16} /><span>{busy ? '正在生成…' : '生成索引笔记'}</span>
          </button>
          <div className="kg-modes kg-dim" role="group" aria-label="视图维度">
            <button aria-pressed={dim === '2d'} aria-label="2D 图谱" onClick={() => setDim('2d')}>
              <Layers2 size={15} />2D<span>图谱</span>
            </button>
            <button aria-pressed={dim === '3d'} aria-label="3D 空间" onClick={() => setDim('3d')}>
              <Box size={15} />3D<span>空间</span>
            </button>
          </div>
          <div className="kg-modes kg-range" role="group" aria-label="图谱范围">
            <button aria-pressed={!local} onClick={() => local && toggle()}>全局</button>
            <button aria-pressed={local} disabled={!selected}
              title={selected ? '只看当前选中节点直接相连的关系' : '先点选一个节点，再只看它的直接关联'}
              onClick={() => !local && toggle()}>局部</button>
          </div>
          <button className="kg-settings-trigger" aria-label="设置" title="图谱设置" aria-expanded={settings}
            onClick={() => setSettings(!settings)}><Settings2 size={18} /><span>设置</span></button>
        </>}
      </div>
      {mode === 'library' && !settings && <div className="kg-legend" role="group" aria-label="节点图例">
        {categories.map(k => <button key={k} aria-label={labels[k]} aria-pressed={filter.enabled.has(k)}
          onClick={() => flip(k)} title={labels[k] + ' · ' + (counts.get(k) ?? 0)}>
          <i style={{ background: 'var(--kg-' + k + ')' }} />{k === 'tag' ? '标签' : labels[k]}
        </button>)}
      </div>}
      {mode === 'library' && settings && <section className="kg-settings" aria-label="图谱设置">
        <header><h2>图谱设置</h2>
          {data.stats.sources > 0 && <ExportNotes />}
          <button aria-label="关闭设置" onClick={() => setSettings(false)}><X size={16} /></button>
        </header>
        <h3>筛选</h3>
        <div className="kg-kinds">
          {categories.map(k => <button key={k} aria-label={labels[k]} aria-pressed={filter.enabled.has(k)}
            onClick={() => flip(k)}>
            <i style={{ background: 'var(--kg-' + k + ')' }} />{labels[k]}<small>{counts.get(k) ?? 0}</small>
          </button>)}
        </div>
        <Switch label="显示自动关联" checked={filter.related} toggle={() => change({ ...filter, related: !filter.related })} />
        <Switch label="隐藏孤立节点" checked={filter.hideIsolated}
          toggle={() => change({ ...filter, hideIsolated: !filter.hideIsolated })} />
        <div className="kg-scopes">
          <select aria-label="按文件夹过滤" value={filter.folder} onChange={e => change({ ...filter, folder: e.target.value })}>
            <option value="">全部文件夹</option>
            {data.folders.map(f => <option key={f.id} value={f.id}>{f.path}</option>)}
          </select>
          <select aria-label="按标签过滤" value={filter.tag} onChange={e => change({ ...filter, tag: e.target.value })}>
            <option value="">全部标签</option>
            {data.tags.map(t => <option key={t}>{t}</option>)}
          </select>
        </div>
        <h3>显示</h3>
        <label>文字阈值
          <input type="range" min={20} max={150} value={Math.round(100 * display.threshold)} aria-label="节点文字缩放阈值"
            onChange={e => setDisplay({ ...display, threshold: e.target.valueAsNumber / 100 })} />
          <output>{Math.round(100 * display.threshold)}%</output>
        </label>
        <Switch label="连线箭头" checked={display.arrows} toggle={() => setDisplay({ ...display, arrows: !display.arrows })} />
        {dim === '2d' && <>
          <h3>物理力<button onClick={() => setForces(defaultForces)}><RotateCcw size={13} />重置参数</button></h3>
          {controls.map(([key, text]) => <label key={key}>{text}
            <input type="range" aria-label={text} min={key === 'distance' ? 48 : 0}
              max={key === 'distance' ? 280 : 100} value={forces[key]}
              onChange={e => setForces({ ...forces, [key]: e.target.valueAsNumber })} />
            <output>{forces[key]}</output>
          </label>)}
        </>}
      </section>}
    </header>
  )
}
