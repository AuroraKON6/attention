import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FilePlus, LayoutGrid, PanelLeft, PanelRight } from 'lucide-react'
import { apiMode, docs } from '../../api'
import type { DocMeta, OutLink } from '../../api/v3types'
import { Button, Dialog, Segmented } from '../../components/ui'
import { BrandLoader } from '../../components/BrandLoader'
import { Drawer } from '../../components/Drawer'
import type { Heading } from '../../editor/outline'
import { useNoteSession } from '../../editor/session'
import { linkKey, type LinkInfo } from '../../editor/keys'
import { DeleteDialog, MoveDialog } from '../../library/dialogs'
import { LibraryPanel } from '../../library/LibraryPanel'
import type { TreeActions } from '../../library/TreeRow'
import { describeError, useLibrary } from '../../library/useLibrary'
import { cx } from '../../lib/format'
import { useEscape } from '../../lib/shortcuts'
import { navigate, useDevice, useMedia } from '../../lib/hooks'
import { openMembershipModal } from '../../lib/paywall'
import { useApp } from '../../state/app'
import { usePluginEnabled } from '../../lib/settingsFlags'
import { bindConceptUser, closeConceptDock, useConceptStore } from './conceptStore'
import { NotePane } from './NotePane'
import { SplitView, type SplitMode } from './SplitView'
import '../../styles/workspace.css'
import '../../styles/reader.css'
import '../../styles/study-ai.css'
import '../../styles/library.css'

const ReaderPane = lazy(() => import('./ReaderPane'))
const LegacyPane = lazy(() => import('./SourcePane'))
const ImportDialog = lazy(() => import('./ImportDialog'))
const StudioDock = lazy(() => import('../studio/StudioDock'))
const ConceptDock = lazy(() => import('./ConceptDock'))
const LinksPanel = lazy(() => import('../../library/LinksPanel').then((m) => ({ default: m.LinksPanel })))

const store = {
  get: <T,>(k: string, fallback: T): T => {
    try {
      const raw = localStorage.getItem(k)
      return raw == null ? fallback : (JSON.parse(raw) as T)
    } catch {
      return fallback
    }
  },
  set: (k: string, v: unknown) => localStorage.setItem(k, JSON.stringify(v)),
}

