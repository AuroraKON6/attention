import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DesktopAuthRedeemFailure, DesktopAuthResult, DesktopAuthState, DesktopAuthUser,
  DesktopSettings, Preferences, UpdateState } from './types'
import type { ControllerDeps } from './controllerTypes'
import type { SidecarSync } from './sidecarSync'
import { apply, authServer, authTokenForServer, resolveUpdateFeed, tokenOriginFor } from './config'
import { isDisabledResponse, userFromResponse } from './authClient'
import { validVersion, newer } from './updater'
import type { AuthHttpResult, AuthRequestInit } from './authClient'

export type OfflineReason = 'network' | 'timeout' | 'server_5xx' | null

export interface OfflineCrypto {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface OfflineSnapshot {
  user_id: string
  display_name: string
  role: string
  plan: 'free' | 'pro'
  plan_until: string | null
  ai_unlimited: boolean
  auth_origin: string
  verified_at: string
  snapshot_id: string
}

interface Envelope {
  version: 1
  key: string
  payload: string
  hmac: string
}

const fields = ['ai_unlimited', 'auth_origin', 'display_name', 'plan', 'plan_until', 'role',
  'snapshot_id', 'user_id', 'verified_at'] as const

function canonical(value: OfflineSnapshot): string {
  const ordered = Object.fromEntries(fields.map(field => [field, value[field]]))
  return JSON.stringify(ordered)
}

function validSnapshot(raw: unknown): OfflineSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (typeof value.user_id !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,127}$/.test(value.user_id) ||
      typeof value.display_name !== 'string' || !value.display_name || typeof value.role !== 'string' ||
      (value.plan !== 'free' && value.plan !== 'pro') ||
      (value.plan_until !== null && typeof value.plan_until !== 'string') ||
      typeof value.ai_unlimited !== 'boolean' || typeof value.auth_origin !== 'string' ||
      typeof value.verified_at !== 'string' || !Number.isFinite(Date.parse(value.verified_at)) ||
      typeof value.snapshot_id !== 'string' || value.snapshot_id.length < 16) return null
  return {
    user_id: value.user_id, display_name: value.display_name, role: value.role, plan: value.plan,
    plan_until: value.plan_until, ai_unlimited: value.ai_unlimited, auth_origin: value.auth_origin,
    verified_at: value.verified_at, snapshot_id: value.snapshot_id,
  }
}

export function snapshotUser(snapshot: OfflineSnapshot): DesktopAuthUser {
  return {
    user_id: snapshot.user_id, display_name: snapshot.display_name, role: snapshot.role,
    plan: snapshot.plan, plan_until: snapshot.plan_until, ai_unlimited: snapshot.ai_unlimited,
  }
}

export function failureReason(status: number, code?: string): OfflineReason {
  if (status >= 500 && status <= 599) return 'server_5xx'
  if (status !== 0) return null
  return code === 'timeout' ? 'timeout' : 'network'
}

/** The plaintext identity and its random HMAC key exist only inside safeStorage envelopes. */
export class OfflineIdentityStore {
  readonly path: string
  constructor(directory: string, private crypto: OfflineCrypto) {
    this.path = join(directory, 'offline-identity.json')
  }

