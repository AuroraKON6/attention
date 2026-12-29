/**
 * Lightweight membership paywall bus.
 *
 * Notes, imports and full-library keyword indexing are permanently free. Any AI
 * feature that needs an Attention membership calls `openMembershipModal()` (or
 * lets the API layer convert a 402 / `membership_required` error with
 * `isMembershipError`). The app shell subscribes once and renders
 * `MembershipModal`; nothing here depends on React or the DOM, so it also works
 * in plain Node tests.
 */

export type MembershipPlan = 'free' | 'pro'

export interface PaywallRequest {
  feature?: string
  detail?: string
}

export const MEMBERSHIP_REQUIRED_EVENT = 'attention:membership-required'
export const PLAN_CHANGED_EVENT = 'attention:plan-changed'

const MEMBERSHIP_CODE = 'membership_required'

type ModalListener = (req: PaywallRequest) => void
type PlanListener = (plan: MembershipPlan) => void

const modalListeners = new Set<ModalListener>()
const planListeners = new Set<PlanListener>()
let domBridgeInstalled = false

function normalizeRequest(input: unknown): PaywallRequest {
  if (!input || typeof input !== 'object') return {}
  const raw = input as Record<string, unknown>
  const req: PaywallRequest = {}
  if (typeof raw.feature === 'string' && raw.feature.trim()) req.feature = raw.feature.trim()
  if (typeof raw.detail === 'string' && raw.detail.trim()) req.detail = raw.detail.trim()
  return req
}

function normalizePlan(input: unknown): MembershipPlan | null {
  if (input === 'pro' || input === 'free') return input
  if (input && typeof input === 'object') return normalizePlan((input as { plan?: unknown }).plan)
  return null
}

function hasDomEvents(): boolean {
  return typeof window !== 'undefined' && typeof window.addEventListener === 'function'
}

function canDispatch(): boolean {
  return hasDomEvents() && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function'
}

function reportListenerError(kind: string, error: unknown): void {
  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    console.error(`[paywall] ${kind} listener failed`, error)
  }
}

function notifyModal(req: PaywallRequest): void {
  for (const fn of [...modalListeners]) {
    try {
      fn({ ...req })
    } catch (error) {
      reportListenerError('membership', error)
    }
  }
}

function notifyPlan(plan: MembershipPlan): void {
  for (const fn of [...planListeners]) {
    try {
      fn(plan)
    } catch (error) {
      reportListenerError('plan', error)
    }
  }
}

/** Listen to the DOM events once so external dispatchers and module calls share one path. */
function ensureDomBridge(): void {
  if (domBridgeInstalled || !hasDomEvents()) return
  domBridgeInstalled = true
  window.addEventListener(MEMBERSHIP_REQUIRED_EVENT, (event) => {
    const detail = (event as CustomEvent<unknown>).detail
    notifyModal(normalizeRequest(detail))
  })
  window.addEventListener(PLAN_CHANGED_EVENT, (event) => {
    const detail = (event as CustomEvent<unknown>).detail
    const plan = normalizePlan(detail)
    if (plan) notifyPlan(plan)
  })
}

/** Ask the shell to open the membership upgrade modal for an AI feature. */
export function openMembershipModal(req: PaywallRequest = {}): void {
  const payload = normalizeRequest(req)
  if (canDispatch()) {
    ensureDomBridge()
    window.dispatchEvent(new CustomEvent<PaywallRequest>(MEMBERSHIP_REQUIRED_EVENT, { detail: payload }))
    return
  }
  notifyModal(payload)
}

/** Subscribe to membership prompts. Returns an unsubscribe function. */
export function subscribeMembershipModal(fn: ModalListener): () => void {
  if (typeof fn !== 'function') return () => {}
  modalListeners.add(fn)
  ensureDomBridge()
  return () => {
    modalListeners.delete(fn)
  }
}

/** Notify the app that the signed-in user's plan changed (e.g. after redeeming a code). */
export function emitPlanChanged(plan: MembershipPlan): void {
  const next = normalizePlan(plan)
  if (!next) return
  if (canDispatch()) {
    ensureDomBridge()
    window.dispatchEvent(new CustomEvent(PLAN_CHANGED_EVENT, { detail: { plan: next } }))
    return
  }
  notifyPlan(next)
}

/** Subscribe to live plan changes. Returns an unsubscribe function. */
export function subscribePlanChanged(fn: PlanListener): () => void {
  if (typeof fn !== 'function') return () => {}
  planListeners.add(fn)
  ensureDomBridge()
  return () => {
    planListeners.delete(fn)
  }
}

const STATUS_KEYS = ['status', 'statusCode', 'status_code', 'httpStatus', 'http_status'] as const
const VALUE_KEYS = ['code', 'detail', 'body', 'error', 'data', 'response', 'message', 'cause'] as const

function containsMembershipCode(value: unknown, depth = 0, seen = new WeakSet<object>()): boolean {
  if (typeof value === 'string') return value.toLowerCase().includes(MEMBERSHIP_CODE)
  if (value == null || typeof value !== 'object' || depth > 6) return false
  if (seen.has(value)) return false
  seen.add(value)

  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsMembershipCode(item, depth + 1, seen)) return true
    }
    return false
  }

  const record = value as Record<string, unknown>

  for (const key of STATUS_KEYS) {
    let status: unknown
    try {
      status = record[key]
    } catch {
      continue
    }
    if (status === 402 || status === '402') return true
  }

  if (value instanceof Error) {
    if (containsMembershipCode(value.message, depth + 1, seen)) return true
    if (containsMembershipCode((value as Error & { cause?: unknown }).cause, depth + 1, seen)) return true
  }

  for (const key of VALUE_KEYS) {
    if (!(key in record)) continue
    let child: unknown
    try {
      child = record[key]
    } catch {
      continue
    }
    if (containsMembershipCode(child, depth + 1, seen)) return true
  }

  for (const key of Object.keys(record)) {
    let child: unknown
    try {
      child = record[key]
    } catch {
      continue
    }
    if (containsMembershipCode(child, depth + 1, seen)) return true
  }

  return false
}

/**
 * True when an API error means "membership required": HTTP 402 or any payload
 * carrying the `membership_required` error code. Works with `ApiError` from
 * `api/http.ts`, plain error objects, strings and nested bodies.
 */
export function isMembershipError(error: unknown): boolean {
  if (error === 402 || error === '402') return true
  return containsMembershipCode(error)
}

/** Convert an HTTP 402 membership response into the global upgrade modal. */
export function notifyMembershipError(status: number, data: unknown, feature?: string): boolean {
  if (status !== 402) return false
  const record = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null
  const code = typeof record?.code === 'string' ? record.code : ''
  const detail = typeof record?.detail === 'string' ? record.detail : typeof data === 'string' ? data : ''
  if (code && !/membership_required/i.test(code) && detail && !/membership_required/i.test(detail) &&
      !isMembershipError(data)) return false
  const message = detail || (/membership_required/i.test(code) ? 'AI 交互能力为会员专属，基础笔记与检索索引永久免费' : '')
  openMembershipModal({ ...(feature ? { feature } : {}), ...(message ? { detail: message } : {}) })
  return true
}
