import { useCallback, useEffect, useRef, useState } from 'react'
import { speechSeconds } from './format'

interface Recognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  onstart: () => void
  onspeechstart: () => void
  onspeechend: () => void
  onresult: (event: SpeechRecognitionEvent) => void
  onerror: (event: SpeechRecognitionErrorEvent) => void
  onend: () => void
  start(): void
  stop(): void
  abort(): void
}

type Recognizer = new () => Recognition
type SpeechWindow = Window & { SpeechRecognition?: Recognizer; webkitSpeechRecognition?: Recognizer }

export function useSpeechInput() {
  const browser = typeof window === 'undefined' ? undefined : window as SpeechWindow
  const Speech = browser?.SpeechRecognition || browser?.webkitSpeechRecognition
  const [draft, setDraft] = useState('')
  const [recorded, setRecorded] = useState(0)
  const [elapsed, setElapsed] = useState<number | null>(null)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')
  const active = useRef<{ stop(): void; cancel(): void } | null>(null)
  const stop = useCallback(() => active.current?.stop(), [])
  useEffect(() => () => active.current?.cancel(), [])

  function edit(value: string) {
    setDraft(value)
    if (!value.trim()) setRecorded(0)
    setError('')
  }

  function start() {
    if (active.current) return
    setError('')
    setElapsed(0)
    let recognition: Recognition | undefined
    let text = ''
    let since: number | null = performance.now()
    let spoken: number | undefined
    let frozen: number | undefined
    let timeout: number | undefined
    // Speech boundaries exclude silence. Engines without them use the recording clock.
    const duration = () => frozen ?? (spoken ?? 0) + (since == null ? 0 : performance.now() - since)
    const timer = window.setInterval(() => setElapsed(duration()), 250)
    const cancel = () => {
      active.current = null
      clearInterval(timer)
      clearTimeout(timeout)
      try { recognition?.abort() } catch { /* already disconnected */ }
    }
    const finish = (message = '') => {
      if (active.current?.cancel !== cancel) return
      const ms = duration()
      cancel()
      if (text.trim() || !Speech) setRecorded((prev) => prev + Math.max(1, ms))
      setElapsed(null)
      setStopping(false)
      setError(message || (Speech && !text.trim() ? '未识别到语音，请重试或手动输入' : ''))
    }
    active.current = {
      cancel,
      stop() {
        if (frozen != null) return
        frozen = duration()
        if (!recognition) return finish()
        // stop() may deliver a final correction before onend.
        setStopping(true)
        timeout = window.setTimeout(finish, 1500)
        try { recognition.stop() } catch { finish() }
      },
    }
    if (!Speech) return // Manual timer for oral review.
    try {
      recognition = new Speech()
      recognition.lang = 'zh-CN'
      recognition.continuous = true
      recognition.interimResults = true
      recognition.onstart = () => { since = performance.now() }
      recognition.onspeechstart = () => {
        spoken ??= 0
        since = performance.now()
      }
      recognition.onspeechend = () => {
        spoken = duration()
        since = null
      }
      recognition.onresult = ({ results }) => {
        if (active.current?.cancel !== cancel) return
        // Results describe the whole session, including replaceable interim words.
        text = Array.from(results, (result) => result[0].transcript).join('')
        setDraft(draft + text)
      }
      recognition.onerror = ({ error }) => finish(
        error === 'not-allowed' || error === 'service-not-allowed'
          ? '麦克风权限未开启，请手动输入'
          : '语音识别暂不可用，请手动输入',
      )
      recognition.onend = () => finish()
      recognition.start()
    } catch {
      finish('语音识别暂不可用，请手动输入')
    }
  }

  const measured = Math.ceil((recorded + (elapsed ?? 0)) / 1000)
  const seconds = measured || (draft.trim() ? speechSeconds(draft) : 0)
  return { draft, edit, start, stop, supported: Boolean(Speech), recording: elapsed != null, stopping, seconds, measured, error }
}
