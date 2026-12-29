import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { ArrowLeft, Mic } from 'lucide-react'
import '../styles/voice-pill.css'

export type VoicePillStopReason = 'tap' | 'release' | 'cancel' | 'key' | 'escape' | 'blur'

export interface VoicePillProps {
  /** Controlled recording state; false collapses the capsule and releases audio + RAF. */
  recording: boolean
  onStart: () => void
  onStop: (event: { reason: VoicePillStopReason }) => void
  stopping?: boolean
  /** Real microphone spectrum when available, simulated envelope otherwise. */
  reactive?: 'mic' | 'simulated'
  showTime?: boolean
  slideToCancel?: boolean
  mode?: 'auto' | 'hold' | 'tap'
  label?: string
  disabled?: boolean
  className?: string
}

type WaveBytes = Parameters<AnalyserNode['getByteTimeDomainData']>[0]

interface Capture {
  startedAt: number
  raf: number
  lastTick: number
  phase: number
  level: number
  samples: number[]
  released: boolean
  analyser: AnalyserNode | null
  bytes: WaveBytes | null
  source: MediaStreamAudioSourceNode | null
  stream: MediaStream | null
  audio: AudioContext | null
}

interface PressState {
  pointerId: number
  startX: number
  pressedAt: number
  wasRecording: boolean
  held: boolean
}

const BARS = 28
const HOLD_MS = 280
const CANCEL_DISTANCE = 64

