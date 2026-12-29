import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises'
import { dirname, join, relative, isAbsolute } from 'node:path'
import { extract } from './archive'
import { installer, launchInstaller } from './installer'
import { MAX_MANIFEST_BYTES, verifyManifestSignature } from './manifest_signature'
import type { UpdateState } from './types'

const maxSize = 1024 ** 3

function version(value: string) {
  const match = typeof value === 'string' && value.match(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/)
  const prerelease = match ? match[4]?.split('.') : undefined
  if (!match || value.includes('_') || prerelease?.some(x => /^0\d+$/.test(x))) throw Error('版本号不符合 SemVer')
  return { main: match.slice(1,4).map(BigInt), pre: prerelease }
}

export function validVersion(value: string) {
  try { version(value); return true } catch { return false }
}

export function mandatoryFloor(pref: { mandatoryMinVersion?: string }, appVersion: string): string | undefined {
  const pinned = pref.mandatoryMinVersion
  return pinned && validVersion(pinned) && newer(pinned, appVersion) ? pinned : undefined
}

export function mandatoryTarget(state: UpdateState): string | undefined {
  if (state.mandatory !== true) return undefined
  const versions = [state.minVersion, state.latestVersion]
    .filter((value): value is string => typeof value === 'string' && validVersion(value))
  if (!versions.length) return undefined
  return versions.reduce((best, value) => newer(value, best) ? value : best)
}

export function mergeMandatory(current: string | undefined, target: string): string {
  return current && validVersion(current) && !newer(target, current) ? current : target
}

function maxSemVer(...values: Array<string | undefined>): string | undefined {
  let best: string | undefined
  for (const value of values) {
    if (value && validVersion(value) && (!best || newer(value, best))) best = value
  }
  return best
}

export function newer(candidate: string, installed: string) {
  const a = version(candidate), b = version(installed)
  for (const i of [0,1,2]) if (a.main[i] !== b.main[i]) return a.main[i] > b.main[i]
  if (!a.pre || !b.pre) return !a.pre && !!b.pre
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i]
    if (x === y) continue
    const num = /^\d+$/
    if (num.test(x)) return num.test(y) && BigInt(x) > BigInt(y)
    return num.test(y) || x > y
  }
  return a.pre.length > b.pre.length
}

export function httpUrl(raw: string, base?: string) {
  if (!raw || typeof raw !== 'string' || /[\s\\\0]/.test(raw)) throw Error('请填写 HTTP 或 HTTPS 地址')
  const url = new URL(raw, base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port === '0')
    throw Error('仅支持 HTTP 或 HTTPS 地址')
  return url.href
}

function checkUpdateAuthority(authority: string, scheme: string) {
  if (!authority || authority.includes('@')) throw Error('更新地址禁止用户信息')
  let host = '', port = ''
  if (authority.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::(\d*))?$/.exec(authority)
    if (!match) throw Error('更新地址无效')
    host = '[' + match[1] + ']'; port = match[2] ?? ''
  } else {
    const match = /^([^:]+)(?::(\d*))?$/.exec(authority)
    if (!match) throw Error('更新地址无效')
    host = match[1]; port = match[2] ?? ''
  }
  if (authority.endsWith(':') || (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535))) throw Error('更新端口无效')
  try {
    const normalized = new URL(scheme + '://' + authority + '/').hostname.toLowerCase()
    if (host.toLowerCase() !== normalized || host.endsWith('.')) throw Error('更新地址无效')
  } catch (error) {
    if (error instanceof Error && error.message === '更新地址无效') throw error
    throw Error('更新地址无效')
  }
  if (scheme === 'http' && !['127.0.0.1', '[::1]'].includes(host) && host.toLowerCase() !== 'localhost')
    throw Error('更新地址仅支持 HTTPS，HTTP 仅限环回主机')
}

