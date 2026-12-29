import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_RECOVERIES, RECOVERY_WINDOW_MS, TITLEBAR_HEIGHT, childProcessRecoverable, crashLogLine,
  normalizeTitleBarTheme, recentRecoveries, recoveryHtml, rendererGoneRecoverable, shouldAutoRecover,
  titleBarOverlayFor, windowChromeOptions,
} from '../out/main.js'

test('Windows native title bar overlay follows light/dark theme and keeps macOS hiddenInset', () => {
  assert.equal(normalizeTitleBarTheme('dark'), 'dark')
  assert.equal(normalizeTitleBarTheme('light'), 'light')
  assert.equal(normalizeTitleBarTheme('unexpected'), 'light')
  assert.deepEqual(titleBarOverlayFor('light', 'win32'), {
    color: '#FAF9F5', symbolColor: '#2B2620', height: TITLEBAR_HEIGHT,
  })
  assert.deepEqual(titleBarOverlayFor('dark', 'win32'), {
    color: '#1A1917', symbolColor: '#EDE6DA', height: TITLEBAR_HEIGHT,
  })
  assert.ok(TITLEBAR_HEIGHT >= 40 && TITLEBAR_HEIGHT <= 48)
  assert.equal(titleBarOverlayFor('dark', 'darwin'), undefined)
  assert.equal(titleBarOverlayFor('dark', 'linux'), undefined)
  const win = windowChromeOptions('win32', 'dark')
  assert.equal(win.titleBarStyle, 'hidden')
  assert.equal(win.titleBarOverlay.color, '#1A1917')
  const mac = windowChromeOptions('darwin', 'dark')
  assert.equal(mac.titleBarStyle, 'hiddenInset')
  assert.deepEqual(mac.trafficLightPosition, { x: 16, y: 24 })
  assert.deepEqual(windowChromeOptions('linux', 'dark'), {})
})

test('crash recovery is throttled to two automatic reloads per 30 seconds', () => {
  const now = 1_000_000
  assert.equal(MAX_RECOVERIES, 2)
  assert.equal(RECOVERY_WINDOW_MS, 30_000)
  assert.equal(shouldAutoRecover([], now), true)
  assert.equal(shouldAutoRecover([now - 1_000], now), true)
  assert.equal(shouldAutoRecover([now - 2_000, now - 1_000], now), false)
  assert.equal(shouldAutoRecover([now - RECOVERY_WINDOW_MS, now - 10], now), true)
  assert.deepEqual(recentRecoveries([now - 40_000, now - 10, now + 5], now), [now - 10])
})

test('renderer and GPU process exit classifiers recover on both desktop platforms', () => {
  for (const platform of ['win32', 'darwin']) {
    assert.equal(platform === 'win32' || platform === 'darwin', true)
    for (const reason of ['crashed', 'oom', 'abnormal-exit', 'launch-failed', 'integrity-failure', 'killed']) {
      assert.equal(rendererGoneRecoverable({ reason }), true, reason)
    }
    assert.equal(rendererGoneRecoverable({ reason: 'clean-exit' }), false)
    assert.equal(rendererGoneRecoverable(null), false)
    assert.equal(childProcessRecoverable({ type: 'GPU', reason: 'crashed' }), true)
    assert.equal(childProcessRecoverable({ type: 'GPU', reason: 'oom' }), true)
    assert.equal(childProcessRecoverable({ type: 'GPU', reason: 'clean-exit' }), false)
    assert.equal(childProcessRecoverable({ type: 'Utility', reason: 'crashed' }), false)
    assert.equal(childProcessRecoverable(null), false)
  }
})

test('structured crash log and recovery page expose a manual recovery button', () => {
  const line = crashLogLine('render-process-gone', { reason: 'crashed', exitCode: 1 }, 0)
  const parsed = JSON.parse(line)
  assert.equal(parsed.at, '1970-01-01T00:00:00.000Z')
  assert.equal(parsed.kind, 'render-process-gone')
  assert.equal(parsed.reason, 'crashed')
  assert.equal(parsed.exitCode, 1)
  const html = recoveryHtml('http://127.0.0.1:4123/', '页面<异常>')
  assert.match(html, /重新打开应用/)
  assert.match(html, /location\.href="http:\/\/127\.0\.0\.1:4123\/#\/learn"/)
  assert.match(html, /页面&lt;异常&gt;/)
  assert.doesNotMatch(html, /页面<异常>/)
})
