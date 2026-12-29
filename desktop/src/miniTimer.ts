import type {
  MiniTimerControlAction, MiniTimerPhase, MiniTimerSmallAction, MiniTimerSnapshot,
} from './types'

export const MINI_TIMER_WIDTH = 280
export const MINI_TIMER_HEIGHT = 112
export const MINI_TIMER_MARGIN = 12
export const MINI_TIMER_BACKGROUND: Record<'light' | 'dark', string> = {
  light: '#FAF9F5', dark: '#1A1917',
}
export const MINI_TIMER_PHASES: readonly MiniTimerPhase[] = [
  'ready', 'focus', 'paused', 'break', 'breakPaused', 'done', 'remote',
]
export const MINI_TIMER_SMALL_ACTIONS: readonly MiniTimerSmallAction[] = ['toggle', 'reset', 'focusMain', 'close']
export const MINI_TIMER_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
export const MINI_TIMER_CHANNELS = {
  update: 'desktop:miniTimerUpdate',
  open: 'desktop:miniTimerOpen',
  close: 'desktop:miniTimerClose',
  mainControl: 'desktop:miniTimerControl',
  snapshot: 'mini-timer:snapshot',
  smallControl: 'mini-timer:control',
  smallReady: 'mini-timer:ready',
} as const

const SNAPSHOT_KEYS = ['phase', 'remainingSec', 'endAt', 'running', 'label', 'theme'] as const
const MAX_LABEL_POINTS = 40
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

const HTML_ENTITIES: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}

export function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, char => HTML_ENTITIES[char])
}

/** Validate the six-field single source of truth; reject anything else before caching or forwarding. */
export function validateMiniTimerSnapshot(value: unknown): MiniTimerSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('迷你番茄钟快照无效')
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== SNAPSHOT_KEYS.length ||
      SNAPSHOT_KEYS.some(key => !Object.prototype.hasOwnProperty.call(record, key))) {
    throw Error('迷你番茄钟快照字段无效')
  }
  const { phase, remainingSec, endAt, running, label, theme } = record
  if (typeof phase !== 'string' || !MINI_TIMER_PHASES.includes(phase as MiniTimerPhase)) {
    throw Error('迷你番茄钟阶段无效')
  }
  if (typeof remainingSec !== 'number' || !Number.isInteger(remainingSec) ||
      remainingSec < 0 || remainingSec > 86400) {
    throw Error('迷你番茄钟剩余时间无效')
  }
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
  if (points < 1 || points > MAX_LABEL_POINTS || !label.trim() || CONTROL_CHAR.test(label)) {
    throw Error('迷你番茄钟标签无效')
  }
  if (theme !== 'light' && theme !== 'dark') throw Error('迷你番茄钟主题无效')
  return { phase: phase as MiniTimerPhase, remainingSec, endAt: endAt as number | null, running, label, theme }
}

export function isMiniTimerSmallAction(value: unknown): value is MiniTimerSmallAction {
  return typeof value === 'string' && (MINI_TIMER_SMALL_ACTIONS as readonly string[]).includes(value)
}

export function isMiniTimerMainControl(value: unknown): value is MiniTimerControlAction {
  return value === 'toggle' || value === 'reset'
}

export function miniTimerWindowOptions(
  theme: MiniTimerSnapshot['theme'],
  preloadPath: string,
): Record<string, unknown> {
  return {
    width: MINI_TIMER_WIDTH,
    height: MINI_TIMER_HEIGHT,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    hasShadow: true,
    backgroundColor: theme === 'dark' ? '#1A1917' : '#FAF9F5',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    },
  }
}

export function miniTimerPosition(workArea: { x: number; y: number; width: number; height: number }) {
  return {
    x: Math.max(workArea.x, workArea.x + workArea.width - MINI_TIMER_WIDTH - MINI_TIMER_MARGIN),
    y: workArea.y + MINI_TIMER_MARGIN,
  }
}

