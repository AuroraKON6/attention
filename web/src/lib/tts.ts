import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../api/http'
import { ai } from '../api/v3_ai'

type Playback = { player?: HTMLAudioElement; url?: string; utterance?: SpeechSynthesisUtterance }

/** A view owns its own playback. Stale requests cannot restart speech after a stop or a route change. */
export function useReadAloud(text: string, notify: (message: string) => void, cloudEnabled?: boolean) {
  const current = useRef<Playback | null>(null)
  const [active, setActive] = useState(false)
  const stop = useCallback(() => {
    const run = current.current
    if (!run) return
    current.current = null
    if (run.player) {
      run.player.onended = run.player.onerror = null
      run.player.pause()
      run.player.removeAttribute('src')
      run.player.load()
    }
    if (run.url) URL.revokeObjectURL(run.url)
    if (run.utterance) {
      run.utterance.onend = run.utterance.onerror = null
      window.speechSynthesis.cancel()
    }
    setActive(false)
  }, [])
  useEffect(() => stop, [text, stop])

  async function toggle() {
    if (current.current) return stop()
    const content = text.trim()
    if (!content) return
    const run: Playback = {}
    current.current = run
    setActive(true)
    function fail(message = '朗读失败，请稍后重试。') {
      if (current.current !== run) return
      stop()
      notify(message)
    }
    try {
      // Avoid truncating a long tutor response or silently charging for multiple requests.
      if (Array.from(content).length <= 1500 && (cloudEnabled ?? (await ai.capabilities()).tts_enabled)) {
        if (current.current !== run) return
        try {
          const blob = await ai.speech(content)
          if (current.current !== run) return
          run.url = URL.createObjectURL(blob)
          const player = run.player = new Audio(run.url)
          player.onended = stop
          player.onerror = () => fail()
          await player.play()
          return
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 503 && error.code === 'tts_unconfigured')) throw error
        }
      }
      if (current.current !== run) return
      if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return fail('当前浏览器不支持朗读。')
      const utterance = run.utterance = new SpeechSynthesisUtterance(content)
      utterance.lang = 'zh-CN'
      utterance.onend = stop
      utterance.onerror = () => fail('浏览器朗读失败，请检查系统语音设置。')
      window.speechSynthesis.speak(utterance)
    } catch (error) {
      fail(error instanceof ApiError && error.isQuota ? '今日 AI 次数已用完。' : undefined)
    }
  }

  return { active, toggle, label: active ? '停止朗读' : '朗读回答' }
}
