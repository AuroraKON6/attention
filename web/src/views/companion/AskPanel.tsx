import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, Sparkles, Square, Volume2, X } from 'lucide-react'
import { openTutor, type ChannelStatus, type TutorChannel } from '../../api/tutor'
import { ai, type Capabilities } from '../../api/v3_ai'
import { reader, readerError, type Annotation, type Input, type NoteContext, type Recall, type Section, type StudyAsk } from '../../api/v3_reader'
import { RichText } from '../../components/RichText'
import { Button } from '../../components/ui'
import { VoicePill } from '../../components/VoicePill'
import { uid } from '../../lib/format'
import { navigate } from '../../lib/hooks'
import { useEscape } from '../../lib/shortcuts'
import { openMembershipModal } from '../../lib/paywall'
import { useSpeechInput } from '../../lib/speech'
import { useReadAloud } from '../../lib/tts'
import { useApp } from '../../state/app'
import { usePluginEnabled, useSettingValue } from '../../lib/settingsFlags'
import '../../styles/ask-attempt.css'

const errors: Record<string, string> = {
  invalid_context: '无法核实这段原文，请重新选择，或检查复述设置。',
  vision_unavailable: '当前导师无法读取图片。请选取原文后提问。',
  ai_quota: '今日 AI 次数已用完，提问草稿仍在。',
  quota_exceeded: '可用额度已用完，提问草稿仍在。',
  upstream_failed: '导师服务暂不可用，请稍后重试。',
  interrupted: '已停止生成。',
}
type Reply = { delta: string; final: boolean; error?: string; source?: 'model' | 'local' }

// This hook shares the wire channel with companion mode, without mounting a stage or charging text as voice.
function useTutor(section: Section | undefined, streaming: boolean) {
  const { refreshMe } = useApp()
  const [status, setStatus] = useState<ChannelStatus>('connecting')
  const [reply, setReply] = useState<Reply>()
  const channel = useRef<TutorChannel | null>(null)
  const turn = useRef<string | null>(null)
  const requested = useRef(false)
  const buffer = useRef('')
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming
  const send = useCallback((input: StudyAsk | Section) => {
    const c = channel.current
    if (c?.status !== 'open' || turn.current) return
    turn.current = ('text' in input ? c.send('study_ask', input) : c.send('section_end', input)).turn_id
    buffer.current = ''
    setReply({ delta: '', final: false })
  }, [])
  const interrupt = useCallback(() => {
    if (!turn.current) return
    channel.current?.send('barge_in', {}, turn.current)
    turn.current = null
    buffer.current = ''
    setReply({ delta: '', error: 'interrupted', final: true })
    refreshMe()
  }, [refreshMe])

  useEffect(() => {
    const c = channel.current = openTutor(uid('s'), { persona: () => '', quotaLeft: () => 0 })
    const offStatus = c.onStatus(s => {
      setStatus(s)
      if (s === 'open' && section && !requested.current) {
        requested.current = true
        send(section)
      } else if (s !== 'open' && turn.current) {
        turn.current = null
        setReply({ delta: '', final: true, error: 'upstream_failed' })
      }
    })
    const offEvent = c.onEvent(e => {
      if (e.turn_id !== turn.current) return
      if (e.type === 'interrupted') {
        turn.current = null
        setReply({ delta: '', final: true, error: 'interrupted' })
      } else if (e.type === 'tutor_reply') {
        const p: Reply = e.payload
        if (p.final) {
          const delta = buffer.current + p.delta
          buffer.current = ''
          setReply(prev => ({ ...p, delta: streamingRef.current ? (prev?.delta ?? '') + p.delta : delta }))
          turn.current = null
          refreshMe()
        } else if (streamingRef.current) {
          setReply(prev => ({ ...p, delta: (prev?.delta ?? '') + p.delta }))
        } else {
          buffer.current += p.delta
        }
      }
    })
    return () => {
      offEvent()
      offStatus()
      if (turn.current) c.send('barge_in', {}, turn.current)
      c.close()
      channel.current = null
    }
  }, [refreshMe, section, send])

  return { status, reply, send, interrupt, reconnect: () => channel.current?.reconnect() }
}

