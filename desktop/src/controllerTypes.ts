import type {
  DesktopAuthUser, DesktopSettings, Preferences, RelayTestInput, RelayTestResult, UpdateState,
} from './types'
import type { OfflineIdentityStore } from './offlineIdentity'

export interface SettingsStore {
  load(): Promise<Preferences>
  save(prefs: Preferences): Promise<void>
}

export interface SidecarDriver {
  readonly pid?: number
  start(prefs: Preferences, authToken?: string, user?: DesktopAuthUser | null, offline?: boolean): Promise<void>
  stop(): Promise<void>
}

export interface UpdaterDriver {
  readonly locking: boolean
  state: UpdateState
  check(feedUrl: string): Promise<UpdateState> | UpdateState
  reset(options?: { preserveMandatory?: boolean }): Promise<unknown>
  pinFloor?(minVersion: string): void
  lockMandatory?(minVersion: string, reason?: string): UpdateState | Promise<UpdateState>
  download(): Promise<UpdateState>
  install(sidecarPid: number): Promise<unknown>
}

export interface UiPrefsDriver {
  load(userId: string): Promise<unknown>
  save(userId: string, data: unknown): Promise<unknown>
}

export type SettingsMeta = Pick<DesktopSettings, 'dataDir' | 'platform' | 'appVersion' | 'arch' | 'packaged'>

export interface ControllerDeps {
  store: SettingsStore
  updater: UpdaterDriver
  sidecar: SidecarDriver
  fetch: typeof fetch
  broadcast: () => void
  meta: SettingsMeta
  openDataDir?: () => Promise<void>
  testRelay?: (prefs: Preferences, input: RelayTestInput) => Promise<RelayTestResult>
  testAi?: (prefs: Preferences, input: RelayTestInput) => Promise<RelayTestResult>
  uiPrefs?: UiPrefsDriver
  quit?: () => void
  offlineIdentity?: OfflineIdentityStore
  applyStagedBackup?: (candidateId: string, userId: string) => Promise<{
    ok: true; manifest_sha256: string; restarted: true
  }>
}