  async save(user: DesktopAuthUser, origin: string, verifiedAt = new Date()): Promise<void> {
    if (!this.crypto.isEncryptionAvailable() || !origin) throw Error('离线身份保护不可用')
    const snapshot: OfflineSnapshot = {
      user_id: user.user_id, display_name: user.display_name, role: user.role, plan: user.plan,
      plan_until: user.plan_until ?? null, ai_unlimited: user.ai_unlimited === true,
      auth_origin: origin, verified_at: verifiedAt.toISOString(), snapshot_id: randomUUID(),
    }
    const payload = canonical(snapshot)
    const key = randomBytes(32)
    const envelope: Envelope = {
      version: 1,
      key: this.crypto.encryptString(key.toString('base64')).toString('base64'),
      payload: this.crypto.encryptString(payload).toString('base64'),
      hmac: createHmac('sha256', key).update(payload).digest('base64'),
    }
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    const temporary = this.path + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temporary, JSON.stringify(envelope), { mode: 0o600, flag: 'wx' })
      await chmod(temporary, 0o600)
      await rename(temporary, this.path)
    } finally { await rm(temporary, { force: true }) }
  }

  async load(origin: string): Promise<OfflineSnapshot | null> {
    try {
      if (!this.crypto.isEncryptionAvailable() || !origin) return null
      const raw: unknown = JSON.parse(await readFile(this.path, 'utf8'))
      if (!raw || typeof raw !== 'object') return null
      const envelope = raw as Partial<Envelope>
      if (envelope.version !== 1 || typeof envelope.key !== 'string' ||
          typeof envelope.payload !== 'string' || typeof envelope.hmac !== 'string') return null
      const key = Buffer.from(this.crypto.decryptString(Buffer.from(envelope.key, 'base64')), 'base64')
      if (key.length !== 32) return null
      const payload = this.crypto.decryptString(Buffer.from(envelope.payload, 'base64'))
      const expected = createHmac('sha256', key).update(payload).digest()
      const actual = Buffer.from(envelope.hmac, 'base64')
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null
      const snapshot = validSnapshot(JSON.parse(payload))
      return snapshot && snapshot.auth_origin === origin && canonical(snapshot) === payload ? snapshot : null
    } catch { return null }
  }

  async clear(): Promise<void> { await rm(this.path, { force: true }) }
}

export interface OfflineControllerHost {
  prefs: Preferences
  activeUser: DesktopAuthUser | null
  offline: boolean
  lastOfflineReason: OfflineReason
  offlineSince: string | null
  snapshotRevoked: boolean
  inFlight: boolean
  redeeming: boolean
  pendingRevalidate: boolean
  authEpoch: number
  authStateSeq: number
  lastCommittedAuthStateSeq: number
  mandatoryFloorDirty: boolean
  sidecarSync: SidecarSync
  deps: ControllerDeps
  enqueueWrite<T>(task: () => Promise<T>): Promise<T>
  authRequest(path: string, init?: AuthRequestInit): Promise<AuthHttpResult>
  withoutAuth(prefs: Preferences): Preferences
  lockUpdater(minVersion: string): Promise<void>
  saveSnapshot(user: DesktopAuthUser): Promise<void>
  clearSnapshot(): Promise<void>
  restartService(prefs: Preferences): Promise<void>
  clearSession(): Promise<void>
  flushPendingSidecarSync(): Promise<boolean>
  authState(options?: { suppressSuccessBroadcast?: boolean }): Promise<DesktopAuthState>
  authFailure(error: string, status?: number, code?: string, retryAfter?: number): DesktopAuthResult
  stateSnapshot(server: string): Promise<DesktopAuthState>
  settingsSnapshot(): DesktopSettings
  persistMandatoryFloor(): Promise<void>
  enforceMandatory(state?: UpdateState): Promise<void>
}

export async function bootAuth(host: OfflineControllerHost): Promise<void> {
  host.authEpoch += 1
  host.prefs = await host.deps.store.load()
  host.activeUser = null
  host.offline = false
  host.offlineSince = null
  host.lastOfflineReason = null
  host.snapshotRevoked = false
  host.mandatoryFloorDirty = false
  const pinned = host.prefs.mandatoryMinVersion
  if (pinned) {
    if (!validVersion(pinned) || !newer(pinned, host.deps.meta.appVersion)) {
      host.prefs = { ...host.prefs, mandatoryMinVersion: '' }
      try { await host.deps.store.save(host.prefs) } catch { /* upgraded app stays unlocked */ }
    } else await host.lockUpdater(pinned)
  }
  if (!host.prefs.authToken) {
    await host.clearSnapshot()
    return
  }
  let target = ''
  try { target = authServer(host.prefs) } catch { /* invalid stored URL never receives the token */ }
  const boundToken = target ? authTokenForServer(host.prefs, target) : undefined
  if (!boundToken) {
    host.prefs = host.withoutAuth(host.prefs)
    await host.clearSnapshot()
    try { await host.deps.store.save(host.prefs) } catch { /* keep running fail-closed */ }
    return
  }
  const res = await host.authRequest('/auth/me', { method: 'GET', token: boundToken, timeout: 4000 })
  const user = res.ok ? userFromResponse(res.data) : null
  if (user) {
    host.activeUser = user
    await host.saveSnapshot(user)
  } else if (res.ok || res.status === 401 || res.status === 403) {
    host.prefs = host.withoutAuth(host.prefs)
    await host.clearSnapshot()
    try { await host.deps.store.save(host.prefs) } catch { /* keep running fail-closed */ }
  } else host.lastOfflineReason = failureReason(res.status, res.code)
}

