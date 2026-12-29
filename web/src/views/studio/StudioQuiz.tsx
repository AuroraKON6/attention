import { useMemo, useState } from 'react'
import type { Enrollment, QuizAnswerState, QuizProgress, SelfRating } from '../../api/v3_studio'
import { Button } from '../../components/ui'
import { RichText } from '../../components/RichText'
import { StudioAssetImage } from './StudioAssetImage'
import type { QuizQuestion } from './read'

const TYPE_LABEL: Record<string, string> = { single: '单选题', multiple: '多选题', fill: '填空题', short: '简答题', judge: '判断题' }

function norm(text: string) {
  return text.trim().toLocaleLowerCase().replace(/\s+/g, ' ')
}

/** Only single/multiple/fill/judge participate in the automatic score; short is always excluded. */
function autoCorrect(q: QuizQuestion, ans: QuizAnswerState | undefined) {
  if (q.type === 'short' || !ans?.submitted) return false
  if (q.type === 'single' || q.type === 'judge') return ans.picked[0] === q.answer_index
  if (q.type === 'multiple') {
    const right = (q.answer_indices.length ? q.answer_indices : [q.answer_index]).slice().sort((a, b) => a - b)
    const got = ans.picked.slice().sort((a, b) => a - b)
    return right.length === got.length && right.every((v, i) => v === got[i])
  }
  if (q.type === 'fill') {
    const got = norm(ans.text)
    if (!got) return false
    return q.accepted_answers.some((a) => norm(a) === got) || (q.accepted_answers.length === 0 && got === '')
  }
  return false
}

function isWrong(q: QuizQuestion, ans: QuizAnswerState | undefined) {
  if (!ans?.submitted) return false
  if (q.type === 'short') return ans.self_rating === 'needs_review'
  return !autoCorrect(q, ans)
}

function normalize(progress: QuizProgress | null | undefined, questions: QuizQuestion[]) {
  const root = progress && typeof progress === 'object' ? progress : null
  const rawCursor = root?.cursor
  const cursor = typeof rawCursor === 'number' && Number.isInteger(rawCursor) && rawCursor >= 0 && rawCursor < questions.length ? rawCursor : 0
  const answers: Record<string, QuizAnswerState> = {}
  for (const q of questions) {
    const raw = root?.answers?.[q.id]
    if (!raw || typeof raw !== 'object') continue
    const rating: SelfRating = raw.self_rating === 'pending' || raw.self_rating === 'met' || raw.self_rating === 'needs_review'
      ? raw.self_rating : null
    const submitted = raw.submitted === true
    answers[q.id] = {
      picked: Array.isArray(raw.picked) ? raw.picked.filter((n) => Number.isInteger(n) && n >= 0 && n < q.options.length) : [],
      text: typeof raw.text === 'string' ? raw.text : '',
      submitted,
      self_rating: q.type === 'short' && submitted ? (rating ?? 'pending') : null,
    }
  }
  return { cursor, answers }
}

