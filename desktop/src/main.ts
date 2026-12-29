import { app, BrowserWindow, dialog, ipcMain, nativeTheme, safeStorage, screen, shell } from 'electron'
import type { BrowserWindowConstructorOptions, WebContents } from 'electron'
import { appendFileSync, existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { AgentController } from './agentController'
import { registerAgentIpc } from './agentIpc'
import { load, save, testAi, testRelay } from './config'
import { OfflineIdentityStore } from './offlineIdentity'
import { MiniTimerManager } from './miniTimer'
import { DesktopController } from './controller'
import { applyStagedBackup, BackupApplyLock, runBackendBackup } from './backupRestore'
import { authorizationFor, DiagnosticLog, Sidecar } from './sidecar'
import { splashHtml } from './splash'
import type {
  DesktopAuthPasswordInput, DesktopAuthSendCodeInput, DesktopAuthUser, DesktopAuthVerifyInput, Preferences, RelayTestInput, SecretKind,
} from './types'
import { httpUrl, Updater } from './updater'
import { UPDATE_PUBLIC_KEY_SPKI_B64 } from './updatePublicKey'
import { UiPrefsStore } from './uiPrefs'

export { feed, resolveUpdateFeed } from './controller'

export type TitleBarTheme = 'light' | 'dark'
export const TITLEBAR_HEIGHT = 44
const TITLEBAR_COLORS: Record<TitleBarTheme, { color: string; symbolColor: string }> = {
  light: { color: '#FAF9F5', symbolColor: '#2B2620' },
  dark: { color: '#1A1917', symbolColor: '#EDE6DA' },
}

export function normalizeTitleBarTheme(value: unknown): TitleBarTheme {
  return value === 'dark' ? 'dark' : 'light'
}

export function titleBarOverlayFor(theme: unknown, platform: string) {
  if (platform !== 'win32') return undefined
  const palette = TITLEBAR_COLORS[normalizeTitleBarTheme(theme)]
  return { color: palette.color, symbolColor: palette.symbolColor, height: TITLEBAR_HEIGHT }
}

export function windowChromeOptions(platform: string, theme: unknown = 'light') {
  if (platform === 'win32') return { titleBarStyle: 'hidden' as const, titleBarOverlay: titleBarOverlayFor(theme, platform)! }
  if (platform === 'darwin') return { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 24 } }
  return {}
}

export const RECOVERY_WINDOW_MS = 30_000
export const MAX_RECOVERIES = 2

export function recentRecoveries(history: readonly number[], now: number): number[] {
  return history.filter(at => now - at < RECOVERY_WINDOW_MS && at <= now)
}

export function shouldAutoRecover(history: readonly number[], now: number): boolean {
  return recentRecoveries(history, now).length < MAX_RECOVERIES
}

export function rendererGoneRecoverable(details: { reason?: string } | null | undefined): boolean {
  return Boolean(details && details.reason !== 'clean-exit')
}

export function childProcessRecoverable(details: { type?: string; reason?: string } | null | undefined): boolean {
  return Boolean(details && details.type === 'GPU' && details.reason !== 'clean-exit')
}

export function crashLogLine(kind: string, details: Record<string, unknown>, now = Date.now()): string {
  return JSON.stringify({ at: new Date(now).toISOString(), kind, ...details })
}

export function recoveryHtml(origin: string, message = '页面连续出现异常，已暂停自动恢复。'): string {
  const target = JSON.stringify(origin.replace(/\/+$/, '') + '/#/learn').replace(/</g, '\\u003c')
  const safe = message.replace(/[&<>]/g, char => char === '&' ? '&amp;' : char === '<' ? '&lt;' : '&gt;')
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Attention 页面恢复</title>' +
    '<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#1A1917;color:#F2EDE6;font:15px/1.7 system-ui,sans-serif}' +
    'main{max-width:440px;padding:32px;text-align:center}h1{font-size:22px;margin:0 0 10px}p{color:#C9C0B6;margin:0 0 22px}' +
    'button{min-height:44px;padding:0 22px;border:0;border-radius:12px;background:#E08B6C;color:#1F140E;font:600 15px system-ui;cursor:pointer}</style>' +
    '<main><h1>Attention 页面恢复</h1><p>' + safe + '</p><button id="recover" type="button">重新打开应用</button></main>' +
    '<script>document.getElementById("recover").onclick=function(){location.href=' + target + '}</script></html>'
}