/** The workbench: external-brain notebook on the right, an optional source on the left. */
export function LearnView({ params, studioRoute = false }: { params: URLSearchParams; studioRoute?: boolean }) {
  const app = useApp()
  const { toast, sources, aiRequiresMembership } = app
  const userId = app.authUser?.user_id ?? app.me?.user_id ?? ''
  const obsidianOn = usePluginEnabled(userId, 'obsidian')
  const studioEnabled = usePluginEnabled(userId, 'studio')
  const device = useDevice()
  const portrait = useMedia('(orientation: portrait)')
  const tight = useMedia('(max-width: 1520px)')
  const docId = params.get('doc')
  const sourceId = params.get('source')
  const source = sources.find((s) => s.id === sourceId) ?? null

  const lib = useLibrary()
  const session = useNoteSession(docId, { onSaved: lib.upsert, toast })
  const [headings, setHeadings] = useState<Heading[]>([])
  const [offset, setOffset] = useState<number | null>(null)
  const [libCollapsed, setLibCollapsed] = useState(() => store.get('lumina.ws.lib', false))
  const [ctxOpen, setCtxOpen] = useState(() => store.get('lumina.ws.ctx', true))
  const [studioOpen, setStudioOpen] = useState(() => !aiRequiresMembership && (store.get('lumina.ws.studio', false) || studioRoute))
  const concept = useConceptStore()
  const [studioWide, setStudioWide] = useState(false)
  const [drawer, setDrawer] = useState<'library' | 'context' | null>(null)
  const [split, setSplit] = useState<SplitMode>('both')
  const [phoneView, setPhoneView] = useState<'source' | 'note'>(docId || !sourceId ? 'note' : 'source')
  const [ratios, setRatios] = useState<Record<string, number>>(() => store.get('lumina.ws.split', {}))
  const [importing, setImporting] = useState(false)
  const [pending, setPending] = useState<string[]>([])
  const [moving, setMoving] = useState<DocMeta | null>(null)
  const [deleting, setDeleting] = useState<DocMeta | null>(null)
  const [creating, setCreating] = useState<string | null>(null)

  const activeDoc = useRef(docId)
  activeDoc.current = docId
  const reserve = () => {
    const handle = session.handle.current
    const position = docId && handle?.docId() === docId && !session.loading ? handle.reserve() : null
    return (markdown?: string) => {
      if (!markdown) return position?.cancel()
      if (docId === activeDoc.current && position?.commit(markdown)) {
        toast('已插入当前笔记，可一次撤销')
        if (device === 'phone') setPhoneView('note')
      } else {
        position?.cancel()
        setPending(p => [...p, markdown])
        toast('摘录已保留，请打开目标笔记后插入')
      }
    }
  }

  const layoutKey = `${device}-${portrait ? 'portrait' : 'landscape'}`
  const defaultRatio = device === 'tablet' && !portrait ? 0.55 : 0.5
  const ratio = ratios[layoutKey] ?? defaultRatio
  const setRatio = (r: number) =>
    setRatios((x) => {
      const next = { ...x, [layoutKey]: r }
      store.set('lumina.ws.split', next)
      return next
    })

  useEffect(() => store.set('lumina.ws.lib', libCollapsed), [libCollapsed])
  useEffect(() => store.set('lumina.ws.ctx', ctxOpen), [ctxOpen])
  useEffect(() => store.set('lumina.ws.studio', studioOpen), [studioOpen])
  useEffect(() => { if (studioRoute && !aiRequiresMembership && studioEnabled) setStudioOpen(true) }, [studioRoute, aiRequiresMembership, studioEnabled])
  useEffect(() => { if (!studioEnabled) setStudioOpen(false) }, [studioEnabled])
  useEffect(() => {
    if (!studioRoute || !aiRequiresMembership) return
    openMembershipModal({ feature: 'Studio 创作台' })
    navigate('learn', { doc: docId, source: sourceId })
  }, [studioRoute, aiRequiresMembership, docId, sourceId])
  useEffect(() => {
    const o = params.get('offset')
    setOffset(o != null && o !== '' ? Number(o) : null)
  }, [params])
  useEffect(() => {
    if (docId) setPhoneView('note')
  }, [docId])
  useEffect(() => {
    if (sourceId && (params.get('annotation') || params.get('node'))) {
      setPhoneView('source')
      setSplit('both')
    }
  }, [params, sourceId])
  useEffect(() => {
    if (sourceId) setPhoneView('source')
  }, [sourceId])
  useEffect(() => setDrawer(null), [device])

  const revealed = useRef<string | null>(null)
  const { reveal } = lib
  useEffect(() => {
    const d = session.doc
    if (!d) return
    const path = JSON.stringify([d.id, d.breadcrumbs])
    if (revealed.current === path) return
    revealed.current = path
    reveal(d.breadcrumbs ?? [])
  }, [session.doc, reveal])

  const go = useCallback(
    (next: { doc?: string | null; source?: string | null; offset?: number | null; node?: string | null; t?: number | null }) => {
      navigate('learn', {
        doc: 'doc' in next ? next.doc : params.get('doc'),
        source: 'source' in next ? next.source : params.get('source'),
        offset: next.offset,
        node: next.node,
        t: next.t,
      })
    },
    [params],
  )

  const openDoc = useCallback(
    (id: string, at?: number) => {
      if (device !== 'desktop') setDrawer(null)
      if (id === docId && at != null) setOffset(at)
      go({ doc: id, offset: at ?? null })
    },
    [device, docId, go],
  )

  const offsetDone = useCallback(() => setOffset(null), [])
  const fail = (e: unknown, fallback: string) => toast(describeError(e, fallback))

  const actions: TreeActions = {
    activeId: docId,
    open: (item) => openDoc(item.id),
    newIn: async (kind, parent) => {
      try {
        const d = await lib.create(kind, parent)
        if (kind === 'note') openDoc(d.id)
      } catch (e) {
        fail(e, '创建失败，请重试')
      }
    },
    rename: async (item, title) => {
      try {
        if (item.id === docId) {
          session.setTitle(title)
          await session.saveNow()
        } else {
          await lib.rename(item, title)
          session.refresh()
        }
        return true
      } catch (e) {
        fail(e, '重命名失败')
        return false
      }
    },
    move: setMoving,
    remove: setDeleting,
    exportDoc: async (item) => {
      if (!obsidianOn) { toast('Obsidian 双向导入导出已在「设置 → 插件」中关闭'); return }
      try {
        if (item.id === docId) await session.settle()
        await lib.exportDoc(item)
      } catch (e) {
        fail(e, '导出失败')
      }
    },
  }

  const openWiki = async (token: string, info: LinkInfo | undefined) => {
    if (info?.status === 'resolved' && info.target_id) return openDoc(info.target_id)
    let matches: { id: string }[] = []
    if (info?.status !== 'unresolved') {
      try {
        const found = await docs.suggest(token)
        matches = found.filter((s) => linkKey(s.path) === linkKey(token) || linkKey(s.title) === linkKey(token))
      } catch {
        /* fall through to the create prompt */
      }
    }
    if (matches.length === 1) return openDoc(matches[0].id)
    if (info?.status === 'ambiguous' || matches.length > 1) {
      toast('有多篇同名笔记，请在检索结果中选择')
      navigate('index', { q: token.split('/').pop() })
      return
    }
    setCreating(token)
  }

  const openToken = (l: OutLink) => void openWiki(l.token, { status: l.status, target_id: l.target_id, path: l.path })

  const newNote = () => void actions.newIn('note', session.doc?.parent_id ?? null)
  const importFile = async (file: File) => {
    if (!obsidianOn) { toast('Obsidian 双向导入导出已在「设置 → 插件」中关闭'); return }
    try {
      const d = await lib.importFile(file, null)
      toast(`已导入「${d.title}」`)
      openDoc(d.id)
    } catch (e) {
      fail(e, '导入失败，请确认是 UTF-8 的 Markdown 文本')
    }
  }

  const copyToNote = async (title: string, markdown: string) => {
    try {
      const d = await lib.create('note', null, title, markdown)
      toast('已复制为独立笔记，之后两者互不影响')
      openDoc(d.id)
    } catch (e) {
      fail(e, '复制失败')
    }
  }

  const closeStudio = useCallback(() => {
    setStudioOpen(false)
    if (!studioRoute) return
    navigate('learn', {
      doc: params.get('doc'),
      source: params.get('source'),
      offset: params.get('offset'),
      node: params.get('node'),
      t: params.get('t'),
    })
  }, [studioRoute, params])
  const onStudio = () => {
    if (studioOpen) { closeStudio(); return }
    if (!studioEnabled) { toast('Studio 创作台已在「设置 → 插件」中关闭'); return }
    if (aiRequiresMembership) { openMembershipModal({ feature: 'Studio 创作台' }); return }
    closeConceptDock(); setStudioOpen(true)
  }
  const insertNote = useCallback((markdown: string) => {
    const handle = session.handle.current
    if (docId && handle?.docId() === docId && !session.loading && handle.reserve().commit(markdown)) {
      if (device === 'phone') setPhoneView('note')
      return true
    }
    setPending((items) => [...items, markdown])
    return false
  }, [device, docId, session.handle, session.loading])
  useEscape(studioOpen && device !== 'desktop', closeStudio)
  useEffect(() => { bindConceptUser(app.me?.user_id ?? '') }, [app.me?.user_id])
  useEffect(() => { if (concept.open && studioOpen) closeStudio() }, [concept.open, studioOpen, closeStudio])

  const mode: SplitMode = !source ? 'right' : device === 'phone' ? (phoneView === 'source' ? 'left' : 'right') : split
  const studioToggle = (
    <Button
      variant={studioOpen ? 'soft' : 'ghost'}
      size="sm"
      className="ws-studio-toggle note-studio-trigger"
      aria-label="Studio 创作台"
      aria-pressed={studioOpen}
      title="Studio 创作台"
      icon={<LayoutGrid size={15} />}
      onClick={onStudio}
    >
      <span>Studio</span>
    </Button>
  )
  const showOutline = device === 'desktop' && ctxOpen && Boolean(docId) && !(tight && (studioOpen || concept.open))
  const libraryButton = (device !== 'desktop' || libCollapsed) && (
    <Button
      variant="ghost"
      size="sm"
      icon={<PanelLeft size={16} strokeWidth={1.7} />}
      aria-label="打开笔记库"
      title="笔记库"
      onClick={() => (device === 'desktop' ? setLibCollapsed(false) : setDrawer('library'))}
    />
  )
  const contextButton = docId && (
    <Button
      variant="ghost"
      size="sm"
      icon={<PanelRight size={16} strokeWidth={1.7} />}
      aria-label="大纲与链接"
      title={device === 'desktop' && showOutline ? '收起大纲与链接' : '展开大纲与链接'}
      aria-pressed={device === 'desktop' ? showOutline : drawer === 'context'}
      onClick={() => {
        if (device !== 'desktop') { setDrawer('context'); return }
        if (tight && studioOpen) { setStudioOpen(false); setCtxOpen(true); return }
        if (tight && concept.open) { closeConceptDock(); setCtxOpen(true); return }
        setCtxOpen((v) => !v)
      }}
    />
  )
  const switcher =
    source && device === 'tablet' ? (
      <Segmented size="sm" label="分栏" value={split} onChange={setSplit} options={[{ value: 'left', label: '资料' }, { value: 'both', label: '双栏' }, { value: 'right', label: '笔记' }]} />
    ) : source && device === 'phone' ? (
      <Segmented size="sm" label="切换资料与笔记" value={phoneView} onChange={setPhoneView} options={[{ value: 'source', label: '资料' }, { value: 'note', label: '笔记' }]} />
    ) : null

  const library = (
    <LibraryPanel
      lib={lib}
      actions={actions}
      sources={sources}
      activeSourceId={sourceId}
      onOpenSource={(id) => {
        if (device !== 'desktop') setDrawer(null)
        go({ source: id })
      }}
      onAddSource={() => setImporting(true)}
      onImport={importFile}
      onClose={device === 'desktop' ? () => setLibCollapsed(true) : () => setDrawer(null)}
    />
  )
  const context = (
    <LinksPanel
      key={docId}
      docId={session.doc?.id === docId ? docId : null}
      refreshKey={JSON.stringify([session.doc?.id, session.doc?.title, session.doc?.breadcrumbs])}
      headings={headings}
      links={session.links}
      linksError={session.linksError}
      retryLinks={session.retryLinks}
      onHeading={(from) => {
        if (device !== 'desktop') setDrawer(null)
        session.handle.current?.reveal(from)
      }}
      onOpenDoc={openDoc}
      onOpenToken={openToken}
      onClose={device === 'desktop' ? undefined : () => setDrawer(null)}
    />
  )

  const notePane = (
    <NotePane
      session={session}
      docId={docId}
      libEmpty={lib.isEmpty}
      offset={offset}
      onOffsetDone={offsetDone}
      onNewNote={newNote}
      onAddSource={() => setImporting(true)}
      onOpenDoc={openDoc}
      onCrumb={(id) => {
        lib.toggle(id, true)
        if (device === 'desktop') setLibCollapsed(false)
        else setDrawer('library')
      }}
      onOpenWiki={(t, i) => void openWiki(t, i)}
      suggest={docs.suggest}
      onHeadings={setHeadings}
      toast={toast}
      lead={mode === 'right' && libraryButton}
      bar={mode === 'left' ? undefined : (
        <>
          {switcher}
          {contextButton}
          {studioToggle}
        </>
      )}
    />
  )

  const liveReader = apiMode === 'live' && source && ['course', 'video', 'article', 'pdf'].includes(source.kind)
  const SourcePane = liveReader ? ReaderPane : LegacyPane
  const sourcePane = source && (
    <Suspense fallback={<BrandLoader variant="panel" label="正在打开资料…" />}>
      <SourcePane
        key={source.id}
        reserve={reserve}
        restore={() => session.handle.current?.focus()}
        source={source}
        params={params}
        onClose={() => go({ source: null })}
        onCopyToNote={copyToNote}
        onOpenSource={(sid, node) => go({ source: sid, node })}
        lead={libraryButton}
        bar={mode === 'left' ? <>{switcher}{studioToggle}</> : undefined}
      />
    </Suspense>
  )
  const unknownSource = sourceId && !source

  const layout = useMemo(() => cx('workspace', `is-${device}`, device === 'desktop' && !libCollapsed && 'has-library', showOutline && 'has-context', source && 'has-source', device === 'desktop' && studioOpen && 'has-studio'), [device, libCollapsed, showOutline, source, studioOpen])

  return (
    <div className={layout}>
      {device === 'desktop' && !libCollapsed && library}
      <div className="ws-main" data-default-split={device === 'tablet' && ratios[layoutKey] == null || undefined}>
        {pending.length > 0 && <div className="ws-notice reader-pending" role="status">
          <span>待插入 · {pending.length} 条</span>
          {docId ? <Button variant="soft" disabled={session.loading || session.doc?.id !== docId} onClick={() => {
            const handle = session.handle.current
            if (handle?.docId() === docId && handle.reserve().commit(pending[0])) {
              setPending(p => p.slice(1))
              setPhoneView('note')
            }
          }}>插入当前笔记</Button> : <Button onClick={newNote}>新建笔记</Button>}
          <Button variant="ghost" onClick={() => setPending(p => p.slice(1))}>暂不插入</Button>
        </div>}
        {unknownSource && (
          <div className="ws-notice" role="status">
            这份资料不在你的资料列表里，可能尚未同步。
            <Button size="sm" variant="ghost" onClick={() => go({ source: null })}>
              关闭
            </Button>
          </div>
        )}
        <SplitView left={sourcePane} right={notePane} mode={mode} ratio={ratio} defaultRatio={defaultRatio} onRatio={setRatio} />
      </div>
      {showOutline && <Suspense fallback={null}>{context}</Suspense>}
      {concept.open && !aiRequiresMembership && (
        <div className={cx('ws-studio-slot', device !== 'desktop' && 'is-overlay')}>
          <div className="drawer-scrim" onClick={closeConceptDock} />
          <div className="ws-studio-dock">
            <Suspense fallback={<div className="studio-dock-fallback" aria-busy="true"><BrandLoader variant="panel" label="正在打开知识点…" /></div>}>
              <ConceptDock docId={docId} sourceId={sourceId}
                noteTitle={session.doc?.id === docId ? (session.title || session.doc.title) : ''}
                onOpenDoc={openDoc} onOpenSource={(id) => go({ source: id })} insertNote={insertNote} />
            </Suspense>
          </div>
        </div>
      )}
      {studioOpen && !aiRequiresMembership && (
        <div className={cx('ws-studio-slot', device !== 'desktop' && 'is-overlay', studioWide && device === 'desktop' && 'is-wide')}>
          <div className="drawer-scrim" onClick={closeStudio} />
          <div className="ws-studio-dock">
            <Suspense fallback={<div className="studio-dock-fallback" aria-busy="true"><BrandLoader variant="panel" label="正在打开 Studio…" /></div>}>
              <StudioDock
                docId={docId}
                sourceId={sourceId}
                artifactId={params.get('artifact')}
                studioRoute={studioRoute}
                wide={device === 'desktop' && studioWide}
                onWide={device === 'desktop' ? () => setStudioWide((v) => !v) : null}
                onClose={closeStudio}
              />
            </Suspense>
          </div>
        </div>
      )}
      {drawer === 'library' && (
        <Drawer side="left" label="笔记库" onClose={() => setDrawer(null)}>
          {library}
        </Drawer>
      )}
      {drawer === 'context' && docId && (
        <Drawer side="right" label="大纲与链接" onClose={() => setDrawer(null)}>
          <Suspense fallback={null}>{context}</Suspense>
        </Drawer>
      )}

      {importing && (
        <Suspense fallback={null}>
          <ImportDialog
            onClose={() => setImporting(false)}
            onImported={(id) => {
              setImporting(false)
              go({ source: id })
            }}
          />
        </Suspense>
      )}
      {moving && (
        <MoveDialog
          item={moving}
          lib={lib}
          onClose={() => setMoving(null)}
          onMove={async (parent) => {
            if (moving.id === docId) {
              if (!(await session.moveTo(parent))) throw new Error('move_failed')
            } else {
              await lib.move(moving, parent)
              session.refresh()
            }
            toast('已移动')
          }}
        />
      )}
      {deleting && (
        <DeleteDialog
          item={deleting}
          onClose={() => setDeleting(null)}
          onDelete={async () => {
            if (deleting.id === docId) {
              const latest = await session.settle()
              await lib.remove({ ...deleting, rev: latest?.rev ?? deleting.rev })
              go({ doc: null })
            } else {
              await lib.remove(deleting)
              session.refresh()
            }
            toast('已删除')
          }}
        />
      )}
      {creating && (
        <Dialog
          title={`新建笔记「${creating.split('/').pop()}」？`}
          onClose={() => setCreating(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setCreating(null)}>
                取消
              </Button>
              <Button
                variant="primary"
                icon={<FilePlus size={14} />}
                onClick={async () => {
                  const title = creating.split('/').pop()!.trim()
                  setCreating(null)
                  try {
                    const d = await lib.create('note', session.doc?.parent_id ?? null, title)
                    openDoc(d.id)
                  } catch (e) {
                    fail(e, '创建失败')
                  }
                }}
              >
                新建并打开
              </Button>
            </>
          }
        >
          <p className="dialog-text">这个双链指向的笔记还不存在。新建后，同名链接会指向它。</p>
        </Dialog>
      )}
    </div>
  )
}
