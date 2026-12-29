// V14-27/28 season, BYOK and cancellation calls to the independent auth service.
// Loaded on demand so the auth helper never grows the cold entry bundle.
import { authBase, readMarker, writeMarker } from './desktopAuth'
import { normalizeAuthUser } from './authUser'

async function post(path: string, body: Record<string, unknown>) {
  const token = localStorage.getItem('lumina_bearer_token')?.trim()
  if (!token) return { ok: false as const, error: '请先登录后再继续' }
  const marker = readMarker()
  const base = authBase(marker)
  try {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })
    const parsed: unknown = await response.json().catch(() => null)
    const data = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
    if (!response.ok) {
      return { ok: false as const, error: typeof data.detail === 'string' ? data.detail : '请求失败，请稍后重试' }
    }
    const user = normalizeAuthUser(data.user)
    if (user) writeMarker({ ...(marker ?? { server: base }), user })
    return { ok: true as const, data, user }
  } catch {
    return { ok: false as const, error: '无法连接认证服务，请稍后重试' }
  }
}

export async function redeemSeason(rawCode: string, rawSeason: string) {
  const code = rawCode.trim()
  const seasonId = rawSeason.trim()
  if (!code || !seasonId) return { ok: false, error: '请输入赛季激活码与赛季编号' }
  const result = await post('/auth/season/redeem', { code, season_id: seasonId })
  if (!result.ok) return { ok: false, error: result.error }
  return {
    ok: true,
    plan: result.user?.plan ?? 'pro' as const,
    plan_until: typeof result.data.plan_until === 'string' ? result.data.plan_until : null,
    first_paid_at: typeof result.data.first_paid_at === 'string' ? result.data.first_paid_at : null,
  }
}

export async function redeemByok(rawCode: string) {
  const code = rawCode.trim()
  if (!code) return { ok: false, error: '请输入 BYOK 解锁码' }
  const result = await post('/auth/byok/redeem', { code })
  if (!result.ok) return { ok: false, error: result.error }
  return {
    ok: true as const,
    byok_unlocked_at: typeof result.data.byok_unlocked_at === 'string' ? result.data.byok_unlocked_at : null,
  }
}

export async function cancelSeason(reason?: string | null) {
  const allowed = ['exam_finished', 'not_useful', 'too_expensive', 'other']
  const payload: Record<string, unknown> = reason && allowed.includes(reason) ? { reason } : {}
  const result = await post('/auth/season/cancel', payload)
  if (!result.ok) return { ok: false, error: result.error }
  return {
    ok: true as const,
    plan_until: typeof result.data.cancelled_until === 'string' ? result.data.cancelled_until : null,
    feedback_recorded: result.data.feedback_recorded === true,
  }
}