function canonical(indices: number[]) {
  return [...new Set(indices.filter((n) => Number.isInteger(n) && n >= 0))].sort((a, b) => a - b)
}
function sameIndices(a: number[], b: number[]) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export function StudioQuiz({ questions, progress, onChange, contentRev, enrollments, onEnroll, toReview }: {
  questions: QuizQuestion[]
  progress: QuizProgress | null
  onChange: (next: QuizProgress) => void
  contentRev: number
  enrollments: Enrollment[]
  onEnroll: (indices?: number[]) => Promise<void>
  toReview: () => void
}) {
  const initial = useMemo(() => normalize(progress, questions), [])
  const [cursor, setCursor] = useState(initial.cursor)
  const [answers, setAnswers] = useState<Record<string, QuizAnswerState>>(initial.answers)
  const [busy, setBusy] = useState(false)
  const q = questions[cursor]
  const autoQuestions = questions.filter((item) => item.type !== 'short')
  const answered = questions.filter((item) => answers[item.id]?.submitted).length
  const correct = autoQuestions.filter((item) => autoCorrect(item, answers[item.id])).length
  const pendingShort = questions.filter((item) => item.type === 'short' && answers[item.id]?.submitted &&
    (answers[item.id]?.self_rating ?? 'pending') === 'pending').length
  const wrong = questions.flatMap((item, index) => isWrong(item, answers[item.id]) ? [index] : [])
  const wrongCanonical = canonical(wrong)
  const joined = wrongCanonical.length > 0 && enrollments.some((e) => e.content_rev === contentRev && sameIndices(e.indices, wrongCanonical))

  if (!q) return <p className="studio-muted">这份测验还没有题目。</p>
  const ans = answers[q.id] ?? { picked: [], text: '', submitted: false, self_rating: null }
  const shown = ans.submitted
  const isSingle = q.type === 'single' || q.type === 'judge'
  const ok = autoCorrect(q, ans)

  function emit(nextCursor: number, nextAnswers: Record<string, QuizAnswerState>) {
    const snapshot: Record<string, QuizAnswerState> = {}
    for (const item of questions) {
      const cur = nextAnswers[item.id]
      if (!cur) continue
      snapshot[item.id] = {
        picked: cur.picked, text: cur.text, submitted: cur.submitted,
        self_rating: item.type === 'short' && cur.submitted ? (cur.self_rating ?? 'pending') : null,
      }
    }
    onChange({ cursor: nextCursor, answers: snapshot })
  }
  function update(patch: Partial<QuizAnswerState>) {
    const next = { ...answers, [q.id]: { ...(answers[q.id] ?? ans), ...patch } }
    setAnswers(next)
    emit(cursor, next)
  }
  function move(next: number) {
    if (next < 0 || next >= questions.length) return
    setCursor(next)
    emit(next, answers)
  }
  function submit() {
    if (shown || isSingle) return
    if ((q.type === 'multiple' && !ans.picked.length) || ((q.type === 'fill' || q.type === 'short') && !ans.text.trim())) return
    update({ submitted: true, ...(q.type === 'short' ? { self_rating: 'pending' as SelfRating } : { self_rating: null }) })
  }
  function clickOption(index: number) {
    if (shown) return
    if (isSingle) {
      const next = { ...answers, [q.id]: { ...ans, picked: [index], submitted: true, self_rating: null } }
      setAnswers(next)
      emit(cursor, next)
      return
    }
    const has = ans.picked.includes(index)
    update({ picked: has ? ans.picked.filter((n) => n !== index) : [...ans.picked, index] })
  }
  const rightSet = new Set(q.type === 'multiple' ? (q.answer_indices.length ? q.answer_indices : [q.answer_index]) : [q.answer_index])
  async function enroll() {
    if (joined || !wrong.length || busy) return
    setBusy(true)
    try { await onEnroll(wrong) } finally { setBusy(false) }
  }

  return (
    <div className="studio-quiz">
      <p className="studio-kicker">
        第 {cursor + 1} / {questions.length} 题 · 已答 {answered} · 得分 {correct} / {autoQuestions.length} · 简答待自评 {pendingShort} · {TYPE_LABEL[q.type] ?? '题目'}
      </p>
      <h3><RichText text={q.question} /></h3>
      {q.image_url && <StudioAssetImage url={q.image_url} alt="题目配图" className="studio-quiz-img" />}
      {(q.type === 'single' || q.type === 'judge' || q.type === 'multiple') && (
        <div className="studio-options" role="group" aria-label={q.type === 'multiple' ? '多选选项' : '选项'}>
          {q.options.map((option, index) => {
            const pickedOn = ans.picked.includes(index)
            const right = shown && rightSet.has(index)
            const bad = shown && pickedOn && !rightSet.has(index)
            return (
              <button
                key={option + index}
                type="button"
                className={`studio-option${right ? ' is-right' : ''}${bad ? ' is-wrong' : ''}${pickedOn ? ' is-picked' : ''}`}
                disabled={shown}
                aria-pressed={pickedOn}
                onClick={() => clickOption(index)}
              >{option}</button>
            )
          })}
        </div>
      )}
      {(q.type === 'fill' || q.type === 'short') && (
        <div className="quiz-open">
          {q.type === 'fill' ? (
            <input
              aria-label="填写答案"
              value={ans.text}
              disabled={shown}
              placeholder="填写你的答案"
              onChange={(e) => update({ text: e.target.value })}
            />
          ) : (
            <textarea
              aria-label="简答作答"
              rows={3}
              value={ans.text}
              disabled={shown}
              placeholder="用自己的话作答"
              onChange={(e) => update({ text: e.target.value })}
            />
          )}
        </div>
      )}
      {!isSingle && !shown && (
        <div className="studio-toolbar">
          <Button type="button" variant="soft" disabled={(q.type === 'multiple' && !ans.picked.length) || ((q.type === 'fill' || q.type === 'short') && !ans.text.trim())} onClick={submit}>提交本题</Button>
        </div>
      )}
      {q.type === 'short' && shown && (
        <div className="quiz-self-rate" role="group" aria-label="简答自评">
          <strong>{ans.self_rating === 'met' ? '达到要点' : ans.self_rating === 'needs_review' ? '需要复习' : '待自评'}</strong>
          <Button type="button" variant={ans.self_rating === 'met' ? 'primary' : 'soft'} aria-pressed={ans.self_rating === 'met'} onClick={() => update({ self_rating: 'met' })}>达到要点</Button>
          <Button type="button" variant={ans.self_rating === 'needs_review' ? 'primary' : 'soft'} aria-pressed={ans.self_rating === 'needs_review'} onClick={() => update({ self_rating: 'needs_review' })}>需要复习</Button>
        </div>
      )}
      {shown && (
        <div className={`studio-explain${q.type === 'short' ? (ans.self_rating === 'met' ? ' is-right' : ans.self_rating === 'needs_review' ? ' is-wrong' : '') : ok ? ' is-right' : ' is-wrong'}`}>
          <strong>{q.type === 'short'
            ? ans.self_rating === 'met' ? '已自评：达到要点' : ans.self_rating === 'needs_review' ? '已自评：需要复习' : '已提交 · 待自评'
            : ok ? '答对了' : '这题看解析'}</strong>
          {q.type === 'fill' && q.accepted_answers.length > 0 && <p>参考答案：{q.accepted_answers.join(' / ')}</p>}
          {q.type === 'short' && q.rubric && <p>评分要点：{q.rubric}</p>}
          {q.trap_tag && <em>{q.trap_tag}</em>}
          {q.explanation && <RichText text={q.explanation} />}
        </div>
      )}
      <div className="studio-toolbar">
        <Button type="button" disabled={cursor === 0} onClick={() => move(cursor - 1)}>上一题</Button>
        <Button type="button" disabled={cursor === questions.length - 1} onClick={() => move(cursor + 1)}>下一题</Button>
        {joined ? (
          <Button type="button" variant="soft" onClick={toReview}>已加入，去复习</Button>
        ) : (
          <Button type="button" variant="soft" disabled={!wrong.length || busy} onClick={() => void enroll()}>
            {busy ? '加入中…' : '错题加入复习'}
          </Button>
        )}
      </div>
      {answered === questions.length && (
        <p className="studio-score">整卷完成，答对 {correct} / {autoQuestions.length}，简答待自评 {pendingShort}。</p>
      )}
    </div>
  )
}
