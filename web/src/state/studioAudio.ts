import { useSyncExternalStore } from 'react'
import { notifyAudioActive } from './audioActive'
import { onUserSwitch } from './userSwitch'

export type AudioLine = { speaker: string; text: string }
export type AudioSnap = {
  id: string; title: string; playing: boolean; time: number; duration: number; rate: number; line: number; lines: AudioLine[]
}
type Track = { id: string; title: string; hasAudio: boolean; lines: AudioLine[]; durationEst: number }

let owner = '', blobUrl = '', rate = 1, time = 0, line = -1, gen = 0, speakGen = 0
let track: Track | null = null, snap: AudioSnap | null = null, node: HTMLAudioElement | null = null
let park: HTMLDivElement | null = null, ctrl: AbortController | null = null, detail: AbortController | null = null, playing = false
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((fn) => fn())

function publish() {
  if (!track) { snap = null; emit(); return }
  notifyAudioActive()
  const duration = node && blobUrl && Number.isFinite(node.duration) && node.duration > 0 ? node.duration : track.durationEst || 0
  snap = { id: track.id, title: track.title, playing, time, duration, rate, line, lines: track.lines }
  emit()
}

export function useStudioAudio() {
  return useSyncExternalStore((fn) => (listeners.add(fn), () => listeners.delete(fn)), () => snap, () => snap)
}

function audioEl() {
  if (node) return node
  node = document.createElement('audio')
  node.preload = 'auto'
  node.addEventListener('timeupdate', () => { time = node?.currentTime || 0; publish() })
  node.addEventListener('loadedmetadata', () => publish())
  node.addEventListener('play', () => { playing = true; publish() })
  node.addEventListener('pause', () => { playing = false; publish() })
  node.addEventListener('ended', () => { playing = false; line = -1; publish() })
  return node
}

function parking() {
  if (!park) { park = document.createElement('div'); park.className = 'audio-park'; document.body.appendChild(park) }
  return park
}
export function attachAudio(host: HTMLElement) { if (node && node.parentElement !== host) host.appendChild(node) }
export function parkAudio() { if (node) parking().appendChild(node) }

function session(clear = false) {
  if (!('mediaSession' in navigator)) return
  try {
    navigator.mediaSession.metadata = clear || !track ? null : new MediaMetadata({ title: track.title })
    navigator.mediaSession.setActionHandler('play', clear ? null : () => { void resume() })
    navigator.mediaSession.setActionHandler('pause', clear ? null : () => pause())
  } catch { /* 媒体键不可用 */ }
}

const stopSpeech = () => { speakGen += 1; window.speechSynthesis?.cancel() }

function dropBlob() {
  ctrl?.abort(); ctrl = null
  if (node) { node.pause(); node.removeAttribute('src'); try { node.load() } catch { /* 节点正在移动 */ } }
  if (blobUrl) URL.revokeObjectURL(blobUrl)
  blobUrl = ''
}

export function stopAudio() {
  gen += 1
  detail?.abort(); detail = null
  stopSpeech(); dropBlob()
  playing = false; time = 0; line = -1; track = null
  node?.remove(); node = null; park?.remove(); park = null
  session(true); publish()
}
export const stopIfAudio = (id: string) => { if (track?.id === id) stopAudio() }

export function bindAudioOwner(id: string) {
  const next = id.trim()
  if (!next || next === owner) return
  const prev = owner
  owner = next
  if (prev) stopAudio()
}
onUserSwitch((id) => {
  owner = id.trim()
  stopAudio()
})

function readTrack(id: string, title: string, content: unknown): Track {
  const c = content && typeof content === 'object' ? content as Record<string, unknown> : {}
  const lines = (Array.isArray(c.dialogue) ? c.dialogue : []).map((row) => {
    const rec = row && typeof row === 'object' ? row as Record<string, unknown> : {}
    return { speaker: typeof rec.speaker === 'string' && rec.speaker ? rec.speaker : '讲述', text: typeof rec.text === 'string' ? rec.text : '' }
  }).filter((row) => row.text)
  return { id, title, hasAudio: c.has_audio === true, lines, durationEst: typeof c.duration_est_sec === 'number' ? c.duration_est_sec : 0 }
}

function speak(text: string) {
  return new Promise<void>((resolve) => {
    if (!window.speechSynthesis || !text) { resolve(); return }
    const utter = new SpeechSynthesisUtterance(text)
    utter.lang = 'zh-CN'; utter.rate = rate; utter.onend = () => resolve(); utter.onerror = () => resolve()
    window.speechSynthesis.speak(utter)
  })
}

function speakAll(token: number) {
  stopSpeech()
  const mine = speakGen
  playing = true
  const lines = track?.lines ?? []
  void (async () => {
    for (let i = 0; i < lines.length; i++) {
      if (mine !== speakGen || token !== gen) return
      line = i
      time = lines.length ? (i / lines.length) * (track?.durationEst || lines.length * 4) : 0
      publish()
      await speak(lines[i].text)
    }
    if (mine !== speakGen || token !== gen) return
    playing = false; line = -1; time = track?.durationEst || time; publish()
  })()
}

async function load(next: Track, autoplay: boolean) {
  const token = ++gen
  stopSpeech(); dropBlob()
  playing = false; time = 0; line = -1; track = next
  publish(); session()
  if (!next.hasAudio) { if (autoplay) speakAll(token); return }
  ctrl = new AbortController()
  const signal = ctrl.signal
  try {
    const { studio } = await import('../api/v3_studio')
    if (token !== gen || signal.aborted) return
    const blob = await studio.media(next.id, signal)
    if (token !== gen || signal.aborted) return
    blobUrl = URL.createObjectURL(blob)
    const el = audioEl()
    el.playbackRate = rate; el.src = blobUrl; parkAudio()
    if (autoplay) await el.play()
    else publish()
  } catch { if (token === gen && !signal.aborted) { playing = false; publish() } }
}

export function ensureAudio(id: string, title: string, content: unknown, autoplay: boolean) {
  if (track?.id === id && (blobUrl || !track.hasAudio)) return autoplay ? resume() : (publish(), Promise.resolve())
  return load(readTrack(id, title, content), autoplay)
}

export async function toggleArtifact(id: string, title: string) {
  if (track?.id === id && playing) { pause(); return }
  if (track?.id === id && (blobUrl || !track.hasAudio)) { await resume(); return }
  detail?.abort()
  const token = gen
  const ac = new AbortController()
  detail = ac
  try {
    const { studio } = await import('../api/v3_studio')
    if (token !== gen || ac.signal.aborted) return
    const art = await studio.artifact(id, ac.signal)
    if (token !== gen || ac.signal.aborted || detail !== ac) return
    await load(readTrack(id, art.title || title, art.content), true)
  } catch (err) {
    if (ac.signal.aborted || (err instanceof Error && err.name === 'AbortError')) return
    throw err
  } finally {
    if (detail === ac) detail = null
  }
}

export function toggleCurrent() {
  if (!track) return Promise.resolve()
  if (playing) { pause(); return Promise.resolve() }
  return resume()
}

function pause() { stopSpeech(); node?.pause(); playing = false; publish() }

async function resume() {
  if (!track) return
  if (track.hasAudio && node && blobUrl) {
    node.playbackRate = rate
    try { await node.play() } catch { /* 无手势 */ }
    return
  }
  if (!track.hasAudio) speakAll(gen)
}

export function seekAudio(sec: number) { time = sec; if (node && blobUrl) node.currentTime = sec; publish() }
export function setAudioRate(next: number) { rate = next; if (node) node.playbackRate = next; publish() }
