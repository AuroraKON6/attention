import { useEffect, useState } from 'react'
import type { Enrollment } from '../../api/v3_studio'
import { Button } from '../../components/ui'
import { RichText } from '../../components/RichText'
import { StudioAssetImage } from './StudioAssetImage'
import type { Card } from './read'

function canonical(indices: number[]) {
  return [...new Set(indices.filter((n) => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b)
}
function sameIndices(a: number[], b: number[]) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export function StudioCards({ cards, contentRev, enrollments, onEnroll, toReview }: {
  cards: Card[]
  contentRev: number
  enrollments: Enrollment[]
  onEnroll: (indices?: number[]) => Promise<void>
  toReview: () => void
}) {
  const [index, setIndex] = useState(0)
  const [flipped, setFlipped] = useState(false)
  const [busy, setBusy] = useState(false)
  const card = cards[index]
  const full = canonical(cards.map((_, i) => i))
  const joined = full.length > 0 && enrollments.some((e) => e.content_rev === contentRev && sameIndices(e.indices, full))

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== ' ' && e.code !== 'Space') return
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select')) return
      e.preventDefault()
      setFlipped((v) => !v)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (!card) return <p className="studio-muted">这套闪卡还是空的。</p>

  async function enroll() {
    if (joined || busy) return
    setBusy(true)
    try { await onEnroll(full) } finally { setBusy(false) }
  }

  return (
    <div className="studio-cards">
      <div className="studio-toolbar">
        <p className="studio-kicker">{index + 1} / {cards.length}</p>
        {card.image_url && <StudioAssetImage url={card.image_url} alt={card.front} className="studio-card-img" />}
        {joined ? (
          <Button type="button" variant="soft" onClick={toReview}>已加入，去复习</Button>
        ) : (
          <Button type="button" variant="soft" disabled={busy} onClick={() => void enroll()}>
            {busy ? '加入中…' : '全部加入遗忘曲线复习'}
          </Button>
        )}
      </div>
      <button type="button" className="studio-flip" aria-label={flipped ? '卡片背面，点击翻回' : '卡片正面，点击翻转'} onClick={() => setFlipped((v) => !v)}>
        <span className={`studio-flip-inner${flipped ? ' is-flipped' : ''}`}>
          <span className="studio-face">
            {card.tag && <em>{card.tag}</em>}
            {card.image_url && <StudioAssetImage url={card.image_url} alt="" className="studio-face-img" />}
            <RichText text={card.front} />
            <small>点击或按空格翻转</small>
          </span>
          <span className="studio-face is-back">
            {card.image_url && <StudioAssetImage url={card.image_url} alt="" className="studio-face-img" />}
            <RichText text={card.back} />
          </span>
        </span>
      </button>
      <div className="studio-toolbar">
        <Button type="button" disabled={index === 0} onClick={() => { setIndex((n) => n - 1); setFlipped(false) }}>上一张</Button>
        <Button type="button" disabled={index === cards.length - 1} onClick={() => { setIndex((n) => n + 1); setFlipped(false) }}>下一张</Button>
      </div>
    </div>
  )
}
