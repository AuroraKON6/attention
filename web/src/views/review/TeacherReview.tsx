import { useEffect, useState } from 'react'
import { ArrowRight, CheckCircle2, Mic, Square, Timer } from 'lucide-react'
import { api, ApiError } from '../../api'
import type { RateOut, VoiceSession } from '../../api/types'
import { Banner, Button, Empty } from '../../components/ui'
import { TeacherOrb } from '../../components/orb/TeacherOrb'
import { clock, cx, pct, shortDate } from '../../lib/format'
import { openMembershipModal } from '../../lib/paywall'
import { useSpeechInput } from '../../lib/speech'
import { useApp } from '../../state/app'
import { effectiveAiUnlimited } from '../../state/authUser'
import { useSettingValue } from '../../lib/settingsFlags'
import { presetFor } from '../companion/personas'

const RATING_LABEL: Record<number, string> = { 1: '忘了', 2: '模糊', 3: '记牢', 4: '简单' }

export function TeacherReview() {
  const { authUser, me, addVoiceUsage, bump, sources, aiRequiresMembership } = useApp()
  const preset = presetFor(me?.avatar)
  const voiceInput = useSettingValue(authUser?.user_id ?? me?.user_id, 'voiceInput', true)
  const [session, setSession] = useState<VoiceSession | null>(null)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<unknown>(null)
  const [step, setStep] = useState(0)
  const speech = useSpeechInput()
  const { draft, edit, recording, stopping, seconds, measured, supported } = speech
  useEffect(() => { if (!voiceInput && recording) speech.stop() }, [voiceInput, recording, speech.stop])
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<RateOut | null>(null)
  const [error, setError] = useState<ApiError | null>(null)

  const unlimited = effectiveAiUnlimited(authUser, me)
  const used = me?.voice_used_sec ?? 0
  const limit = me?.voice_limit_sec ?? 600
  const left = limit - used
  const item = session?.script[step]
  const modelExhausted = error?.code === 'ai_quota'
  const exhausted = !unlimited && (left <= 0 || (error?.isQuota && !modelExhausted))
  const canSubmit = !busy && !exhausted && !recording && seconds > 0 && Boolean(draft.trim())

  const start = async () => {
    if (aiRequiresMembership) { openMembershipModal({ feature: 'AI 语音伴学' }); return }
    setStarting(true)
    setStartError(null)
    try {
      setSession(await api.startVoice(20))
      setStep(0)
      setResult(null)
    } catch (e) {
      setStartError(e)
    } finally {
      setStarting(false)
    }
  }

  const submit = async () => {
    if (aiRequiresMembership) { openMembershipModal({ feature: 'AI 语音伴学' }); return }
    if (!session || !item || !canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const out = await api.rate(item.node_id, { session_id: session.session_id, transcript: draft, seconds })
      addVoiceUsage(seconds)
      setResult(out)
      bump()
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError(0, 'unknown'))
    } finally {
      setBusy(false)
    }
  }

  const next = () => {
    setStep((s) => s + 1)
    edit('')
    setResult(null)
    setError(null)
  }

  const quotaBar = (
    <div className="quota">
      <span className="subtle">本月语音</span>
      <div className="progress" data-full={!unlimited && left <= 0}>
        <i style={{ width: unlimited ? '0%' : `${Math.min(100, (used / limit) * 100)}%` }} />
      </div>
      <span className="mono">
        {unlimited ? '无限制' : `${used} / ${limit} 秒`}
      </span>
    </div>
  )

  if (!session) {
    return (
      <div className="rv">
        {quotaBar}
        {startError != null && (
          <Banner tone="danger" title="无法开始老师复习">
            {startError instanceof ApiError && startError.isNetwork ? '无法连接后端服务。' : '复习服务暂时不可用，请稍后再试。'}
          </Banner>
        )}
        <div className="teacher-intro">
          <TeacherOrb size={136} state="idle" customizable />
          <h2>{preset.name} 带你过一遍今天到期的知识点</h2>
          <p>用自己的话回答老师的问题，系统会根据笔记关键词的覆盖率评分。{supported ? '可以使用浏览器语音识别，也可以手动输入。' : '当前浏览器可为口述计时，请手动输入答案。'}</p>
          <Button variant="primary" size="lg" loading={starting} disabled={!sources.length || (!unlimited && left <= 0)} onClick={start}>
            开始老师带复习
          </Button>
          {!unlimited && left <= 0 && <span className="subtle">本月语音额度已用完，下月 1 日重置。</span>}
        </div>
      </div>
    )
  }

  if (!item) {
    return (
      <div className="rv">
        {quotaBar}
        <Empty
          icon={<CheckCircle2 size={20} />}
          title={session.script.length ? '老师复习完成' : '现在没有到期的知识点'}
          actions={
            <Button variant="secondary" onClick={() => setSession(null)}>
              返回
            </Button>
          }
        >
          {session.script.length ? `共讲解 ${session.script.length} 个知识点，排期已经更新。` : '稍后再来，或先去课堂学点新东西。'}
        </Empty>
      </div>
    )
  }

  return (
    <div className="rv">
      {quotaBar}
      {error && (
        <Banner tone={error.isQuota ? 'warn' : 'danger'} title={modelExhausted ? '今日 AI 次数已用完' : error.isQuota ? '本月语音额度不足（429）' : '评分提交失败'}>
          {modelExhausted ? '可以切换到笔记复习，自评不消耗 AI 次数。' : error.isQuota ? '这次口述没有计量，额度与排期都没有变化。下月 1 日自动重置。' : String(error.detail)}
        </Banner>
      )}
      <div className="script-dots" aria-label={`第 ${step + 1} 题，共 ${session.script.length} 题`}>
        {session.script.map((s, i) => (
          <i key={s.node_id} className={cx(i < step && 'is-done', i === step && 'is-current')} />
        ))}
      </div>

      <article className="rv-card teacher-card">
        <div className="teacher-says">
          <TeacherOrb
            size={54}
            state={recording ? 'listening' : busy ? 'thinking' : 'idle'}
            level={recording ? 0.45 : undefined}
            customizable
          />
          <div>
            <div className="subtle teacher-name">{preset.name}</div>
            <h2 className="rv-concept">{item.prompt}</h2>
          </div>
        </div>

        {!result ? (
          <>
            <div className="answer">
              <textarea
                className="answer-input"
                placeholder={!voiceInput ? '口述语音已在「设置 → 聊天与语音」中关闭，可手动输入…'
                  : supported ? '用自己的话解释它，点击口述开始转写…' : '浏览器不支持语音识别，可计时后手动输入…'}
                value={draft}
                disabled={busy || Boolean(exhausted)}
                readOnly={recording && supported}
                onChange={(e) => edit(e.target.value)}
              />
              <div className="answer-foot">
                <button
                  className={cx('mic', recording && 'is-on')}
                  disabled={!voiceInput || stopping || (!recording && (busy || Boolean(exhausted)))}
                  onClick={() => { if (!voiceInput) return; recording ? speech.stop() : speech.start() }}
                  aria-label={recording ? '停止口述' : supported ? '开始口述' : '开始口述计时'}
                  title={!voiceInput ? '口述语音已在「设置 → 聊天与语音」中关闭' : undefined}
                >
                  {recording ? <Square size={12} fill="currentColor" /> : supported ? <Mic size={14} strokeWidth={1.8} /> : <Timer size={14} />}
                  {recording ? <span className="mono">{clock(measured)}</span> : supported ? '口述' : '计时'}
                </button>
                <span className="mono subtle">
                  {!recording && `${measured || !seconds ? '计量' : '预计'} ${seconds} 秒 · `}剩余 {Math.max(0, left)} 秒
                </span>
                <Button variant="primary" size="sm" loading={busy} disabled={!canSubmit} onClick={submit}>
                  提交作答
                </Button>
              </div>
            </div>
            {speech.error && <span className="subtle" role="status">{speech.error}</span>}
          </>
        ) : (
          <div className="teacher-result">
            <div className="tr-score">
              <span className={`tr-rating rate-${result.rating}`}>{RATING_LABEL[result.rating]}</span>
              <div className="tr-quality">
                <div className="progress">
                  <i style={{ width: pct(result.quality) }} />
                </div>
                <span className="mono subtle">关键词覆盖 {pct(result.quality)}</span>
              </div>
            </div>
            <div className="tr-explain">
              <span className="eyebrow">老师串讲</span>
              <p>{item.explanation}</p>
            </div>
            <div className="tr-foot">
              <span className="subtle">
                稳定性 {result.node.stability?.toFixed(2)} 天 · 下次 {shortDate(result.node.next_review_at)}
              </span>
              <Button variant="primary" size="sm" icon={<ArrowRight size={14} />} onClick={next}>
                下一题
              </Button>
            </div>
          </div>
        )}
      </article>
    </div>
  )
}
