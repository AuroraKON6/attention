import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

export type AiMode = 'relay' | 'custom'
export type CustomProvider = 'bailian' | 'openai'
export type SecretKind = 'relay' | 'custom'

export interface DesktopSettings {
  relayUrl: string
  relayToken: string
  hasRelayToken: boolean
  relayTokenPreview?: string
  updateUrl: string
  autoCheckUpdates: boolean
  aiMode?: AiMode
  customProvider?: CustomProvider
  customBaseUrl?: string
  customModel?: string
  hasCustomApiKey?: boolean
  customApiKeyPreview?: string
  dataDir: string
  appVersion: string
  platform: 'darwin' | 'win32' | 'linux'
  arch: string
  packaged: boolean
}
export interface DesktopPreferences {
  relayUrl: string
  relayToken?: string
  updateUrl: string
  autoCheckUpdates: boolean
  aiMode: AiMode
  customProvider: CustomProvider
  customBaseUrl: string
  customModel: string
  customApiKey?: string
}
export interface UpdateState {
  phase: 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error'
  currentVersion: string
  latestVersion?: string
  notes?: string
  pubDate?: string
  percent?: number
  transferred?: number
  total?: number
  error?: string
}
export interface RelayTestResult {
  ok: boolean
  latencyMs: number
  configured: boolean
  models: string[]
  error?: string
}
export interface RelayTestInput {
  relayUrl?: string
  relayToken?: string
  aiMode?: AiMode
  customProvider?: CustomProvider
  customBaseUrl?: string
  customModel?: string
  customApiKey?: string
}
export interface AttentionDesktopAPI {
  getSettings(): Promise<DesktopSettings>
  saveSettings(patch: Partial<DesktopPreferences>): Promise<{ ok: boolean; restarted: boolean; settings: DesktopSettings; error?: string }>
  testRelay(input: RelayTestInput): Promise<RelayTestResult>
  testAi?(input: RelayTestInput): Promise<RelayTestResult>
  revealSecret?(kind: SecretKind): Promise<string>
  openDataDir(): Promise<void>
  getUpdateState(): Promise<UpdateState>
  checkForUpdates(): Promise<UpdateState>
  downloadUpdate(): Promise<UpdateState>
  installAndRestart(): Promise<{ ok: boolean; error?: string }>
  onUpdateState(listener: (state: UpdateState) => void): () => void
  applyStagedBackup?(candidateId: string): Promise<{ ok: boolean; manifest_sha256?: string; restarted?: boolean; error?: string }>
  authEnterOffline?(): Promise<unknown>
  authRetryOnline?(): Promise<unknown>
}

declare global {
  interface Window { attentionDesktop?: AttentionDesktopAPI }
}

export const DESKTOP_UPDATE_STATUS: Record<UpdateState['phase'], string> = {
  idle: '可手动检查新版',
  checking: '正在检查更新…',
  'up-to-date': '当前已是最新版',
  available: '发现新版本',
  downloading: '正在下载',
  verifying: '正在校验文件…',
  ready: '校验通过，可以安装',
  installing: '正在准备重启…',
  error: '更新失败',
}

interface DesktopBridgeValue {
  api: AttentionDesktopAPI | null
  config: DesktopSettings | null
  update: UpdateState | null
  busy: string
  message: string
  error: string
  setFeedback: (message: string, error?: string) => void
  savePreferences: (patch: Partial<DesktopPreferences>) => Promise<{ ok: boolean; restarted?: boolean; error?: string }>
  run: (name: string, action: () => Promise<void>) => Promise<boolean>
  openDataDir: () => void
  checkUpdates: () => void
  downloadUpdate: () => void
  installAndRestart: () => void
}

const DesktopBridgeContext = createContext<DesktopBridgeValue | null>(null)

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '操作失败，请重试'
}