export type AskContext = { section: Section; items?: Annotation[]; initial?: string }
type Props = { close: () => void; onAnswer?: (answer: string) => void } & ({
  context: AskContext
  write: (item: Annotation, answer: string) => void
} | {
  note: NoteContext
  initial?: string
  prepare: () => Promise<boolean>
  insert: (answer: string) => void
})

/** V14-25: exactly three non-empty sentences, 3..3000 characters (matches the server validator). */
function attemptSentences(text: string): string[] {
  return text.split(/[。！？!?；;\n]+/).map((part) => part.trim()).filter(Boolean)
}
function attemptLength(text: string): number {
  return Array.from(text.trim()).length
}

function Answer({ reply, recording, insert, note, ttsEnabled }: {
  reply: Reply; recording: boolean; insert?: () => void; note: boolean; ttsEnabled: boolean
}) {
  const { toast } = useApp()
  const speech = useReadAloud(reply.final && !recording && !reply.error ? reply.delta : '', toast)
  return <>
    <div className="ask-reply" aria-live="polite">
      {reply.error ? errors[reply.error] ?? '暂时无法回答，请稍后重试。' : reply.delta ? <RichText text={reply.delta} /> : '思考中…'}
      {reply.source && <small>{reply.source === 'local' ? '本地提示' : 'AI 生成，请核对原文'}</small>}
    </div>
    {reply.final && !reply.error && reply.delta && <div className="reader-tools">
      {insert && <Button variant="soft" icon={<Plus size={15} />} onClick={insert}>{note ? '一键插入笔记' : '插入讲解'}</Button>}
      <Button variant="ghost" onClick={speech.toggle} disabled={recording || !ttsEnabled}
        icon={speech.active ? <Square size={15} /> : <Volume2 size={15} />}
        title={!ttsEnabled ? 'TTS 语音朗读已在「设置 → 聊天与语音」中关闭' : '云端朗读消耗 1 次 AI 额度，浏览器朗读免费'}>{speech.label}</Button>
    </div>}
  </>
}