const MANDATORY_IPC = new Set(['state', 'check', 'download', 'install', 'settings', 'save', 'setTitleBarTheme'])

/** Fail-closed IPC allowlist while a mandatory update is pending. */
export function mandatoryAllowsIpc(name: string): boolean {
  return MANDATORY_IPC.has(name)
}

/** Unlike an optional update, a mandatory one withholds the local sidecar bearer from business API calls. */
export function localAuthorization(input: {
  mandatory: boolean
  user: DesktopAuthUser | null
  bearer: (userId: string) => string | undefined
}): string | undefined {
  if (input.mandatory) return undefined
  return authorizationFor(input.user, input.bearer)
}

export function stripLocalAuthorization(headers: Record<string, string>, authorization: string | undefined): Record<string, string> {
  for (const key of Object.keys(headers)) if (key.toLowerCase() === 'authorization') delete headers[key]
  if (authorization) headers.Authorization = authorization
  return headers
}

export type StartupStage = 'boot' | 'data_dir' | 'auth' | 'sidecar_start' | 'sidecar_spawn' | 'sidecar_health' | 'window' | 'window_load' | 'ready_to_show'
const STARTUP_STAGE_LABEL: Record<StartupStage, string> = {
  boot: '启动初始化', data_dir: '数据目录准备', auth: '账户认证', sidecar_start: '本地服务启动',
  sidecar_spawn: '本地服务进程创建', sidecar_health: '本地服务健康检查', window: '窗口创建',
  window_load: '页面载入', ready_to_show: '窗口显示',
}
export function startupStageLabel(stage: StartupStage): string { return STARTUP_STAGE_LABEL[stage] ?? stage }

export interface StartupTimings {
  boot_auth_ms?: number
  sidecar_spawn_ms?: number
  first_health_ms?: number
  ready_to_show_ms?: number
  stage: StartupStage | 'ready' | 'failed'
  failed_stage?: StartupStage
}
/** Monotonic (performance.now) startup marks; every reported duration is measured from boot start. */
export class StartupTrace {
  readonly startedAt: number
  private marks: Omit<StartupTimings, 'stage' | 'failed_stage'> = {}
  stage: StartupStage = 'boot'
  constructor(private now: () => number = () => performance.now()) { this.startedAt = this.now() }
  elapsed() { return Math.max(0, Math.round(this.now() - this.startedAt)) }
  enter(stage: StartupStage) { this.stage = stage }
  markBootAuth() { this.marks.boot_auth_ms = this.elapsed() }
  markSidecarSpawn() { this.marks.sidecar_spawn_ms = this.elapsed() }
  markFirstHealth() { this.marks.first_health_ms = this.elapsed() }
  markReadyToShow() { this.marks.ready_to_show_ms = this.elapsed(); this.stage = 'ready_to_show' }
  snapshot(failed?: unknown): StartupTimings {
    return {
      ...this.marks,
      stage: failed === undefined ? (this.stage === 'ready_to_show' ? 'ready' : this.stage) : 'failed',
      ...(failed === undefined ? {} : { failed_stage: this.stage }),
    }
  }
}
export function startupFailureMessage(input: { stage: StartupStage; logPath: string; error: unknown }): string {
  const detail = input.error instanceof Error ? input.error.message : String(input.error ?? '未知错误')
  return [
    `启动失败阶段：${startupStageLabel(input.stage)} (${input.stage})`,
    `错误信息：${detail}`,
    `诊断日志：${input.logPath}`,
    '请选择「重试」重新启动应用，或选择「打开数据目录」检查本地数据与日志。',
  ].join('\n')
}
export function recordStartupDiagnostic(logPath: string, trace: StartupTrace, failed?: unknown): void {
  const line = JSON.stringify({
    at: new Date().toISOString(), ...trace.snapshot(failed),
    ...(failed === undefined ? {} : { error: failed instanceof Error ? failed.message : String(failed) }),
  })
  new DiagnosticLog(logPath).write(line + '\n')
}