const formatDuration = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.max(0, seconds % 60)).padStart(2, '0')}`

function stopStream(stream: MediaStream | null) {
  if (!stream) return
  try {
    stream.getTracks().forEach((track) => track.stop())
  } catch {
    /* stream already ended */
  }
}

function closeAudio(audio: AudioContext | null) {
  if (!audio || audio.state === 'closed') return
  try {
    const pending = audio.close?.()
    if (pending && typeof pending.catch === 'function') void pending.catch(() => {})
  } catch {
    /* context already closed */
  }
}

function teardown(capture: Capture) {
  if (capture.released) return
  capture.released = true
  cancelAnimationFrame(capture.raf)
  capture.raf = 0
  try { capture.source?.disconnect() } catch { /* detached */ }
  try { capture.analyser?.disconnect() } catch { /* detached */ }
  stopStream(capture.stream)
  const audio = capture.audio
  capture.audio = null
  capture.stream = null
  capture.source = null
  capture.analyser = null
  closeAudio(audio)
}

async function openMicrophone(capture: Capture, stillCurrent: () => boolean) {
  let stream: MediaStream | null = null
  let audio: AudioContext | null = null
  let source: MediaStreamAudioSourceNode | null = null
  let analyser: AnalyserNode | null = null
  const discard = () => {
    try { source?.disconnect() } catch { /* detached */ }
    try { analyser?.disconnect() } catch { /* detached */ }
    stopStream(stream)
    stream = null
    closeAudio(audio)
    audio = null
    source = null
    analyser = null
  }
  try {
    const devices = navigator.mediaDevices
    if (!devices || typeof devices.getUserMedia !== 'function') return
    stream = await devices.getUserMedia({ audio: true })
    if (capture.released || !stillCurrent()) {
      discard()
      return
    }
    const Ctor = window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) {
      discard()
      return
    }
    audio = new Ctor()
    await audio.resume?.()
    if (capture.released || !stillCurrent()) {
      discard()
      return
    }
    source = audio.createMediaStreamSource(stream)
    analyser = audio.createAnalyser()
    analyser.fftSize = 256
    analyser.smoothingTimeConstant = 0.72
    source.connect(analyser)
    if (capture.released || !stillCurrent()) {
      discard()
      return
    }
    capture.stream = stream
    capture.audio = audio
    capture.source = source
    capture.analyser = analyser
    capture.bytes = new Uint8Array(analyser.fftSize) as WaveBytes
    stream = null
    audio = null
    source = null
    analyser = null
  } catch {
    // Missing permission or broken audio graph: keep the simulated envelope and release everything.
    discard()
  }
}

function drawSpectrum(canvas: HTMLCanvasElement | null, samples: number[]) {
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const cssWidth = canvas.clientWidth || 72
  const cssHeight = canvas.clientHeight || 26
  const pixelWidth = Math.max(1, Math.round(cssWidth * dpr))
  const pixelHeight = Math.max(1, Math.round(cssHeight * dpr))
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth
    canvas.height = pixelHeight
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssWidth, cssHeight)
  const stroke = getComputedStyle(canvas).color || '#f3a583'
  const slot = cssWidth / BARS
  const barWidth = Math.max(1.5, slot * 0.5)
  const middle = cssHeight / 2
  const usable = cssHeight - 2
  ctx.fillStyle = stroke
  for (let index = 0; index < BARS; index += 1) {
    const amplitude = samples[index] ?? 0
    const age = index / (BARS - 1)
    const edge = index === BARS - 1 ? 0.84 : 1
    const height = Math.max(2.2, Math.min(usable, usable * Math.min(1, amplitude * 1.35) * (0.84 + 0.16 * age) * edge))
    const left = index * slot + (slot - barWidth) / 2
    ctx.globalAlpha = 0.62 + 0.38 * age
    const corner = Math.min(barWidth / 2, height / 2)
    ctx.beginPath()
    if (typeof ctx.roundRect === 'function') ctx.roundRect(left, middle - height / 2, barWidth, height, corner)
    else ctx.rect(left, middle - height / 2, barWidth, height)
    ctx.fill()
  }
  ctx.globalAlpha = 1
}

/** Latch or hold to dictate, with a scrolling waveform and slide-to-cancel. */
export function VoicePill({
  recording,
  onStart,
  onStop,
  stopping = false,
  reactive = 'mic',
  showTime = true,
  slideToCancel = true,
  mode = 'auto',
  label = '口述',
  disabled = false,
  className,
}: VoicePillProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const captureRef = useRef<Capture | null>(null)
  const recordingRef = useRef(recording)
  recordingRef.current = recording
  const stoppedRef = useRef(false)
  const armedRef = useRef(false)
  const pressRef = useRef<PressState | null>(null)
  const handlers = useRef({ onStart, onStop, disabled, stopping })
  handlers.current = { onStart, onStop, disabled, stopping }

  const [seconds, setSeconds] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [armed, setArmed] = useState(false)

  const clearPress = useCallback(() => {
    pressRef.current = null
    armedRef.current = false
    setDragging(false)
    setArmed(false)
    rootRef.current?.style.setProperty('--voice-drag', '0px')
  }, [])

  const finish = useCallback((reason: VoicePillStopReason) => {
    if (!recordingRef.current || stoppedRef.current) return
    stoppedRef.current = true
    clearPress()
    if (captureRef.current) teardown(captureRef.current)
    handlers.current.onStop({ reason })
  }, [clearPress])

  useEffect(() => {
    if (!recording) {
      stoppedRef.current = false
      if (captureRef.current) {
        teardown(captureRef.current)
        captureRef.current = null
      }
      setSeconds(0)
      clearPress()
      return undefined
    }
    stoppedRef.current = false
    const capture: Capture = {
      startedAt: performance.now(),
      raf: 0,
      lastTick: 0,
      phase: Math.random() * 12,
      level: 0,
      samples: Array.from({ length: BARS }, () => 0),
      released: false,
      analyser: null,
      bytes: null,
      source: null,
      stream: null,
      audio: null,
    }
    captureRef.current = capture
    setSeconds(0)
    if (reactive === 'mic') void openMicrophone(capture, () => captureRef.current === capture)

    const tick = (now: number) => {
      if (capture.released) return
      const delta = capture.lastTick ? Math.min((now - capture.lastTick) / 1000, 0.05) : 0.016
      capture.lastTick = now
      const elapsed = Math.max(0, (now - capture.startedAt) / 1000)
      const whole = Math.floor(elapsed)
      setSeconds((previous) => (previous === whole ? previous : whole))

      let target: number
      if (capture.analyser && capture.bytes) {
        capture.analyser.getByteTimeDomainData(capture.bytes)
        let energy = 0
        for (let i = 0; i < capture.bytes.length; i += 1) {
          const value = (capture.bytes[i] - 128) / 128
          energy += value * value
        }
        target = Math.min(1, Math.sqrt(energy / capture.bytes.length) * 3.4)
        if (target < 0.06) target = 0.1 + 0.08 * Math.abs(Math.sin(now / 140))
      } else {
        capture.phase += delta
        const t = capture.phase
        const syllable = Math.pow(Math.abs(Math.sin(t * 5.2)), 0.55)
        const grain = 0.34 + 0.66 * Math.abs(Math.sin(t * 11.3 + 0.6))
        target = Math.max(0.08, Math.min(0.95, 0.08 + 0.82 * syllable * grain + (Math.random() - 0.5) * 0.18))
      }
      const response = target > capture.level ? 19 : 7.5
      capture.level += (target - capture.level) * (1 - Math.exp(-response * delta))
      capture.samples.push(capture.level)
      if (capture.samples.length > BARS) capture.samples.shift()
      drawSpectrum(canvasRef.current, capture.samples)
      capture.raf = requestAnimationFrame(tick)
    }
    capture.raf = requestAnimationFrame(tick)

    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat) return
      event.preventDefault()
      event.stopPropagation()
      finish('escape')
    }
    const onBlur = () => finish('blur')
    const onVisibility = () => {
      if (document.hidden) finish('blur')
    }
    window.addEventListener('keydown', onEscape, true)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('keydown', onEscape, true)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibility)
      if (captureRef.current === capture) captureRef.current = null
      teardown(capture)
    }
  }, [recording, reactive, clearPress, finish])

  const startFromIdle = () => {
    if (handlers.current.disabled || handlers.current.stopping || recordingRef.current) return
    stoppedRef.current = false
    handlers.current.onStart()
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (handlers.current.disabled || handlers.current.stopping || event.button !== 0 || pressRef.current) return
    const wasRecording = recordingRef.current
    event.preventDefault()
    pressRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      pressedAt: performance.now(),
      wasRecording,
      held: false,
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* synthetic pointer */
    }
    rootRef.current?.style.setProperty('--voice-drag', '0px')
    armedRef.current = false
    setArmed(false)
    setDragging(true)
    if (!wasRecording) {
      stoppedRef.current = false
      handlers.current.onStart()
    }
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current
    if (!press || press.pointerId !== event.pointerId) return
    if (performance.now() - press.pressedAt >= HOLD_MS) press.held = true
    if (!slideToCancel || !recordingRef.current) return
    const dx = event.clientX - press.startX
    const shift = Math.max(-CANCEL_DISTANCE, Math.min(0, dx))
    rootRef.current?.style.setProperty('--voice-drag', `${(shift * 0.5).toFixed(1)}px`)
    const next = dx <= -CANCEL_DISTANCE
    if (next !== armedRef.current) {
      armedRef.current = next
      setArmed(next)
    }
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current
    if (!press || press.pointerId !== event.pointerId) return
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      /* already released */
    }
    const dx = event.clientX - press.startX
    const held = mode === 'hold' || press.held || performance.now() - press.pressedAt >= HOLD_MS
    const canceled = slideToCancel && dx <= -CANCEL_DISTANCE
    clearPress()
    if (!recordingRef.current) return
    if (canceled) return finish('cancel')
    if (press.wasRecording) return finish(mode === 'auto' && !held ? 'tap' : held ? 'release' : 'tap')
    if (held) return finish('release')
    return undefined
  }

  const onPointerCancel = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current
    if (!press || press.pointerId !== event.pointerId) return
    clearPress()
    if (recordingRef.current) finish('cancel')
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== ' ' && event.key !== 'Enter') return
    event.preventDefault()
    if (event.repeat || handlers.current.disabled || handlers.current.stopping) return
    if (recordingRef.current) finish('key')
    else startFromIdle()
  }

  return (
    <div
      ref={rootRef}
      className={['voice-pill', className].filter(Boolean).join(' ')}
      data-recording={recording}
      data-armed={armed}
      data-dragging={dragging}
      data-stopping={stopping}
    >
      <div className="voice-pill__capsule" aria-hidden={!recording}>
        <span className="voice-pill__cancel">
          <ArrowLeft size={13} strokeWidth={2} aria-hidden="true" />
          <span>{armed ? '松开取消' : '左滑取消'}</span>
        </span>
        <canvas ref={canvasRef} className="voice-pill__wave" aria-hidden="true" />
        {showTime && <span className="voice-pill__time" aria-label="录音时长">{formatDuration(seconds)}</span>}
      </div>
      <button
        type="button"
        className="voice-pill__button"
        aria-label={recording ? '停止口述' : label}
        aria-pressed={recording}
        disabled={disabled || stopping}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onKeyDown={onKeyDown}
      >
        <Mic size={17} strokeWidth={1.9} aria-hidden="true" />
      </button>
    </div>
  )
}

export default VoicePill