export function updateUrl(raw: string, base?: string) {
  if (!raw || typeof raw !== 'string' || /[\s\\\0]/.test(raw)) throw Error('更新地址无效')
  if (base) updateUrl(base)
  const schemeMatch = /^([a-z][a-z\d+.-]*):/i.exec(raw)
  let absoluteScheme: string | undefined
  let authority: string | undefined
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    if (scheme !== 'http' && scheme !== 'https') throw Error('更新地址仅支持 HTTPS')
    const rest = raw.slice(schemeMatch[0].length)
    if (!rest.startsWith('//') || rest.startsWith('///')) throw Error('更新地址无效')
    const tail = rest.slice(2), end = tail.search(/[\/?#]/)
    authority = end < 0 ? tail : tail.slice(0, end)
    absoluteScheme = scheme
    checkUpdateAuthority(authority, scheme)
  } else if (raw.startsWith('//')) {
    if (raw.startsWith('///') || !base) throw Error('更新地址无效')
    const tail = raw.slice(2), end = tail.search(/[\/?#]/)
    authority = end < 0 ? tail : tail.slice(0, end)
    absoluteScheme = new URL(base).protocol.slice(0, -1)
    checkUpdateAuthority(authority, absoluteScheme)
  }
  const url = new URL(raw, base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port === '0') throw Error('更新地址无效')
  if (base && new URL(base).protocol === 'https:' && url.protocol === 'http:') throw Error('更新地址禁止 HTTPS 降级')
  if (url.protocol === 'http:' && !authority) {
    if (!base) throw Error('更新地址无效')
    checkUpdateAuthority(url.host, 'http')
  }
  if (absoluteScheme && url.protocol.slice(0, -1) !== absoluteScheme) throw Error('更新地址无效')
  return url.href
}

async function request(url: string, timeout: number, sameHost?: { feed: string; last: string }) {
  const signal = AbortSignal.timeout(timeout)
  const feedHost = sameHost && new URL(sameHost.feed).hostname
  for (let i = 0; i <= 6; i++) {
    const response = await fetch(updateUrl(url), { redirect: 'manual', signal })
    if (response.status === 200 && response.body) {
      // Track the last hop still on the feed's own host; a cross-host presigned CDN URL
      // (GitHub Releases → objects.githubusercontent.com/...?sig=...) must never seed the .sig path.
      if (sameHost && new URL(url).hostname === feedHost) sameHost.last = url
      return response
    }
    await response.body?.cancel()
    const next = response.headers.get('location')
    if (!next || ![301,302,303,307,308].includes(response.status)) throw Error('更新服务器返回 ' + response.status)
    url = updateUrl(next, url)
  }
  throw Error('更新重定向次数过多')
}

interface Options {
  app: string
  platform: string
  arch: string
  portable: boolean
  local: string
  version: string
  profile?: string
  /**
   * Frozen SPKI DER Base64 Ed25519 public key. Production injects the compiled constant;
   * tests inject an independent test key. When present, the manifest signature must verify
   * before any parsing or floor persistence. Never sourced from a runtime environment variable.
   */
  publicKeySpkiDerB64?: string
  notify: (state: UpdateState) => void
}

interface Package {
  url: string
  sha256: string
  size: number
  kind: 'zip' | 'nsis'
}

class MandatoryGateError extends Error {
  readonly mandatory = true
  constructor(message: string, readonly minVersion: string | undefined, readonly mandatoryReason: string) {
    super(message)
  }
}

async function readBody(res: Response, limit: number, tooBig: string) {
  const chunks = []
  let size = 0
  for await (const chunk of res.body!) {
    if ((size += chunk.length) > limit) throw Error(tooBig)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** Derive the detached signature from the feed URL (or its last same-host hop), appending .sig to
 * the path before any query/hash; the .sig request then follows its own redirects independently. */
async function fetchSignature(baseUrl: string) {
  const sigUrl = new URL(baseUrl)
  sigUrl.pathname += '.sig'
  const res = await request(sigUrl.href, 15000)
  return (await readBody(res, 4096, '更新签名太大')).toString('utf8')
}

async function findUpdate(feed: string, opt: Options, persistedFloor?: string) {
  const sigBase = { feed, last: feed }
  const res = await request(feed, 15000, sigBase)
  const manifestBytes = await readBody(res, MAX_MANIFEST_BYTES, '更新清单太大')
  // Fail closed: verify the final manifest bytes before parsing or trusting any field.
  if (opt.publicKeySpkiDerB64) {
    const sigText = await fetchSignature(sigBase.last)
    if (!verifyManifestSignature(manifestBytes, sigText, opt.publicKeySpkiDerB64))
      throw Error('更新清单签名校验失败，已拒绝此更新')
  }
  const data = JSON.parse(manifestBytes.toString('utf8'))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('更新清单格式无效')
  let feedMinVersion: string | undefined
  if (data.min_version !== undefined && data.min_version !== null && data.min_version !== '') {
    if (typeof data.min_version !== 'string') throw Error('最低版本号不符合 SemVer')
    version(data.min_version)
    feedMinVersion = data.min_version
  }
  const persisted = persistedFloor && validVersion(persistedFloor) ? persistedFloor : undefined
  const requiredFloor = maxSemVer(feedMinVersion, persisted)
  const mandatoryReason = typeof data.mandatory_reason === 'string'
    ? data.mandatory_reason.trim().slice(0, 500) : ''
  const declaredMandatory = data.mandatory === true
  const hardRequired = Boolean(requiredFloor && newer(requiredFloor, opt.version))
  const gate = (message: string, pinned?: string) => new MandatoryGateError(
    message, pinned ?? requiredFloor, mandatoryReason || '当前版本已停止支持，请升级后继续使用')
  let isNewer: boolean
  try { isNewer = newer(data.version, opt.version) }
  catch (error) {
    if (hardRequired || declaredMandatory) throw gate((error as Error).message)
    throw error
  }
  if (!isNewer) {
    if (hardRequired) throw gate(`当前版本低于最低要求 v${requiredFloor}，请升级后继续使用`)
    return
  }
  if (hardRequired && requiredFloor && newer(requiredFloor, data.version)) {
    throw gate(`当前版本低于最低要求 v${requiredFloor}，请升级后继续使用`)
  }
  const declaredFloor = () => maxSemVer(feedMinVersion, data.version, persisted)
  try {
    const win = opt.platform === 'win32'
    const key = opt.platform + '-' + opt.arch + (win && opt.portable ? '-zip' : '')
    const pack: Package = data.platforms?.[key]
    if (!pack || pack.kind !== (win && !opt.portable ? 'nsis' : 'zip')) throw Error('暂无适配 ' + key + ' 的更新包')
    if (typeof pack.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(pack.sha256)) throw Error('缺少有效的 SHA-256')
    if (!Number.isSafeInteger(pack.size) || pack.size <= 0 || pack.size > maxSize) throw Error('更新包大小无效或超过 1 GiB')
    pack.url = updateUrl(pack.url, res.url)
    const mandatory = hardRequired || (declaredMandatory && isNewer)
    const floor = declaredMandatory ? declaredFloor() : requiredFloor
    return { pack, latestVersion: data.version, notes: typeof data.notes === 'string' ? data.notes : '',
      pubDate: typeof data.pub_date === 'string' ? data.pub_date : '', mandatory,
      ...(floor ? { minVersion: floor } : {}),
      ...(mandatoryReason ? { mandatoryReason } : {}),
      downloadUrl: pack.url }
  } catch (error) {
    if (hardRequired || declaredMandatory) {
      // Declared mandatory pins the newest of feed minimum, offered version and persisted floor.
      throw gate((error as Error).message, declaredMandatory ? declaredFloor() : requiredFloor)
    }
    throw error
  }
}

async function verify(file: string, pack: Package) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  if (hash.digest('hex') !== pack.sha256.toLowerCase()) throw Error('SHA-256 校验失败，已拒绝此更新包')
}

async function writable(opt: Options) {
  const parent = dirname(opt.app)
  try {
    await access(parent, constants.W_OK)
    const root = join(opt.platform === 'darwin' ? parent : opt.local, '.attention-update')
    await mkdir(root, { recursive: true, mode: 0o700 })
    const info = await lstat(root)
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw Error()
    return await mkdtemp(join(root, 'stage-'))
  } catch {
    throw Error('无法写入更新目录，请将应用拖入「应用程序」或用户可写目录后重试')
  }
}

export class Updater {
  state: UpdateState
  private pack?: Package
  private stage?: string
  private file?: string
  private feed?: string
  private floor?: string
  private checkSeq = 0

  constructor(private opt: Options) {
    this.state = { phase: 'idle', currentVersion: opt.version }
  }

  get locking() {
    return ['downloading','verifying','installing'].includes(this.state.phase)
  }

  get activeTransfer() {
    return this.locking
  }

  get busy() {
    return this.state.phase === 'checking' || this.locking
  }

  private publish(phase: UpdateState['phase'], fields: Partial<UpdateState> = {}) {
    this.state = { ...this.state, ...fields, phase }
    this.opt.notify(this.state)
    return this.state
  }

  private async clear() {
    this.file = this.pack = undefined
    if (this.stage) await rm(this.stage, { recursive: true, force: true })
    this.stage = undefined
  }

  private async failed(e: unknown, extra: Partial<UpdateState> = {}) {
    const msg = e instanceof Error ? e.message : '更新失败'
    const kept: Partial<UpdateState> = this.state.mandatory ? {
      mandatory: true,
      ...(this.state.minVersion ? { minVersion: this.state.minVersion } : {}),
      ...(this.state.mandatoryReason ? { mandatoryReason: this.state.mandatoryReason } : {}),
    } : {}
    const fields = { ...kept, ...extra }
    try { await this.clear() } catch { return this.publish('error', { ...fields, error: msg + '，暂存目录清理失败' }) }
    return this.publish('error', { ...fields, error: msg })
  }

  /** Keep a persisted mandatory floor without disturbing the current offer or phase. */
  pinFloor(minVersion: string) {
    if (validVersion(minVersion) && newer(minVersion, this.opt.version))
      this.floor = mergeMandatory(this.floor, minVersion)
  }

  /** Pin an installed copy to a minimum version until the app is upgraded and restarted. */
  lockMandatory(minVersion: string, reason = '当前版本低于最低要求，请升级后继续使用') {
    this.floor = minVersion
    this.checkSeq += 1
    this.state = {
      phase: 'error', currentVersion: this.opt.version, mandatory: true, minVersion,
      mandatoryReason: reason, error: `当前版本低于最低要求 v${minVersion}，请升级后继续使用`,
    }
    this.opt.notify(this.state)
    return this.state
  }

  private floorLocked() {
    return Boolean(this.floor && validVersion(this.floor) && newer(this.floor, this.opt.version))
  }

  async reset(options: { preserveMandatory?: boolean } = {}) {
    this.checkSeq += 1
    await this.clear()
    const floorLocked = this.floorLocked()
    if ((options.preserveMandatory === true && this.state.mandatory === true) || floorLocked) {
      const minVersion = this.state.minVersion && (!this.floor || !newer(this.floor, this.state.minVersion))
        ? this.state.minVersion : (this.floor ?? this.state.minVersion)
      this.state = {
        phase: 'error', currentVersion: this.opt.version, mandatory: true,
        ...(this.state.latestVersion ? { latestVersion: this.state.latestVersion } : {}),
        ...(minVersion ? { minVersion } : {}),
        ...(this.state.mandatoryReason ? { mandatoryReason: this.state.mandatoryReason } : {}),
        error: '正在从新的更新源重新核验版本要求',
      }
      this.opt.notify(this.state)
      return this.state
    }
    this.state = { phase: 'idle', currentVersion: this.opt.version }
    return this.publish('idle')
  }

  async check(feed: string) {
    if (this.busy) return this.state
    const seq = ++this.checkSeq
    this.feed = feed
    const kept = this.state.mandatory ? {
      mandatory: true, latestVersion: this.state.latestVersion, minVersion: this.state.minVersion,
      mandatoryReason: this.state.mandatoryReason, downloadUrl: this.state.downloadUrl,
      notes: this.state.notes, total: this.state.total,
    } : {}
    this.state = { phase: 'idle', currentVersion: this.opt.version, ...kept }
    this.publish('checking')
    try {
      await this.clear()
      if (seq !== this.checkSeq) return this.state
      if (!feed) throw Error('请先保存中转服务器或更新清单地址')
      const offer = await findUpdate(feed, this.opt, this.floor)
      if (seq !== this.checkSeq) return this.state
      if (!offer) {
        this.state = { phase: 'up-to-date', currentVersion: this.opt.version }
        this.opt.notify(this.state)
        return this.state
      }
      const { pack, ...fields } = offer
      this.pack = pack
      this.state = { phase: 'idle', currentVersion: this.opt.version }
      return this.publish('available', { ...fields, total: pack.size })
    } catch (e) {
      if (seq !== this.checkSeq) return this.state
      if (e instanceof MandatoryGateError) {
        return this.failed(e, {
          mandatory: true,
          ...(e.minVersion ? { minVersion: e.minVersion } : {}),
          mandatoryReason: e.mandatoryReason,
        })
      }
      return this.failed(e)
    }
  }

  async download() {
    if (this.state.phase === 'error') {
      if (!this.feed) return this.state
      const checked = await this.check(this.feed)
      if (checked.phase !== 'available' || !this.pack) return this.state
    }
    const pack = this.pack
    if (this.state.phase !== 'available' || !pack) return this.state
    const total = pack.size
    let transferred = 0
    this.publish('downloading', { total, transferred, percent: 0 })
    try {
      this.stage = await writable(this.opt)
      this.file = join(this.stage, pack.kind === 'zip' ? 'update.zip' : 'setup.exe')
      const handle = await open(this.file, 'wx', 0o600)
      try {
        const response = await request(pack.url, 15 * 60000)
        const length = response.headers.get('content-length')
        if (length && Number(length) !== total) {
          await response.body?.cancel()
          throw Error('更新包大小不符')
        }
        let last = 0
        for await (const chunk of response.body!) {
          transferred += chunk.length
          if (transferred > total || transferred > maxSize) throw Error('更新包超出限制')
          await handle.writeFile(chunk)
          if (Date.now() - last >= 80 || transferred === total) {
            last = Date.now()
            this.publish('downloading', { transferred, percent: Math.floor(transferred * 100 / total) })
          }
        }
        if (transferred !== total) throw Error('更新包下载不完整')
        await handle.sync()
      } finally { await handle.close() }
      this.publish('verifying')
      await verify(this.file, pack)
      return this.publish('ready')
    } catch (e) { return this.failed(e) }
  }

  async install(sidecarPid: number) {
    const { pack, file, stage, opt } = this
    if (!stage || !file || !pack || this.state.phase !== 'ready') throw Error('请先完成下载和校验')
    this.publish('installing')
    try {
      await verify(file, pack)
      let next = file
      if (pack.kind === 'zip') {
        const mac = opt.platform === 'darwin'
        const payload = join(stage, 'payload')
        const rel = relative(opt.app, stage)
        if (!isAbsolute(rel) && !rel.startsWith('..')) throw Error('应用与更新目录不可重叠')
        await access(dirname(opt.app), constants.W_OK)
        if (mac && await lstat(opt.app + '.bak').catch(() => undefined)) throw Error('请检查上一次安装留下的 .bak 备份')
        await extract(file, payload, opt.platform)
        next = mac ? join(payload, 'Attention.app') : payload
        const exe = mac ? join(next, 'Contents/MacOS/Attention') : join(next, 'Attention.exe')
        if (!(await lstat(exe)).isFile()) throw Error('更新包缺少 Attention 程序')
        await access(exe, constants.X_OK)
        if (!mac) {
          const files = new Set(await readdir(next))
          if ((await readdir(opt.app)).some(name => !files.has(name)))
            throw Error('便携版目录含其他文件，请先将应用放入独立目录')
        }
      }
      return await launchInstaller(installer(opt.platform, pack.kind, opt.app, next,
        stage, process.pid, sidecarPid, pack.sha256, opt.profile))
    } catch (e) {
      await this.failed(e)
      throw e
    }
  }
}
