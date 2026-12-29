import { useEffect } from 'react'
import { Pause, Play } from 'lucide-react'
import { navigate } from '../lib/hooks'
import { useApp } from '../state/app'
import { bindAudioOwner, seekAudio, setAudioRate, stopAudio, toggleCurrent, useStudioAudio } from '../state/studioAudio'

const RATES = [0.8, 1, 1.25, 1.5]

function clock(sec: number) {
  const s = Math.max(0, Math.floor(sec || 0))
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
}

export function MiniAudioBar() {
  const { me } = useApp()
  const snap = useStudioAudio()
  const live = !!snap
  useEffect(() => { bindAudioOwner(me?.user_id ?? '') }, [me?.user_id])
  useEffect(() => {
    if (!live) return
    document.documentElement.classList.add('has-mini-audio')
    return () => document.documentElement.classList.remove('has-mini-audio')
  }, [live])
  if (!snap) return null
  return (
    <section className="mini-audio" aria-label="正在播放">
      <button type="button" className="mini-audio-play" aria-label={snap.playing ? '暂停' : '播放'} onClick={() => void toggleCurrent()}>
        {snap.playing ? <Pause size={16} /> : <Play size={16} />}
      </button>
      <div className="mini-audio-main">
        <strong>{snap.title}</strong>
        <div className="mini-audio-row">
          <input aria-label="播放进度" type="range" min={0} max={snap.duration || 0} step={0.1} value={Math.min(snap.time, snap.duration || 0)}
            onChange={(e) => seekAudio(Number(e.target.value))} />
          <span>{clock(snap.time)} / {clock(snap.duration)}</span>
        </div>
      </div>
      <div className="mini-audio-tools">
        <div className="mini-audio-rates" role="group" aria-label="倍速">
          {RATES.map((item) => (
            <button key={item} type="button" aria-pressed={snap.rate === item} onClick={() => setAudioRate(item)}>{item}x</button>
          ))}
        </div>
        <button type="button" onClick={() => {
          const cur = new URLSearchParams((window.location.hash.split('?')[1] ?? '').split('#')[0])
          navigate('studio', { doc: cur.get('doc'), source: cur.get('source'), artifact: snap.id })
          window.dispatchEvent(new Event('studio-artifact'))
        }}>打开文稿</button>
        <button type="button" aria-label="停止并关闭" onClick={() => stopAudio()}>×</button>
      </div>
    </section>
  )
}