/** Static shell only: no snapshot field is ever interpolated into HTML; all text reaches DOM via textContent. */
export function miniTimerHtml(): string {
  return [
    '<!doctype html>',
    '<html lang="zh-CN"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${MINI_TIMER_CSP}">`,
    '<style>',
    '*{box-sizing:border-box}html,body{height:100%;margin:0;overflow:hidden;font-family:system-ui,-apple-system,sans-serif}',
    "body{background:#FAF9F5;color:#2B2620;border:1px solid rgba(43,38,32,.14);border-radius:14px;display:flex;flex-direction:column;padding:12px 14px}",
    "body[data-theme='dark']{background:#1A1917;color:#EDE6DA;border-color:rgba(237,230,218,.16)}",
    '.head{display:flex;align-items:center;justify-content:space-between;font-size:12px;opacity:.72;-webkit-app-region:drag;height:16px}',
    '.row{display:flex;align-items:center;justify-content:space-between;flex:1;gap:8px}',
    '#time{font-size:34px;font-weight:650;font-variant-numeric:tabular-nums;letter-spacing:.5px;line-height:1}',
    '#label{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:112px}',
    '.actions{display:flex;gap:6px}',
    'button{min-width:28px;height:28px;padding:0 8px;border:1px solid rgba(128,128,128,.35);border-radius:8px;background:transparent;color:inherit;font:600 12px system-ui;cursor:pointer;-webkit-app-region:no-drag}',
    'button:focus-visible{outline:2px solid #E08B6C;outline-offset:1px}',
    '</style></head><body data-theme="light">',
    '<div class="head"><span id="phase">准备开始</span><span id="label"></span></div>',
    '<div class="row"><time id="time">00:00</time>',
    '<div class="actions">',
    '<button id="toggle" type="button" aria-label="开始或暂停">开始</button>',
    '<button id="reset" type="button" aria-label="重置">重置</button>',
    '<button id="focus" type="button" aria-label="回到主窗口">主窗</button>',
    '<button id="close" type="button" aria-label="关闭">关闭</button>',
    '</div></div>',
    '<script>',
    '(function(){',
    "var timeEl=document.getElementById('time'),labelEl=document.getElementById('label'),phaseEl=document.getElementById('phase');",
    "var PHASE={ready:'准备开始',focus:'专注中',paused:'已暂停',break:'休息中',breakPaused:'休息暂停',done:'已完成',remote:'远端同步'};",
    'var snapshot=null,timer=null;',
    "function pad(n){return (n<10?'0':'')+n}",
    "function format(sec){sec=Math.max(0,Math.floor(sec));return pad(Math.floor(sec/60))+':'+pad(sec%60)}",
    'function render(){if(!snapshot)return;',
    'var remaining=snapshot.remainingSec;',
    'if(snapshot.endAt!==null){remaining=Math.max(0,Math.ceil((snapshot.endAt-Date.now())/1000));}',
    'timeEl.textContent=format(remaining);labelEl.textContent=snapshot.label;',
    "phaseEl.textContent=PHASE[snapshot.phase]||'';document.body.setAttribute('data-theme',snapshot.theme);",
    'if(snapshot.endAt!==null&&remaining<=0){timeEl.textContent="00:00";}}',
    'function schedule(){if(timer){clearInterval(timer);timer=null;}',
    'if(snapshot&&snapshot.endAt!==null&&snapshot.endAt>Date.now()){',
    'timer=setInterval(function(){render();',
    'if(Date.now()>=snapshot.endAt){clearInterval(timer);timer=null;render();}},250);}else{render();}}',
    'function apply(next){snapshot=next;render();schedule();}',
    'var api=window.attentionMiniTimer;',
    "if(api){api.onSnapshot(apply);",
    "document.getElementById('toggle').addEventListener('click',function(){api.control('toggle');});",
    "document.getElementById('reset').addEventListener('click',function(){api.control('reset');});",
    "document.getElementById('focus').addEventListener('click',function(){api.control('focusMain');});",
    "document.getElementById('close').addEventListener('click',function(){api.control('close');});",
    'api.ready();}',
    '})();',
    '</script></body></html>',
  ].join('\n')
}

