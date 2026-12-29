import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Camera, ExternalLink, Play } from 'lucide-react'
import { api } from '../../api'
import type { PlaybackMode } from '../../api/types'
import type { Cue, VideoLocator } from '../../api/v3_reader'
import { Button } from '../../components/ui'
import { embedFor } from '../../lib/embed'
import { useAsync } from '../../lib/hooks'
import { useApp } from '../../state/app'
import { selection, type ReaderProps } from '../shared'
import { capture } from './capture'
import { Timeline, timestamp } from './Timeline'

const youtube = 'https://www.youtube-nocookie.com'
const manual = (start_ms: number): VideoLocator => ({ type: 'video', start_ms, clock: 'manual' })
const command = (el: HTMLIFrameElement | null, func: string, ...args: (number | boolean | string)[]) =>
  el?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func, args }), youtube)

export default function VideoReader(props: ReaderProps & { mode: PlaybackMode; supplement: () => void }) {
  const { source, units, mode, select, insert, target, progress } = props
  const { toast } = useApp()
  const embed = useMemo(() => embedFor(source.url), [source.url])
  const yt = embed?.provider === 'youtube'
  const frame = useRef<HTMLIFrameElement>(null)
  const [loaded, setLoaded] = useState(false)
  const [request, setRequest] = useState<VideoLocator>(manual(0))
  const [actual, setActual] = useState<number>()
  const [deviation, setDeviation] = useState<number>()
  const [time, setTime] = useState('')
  const [capturing, setCapturing] = useState(false)
  const [nonce, setNonce] = useState(0)
  const [youtubeStart, setYoutubeStart] = useState<number>()
  const controller = useRef<AbortController | null>(null)
  const [blocked, setBlocked] = useState(false)
  const plan = useAsync(() => api.plan(source.source_id, mode), [mode], mode !== 'full')
  const current = plan.data?.playback_mode === mode ? plan.data : undefined
  const cues = useMemo(() => units.flatMap(u => (u.cues ?? []).map(c => ({ ...c, node_id: u.node_id })))
    .sort((a, b) => a.start_ms - b.start_ms || a.cue_index - b.cue_index), [units])
  const nearest = useCallback((ms: number): Cue | undefined => {
    let prior = cues[0]
    for (const c of cues) {
      if (c.start_ms > ms) break
      prior = c
    }
    return prior
  }, [cues])
  const ms = actual ?? request.start_ms
  const node = nearest(ms)?.node_id ?? units[0].node_id
  const seek = useCallback((loc: VideoLocator) => {
    setRequest(loc)
    if (yt) setYoutubeStart(t => t ?? loc.start_ms / 1000)
    setLoaded(true)
    setActual(undefined)
    setDeviation(undefined)
    setBlocked(false)
    setNonce(n => n + 1)
    if (yt) command(frame.current, 'seekTo', loc.start_ms / 1000, true)
  }, [yt])

  useEffect(() => {
    if (target?.locator.type !== 'video') return
    if (target === source.resume) {
      setRequest(target.locator)
      setActual(undefined)
    } else seek(target.locator)
  }, [target, seek, source.resume])
  useEffect(() => {
    progress({ node_id: node, locator: { type: 'video', start_ms: ms } })
  }, [node, ms, progress])
  useEffect(() => () => controller.current?.abort(), [])

  useEffect(() => {
    if (!yt || !loaded) return
    let issued = performance.now()
    let observed = false
    function receive(e: MessageEvent) {
      if (e.source !== frame.current?.contentWindow || e.origin !== youtube) return
      let msg
      try { msg = typeof e.data === 'string' ? JSON.parse(e.data) : e.data } catch { return }
      if (msg?.event === 'onError') { setBlocked(true); setActual(undefined); return }
      if (msg?.event === 'onReady') {
        command(frame.current, 'seekTo', request.start_ms / 1000, true)
        issued = performance.now()
        return
      }
      const sec = msg?.info?.currentTime
      if (msg?.event !== 'infoDelivery' || !Number.isFinite(sec) || sec < 0 || performance.now() - issued < 300) return
      const position = Math.round(sec * 1000)
      if (!observed) {
        observed = true
        setDeviation(Math.abs(position - request.start_ms))
      }
      setActual(position)
      const skip = current?.skip_ranges.find(r => sec >= r.start_sec && sec < r.end_sec)
      if (skip && mode === 'smart_skip') seek(manual(skip.end_sec * 1000))
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [request, nonce, loaded, yt, current, mode, seek])

  const direct = useMemo(() => {
    if (!source.url || !/^https?:\/\//i.test(source.url)) return
    const url = new URL(source.url)
    url.searchParams.set('t', String(Math.floor(request.start_ms / 1000)))
    return url.href
  }, [request, source.url])
  const point = () => selection(source, node, { type: 'video', start_ms: ms, clock: actual == null ? 'manual' : 'player' })
  const latestPoint = useRef(point)
  latestPoint.current = point
  function attach(file: Blob) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 3 * 1024 ** 2) {
      toast('请选择 3 MiB 以内的 PNG、JPEG 或 WebP 裁图。')
      return
    }
    select([{ ...point(), image: file }])
  }
  async function shot() {
    const part = point()
    const signal = (controller.current = new AbortController()).signal
    try {
      if (!frame.current || blocked) throw Error()
      setCapturing(true)
      const image = await capture(frame.current, signal)
      if (!signal.aborted) select([{ ...latestPoint.current(), image }])
    } catch {
      if (!signal.aborted) select([part], '未获取画面，已保留时间点。可粘贴或上传裁图。')
    } finally { setCapturing(false) }
  }
  const degraded = blocked || actual == null || (deviation ?? 0) > 2000

  return <div className="pane-scroll reader-video" tabIndex={0} onPaste={e => {
    const file = e.clipboardData.files[0]
    if (file) { e.preventDefault(); attach(file) }
  }}>
    <section className="player" aria-label="网课播放器">
      <div className="player-frame">
        {loaded && embed ? <iframe key={yt ? 'youtube' : nonce} ref={frame} title={source.title}
          src={embed.src(yt ? youtubeStart ?? 0 : request.start_ms / 1000, { autoplay: true })}
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin" onError={() => setBlocked(true)}
          onLoad={e => {
            if (!yt) return
            const video = e.currentTarget
            const ping = () => {
              if (!video.isConnected) return
              video.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: 'lumina' }), youtube)
              command(video, 'addEventListener', 'onError')
            }
            ping()
            window.setTimeout(ping, 750)
          }} /> :
          <div className="poster">
            <span className="poster-provider">{embed?.label ?? '链接课程'}{source.part ? ' · P' + source.part : ''}</span>
            <div className="poster-title">{source.title}</div>
            {embed && <button className="poster-play" aria-label="加载官方播放器" onClick={() => seek(request)}><Play size={18} /></button>}
          </div>}
      </div>
    </section>
    <div className="video-position">
      <strong className="mono">{timestamp(ms)}</strong>
      {actual != null ? '实播' : request.clock === 'cue' ? '字幕时间' : '手动时间'}
      <span>目标 {timestamp(request.start_ms)}</span>
      {direct && <a href={direct} target="_blank" rel="noopener noreferrer">原站定位 <ExternalLink size={13} /></a>}
    </div>
    {degraded && <p className="reader-hint">{blocked ? '平台限制了嵌入播放。' : actual == null ? '无法读取实播位置。' : '实播偏差超过 2 秒。'}
      请按字幕或手动确认时间，必要时到原站播放。</p>}
    <form className="reader-tools" onSubmit={e => {
      e.preventDefault()
      if (time !== '') seek(manual(Math.round(+time * 1000)))
    }}>
      <input className="input" aria-label="手动秒数" placeholder="秒数" type="number" value={time} min={0} step={0.001}
        onChange={e => setTime(e.target.value)} />
      <Button variant="soft" type="submit">跳转</Button>
      <Button type="button" variant="ghost" onClick={() => navigator.clipboard ? navigator.clipboard.writeText(timestamp(ms))
        .then(() => toast('已复制时间'), () => toast(timestamp(ms))) : toast(timestamp(ms))}>复制时间</Button>
    </form>
    <div className="reader-tools">
      <Button variant="primary" onClick={() => insert([point()])}>插时间点进笔记</Button>
      <Button icon={<Camera size={15} />} loading={capturing} onClick={shot}>截帧</Button>
      <label className="upload-clip">上传裁图<input type="file" accept="image/png,image/jpeg,image/webp" className="sr-only"
        onChange={e => { const f = e.target.files?.[0]; if (f) attach(f); e.target.value = '' }} /></label>
    </div>
    {plan.error != null && mode !== 'full' && <button onClick={plan.reload}>播放计划加载失败，点此重试</button>}
    {mode === 'smart_skip' && <p className="reader-hint">{yt && actual != null ? '播放时跳过已掌握片段' : '无法读取实播时间，可手动跳过已掌握片段'}</p>}
    {current?.skip_ranges.map(s => <button className="reader-jump" key={s.node_id} onClick={() => seek(manual(s.end_sec * 1000))}>
      跳至 {timestamp(s.end_sec * 1000)} · {s.reason}</button>)}
    {mode === 'digest' && current?.items.map(it => <button key={it.node_id} className="reader-jump"
      onClick={() => it.start_sec != null && seek(manual(it.start_sec * 1000))}>{it.summary}</button>)}
    <Timeline {...props} seek={seek} ms={ms} />
  </div>
}
