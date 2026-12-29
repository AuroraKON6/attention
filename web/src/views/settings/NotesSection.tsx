import { useEffect, useState } from 'react'
import {
  CalendarClock, ExternalLink, FilePlus, FileText, Pin, PinOff, RefreshCw, Tag,
} from 'lucide-react'
import { docs } from '../../api'
import type { Doc } from '../../api/v3types'
import type { PinnedApi } from '../../library/usePinned'
import { useApp } from '../../state/app'
import type { NoteEntry } from './notes'
import { Badge, Card, SettingRow, Switch } from './settingsUi'

function formatTime(value?: string): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false })
}

export function NotesSection({
  notes, selectedId, pins, loading, creating, onNewNote, onOpenInWorkbench,
}: {
  notes: NoteEntry[]
  selectedId: string | null
  pins: PinnedApi
  loading: boolean
  creating: boolean
  onNewNote: () => void
  onOpenInWorkbench: (note: NoteEntry) => void
}) {
  const app = useApp()
  const [doc, setDoc] = useState<Doc | null>(null)
  const [docState, setDocState] = useState<'idle' | 'loading' | 'error'>('idle')
  const note = selectedId ? notes.find((item) => item.id === selectedId) ?? null : null

  useEffect(() => {
    if (!selectedId) {
      setDoc(null)
      setDocState('idle')
      return
    }
    let alive = true
    setDoc(null)
    setDocState('loading')
    docs.get(selectedId).then(
      (result) => { if (alive) { setDoc(result); setDocState('idle') } },
      () => { if (alive) { setDoc(null); setDocState('error') } },
    )
    return () => { alive = false }
  }, [selectedId])

  if (loading) {
    return (
      <div className="sc-stack">
        <Card title="笔记详情" desc="正在读取笔记库…" icon={<FileText size={17} />} testId="note-detail">
          <p className="sc-hint">正在加载笔记列表…</p>
        </Card>
      </div>
    )
  }

  if (!notes.length) {
    return (
      <div className="sc-stack">
        <Card title="已加入的笔记" desc="这里会显示你笔记库中的真实笔记，可置顶或直接在工作台打开。" icon={<FileText size={17} />} testId="note-empty">
          <div className="sc-empty">
            <span className="sc-empty-icon" aria-hidden><FileText size={26} strokeWidth={1.5} /></span>
            <h3>笔记库还是空的</h3>
            <p>创建第一篇笔记后，它会自动出现在左侧「已加入的笔记」中，并可以在这里置顶或跳转到工作台继续编辑。</p>
            <button type="button" className="sc-btn sc-btn-accent" data-new-note disabled={creating} onClick={onNewNote}>
              <FilePlus size={14} />{creating ? '正在创建…' : '新建笔记'}
            </button>
          </div>
        </Card>
      </div>
    )
  }

  if (!note) {
    return (
      <div className="sc-stack">
        <Card title="已加入的笔记" desc={`笔记库中共有 ${notes.length} 篇笔记，从左侧选择一篇查看详情。`} icon={<FileText size={17} />} testId="note-detail">
          <div className="sc-empty sc-empty--compact">
            <span className="sc-empty-icon" aria-hidden><FileText size={24} strokeWidth={1.5} /></span>
            <h3>选择一篇笔记管理</h3>
            <p>在左侧「已加入的笔记」中点击任意笔记，即可查看标签、字数、FSRS-6 复习状态与置顶开关。</p>
            <div className="sc-inline-actions">
              <button type="button" className="sc-btn" onClick={() => onOpenInWorkbench(notes[0])}>
                <ExternalLink size={14} />打开最近笔记
              </button>
              <button type="button" className="sc-btn" data-new-note disabled={creating} onClick={onNewNote}>
                <FilePlus size={14} />{creating ? '正在创建…' : '新建笔记'}
              </button>
            </div>
          </div>
        </Card>
      </div>
    )
  }

  const title = doc?.title ?? note.title
  const markdown = doc?.markdown ?? ''
  const words = doc ? markdown.replace(/\s+/g, '').length : null
  const reviewSource = app.sources.find((source) => source.title === `复习 · ${title}`)
  const enrolled = Boolean(reviewSource)
  const pinned = pins.isPinned('note', note.id)

  return (
    <div className="sc-stack">
      <Card
        title={title}
        desc={note.path}
        icon={<FileText size={17} />}
        actions={
          <button type="button" className="sc-btn sc-btn-accent" data-open-in-workbench onClick={() => onOpenInWorkbench(note)}>
            <ExternalLink size={14} />在工作台中打开
          </button>
        }
        testId="note-detail"
      >
        <div className="sc-note-meta-grid">
          <div className="sc-meta-tile">
            <span className="sc-meta-label"><Tag size={13} />标签与路径</span>
            <div className="sc-tag-row">
              {note.tags.length ? note.tags.map((tag) => <Badge key={tag} tone="accent">#{tag}</Badge>) : <span className="sc-hint">暂无标签</span>}
            </div>
            <code className="sc-path">{note.path}</code>
          </div>
          <div className="sc-meta-tile">
            <span className="sc-meta-label"><FileText size={13} />字数与更新时间</span>
            {docState === 'loading' ? <strong>正在读取正文…</strong> : docState === 'error' ? <strong>正文暂时读取失败</strong> : (
              <strong>{words?.toLocaleString('zh-CN') ?? '—'} 字</strong>
            )}
            <span className="sc-meta-sub">最近更新 {formatTime(note.updated_at)}</span>
          </div>
          <div className="sc-meta-tile">
            <span className="sc-meta-label"><CalendarClock size={13} />FSRS-6 复习状态</span>
            <Badge tone={enrolled ? 'green' : 'neutral'}>{enrolled ? '已加入复习队列' : '尚未加入复习队列'}</Badge>
            <span className="sc-meta-sub">{enrolled ? '已按遗忘曲线纳入每日复习排期。' : '在笔记中提炼知识点并「加入复习」后会自动排期。'}</span>
          </div>
        </div>

        <SettingRow title="置顶这篇笔记" desc="置顶后会出现在工作台笔记库的「置顶常用」区域。">
          <Switch label="置顶这篇笔记" testId="note-pin" checked={pinned} onChange={() => pins.toggle('note', note.id)} />
        </SettingRow>
        <div className="sc-inline-actions sc-note-actions">
          {pinned && (
            <button type="button" className="sc-btn" onClick={() => pins.remove('note', note.id)}>
              <PinOff size={14} />取消置顶
            </button>
          )}
          <span className="sc-hint">
            <Pin size={12} /> {pinned ? '已置顶' : '未置顶'} · 笔记 ID：<code>{note.id}</code>
          </span>
        </div>
      </Card>

      {docState === 'error' && (
        <Card title="正文读取" desc="笔记元数据可用，但正文暂时无法读取。" icon={<RefreshCw size={17} />} testId="note-content-error">
          <p className="sc-alert is-error" role="alert">正文读取失败，可能笔记已被更新，请返回工作台刷新后重试。</p>
        </Card>
      )}
    </div>
  )
}
