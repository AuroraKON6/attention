import { useEffect, useRef, useState, type MutableRefObject } from 'react'
import { createRoot } from 'react-dom/client'
import type { Connection, EdgeChange, NodeChange } from '@xyflow/react'
import FlowCanvas, { type FlowLiveDraft, type FlowRfEdge, type FlowRfNode } from './FlowCanvas'
import {
  FLOW_MAX_BYTES, FLOW_NODE_TYPES, FLOW_TYPE_LABEL, flowByteLength, parseFlow, serializeFlow,
  nextFlowEdgeId, nextFlowNodeId, type FlowDoc, type FlowEdge, type FlowNode, type FlowNodeType,
} from './model'
import { autoLayoutDoc, resolveFlowPositions, type FlowPositions } from './layout'
import { exportFlowPng, exportFlowSvg } from './export'

export interface FlowEditorOptions {
  source: string
  onSave: () => Promise<void>
  writeSource: (canonical: string) => boolean
  toast?: (message: string) => void
  onClosed?: () => void
}

export interface FlowEditorHandle {
  close: () => Promise<void>
}

const MAX_HISTORY = 100
const MAX_HISTORY_BYTES = 1024 * 1024

function roundPos(value: number) {
  return Math.round(value * 100) / 100
}

function historyBytes(entries: string[]) {
  let total = 0
  for (const entry of entries) total += new TextEncoder().encode(entry).length
  return total
}

