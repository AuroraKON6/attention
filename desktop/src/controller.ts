import {
  apply, authServer, authTokenForServer, DEFAULT_AUTH_SERVER, defaults, previewSecret,
  resolveUpdateFeed, testAi, testRelay, tokenOriginFor,
} from './config'
import {
  authFailureResult, isDisabledResponse, parseAuthConfig, parsePasswordLogin, parseSendCode, parseVerifyFields,
  passwordLoginFailure, requestAuth, userFromResponse,
} from './authClient'
import type { AuthHttpResult, AuthRequestInit } from './authClient'
import { authUserChanged, SidecarSync, snapshotFor } from './sidecarSync'
import { enforceMandatoryFlow, lockUpdaterFlow, persistMandatoryFlow } from './mandatoryFlow'
import {
  authLogout as logout, authRedeem as redeem, authSetServer as setServer, bootAuth as boot,
  failureReason, saveSettings as storeSettings, snapshotUser, uiPrefsLoad as loadUiPrefs, uiPrefsSave as saveUiPrefs,
} from './offlineIdentity'
import type { OfflineReason } from './offlineIdentity'
import type { ControllerDeps } from './controllerTypes'
import type {
  DesktopAuthPasswordInput, DesktopAuthResponse, DesktopAuthResult, DesktopAuthSendCodeInput, DesktopAuthState,
  DesktopAuthRedeemFailure, DesktopAuthUser, DesktopAuthVerifyInput, DesktopSettings, Preferences, RelayTestInput, RelayTestResult, SecretKind, UpdateState,
} from './types'

export { feed, resolveUpdateFeed } from './config'
export type { ControllerDeps, SettingsMeta, SettingsStore, SidecarDriver, UiPrefsDriver, UpdaterDriver } from './controllerTypes'

const REVALIDATE_WINDOW = 15_000

/** Main-process session/settings controller shared by the Electron shell and unit tests. */
export class DesktopController {
  prefs: Preferences = { ...defaults }
  activeUser: DesktopAuthUser | null = null
  offline = false
  lastOfflineReason: OfflineReason = null
  offlineSince: string | null = null
  snapshotRevoked = false
  inFlight = false
  authEpoch = 0
  authStateSeq = 0
  lastCommittedAuthStateSeq = 0
  pendingRevalidate = false
  redeeming = false
  writeQueue: Promise<unknown> = Promise.resolve()
  mandatoryFloorDirty = false
  sidecarSync: SidecarSync
  revalidation: { epoch: number; token: string; server: string; at: number; active: boolean; promise: Promise<void> } | null = null

  constructor(public deps: ControllerDeps) {
    this.sidecarSync = new SidecarSync({ target: prefs => snapshotFor(this.startUser(), Boolean(this.startToken(prefs)), this.offline),
      blocked: () => this.deps.updater.locking || this.deps.updater.state.mandatory === true, restart: prefs => this.restartService(prefs) })
  }