export default function AskPanel(props: Props) {
  const { close } = props
  const { bump, refreshMe, aiRequiresMembership, me, authUser } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  const voiceInput = useSettingValue(userId, 'voiceInput', true)
  const ttsEnabled = useSettingValue(userId, 'ttsEnabled', true)
  const studioEnabled = usePluginEnabled(userId, 'studio')
  const defaultModel = useSettingValue(userId, 'agentModel', '')
  const streamOutput = useSettingValue(userId, 'streaming', true)
  const note = 'note' in props ? props.note : undefined
  const { items, section, initial } = 'context' in props ? props.context : { initial: props.initial }
  const [index, setIndex] = useState(0)
  const item = items?.[index]
  const node = item?.node_id ?? section?.node_id
  const asking = !!(note || item)
  const tutor = useTutor(items ? undefined : section, streamOutput)
  const { reply, status } = tutor
  const [model, setModel] = useState(defaultModel)
  const [caps, setCaps] = useState<Capabilities | null>(null)
  useEffect(() => { setModel(defaultModel) }, [defaultModel])
  useEffect(() => {
    let alive = true
    ai.capabilities().then((value) => { if (alive) setCaps(value) }, () => {})
    return () => { alive = false }
  }, [])
  const voice = useSpeechInput()
  const cancelVoice = useRef(false)
  useEffect(() => {
    if (cancelVoice.current && !voice.stopping && !voice.recording) {
      cancelVoice.current = false
      voice.edit('')
    }
  }, [voice.stopping, voice.recording])
  const [busy, setBusy] = useState(false)
  const [enrolled, setEnrolled] = useState<string>()
  const [feedback, setFeedback] = useState<Recall>()
  const [error, setError] = useState('')
  const [sent, setSent] = useState<Annotation>()
  const [question, setQuestion] = useState('')
  const [turns, setTurns] = useState<{ question: string; reply: Reply }[]>([])
  // V14-25: default first step is the learner's own 3-sentence attempt; direct explanation stays one click away.
  const [attempt, setAttempt] = useState('')
  const [mode, setMode] = useState<'attempt' | 'chat'>(() => (note && !initial ? 'attempt' : 'chat'))
  const [stepOnly, setStepOnly] = useState(false)
  const initialSent = useRef(false)
  const answered = useRef<Reply | null>(null)
  const notified = useRef<Reply | null>(null)
  const streaming = reply && !reply.final
  const attemptParts = attemptSentences(attempt)
  const attemptLen = attemptLength(attempt)
  const attemptValid = attemptParts.length === 3 && attemptLen >= 3 && attemptLen <= 3000
  const valid = Boolean(voice.draft.trim()) && !busy && !voice.recording && !streaming &&
    (asking ? status === 'open' : reply?.final && !reply.error && !feedback)
  useEscape(true, close)
  useEffect(() => {
    if (!asking || !reply?.final || reply.error || answered.current === reply) return
    answered.current = reply
    if (voice.draft === question) voice.edit('')
  }, [reply, asking, question, voice])
  useEffect(() => {
    if (!props.onAnswer || !reply?.final || reply.error || notified.current === reply) return
    if (!reply.delta.trim()) return
    notified.current = reply
    props.onAnswer(reply.delta)
  }, [props.onAnswer, reply])

  useEffect(() => {
    if (initial && !initialSent.current && status === 'open') {
      initialSent.current = true
      void submit(initial)
    }
  }, [initial, status])

  async function sendNote(text: string, extra: Partial<NoteContext>, input: Input = { input: 'text' }) {
    if (!('note' in props)) return
    if (aiRequiresMembership) { openMembershipModal({ feature: 'AI 助手' }); return }
    if (status !== 'open' || busy || streaming || voice.recording) return
    const selectedModel = model.trim()
    setError('')
    setBusy(true)
    const ready = await props.prepare()
    setBusy(false)
    if (!ready) return setError('笔记尚未同步，请先保存再提问。')
    const closed = reply?.final && !reply.error && question ? [...turns, { question, reply }] : turns
    if (closed !== turns) setTurns(closed)
    setQuestion(text)
    const history = closed.flatMap(turn => (
      turn.reply.final && !turn.reply.error && turn.reply.delta.trim() && turn.question.trim()
        ? [
          { role: 'user' as const, content: turn.question.trim().slice(0, 4000) },
          { role: 'assistant' as const, content: Array.from(turn.reply.delta.trim()).slice(0, 4000).join('') },
        ]
        : []
    )).slice(-10)
    tutor.send({
      ...props.note, text, follow_ups: closed.length, next_step_only: stepOnly,
      ...extra, ...input, ...(selectedModel ? { model: selectedModel } : {}),
      ...(history.length ? { history } : {}),
    })
    setMode('chat')
    return
  }

  function sendAttempt() {
    if (!attemptValid || streaming || busy) return
    setError('')
    void sendNote('请检查我对这段笔记的理解：遗漏的条件、可能的反例与明显误解。',
      { attempt: attempt.trim(), follow_ups: 0, next_step_only: false })
  }

  function sendExplain() {
    if (streaming || busy) return
    setError('')
    void sendNote('请直接讲解这段笔记的核心内容。', { follow_ups: 0, next_step_only: false })
  }

  function nextStep() {
    if (streaming || busy || status !== 'open') return
    setStepOnly(true)
    void sendNote('只讲下一步', { next_step_only: true })
  }

  async function submit(prompt?: string) {
    if (aiRequiresMembership) { openMembershipModal({ feature: 'AI 助手' }); return }
    if (prompt ? (status !== 'open' || busy || streaming || voice.recording) : !valid) return
    const text = prompt ?? voice.draft
    const input: Input = !prompt && voice.measured ? { input: 'voice', seconds: voice.measured } : { input: 'text' }
    const selectedModel = model.trim()
    setError('')
    if ('note' in props) {
      await sendNote(text, {}, input)
      return
    }
    if (item) {
      setSent(item)
      setQuestion(text)
      tutor.send({ annotation_id: item.id, text, ...input, ...(selectedModel ? { model: selectedModel } : {}) })
      return
    }
    if (!node) return
    setBusy(true)
    try {
      setFeedback(await reader.recall(node, voice.draft, input))
      refreshMe()
      bump()
    } catch (e) { setError(readerError(e)) }
    finally { setBusy(false) }
  }

  async function enroll() {
    if (!node) return
    setBusy(true)
    try {
      await reader.enroll(node)
      setEnrolled(node)
      bump()
    } catch (e) { setError(readerError(e)) }
    finally { setBusy(false) }
  }

  return <aside className="ask-panel" aria-label="按需导师">
    <header><h2><Sparkles size={17} />{note ? 'AI 助手' : item ? '问 AI' : '小节复述'}</h2>
      <Button variant="ghost" aria-label="收起导师" onClick={close} icon={<X size={17} />} />
    </header>
    <label className="ask-model-row">
      <span>回答模型</span>
      <select aria-label="回答模型" data-ask-model value={model} disabled={busy || streaming} onChange={e => setModel(e.target.value)}>
        <option value="">跟随服务端默认{caps?.chat_model ? `（${caps.chat_model}）` : ''}</option>
        {(caps?.chat_models ?? []).filter(m => m.id).map(m => <option key={m.id} value={m.id}>{m.id}</option>)}
        {model && !(caps?.chat_models ?? []).some(m => m.id === model) && <option value={model}>{model}（已保存）</option>}
      </select>
    </label>
    {status !== 'open' && <p role="status">{status === 'closed'
      ? <button onClick={tutor.reconnect}>连接已断开，点此重试</button> : '正在连接…'}</p>}
    {items && items.length > 1 && <select aria-label="本次提问的摘录" disabled={streaming}
      value={index} onChange={e => setIndex(+e.target.value)}>
      {items.map((a, i) => <option key={a.id} value={i}>{i + 1} · {a.quote.slice(0, 45)}</option>)}
    </select>}
    {note && <>
      <small>{note.selection ? '笔记选文' : '当前笔记 · 长上下文多轮对话（最高 6 万字）'}</small>
      {note.selection && <blockquote>{note.selection}</blockquote>}
    </>}
    {item && <blockquote>{item.quote || (item.image_url ? '本次提问将使用你确认的裁图' : '视频时间点')}</blockquote>}
    {'note' in props && turns.map((turn, i) => <details key={i}>
      <summary>{turn.question}</summary>
      <Answer reply={turn.reply} recording={voice.recording} note ttsEnabled={ttsEnabled} insert={() => props.insert(turn.reply.delta)} />
    </details>)}
    {question && <p>{question}</p>}
    {reply && <Answer reply={reply} recording={voice.recording} note={!!note} ttsEnabled={ttsEnabled}
      insert={'note' in props ? () => props.insert(reply.delta) : sent ? () => props.write(sent, reply.delta) : undefined} />}
    {streaming && <Button onClick={tutor.interrupt}>停止生成</Button>}
    {!asking && section && reply?.error && <Button onClick={() => tutor.send(section)}>重新出题</Button>}
    {note && mode === 'attempt' && !reply && !turns.length && !initial ? (
      <div className="ask-attempt" data-ask-attempt-box>
        <p className="ask-attempt-hint">先用自己的话写 3 句理解，AI 只帮你查漏条件、反例和误解。</p>
        <textarea className="textarea" rows={4} maxLength={3000} data-ask-attempt aria-label="先写 3 句理解"
          placeholder="第 1 句…。第 2 句…。第 3 句…。" value={attempt}
          disabled={busy || streaming || voice.recording}
          onChange={e => setAttempt(e.target.value)} />
        <div className="ask-attempt-meta" role="status">
          <span data-ask-attempt-count>{attemptParts.length} / 3 句</span>
          <span>{attemptLen} / 3000 字</span>
        </div>
        {attempt.trim() && !attemptValid && (
          <p className="ask-attempt-error" role="alert">
            {attemptParts.length !== 3 ? '需要恰好 3 个非空句（用 。！？；或换行分隔）。' : '总长需在 3..3000 字之间。'}
          </p>
        )}
        <div className="reader-tools">
          <Button variant="primary" data-ask-attempt-submit
            disabled={!attemptValid || status !== 'open' || busy || streaming || voice.recording}
            loading={busy || streaming} onClick={sendAttempt}>请 AI 查漏</Button>
          <Button variant="ghost" data-ask-explain
            disabled={status !== 'open' || busy || streaming || voice.recording}
            onClick={sendExplain}>直接看讲解</Button>
        </div>
      </div>
    ) : !feedback && <>
      {note && <>
        <div className="ask-prompts">{['总结要点', '用大白话讲', '出题自测'].map(label =>
          <Button key={label} size="sm" disabled={status !== 'open' || busy || streaming || voice.recording}
            onClick={() => void submit(label)}>{label}</Button>)}</div>
        {studioEnabled && <Button className="ask-studio" variant="soft" onClick={() => { close(); navigate('studio', { doc: note.doc_id }) }}>打开 Studio 创作台 →</Button>}
      </>}
      <textarea className="textarea" rows={3} maxLength={3000} aria-label={asking ? '提问内容' : '我的复述'}
        placeholder={note ? '针对这段笔记继续追问…' : item ? '这一步为什么成立？' : '用自己的话回答…'} value={voice.draft} readOnly={busy || voice.recording || streaming}
        onChange={e => voice.edit(e.target.value)} onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey)) void submit()
        }} />
      <div className="reader-tools voice-tools">
        <div className="voice-tools__hint" aria-live="polite">
          {!voiceInput ? '口述语音已在「设置 → 聊天与语音」中关闭'
            : voice.recording ? <span className="sr-only">{voice.stopping ? '正在识别…' : '正在口述，点击停止或左滑取消'}</span>
            : voice.measured > 0 ? <>
              已录 {voice.measured} 秒
              <button type="button" className="voice-tools__clear" onClick={() => voice.edit('')}>清空口述</button>
            </>
              : voice.supported ? '点击或按住口述' : '当前浏览器可用文字输入'}
        </div>
        <div className="voice-tools__actions">
          {voice.supported ? <VoicePill
            recording={voice.recording && voiceInput}
            stopping={voice.stopping}
            disabled={busy || streaming || !voiceInput}
            reactive="mic"
            mode="auto"
            showTime
            slideToCancel
            onStart={() => { if (voiceInput && !voice.recording) voice.start() }}
            onStop={({ reason }) => {
              voice.stop()
              if (reason === 'cancel') {
                cancelVoice.current = true
                voice.edit('')
              }
            }}
          /> : <small className="voice-tools__fallback">{voiceInput ? '可用文字输入' : '口述语音输入已关闭'}</small>}
          {note && <Button variant="soft" data-ask-next-step
            disabled={status !== 'open' || busy || streaming || voice.recording}
            title="只输出当前最小的一步，不整段复述"
            onClick={nextStep}>只讲下一步</Button>}
          <Button variant="primary" disabled={!valid} onClick={() => void submit()}>{asking ? '发送提问' : '提交复述'}</Button>
        </div>
      </div>
    </>}
    {feedback && <div className="ask-reply">{feedback.feedback}
      <small>{feedback.grader === 'local' ? '本地评分' : 'AI 评分'} · {feedback.rating} / 4</small>
      下次复习 {new Date(feedback.next_review_at).toLocaleString()}
    </div>}
    {(error || voice.error) && <p role="alert">{error || voice.error}</p>}
    {node && <Button disabled={busy || enrolled === node || !!feedback} onClick={enroll}>
      {enrolled === node || feedback ? '已加入复习' : '加入遗忘曲线复习'}
    </Button>}
  </aside>
}
