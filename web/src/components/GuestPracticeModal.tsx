import { useMemo, useState } from 'react'
import { ArrowLeft, Download, Eye, Sparkles, X } from 'lucide-react'
import { Button } from './ui'
import {
  GUEST_SAMPLES, buildPractice, compareChars, exportTextCard, guestLength, validGuestText,
  GUEST_MAX, type GuestPractice,
} from '../lib/guestPractice'
import '../styles/guest-practice.css'

/**
 * V14-29 account-free first-win practice. Pure frontend: no tenant/JWT, no old-library
 * reads, no localStorage/sessionStorage/IndexedDB writes, no learning API/WS or cloud
 * model. All state lives in this component and is discarded the moment it unmounts.
 */
export default function GuestPracticeModal({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState('')
  const [practice, setPractice] = useState<GuestPractice | null>(null)
  const [answers, setAnswers] = useState<Record<number, string>>({})
  const [results, setResults] = useState<Record<number, ReturnType<typeof compareChars>>>({})
  const [reveal, setReveal] = useState<number | null>(null)

  const length = guestLength(text.trim())
  const canStart = validGuestText(text)

  function start(source: string, value: string) {
    setPractice(buildPractice(value, source))
    setAnswers({})
    setResults({})
    setReveal(null)
  }

  function exit() {
    // Drop every in-memory trace before handing control back to the login gate.
    setPractice(null)
    setAnswers({})
    setResults({})
    setReveal(null)
    setText('')
    onClose()
  }

  function download() {
    if (!practice) return
    const blob = new Blob([exportTextCard(practice)], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'attention-访客文本卡.txt'
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const revealedSentence = useMemo(
    () => (practice && reveal != null ? practice.sentences.find((s) => s.id === reveal) ?? null : null),
    [practice, reveal],
  )

  return (
    <div className="guest-overlay" role="dialog" aria-modal="true" aria-label="无账号首次体验" data-guest-practice>
      <div className="guest-sheet">
        <header className="guest-head">
          <h2><Sparkles size={18} aria-hidden /> 先体验一次 · 无需账号</h2>
          <Button variant="ghost" aria-label="退出体验" icon={<X size={16} />} onClick={exit} />
        </header>
        <p className="guest-note">纯本地演示：不创建账号、不上传任何内容、不写入浏览器存储。退出即清空。</p>

        {!practice ? (
          <div className="guest-choose">
            <div className="guest-samples">
              {GUEST_SAMPLES.map((sample) => (
                <button key={sample.id} type="button" className="guest-sample" data-guest-sample={sample.id}
                  onClick={() => start(sample.title, sample.text)}>
                  <strong>{sample.title}</strong>
                  <span>{sample.text.slice(0, 40)}…</span>
                </button>
              ))}
            </div>
            <label className="guest-paste">
              <span>或粘贴你自己的讲义（{GUEST_MAX} 字以内）</span>
              <textarea className="textarea" rows={5} value={text} data-guest-text
                placeholder="粘贴一段想记住的文字，例如一个定义或公式…"
                onChange={(e) => setText(e.target.value)} />
            </label>
            <div className="guest-choose-foot">
              <span className="guest-count" data-guest-count>{length} / {GUEST_MAX} 字</span>
              <Button variant="primary" disabled={!canStart} data-guest-start onClick={() => start('我的讲义', text.trim())}>
                开始挖空练习
              </Button>
            </div>
            {!canStart && text.trim().length > 0 && (
              <p className="guest-hint" role="status">请输入 {1}..{GUEST_MAX} 个字符。</p>
            )}
          </div>
        ) : (
          <div className="guest-practice">
            <div className="guest-practice-head">
              <Button variant="ghost" size="sm" icon={<ArrowLeft size={14} />} onClick={() => setPractice(null)}>重新选择</Button>
              <span className="guest-source">{practice.source}</span>
              <div className="guest-actions">
                <Button variant="soft" size="sm" icon={<Download size={14} />} data-guest-export onClick={download}>导出文本卡</Button>
                <Button variant="ghost" size="sm" data-guest-exit onClick={exit}>退出体验</Button>
              </div>
            </div>

            {revealedSentence && (
              <div className="guest-original" data-guest-original>
                <span className="guest-original-label">回到原句</span>
                <p className="guest-fulltext">
                  {practice.fullText.slice(0, revealedSentence.start)}
                  <mark data-guest-highlight>{practice.fullText.slice(revealedSentence.start, revealedSentence.end)}</mark>
                  {practice.fullText.slice(revealedSentence.end)}
                </p>
                <Button variant="ghost" size="sm" onClick={() => setReveal(null)}>收起原句</Button>
              </div>
            )}

            <ol className="guest-cards">
              {practice.sentences.map((s) => {
                const result = results[s.id]
                const answer = answers[s.id] ?? ''
                if (!s.answer) {
                  return <li key={s.id} className="guest-card is-plain">{s.text}</li>
                }
                return (
                  <li key={s.id} className="guest-card" data-guest-card={s.id}>
                    <p className="guest-blanked">{s.blanked}</p>
                    <div className="guest-answer-row">
                      <input className="input" aria-label={`第 ${s.id + 1} 句答案`} data-guest-answer={s.id}
                        value={answer} placeholder="闭卷输入被遮住的词…"
                        onChange={(e) => setAnswers((prev) => ({ ...prev, [s.id]: e.target.value }))} />
                      <Button variant="soft" size="sm" data-guest-compare={s.id}
                        onClick={() => setResults((prev) => ({ ...prev, [s.id]: compareChars(s.answer, answer) }))}>
                        逐字比对
                      </Button>
                      <Button variant="ghost" size="sm" icon={<Eye size={14} />} data-guest-reveal={s.id}
                        onClick={() => setReveal(s.id)}>回原句</Button>
                    </div>
                    {result && (
                      <div className={`guest-result ${result.ok ? 'is-ok' : 'is-bad'}`} data-guest-result={s.id}
                        data-ok={result.ok ? 'true' : 'false'}>
                        <span className="guest-result-label">{result.ok ? '完全正确' : '再核对一下'}</span>
                        <span className="guest-cells">
                          {result.cells.map((cell, i) => (
                            <span key={i} className={`guest-cell is-${cell.state}`}>{cell.ch}</span>
                          ))}
                        </span>
                      </div>
                    )}
                  </li>
                )
              })}
            </ol>
          </div>
        )}
      </div>
    </div>
  )
}