  /** Serialize disk/session writers so a stale writer can never restore a cleared token. */
  enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task)
    this.writeQueue = run.then(() => undefined, () => undefined)
    return run
  }

  get preferences(): Preferences { return this.prefs }
  get user(): DesktopAuthUser | null { return this.activeUser }
  get saving(): boolean { return this.inFlight }

  settingsSnapshot(): DesktopSettings {
    const { relayToken, customApiKey, authToken, authServerUrl, authTokenOrigin, mandatoryMinVersion, ...rest } = this.prefs
    void relayToken; void customApiKey; void authToken; void authServerUrl; void authTokenOrigin; void mandatoryMinVersion
    return { ...rest, relayToken: '', hasRelayToken: !!this.prefs.relayToken, relayTokenPreview: previewSecret(this.prefs.relayToken),
      hasCustomApiKey: !!this.prefs.customApiKey, customApiKeyPreview: previewSecret(this.prefs.customApiKey), ...this.deps.meta }
  }

  withoutAuth(prefs: Preferences): Preferences {
    try { return apply(prefs, { authToken: '', authTokenOrigin: '' }) }
    catch { return { ...prefs, authToken: '', authTokenOrigin: '' } }
  }

  /** Sidecar token is handed over only when the session is verified and still matches the sidecar target. */
  startToken(prefs: Preferences): string | undefined {
    if (this.deps.updater.state.mandatory === true || this.offline) return undefined
    if (!this.activeUser || !prefs.authToken) return undefined
    const target = (prefs.relayUrl || prefs.authServerUrl || DEFAULT_AUTH_SERVER).replace(/\/+$/, '')
    return tokenOriginFor(prefs) === target ? prefs.authToken : undefined
  }

  /** Trusted unlimited-AI identity reaches the embedded sidecar only from verified main-process state. */
  startUser(): DesktopAuthUser | undefined {
    if (this.deps.updater.state.mandatory === true) return undefined
    if (this.offline && this.activeUser) return { ...this.activeUser, ai_unlimited: false }
    return this.activeUser ?? undefined
  }

  lockUpdater(minVersion: string): Promise<void> { return lockUpdaterFlow(this.deps, minVersion) }

  async persistMandatoryFloor(): Promise<void> {
    const next = await persistMandatoryFlow(this.deps, this.prefs, this.mandatoryFloorDirty)
    this.prefs = next.prefs; this.mandatoryFloorDirty = next.dirty
  }

  /** Persist a mandatory target and keep any local floor locked; callers run inside writeQueue. */
  async enforceMandatory(state?: UpdateState): Promise<void> {
    const next = await enforceMandatoryFlow(this.deps, this.prefs, this.mandatoryFloorDirty, state)
    this.prefs = next.prefs; this.mandatoryFloorDirty = next.dirty
  }

  authRequest(path: string, init: AuthRequestInit = {}): Promise<AuthHttpResult> {
    return requestAuth(this.prefs, this.deps.fetch, path, init)
  }

  async saveSnapshot(user: DesktopAuthUser): Promise<void> {
    if (!this.deps.offlineIdentity) return
    try {
      await this.deps.offlineIdentity.save(user, authServer(this.prefs))
      this.snapshotRevoked = false
    } catch { /* A verified online session remains usable without offline eligibility. */ }
  }

  async clearSnapshot(): Promise<void> {
    this.snapshotRevoked = true
    if (this.deps.offlineIdentity) await this.deps.offlineIdentity.clear()
  }

  basicState(server: string, canEnterOffline = false): DesktopAuthState {
    return {
      loggedIn: Boolean(this.activeUser), mode: this.offline ? 'offline' : 'online', user: this.activeUser,
      canEnterOffline, offlineReason: this.lastOfflineReason, offlineSince: this.offlineSince, authServerUrl: server,
    }
  }

  async stateSnapshot(server: string): Promise<DesktopAuthState> {
    const canEnterOffline = Boolean(this.deps.offlineIdentity && await this.deps.offlineIdentity.load(server))
    return this.basicState(server, canEnterOffline)
  }

  private async revalidateUser(epoch: number, seq: number, seenUser: DesktopAuthUser, token: string, suppressSuccessBroadcast: boolean): Promise<void> {
    const res = token
      ? await this.authRequest('/auth/me', { method: 'GET', token, timeout: 3000 })
      : { ok: false, status: 401, data: null, code: undefined }
    const user = res.ok ? userFromResponse(res.data) : null
    if (user) {
      await this.enqueueWrite(async () => {
        if (this.authEpoch !== epoch || this.prefs.authToken !== token || seq < this.lastCommittedAuthStateSeq) return
        this.lastCommittedAuthStateSeq = seq
        const changed = authUserChanged(this.activeUser, user) || this.offline
        this.activeUser = user
        this.offline = false
        this.offlineSince = null
        this.lastOfflineReason = null
        if (this.deps.offlineIdentity) await this.saveSnapshot(user)
        if (this.sidecarSync.needs(this.prefs)) await this.sidecarSync.reconcile(this.prefs)
        if (changed && !suppressSuccessBroadcast) this.deps.broadcast()
      })
    } else if (res.status === 401 || res.status === 403 || res.ok) {
      await this.invalidateSession(seenUser, epoch, token, seq)
    } else {
      const reason = failureReason(res.status, res.code)
      if (reason) await this.enqueueWrite(async () => {
        if (this.authEpoch === epoch && this.prefs.authToken === token) this.lastOfflineReason = reason
      })
    }
  }

  async authState(options: { suppressSuccessBroadcast?: boolean; force?: boolean } = {}): Promise<DesktopAuthState> {
    let server = ''
    try { server = authServer(this.prefs) } catch { /* invalid stored URL is withheld */ }
    const seenUser = this.activeUser
    if (seenUser && !this.inFlight) {
      const epoch = this.authEpoch
      const boundToken = server ? authTokenForServer(this.prefs, server) : undefined
      const token = boundToken ?? ''
      const cached = this.revalidation
      const same = Boolean(cached && cached.epoch === epoch && cached.token === token && cached.server === server)
      if (cached && same && (cached.active || (!options.force && Date.now() - cached.at < REVALIDATE_WINDOW))) {
        await cached.promise
      } else {
        const seq = ++this.authStateSeq
        const entry = { epoch, token, server, at: Date.now(), active: true, promise: Promise.resolve() }
        entry.promise = this.revalidateUser(epoch, seq, seenUser, token, Boolean(options.suppressSuccessBroadcast))
          .finally(() => { if (this.revalidation === entry) entry.active = false })
        this.revalidation = entry
        await entry.promise
      }
    } else if (this.redeeming) this.pendingRevalidate = true
    if (this.sidecarSync.pending) await this.flushPendingSidecarSync()
    const eligible = Boolean(!this.activeUser && !this.offline && this.lastOfflineReason && this.prefs.authToken &&
      !this.snapshotRevoked && server && this.deps.offlineIdentity)
    const state = eligible ? await this.stateSnapshot(server) : this.basicState(server)
    if (!this.activeUser && !this.offline) {
      const res = await this.authRequest('/auth/config', { method: 'GET', timeout: 3000 })
      if (res.ok) Object.assign(state, parseAuthConfig(res.data))
    }
    return state
  }

  async authEnterOffline(): Promise<DesktopAuthState> {
    return this.enqueueWrite(async () => {
      let server = ''
      try { server = authServer(this.prefs) } catch { /* fail closed */ }
      if (this.activeUser || !this.lastOfflineReason || !server || !this.prefs.authToken ||
          this.snapshotRevoked || !this.deps.offlineIdentity) throw Error('当前无法进入离线模式')
      const snapshot = await this.deps.offlineIdentity.load(server)
      if (!snapshot) throw Error('本机离线身份无效')
      this.activeUser = snapshotUser(snapshot)
      this.offline = true
      this.offlineSince = new Date().toISOString()
      this.authEpoch += 1
      try { await this.restartService(this.prefs) }
      catch (error) {
        this.activeUser = null; this.offline = false; this.offlineSince = null
        throw error
      }
      const state = this.basicState(server)
      this.deps.broadcast()
      return state
    })
  }

  async authRetryOnline(): Promise<DesktopAuthState> { return this.authState({ force: true }) }

  async applyStagedBackup(candidateId: string) {
    if (!this.activeUser || !this.deps.applyStagedBackup) throw Error('当前无法应用恢复')
    return this.enqueueWrite(() => this.deps.applyStagedBackup!(candidateId, this.activeUser!.user_id))
  }

  authFailure(error: string, errorStatus?: number, errorCode?: string, retryAfter?: number): DesktopAuthResult {
    return authFailureResult(this.prefs, this.activeUser, error, errorStatus, errorCode, retryAfter)
  }

  async bootAuth(): Promise<void> { await boot(this) }

  async startSidecar(prefs: Preferences): Promise<void> {
    const token = this.startToken(prefs), user = this.startUser()
    await this.deps.sidecar.start(prefs, token, user, this.offline)
    this.sidecarSync.markStarted(user, Boolean(token), this.offline)
  }

  async startService(): Promise<void> { await this.startSidecar(this.prefs) }

  async restartService(prefs: Preferences): Promise<void> {
    await this.deps.sidecar.stop()
    this.sidecarSync.markRestarting()
    await this.startSidecar(prefs)
  }

  async _restartSidecarUnlocked(): Promise<boolean> {
    return this.sidecarSync.pending ? this.sidecarSync.reconcile(this.prefs) : false
  }

  async flushPendingSidecarSync(): Promise<boolean> {
    return this.enqueueWrite(() => this._restartSidecarUnlocked())
  }

  /** Runtime 401/403 cleanup: queued with all writes; stale epochs/tokens/seq are discarded inside the queue. */
  invalidateSession(seenUser: DesktopAuthUser, epoch: number, token: string, seq: number): Promise<void> {
    return this.enqueueWrite(async () => {
      if (this.authEpoch !== epoch || this.prefs.authToken !== token || seq < this.lastCommittedAuthStateSeq) return
      if (!this.activeUser || this.activeUser.user_id !== seenUser.user_id) return
      this.lastCommittedAuthStateSeq = seq
      this.authEpoch += 1
      this.activeUser = null
      this.offline = false
      this.offlineSince = null
      this.lastOfflineReason = null
      this.prefs = this.withoutAuth(this.prefs)
      await this.clearSnapshot()
      try { await this.deps.store.save(this.prefs) } catch { /* memory session cleared */ }
      if (this.deps.updater.locking || this.deps.updater.state.mandatory === true) this.sidecarSync.pending = true
      else { try { await this.restartService(this.prefs) } catch { this.sidecarSync.pending = true } }
      this.deps.broadcast()
    })
  }

  async clearSession(): Promise<void> {
    this.authEpoch += 1
    this.activeUser = null
    this.offline = false
    this.offlineSince = null
    this.lastOfflineReason = null
    this.sidecarSync.pending = false
    this.prefs = this.withoutAuth(this.prefs)
    await this.clearSnapshot()
    try { await this.deps.store.save(this.prefs) } catch { /* memory session cleared */ }
    try { await this.restartService(this.prefs) } catch { this.sidecarSync.pending = true }
    this.deps.broadcast()
  }

  async authConfig(): Promise<AuthHttpResult> {
    return this.authRequest('/auth/config', { method: 'GET', timeout: 5000 })
  }

  async authSendCode(input: DesktopAuthSendCodeInput): Promise<DesktopAuthResponse> {
    const parsed = parseSendCode(input)
    if (!parsed) return { ok: false, status: 400, data: null, detail: '请输入有效的邮箱或手机号' }
    return this.authRequest('/auth/send-code', { method: 'POST', body: parsed })
  }

  async loginWith(path: string, body: Record<string, unknown>, fallback: string,
    passwordMode = false): Promise<DesktopAuthResult> {
    this.inFlight = true
    return this.enqueueWrite(async () => {
      this.authEpoch += 1
      if (this.offline || !this.activeUser) {
        await this.clearSnapshot()
        this.lastOfflineReason = null
        if (this.prefs.authToken) {
          this.prefs = this.withoutAuth(this.prefs)
          try { await this.deps.store.save(this.prefs) } catch { /* memory session cleared */ }
        }
        this.activeUser = null
        this.offline = false
        this.offlineSince = null
        try { await this.restartService(this.prefs) } catch { this.sidecarSync.pending = true }
      }
      const previousPrefs = this.prefs
      const previousUser = this.activeUser
      try {
        const res = await this.authRequest(path, { method: 'POST', body })
        if (res.ok && isDisabledResponse(res.data)) {
          await this.clearSession()
          return this.authFailure('账号已停用', 403, 'account_disabled')
        }
        if (!res.ok) {
          if (passwordMode) {
            const failure = passwordLoginFailure(res.status, res.code)
            return this.authFailure(failure.error, res.status, failure.code, res.retryAfter)
          }
          return this.authFailure(res.detail ?? fallback, res.status || 400, res.code, res.retryAfter)
        }
        const data = res.data && typeof res.data === 'object' ? res.data as Record<string, unknown> : {}
        const token = typeof data.token === 'string' && /^[!-~]{16,4096}$/.test(data.token) ? data.token : ''
        const user = userFromResponse(data)
        if (!token || !user) return this.authFailure('认证服务响应无效', 502)
        let origin = ''
        try { origin = authServer(this.prefs) } catch { return this.authFailure('认证服务器地址无效', 502) }
        try {
          this.prefs = apply(this.prefs, { authToken: token, authTokenOrigin: origin })
        } catch {
          return this.authFailure('认证令牌格式无效', 502)
        }
        this.activeUser = user
        try {
          await this.deps.store.save(this.prefs)
          await this.restartService(this.prefs)
          await this.saveSnapshot(user)
        } catch (error) {
          this.prefs = previousPrefs
          this.activeUser = previousUser
          try { await this.deps.store.save(this.prefs) } catch { /* keep running */ }
          try { await this.restartService(this.prefs) } catch { /* restored best effort */ }
          return this.authFailure(error instanceof Error ? error.message : '登录会话保存失败', 500)
        }
        this.deps.broadcast()
        return { ...this.basicState(authServer(this.prefs)), loggedIn: true, user }
      } finally { this.inFlight = false }
    })
  }

  async authLogin(input: DesktopAuthVerifyInput): Promise<DesktopAuthResult> {
    if (this.inFlight || this.deps.updater.locking) return this.authFailure('请等待当前操作完成', 409)
    const fields = parseVerifyFields(input)
    if (!fields) return this.authFailure(input && typeof input === 'object' ? '请检查邮箱或手机号与验证码' : '请求参数无效', 400)
    const { identifier, code, purpose, displayName } = fields
    const body = { identifier, code, purpose, ...(purpose === 'register' && displayName ? { display_name: displayName.slice(0, 40) } : {}) }
    return this.loginWith('/auth/verify', body, '验证失败')
  }

  async authPasswordLogin(input: DesktopAuthPasswordInput | string, password?: string): Promise<DesktopAuthResult> {
    if (this.inFlight || this.deps.updater.locking) return this.authFailure('请等待当前操作完成', 409)
    const fields = parsePasswordLogin(typeof input === 'string' ? { identifier: input, password } : input)
    if (!fields) return this.authFailure('请输入有效的账号和密码', 400)
    return this.loginWith('/auth/password-login', { identifier: fields.identifier, password: fields.password }, '账号或密码错误', true)
  }

  async authRedeem(raw: string): Promise<DesktopAuthUser | DesktopAuthRedeemFailure> { return redeem(this, raw) }
  async authLogout(): Promise<DesktopAuthState> { return logout(this) }
  async authSetServer(raw: string): Promise<DesktopAuthState> { return setServer(this, raw) }

  async saveSettings(patch: Partial<Preferences>) { return storeSettings(this, patch) }
  async uiPrefsLoad(userId: string): Promise<unknown> { return loadUiPrefs(this, userId) }
  async uiPrefsSave(userId: string, data: unknown): Promise<{ ok: true }> { return saveUiPrefs(this, userId, data) }

  async flushAfterUnlock(): Promise<void> {
    await this.flushPendingSidecarSync()
  }

  async checkForUpdates(): Promise<UpdateState> {
    if (this.inFlight) return this.deps.updater.state
    try {
      const state = await this.deps.updater.check(resolveUpdateFeed(this.prefs))
      await this.enqueueWrite(() => this.enforceMandatory(state))
      return this.deps.updater.state.mandatory === true ? this.deps.updater.state : state
    } finally { await this.flushAfterUnlock() }
  }

  async maybeAutoCheckUpdates(): Promise<UpdateState | undefined> {
    if (!this.prefs.autoCheckUpdates) return undefined
    try {
      const state = await this.deps.updater.check(resolveUpdateFeed(this.prefs))
      await this.enqueueWrite(() => this.enforceMandatory(state))
      return this.deps.updater.state.mandatory === true ? this.deps.updater.state : state
    } finally { await this.flushAfterUnlock() }
  }

  updateState(): UpdateState { return this.deps.updater.state }

  async openDataDir(): Promise<void> {
    if (!this.deps.openDataDir) throw Error('无法打开数据目录')
    await this.deps.openDataDir()
  }

  testRelay(input: RelayTestInput): Promise<RelayTestResult> {
    return (this.deps.testRelay ?? testRelay)(this.preferences, input)
  }

  testAi(input: RelayTestInput): Promise<RelayTestResult> {
    return (this.deps.testAi ?? testAi)(this.preferences, input)
  }

  revealSecret(kind: SecretKind): string {
    if (kind !== 'relay' && kind !== 'custom') throw Error('无效的密钥类型')
    return kind === 'relay' ? this.preferences.relayToken : this.preferences.customApiKey
  }

  async downloadUpdate(): Promise<UpdateState> {
    if (this.inFlight) return this.deps.updater.state
    try {
      const state = await this.deps.updater.download()
      await this.enqueueWrite(() => this.enforceMandatory(state))
      return this.deps.updater.state.mandatory === true ? this.deps.updater.state : state
    } finally { await this.flushAfterUnlock() }
  }

  async installUpdate(): Promise<{ ok: boolean; error?: string }> {
    if (this.inFlight || !this.deps.meta.packaged) return { ok: false, error: '请在安装版中完成设置后重试' }
    try {
      await this.deps.updater.install(this.deps.sidecar.pid ?? 0)
      if (this.deps.quit) setImmediate(() => this.deps.quit?.())
      return { ok: true }
    } catch (e) { return { ok: false, error: (e as Error).message } }
    finally { await this.flushAfterUnlock() }
  }
}