let side: Sidecar | undefined
let win: BrowserWindow | undefined
let splash: BrowserWindow | undefined
let miniTimer: MiniTimerManager | undefined
let quitting = false
let appOrigin = ''
export const backupApplyLock = new BackupApplyLock()
const BACKUP_BLOCKED_IPC = new Set([
  'authLogout', 'authRedeem', 'authSetServer', 'authVerify', 'authPasswordLogin', 'authSendCode',
  'authEnterOffline', 'authRetryOnline', 'authState',
])
const recoveryHistory: number[] = []
let titleBarTheme: TitleBarTheme = 'light'
let activeTrace: StartupTrace | undefined
let activeDataDir = ''

function destroySplash() {
  if (splash && !splash.isDestroyed()) splash.destroy()
  splash = undefined
}

// Privilege-free splash shown while auth/service boot; no preload, IPC, scripts or navigation.
function openSplash() {
  if (splash && !splash.isDestroyed()) return
  const dark = nativeTheme.shouldUseDarkColors
  const panel = new BrowserWindow({
    width: 440, height: 300, frame: false, resizable: false, movable: false, center: true, show: true,
    title: 'Attention', backgroundColor: dark ? '#1A1917' : '#FAF9F5', skipTaskbar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  })
  panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  panel.webContents.on('will-navigate', (event) => event.preventDefault())
  panel.once('closed', () => { if (splash === panel) splash = undefined })
  splash = panel
  void panel.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(splashHtml(dark)))
    .catch(() => { if (splash === panel) destroySplash() })
}

function external(raw: string) {
  try { void shell.openExternal(httpUrl(raw)).catch(() => {}) } catch { /* deny other schemes */ }
}

