import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, BookOpenText, ChevronRight, Clapperboard, FilePlus, FileText, FileUp, FolderPlus, Hash, PanelLeft, Pin, PinOff, Plus, RotateCw, Trash2 } from 'lucide-react'
import { api, apiMode, ApiError, type SourceMeta } from '../api'
import { deleteSource } from '../api/sources'
import { Banner, Button, Dialog } from '../components/ui'
import { BrandLoader } from '../components/BrandLoader'
import { useDevice, navigate } from '../lib/hooks'
import { cx } from '../lib/format'
import { useApp } from '../state/app'
import { openSettingsSection, usePluginEnabled } from '../lib/settingsFlags'
import { SidebarUsageMeter } from './SidebarUsageMeter'
import { TreeNode, TreeRow, type TreeActions } from './TreeRow'
import { describeError, type Library } from './useLibrary'
import { PinnedContext, usePinned } from './usePinned'
import '../styles/sidebar-v8.css'
import '../styles/library-sources-v130.css'

const PaperMatrixModal = lazy(() => import('../paper/PaperMatrixModal'))

function deleteErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    const code = typeof error.detail === 'string' ? error.detail : error.code
    if (code === 'source_in_use') return '该资料仍被其他账号使用，无法删除。'
    if (code === 'source_not_found') return '资料不存在或已经删除。'
    if (error.status === 401) return '登录已过期，请重新登录。'
    if (error.status === 0) return '无法连接服务，请检查网络后重试。'
  }
  return '删除没有完成，请稍后重试。'
}

