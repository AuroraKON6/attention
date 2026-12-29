import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Highlighter, MessageCircleQuestion, PenLine, Sparkles, X } from 'lucide-react'
import { api, ApiError } from '../../api'
import type { Diff, Node } from '../../api/types'
import { Button } from '../../components/ui'
import { BrandLoader } from '../../components/BrandLoader'
import { clock, cx, pct } from '../../lib/format'
import { useEscape } from '../../lib/shortcuts'
import { NoteText } from './NoteText'
import { useApp } from '../../state/app'

export function distinctHeading(node: Node) {
  const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  const body = node.body.trimStart().replace(/^#{1,6}\s+/, '')
  return !normalize(body).startsWith(normalize(node.concept_key))
}

interface Capsule {
  nodeId: string
  quote: string
  x: number
  y: number
  below: boolean
  mode: 'menu' | 'annotate'
}

export function LiveNotes({
  nodes,
  activeId,
  focusId,
  onSeek,
  onChange,
  onAskTutor,
}: {
  nodes: Node[]
  activeId: string | null
  focusId: string | null
  onSeek: (sec: number) => void
  onChange: (node: Node) => void
  onAskTutor: (text: string) => void
}) {
  const { toast, bump } = useApp()
  const [capsule, setCapsule] = useState<Capsule | null>(null)
  const [note, setNote] = useState('')
  const [diffs, setDiffs] = useState<Record<string, Diff>>({})
  const [pending, setPending] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [hoverAnno, setHoverAnno] = useState<string | null>(null)
  const capRef = useRef<HTMLDivElement>(null)
  const lastDiff = Object.keys(diffs).at(-1)
  useEscape(Boolean(lastDiff), () => {
    if (lastDiff && pending !== `accept:${lastDiff}`) setDiffs(({ [lastDiff]: _, ...rest }) => rest)
  })
  useEscape(Boolean(editing), () => setEditing(null))
  useEscape(Boolean(capsule), () => {
    setCapsule(null)
    window.getSelection()?.removeAllRanges()
  })

  useEffect(() => {
    if (!focusId) return
    const el = document.getElementById(`note-${focusId}`)
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    el?.classList.add('is-flash')
    const t = window.setTimeout(() => el?.classList.remove('is-flash'), 1400)
    return () => window.clearTimeout(t)
  }, [focusId])

  useEffect(() => {
    if (!capsule) return
    const close = (e: Event) => {
      if (capRef.current?.contains(e.target as globalThis.Node)) return
      if (capsule.mode === 'menu' || e.type === 'mousedown') setCapsule(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [capsule])

  const readSelection = useCallback(() => {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || !sel.rangeCount) return
    const text = sel.toString().trim()
    if (text.length < 2) return
    const host = (n: globalThis.Node | null) => (n instanceof Element ? n : n?.parentElement)?.closest<HTMLElement>('[data-node-text]')
    const a = host(sel.anchorNode)
    if (!a || a !== host(sel.focusNode)) return
    const r = sel.getRangeAt(0).getBoundingClientRect()
    const below = r.top < 96
    setNote('')
    setCapsule({ nodeId: a.dataset.nodeText!, quote: text.slice(0, 240), x: r.left + r.width / 2, y: below ? r.bottom : r.top, below, mode: 'menu' })
  }, [])

  const fail = (e: unknown) => toast(e instanceof ApiError ? `操作失败：${String(e.detail)}` : '操作失败，请重试')

  const addL1 = async () => {
    if (!capsule || !note.trim()) return
    const n = nodes.find((x) => x.node_id === capsule.nodeId)!
    setPending('l1')
    try {
      const a = await api.addAnnotation(n.node_id, capsule.quote, note.trim())
      onChange({ ...n, annotations: [...n.annotations, a] })
      setCapsule(null)
      window.getSelection()?.removeAllRanges()
      bump()
    } catch (e) {
      fail(e)
    } finally {
      setPending(null)
    }
  }

  const removeL1 = async (n: Node, id: string) => {
    onChange({ ...n, annotations: n.annotations.filter((a) => a.id !== id) })
    try {
      await api.deleteAnnotation(n.node_id, id)
      bump()
    } catch (e) {
      onChange(n)
      fail(e)
    }
  }

  const previewL3 = async () => {
    if (!capsule) return
    const { nodeId, quote } = capsule
    setCapsule(null)
    setPending(`diff:${nodeId}`)
    try {
      const d = await api.diff(nodeId, quote)
      setDiffs((m) => ({ ...m, [nodeId]: d }))
    } catch (e) {
      fail(e)
    } finally {
      setPending(null)
    }
  }

  const acceptL3 = async (d: Diff) => {
    setPending(`accept:${d.node_id}`)
    try {
      const n = await api.acceptDiff(d.node_id, d.preview_id)
      onChange(n)
      setDiffs(({ [d.node_id]: _, ...rest }) => rest)
      toast('已写入活笔记')
      bump()
    } catch (e) {
      fail(e)
    } finally {
      setPending(null)
    }
  }

  return (
    <div className="notes" onMouseUp={readSelection} onTouchEnd={() => window.setTimeout(readSelection, 30)}>
      {nodes.map((n) => (
        <NoteBlock
          key={n.node_id}
          node={n}
          active={n.node_id === activeId}
          editing={editing === n.node_id}
          diff={diffs[n.node_id]}
          diffLoading={pending === `diff:${n.node_id}`}
          accepting={pending === `accept:${n.node_id}`}
          hoverAnno={hoverAnno}
          onHoverAnno={setHoverAnno}
          onSeek={onSeek}
          onEdit={(v) => setEditing(v ? n.node_id : null)}
          onSave={async (body) => {
            try {
              onChange(await api.patchNode(n.node_id, body))
              setEditing(null)
              bump()
            } catch (e) {
              fail(e)
            }
          }}
          onRemoveL1={(id) => removeL1(n, id)}
          onAccept={acceptL3}
          onDiscard={() => setDiffs(({ [n.node_id]: _, ...rest }) => rest)}
        />
      ))}

      {capsule && (
        <div
          ref={capRef}
          className={cx('capsule-menu', capsule.below && 'is-below', capsule.mode === 'annotate' && 'is-wide')}
          style={{ left: Math.max(170, Math.min(window.innerWidth - 170, capsule.x)), top: capsule.y }}
          onMouseUp={(e) => e.stopPropagation()}
        >
          {capsule.mode === 'menu' ? (
            <>
              <button onClick={() => setCapsule({ ...capsule, mode: 'annotate' })}>
                <Highlighter size={14} strokeWidth={1.8} />
                批注
              </button>
              <span className="capsule-sep" />
              <button onClick={previewL3}>
                <Sparkles size={14} strokeWidth={1.8} />
                AI 补充
              </button>
              <span className="capsule-sep" />
              <button
                onClick={() => {
                  onAskTutor(`「${capsule.quote.slice(0, 60)}」这句话怎么理解？`)
                  setCapsule(null)
                }}
              >
                <MessageCircleQuestion size={14} strokeWidth={1.8} />
                问导师
              </button>
            </>
          ) : (
            <form
              className="capsule-form"
              onSubmit={(e) => {
                e.preventDefault()
                void addL1()
              }}
            >
              <input
                autoFocus
                className="capsule-input"
                placeholder="写一条页边批注…"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
              <Button type="submit" size="sm" variant="primary" loading={pending === 'l1'} disabled={!note.trim()}>
                添加
              </Button>
            </form>
          )}
        </div>
      )}
    </div>
  )
}

function NoteBlock({
  node,
  active,
  editing,
  diff,
  diffLoading,
  accepting,
  hoverAnno,
  onHoverAnno,
  onSeek,
  onEdit,
  onSave,
  onRemoveL1,
  onAccept,
  onDiscard,
}: {
  node: Node
  active: boolean
  editing: boolean
  diff?: Diff
  diffLoading: boolean
  accepting: boolean
  hoverAnno: string | null
  onHoverAnno: (id: string | null) => void
  onSeek: (sec: number) => void
  onEdit: (v: boolean) => void
  onSave: (body: string) => Promise<void>
  onRemoveL1: (id: string) => void
  onAccept: (d: Diff) => void
  onDiscard: () => void
}) {
  const [draft, setDraft] = useState(node.body)
  const [saving, setSaving] = useState(false)
  const inFlight = useRef(false)
  useEffect(() => setDraft(node.body), [node.body, editing])
  const quotes = node.annotations.map((a) => a.quote)
  const hovered = node.annotations.find((a) => a.id === hoverAnno)?.quote

  const save = async () => {
    if (inFlight.current || draft === node.body || !draft.trim()) return
    inFlight.current = true
    setSaving(true)
    try {
      await onSave(draft)
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  return (
    <article id={`note-${node.node_id}`} className={cx('note', active && 'is-active')}>
      <div className="note-gutter">
        <button
          className="note-time mono"
          disabled={node.start_sec == null}
          onClick={() => node.start_sec != null && onSeek(node.start_sec)}
          title={node.start_sec != null ? '跳到这一秒' : '无时间锚点'}
        >
          {node.start_sec != null ? clock(node.start_sec) : '·'}
        </button>
      </div>

      <div className="note-main">
        <header className="note-head">
          {distinctHeading(node) && <h3 className="note-title">{node.concept_key}</h3>}
          {node.review_enabled && node.last_rating && node.last_review_at &&
            <span className="note-r">上次评分 {node.last_rating}/4 · 回忆率 {pct(node.retrievability)}</span>}
          {!editing && (
            <button className="note-edit" onClick={() => onEdit(true)} aria-label="编辑笔记">
              <PenLine size={13} strokeWidth={1.8} />
            </button>
          )}
        </header>

        {editing ? (
          <div className="note-editor">
            <textarea
              autoFocus
              className="note-textarea"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void save()
                }
              }}
            />
            <div className="note-editor-foot">
              <span className="subtle">
                <span className="kbd">⌘</span>
                <span className="kbd">↵</span> 保存 · <span className="kbd">Esc</span> 取消
              </span>
              <div className="row-gap">
                <Button size="sm" variant="ghost" onClick={() => onEdit(false)}>
                  取消
                </Button>
                <Button size="sm" variant="primary" loading={saving} disabled={draft === node.body || !draft.trim()} onClick={save}>
                  保存
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="note-text" data-node-text={node.node_id}>
            <NoteText body={node.body} quotes={quotes} hovered={hovered} />
          </div>
        )}

        {diffLoading && (
          <div className="diff-card is-loading">
            <BrandLoader variant="inline" /> 正在生成补充预览…
          </div>
        )}
        {diff && (
          <div className="diff-card">
            <div className="diff-head">
              <span className="diff-label">
                <Sparkles size={13} strokeWidth={1.8} />
                AI 补充预览
              </span>
              <span className="subtle">只读 · 采纳后才写入</span>
            </div>
            <div className="diff-body">
              {diff.append
                .split('\n')
                .filter((l) => l.trim())
                .map((l, i) => (
                  <div key={i} className="diff-line">
                    <span className="diff-plus">+</span>
                    {l}
                  </div>
                ))}
            </div>
            <div className="diff-foot">
              <Button size="sm" variant="ghost" onClick={onDiscard}>
                丢弃
              </Button>
              <Button size="sm" variant="primary" icon={<Check size={13} strokeWidth={2.2} />} loading={accepting} onClick={() => onAccept(diff)}>
                采纳写入
              </Button>
            </div>
          </div>
        )}
      </div>

      <aside className="note-margin" aria-label="页边批注">
        {node.annotations.map((a) => (
          <div
            key={a.id}
            className="l1-card"
            onMouseEnter={() => onHoverAnno(a.id)}
            onMouseLeave={() => onHoverAnno(null)}
          >
            <div className="l1-quote">{a.quote}</div>
            <div className="l1-text">{a.text}</div>
            <button className="l1-erase" onClick={() => onRemoveL1(a.id)} aria-label="擦除批注" title="擦除">
              <X size={12} strokeWidth={2} />
            </button>
          </div>
        ))}
      </aside>
    </article>
  )
}