async function boot() {
  const trace = activeTrace = new StartupTrace()
  trace.enter('boot')
  openSplash()
  const packaged = app.isPackaged
  const profile = app.commandLine.getSwitchValue('user-data-dir')
  const home = app.getPath('userData')
  const dataDir = activeDataDir = join(home, 'data')
  trace.enter('data_dir')
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const settingsFile = join(home, 'preferences.json')
  const platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
  const appDir = platform === 'darwin' ? resolve(process.execPath, '../../..') : dirname(process.execPath)
  const resources = process.resourcesPath
  const executable = platform === 'win32' ? 'attention-backend.exe' : 'attention-backend'
  const base = resolve(__dirname, '../..')
  const agentDir = packaged
    ? join(resources, 'agent')
    : join(base, 'dist', 'attention-agent', `${platform}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`)
  const agentBin = join(agentDir, platform === 'win32' ? 'attention-agent.exe' : 'attention-agent')
  const agentRg = join(agentDir, platform === 'win32' ? 'rg.exe' : 'rg')
  let agent: AgentController | undefined

  const backendPath = join(packaged ? join(resources, 'backend') : join(base, 'dist/attention-backend'), executable)
  const service = side = new Sidecar(
    backendPath, dataDir,
    packaged ? join(resources, 'web') : join(base, 'web/dist'), () => {
      dialog.showErrorBox('Attention', '本地服务意外退出，请重新打开应用。')
      app.quit()
    }, {
      agent: { bin: existsSync(agentBin) ? agentBin : undefined, rg: existsSync(agentRg) ? agentRg : undefined },
      onStart: () => { trace.enter('sidecar_start'); agent?.resetLocal() },
      onSpawn: () => { trace.markSidecarSpawn(); trace.enter('sidecar_health') },
      onHealth: () => { trace.markFirstHealth() },
    })
  const version = app.getVersion()
  const uiPrefs = new UiPrefsStore(dataDir)
  let contents: WebContents | undefined
  const updater = new Updater({
    app: appDir, platform, arch: process.arch, version, profile,
    portable: platform === 'win32' && !existsSync(join(appDir, 'Uninstall Attention.exe')),
    local: join(process.env.LOCALAPPDATA || home, 'Attention'),
    publicKeySpkiDerB64: UPDATE_PUBLIC_KEY_SPKI_B64,
    notify: state => {
      if (state.mandatory === true) void agent?.revokeAll().catch(() => {})
      if (state.phase === 'installing') miniTimer?.onInstallQuit()
      if (contents && !contents.isDestroyed()) contents.send('desktop:update', state)
    },
  })
  miniTimer = new MiniTimerManager({
    preloadPath: join(__dirname, 'miniTimerPreload.js'),
    createWindow: options => new BrowserWindow(options as BrowserWindowConstructorOptions),
    primaryWorkArea: () => screen.getPrimaryDisplay().workArea,
    guard: () => {
      if (quitting) throw Error('应用正在退出，无法更新迷你番茄钟')
      if (updater.state.mandatory === true) throw Error('请先完成强制更新')
      if (backupApplyLock.busy) throw Error('备份恢复进行中，请稍候')
    },
  })
  const controller: DesktopController = new DesktopController({
    store: { load: () => load(settingsFile), save: next => save(settingsFile, next) },
    updater,
    sidecar: {
      get pid() { return service.pid },
      stop: () => { miniTimer?.onBackupRestore(); return service.stop() },
      start: async (prefs, token, user, offline) => {
        miniTimer?.onBackupRestore()
        if (quitting) throw Error('应用正在退出，无法启动本地服务')
        await service.start(prefs, token, user, offline)
      },
    },
    fetch,
    broadcast: () => sendAuth(),
    meta: { dataDir, platform, appVersion: version, arch: process.arch, packaged },
    openDataDir: async () => {
      const error = await shell.openPath(dataDir)
      if (error) throw Error(error)
    },
    testRelay,
    testAi,
    uiPrefs: { load: userId => uiPrefs.load(userId), save: (userId, data) => uiPrefs.save(userId, data) },
    quit: () => app.quit(),
    offlineIdentity: new OfflineIdentityStore(dataDir, safeStorage),
    applyStagedBackup: (candidateId, userId) => applyStagedBackup({
      candidateId, userId, dataDir,
      stop: async () => {
        miniTimer?.onBackupRestore()
        try { await agent?.revokeAll() } catch { /* stopping the sidecar revokes all local runs */ }
        await service.stop()
      },
      restart: async (): Promise<void> => {
        miniTimer?.onBackupRestore()
        const restarted = await controller.startService()
        miniTimer?.onBackupRestore()
        return restarted
      },
      verify: async () => {
        const res = await fetch(service.origin + '/health', { signal: AbortSignal.timeout(3000) })
        const data = await res.json().catch(() => null) as { ok?: unknown; schema_tables?: unknown } | null
        if (!res.ok || data?.ok !== true || data?.schema_tables !== 8) throw Error('恢复后本地服务健康或八表检查失败')
        const audited = JSON.parse(await runBackendBackup({ backend: backendPath, dataDir },
          ['--verify-staged-backup', '--data-dir', dataDir, '--candidate-id', candidateId])) as { ok?: unknown; manifest_sha256?: unknown }
        if (audited.ok !== true || typeof audited.manifest_sha256 !== 'string') throw Error('恢复后八表或资料库审计失败')
      },
      run: args => runBackendBackup({ backend: backendPath, dataDir }, args),
    }),
  })
  let revokeRecovery: Promise<void> | null = null
  const agentController = agent = new AgentController({
    pickDirectory: async () => {
      const picked = await dialog.showOpenDialog({ properties: ['openDirectory'] })
      return picked.canceled || !picked.filePaths[0] ? null : picked.filePaths[0]
    },
    sidecar: () => service,
    activeUser: () => controller.user,
    fetch,
    blocked: () => updater.state.mandatory === true || quitting,
    onRevokeFailure: (userId, error) => {
      console.error('Agent revoke failed; restarting sidecar without upstream credentials', userId, error)
      revokeRecovery ??= (async () => {
        await service.stop()
        if (!quitting) await service.start(controller.preferences, undefined, undefined)
      })().finally(() => { revokeRecovery = null })
      return revokeRecovery
    },
  })
  function sendAuth() {
    if (!contents || contents.isDestroyed()) return
    void controller.authState().then(state => {
      if (!state.loggedIn) miniTimer?.onAuthLoggedOut()
      void agent?.syncAuth(state.user).catch(() => {})
      if (contents && !contents.isDestroyed()) contents.send('desktop:auth', state)
    })
  }

  trace.enter('auth')
  await controller.bootAuth()
  trace.markBootAuth()
  trace.enter('sidecar_start')
  await controller.startService()
  setInterval(() => {
    if (controller.user && !quitting && !backupApplyLock.busy) void controller.authState().catch(() => {})
  }, 15_000).unref()
  trace.enter('window')
  void agent?.syncAuth(controller.user).catch(() => {})
  if (quitting) { destroySplash(); return }
  const origin = appOrigin = service.origin
  const logCrash = (kind: string, details: Record<string, unknown>) => {
    const line = crashLogLine(kind, details)
    console.error(line)
    try { appendFileSync(join(dataDir, 'crash.log'), line + '\n') } catch { /* logging must never block recovery */ }
  }
  const showRecovery = (reason: string) => {
    if (!win || win.isDestroyed()) return
    logCrash('renderer-recovery-exhausted', { reason, recent: recentRecoveries(recoveryHistory, Date.now()).length })
    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(recoveryHtml(appOrigin))).catch(() => {})
  }
  const recoverRenderer = (kind: string, details: Record<string, unknown>) => {
    if (quitting || !win || win.isDestroyed()) return
    const now = Date.now()
    const recent = recentRecoveries(recoveryHistory, now)
    recoveryHistory.splice(0, recoveryHistory.length, ...recent)
    logCrash(kind, details)
    if (!shouldAutoRecover(recoveryHistory, now)) return showRecovery(kind)
    recoveryHistory.push(now)
    const view = win.webContents
    if (!view || view.isDestroyed()) return
    const target = appOrigin ? appOrigin + '/#/learn' : ''
    const current = view.getURL()
    const fail = () => { if (target) void view.loadURL(target).catch(() => showRecovery(kind)) }
    try {
      if (!current || (target && !current.startsWith(appOrigin)))
        void view.loadURL(target || appOrigin).catch(() => showRecovery(kind))
      else view.reload()
    } catch { fail() }
  }
  const applyTitleBarTheme = (value: unknown) => {
    titleBarTheme = normalizeTitleBarTheme(value)
    if (!win || win.isDestroyed()) return titleBarTheme
    if (platform === 'win32') {
      const overlay = titleBarOverlayFor(titleBarTheme, platform)
      if (overlay) {
        try { win.setTitleBarOverlay(overlay) } catch { /* titleBarOverlay support unavailable */ }
      }
    }
    try { win.setBackgroundColor(titleBarTheme === 'dark' ? '#1A1917' : '#FAF9F5') } catch { /* window is closing */ }
    return titleBarTheme
  }
  const window = win = new BrowserWindow({
    ...windowChromeOptions(platform, titleBarTheme),
    title: 'Attention — attention is all we need', backgroundColor: '#faf9f5', width: 1370, height: 900, minWidth: 760, minHeight: 580,
    autoHideMenuBar: true, show: false,
    webPreferences: { preload: join(__dirname, 'preload.js'), contextIsolation: true,
      nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false },
  })
  const view = window.webContents
  contents = view
  const local = (url: string) => url.split('#')[0] === origin + '/'
  miniTimer?.attachMainWindow(window, local)
  window.on('closed', () => { miniTimer?.onMainWindowClosed() })
  view.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' } })
  const navigation = (e: { preventDefault(): void; url: string; isMainFrame: boolean }) => {
    if (!local(e.url)) {
      e.preventDefault()
      if (e.isMainFrame) external(e.url)
    }
  }
  view.on('will-frame-navigate', navigation)
  view.on('will-redirect', navigation)
  view.session.webRequest.onBeforeSendHeaders((details, done) => {
    const url = new URL(details.url)
    if (details.webContentsId === view.id && url.host === new URL(origin).host &&
        ['http:', 'ws:'].includes(url.protocol) && details.frame?.parent == null) {
      const authorization = localAuthorization({
        mandatory: updater.state.mandatory === true,
        user: controller.user,
        bearer: userId => service.bearer(userId),
      })
      stripLocalAuthorization(details.requestHeaders, authorization)
    }
    done({ requestHeaders: details.requestHeaders })
  })

  function handle(name: string, fn: (...args: any[]) => unknown) {
    ipcMain.handle('desktop:' + name, (event, ...args) => {
      if (quitting || event.sender !== view || event.senderFrame !== view.mainFrame ||
          !local(view.getURL())) throw Error('拒绝来自其他页面的请求')
      if (updater.state.mandatory === true && !mandatoryAllowsIpc(name)) throw Error('请先完成强制更新')
      if (backupApplyLock.busy && BACKUP_BLOCKED_IPC.has(name)) throw Error('备份恢复进行中，请稍候')
      return fn(...args)
    })
  }
  handle('settings', () => controller.settingsSnapshot())
  handle('state', () => controller.updateState())
  handle('open', () => controller.openDataDir())
  handle('test', (input: RelayTestInput) => controller.testRelay(input))
  handle('testAi', (input: RelayTestInput) => controller.testAi(input))
  handle('revealSecret', (kind: SecretKind) => controller.revealSecret(kind))
  handle('save', (patch: Partial<Preferences>) => controller.saveSettings(patch))
  handle('authState', () => controller.authState())
  handle('authConfig', () => controller.authConfig())
  handle('authSendCode', (input: DesktopAuthSendCodeInput) => controller.authSendCode(input))
  handle('authVerify', (input: DesktopAuthVerifyInput) => controller.authLogin(input))
  handle('authPasswordLogin', (input: DesktopAuthPasswordInput | string, password?: string) =>
    typeof input === 'string' ? controller.authPasswordLogin(input, password) : controller.authPasswordLogin(input))
  handle('authRedeem', (raw: string) => controller.authRedeem(raw))
  handle('authLogout', async () => {
    try { await agent?.revokeAll() } catch { /* best effort */ }
    const state = await controller.authLogout()
    miniTimer?.onAuthLoggedOut()
    return state
  })
  handle('authEnterOffline', () => controller.authEnterOffline())
  handle('authRetryOnline', () => controller.authRetryOnline())
  handle('applyStagedBackup', async (candidateId: string) => {
    if (!backupApplyLock.begin()) throw Error('备份恢复正在进行中')
    try {
      return await controller.applyStagedBackup(candidateId)
    } finally {
      const quitPending = backupApplyLock.end()
      if (quitPending && !quitting) app.quit()
    }
  })
  handle('authSetServer', async (raw: string) => {
    try { await agent?.revokeAll() } catch { /* best effort */ }
    return controller.authSetServer(raw)
  })
  handle('uiPrefsLoad', (userId: string) => controller.uiPrefsLoad(userId))
  handle('uiPrefsSave', (input: { userId: string; data: unknown }) => {
    if (!input || typeof input !== 'object' || typeof input.userId !== 'string') throw Error('界面偏好参数无效')
    return controller.uiPrefsSave(input.userId, input.data)
  })
  handle('check', () => controller.checkForUpdates())
  handle('download', () => controller.downloadUpdate())
  handle('install', async () => {
    miniTimer?.onInstallQuit()
    const result = await controller.installUpdate()
    miniTimer?.onInstallQuit()
    return result
  })
  ipcMain.handle('desktop:miniTimerUpdate', (event, snapshot) => miniTimer?.updateFromMain(event, snapshot))
  ipcMain.handle('desktop:miniTimerOpen', event => miniTimer?.openFromMain(event))
  ipcMain.handle('desktop:miniTimerClose', event => miniTimer?.closeFromMain(event))
  ipcMain.on('mini-timer:control', (event, action) => { miniTimer?.handleSmallControl(event, action) })
  ipcMain.on('mini-timer:ready', event => { miniTimer?.handleSmallReady(event) })
  window.once('ready-to-show', () => {
    trace.markReadyToShow()
    recordStartupDiagnostic(join(dataDir, 'startup.log'), trace)
    window.show(); destroySplash()
  })
  view.on('render-process-gone', (_event, details) => {
    if (!rendererGoneRecoverable(details)) return
    recoverRenderer('render-process-gone', { reason: details.reason, exitCode: details.exitCode })
  })
  app.on('child-process-gone', (_event, details) => {
    if (quitting) return
    if (!childProcessRecoverable(details)) return
    recoverRenderer('child-process-gone', { type: details.type, reason: details.reason, exitCode: details.exitCode })
  })
  handle('setTitleBarTheme', (theme: unknown) => applyTitleBarTheme(theme))
  registerAgentIpc(handle, agentController)
  trace.enter('window_load')
  await window.loadURL(origin + '/#/learn')
  void controller.maybeAutoCheckUpdates()
}

