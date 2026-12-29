import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mergeAuthIntoMe } from '../src/state/authUser.ts'
import { defaultOptions, estimateCalls } from '../src/views/studio/config/options.ts'

let audio
let emitUserSwitch
let cancellations = 0
const spoken = []
const metadata = { current: null }

beforeAll(async () => {
  globalThis.window = {
    speechSynthesis: {
      cancel: () => { cancellations += 1 },
      speak: utter => { spoken.push(utter.text) },
    },
  }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    mediaSession: {
      set metadata(value) { metadata.current = value },
      get metadata() { return metadata.current },
      setActionHandler: () => {},
    },
  } })
  globalThis.MediaMetadata = class { constructor(value) { Object.assign(this, value) } }
  globalThis.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
  globalThis.document = { createElement: () => { throw Error('audio element not expected in speech-only module test') } }
  audio = await import('../src/state/studioAudio.ts')
  ;({ emitUserSwitch } = await import('../src/state/userSwitch.ts'))
})

afterAll(() => { audio.stopAudio() })

test('authoritative Pro to Free merge replaces plan, expiry, quotas and unlimited flag', () => {
  const before = { user_id: 'u1', plan: 'pro', plan_until: '2099-01-01', ai_unlimited: true,
    ai_used: 2, ai_limit: 200, storage_bytes: 10, storage_limit_bytes: 500 }
  const next = mergeAuthIntoMe(before, { user_id: 'u1', plan: 'free', plan_until: null,
    ai_unlimited: false, ai_used: 10, ai_limit: 10, storage_bytes: 10, storage_limit_bytes: 100 })
  assertFree(next)
  function assertFree(value) {
    expect(value.plan).toBe('free')
    expect(value.plan_until).toBeNull()
    expect(value.ai_unlimited).toBe(false)
    expect(value.ai_limit).toBe(10)
    expect(value.ai_used).toBe(10)
    expect(value.storage_limit_bytes).toBe(100)
  }
})

test('pure local Studio estimates are zero while illustrated slides retain image cost', () => {
  const ctx = { imageEnabled: false, textEnabled: false, ttsEnabled: false }
  expect(estimateCalls('report', defaultOptions('report'), ctx)).toBe(0)
  expect(estimateCalls('flashcards', { ...defaultOptions('flashcards'), include_images: true }, ctx)).toBe(0)
  expect(estimateCalls('comic', defaultOptions('comic'), ctx)).toBe(0)
  expect(estimateCalls('audio', defaultOptions('audio'), ctx)).toBe(0)
  const illustrated = { ...defaultOptions('slides'), visual_mode: 'illustrated', page_count: 8 }
  expect(estimateCalls('slides', illustrated, ctx)).toBe(8)
})

test('audio subscription stops on logout and account switch, while parking keeps playback alive', () => {
  audio.bindAudioOwner('user-a')
  audio.ensureAudio('work-a', '合成标题 A', { has_audio: false, dialogue: [{ speaker: 'A', text: '第一段' }] }, true)
  expect(metadata.current?.title).toBe('合成标题 A')
  audio.parkAudio()
  expect(metadata.current?.title).toBe('合成标题 A')
  const before = cancellations
  emitUserSwitch('')
  expect(cancellations).toBeGreaterThan(before)
  expect(metadata.current).toBeNull()
  expect(audio.useStudioAudio).toBeFunction()

  audio.bindAudioOwner('user-a')
  audio.ensureAudio('work-a2', '账号 A', { has_audio: false, dialogue: [{ speaker: 'A', text: '继续' }] }, true)
  expect(metadata.current?.title).toBe('账号 A')
  emitUserSwitch('user-b')
  expect(metadata.current).toBeNull()
  expect(spoken.length).toBeGreaterThan(0)
})