export function miniTimerDataUrl(): string {
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(miniTimerHtml())
}

export interface MiniTimerWindowLike {
  webContents: MiniTimerWebContentsLike
  isDestroyed(): boolean
  show(): void
  focus(): void
  destroy(): void
  on(event: string, listener: (...args: any[]) => void): void
  removeListener?(event: string, listener: (...args: any[]) => void): void
  loadURL(url: string): Promise<void> | void
  setBounds?(bounds: { x: number; y: number; width: number; height: number }): void
  setBackgroundColor?(color: string): void
}

export interface MiniTimerWebContentsLike {
  mainFrame?: unknown
  send(channel: string, ...args: unknown[]): void
  on?(event: string, listener: (...args: any[]) => void): void
  removeListener?(event: string, listener: (...args: any[]) => void): void
  setWindowOpenHandler?(handler: (details?: { url?: string }) => { action: 'deny' }): void
  getURL?(): string
  isDestroyed?(): boolean
}

export interface MainWindowLike {
  webContents: MiniTimerWebContentsLike & { getURL(): string; mainFrame: unknown }
  isDestroyed?(): boolean
  restore(): void
  show(): void
  focus(): void
}

export interface IpcEventLike {
  sender: unknown
  senderFrame?: unknown
}

export interface MiniTimerManagerDeps {
  preloadPath: string
  createWindow(options: Record<string, unknown>): MiniTimerWindowLike
  primaryWorkArea(): { x: number; y: number; width: number; height: number }
  guard?: () => void
}

/** Owns the single mini timer window, its cached snapshot and every IPC/lifecycle boundary. */
export class MiniTimerManager {
  private main: { window: MainWindowLike; local: (url: string) => boolean } | null = null
  private mini: MiniTimerWindowLike | null = null
  private cleanup: (() => void) | null = null
  private snapshot: MiniTimerSnapshot | null = null
  private readonly deps: MiniTimerManagerDeps

  constructor(deps: MiniTimerManagerDeps) {
    this.deps = deps
  }

  attachMainWindow(window: MainWindowLike, local: (url: string) => boolean): void {
    this.main = { window, local }
  }

  currentWindow(): MiniTimerWindowLike | null {
    return this.mini && !this.mini.isDestroyed() ? this.mini : null
  }

  cachedSnapshot(): MiniTimerSnapshot | null {
    return this.snapshot ? { ...this.snapshot } : null
  }

  isMainSender(event: IpcEventLike): boolean {
    if (!this.main) return false
    const view = this.main.window.webContents
    if (view.isDestroyed?.()) return false
    const url = typeof view.getURL === 'function' ? view.getURL() : ''
    return event.sender === view && event.senderFrame === view.mainFrame && this.main.local(url)
  }

  private requireMainSender(event: IpcEventLike): void {
    if (!this.isMainSender(event)) throw Error('拒绝来自其他页面的请求')
  }

  updateFromMain(event: IpcEventLike, raw: unknown): void {
    this.deps.guard?.()
    this.requireMainSender(event)
    const snapshot = validateMiniTimerSnapshot(raw)
    this.snapshot = snapshot
    this.sendSnapshot()
  }

  openFromMain(event: IpcEventLike): void {
    this.deps.guard?.()
    this.requireMainSender(event)
    this.open()
  }

  closeFromMain(event: IpcEventLike): void {
    this.requireMainSender(event)
    this.destroyMiniTimer()
  }