export async function authLogout(host: OfflineControllerHost): Promise<DesktopAuthState> {
  if (host.deps.updater.locking) throw Error('请等待当前操作完成')
  host.inFlight = true
  host.authEpoch += 1
  try {
    await host.enqueueWrite(async () => {
      try {
        let server = ''
        try { server = authServer(host.prefs) } catch { /* invalid server gets no token */ }
        const token = server ? authTokenForServer(host.prefs, server) : undefined
        if (token) await host.authRequest('/auth/logout', { method: 'POST', token, timeout: 4000 })
        await host.clearSession()
      } finally { host.inFlight = false }
    })
    return await host.authState()
  } finally {
    host.inFlight = false
    if (host.sidecarSync.pending) await host.flushPendingSidecarSync()
  }
}

export async function uiPrefsLoad(host: OfflineControllerHost, userId: string): Promise<unknown> {
  if (!host.deps.uiPrefs) throw Error('界面偏好存储不可用')
  const active = host.activeUser?.user_id
  if (!active) return {}
  if (userId !== active) throw Error('无权访问其他账号的界面偏好')
  return host.deps.uiPrefs.load(userId)
}

export async function uiPrefsSave(host: OfflineControllerHost, userId: string, data: unknown): Promise<{ ok: true }> {
  if (!host.deps.uiPrefs) throw Error('界面偏好存储不可用')
  const active = host.activeUser?.user_id
  if (!active) throw Error('请先登录后再保存界面偏好')
  if (userId !== active) throw Error('无权修改其他账号的界面偏好')
  await host.deps.uiPrefs.save(userId, data)
  return { ok: true }
}

export async function authRedeem(host: OfflineControllerHost, raw: string): Promise<DesktopAuthUser | DesktopAuthRedeemFailure> {
  if (!host.activeUser || !host.prefs.authToken) throw Error('请先登录后再激活')
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 256) throw Error('激活码无效')
  if (host.inFlight || host.deps.updater.locking) throw Error('请等待当前操作完成')
  host.inFlight = true
  host.redeeming = true
  let redeemCommitted = false
  const seq = ++host.authStateSeq
  const epoch = host.authEpoch
  try {
    let server = ''
    try { server = authServer(host.prefs) } catch { /* invalid server below */ }
    const token = server ? authTokenForServer(host.prefs, server) : undefined
    if (!token) {
      await host.clearSession()
      throw Error('登录已失效，请重新登录')
    }
    const res = await host.authRequest('/auth/redeem', { method: 'POST', body: { code: raw.trim() }, token })
    const disabled = res.ok && isDisabledResponse(res.data)
    if (!res.ok || disabled) {
      if (res.status === 401 || disabled) {
        await host.enqueueWrite(async () => {
          if (host.authEpoch !== epoch || host.prefs.authToken !== token || seq < host.lastCommittedAuthStateSeq) return
          host.lastCommittedAuthStateSeq = seq
          await host.clearSession()
        })
        throw Error(disabled ? '账号已停用，请联系管理员' : (res.detail ?? '登录已失效，请重新登录'))
      }
      throw Error(res.detail ?? '激活失败，请稍后重试')
    }
    const data = res.data && typeof res.data === 'object' ? res.data as Record<string, unknown> : {}
    const user = userFromResponse(data)
    if (!user) throw Error('认证服务响应无效')
    await host.enqueueWrite(async () => {
      if (host.authEpoch !== epoch || host.prefs.authToken !== token || !host.activeUser || seq < host.lastCommittedAuthStateSeq) {
        throw Error('登录状态已变更，请重新登录')
      }
      host.lastCommittedAuthStateSeq = seq
      host.activeUser = user
      if (host.deps.offlineIdentity) await host.saveSnapshot(user)
      if (host.sidecarSync.needs(host.prefs)) await host.sidecarSync.reconcile(host.prefs)
    })
    redeemCommitted = true
  } finally {
    host.inFlight = false
    host.redeeming = false
    const revalidate = host.pendingRevalidate
    host.pendingRevalidate = false
    if (revalidate) { try { await host.authState({ suppressSuccessBroadcast: redeemCommitted }) } catch { /* best effort */ } }
    if (host.sidecarSync.pending) await host.flushPendingSidecarSync()
  }
  if (host.authEpoch !== epoch || !host.activeUser) {
    return { ok: false, error: '会话已失效，请重新登录', errorCode: 'session_expired', errorStatus: 401 }
  }
  const current = host.activeUser
  queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => host.deps.broadcast())))
  return current
}

