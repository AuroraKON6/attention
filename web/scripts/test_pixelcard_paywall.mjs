// Node 22.18+ runs the TypeScript paywall module directly (type-stripping).
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MEMBERSHIP_REQUIRED_EVENT,
  PLAN_CHANGED_EVENT,
  emitPlanChanged,
  isMembershipError,
  openMembershipModal,
  subscribeMembershipModal,
  subscribePlanChanged,
} from '../src/lib/paywall.ts'

class FakeApiError extends Error {
  constructor(status, detail, body = null) {
    super(typeof detail === 'string' ? detail : `HTTP ${status}`)
    this.status = status
    this.detail = detail
    this.body = body
  }
  get code() {
    if (typeof this.detail === 'string') return this.detail
    return this.detail && typeof this.detail === 'object' ? this.detail.code ?? '' : ''
  }
}

test('isMembershipError recognises HTTP 402 and membership_required payloads', () => {
  // 402 on the error itself, nested response or string status.
  assert.equal(isMembershipError(new FakeApiError(402, 'membership_required')), true)
  assert.equal(isMembershipError({ status: 402 }), true)
  assert.equal(isMembershipError({ status: '402' }), true)
  assert.equal(isMembershipError({ response: { status: 402 } }), true)
  assert.equal(isMembershipError({ statusCode: 402, detail: { code: 'membership_required' } }), true)
  assert.equal(isMembershipError(402), true)

  // membership_required error codes on plain, nested and Error shapes.
  assert.equal(isMembershipError({ status: 403, detail: { code: 'membership_required', feature: 'vibe' } }), true)
  assert.equal(isMembershipError({ detail: 'membership_required' }), true)
  assert.equal(isMembershipError(new FakeApiError(403, { code: 'MEMBERSHIP_REQUIRED' })), true)
  assert.equal(isMembershipError({ body: { error: { code: 'membership_required' } } }), true)
  assert.equal(isMembershipError(new Error('membership_required: AI feature needs Pro')), true)
  assert.equal(isMembershipError(new FakeApiError(403, 'forbidden', { detail: { code: 'membership_required' } })), true)

  // Unrelated failures stay false.
  assert.equal(isMembershipError(null), false)
  assert.equal(isMembershipError(undefined), false)
  assert.equal(isMembershipError('network_error'), false)
  assert.equal(isMembershipError({ status: 429, detail: { code: 'quota_exceeded' } }), false)
  assert.equal(isMembershipError({ status: 500, detail: 'internal_error' }), false)
  assert.equal(isMembershipError(new Error('boom')), false)
  const circular = { status: 500, detail: { code: 'other' } }
  circular.self = circular
  assert.equal(isMembershipError(circular), false)
})

test('openMembershipModal notifies subscribers and sanitises the request payload', () => {
  const first = []
  const second = []
  const unsubFirst = subscribeMembershipModal((req) => {
    first.push(req)
    req.feature = 'mutated-by-first'
  })
  const unsubSecond = subscribeMembershipModal((req) => second.push(req))

  openMembershipModal({ feature: '  全库 AI 图解学习  ', detail: '  超出免费额度  ' })
  openMembershipModal()
  openMembershipModal({ feature: '   ', detail: '' })

  // Each subscriber gets its own copy, so the first listener's mutation cannot leak.
  assert.deepEqual(first[0], { feature: 'mutated-by-first', detail: '超出免费额度' })
  assert.deepEqual(second[0], { feature: '全库 AI 图解学习', detail: '超出免费额度' })
  assert.deepEqual(second[1], {})
  assert.deepEqual(second[2], {})
  assert.equal(first.length, 3)

  unsubFirst()
  unsubSecond()
  openMembershipModal({ feature: 'AI 助手提问' })
  assert.equal(first.length, 3)
  assert.equal(second.length, 3)

  const noopUnsub = subscribeMembershipModal(null)
  noopUnsub()
})

test('emitPlanChanged notifies subscribers and ignores unknown plans', () => {
  const seen = []
  const unsub = subscribePlanChanged((plan) => seen.push(plan))
  emitPlanChanged('pro')
  emitPlanChanged('free')
  emitPlanChanged('pro')
  // Runtime guard: stray values must be ignored without throwing.
  emitPlanChanged('gold')
  emitPlanChanged(undefined)
  assert.deepEqual(seen, ['pro', 'free', 'pro'])
  unsub()
  emitPlanChanged('pro')
  assert.deepEqual(seen, ['pro', 'free', 'pro'])
  const noop = subscribePlanChanged(42)
  noop()
})

test('DOM bridge dispatches attention events and keeps one notification per subscriber', () => {
  const fakeWindow = new EventTarget()
  globalThis.window = fakeWindow
  try {
    const dispatched = []
    const planEvents = []
    fakeWindow.addEventListener(MEMBERSHIP_REQUIRED_EVENT, (event) => dispatched.push(event.detail))
    fakeWindow.addEventListener(PLAN_CHANGED_EVENT, (event) => planEvents.push(event.detail))

    const modalCalls = []
    const planCalls = []
    const unsubModal = subscribeMembershipModal((req) => modalCalls.push(req))
    const unsubPlan = subscribePlanChanged((plan) => planCalls.push(plan))

    assert.equal(MEMBERSHIP_REQUIRED_EVENT, 'attention:membership-required')
    assert.equal(PLAN_CHANGED_EVENT, 'attention:plan-changed')

    openMembershipModal({ feature: 'Studio 创作台', detail: '生成播客需要会员' })
    assert.deepEqual(dispatched, [{ feature: 'Studio 创作台', detail: '生成播客需要会员' }])
    assert.deepEqual(modalCalls, [{ feature: 'Studio 创作台', detail: '生成播客需要会员' }])

    // An external dispatcher using the same event name is also observed.
    fakeWindow.dispatchEvent(new CustomEvent(MEMBERSHIP_REQUIRED_EVENT, { detail: { feature: '提炼知识点' } }))
    assert.deepEqual(modalCalls[1], { feature: '提炼知识点' })
    assert.equal(modalCalls.length, 2)

    emitPlanChanged('pro')
    assert.deepEqual(planEvents, [{ plan: 'pro' }])
    assert.deepEqual(planCalls, ['pro'])

    const externalPlan = new CustomEvent(PLAN_CHANGED_EVENT, { detail: { plan: 'free' } })
    fakeWindow.dispatchEvent(externalPlan)
    assert.deepEqual(planCalls, ['pro', 'free'])

    unsubModal()
    unsubPlan()
    openMembershipModal({ feature: 'AI 助手提问' })
    emitPlanChanged('pro')
    assert.equal(modalCalls.length, 2)
    assert.deepEqual(planCalls, ['pro', 'free'])
    assert.deepEqual(dispatched.at(-1), { feature: 'AI 助手提问' })
  } finally {
    delete globalThis.window
  }
})