  open(): void {
    const existing = this.currentWindow()
    if (existing) {
      this.sendSnapshot()
      if (typeof existing.setBackgroundColor === 'function' && this.snapshot) {
        existing.setBackgroundColor(MINI_TIMER_BACKGROUND[this.snapshot.theme])
      }
      existing.show()
      existing.focus()
      return
    }
    if (this.mini) this.mini = null
    const theme = this.snapshot?.theme ?? 'light'
    let win: MiniTimerWindowLike
    try {
      win = this.deps.createWindow(miniTimerWindowOptions(theme, this.deps.preloadPath))
    } catch {
      return
    }
    this.mini = win
    const wc = win.webContents
    wc.setWindowOpenHandler?.(() => ({ action: 'deny' }))
    const prevent = (event: { preventDefault(): void }) => event.preventDefault()
    const onLoaded = () => this.sendSnapshot()
    const onClosed = () => {
      if (this.mini === win) {
        this.mini = null
        this.cleanup = null
        this.snapshot = null
      }
    }
    wc.on?.('will-navigate', prevent)
    wc.on?.('did-finish-load', onLoaded)
    win.on('closed', onClosed)
    this.cleanup = () => {
      wc.removeListener?.('will-navigate', prevent)
      wc.removeListener?.('did-finish-load', onLoaded)
      win.removeListener?.('closed', onClosed)
    }
    try {
      const area = this.deps.primaryWorkArea()
      win.setBounds?.({ ...miniTimerPosition(area), width: MINI_TIMER_WIDTH, height: MINI_TIMER_HEIGHT })
    } catch { /* default placement is acceptable */ }
    const reveal = () => {
      if (this.mini !== win || win.isDestroyed()) return
      if (this.snapshot && typeof win.setBackgroundColor === 'function') {
        win.setBackgroundColor(MINI_TIMER_BACKGROUND[this.snapshot.theme])
      }
      win.show()
      win.focus()
    }
    let loaded: Promise<void> | void
    try {
      loaded = win.loadURL(miniTimerDataUrl())
    } catch {
      this.destroyMiniTimer()
      return
    }
    this.sendSnapshot()
    if (loaded && typeof (loaded as Promise<void>).then === 'function') {
      void (loaded as Promise<void>).then(reveal).catch(() => {
        if (this.mini === win) this.destroyMiniTimer()
      })
    } else reveal()
  }

  private sendSnapshot(): void {
    const win = this.currentWindow()
    if (!win || !this.snapshot) return
    if (win.webContents.isDestroyed?.()) return
    win.webContents.send(MINI_TIMER_CHANNELS.snapshot, { ...this.snapshot })
  }

  handleSmallControl(event: IpcEventLike, action: unknown): boolean {
    const win = this.currentWindow()
    if (!win || event.sender !== win.webContents) return false
    if (!isMiniTimerSmallAction(action)) return false
    if (action === 'close') this.destroyMiniTimer()
    else if (action === 'focusMain') this.focusMain()
    else this.forwardControl(action)
    return true
  }

  handleSmallReady(event: IpcEventLike): boolean {
    const win = this.currentWindow()
    if (!win || event.sender !== win.webContents) return false
    this.sendSnapshot()
    return true
  }

  private forwardControl(action: MiniTimerControlAction): void {
    const view = this.main?.window.webContents
    if (!view || view.isDestroyed?.()) return
    view.send(MINI_TIMER_CHANNELS.mainControl, action)
  }

  private focusMain(): void {
    const main = this.main?.window
    if (!main || main.isDestroyed?.()) return
    main.restore()
    main.show()
    main.focus()
  }

  /** Idempotent teardown shared by every window/session/update lifecycle hook. */
  destroyMiniTimer(): void {
    const win = this.mini
    this.mini = null
    this.snapshot = null
    const cleanup = this.cleanup
    this.cleanup = null
    try { cleanup?.() } catch { /* listeners may already be gone */ }
    if (!win) return
    try {
      if (!win.isDestroyed()) win.destroy()
    } catch { /* already disposed by Electron */ }
  }

  onMainWindowClosed(): void { this.destroyMiniTimer() }
  onBeforeQuit(): void { this.destroyMiniTimer() }
  onAuthLoggedOut(): void { this.destroyMiniTimer() }
  onBackupRestore(): void { this.destroyMiniTimer() }
  onInstallQuit(): void { this.destroyMiniTimer() }
}
