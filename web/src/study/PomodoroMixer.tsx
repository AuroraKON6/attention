import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { BookOpen, CloudRain, Coffee, Flame, Trees, Volume2, X, type LucideIcon } from 'lucide-react'
import { Button } from '../components/ui'
import { useEscape } from '../lib/shortcuts'
import { applyMixer, stopMixer, subscribeNoise, TRACKS, type NoiseState } from './noiseSynth'
import type { MixerTrack, PomodoroMixerPrefs } from './pomodoroPresets'

const ICONS: Record<MixerTrack, LucideIcon> = {
  rain: CloudRain,
  cafe: Coffee,
  fire: Flame,
  pages: BookOpen,
  forest: Trees,
}

interface Props {
  open: boolean
  mixer: PomodoroMixerPrefs
  onChange: (next: PomodoroMixerPrefs) => void
  onClose: () => void
}

/** Five-track offline WebAudio mixer; persists in uiPrefs.pomodoro.mixer and stops on hide/unmount. */
export function PomodoroMixer({ open, mixer, onChange, onClose }: Props) {
  const [noise, setNoise] = useState<NoiseState>({ active: false, tracks: [] })
  const lastOn = useRef<Record<MixerTrack, number>>({ rain: 0.5, cafe: 0.5, fire: 0.5, pages: 0.5, forest: 0.5 })
  useEscape(open, onClose)

  useEffect(() => subscribeNoise(setNoise), [])
  useEffect(() => {
    const onVisibility = () => { if (document.hidden) stopMixer() }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      stopMixer()
    }
  }, [])
  useEffect(() => {
    if (open) applyMixer(mixer)
  }, [open, mixer])

  const setTrack = (id: MixerTrack, raw: number) => {
    const value = Math.max(0, Math.min(1, Number.isFinite(raw) ? raw : 0))
    if (value > 0) lastOn.current[id] = value
    onChange({ ...mixer, [id]: value })
  }
  const setMaster = (raw: number) => {
    onChange({ ...mixer, master: Math.max(0, Math.min(1, Number.isFinite(raw) ? raw : 0)) })
  }

  if (!open || typeof document === 'undefined') return null
  return createPortal(
    <div className="scrim pomo-mixer-scrim" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="dialog is-wide pomo-mixer-dialog" role="dialog" aria-modal="true" aria-label="白噪音混音器">
        <div className="dialog-head">
          <div className="dialog-title">白噪音混音器</div>
          <Button variant="ghost" size="sm" icon={<X size={15} />} aria-label="关闭" onClick={onClose} />
        </div>
        <div className="dialog-body">
    <div className="pomo-mixer" aria-label="Lofi 离线混音" data-noise-active={noise.active ? 'true' : 'false'}
      data-noise-tracks={noise.tracks.join(',')}>
      <p className="pomo-mixer-status" role="status">
        <Volume2 size={15} />
        {noise.active ? `正在合成 · ${noise.tracks.length} 轨纯离线白噪音` : '已静音 · 全部声音由浏览器本地合成'}
      </p>
      <div className="pomo-mixer-tracks">
        {TRACKS.map(track => {
          const Icon = ICONS[track.id]
          const value = mixer[track.id]
          const on = value > 0
          return <div className="pomo-track" key={track.id} data-track={track.id} data-on={on ? 'true' : 'false'}>
            <button type="button" className="pomo-track-toggle" role="switch" aria-checked={on}
              aria-label={`${track.label} 开关`} aria-pressed={on}
              onClick={() => setTrack(track.id, on ? 0 : lastOn.current[track.id] || 0.5)}>
              <Icon size={16} /><span>{track.label}</span>
            </button>
            <input type="range" min={0} max={1} step={0.01} aria-label={`${track.label} 音量`}
              value={value} onChange={event => setTrack(track.id, event.target.valueAsNumber)} />
            <output>{Math.round(value * 100)}%</output>
          </div>
        })}
      </div>
      <label className="pomo-master">
        <span>总音量</span>
        <input type="range" min={0} max={1} step={0.01} aria-label="总音量" value={mixer.master}
          onChange={event => setMaster(event.target.valueAsNumber)} />
        <output>{Math.round(mixer.master * 100)}%</output>
      </label>
      <p className="pomo-mixer-note">零音频文件、零网络请求；切换页面或隐藏窗口时会自动淡出并释放全部音频节点。</p>
    </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
