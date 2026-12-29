import type { DesktopAuthUser, Preferences } from './types'

export interface SidecarSnapshot {
  userId: string | null
  plan: string | null
  aiUnlimited: boolean
  hasToken: boolean
  mode: 'online' | 'offline'
}

export interface SidecarHost {
  target(prefs: Preferences): SidecarSnapshot
  blocked(): boolean
  restart(prefs: Preferences): Promise<void>
}

export function snapshotFor(user: DesktopAuthUser | null | undefined, hasToken: boolean, offline = false): SidecarSnapshot {
  return {
    userId: user?.user_id ?? null,
    plan: user?.plan ?? null,
    aiUnlimited: user?.ai_unlimited === true,
    hasToken,
    mode: offline ? 'offline' : 'online',
  }
}

export function sameSnapshot(applied: SidecarSnapshot | null, target: SidecarSnapshot): boolean {
  return Boolean(applied && applied.userId === target.userId && applied.plan === target.plan
    && applied.aiUnlimited === target.aiUnlimited && applied.hasToken === target.hasToken
    && applied.mode === target.mode)
}

export function authUserChanged(previous: DesktopAuthUser | null, next: DesktopAuthUser | null): boolean {
  if (!previous || !next) return previous !== next
  return previous.user_id !== next.user_id || previous.plan !== next.plan
    || previous.ai_unlimited !== next.ai_unlimited
}

export class SidecarSync {
  private applied: SidecarSnapshot | null = null
  pending = false
  constructor(private host: SidecarHost) {}
  markRestarting() { this.applied = null }
  markStarted(user: DesktopAuthUser | null | undefined, hasToken: boolean, offline = false) {
    this.applied = snapshotFor(user, hasToken, offline); this.pending = false
  }
  needs(prefs: Preferences): boolean {
    return this.applied === null ? this.pending : !sameSnapshot(this.applied, this.host.target(prefs))
  }
  async reconcile(prefs: Preferences): Promise<boolean> {
    if (!this.needs(prefs)) { this.pending = false; return false }
    if (this.host.blocked()) { this.pending = true; return false }
    try { await this.host.restart(prefs); return true } catch { this.pending = true; return false }
  }
}
