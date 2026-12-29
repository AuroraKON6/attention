import { useEffect, useState } from 'react'
import { Mic, Square } from 'lucide-react'
import { Button, Dialog } from '../components/ui'
import { useSpeechInput } from '../lib/speech'
import { useSettingValue } from '../lib/settingsFlags'
import { clock } from '../lib/format'
import { useApp } from '../state/app'
import type { Ticket } from '../api/v3_study'

interface Props {
  ticket: Ticket
  close: () => void
  send: (answer: string, seconds: number) => void
  busy: boolean
}

export function StrictQuizDialog({ ticket, close, send, busy }: Props) {
  const { authUser, me } = useApp()
  const voiceInput = useSettingValue(authUser?.user_id ?? me?.user_id, 'voiceInput', true)
  const voice = useSpeechInput()
  const [now, setNow] = useState(Date.now)
  const left = Math.max(0, Math.ceil((Date.parse(ticket.expires_at) - now) / 1000))
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 300)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (!left || !voiceInput) voice.stop()
  }, [left, voiceInput, voice.stop])
  return <Dialog title="两分钟验真" onClose={() => { if (!busy) close() }} footer={
    <Button variant="primary" loading={busy}
      disabled={!voice.draft.trim() || !left || voice.recording || voice.stopping}
      onClick={() => send(voice.draft.trim(), voice.measured)}>提交回答</Button>
  }>
    <div className="study-quiz">
      <div className="study-line"><strong>用自己的话回答</strong><time role="timer">{clock(left)}</time></div>
      <p>{ticket.question}</p>
      <textarea autoFocus aria-label="回答" placeholder={voiceInput ? '解释关键条件，再给一个例子…' : '口述语音已在「设置 → 聊天与语音」中关闭，可手动输入…'} rows={6}
        readOnly={busy || voice.recording || !left} value={voice.draft} onChange={e => voice.edit(e.target.value)} />
      {voice.supported && <Button disabled={!voiceInput || busy || voice.stopping || !left}
        title={!voiceInput ? '口述语音已在「设置 → 聊天与语音」中关闭' : undefined}
        icon={voice.recording ? <Square size={15}/> : <Mic size={15}/>}
        onClick={() => { if (!voiceInput) return; voice.recording ? voice.stop() : voice.start() }}>
        {voice.recording ? '停止口述' : '语音输入'}</Button>}
      <p>{voice.error || (!left ? '本题已过期，关闭后可以重新取题。' :
        '提交后使用 1 次 AI 评分' + (voice.measured ? '，口述 ' + voice.measured + ' 秒' : '，文字不扣语音额度') + '。')}</p>
    </div>
  </Dialog>
}
