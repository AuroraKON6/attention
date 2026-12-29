import type { DesktopAuthUser } from './types'

export interface AgentGrant {
  grantId: string
  label: string
}

interface OwnedGrant extends AgentGrant {
  userId: string
}

export interface AgentSidecar {
  origin: string
  controlToken(userId: string): string | undefined
}

export interface AgentControllerDeps {
  pickDirectory: () => Promise<string | null>
  sidecar: () => AgentSidecar
  activeUser: () => DesktopAuthUser | null
  fetch: typeof fetch
  blocked?: () => boolean
  onRevokeFailure?: (userId: string, error: Error) => void | Promise<void>
}

const USER_ID = /^[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,127}$/
const GRANT_ID = /^grant_[a-f0-9]{24}$/

function validPath(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 4096 &&
    !/[\x00-\x1f\x7f]/.test(raw)
}

function validLabel(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 80 &&
    !/[/\\\x00-\x1f\x7f]/.test(raw) && raw.trim() === raw
}

function baseOrigin(origin: string | undefined): string | undefined {
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) return undefined
  if (origin.endsWith(':0')) return undefined
  return origin
}

/** Main-process directory grants: the raw filesystem path never crosses IPC to the renderer. */
export class AgentController {
  private grants = new Map<string, OwnedGrant>()
  private epoch = 0
  private lastUser: string | null = null

  constructor(private deps: AgentControllerDeps) {}

  grantsSnapshot(): AgentGrant[] {
    return [...this.grants.values()].map(({ grantId, label }) => ({ grantId, label }))
  }

  resetLocal(): void {
    this.epoch += 1
    this.grants.clear()
  }

  private async post(path: string, userId: string, body: unknown, timeout: number): Promise<Response | null> {
    const sidecar = this.deps.sidecar()
    const origin = baseOrigin(sidecar.origin)
    if (!origin || !USER_ID.test(userId)) return null
    const token = sidecar.controlToken(userId)
    if (!token || !token.startsWith('Bearer ')) return null
    try {
      return await this.deps.fetch(origin + path, {
        method: 'POST',
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      })
    } catch {
      return null
    }
  }

  async pickDirectory(): Promise<AgentGrant | null> {
    if (this.deps.blocked?.()) throw Error('请先完成强制更新')
    const user = this.deps.activeUser()
    if (!user) throw Error('请先登录')
    const epoch = this.epoch
    const raw = await this.deps.pickDirectory()
    if (raw === null || raw === undefined) return null
    if (!validPath(raw)) throw Error('所选目录无效')
    const response = await this.post('/v3/agent/grants', user.user_id, { path: raw }, 8000)
    if (!response) throw Error('本地服务尚未就绪，暂时无法授权目录')
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw Error('登录状态已失效，请重新登录')
      if (response.status === 422) throw Error('所选目录不受支持，请选择常用本地文件夹')
      throw Error('暂时无法授权该目录')
    }
    let data: unknown
    try {
      data = await response.json()
    } catch {
      throw Error('目录授权响应无效')
    }
    const record = data && typeof data === 'object' ? data as Record<string, unknown> : null
    if (!record || Object.keys(record).sort().join(',') !== 'grant_id,label' ||
        typeof record.grant_id !== 'string' || !GRANT_ID.test(record.grant_id) || !validLabel(record.label)) {
      throw Error('目录授权响应无效')
    }
    if (epoch !== this.epoch) {
      for (const [id, item] of this.grants) if (item.userId === user.user_id) this.grants.delete(id)
      await this.revokeAll(user.user_id)
      throw Error('登录状态已变更，请重新选择目录')
    }
    const grant: OwnedGrant = { grantId: record.grant_id, label: record.label, userId: user.user_id }
    this.grants.set(grant.grantId, grant)
    return { grantId: grant.grantId, label: grant.label }
  }

  async revokeAll(userId?: string): Promise<void> {
    this.epoch += 1
    const target = typeof userId === 'string' ? userId : this.deps.activeUser()?.user_id
    if (!target) {
      this.grants.clear()
      return
    }
    for (const [id, item] of this.grants) if (item.userId === target) this.grants.delete(id)
    const response = await this.post('/v3/agent/grants/revoke', target, {}, 5000)
    if (response?.ok) return
    const error = Error(response ? `撤权失败（HTTP ${response.status}），旧会话已失效` : '撤权请求失败，旧会话已失效')
    await this.deps.onRevokeFailure?.(target, error)
    throw error
  }

  async syncAuth(user: DesktopAuthUser | null): Promise<void> {
    const next = user?.user_id ?? null
    if (next === this.lastUser) return
    const had = this.lastUser
    this.lastUser = next
    if (had !== null) await this.revokeAll(had)
  }
}
