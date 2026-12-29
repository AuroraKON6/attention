import { useEffect, useMemo, useRef, useState } from 'react'
import { Pause, Play, SkipBack, SkipForward } from 'lucide-react'
import { studio } from '../../api/v3_studio'
import { Button } from '../../components/ui'
import { RichText } from '../../components/RichText'
import { attachAudio, ensureAudio, parkAudio, seekAudio, setAudioRate, toggleCurrent, useStudioAudio } from '../../state/studioAudio'
import { readAudio, readVideo, type SpeechLine } from './read'

const RATES = [0.8, 1, 1.25, 1.5]

function isAbort(err: unknown) {
  return typeof err === 'object' && !!err && (err as { name?: string }).name === 'AbortError'
}

function useWav(id: string, enabled: boolean) {
  const [url, setUrl] = useState<string | null>(null)
  const [missing, setMissing] = useState(false)
  useEffect(() => {
    if (!enabled) { setUrl(null); setMissing(true); return }
    const ac = new AbortController()
    let dead = false
    let object = ''
    setMissing(false)
    studio.media(id, ac.signal).then((blob) => {
      if (dead) return
      object = URL.createObjectURL(blob)
      setUrl(object)
    }, (err) => { if (!dead && !isAbort(err)) setMissing(true) })
    return () => {
      dead = true
      ac.abort()
      if (object) URL.revokeObjectURL(object)
      setUrl(null)
      setMissing(false)
    }
  }, [id, enabled])
  return { url, missing }
}

function halt(node: HTMLAudioElement | null, talk: { current: number }, timer: { current: number }) {
  if (timer.current) { window.clearTimeout(timer.current); timer.current = 0 }
  if (node && !node.paused) node.pause()
  if (node && !node.isConnected && node.hasAttribute('src')) {
    node.removeAttribute('src')
    try { node.load() } catch { /* 节点已脱离文档 */ }
  }
  talk.current += 1
  window.speechSynthesis?.cancel()
}

function useRelease(
  id: string,
  mediaUrl: string | null,
  el: { current: HTMLAudioElement | null },
  talk: { current: number },
  timer: { current: number },
) {
  const live = useRef<HTMLAudioElement | null>(null)
  useEffect(() => { live.current = el.current })
  useEffect(() => () => halt(live.current, talk, timer), [talk, timer])
  useEffect(() => {
    const node = el.current
    return () => halt(node, talk, timer)
  }, [id, mediaUrl, el, talk, timer])
}