async function reportStartupFailure(error: unknown) {
  const trace = activeTrace
  const stage = trace?.stage ?? 'boot'
  const logPath = activeDataDir ? join(activeDataDir, 'backend.stderr.log') : '（数据目录尚未创建）'
  if (trace && activeDataDir) recordStartupDiagnostic(join(activeDataDir, 'startup.log'), trace, error)
  const detail = startupFailureMessage({ stage, logPath, error })
  try {
    const { response } = await dialog.showMessageBox({
      type: 'error', title: 'Attention 启动失败', message: 'Attention 启动失败', detail,
      buttons: ['重试', '打开数据目录', '退出'], defaultId: 0, cancelId: 2, noLink: true,
    })
    if (response === 0) { app.relaunch(); app.exit(0); return }
    if (response === 1 && activeDataDir) await shell.openPath(activeDataDir).catch(() => {})
  } catch {
    dialog.showErrorBox('Attention 启动失败', detail)
  }
  app.quit()
}

if (!app) {
  // Imported outside Electron (unit tests calling feed); do not boot the app.
} else if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { win?.restore(); win?.focus() })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', event => {
    miniTimer?.onBeforeQuit()
    destroySplash()
    if (backupApplyLock.blockQuit()) {
      event.preventDefault()
      return
    }
    if (!side || quitting) return
    event.preventDefault()
    quitting = true
    void side.stop().finally(() => app.quit())
  })
  for (const signal of ['SIGTERM','SIGINT'] as const) process.on(signal, () => app.quit())
  app.whenReady().then(boot).catch(error => {
    destroySplash()
    if (!quitting) void reportStartupFailure(error)
    else app.quit()
  })
}
