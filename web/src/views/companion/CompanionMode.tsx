import { useEffect, useRef, useState } from 'react'
import { speechSeconds } from '../../lib/format'
import { useRoute } from '../../lib/hooks'
import { useApp } from '../../state/app'
import { effectiveAiUnlimited } from '../../state/authUser'
import { companionBus, type TutorPort } from '../../state/companion'
import { Companion } from './Companion'
import { presetFor } from './personas'
import { useTutor } from './useTutor'
import '../../styles/companion.css'

/**
 * Everything the optional study companion needs: tutor socket, 3D stage and dock.
 * Mounted only while 陪学模式 is on; unmounting closes the socket and stops every frame loop.
 */
export default function CompanionMode() {
  const { me } = useApp()
  // Remount the socket, pending messages, speech draft and chat together on identity changes.
  return <CompanionSession key={me?.user_id} />
}

function CompanionSession() {
  const app = useApp()
  const { me, authUser, toast } = app
  const route = useRoute()
  const docId = route.params.get('doc')
  const sourceId = route.params.get('source')
  const preset = presetFor(me?.avatar)
  const tutor = useTutor({
    docId,
    sourceId,
    persona: preset.name,
    quotaLeft: effectiveAiUnlimited(authUser, me) ? Number.MAX_SAFE_INTEGER : me ? me.voice_limit_sec - me.voice_used_sec : 0,
    onSeconds: app.addVoiceUsage,
    refreshMe: app.refreshMe,
  })
  const [open, setOpen] = useState(true)
  const live = useRef({ tutor, me, authUser, toast })
  live.current = { tutor, me, authUser, toast }
  const waiting = useRef<string[]>([])

  const deliver = (text: string) => {
    const { tutor: t, me: m, authUser: a, toast: say } = live.current
    if (m && !effectiveAiUnlimited(a, m) && speechSeconds(text) > m.voice_limit_sec - m.voice_used_sec) return say('剩余语音额度不足，未发送')
    t.say(text)
  }

  useEffect(() => {
    const port: TutorPort = {
      say: (text) => {
        setOpen(true)
        if (live.current.tutor.status === 'open') deliver(text)
        else {
          waiting.current.push(text)
          live.current.toast('正在连接导师，连接后自动发送')
        }
      },
      pausedAt: (sourceId, sec, label) => {
        setOpen(true)
        live.current.tutor.pausedAt(sourceId, sec, label)
      },
      tick: (sourceId, sec) => live.current.tutor.tick(sourceId, sec),
    }
    companionBus.attach(port)
    return () => companionBus.detach(port)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (tutor.status !== 'open') return
    for (const text of waiting.current.splice(0)) deliver(text)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tutor.status])

  return <Companion tutor={tutor} docId={docId} sourceId={sourceId} open={open} onOpenChange={setOpen} />
}
