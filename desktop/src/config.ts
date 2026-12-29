import { safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { httpUrl, updateUrl as guardUpdateUrl, validVersion } from './updater'
import type { Preferences, RelayTestInput, RelayTestResult } from './types'

export const defaults: Preferences = {
  relayUrl: '', relayToken: '', updateUrl: '', autoCheckUpdates: true,
  aiMode: 'relay', customProvider: 'bailian', customBaseUrl: '', customModel: '', customApiKey: '',
  authServerUrl: '', authToken: '', authTokenOrigin: '', mandatoryMinVersion: '',
}

function normalizeDefaultAuthServer(raw: string): string {
  const value = raw.trim()
  if (!value || /[\s\x00-\x1f\\]/.test(value) || /[?#]/.test(value)) return ''
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    if (url.username || url.password || url.pathname !== '/' || url.port === '0') return ''
    return url.origin.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

export const DEFAULT_AUTH_SERVER = normalizeDefaultAuthServer(process.env.ATTENTION_DEFAULT_AUTH_SERVER ?? '')
export const DEFAULT_UPDATE_URL = 'https://github.com/AuroraKON6/attention-releases/releases/latest/download/latest.json'
export const LEGACY_AUTH_ORIGIN = 'http://127.0.0.1:8814'

/** Resolve the updater manifest: explicit override, custom relay, or the public GitHub feed. */
export function resolveUpdateFeed(prefs: Pick<Preferences, 'updateUrl' | 'relayUrl'>): string {
  if (prefs.updateUrl) return prefs.updateUrl
  if (prefs.relayUrl && prefs.relayUrl !== DEFAULT_AUTH_SERVER) return prefs.relayUrl + '/updates/latest.json'
  return DEFAULT_UPDATE_URL
}

export const feed = resolveUpdateFeed

export function authServer(prefs: Pick<Preferences, 'authServerUrl' | 'relayUrl'>): string {
  const raw = prefs.authServerUrl || prefs.relayUrl || DEFAULT_AUTH_SERVER
  if (!raw) return ''
  const url = httpUrl(raw).replace(/\/+$/, '')
  if (/[?#]/.test(url)) throw Error('认证服务器地址不能包含查询参数或锚点')
  return url
}

type TokenOriginPrefs = Pick<Preferences, 'authToken' | 'authTokenOrigin' | 'authServerUrl' | 'relayUrl'>

/** Origin that issued the stored auth token; legacy dual-empty configs bind to the local default. */
export function tokenOriginFor(prefs: TokenOriginPrefs): string {
  if (!prefs.authToken) return ''
  return (prefs.authTokenOrigin || prefs.authServerUrl || prefs.relayUrl || LEGACY_AUTH_ORIGIN).replace(/\/+$/, '')
}

/** Only present the auth token to the exact server that issued it. */
export function authTokenForServer(prefs: TokenOriginPrefs, server: string): string | undefined {
  if (!prefs.authToken) return undefined
  return tokenOriginFor(prefs) === server.replace(/\/+$/, '') ? prefs.authToken : undefined
}

export interface SecretStore {
  available(): boolean
  encrypt(value: string): string
  decrypt(value: string): string
}

export const keychain: SecretStore = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (value) => safeStorage.encryptString(value).toString('base64'),
  decrypt: (value) => safeStorage.decryptString(Buffer.from(value, 'base64')),
}

function field(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f]/.test(value)) throw Error('设置值无效')
  return value.trim()
}

function redact(text: string, ...secrets: string[]) {
  let clean = text
  for (const secret of secrets) if (secret) clean = clean.split(secret).join('***')
  return clean
}

export function previewSecret(value: string, prefix = 3, suffix = 4): string {
  const chars = Array.from(value ?? '')
  if (!chars.length) return ''
  if (chars.length <= 8) return '••••••••'
  const visiblePrefix = Math.max(0, Math.min(prefix, chars.length - suffix - 1))
  const visibleSuffix = Math.max(0, Math.min(suffix, chars.length - visiblePrefix - 1))
  return chars.slice(0, visiblePrefix).join('') + '••••••' + (visibleSuffix ? chars.slice(-visibleSuffix).join('') : '')
}

export function apply(old: Preferences, patch: Partial<Preferences>): Preferences {
  const raw = field(patch.relayUrl ?? old.relayUrl ?? '')
  const relayUrl = raw ? httpUrl(raw).replace(/\/+$/, '') : ''
  if (/[?#]/.test(relayUrl)) throw Error('中转地址不能包含查询参数或锚点')
  const update = field(patch.updateUrl ?? old.updateUrl ?? '')
  const updateUrl = update ? guardUpdateUrl(update) : ''
  const autoCheckUpdates = patch.autoCheckUpdates ?? old.autoCheckUpdates ?? true
  if (typeof autoCheckUpdates !== 'boolean') throw Error('自动更新选项无效')
  if (relayUrl !== (old.relayUrl ?? '') && (old.relayToken ?? '') && patch.relayToken === undefined)
    throw Error('服务器已变更，请重新填写或清除口令')
  const relayToken = field(patch.relayToken ?? old.relayToken ?? '')
  if (relayToken && !/^[!-~]+$/.test(relayToken)) throw Error('口令须为可见 ASCII 字符')

  const aiMode = patch.aiMode ?? old.aiMode ?? 'relay'
  if (aiMode !== 'relay' && aiMode !== 'custom') throw Error('AI 接入方式无效')
  const customProvider = patch.customProvider ?? old.customProvider ?? 'bailian'
  if (customProvider !== 'bailian' && customProvider !== 'openai') throw Error('自有 AI 服务商无效')
  const customRaw = field(patch.customBaseUrl ?? old.customBaseUrl ?? '')
  const customBaseUrl = customRaw ? httpUrl(customRaw).replace(/\/+$/, '') : ''
  if (/[?#]/.test(customBaseUrl)) throw Error('自有 AI 地址不能包含查询参数或锚点')
  const customModel = field(patch.customModel ?? old.customModel ?? '')
  if (customModel && !/^[A-Za-z0-9][A-Za-z0-9._:/-]*(?:\s*,\s*[A-Za-z0-9][A-Za-z0-9._:/-]*)*$/.test(customModel))
    throw Error('默认模型 ID 无效')
  const customApiKey = field(patch.customApiKey ?? old.customApiKey ?? '')
  if (customApiKey && !/^[!-~]+$/.test(customApiKey)) throw Error('API 密钥须为可见 ASCII 字符')

  const authRaw = field(patch.authServerUrl ?? old.authServerUrl ?? '')
  let authServerUrl = ''
  if (authRaw) {
    const url = httpUrl(authRaw).replace(/\/+$/, '')
    if (/[?#]/.test(url)) throw Error('认证服务器地址不能包含查询参数或锚点')
    authServerUrl = url
  }
  const authToken = field(patch.authToken ?? old.authToken ?? '')
  if (authToken && !/^[!-~]+$/.test(authToken)) throw Error('认证令牌格式无效')
  const authOriginRaw = field(patch.authTokenOrigin ?? old.authTokenOrigin ?? '')
  let authTokenOrigin = ''
  if (authOriginRaw) {
    const url = httpUrl(authOriginRaw).replace(/\/+$/, '')
    if (/[?#]/.test(url)) throw Error('认证令牌来源地址不能包含查询参数或锚点')
    authTokenOrigin = url
  }
  if (!authToken) authTokenOrigin = ''
  const mandatoryRaw = field(patch.mandatoryMinVersion ?? old.mandatoryMinVersion ?? '')
  if (mandatoryRaw && !validVersion(mandatoryRaw)) throw Error('最低版本号不符合 SemVer')

  return { relayUrl, relayToken, updateUrl, autoCheckUpdates, aiMode, customProvider, customBaseUrl, customModel, customApiKey,
    authServerUrl, authToken, authTokenOrigin, mandatoryMinVersion: mandatoryRaw }
}

export async function load(path: string, store: SecretStore = keychain) {
  try {
    const data = JSON.parse(await readFile(path, 'utf8'))
    const encrypted = typeof data.encrypted === 'string' ? data.encrypted : ''
    const customEncrypted = typeof data.customEncrypted === 'string' ? data.customEncrypted : ''
    const authEncrypted = typeof data.authEncrypted === 'string' ? data.authEncrypted : ''
    if ((encrypted || customEncrypted || authEncrypted) && !store.available()) {
      throw Error(authEncrypted ? '系统钥匙串不可用，无法解密认证令牌'
        : customEncrypted ? '系统钥匙串不可用，无法解密已保存密钥' : '系统钥匙串不可用，无法解密中转口令')
    }
    const relayToken = encrypted ? store.decrypt(encrypted) : ''
    const customApiKey = customEncrypted ? store.decrypt(customEncrypted) : ''
    const authToken = authEncrypted ? store.decrypt(authEncrypted) : ''
    return apply(defaults, sanitizeLoaded({ ...data, relayToken, customApiKey, authToken }) as Partial<Preferences>)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...defaults }
    if (error instanceof Error && error.message.startsWith('系统钥匙串不可用')) throw error
    throw Error('无法读取桌面设置，请检查配置文件与系统钥匙串')
  }
}

/** A pre-v1.3 LAN HTTP update URL must not brick startup; isolate and clear only that field. */
function sanitizeLoaded(data: Record<string, unknown>) {
  const update = data.updateUrl
  if (update === undefined || update === null || update === '') return data
  let unsafe = typeof update !== 'string'
  if (!unsafe) {
    try { guardUpdateUrl(update as string) } catch { unsafe = true }
  }
  if (!unsafe) return data
  console.warn('Attention: 已清空无法使用的旧版更新地址')
  return { ...data, updateUrl: '' }
}

export async function save(path: string, prefs: Preferences, store: SecretStore = keychain) {
  const { relayToken, customApiKey, authToken, ...publicFields } = prefs
  if ((relayToken || customApiKey || authToken) && !store.available())
    throw Error('系统钥匙串不可用，无法加密保存密钥')
  const encrypted = relayToken ? store.encrypt(relayToken) : ''
  const customEncrypted = customApiKey ? store.encrypt(customApiKey) : ''
  const authEncrypted = authToken ? store.encrypt(authToken) : ''
  const tmp = path + '.' + randomUUID()
  await writeFile(tmp, JSON.stringify({ ...publicFields, encrypted, customEncrypted,
    ...(authEncrypted ? { authEncrypted } : {}) }), { flag: 'wx', mode: 0o600 })
  try {
    await rename(tmp, path)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

export async function testRelay(old: Preferences, input: RelayTestInput): Promise<RelayTestResult> {
  if (input.aiMode === 'custom') return testCustom(old, input)
  const start = Date.now()
  const token = input.relayToken ?? old.relayToken
  try {
    const { relayUrl, relayToken } = apply(old, input)
    if (!relayUrl || !relayToken) throw Error('请填写服务器地址和口令')
    const res = await fetch(relayUrl + '/relay/capabilities', {
      headers: { Authorization: 'Bearer ' + relayToken }, redirect: 'error', signal: AbortSignal.timeout(8000),
    })
    if (res.status === 401) throw Error('口令不正确')
    if (!res.ok) throw Error('中转返回 ' + res.status)
    const data = await res.json() as { service: string; configured: boolean; models: string[] }
    if (data.service !== 'attention-relay' || !Array.isArray(data.models)) throw Error('无效的中转响应')
    if (!data.configured) throw Error('服务器尚未配置模型')
    return { ok: true, configured: true, latencyMs: Date.now() - start, models: data.models.filter(m => typeof m === 'string') }
  } catch (e) {
    return { ok: false, configured: false, latencyMs: Date.now() - start, models: [],
      error: redact(e instanceof Error ? e.message : '无法连接中转', token) }
  }
}

const CUSTOM_BASES = {
  bailian: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  openai: 'https://api.openai.com/v1',
}

async function testCustom(old: Preferences, input: RelayTestInput): Promise<RelayTestResult> {
  const start = Date.now()
  let key = ''
  try {
    const prefs = apply(old, {
      aiMode: 'custom',
      ...(input.customProvider !== undefined ? { customProvider: input.customProvider } : {}),
      ...(input.customBaseUrl !== undefined ? { customBaseUrl: input.customBaseUrl } : {}),
      ...(input.customModel !== undefined ? { customModel: input.customModel } : {}),
      ...(input.customApiKey !== undefined ? { customApiKey: input.customApiKey } : {}),
    })
    key = prefs.customApiKey
    if (!key) throw Error('请填写 API 密钥')
    const base = (prefs.customBaseUrl || CUSTOM_BASES[prefs.customProvider]).replace(/\/+$/, '')
    const headers = { Authorization: 'Bearer ' + key }
    let models: string[] = []
    let modelsOk = false
    let status = 0
    try {
      const res = await fetch(base + '/models', { headers, redirect: 'error', signal: AbortSignal.timeout(8000) })
      status = res.status
      if (res.status === 401) throw Error('API 密钥不正确')
      if (res.status === 403) throw Error('API 密钥无权访问')
      if (res.ok) {
        const data = await res.json() as { data?: { id?: unknown }[] }
        models = Array.isArray(data?.data)
          ? data.data.map((item) => item?.id).filter((id): id is string => typeof id === 'string').slice(0, 64)
          : []
        modelsOk = true
      }
    } catch (error) {
      if (error instanceof Error && (error.message === 'API 密钥不正确' || error.message === 'API 密钥无权访问')) throw error
    }
    if (!modelsOk) {
      if (!prefs.customModel) throw Error(status ? '服务返回 ' + status : '无法连接自有 AI 服务')
      const model = prefs.customModel.split(',')[0].trim()
      const res = await fetch(base + '/chat/completions', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, redirect: 'error',
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
      })
      if (res.status === 401) throw Error('API 密钥不正确')
      if (res.status === 403) throw Error('API 密钥无权访问')
      if (!res.ok) throw Error('服务返回 ' + res.status)
      models = [model]
    }
    if (!models.length && prefs.customModel) {
      models = prefs.customModel.split(',').map((item) => item.trim()).filter(Boolean)
    }
    return { ok: true, configured: true, latencyMs: Date.now() - start, models }
  } catch (e) {
    const message = e instanceof Error ? e.message : '无法连接自有 AI 服务'
    return { ok: false, configured: false, latencyMs: Date.now() - start, models: [], error: redact(message, key) }
  }
}

export async function testAi(old: Preferences, input: RelayTestInput): Promise<RelayTestResult> {
  return testCustom(old, input)
}