export function DesktopBridgeProvider({ children }: { children: ReactNode }) {
  const api = useMemo<AttentionDesktopAPI | null>(
    () => (typeof window !== 'undefined' ? window.attentionDesktop ?? null : null), [],
  )
  const [config, setConfig] = useState<DesktopSettings | null>(null)
  const [update, setUpdate] = useState<UpdateState | null>(null)
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!api) return
    let alive = true
    const unsubscribe = api.onUpdateState((state) => { if (alive) setUpdate(state) })
    void Promise.all([api.getSettings(), api.getUpdateState()]).then(([settings, state]) => {
      if (!alive) return
      setConfig(settings)
      setUpdate((current) => current ?? state)
    }).catch((reason) => { if (alive) setError(errorMessage(reason)) })
    return () => { alive = false; unsubscribe() }
  }, [api])

  const setFeedback = useCallback((nextMessage: string, nextError = '') => {
    setMessage(nextMessage)
    setError(nextError)
  }, [])

  const run = useCallback(async (name: string, action: () => Promise<void>) => {
    setBusy(name)
    setMessage('')
    setError('')
    try {
      await action()
      return true
    } catch (reason) {
      setError(errorMessage(reason))
      return false
    } finally {
      setBusy('')
    }
  }, [])

  const savePreferences = useCallback(async (patch: Partial<DesktopPreferences>) => {
    if (!api || !config) return { ok: false, error: '桌面服务尚未就绪' }
    setBusy('save')
    setMessage('')
    setError('')
    const payload: DesktopPreferences = {
      relayUrl: config.relayUrl,
      updateUrl: config.updateUrl,
      autoCheckUpdates: config.autoCheckUpdates,
      aiMode: config.aiMode === 'custom' ? 'custom' : 'relay',
      customProvider: config.customProvider === 'openai' ? 'openai' : 'bailian',
      customBaseUrl: config.customBaseUrl ?? '',
      customModel: config.customModel ?? '',
      ...patch,
    }
    try {
      const result = await api.saveSettings(payload)
      if (!result.ok) throw Error(result.error || '保存失败')
      setConfig(result.settings)
      setMessage(result.restarted ? '设置已保存，本地服务已重启' : '设置已保存')
      if (result.restarted) window.dispatchEvent(new CustomEvent('attention:desktop-restarted'))
      return { ok: true, restarted: result.restarted }
    } catch (reason) {
      const text = errorMessage(reason)
      setError(text)
      return { ok: false, error: text }
    } finally {
      setBusy('')
    }
  }, [api, config])

  const openDataDir = useCallback(() => {
    if (!api) return
    void run('open', async () => {
      await api.openDataDir()
      setMessage('已打开本地数据目录')
    })
  }, [api, run])

  const checkUpdates = useCallback(() => {
    if (!api) return
    void run('check', async () => { setUpdate(await api.checkForUpdates()) })
  }, [api, run])

  const downloadUpdate = useCallback(() => {
    if (!api) return
    void run('download', async () => { setUpdate(await api.downloadUpdate()) })
  }, [api, run])

  const installAndRestart = useCallback(() => {
    if (!api) return
    void run('install', async () => {
      const result = await api.installAndRestart()
      if (!result.ok) throw Error(result.error || '安装失败')
      setMessage('正在重启并安装更新')
    })
  }, [api, run])

  const value = useMemo<DesktopBridgeValue>(() => ({
    api, config, update, busy, message, error, setFeedback, savePreferences, run,
    openDataDir, checkUpdates, downloadUpdate, installAndRestart,
  }), [api, config, update, busy, message, error, setFeedback, savePreferences, run,
    openDataDir, checkUpdates, downloadUpdate, installAndRestart])

  return <DesktopBridgeContext.Provider value={value}>{children}</DesktopBridgeContext.Provider>
}

export function useDesktopBridge(): DesktopBridgeValue {
  const value = useContext(DesktopBridgeContext)
  if (!value) throw new Error('useDesktopBridge outside DesktopBridgeProvider')
  return value
}