export async function authSetServer(host: OfflineControllerHost, raw: string): Promise<DesktopAuthState> {
  if (typeof raw !== 'string' || raw.length > 512) throw Error('认证服务器地址无效')
  if (host.inFlight || host.deps.updater.locking) throw Error('请等待当前操作完成')
  let normalized: string
  try { normalized = apply(host.prefs, { authServerUrl: raw }).authServerUrl ?? '' }
  catch (error) { throw Error(error instanceof Error ? error.message : '认证服务器地址无效') }
  const changed = normalized !== (host.prefs.authServerUrl ?? '')
  const fillRelay = !host.prefs.relayUrl && Boolean(normalized)
  if (!changed && !fillRelay) return host.authState()
  host.inFlight = true
  try {
    await host.enqueueWrite(async () => {
      const previousPrefs = host.prefs
      const previousUser = host.activeUser
      const previousFeed = resolveUpdateFeed(previousPrefs)
      let next: Preferences
      try {
        const patch: Partial<Preferences> = { authServerUrl: normalized, authToken: '', authTokenOrigin: '' }
        if (fillRelay) {
          if (previousPrefs.relayToken) throw Error('服务器已变更，请重新填写或清除口令')
          patch.relayUrl = normalized
        }
        next = apply(previousPrefs, patch)
        await host.deps.store.save(next)
      } catch (error) {
        host.prefs = previousPrefs
        host.activeUser = previousUser
        throw error
      }
      host.prefs = next
      host.authEpoch += 1
      host.activeUser = null
      host.offline = false
      host.offlineSince = null
      host.lastOfflineReason = null
      host.sidecarSync.pending = false
      await host.clearSnapshot()
      try { await host.restartService(next) } catch { host.sidecarSync.pending = true }
      host.deps.broadcast()
      if (previousFeed !== resolveUpdateFeed(next)) {
        try { await host.deps.updater.reset() } catch { /* settings already committed */ }
      }
    })
    return await host.authState()
  } finally {
    host.inFlight = false
    if (host.sidecarSync.pending) await host.flushPendingSidecarSync()
  }
}

