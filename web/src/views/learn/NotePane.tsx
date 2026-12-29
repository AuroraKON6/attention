import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { BookOpenText, ChevronRight, CloudCheck, CloudOff, EyeOff, FilePlus, Hash, Plus, RotateCw, Sparkles, X } from 'lucide-react'
import { ApiError } from '../../api'
import { Banner, Button } from '../../components/ui'
import { BrandLoader } from '../../components/BrandLoader'
import { ConflictBar } from '../../editor/ConflictBar'
import type { Heading } from '../../editor/outline'
import type { SaveStatus } from '../../editor/save'
import type { NoteSession } from '../../editor/session'
import type { LinkInfo } from '../../editor/keys'
import type { Suggestion } from '../../api/v3types'
import { cx } from '../../lib/format'
import { openMembershipModal } from '../../lib/paywall'
import { useApp } from '../../state/app'
import { OFFLINE_AI_MESSAGE } from '../../state/desktopAuth'
import { escapeMarkdown } from './textUtils'
import ConceptButton from './ConceptButton'
import { NoteFormatBar } from './NoteFormatBar'

const NoteEditor = lazy(() => import('../../editor/NoteEditor'))
const AskPanel = lazy(() => import('../companion/AskPanel'))
const NoteAiLockButton = lazy(() => import('./NoteAiLockButton'))

const STATUS: Record<SaveStatus, string> = {
  saved: '已保存',
  dirty: '编辑中',
  saving: '保存中…',
  offline: '本地草稿 · 离线',
  conflict: '本地草稿 · 待处理',
  busy: '本地草稿 · 稍后重试',
  error: '本地草稿 · 保存失败',
}

const REJECTIONS: Record<number, string> = {
  401: '登录已过期，请重新登录。',
  403: '你没有修改权限，请确认当前账号。',
  404: '笔记不存在或已被删除，可复制正文到新笔记。',
  422: '笔记内容不符合要求，请检查标题、标签和正文后再保存。',
  429: '存储空间不足或请求过于频繁。请检查今日权益，释放空间或稍后手动保存。',
}

