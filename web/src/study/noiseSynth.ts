import { audioContext } from './pomodoroAudio'
import { TRACK_IDS, type MixerTrack, type PomodoroMixerPrefs } from './pomodoroPresets'

export interface TrackMeta {
  id: MixerTrack
  label: string
}

export const TRACKS: TrackMeta[] = [
  { id: 'rain', label: '雨声' },
  { id: 'cafe', label: '咖啡馆' },
  { id: 'fire', label: '壁炉' },
  { id: 'pages', label: '翻书' },
  { id: 'forest', label: '森林' },
]

export interface NoiseState {
  active: boolean
  tracks: MixerTrack[]
}

type Listener = (state: NoiseState) => void

interface TrackNodes {
  userGain: GainNode
  nodes: AudioNode[]
  sources: AudioScheduledSourceNode[]
}

let master: GainNode | undefined
let limiter: DynamicsCompressorNode | undefined
let activeContext: AudioContext | undefined
let buffers: Partial<Record<'white' | 'pink' | 'brown', AudioBuffer>> = {}
const tracks = new Map<MixerTrack, TrackNodes>()
const listeners = new Set<Listener>()
let seed = 0x2f6e2b1

function random() {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return (seed / 0xffffffff) * 2 - 1
}

function clampUnit(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0
}

function state(): NoiseState {
  return { active: tracks.size > 0 && Boolean(master), tracks: TRACK_IDS.filter(id => tracks.has(id)) }
}

function emit(): void {
  const current = state()
  for (const listener of listeners) listener(current)
}

export function subscribeNoise(listener: Listener): () => void {
  listeners.add(listener)
  listener(state())
  return () => { listeners.delete(listener) }
}

function noiseBuffer(ctx: AudioContext, kind: 'white' | 'pink' | 'brown'): AudioBuffer {
  const cached = buffers[kind]
  if (cached) return cached
  const length = Math.floor(ctx.sampleRate * 2)
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate)
  const data = buffer.getChannelData(0)
  if (kind === 'white') {
    for (let i = 0; i < length; i++) data[i] = random() * 0.55
  } else if (kind === 'pink') {
    let b0 = 0, b1 = 0, b2 = 0
    for (let i = 0; i < length; i++) {
      const white = random()
      b0 = 0.99765 * b0 + white * 0.099046
      b1 = 0.963 * b1 + white * 0.2965164
      b2 = 0.57 * b2 + white * 1.0526913
      data[i] = (b0 + b1 + b2 + white * 0.1848) * 0.18
    }
  } else {
    let last = 0
    for (let i = 0; i < length; i++) {
      last = (last + 0.02 * random()) / 1.02
      data[i] = Math.max(-1, Math.min(1, last * 3.2))
    }
  }
  buffers[kind] = buffer
  return buffer
}

function buildTrack(ctx: AudioContext, id: MixerTrack, userGain: GainNode):
  { nodes: AudioNode[]; sources: AudioScheduledSourceNode[] } {
  const nodes: AudioNode[] = [userGain]
  const sources: AudioScheduledSourceNode[] = []

  const addNoise = (kind: 'white' | 'pink' | 'brown',
    filters: { type: BiquadFilterType; freq: number; q?: number }[],
    base: number, mod?: { freq: number; depth: number }) => {
    const source = ctx.createBufferSource()
    source.buffer = noiseBuffer(ctx, kind)
    source.loop = true
    source.start()
    nodes.push(source)
    sources.push(source)
    let previous: AudioNode = source
    for (const spec of filters) {
      const filter = ctx.createBiquadFilter()
      filter.type = spec.type
      filter.frequency.value = spec.freq
      if (spec.q != null) filter.Q.value = spec.q
      previous.connect(filter)
      nodes.push(filter)
      previous = filter
    }
    const gain = ctx.createGain()
    gain.gain.value = base
    previous.connect(gain)
    gain.connect(userGain)
    nodes.push(gain)
    if (mod) {
      const lfo = ctx.createOscillator()
      lfo.frequency.value = mod.freq
      const depth = ctx.createGain()
      depth.gain.value = mod.depth
      lfo.connect(depth).connect(gain.gain)
      lfo.start()
      nodes.push(lfo, depth)
      sources.push(lfo)
    }
  }

  const addTone = (freq: number, base: number, mod: { freq: number; depth: number }) => {
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = freq
    const gain = ctx.createGain()
    gain.gain.value = base
    osc.connect(gain).connect(userGain)
    osc.start()
    nodes.push(osc, gain)
    sources.push(osc)
    const lfo = ctx.createOscillator()
    lfo.frequency.value = mod.freq
    const depth = ctx.createGain()
    depth.gain.value = mod.depth
    lfo.connect(depth).connect(gain.gain)
    lfo.start()
    nodes.push(lfo, depth)
    sources.push(lfo)
  }

  switch (id) {
    case 'rain':
      addNoise('white', [{ type: 'highpass', freq: 600 }, { type: 'bandpass', freq: 1700, q: 0.6 }],
        0.16, { freq: 0.17, depth: 0.035 })
      addNoise('pink', [{ type: 'lowpass', freq: 4200 }], 0.10, { freq: 0.11, depth: 0.02 })
      break
    case 'cafe':
      addNoise('pink', [{ type: 'lowpass', freq: 1100 }, { type: 'bandpass', freq: 520, q: 0.8 }],
        0.22, { freq: 0.08, depth: 0.04 })
      addTone(96, 0.018, { freq: 0.05, depth: 0.008 })
      break
    case 'fire':
      addNoise('brown', [{ type: 'lowpass', freq: 700 }], 0.28, { freq: 0.7, depth: 0.09 })
      addNoise('white', [{ type: 'bandpass', freq: 1900, q: 1.1 }], 0.025, { freq: 1.9, depth: 0.02 })
      break
    case 'pages':
      addNoise('pink', [{ type: 'bandpass', freq: 2600, q: 1.4 }], 0.06, { freq: 0.13, depth: 0.05 })
      addNoise('white', [{ type: 'bandpass', freq: 3900, q: 1.8 }], 0.03, { freq: 0.21, depth: 0.025 })
      break
    case 'forest':
      addNoise('pink', [{ type: 'bandpass', freq: 1250, q: 0.9 }], 0.12, { freq: 0.09, depth: 0.04 })
      addTone(2400, 0.006, { freq: 0.23, depth: 0.006 })
      addTone(3150, 0.004, { freq: 0.17, depth: 0.004 })
      break
  }
  return { nodes, sources }
}

