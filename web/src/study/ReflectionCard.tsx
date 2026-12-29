import { useEffect, useRef, useState } from 'react'
import { PenLine } from 'lucide-react'
import { ApiError } from '../api'
import { reflectionApi, study, type Day, type ReflectionState } from '../api/v3_study'
import { Button } from '../components/ui'
import { useFocus } from './FocusTimer'

export const REFLECTION_STATES: { id: ReflectionState; label: string }[] = [
  { id: 'great', label: '很棒' },
  { id: 'steady', label: '平稳' },
  { id: 'calm', label: '平静' },
  { id: 'tired', label: '疲惫' },
  { id: 'stressed', label: '压力' },
]

function codePoints(value: string) {
  return Array.from(value).length
}

export default function ReflectionCard({ day, onSaved }: { day: Day; onSaved?: () => void }) {
  const { accept } = useFocus()
  const existing = day.reflection ?? null
  const [state, setState] = useState<ReflectionState | null>(existing?.state ?? null)
  const [text, setText] = useState(existing?.text ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const dirty = useRef(false)
  const seenDay = useRef(day.local_day)

  useEffect(() => {
    if (seenDay.current !== day.local_day) {
      dirty.current = false
      seenDay.current = day.local_day
    } else if (dirty.current) {
      return
    }
    const next = day.reflection ?? null
    setState(next?.state ?? null)
    setText(next?.text ?? '')
  }, [day.local_day, day.rev, day.reflection])

  const grading = day.quiz_state === 'grading'
  const count = codePoints(text)
  const trimmed = text.trim()
  const valid = Boolean(state) && codePoints(trimmed) >= 1 && codePoints(trimmed) <= 280
  const locked = grading || busy

  async function submit() {
    if (locked || !state || !valid) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const saved = await reflectionApi.save(day, state, trimmed)
      const next = saved && typeof saved.rev === 'number' ? saved : await study.today()
      dirty.current = false
      accept(next)
      setText(next.reflection?.text ?? trimmed)
      if (next.reflection?.state) setState(next.reflection.state)
      setNotice('今日状态已保存')
      onSaved?.()
    } catch (e) {
      if (e instanceof ApiError && e.isConflict) {
        try { accept(await study.today()) } catch { /* keep the latest confirmed day */ }
        setError('今日记录已更新，已同步最新状态；你的草稿仍保留，请核对后再次保存。')
      } else {
        setError('暂时无法保存今日状态，草稿已保留，请稍后重试。')
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="study-panel reflection-card" data-reflection-card data-testid="reflection-card">
      <div className="study-line">
        <h2><PenLine size={19} />今日状态与一句话复盘</h2>
        <span className="reflection-hint">只记录今天，不影响打卡与热力图</span>
      </div>
      <form onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <div className="reflection-states" role="group" aria-label="今日状态">
          {REFLECTION_STATES.map((item) => (
            <button key={item.id} type="button" className="reflection-state"
              data-reflection-state={item.id} data-selected={state === item.id ? 'true' : undefined}
              aria-pressed={state === item.id} disabled={locked}
              onClick={() => { dirty.current = true; setState(item.id); setNotice('') }}>
              {item.label}
            </button>
          ))}
        </div>
        <label className="reflection-text-row">
          <input data-reflection-text type="text" maxLength={280} value={text} disabled={locked}
            placeholder="用一句话记下今天的收获、卡点或心情…" aria-label="一句话复盘"
            onChange={(event) => { dirty.current = true; setText(event.target.value); setNotice('') }} />
          <span className="reflection-count" data-reflection-count>{count}/280</span>
        </label>
        {grading && <p className="reflection-locked" data-reflection-locked role="status">评分进行中，本次验真结束后再记录今日状态。</p>}
        {error && <p className="reflection-error" role="alert" data-reflection-error>{error}</p>}
        {notice && <p className="reflection-notice" role="status" data-reflection-notice>{notice}</p>}
        <Button variant="primary" type="submit" data-reflection-save disabled={locked || !valid}>
          {busy ? '正在保存…' : '保存今日状态'}
        </Button>
      </form>
    </section>
  )
}