export async function saveSettings(host: OfflineControllerHost, patch: Partial<Preferences>): Promise<{
  ok: boolean; restarted: boolean; settings: DesktopSettings; error?: string
}> {
  if (host.inFlight || host.deps.updater.locking) {
    return { ok: false, restarted: false, settings: host.settingsSnapshot(), error: '请等待当前操作完成' }
  }
  host.inFlight = true
  return host.enqueueWrite(async () => {
    let restarted = false
    let committed = false
    let sourceChanged = false
    const wasMandatory = host.deps.updater.state.mandatory === true
    let previousPrefs = host.prefs
    let previousUser = host.activeUser
    try {
      await host.persistMandatoryFloor()
      previousPrefs = host.prefs
      previousUser = host.activeUser
      const rawPatch: Partial<Preferences> = { ...(patch && typeof patch === 'object' ? patch : {}) }
      delete rawPatch.authServerUrl
      delete rawPatch.authToken
      delete rawPatch.authTokenOrigin
      delete rawPatch.mandatoryMinVersion
      let safePatch: Partial<Preferences> = rawPatch
      if (wasMandatory) {
        const keys = Object.keys(rawPatch) as (keyof Preferences)[]
        const changedOther = keys.some(key => key !== 'updateUrl' &&
          rawPatch[key] !== undefined && rawPatch[key] !== previousPrefs[key])
        if (changedOther) {
          return { ok: false, restarted: false, settings: host.settingsSnapshot(),
            error: '强制更新期间仅允许修改更新源地址' }
        }
        if (rawPatch.updateUrl === undefined) {
          return { ok: true, restarted: false, settings: host.settingsSnapshot() }
        }
        safePatch = { updateUrl: rawPatch.updateUrl }
      }
      let oldAuthUrl = ''
      try { oldAuthUrl = authServer(previousPrefs) } catch { oldAuthUrl = '' }
      let pinned = previousPrefs
      if (previousPrefs.authToken && !(previousPrefs.authTokenOrigin ?? '')) {
        const origin = tokenOriginFor(previousPrefs) || oldAuthUrl
        if (origin) {
          try { pinned = apply(previousPrefs, { authTokenOrigin: origin }) } catch { pinned = previousPrefs }
        }
      }
      let next = apply(pinned, safePatch)
      let nextAuthUrl = ''
      try { nextAuthUrl = authServer(next) } catch { nextAuthUrl = '' }
      const cleared = Boolean(previousPrefs.authToken) && nextAuthUrl !== oldAuthUrl
      if (cleared) next = host.withoutAuth(next)
      sourceChanged = nextAuthUrl !== oldAuthUrl
      const previousFeed = resolveUpdateFeed(previousPrefs)
      restarted = sourceChanged || next.relayUrl !== previousPrefs.relayUrl || next.relayToken !== previousPrefs.relayToken ||
        next.aiMode !== previousPrefs.aiMode || next.customProvider !== previousPrefs.customProvider ||
        next.customBaseUrl !== previousPrefs.customBaseUrl || next.customModel !== previousPrefs.customModel ||
        next.customApiKey !== previousPrefs.customApiKey
      if (sourceChanged) {
        await host.deps.store.save(next)
        host.prefs = next
        committed = true
        host.authEpoch += 1
        host.activeUser = null
        host.offline = false
        host.offlineSince = null
        host.lastOfflineReason = null
        host.sidecarSync.pending = false
        await host.clearSnapshot()
        try { await host.restartService(next) } catch { host.sidecarSync.pending = true }
      } else {
        if (restarted) await host.restartService(next)
        await host.deps.store.save(next)
        host.prefs = next
        committed = true
      }
      if (host.mandatoryFloorDirty &&
          (next.mandatoryMinVersion ?? '') === (previousPrefs.mandatoryMinVersion ?? '')) host.mandatoryFloorDirty = false
      if (host.deps.updater.state.mandatory === true) await host.persistMandatoryFloor()
      if (sourceChanged) host.deps.broadcast()
      if (previousFeed !== resolveUpdateFeed(host.prefs) || next.updateUrl !== previousPrefs.updateUrl) {
        await host.persistMandatoryFloor()
        try { await host.deps.updater.reset({ preserveMandatory: true }) } catch { /* settings already committed */ }
        await host.persistMandatoryFloor()
        try {
          const checked = await host.deps.updater.check(resolveUpdateFeed(host.prefs))
          await host.enforceMandatory(checked)
        } catch { /* settings already committed */ }
      } else {
        try { await host.enforceMandatory() } catch { /* settings already committed */ }
      }
      if (host.sidecarSync.pending) await host.sidecarSync.reconcile(host.prefs)
      return { ok: true, restarted, settings: host.settingsSnapshot() }
    } catch (error) {
      if (committed) return { ok: true, restarted, settings: host.settingsSnapshot() }
      host.prefs = previousPrefs
      host.activeUser = previousUser
      if (restarted && !sourceChanged) {
        try { await host.restartService(previousPrefs) } catch { /* keep running best effort */ }
      }
      return { ok: false, restarted: false, settings: host.settingsSnapshot(), error: (error as Error).message }
    } finally { host.inFlight = false }
  })
}
