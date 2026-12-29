import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Maximize2, Minimize2, PanelRightClose } from 'lucide-react'
import { studio, type StudioSource } from '../../api/v3_studio'
import { Banner, Segmented } from '../../components/ui'
import { useAsync } from '../../lib/hooks'
import { useApp } from '../../state/app'
import { failText } from './read'
import { SourcePicker } from './SourcePicker'
import { StudioChat, type ChatHandle } from './StudioChat'
import { StudioGrid } from './StudioGrid'
import { useStudioArtifactViewer } from './useStudioArtifactViewer'
import '../../styles/studio.css'

const ArtifactViewer = lazy(() => import('./ArtifactViewer').then((m) => ({ default: m.ArtifactViewer })))

type Pane = 'grid' | 'chat'

function currentRef(items: StudioSource[], docId: string | null, sourceId: string | null) {
  if (docId) {
    const note = items.find((s) => s.ref === 'doc:' + docId)
    if (note) return note.ref
  }
  if (sourceId) {
    const source = items.find((s) => s.ref === 'src:' + sourceId)
    if (source) return source.ref
  }
  return null
}

export default function StudioDock({
  docId, sourceId, artifactId, studioRoute, wide, onWide, onClose,
}: {
  docId: string | null
  sourceId: string | null
  artifactId: string | null
  studioRoute: boolean
  wide: boolean
  onWide: (() => void) | null
  onClose: () => void
}) {
  const { me } = useApp()
  const [pane, setPane] = useState<Pane>('grid')
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [manual, setManual] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [focusRef, setFocus] = useState<string | null>(null)
  const chat = useRef<ChatHandle>(null)
  const entry = useRef('')
  const seenUser = useRef<string | null>(null)
  const userKey = me?.user_id ?? ''
  const { artifact: open, openArtifact, close: closeViewer } = useStudioArtifactViewer(artifactId)
  const sourcesQ = useAsync(() => studio.sources(), [userKey])
  const artsQ = useAsync(() => studio.artifacts(), [userKey])
  const capsQ = useAsync(() => studio.capabilities(), [userKey])
  const items = sourcesQ.data?.items ?? []
  const chosen = items.filter((s) => picked.has(s.ref))
  const chars = chosen.reduce((n, s) => n + s.chars, 0)

  useEffect(() => {
    if (seenUser.current === null) {
      seenUser.current = userKey
      return
    }
    if (seenUser.current === userKey) return
    seenUser.current = userKey
    sourcesQ.setData(() => undefined)
    artsQ.setData(() => undefined)
    capsQ.setData(() => undefined)
    setFocus(null)
    setManual(false)
    setPicked(new Set())
    entry.current = ''
  }, [userKey, sourcesQ.setData, artsQ.setData, capsQ.setData])
  useEffect(() => {
    if (!studioRoute || (!docId && !sourceId)) return
    const key = (docId ?? '') + '|' + (sourceId ?? '')
    if (entry.current === key) return
    entry.current = key
    setManual(false)
    setSourcesOpen(true)
  }, [studioRoute, docId, sourceId])
  useEffect(() => {
    if (manual) return
    const ref = currentRef(items, docId, sourceId)
    setPicked(ref ? new Set([ref]) : new Set())
  }, [manual, items, docId, sourceId])
  function change(next: Set<string>) {
    if (next.size === 0) {
      setManual(false)
      return
    }
    setManual(true)
    setPicked(next)
  }

  return (
    <div className="studio studio-dock">
      <header className="studio-dock-bar">
        <h2>Studio</h2>
        <Segmented
          label="Studio 分区"
          size="sm"
          value={pane}
          onChange={setPane}
          options={[{ value: 'grid', label: '创作台' }, { value: 'chat', label: '长文对话' }]}
        />
        {onWide && (
          <button type="button" className="studio-dock-icon" aria-label={wide ? '标准宽度' : '宽视图'} title={wide ? '标准宽度' : '宽视图'} onClick={onWide}>
            {wide ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
        )}
        <button type="button" className="studio-dock-icon" aria-label="收起 Studio" title="收起 Studio" onClick={onClose}>
          <PanelRightClose size={16} />
        </button>
      </header>
      {sourcesQ.error != null && (
        <div className="studio-alert">
          <Banner tone="warn" title="来源暂时无法载入" action={<button type="button" onClick={sourcesQ.reload}>重试</button>}>
            {failText(sourcesQ.error)}
          </Banner>
        </div>
      )}
      <div className="studio-dock-src">
        <span>来源 · 已选 {chosen.length} 份 · {chars.toLocaleString('zh-CN')} 字</span>
        {manual && <button type="button" onClick={() => setManual(false)}>跟随当前</button>}
        <button type="button" onClick={() => setSourcesOpen((v) => !v)}>{sourcesOpen ? '收起' : '选择来源'}</button>
      </div>
      {sourcesOpen && (
        <SourcePicker
          items={items}
          loading={sourcesQ.loading}
          picked={picked}
          onChange={change}
          collapsed={false}
          onCollapse={null}
          focusRef={focusRef}
          active
        />
      )}
      <div className="studio-dock-body">
        <StudioGrid
          refs={chosen.map((s) => s.ref)}
          items={artsQ.data?.items ?? []}
          active={pane === 'grid'}
          onOpen={(id) => void openArtifact(id)}
          onDeleted={() => { closeViewer(); artsQ.reload() }}
          onRefresh={artsQ.reload}
        />
        <StudioChat
          key={userKey}
          ref={chat}
          sources={items}
          picked={picked}
          limit={capsQ.data?.studio_context_limit}
          onFocus={(ref) => { setFocus(ref); setSourcesOpen(true) }}
          collapsed={!sourcesOpen}
          onExpand={() => setSourcesOpen(true)}
          active={pane === 'chat'}
        />
      </div>
      {open && createPortal(
        <Suspense fallback={null}>
          <ArtifactViewer
            artifact={open}
            onClose={closeViewer}
            onDeleted={() => { closeViewer(); artsQ.reload() }}
            onChanged={artsQ.reload}
            onAsk={(text) => { setPane('chat'); chat.current?.ask(text) }}
          />
        </Suspense>,
        document.body,
      )}
    </div>
  )
}