export function NotePane({
  session,
  docId,
  libEmpty,
  offset,
  onOffsetDone,
  onNewNote,
  onAddSource,
  onOpenDoc,
  onCrumb,
  onOpenWiki,
  suggest,
  onHeadings,
  toast,
  lead,
  bar,
}: {
  session: NoteSession
  docId: string | null
  libEmpty: boolean
  offset: number | null
  onOffsetDone: () => void
  onNewNote: () => void
  onAddSource: () => void
  onOpenDoc: (id: string) => void
  onCrumb: (folderId: string) => void
  onOpenWiki: (token: string, info: LinkInfo | undefined) => void
  suggest: (q: string) => Promise<Suggestion[]>
  onHeadings: (h: Heading[]) => void
  toast: (m: string) => void
  /** Layout controls at the start and end of the pane header. */
  lead?: ReactNode
  bar?: ReactNode
}) {
  const { doc } = session
  const { aiRequiresMembership, offline } = useApp()
  const [ask, setAsk] = useState<{ id: string; selection?: string; prompt?: string; turn: number }>()
  const openAsk = (selection?: string, prompt?: string) => {
    if (offline) { toast(OFFLINE_AI_MESSAGE); return }
    if (aiRequiresMembership) { openMembershipModal({ feature: 'AI 助手' }); return }
    if (doc && doc.id === docId) setAsk({ id: doc.id, selection, prompt, turn: performance.now() })
  }
  const prepare = async () => (await session.settle())?.id === docId
  const insert = (markdown: string) => {
    const editor = session.handle.current
    if (!editor || editor.docId() !== docId || !editor.reserve().commit(markdown)) {
      toast('请先结束输入，确认当前笔记后再插入')
      return
    }
    editor.focus()
    toast('已插入当前笔记，可一次撤销')
  }
  useEffect(() => setAsk(undefined), [docId, session.epoch])
  const [shown, setShown] = useState<string | null>(null)
  if (doc && doc.id !== shown) setShown(doc.id)
  const editorId = docId ? (doc?.id ?? shown) : null

  useEffect(() => {
    if (offset == null || !doc || doc.id !== docId) return
    let frames = 0
    let raf = 0
    const tryReveal = () => {
      const h = session.handle.current
      if (h && h.docId() === doc.id) {
        h.reveal(offset, false)
        onOffsetDone()
      } else if (frames++ < 120) raf = requestAnimationFrame(tryReveal)
    }
    raf = requestAnimationFrame(tryReveal)
    return () => cancelAnimationFrame(raf)
  }, [offset, doc, docId, session.epoch, session.handle, onOffsetDone])

  const notFound = session.error instanceof ApiError && session.error.status === 404

  return (
    <section className="note-pane" aria-label="笔记">
      <header className="pane-head">
        {lead}
        {doc && docId ? (
          <nav className="crumbs" aria-label="笔记位置">
            {(doc.breadcrumbs ?? []).map((c) => (
              <span key={c.id} className="crumb">
                <button onClick={() => onCrumb(c.id)}>{c.title}</button>
                <ChevronRight size={12} className="subtle" />
              </span>
            ))}
            <span className="crumb-current">{session.title || doc.title}</span>
          </nav>
        ) : (
          <span className="pane-title subtle">笔记</span>
        )}
        {doc && docId && (
          <span className={cx('save-state', `is-${session.status}`)} role="status" aria-live="polite">
            {session.status === 'saved' && <CloudCheck size={15}/>}
            {(session.status === 'offline' || session.status === 'error') && <CloudOff size={12} />}
            {STATUS[session.status]}
          </span>
        )}
        <div className="pane-actions">
          {doc && doc.id === docId && <>
            <Button variant="soft" className="note-ai-trigger" size="sm" aria-label="AI 助手" title="AI 助手"
              icon={<Sparkles size={15} />} onClick={() => openAsk()}><span>AI 助手</span></Button>
            <ConceptButton key={doc.id} target={{ doc_id: doc.id }} title={session.title || doc.title} prepare={prepare} />
            <Button variant="ghost" size="sm" className="recall-trigger" aria-label="遮罩复述" title="遮罩复述"
              icon={<EyeOff size={16}/>} onClick={() => {
                if (offline) { toast(OFFLINE_AI_MESSAGE); return }
                if (aiRequiresMembership) { openMembershipModal({ feature: 'AI 复述评分' }); return }
                session.handle.current?.recall()
              }}><span>遮罩复述</span></Button>
            <Suspense fallback={null}><NoteAiLockButton doc={doc} onChanged={() => session.refresh()} /></Suspense>
          </>}
          {bar}
        </div>
      </header>
      {ask && ask.id === docId && doc?.id === docId && <Suspense fallback={null}>
        {createPortal(<AskPanel key={ask.turn} note={{ doc_id: ask.id, selection: ask.selection }}
          initial={ask.prompt} prepare={prepare} close={() => setAsk(undefined)}
          insert={answer => insert('> **AI 讲解**：' + escapeMarkdown(answer).replace(/\r?\n/g, '\n> '))} />, document.body)}
      </Suspense>}

      <div className="pane-scroll note-scroll">
        {!docId ? (
          <div className="note-empty">
            <div className="empty-book"><BookOpenText size={34} strokeWidth={1.4}/></div>
            <h2>{libEmpty ? '开始第一篇笔记' : '打开或新建一篇笔记'}</h2>
            <p>笔记以纯 Markdown 保存，可以随时导出，在 Obsidian 或任何文本工具里继续写。</p>
            <div className="note-empty-actions">
              <Button variant="primary" size="lg" icon={<FilePlus size={15} />} onClick={onNewNote}>
                新建笔记
              </Button>
              <Button variant="secondary" size="lg" icon={<Plus size={15} />} onClick={onAddSource}>
                添加资料
              </Button>
            </div>
          </div>
        ) : session.error != null && !doc ? (
          <div className="note-sheet">
            <Banner
              tone={notFound ? 'warn' : 'danger'}
              title={notFound ? '这篇笔记不存在或已被删除' : '笔记暂时无法载入'}
              action={
                !notFound && (
                  <Button size="sm" variant="secondary" icon={<RotateCw size={13} />} onClick={session.retry}>
                    重试
                  </Button>
                )
              }
            >
              {session.error instanceof ApiError && session.error.isNetwork ? '网络不可用。已缓存的本地草稿会在重新连接后恢复。' : undefined}
            </Banner>
          </div>
        ) : (
          <article className={cx('note-sheet', session.loading && 'is-loading')} aria-busy={session.loading}>
            {session.status === 'error' && (
              <Banner tone="warn" title="未能保存，本地草稿已保留"
                action={<Button size="sm" variant="secondary" onClick={() => void session.saveNow()}>重试保存</Button>}>
                {REJECTIONS[session.rejection ?? -1] ?? '请检查修改后再保存。'}
                {session.rejection && session.rejection > 0 ? `（HTTP ${session.rejection}）` : ''}
              </Banner>
            )}
            {session.conflict && <ConflictBar session={session} onSavedAsNew={onOpenDoc} toast={toast} />}
            {doc ? (
              <>
                <TitleField key={`${doc.id}:${session.epoch}`} value={session.title} onChange={session.setTitle} onEnter={() => session.handle.current?.focus()} />
                <div className="note-meta-row">
                  <TagLine tags={session.tags} onChange={session.setTags} />
                  <NoteFormatBar handle={session.handle} docId={docId} />
                </div>
              </>
            ) : (
              <div className="note-skel" aria-busy="true">
                <BrandLoader variant="panel" label="正在载入笔记…" />
              </div>
            )}
            {editorId && (
              <Suspense fallback={<EditorSkeleton />}>
                <NoteEditor
                  docId={editorId}
                  title={session.title}
                  text={session.text}
                  epoch={session.epoch}
                  links={session.links}
                  handle={session.handle}
                  onDocChange={session.onDocChange}
                  onSave={async () => {
                    await session.saveNow()
                    if (session.statusNow() !== 'saved') toast('流程图修改已保存在本地草稿，尚未同步到服务器')
                  }}
                  onSaveDocument={docId ? async (markdown) => {
                    const status = await session.saveDocument(docId, markdown)
                    if (status !== 'saved') toast('流程图修改已保存在本地草稿，尚未同步到服务器')
                  } : undefined}
                  onOpenWiki={onOpenWiki}
                  suggest={suggest}
                  onOutline={onHeadings}
                  onAsk={openAsk}
                  busy={session.loading || doc?.id !== editorId}
                />
              </Suspense>
            )}
          </article>
        )}
      </div>
    </section>
  )
}