function FlowEditorModal({
  source, onSave, writeSource, toast, onClosed, apiRef,
}: FlowEditorOptions & {
  apiRef: MutableRefObject<{ close: () => Promise<void> } | null>
  onClosed?: () => void
}) {
  const parsed = parseFlow(source)
  const [model, setModel] = useState<FlowDoc>(() => parsed.ok ? parsed.doc : {
    version: 1, direction: 'TB', nodes: [{ id: 'n1', type: 'process', label: '流程图' }], edges: [],
  })
  const [fitToken, setFitToken] = useState(0)
  const [, setHistoryTick] = useState(0)
  const modelRef = useRef(model)
  modelRef.current = model
  const pastRef = useRef<string[]>([])
  const futureRef = useRef<string[]>([])
  const lastMergeRef = useRef<string | null>(null)
  const dragBaseRef = useRef<string | null>(null)
  const lastWrittenRef = useRef(source)
  const liveDraftRef = useRef<FlowLiveDraft | null>(null)
  const closingPromiseRef = useRef<Promise<void> | null>(null)
  const finishedRef = useRef(false)

  function refreshHistory() {
    setHistoryTick((tick) => tick + 1)
  }
  function trimHistory() {
    while (pastRef.current.length > MAX_HISTORY ||
           (pastRef.current.length > 0 && historyBytes(pastRef.current) > MAX_HISTORY_BYTES)) {
      pastRef.current.shift()
    }
  }
  function writeModel(next: FlowDoc) {
    const canon = serializeFlow(next)
    if (writeSource(canon)) lastWrittenRef.current = canon
    else toast?.('流程图块已被其他设备修改或删除，已停止写回以避免覆盖')
  }
  function pushAndWrite(base: string, next: FlowDoc, mergeKey?: string): boolean {
    const nextCanon = serializeFlow(next)
    if (nextCanon === base) return true
    if (flowByteLength(nextCanon) > FLOW_MAX_BYTES) {
      toast?.('流程图数据超过 64 KiB 上限，本次修改未写入')
      return false
    }
    const merging = Boolean(mergeKey && mergeKey === lastMergeRef.current && pastRef.current.length > 0)
    if (!merging) {
      pastRef.current.push(base)
      trimHistory()
      futureRef.current = []
    }
    lastMergeRef.current = mergeKey ?? null
    modelRef.current = next
    setModel(next)
    writeModel(next)
    refreshHistory()
    return true
  }

  function restoreSnapshot(canon: string) {
    const result = parseFlow(canon)
    if (!result.ok) return
    lastMergeRef.current = null
    futureRef.current = []
    modelRef.current = result.doc
    setModel(result.doc)
    lastWrittenRef.current = canon
    refreshHistory()
  }
  function commit(next: FlowDoc, mergeKey?: string) {
    pushAndWrite(serializeFlow(modelRef.current), next, mergeKey)
  }
  function applySnapshot(canon: string) {
    const result = parseFlow(canon)
    if (!result.ok) return
    modelRef.current = result.doc
    setModel(result.doc)
    writeModel(result.doc)
    lastMergeRef.current = null
    dragBaseRef.current = null
    refreshHistory()
  }
  function undo() {
    if (!pastRef.current.length) return
    const previous = pastRef.current.pop()!
    futureRef.current.push(serializeFlow(modelRef.current))
    applySnapshot(previous)
  }
  function redo() {
    if (!futureRef.current.length) return
    const next = futureRef.current.pop()!
    pastRef.current.push(serializeFlow(modelRef.current))
    trimHistory()
    applySnapshot(next)
  }
  function edgesFor(doc: FlowDoc): FlowEdge[] { return doc.edges }

  function onNodesChange(changes: NodeChange<FlowRfNode>[]) {
    const removes = changes.filter((change) => change.type === 'remove').map((change) => change.id)
    const positions = changes.filter((change) => change.type === 'position' && change.position)
    if (!removes.length && !positions.length) return
    const base = serializeFlow(modelRef.current)
    let next = modelRef.current
    if (positions.length) {
      if (!dragBaseRef.current) dragBaseRef.current = base
      const map = new Map<string, { x: number; y: number }>()
      for (const change of positions) {
        if (change.type === 'position' && change.position) {
          map.set(change.id, { x: roundPos(change.position.x), y: roundPos(change.position.y) })
        }
      }
      next = { ...next, nodes: next.nodes.map((node) => map.has(node.id) ? { ...node, pos: map.get(node.id)! } : node) }
      if (flowByteLength(serializeFlow(next)) > FLOW_MAX_BYTES) return
    }
    if (removes.length) {
      const set = new Set(removes)
      const nodes = next.nodes.filter((node) => !set.has(node.id))
      if (nodes.length < 1) { toast?.('流程图至少保留一个节点'); return }
      next = { ...next, nodes, edges: edgesFor(next).filter((edge) => !set.has(edge.from) && !set.has(edge.to)) }
      dragBaseRef.current = null
      pushAndWrite(base, next)
      return
    }
    modelRef.current = next
    setModel(next)
  }

  function onEdgesChange(changes: EdgeChange<FlowRfEdge>[]) {
    const removes = changes.filter((change) => change.type === 'remove').map((change) => change.id)
    if (!removes.length) return
    const set = new Set(removes)
    commit({ ...modelRef.current, edges: edgesFor(modelRef.current).filter((edge) => !set.has(edge.id)) })
  }

  function onConnect(connection: Connection) {
    if (!connection.source || !connection.target || connection.source === connection.target) return
    const doc = modelRef.current
    if (doc.edges.length >= 400) { toast?.('最多支持 400 条连线'); return }
    const id = nextFlowEdgeId(doc)
    const edge: FlowEdge = { id, from: connection.source, to: connection.target }
    commit({ ...doc, edges: [...doc.edges, edge] })
  }

  function onDragStart() {
    if (!dragBaseRef.current) dragBaseRef.current = serializeFlow(modelRef.current)
  }
  function onDragStop(id: string, position: { x: number; y: number }) {
    const base = dragBaseRef.current ?? serializeFlow(modelRef.current)
    dragBaseRef.current = null
    const current = modelRef.current
    const view = resolveFlowPositions(current)
    const nodes = current.nodes.map((node) => {
      const pos = node.id === id
        ? { x: roundPos(position.x), y: roundPos(position.y) }
        : (node.pos ?? view[node.id])
      return pos ? { ...node, pos } : node
    })
    if (!pushAndWrite(base, { ...current, nodes })) restoreSnapshot(base)
  }

  function commitNodeLabel(id: string, label: string) {
    const clean = Array.from(label.trim()).slice(0, 80).join('')
    if (!clean) return
    commit({
      ...modelRef.current,
      nodes: modelRef.current.nodes.map((node) => node.id === id ? { ...node, label: clean } : node),
    })
  }
  function commitEdgeLabel(id: string, label: string) {
    const clean = Array.from(label.trim()).slice(0, 60).join('')
    commit({
      ...modelRef.current,
      edges: modelRef.current.edges.map((edge) => {
        if (edge.id !== id) return edge
        return clean ? { ...edge, label: clean } : { id: edge.id, from: edge.from, to: edge.to }
      }),
    })
  }
  function addNode(type: FlowNodeType) {
    const doc = modelRef.current
    if (doc.nodes.length >= 200) { toast?.('最多支持 200 个节点'); return }
    const node: FlowNode = { id: nextFlowNodeId(doc), type, label: FLOW_TYPE_LABEL[type] }
    commit({ ...doc, nodes: [...doc.nodes, node] })
    setFitToken((token) => token + 1)
  }
  function autoLayout() {
    commit(autoLayoutDoc(modelRef.current))
    setFitToken((token) => token + 1)
  }
  function changeDirection(direction: FlowDoc['direction']) {
    if (direction === modelRef.current.direction) return
    commit(autoLayoutDoc({ ...modelRef.current, direction }))
    setFitToken((token) => token + 1)
  }
  function changeTitle(value: string) {
    const title = Array.from(value.slice(0, 80)).slice(0, 80).join('')
    commit({ ...modelRef.current, ...(title ? { title } : { title: undefined }) }, 'title')
  }

  function flushLiveDraftSync() {
    const draft = liveDraftRef.current
    if (!draft) return
    liveDraftRef.current = null
    const current = modelRef.current
    if (draft.kind === 'node') {
      const clean = Array.from(draft.value.trim()).slice(0, 80).join('')
      const node = current.nodes.find((item) => item.id === draft.id)
      if (!clean || !node || node.label === clean) return
      commit({ ...current, nodes: current.nodes.map((item) => item.id === draft.id ? { ...item, label: clean } : item) })
      return
    }
    const clean = Array.from(draft.value.trim()).slice(0, 60).join('')
    const edge = current.edges.find((item) => item.id === draft.id)
    if (!edge || (edge.label ?? '') === clean) return
    commit({
      ...current,
      edges: current.edges.map((item) => item.id === draft.id
        ? (clean ? { ...item, label: clean } : { id: item.id, from: item.from, to: item.to })
        : item),
    })
  }

  function saveClose(): Promise<void> {
    if (closingPromiseRef.current) return closingPromiseRef.current
    const task = (async () => {
      try {
        flushLiveDraftSync()
        const active = document.activeElement
        if (active instanceof HTMLElement && active.closest('.flow-editor')) active.blur()
        flushLiveDraftSync()
        const latest = serializeFlow(modelRef.current)
        if (latest !== lastWrittenRef.current) {
          if (writeSource(latest)) lastWrittenRef.current = latest
          else toast?.('流程图块已被其他设备修改或删除，已停止写回以避免覆盖')
        }
        await onSave()
      } catch {
        toast?.('保存流程图修改失败，笔记草稿已保留')
      } finally {
        if (!finishedRef.current) {
          finishedRef.current = true
          onClosed?.()
        }
      }
    })()
    closingPromiseRef.current = task
    return task
  }
  apiRef.current = { close: saveClose }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return
      const target = event.target as HTMLElement | null
      const typing = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable))
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        void saveClose()
        return
      }
      if (typing || !(event.metaKey || event.ctrlKey)) return
      const key = event.key.toLowerCase()
      if (key === 'z' && !event.shiftKey) { event.preventDefault(); event.stopPropagation(); undo() }
      else if ((key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)) {
        event.preventDefault(); event.stopPropagation(); redo()
      }
    }
    const onClick = (event: MouseEvent) => {
      if (closingPromiseRef.current) return
      const target = event.target as Element | null
      if (!target || target.closest?.('.flow-editor, .flow-editor-root, [download]')) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      const replay = target as HTMLElement
      void saveClose().then(() => {
        window.setTimeout(() => { try { replay.click() } catch { /* target detached */ } }, 0)
      })
    }
    const onRouteLeave = () => {
      if (closingPromiseRef.current) return
      void saveClose()
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('click', onClick, true)
    window.addEventListener('popstate', onRouteLeave)
    window.addEventListener('hashchange', onRouteLeave)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('click', onClick, true)
      window.removeEventListener('popstate', onRouteLeave)
      window.removeEventListener('hashchange', onRouteLeave)
    }
  })

  if (!parsed.ok) {
    return (
      <div className="flow-editor" role="dialog" aria-modal="true" data-testid="flow-editor">
        <header className="flow-toolbar">
          <span>流程图数据无法解析</span>
          <span className="flow-toolbar-spacer" />
          <button type="button" data-flow-close onClick={() => { void saveClose() }}>关闭</button>
        </header>
        <div className="flow-fallback"><pre data-flow-fallback>{source}</pre></div>
      </div>
    )
  }

  const positions: FlowPositions = resolveFlowPositions(model)
  const canUndo = pastRef.current.length > 0
  const canRedo = futureRef.current.length > 0
  const dark = document.documentElement.dataset.theme === 'dark'

  return (
    <div className="flow-editor" role="dialog" aria-modal="true" data-testid="flow-editor">
      <header className="flow-toolbar">
        <input data-flow-title aria-label="流程图标题" placeholder="流程图标题" maxLength={80}
          value={model.title ?? ''}
          onChange={(event) => changeTitle(event.target.value)}
          onBlur={() => { lastMergeRef.current = null }} />
        <div className="flow-toolbar-group">
          {FLOW_NODE_TYPES.map((type) => (
            <button key={type} type="button" data-flow-add-node={type} onClick={() => addNode(type)}>
              + {FLOW_TYPE_LABEL[type]}
            </button>
          ))}
        </div>
        <select data-flow-direction aria-label="流程图方向" value={model.direction}
          onChange={(event) => changeDirection(event.target.value as FlowDoc['direction'])}>
          <option value="TB">从上到下</option>
          <option value="LR">从左到右</option>
        </select>
        <button type="button" data-flow-auto-layout onClick={autoLayout}>自动排版</button>
        <button type="button" data-flow-undo disabled={!canUndo} onClick={undo}>撤销</button>
        <button type="button" data-flow-redo disabled={!canRedo} onClick={redo}>重做</button>
        <span className="flow-toolbar-spacer" />
        <button type="button" data-flow-export-svg onClick={() => {
          exportFlowSvg(modelRef.current, dark)
          toast?.('流程图 SVG 已导出')
        }}>导出 SVG</button>
        <button type="button" data-flow-export-png onClick={() => {
          void exportFlowPng(modelRef.current, dark).then(
            () => toast?.('流程图 PNG 已导出'),
            () => toast?.('流程图 PNG 导出失败'),
          )
        }}>导出 PNG</button>
        <button type="button" className="flow-primary" data-flow-save-close onClick={() => { void saveClose() }}>保存并关闭</button>
        <button type="button" data-flow-close onClick={() => { void saveClose() }}>关闭</button>
      </header>
      <FlowCanvas
        doc={model}
        positions={positions}
        fitToken={fitToken}
        liveDraftRef={liveDraftRef}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onDragStart={onDragStart}
        onDragStop={onDragStop}
        onCommitNodeLabel={commitNodeLabel}
        onCommitEdgeLabel={commitEdgeLabel}
      />
    </div>
  )
}

export default FlowEditorModal

export function mountFlowEditor(options: FlowEditorOptions): FlowEditorHandle {
  const host = document.createElement('div')
  host.className = 'flow-editor-root'
  document.body.appendChild(host)
  const apiRef: MutableRefObject<{ close: () => Promise<void> } | null> = { current: null }
  const root = createRoot(host)
  let disposed = false
  let closing: Promise<void> | null = null
  const dispose = () => {
    if (disposed) return
    disposed = true
    try { root.unmount() } catch { /* already unmounted */ }
    host.remove()
    options.onClosed?.()
  }
  root.render(<FlowEditorModal {...options} apiRef={apiRef} onClosed={dispose} />)
  return {
    close: () => {
      if (closing) return closing
      if (disposed) return Promise.resolve()
      const task = apiRef.current ? Promise.resolve(apiRef.current.close()) : Promise.resolve()
      closing = task.finally(() => { if (!disposed) dispose() })
      return closing
    },
  }
}
