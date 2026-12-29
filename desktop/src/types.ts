export type AiMode = 'relay' | 'custom'
export type CustomProvider = 'bailian' | 'openai'
export type SecretKind = 'relay' | 'custom'

export interface Preferences {
  relayUrl: string
  relayToken: string
  updateUrl: string
  autoCheckUpdates: boolean
  aiMode: AiMode
  customProvider: CustomProvider
  customBaseUrl: string
  customModel: string
  customApiKey: string
  authServerUrl?: string
  authToken?: string
  authTokenOrigin?: string
  /** Persisted mandatory-update floor; only the controller may set it. */
  mandatoryMinVersion?: string
}

export interface DesktopAuthUser {
  user_id: string
  username?: string | null
  email?: string | null
  phone?: string | null
  display_name: string
  role: string
  plan: 'free' | 'pro'
  plan_until?: string | null
  is_test?: boolean
  ai_unlimited?: boolean
}

export interface DesktopTestAccount {
  user_id?: string
  email?: string | null
  phone?: string | null
  display_name: string
  plan: string
  role?: string
}

export interface DesktopAuthState {
  loggedIn: boolean
  mode: 'online' | 'offline'
  canEnterOffline: boolean
  offlineReason: 'network' | 'timeout' | 'server_5xx' | null
  offlineSince: string | null
  authServerUrl: string
  user: DesktopAuthUser | null
  devOtp?: boolean
  testAccounts?: DesktopTestAccount[]
  passwordLoginEnabled?: boolean
  otpLoginEnabled?: boolean
  allowSelfRegister?: boolean
}

export interface DesktopAuthResult extends DesktopAuthState {
  error?: string
  errorStatus?: number
  errorCode?: string
  retryAfter?: number
}

export interface DesktopAuthResponse<T = unknown> {
  ok: boolean
  status: number
  data: T | null
  detail?: string
  code?: string
  retryAfter?: number
}

export interface DesktopAuthSendCodeInput {
  identifier: string
  purpose: 'login' | 'register'
}

export interface DesktopAuthVerifyInput extends DesktopAuthSendCodeInput {
  code: string
  display_name?: string
}

export interface DesktopAuthPasswordInput {
  identifier: string
  password: string
}

export interface DesktopSettings {
  relayUrl: string
  /** Always empty in snapshots; the saved token is only available via desktop:revealSecret. */
  relayToken: string
  hasRelayToken: boolean
  relayTokenPreview: string
  updateUrl: string
  autoCheckUpdates: boolean
  aiMode: AiMode
  customProvider: CustomProvider
  customBaseUrl: string
  customModel: string
  hasCustomApiKey: boolean
  customApiKeyPreview: string
  dataDir: string
  appVersion: string
  platform: 'darwin' | 'win32' | 'linux'
  arch: string
  packaged: boolean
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
  mandatory?: boolean
  minVersion?: string
  mandatoryReason?: string
  downloadUrl?: string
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
export interface DesktopAuthRedeemFailure {
  ok: false
  error: string
  errorCode: string
  errorStatus: number
}
export type MiniTimerPhase = 'ready' | 'focus' | 'paused' | 'break' | 'breakPaused' | 'done' | 'remote'
export interface MiniTimerSnapshot {
  phase: MiniTimerPhase
  remainingSec: number
  endAt: number | null
  running: boolean
  label: string
  theme: 'light' | 'dark'
}
export type MiniTimerControlAction = 'toggle' | 'reset'
export type MiniTimerSmallAction = MiniTimerControlAction | 'focusMain' | 'close'
export interface AttentionDesktopAPI {
  platform: 'darwin' | 'win32' | 'linux'
  setTitleBarTheme(theme: 'light' | 'dark'): Promise<'light' | 'dark'>
  getSettings(): Promise<DesktopSettings>
  saveSettings(patch: Partial<Preferences>): Promise<{ ok: boolean; restarted: boolean; settings: DesktopSettings; error?: string }>
  testRelay(input: RelayTestInput): Promise<RelayTestResult>
  testAi(input: RelayTestInput): Promise<RelayTestResult>
  revealSecret(kind: SecretKind): Promise<string>
  openDataDir(): Promise<void>
  getUpdateState(): Promise<UpdateState>
  checkForUpdates(): Promise<UpdateState>
  downloadUpdate(): Promise<UpdateState>
  installAndRestart(): Promise<{ ok: boolean; error?: string }>
  onUpdateState(listener: (state: UpdateState) => void): () => void
  authState(): Promise<DesktopAuthState>
  authConfig(): Promise<DesktopAuthResponse>
  authSetServer(url: string): Promise<DesktopAuthState>
  authSendCode(input: DesktopAuthSendCodeInput): Promise<DesktopAuthResponse>
  authVerify(input: DesktopAuthVerifyInput): Promise<DesktopAuthResult>
  authPasswordLogin(identifier: string, password: string): Promise<DesktopAuthResult>
  authRedeem(code: string): Promise<DesktopAuthUser | DesktopAuthRedeemFailure>
  authLogout(): Promise<DesktopAuthState>
  authEnterOffline(): Promise<DesktopAuthState>
  authRetryOnline(): Promise<DesktopAuthState>
  applyStagedBackup(candidateId: string): Promise<{ ok: true; manifest_sha256: string; restarted: true }>
  onAuthState(listener: (state: DesktopAuthState) => void): () => void
  uiPrefsLoad(userId: string): Promise<unknown>
  uiPrefsSave(userId: string, data: unknown): Promise<unknown>
  agentPickDirectory(): Promise<{ grantId: string; label: string } | null>
  agentRevoke(): Promise<void>
  miniTimerUpdate(snapshot: MiniTimerSnapshot): Promise<void>
  miniTimerOpen(): Promise<void>
  miniTimerClose(): Promise<void>
  onMiniTimerControl(listener: (action: MiniTimerControlAction) => void): () => void
}
