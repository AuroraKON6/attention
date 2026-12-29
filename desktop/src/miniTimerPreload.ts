import { contextBridge, ipcRenderer } from 'electron'

// Sandboxed Electron preloads cannot require relative modules: keep this file fully self-contained.
export interface MiniTimerSnapshot {
  phase: 'ready' | 'focus' | 'paused' | 'break' | 'breakPaused' | 'done' | 'remote'
  remainingSec: number
  endAt: number | null
  running: boolean
  label: string
  theme: 'light' | 'dark'
}

export type MiniTimerSmallAction = 'toggle' | 'reset' | 'focusMain' | 'close'

const CHANNELS = {
  snapshot: 'mini-timer:snapshot',
  smallControl: 'mini-timer:control',
  smallReady: 'mini-timer:ready',
} as const
const SMALL_ACTIONS: readonly string[] = ['toggle', 'reset', 'focusMain', 'close']
const PHASES: readonly string[] = ['ready', 'focus', 'paused', 'break', 'breakPaused', 'done', 'remote']
const SNAPSHOT_KEYS = ['phase', 'remainingSec', 'endAt', 'running', 'label', 'theme']
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

function validateSnapshot(value: unknown): MiniTimerSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('迷你番茄钟快照无效')
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== SNAPSHOT_KEYS.length ||
      SNAPSHOT_KEYS.some(key => !Object.prototype.hasOwnProperty.call(record, key))) {
    throw Error('迷你番茄钟快照字段无效')
  }
  const { phase, remainingSec, endAt, running, label, theme } = record
  if (typeof phase !== 'string' || !PHASES.includes(phase)) throw Error('迷你番茄钟阶段无效')
  if (typeof remainingSec !== 'number' || !Number.isInteger(remainingSec) ||
      remainingSec < 0 || remainingSec > 86400) throw Error('迷你番茄钟剩余时间无效')
  if (typeof running !== 'boolean') throw Error('迷你番茄钟运行标志无效')
  const active = phase === 'focus' || phase === 'break'
  if (active) {
    if (!running || typeof endAt !== 'number' || !Number.isFinite(endAt) || endAt <= 0) {
      throw Error('迷你番茄钟结束时间无效')
    }
  } else if (running || endAt !== null) {
    throw Error('迷你番茄钟非运行状态无效')
  }
  if (typeof label !== 'string') throw Error('迷你番茄钟标签无效')
  const points = Array.from(label).length
  if (points < 1 || points > 40 || !label.trim() || CONTROL_CHAR.test(label)) throw Error('迷你番茄钟标签无效')
  if (theme !== 'light' && theme !== 'dark') throw Error('迷你番茄钟主题无效')
  return { phase: phase as MiniTimerSnapshot['phase'], remainingSec, endAt: endAt as number | null, running, label, theme }
}

export interface MiniTimerIpc {
  on(channel: string, listener: (event: unknown, ...args: any[]) => void): unknown
  removeListener(channel: string, listener: (...args: any[]) => void): unknown
  send(channel: string, ...args: unknown[]): void
}

export function createMiniTimerBridge(ipc: MiniTimerIpc = ipcRenderer) {
  return {
    onSnapshot(listener: (snapshot: MiniTimerSnapshot) => void): () => void {
      const receive = (_event: unknown, value: unknown) => {
        let snapshot: MiniTimerSnapshot
        try { snapshot = validateSnapshot(value) } catch { return }
        listener(snapshot)
      }
      ipc.on(CHANNELS.snapshot, receive)
      return () => { ipc.removeListener(CHANNELS.snapshot, receive) }
    },
    control(action: MiniTimerSmallAction): void {
      if (typeof action !== 'string' || !SMALL_ACTIONS.includes(action)) return
      ipc.send(CHANNELS.smallControl, action)
    },
    ready(): void {
      ipc.send(CHANNELS.smallReady)
    },
  }
}

export type AttentionMiniTimerBridge = ReturnType<typeof createMiniTimerBridge>

if (contextBridge && ipcRenderer && (!process || process.isMainFrame !== false)) {
  try {
    contextBridge.exposeInMainWorld('attentionMiniTimer', createMiniTimerBridge())
  } catch { /* non-preload context */ }
}