export function LibraryPanel({
  lib,
  actions,
  sources,
  activeSourceId,
  onOpenSource,
  onAddSource,
  onImport,
  onClose,
}: {
  lib: Library
  actions: TreeActions
  sources: SourceMeta[]
  activeSourceId: string | null
  onOpenSource: (id: string) => void
  onAddSource: () => void
  onImport: (file: File) => void
  onClose?: () => void
}) {
  const fileRef = useRef<HTMLInputElement>(null)
  const { me, authUser, offline, toast, refreshSources, refreshMe, bump } = useApp()
  const [pendingDelete, setPendingDelete] = useState<SourceMeta | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [paperParent, setPaperParent] = useState<string | null>(null)
  const paperOn = me?.learning_profile?.paper_suite_enabled === true && !offline && apiMode === 'live'
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail
      setPaperParent(typeof detail === 'string' ? detail : '')
    }
    window.addEventListener('attention:open-paper-matrix', onOpen)
    return () => window.removeEventListener('attention:open-paper-matrix', onOpen)
  }, [])
  const device = useDevice()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  const userNow = useRef(userId), mountedRef = useRef(true)
  userNow.current = userId
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    setPendingDelete(null)
    setDeleteBusy(false)
    setDeleteError('')
  }, [userId])
  const obsidianOn = usePluginEnabled(userId, 'obsidian')
  const revision = useMemo(() => [lib.children, sources], [lib.children, sources])
  const pins = usePinned(userId, revision)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const roots = lib.children['']
  const toggleSection = (key: string) => setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))
  const openSection = (key: string) => !collapsed[key]

  function pinnedTitle(pin: { kind: 'note' | 'source'; id: string }) {
    if (pin.kind === 'note') return lib.find(pin.id)?.title ?? pins.noteTitles[pin.id] ?? '已置顶笔记'
    return sources.find((source) => source.id === pin.id)?.title ?? '已置顶资料'
  }

  function openPinnedNote(id: string) {
    const doc = lib.find(id)
    if (doc && doc.kind === 'note') {
      actions.open(doc)
      return
    }
    if (device !== 'desktop') onClose?.()
    navigate('learn', { doc: id, ...(activeSourceId ? { source: activeSourceId } : {}) })
  }

  function askDelete(source: SourceMeta) {
    setDeleteError('')
    setPendingDelete(source)
  }

  async function confirmDelete() {
    const source = pendingDelete
    if (!source || deleteBusy) return
    setDeleteBusy(true)
    setDeleteError('')
    const originUser = userNow.current, originScope = api.userId
    const stale = () => !mountedRef.current || userNow.current !== originUser || api.userId !== originScope
    try {
      const res = await deleteSource(source.id)
      if (stale()) return
      pins.remove('source', source.id)
      if (source.id === activeSourceId) {
        const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
        const doc = params.get('doc')
        navigate('learn', doc ? { doc } : {})
      }
      if (stale()) return
      await refreshSources()
      if (stale()) return
      await refreshMe()
      if (stale()) return
      bump()
      window.dispatchEvent(new Event('attention:desktop-restarted'))
      setPendingDelete(null)
      toast(`${source.ownership === 'shared' ? '已从我的库移除' : '已删除资料'}「${source.title}」，释放 ${res.freed_bytes} 字节`)
    } catch (error) {
      if (stale()) return
      const text = deleteErrorText(error)
      setDeleteError(text)
      toast(text)
    } finally {
      if (!stale()) setDeleteBusy(false)
    }
  }

  return (
    <PinnedContext.Provider value={pins}>
      <aside className="library library-v8" aria-label="笔记库与资料">
        <div className="library-head v8-head">
          <span className="library-title">笔记库</span>
          <div className="library-actions">
            <Button variant="ghost" size="sm" icon={<FolderPlus size={15} strokeWidth={1.7} />} aria-label="新建文件夹" title="新建文件夹" onClick={() => actions.newIn('folder', null)} />
            <Button variant="ghost" size="sm" icon={<FileUp size={15} strokeWidth={1.7} />} aria-label="导入 Markdown 文件"
              title={obsidianOn ? '导入 .md（Obsidian 兼容）' : 'Obsidian 双向导入导出已在「设置 → 插件」中关闭'}
              onClick={() => {
                if (!obsidianOn) { toast('Obsidian 双向导入导出已在「设置 → 插件」中关闭'); return }
                fileRef.current?.click()
              }} />
            {onClose && <Button variant="ghost" size="sm" icon={<PanelLeft size={16} />} aria-label="收起目录" title="收起目录" onClick={onClose} />}
            <input
              ref={fileRef}
              type="file"
              accept=".md"
              hidden
              disabled={!obsidianOn}
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (!obsidianOn) { toast('Obsidian 双向导入导出已在「设置 → 插件」中关闭'); return }
                if (file) onImport(file)
              }}
            />
          </div>
        </div>

        {!obsidianOn && (
          <div className="library-plugin-off" data-obsidian-off role="status">
            <AlertCircle size={14} strokeWidth={1.8} aria-hidden />
            <span>Obsidian 双向导入导出已在「设置 → 插件」中关闭</span>
            <button type="button" data-open-plugins onClick={() => openSettingsSection('plugins')}>前往开启</button>
          </div>
        )}

        <div className="library-quick v8-quick">
          <Button variant="primary" icon={<FilePlus size={15} />} aria-label="新建笔记" onClick={() => actions.newIn('note', null)}>新建笔记</Button>
          <Button icon={<Plus size={15} />} aria-label="导入资料" onClick={onAddSource}>导入资料</Button>
        </div>

        {lib.tagsError && (
          <div className="v8-tags-error">
            <Button size="sm" variant="ghost" icon={<RotateCw size={13} />} aria-label="重新载入标签" onClick={lib.retryTags}>
              标签载入失败，重试
            </Button>
          </div>
        )}
        {lib.tags.length > 0 && (
          <div className="tag-bar v8-tag-bar" role="group" aria-label="按标签筛选">
            <button type="button" className={cx('tag-chip', !lib.tag && 'is-on')} aria-pressed={!lib.tag} onClick={() => lib.setTag(null)}>
              全部
            </button>
            {lib.tags.map((t) => (
              <button type="button" key={t.tag} className={cx('tag-chip', lib.tag === t.tag && 'is-on')} aria-pressed={lib.tag === t.tag} onClick={() => lib.setTag(lib.tag === t.tag ? null : t.tag)}>
                <Hash size={11} strokeWidth={2} />
                <span className="tag-label">{t.tag}</span>
                <span className="tag-count">{t.count}</span>
              </button>
            ))}
          </div>
        )}

        <div className="library-scroll v8-scroll">
          <section className="v8-section v8-pinned" aria-label="置顶常用">
            <div className="library-section-head v8-section-head">
              <button type="button" className="v8-section-toggle" aria-expanded={openSection('pinned')} aria-controls="v8-pinned-body"
                onClick={() => toggleSection('pinned')}>
                <ChevronRight size={13} className={cx('v8-chev', openSection('pinned') && 'is-open')} />
                <span>置顶常用</span>
                <span className="v8-count">{pins.items.length}</span>
              </button>
            </div>
            {openSection('pinned') && (
              <div id="v8-pinned-body" className="v8-section-body">
                {pins.items.length === 0 ? (
                  <p className="v8-pinned-empty">悬停笔记或资料可置顶到这里</p>
                ) : (
                  <ul className="v8-pinned-list" aria-label="置顶常用项">
                    {pins.items.map((pin) => {
                      const title = pinnedTitle(pin)
                      const source = pin.kind === 'source' ? sources.find((item) => item.id === pin.id) : undefined
                      return (
                        <li key={pin.kind + ':' + pin.id} className="v8-pinned-row">
                          <button type="button" className="v8-pinned-open" title={title} aria-label={`打开置顶 ${title}`}
                            onClick={() => (pin.kind === 'note' ? openPinnedNote(pin.id) : onOpenSource(pin.id))}>
                            {pin.kind === 'note'
                              ? <FileText size={14} strokeWidth={1.7} className="v8-pinned-icon" />
                              : source?.kind === 'course'
                                ? <Clapperboard size={14} strokeWidth={1.7} className="v8-pinned-icon" />
                                : <BookOpenText size={14} strokeWidth={1.7} className="v8-pinned-icon" />}
                            <span className="tree-title">{title}</span>
                          </button>
                          <button type="button" className="v8-pinned-unpin" title="取消置顶" aria-label={`取消置顶常用 ${title}`}
                            onClick={() => pins.remove(pin.kind, pin.id)}>
                            <PinOff size={14} strokeWidth={1.7} />
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}
          </section>

          <section className="v8-section v8-notes" aria-label={lib.tag ? '筛选结果' : '笔记目录'}>
            <div className="library-section-head v8-section-head">
              <button type="button" className="v8-section-toggle" aria-expanded={openSection('notes')} aria-controls="v8-notes-body"
                onClick={() => toggleSection('notes')}>
                <ChevronRight size={13} className={cx('v8-chev', openSection('notes') && 'is-open')} />
                <span>{lib.tag ? '筛选结果' : '笔记目录'}</span>
                <span className="v8-count">{lib.tag ? lib.tagged?.length ?? 0 : roots?.length ?? 0}</span>
              </button>
              {paperOn && (
                <Button variant="ghost" size="sm" aria-label="论文证据矩阵" title="论文证据矩阵" style={{ fontSize: 12 }}
                  data-paper-matrix-open="" data-paper-parent=""
                  onClick={() => window.dispatchEvent(new CustomEvent('attention:open-paper-matrix', { detail: '' }))}>
                  ▦
                </Button>
              )}
            </div>
            {openSection('notes') && (
              <div id="v8-notes-body" className="v8-section-body">
                {lib.error != null ? (
                  <div className="library-pad">
                    <Banner
                      tone="danger"
                      title={describeError(lib.error, '笔记库暂时无法载入')}
                      action={
                        <Button size="sm" variant="secondary" icon={<RotateCw size={13} />} onClick={() => void lib.refresh()}>
                          重试
                        </Button>
                      }
                    />
                  </div>
                ) : lib.loadingRoot && !roots ? (
                  <div className="library-pad" aria-busy="true">
                    <BrandLoader variant="panel" label="正在载入笔记目录…" />
                  </div>
                ) : lib.filterError ? (
                  <Button size="sm" variant="ghost" icon={<RotateCw size={13} />} aria-label="重新载入标签筛选" onClick={lib.retryFilter}>
                    标签筛选失败，重试
                  </Button>
                ) : lib.tagged ? (
                  <ul className="tree" role="tree" aria-label={`标签 ${lib.tag}`}>
                    {lib.tagged.length === 0 && <li className="tree-hint">没有带这个标签的笔记</li>}
                    {lib.tagged.map((d) => (
                      <li key={d.id} role="treeitem" aria-selected={d.id === actions.activeId}>
                        <TreeRow item={d} depth={0} actions={actions} lib={lib} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <ul className="tree" role="tree" aria-label="笔记目录">
                    {roots?.map((d) => <TreeNode key={d.id} item={d} depth={0} lib={lib} actions={actions} />)}
                    {lib.isEmpty && <li className="tree-hint">还没有笔记，可新建或导入 Markdown 文件。</li>}
                  </ul>
                )}
              </div>
            )}
          </section>

          <section className="library-sources v8-section v8-sources" aria-label="资料">
            <div className="library-section-head v8-section-head">
              <button type="button" className="v8-section-toggle" aria-expanded={openSection('sources')} aria-controls="v8-sources-body"
                onClick={() => toggleSection('sources')}>
                <ChevronRight size={13} className={cx('v8-chev', openSection('sources') && 'is-open')} />
                <span>资料</span>
                <span className="v8-count">{sources.length}</span>
              </button>
              <Button variant="ghost" size="sm" icon={<Plus size={14} />} aria-label="添加资料" title="添加资料" onClick={onAddSource} />
            </div>
            {openSection('sources') && (
              <div id="v8-sources-body" className="v8-section-body">
                {sources.length === 0 ? (
                  <p className="library-note">添加网课链接或文本资料后，可以左边读、右边写。</p>
                ) : (
                  <ul className="tree" aria-label="资料列表">
                    {sources.map((s) => {
                      const pinned = pins.isPinned('source', s.id)
                      return (
                        <li key={s.id}>
                          <div className={cx('tree-row v8-source-row', s.id === activeSourceId && 'is-active')} style={{ ['--depth' as string]: 0 }}>
                            <button type="button" className="tree-main" onClick={() => onOpenSource(s.id)} title={s.title}>
                              <span className="tree-chev" />
                              {s.kind === 'course' ? <Clapperboard size={15} strokeWidth={1.7} className="tree-icon" /> : <BookOpenText size={15} strokeWidth={1.7} className="tree-icon" />}
                              <span className="tree-title">{s.title}</span>
                            </button>
                            <button type="button" className={cx('tree-pin', pinned && 'is-pinned')} aria-pressed={pinned}
                              aria-label={pinned ? `取消置顶 ${s.title}` : `置顶 ${s.title}`} title={pinned ? '取消置顶' : '置顶到常用'}
                              onClick={() => pins.toggle('source', s.id)}>
                              {pinned ? <PinOff size={14} strokeWidth={1.8} /> : <Pin size={14} strokeWidth={1.8} />}
                            </button>
                            <button type="button" className="v8-source-delete"
                              aria-label={`${s.ownership === 'shared' ? '从我的库移除' : '删除资料'} ${s.title}`}
                              title={s.ownership === 'shared' ? '从我的库移除' : '删除资料'} onClick={() => askDelete(s)}>
                              <Trash2 size={13} strokeWidth={1.8} aria-hidden />
                              <span>{s.ownership === 'shared' ? '从我的库移除' : '删除资料'}</span>
                            </button>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}
          </section>
        </div>

        <SidebarUsageMeter />
      </aside>
      {paperParent != null && (
        <Suspense fallback={null}>
          <PaperMatrixModal parentId={paperParent} onClose={() => setPaperParent(null)} />
        </Suspense>
      )}
      {pendingDelete && (
        <Dialog
          title={pendingDelete.ownership === 'shared' ? '从我的库移除' : '删除资料'}
          onClose={() => { if (!deleteBusy) setPendingDelete(null) }}
          footer={<>
            <Button type="button" variant="ghost" disabled={deleteBusy} onClick={() => setPendingDelete(null)}>取消</Button>
            <Button type="button" className="btn-danger" disabled={deleteBusy} onClick={() => void confirmDelete()}>
              {deleteBusy ? '处理中…' : pendingDelete.ownership === 'shared' ? '确认移除' : '确认删除'}
            </Button>
          </>}
        >
          <p className="dialog-text">会同时删除该资料在本账号中的阅读位置、批注、笔迹和复习记录，无法恢复</p>
          {pendingDelete.ownership === 'shared'
            ? <p className="dialog-text">公开课程本体仍保留，仅从你的库中移除，不影响其他用户。</p>
            : <p className="dialog-text">将删除「{pendingDelete.title}」及其上传文件与本地衍生内容。</p>}
          {deleteError && <p className="sc-alert is-error" role="alert">{deleteError}</p>}
        </Dialog>
      )}
    </PinnedContext.Provider>
  )
}