function ensureMaster(ctx: AudioContext): GainNode {
  if (!master || !limiter) {
    limiter = ctx.createDynamicsCompressor()
    limiter.threshold.value = -10
    limiter.knee.value = 12
    limiter.ratio.value = 12
    limiter.attack.value = 0.003
    limiter.release.value = 0.25
    master = ctx.createGain()
    master.gain.value = 0
    master.connect(limiter).connect(ctx.destination)
  }
  return master
}

function disposeTrack(ctx: AudioContext, node: TrackNodes, immediate = false): void {
  const now = ctx.currentTime
  try {
    node.userGain.gain.cancelScheduledValues(now)
    node.userGain.gain.setTargetAtTime(0, now, 0.025)
  } catch { /* already disposed */ }
  for (const source of node.sources) {
    try { source.stop(now + (immediate ? 0.04 : 0)) } catch { /* already stopped */ }
  }
  const drop = () => { for (const item of node.nodes) { try { item.disconnect() } catch { /* detached */ } } }
  if (immediate) drop()
  else if (typeof setTimeout === 'function') setTimeout(drop, 90)
  else drop()
}

export function applyMixer(mix: PomodoroMixerPrefs): void {
  const desired = TRACK_IDS.filter(id => clampUnit(mix[id]) > 0.0001)
  if (!desired.length) {
    stopMixer()
    return
  }
  const ctx = audioContext()
  if (!ctx) return
  activeContext = ctx
  const out = ensureMaster(ctx)
  const now = ctx.currentTime
  try {
    out.gain.cancelScheduledValues(now)
    out.gain.setTargetAtTime(clampUnit(mix.master), now, 0.04)
  } catch { out.gain.value = clampUnit(mix.master) }
  for (const [id, node] of [...tracks.entries()]) {
    if (!desired.includes(id)) {
      tracks.delete(id)
      disposeTrack(ctx, node)
    }
  }
  for (const id of desired) {
    const volume = clampUnit(mix[id])
    const existing = tracks.get(id)
    if (existing) {
      try {
        existing.userGain.gain.cancelScheduledValues(now)
        existing.userGain.gain.setTargetAtTime(volume, now, 0.04)
      } catch { existing.userGain.gain.value = volume }
      continue
    }
    const userGain = ctx.createGain()
    userGain.gain.value = 0
    userGain.connect(out)
    const built = buildTrack(ctx, id, userGain)
    tracks.set(id, { userGain, ...built })
    try { userGain.gain.setTargetAtTime(volume, ctx.currentTime, 0.04) } catch { userGain.gain.value = volume }
  }
  emit()
}

/** Fade out and release every node. The shared AudioContext stays alive for timer chimes. */
export function stopMixer(): void {
  const ctx = activeContext
  const nodes: AudioNode[] = []
  const now = ctx?.currentTime ?? 0
  if (master) {
    try {
      master.gain.cancelScheduledValues(now)
      master.gain.setTargetAtTime(0, now, 0.025)
    } catch { /* ignored */ }
    nodes.push(master)
  }
  if (limiter) nodes.push(limiter)
  for (const node of tracks.values()) {
    try {
      node.userGain.gain.cancelScheduledValues(now)
      node.userGain.gain.setTargetAtTime(0, now, 0.025)
    } catch { /* ignored */ }
    for (const source of node.sources) {
      try { source.stop(now + 0.06) } catch { /* already stopped */ }
    }
    nodes.push(...node.nodes)
  }
  tracks.clear()
  master = undefined
  limiter = undefined
  const drop = () => { for (const item of nodes) { try { item.disconnect() } catch { /* detached */ } } }
  if (ctx && ctx.state === 'running' && typeof setTimeout === 'function') setTimeout(drop, 90)
  else drop()
  emit()
}
