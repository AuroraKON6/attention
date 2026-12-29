import type { AuthUserSummary } from './app'

export function normalizeAuthUser(raw: unknown): AuthUserSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (typeof value.user_id !== 'string' || !value.user_id.trim()) return null
  if (typeof value.display_name !== 'string' || !value.display_name.trim()) return null
  if (value.plan !== 'free' && value.plan !== 'pro') return null
  return {
    user_id: value.user_id,
    email: typeof value.email === 'string' ? value.email : null,
    phone: typeof value.phone === 'string' ? value.phone : null,
    display_name: value.display_name.trim(),
    plan: value.plan,
    plan_until: typeof value.plan_until === 'string' ? value.plan_until : null,
    ...(typeof value.username === 'string' ? { username: value.username } : {}),
    ...(typeof value.role === 'string' ? { role: value.role } : {}),
    ...(typeof value.is_test === 'boolean' ? { is_test: value.is_test } : {}),
    ...(typeof value.ai_unlimited === 'boolean' ? { ai_unlimited: value.ai_unlimited } : {}),
    ...(typeof value.ai_used === 'number' ? { ai_used: value.ai_used } : {}),
    ...(typeof value.ai_limit === 'number' ? { ai_limit: value.ai_limit } : {}),
    ...(typeof value.storage_bytes === 'number' ? { storage_bytes: value.storage_bytes } : {}),
    ...(typeof value.storage_limit_bytes === 'number' ? { storage_limit_bytes: value.storage_limit_bytes } : {}),
  }
}

/** Centre authUser is authoritative once present; local me is only a fallback in pure-local mode. */
export function effectiveAiUnlimited(
  authUser?: { ai_unlimited?: boolean } | null,
  me?: { ai_unlimited?: boolean } | null,
): boolean {
  return authUser ? authUser.ai_unlimited === true : me?.ai_unlimited === true
}

type AuthLike = {
  user_id: string; plan: string; plan_until?: string | null; ai_unlimited?: boolean
  ai_used?: number; ai_limit?: number; storage_bytes?: number; storage_limit_bytes?: number
}

/** Reconcile cached me: clear on account switch, merge authoritative plan/ai on the same account. */
export function mergeAuthIntoMe<T extends AuthLike>(me: T | null, user?: AuthLike | null): T | null {
  if (!user || !me) return me
  if (me.user_id !== user.user_id) return null
  const ai = user.ai_unlimited === true
  const planUntil = user.plan_until ?? null
  const same = me.plan === user.plan && me.ai_unlimited === ai && me.plan_until === planUntil &&
    (user.ai_limit === undefined || me.ai_limit === user.ai_limit) &&
    (user.ai_used === undefined || me.ai_used === user.ai_used) &&
    (user.storage_bytes === undefined || me.storage_bytes === user.storage_bytes) &&
    (user.storage_limit_bytes === undefined || me.storage_limit_bytes === user.storage_limit_bytes)
  if (same) return me
  return {
    ...me, plan: user.plan, plan_until: planUntil, ai_unlimited: ai,
    ...(typeof user.ai_used === 'number' ? { ai_used: user.ai_used } : {}),
    ...(typeof user.ai_limit === 'number' ? { ai_limit: user.ai_limit } : {}),
    ...(typeof user.storage_bytes === 'number' ? { storage_bytes: user.storage_bytes } : {}),
    ...(typeof user.storage_limit_bytes === 'number' ? { storage_limit_bytes: user.storage_limit_bytes } : {}),
  }
}

export const syncMeForAuthUser = mergeAuthIntoMe