function EditorSkeleton() {
  return (
    <div className="note-skel" aria-busy="true">
      <BrandLoader variant="panel" label="正在打开编辑器…" />
    </div>
  )
}

/** Commits only outside IME composition, so half-typed pinyin never reaches the server. */
function TitleField({ value, onChange, onEnter }: { value: string; onChange: (v: string) => void; onEnter: () => void }) {
  const [draft, setDraft] = useState(value)
  const composing = useRef(false)
  useEffect(() => {
    if (!composing.current) setDraft(value)
  }, [value])
  return (
    <input
      className="note-title-input"
      value={draft}
      placeholder="无标题"
      aria-label="笔记标题"
      onChange={(e) => {
        setDraft(e.target.value)
        if (!composing.current) onChange(e.target.value)
      }}
      onCompositionStart={() => (composing.current = true)}
      onCompositionEnd={(e) => {
        composing.current = false
        onChange(e.currentTarget.value)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault()
          onEnter()
        }
      }}
    />
  )
}

function TagLine({ tags, onChange }: { tags: string[]; onChange: (t: string[]) => void }) {
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const add = () => {
    const t = draft.replace(/^#+/, '').trim().slice(0, 40)
    setDraft('')
    if (t && !tags.includes(t)) onChange([...tags, t])
  }
  return (
    <div className="tag-line">
      {tags.map((t) => (
        <span key={t} className="tag-pill">
          <Hash size={11} strokeWidth={2} />
          {t}
          <button aria-label={`移除标签 ${t}`} onClick={() => onChange(tags.filter((x) => x !== t))}>
            <X size={11} />
          </button>
        </span>
      ))}
      {editing ? (
        <input
          autoFocus
          className="tag-input"
          value={draft}
          placeholder="标签名，回车添加"
          aria-label="添加标签"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            add()
            setEditing(false)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault()
              add()
            }
            if (e.key === 'Escape') {
              e.stopPropagation()
              setDraft('')
              setEditing(false)
            }
            if (e.key === 'Backspace' && !draft && tags.length) onChange(tags.slice(0, -1))
          }}
        />
      ) : (
        <button className="tag-add" onClick={() => setEditing(true)}>
          <Hash size={11} strokeWidth={2} />
          {tags.length ? '添加' : '添加标签'}
        </button>
      )}
    </div>
  )
}
