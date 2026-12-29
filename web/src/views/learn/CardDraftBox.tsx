import { useCallback, useEffect, useState } from 'react'
import { Check, Trash2, X } from 'lucide-react'
import { v14, type CardDraft, type DraftCard } from '../../api/v14'
import { draftOrigin, hasBlockingIssue, lintDraft } from '../../lib/cardLint'
import { Button } from '../../components/ui'
import { useApp } from '../../state/app'
import '../../styles/card-draft.css'

/**
 * V14-19 AI card draft box. Drafts are bounded studio works (never nodes until
 * confirmed). Local zero-model CardLint runs live; missing_origin hard-blocks
 * confirmation, which reuses enroll-fsrs + indices server-side.
 */
export default function CardDraftBox({ onClose }: { onClose: () => void }) {
  const { toast, bump } = useApp()
  const [drafts, setDrafts] = useState<CardDraft[]>([])
  const [saved, setSaved] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)

  const reload = useCallback(async () => {
    setLoading(true)
    try {
      const res = await v14.drafts()
      const list = res.items ?? []
      setDrafts(list)
      setSaved(Object.fromEntries(list.map((d) => [d.id, JSON.stringify(d.content?.cards ?? [])])))
    } catch {
      toast('草稿箱加载失败，请稍后重试')
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => { void reload() }, [reload])

  function cardsOf(draft: CardDraft): DraftCard[] {
    return draft.content?.cards?.length ? draft.content.cards : [{ front: '', back: '', tag: '' }]
  }

  function dirtyOf(draft: CardDraft): boolean {
    return saved[draft.id] !== JSON.stringify(cardsOf(draft))
  }

  function othersOf(draft: CardDraft): string[] {
    const target = draftOrigin(draft)
    return drafts
      .filter((d) => d.id !== draft.id)
      .filter((d) => {
        const o = draftOrigin(d)
        return Boolean(target && o && o.source_id === target.source_id && o.doc_id === target.doc_id)
      })
      .flatMap((d) => cardsOf(d).map((c) => c.front))
  }

  function editCard(draft: CardDraft, index: number, field: 'front' | 'back', value: string) {
    setDrafts((prev) => prev.map((d) => {
      if (d.id !== draft.id) return d
      const cards = cardsOf(d).map((c, i) => (i === index ? { ...c, [field]: value } : c))
      return { ...d, content: { ...d.content, cards } }
    }))
  }

  async function persist(draft: CardDraft): Promise<CardDraft | null> {
    if (!dirtyOf(draft)) return draft
    const updated = await v14.patchDraft(draft.id, { base_rev: draft.rev, cards: cardsOf(draft) })
    setDrafts((prev) => prev.map((d) => (d.id === draft.id ? {
      ...d, ...updated, content: updated.content ?? d.content,
      card_draft: updated.card_draft ?? d.card_draft,
    } : d)))
    setSaved((prev) => ({ ...prev, [draft.id]: JSON.stringify(cardsOf(draft)) }))
    return updated
  }

  async function save(draft: CardDraft) {
    setBusy(draft.id)
    try {
      await persist(draft)
      toast('草稿已保存')
    } catch {
      toast('草稿保存失败，请重试')
    } finally {
      setBusy(null)
    }
  }

  async function remove(draft: CardDraft) {
    setBusy(draft.id)
    try {
      await v14.removeDraft(draft.id)
      setDrafts((prev) => prev.filter((d) => d.id !== draft.id))
      toast('草稿已删除')
    } catch {
      toast('删除草稿失败')
    } finally {
      setBusy(null)
    }
  }

  async function confirm(draft: CardDraft) {
    const issues = lintDraft(draft, othersOf(draft))
    if (hasBlockingIssue(issues)) {
      toast('缺少出处，禁止确认入队')
      return
    }
    setBusy(draft.id)
    try {
      const current = await persist(draft)
      if (!current) return
      const indices = cardsOf(draft).map((_, i) => i)
      const res = await v14.confirmDraft(draft.id, indices)
      toast(`已加入复习 · ${res.enrolled} 项`)
      setDrafts((prev) => prev.filter((d) => d.id !== draft.id))
      bump()
    } catch {
      toast('确认入队失败，请检查出处与卡片内容后重试')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="card-draft-overlay" role="dialog" aria-modal="true" aria-label="制卡草稿箱" data-card-draft-box>
      <div className="card-draft-sheet">
        <header className="card-draft-head">
          <h2>制卡草稿箱</h2>
          <Button variant="ghost" aria-label="关闭草稿箱" icon={<X size={16} />} onClick={onClose} />
        </header>
        <p className="card-draft-note">草稿不会进入检索或排期；确认后才经 enroll-fsrs 建卡。缺出处禁止确认。</p>
        {loading ? (
          <p className="card-draft-empty" role="status">正在加载草稿…</p>
        ) : drafts.length === 0 ? (
          <p className="card-draft-empty" data-draft-empty>还没有草稿。选中原文后点「做成卡」即可生成。</p>
        ) : (
          <ul className="card-draft-list">
            {drafts.map((draft) => {
              const origin = draftOrigin(draft)
              const cards = cardsOf(draft)
              return (
                <li key={draft.id} className="card-draft-item" data-draft={draft.id}>
                  <p className="card-draft-note" data-draft-origin={origin ? 'ok' : 'missing'}>
                    {origin ? `出处：${origin.doc_id ? '笔记' : '资料'} · ${origin.excerpt.slice(0, 40) || origin.locator.type}` : '缺少出处：禁止确认入队'}
                  </p>
                  {cards.map((card, index) => {
                    const issues = lintDraft({ ...draft, content: { cards: [{ ...card }] } },
                      [...othersOf(draft), ...cards.filter((_, i) => i !== index).map((c) => c.front)])
                    return (
                      <div key={index} className="card-draft-card">
                        <label className="card-draft-field">
                          <span>正面 · 卡 {index + 1}</span>
                          <textarea className="textarea" rows={2} value={card.front} data-draft-front={index}
                            onChange={(e) => editCard(draft, index, 'front', e.target.value)} />
                        </label>
                        <label className="card-draft-field">
                          <span>背面</span>
                          <textarea className="textarea" rows={2} value={card.back} data-draft-back={index}
                            onChange={(e) => editCard(draft, index, 'back', e.target.value)} />
                        </label>
                        <ul className="card-lint" data-card-lint>
                          {issues.length === 0 ? (
                            <li className="card-lint-ok">CardLint 通过</li>
                          ) : issues.map((issue) => (
                            <li key={issue.code} className={`card-lint-issue is-${issue.code}`} data-lint={issue.code}>
                              {issue.message}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )
                  })}
                  <div className="card-draft-actions">
                    <Button variant="primary" size="sm" icon={<Check size={14} />} data-draft-confirm
                      disabled={hasBlockingIssue(lintDraft(draft, othersOf(draft))) || busy === draft.id}
                      title={hasBlockingIssue(lintDraft(draft, othersOf(draft))) ? '缺少出处，禁止确认' : '确认入队（enroll-fsrs）'}
                      onClick={() => void confirm(draft)}>
                      确认入队
                    </Button>
                    <Button variant="ghost" size="sm" data-draft-save disabled={busy === draft.id || !dirtyOf(draft)}
                      onClick={() => void save(draft)}>
                      保存修改
                    </Button>
                    <Button variant="ghost" size="sm" icon={<Trash2 size={14} />} data-draft-delete
                      disabled={busy === draft.id} onClick={() => void remove(draft)}>
                      删除
                    </Button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}