function clock(sec: number) {
  const s = Math.max(0, Math.floor(sec))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function AudioOverview({ id, title, content }: { id: string; title: string; content: unknown }) {
  const audio = useMemo(() => readAudio(content), [content])
  const snap = useStudioAudio()
  const slot = useRef<HTMLDivElement>(null)
  const mine = snap?.id === id ? snap : null
  useEffect(() => {
    const host = slot.current
    let dead = false
    void ensureAudio(id, title, content, false).then(() => { if (!dead && host) attachAudio(host) })
    return () => { dead = true; parkAudio() }
  }, [id, title, content])
  const playing = !!mine?.playing
  const dur = mine?.duration || audio.duration_est_sec || 0
  const time = mine?.time || 0
  const active = !mine ? -1 : audio.has_audio && dur > 0
    ? Math.min(audio.dialogue.length - 1, Math.max(0, Math.floor((time / dur) * audio.dialogue.length)))
    : mine.line
  return (
    <div className="studio-media">
      <p>{audio.summary}</p>
      <div className="studio-player">
        <Button type="button" variant="primary" aria-label={playing ? '暂停' : '播放'} icon={playing ? <Pause size={16} /> : <Play size={16} />} onClick={() => void (mine ? toggleCurrent() : ensureAudio(id, title, content, true))}>
          {playing ? '暂停' : '播放'}
        </Button>
        <input className="studio-range" type="range" aria-label="播放进度" min={0} max={dur || 0} step={0.1} value={Math.min(time, dur || 0)}
          onChange={(e) => seekAudio(Number(e.target.value))} />
        <span>{clock(time)} / {clock(dur)}</span>
        <div className="studio-rates" role="group" aria-label="倍速">
          {RATES.map((r) => (
            <button key={r} type="button" aria-pressed={(mine?.rate ?? 1) === r} onClick={() => setAudioRate(r)}>{r}x</button>
          ))}
        </div>
      </div>
      {!audio.has_audio && <p className="studio-muted">没有音频文件，播放将使用浏览器朗读。</p>}
      <div ref={slot} className="studio-audio-slot" />
      <ol className="studio-script">
        {audio.dialogue.map((row, i) => <Script key={i} row={row} on={i === active} />)}
      </ol>
    </div>
  )
}

function Script({ row, on }: { row: SpeechLine; on: boolean }) {
  return <li className={on ? 'is-on' : ''}><strong>{row.speaker}</strong><span>{row.text}</span></li>
}

function speak(text: string) {
  return new Promise<void>((resolve) => {
    if (!window.speechSynthesis || !text) { resolve(); return }
    const utter = new SpeechSynthesisUtterance(text)
    utter.lang = 'zh-CN'
    utter.onend = () => resolve()
    utter.onerror = () => resolve()
    window.speechSynthesis.speak(utter)
  })
}

export function VideoOverview({ id, content }: { id: string; content: unknown }) {
  const video = useMemo(() => readVideo(content), [content])
  const media = useWav(id, video.has_audio)
  const el = useRef<HTMLAudioElement>(null)
  const talk = useRef(0)
  const timer = useRef(0)
  useRelease(id, media.url, el, talk, timer)
  const [index, setIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const scene = video.scenes[index]
  useEffect(() => {
    const node = el.current
    if (!node || !media.url) return
    const sync = () => {
      const t = node.currentTime
      const hit = video.scenes.findIndex((s) => t >= s.start_sec && t < s.end_sec)
      if (hit >= 0) setIndex(hit)
    }
    node.addEventListener('timeupdate', sync)
    return () => node.removeEventListener('timeupdate', sync)
  }, [media.url, video.scenes])
  useEffect(() => {
    if (!playing || media.url || !scene) return
    const ms = Math.max(700, (scene.end_sec - scene.start_sec) * 1000)
    const token = talk.current
    void speak(scene.narration)
    timer.current = window.setTimeout(() => {
      if (talk.current !== token) return
      setIndex((i) => {
        if (i >= video.scenes.length - 1) { setPlaying(false); return i }
        return i + 1
      })
    }, ms)
    return () => {
      if (timer.current) { window.clearTimeout(timer.current); timer.current = 0 }
      window.speechSynthesis?.cancel()
    }
  }, [playing, index, media.url, scene, video.scenes])
  function go(next: number) {
    const target = video.scenes[next]
    if (!target) return
    setIndex(next)
    if (el.current && media.url) el.current.currentTime = target.start_sec
  }
  async function toggle() {
    const node = el.current
    if (node && media.url) {
      if (node.paused) { try { await node.play() } catch { /* 无用户手势或解码失败时改看分镜 */ } }
      else node.pause()
      setPlaying(node.paused === false)
      return
    }
    setPlaying((v) => !v)
  }
  if (!scene) return <p className="studio-muted">这份视频概览还没有分镜。</p>
  return (
    <div className="studio-media">
      <p>{video.summary}</p>
      <div className={`studio-stage is-video is-${scene.accent}`} data-accent={scene.accent}>
        <p className="studio-kicker">第 {index + 1} / {video.scenes.length} 镜 · {scene.start_sec.toFixed(0)}–{scene.end_sec.toFixed(0)} 秒</p>
        <h3>{scene.title}</h3>
        <ul>{scene.visual_points.map((p) => <li key={p}><RichText text={p} /></li>)}</ul>
        <p className="studio-caption">{scene.narration}</p>
      </div>
      <div className="studio-player">
        <Button type="button" aria-label="上镜" disabled={index === 0} icon={<SkipBack size={15} />} onClick={() => go(index - 1)}>上镜</Button>
        <Button type="button" variant="primary" aria-label={playing ? '暂停' : '播放'} icon={playing ? <Pause size={16} /> : <Play size={16} />} onClick={() => void toggle()}>
          {playing ? '暂停' : '播放'}
        </Button>
        <Button type="button" aria-label="下镜" disabled={index === video.scenes.length - 1} icon={<SkipForward size={15} />} onClick={() => go(index + 1)}>下镜</Button>
        {media.url && <span className="studio-muted">音轨与分镜按时间对齐</span>}
        {!media.url && <span className="studio-muted">无音频，按计时朗读演播</span>}
      </div>
      {media.url && <audio ref={el} src={media.url} preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />}
    </div>
  )
}
