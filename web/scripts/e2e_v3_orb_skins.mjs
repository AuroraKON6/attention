// Production build + Chrome WebGL + loopback model stub. Verifies the three orb skins,
// per-user preferences, cold-start isolation and companion sync.
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { join } from 'node:path'
import { root, web } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'
import { createServer } from 'vite'

const shots = join(root, '.orch/runs/run-attention-v101/screenshots')
const ORB_ASSET = /SignalOrb|CrystalizedBall|Strands|ogl/i
const ORB_WORDS = /SignalOrb|CrystalizedBall|Strands|teacher-orb-shell|orb-customizer/
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const PROP_HARNESS = `<!doctype html><html><body style="margin:0;background:#101014">
<div id="crystal" style="width:240px;height:240px"></div>
<div id="strands" style="width:240px;height:240px"></div>
<script type="module">
import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { CrystalizedBall } from '/src/components/orb/CrystalizedBall.tsx'
import { Strands } from '/src/components/orb/Strands.tsx'
const roots = {}
const baseCrystal = { preset: 'plasma', color: '#F25BD0', theme: 'dark', size: 0.86, paused: false, intro: false, interactive: false }
const baseStrands = { colors: ['#d95b56', '#ba5046', '#ffa24c', '#ffe0b3', '#93f1ff', '#3569fa', '#193d9b'], energy: 0, listening: false, interactive: false, clickPulse: false, intro: false, lightMode: false, maxDevicePixelRatio: 1 }
let rafSeq = 0
const rafQueue = new Map()
window.__mountOrb = (kind, props) => {
  if (roots[kind]) { const old = roots[kind]; roots[kind] = null; flushSync(() => old.unmount()) }
  roots[kind] = createRoot(document.getElementById(kind))
  flushSync(() => roots[kind].render(kind === 'crystal'
    ? React.createElement(CrystalizedBall, { ...baseCrystal, ...props })
    : React.createElement(Strands, { ...baseStrands, ...props })))
}
window.__freezeOrbRaf = () => {
  window.requestAnimationFrame = (cb) => { const id = ++rafSeq; rafQueue.set(id, cb); return id }
  window.cancelAnimationFrame = (id) => { rafQueue.delete(id) }
}
window.__stepOrb = (frames, stepMs, start) => {
  let t = start
  for (let f = 0; f < frames; f += 1) {
    const due = Array.from(rafQueue.values())
    rafQueue.clear()
    for (const cb of due) cb(t)
    t += stepMs
  }
}
window.__snapOrb = (kind, key) => {
  window.__stepOrb(12, 16, 1000)
  const canvas = document.querySelector('#' + kind + ' canvas')
  if (!canvas) return { ok: false }
  const gl = canvas.getContext('webgl2')
  const buf = new Uint8Array(canvas.width * canvas.height * 4)
  gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, buf)
  const snaps = window.__orbSnaps || (window.__orbSnaps = {})
  const prev = snaps[key]
  snaps[key] = buf
  if (!prev) return { ok: true, w: canvas.width, h: canvas.height, first: true }
  let changed = 0, max = 0
  for (let i = 0; i < buf.length; i += 4) {
    const d = Math.abs(buf[i] - prev[i]) + Math.abs(buf[i + 1] - prev[i + 1]) + Math.abs(buf[i + 2] - prev[i + 2]) + Math.abs(buf[i + 3] - prev[i + 3])
    if (d > 12) changed++
    if (d > max) max = d
  }
  return { ok: true, w: canvas.width, h: canvas.height, changed, ratio: +(changed / (buf.length / 4)).toFixed(4), max }
}
</script></body></html>`


async function painted(page, selector) {
  return page.evaluate(async (sel) => {
    const el = document.querySelector(sel)
    if (!el) return { ok: false, reason: 'canvas missing' }
    const gl = el.getContext('webgl2')
    if (!gl) return { ok: false, reason: 'no webgl2 context' }
    const result = await new Promise((resolve) => {
      requestAnimationFrame(() => {
        const w = el.width
        const h = el.height
        if (!w || !h) return resolve({ ok: false, reason: 'zero size' })
        const buf = new Uint8Array(w * h * 4)
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf)
        let lit = 0
        let sum = 0
        let max = 0
        const colors = new Set()
        for (let i = 0; i < buf.length; i += 4) {
          const r = buf[i]
          const g = buf[i + 1]
          const b = buf[i + 2]
          const a = buf[i + 3]
          if (a > 8 && r + g + b > 12) {
            lit++
            sum += r + g + b
            max = Math.max(max, r, g, b)
            if (colors.size < 96) colors.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3))
          }
        }
        const total = w * h
        resolve({
          ok: lit / total > 0.04 && colors.size >= 6 && max > 30,
          w, h, lit, ratio: +(lit / total).toFixed(3), colors: colors.size, avg: +(lit ? sum / (lit * 3) : 0).toFixed(1), max,
        })
      })
    })
    return result
  }, selector)
}

function setColor(page, field, hex) {
  return page.locator(`[data-color-input="${field}"]`).evaluate((el, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }, hex)
}

const prefsOf = (page, userId = 'unified') =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key) || 'null'), `lumina:orb-prefs:${userId}`)

const shellState = (page, rootSelector = '.teacher-intro') =>
  page.locator(`${rootSelector} [data-orb-shell]`).evaluate((el) => ({
    skin: el.getAttribute('data-orb-skin'),
    color: el.style.getPropertyValue('--orb-color'),
    highlight: el.style.getPropertyValue('--orb-highlight'),
  }))

async function openReviewTeacher(page, base) {
  await page.goto(base + '/#/review')
  await page.locator('.review-head .seg-item').filter({ hasText: '老师带复习' }).click()
  await page.locator('.teacher-intro [data-orb-shell]').waitFor()
}

await withServer(async ({ browser, base, token, issue }) => {
  await mkdir(shots, { recursive: true })
  const page = await browser.newPage({ viewport: { width: 1540, height: 960 }, deviceScaleFactor: 2, locale: 'zh-CN' })
  page.setDefaultTimeout(12000)
  const errors = []
  const consoleErrors = []
  const scripts = []
  let cold = true
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('response', async (res) => {
    const url = new URL(res.url())
    if (!url.pathname.endsWith('.js')) return
    let body = null
    try {
      body = await res.body()
    } catch {
      /* response body unavailable */
    }
    const entry = {
      url: url.pathname,
      ok: res.ok(),
      raw: body?.length ?? 0,
      gzip: body ? gzipSync(body).length : 0,
      text: body ? body.toString('utf8') : '',
      cold,
    }
    scripts.push(entry)
  })
  await page.addInitScript(({ token }) => {
    if (!localStorage.getItem('lumina_bearer_token')) localStorage.setItem('lumina_bearer_token', token)
    const raf = window.requestAnimationFrame.bind(window)
    const caf = window.cancelAnimationFrame.bind(window)
    const live = new Set()
    window.__rafLive = live
    window.requestAnimationFrame = (cb) => {
      let id = 0
      id = raf((t) => {
        live.delete(id)
        cb(t)
      })
      live.add(id)
      return id
    }
    window.cancelAnimationFrame = (id) => {
      live.delete(id)
      caf(id)
    }
  }, { token })

  // ---------- 1. Cold #/learn: no orb / ogl chunk at all ----------
  await page.goto(base + '/#/learn')
  await page.locator('.note-empty, .cm-line, .editor').first().waitFor()
  await page.waitForLoadState('networkidle')
  await wait(200)
  const coldScripts = scripts.filter((s) => s.cold)
  const coldGzip = coldScripts.reduce((sum, s) => sum + s.gzip, 0)
  const orbCold = coldScripts.filter((s) => ORB_ASSET.test(s.url) || ORB_WORDS.test(s.text))
  console.log('COLD #/learn scripts:', coldScripts.map((s) => s.url.replace('/assets/', '')).join(', '))
  console.log('COLD #/learn JS gzip bytes:', coldGzip, 'orb-related gzip bytes:', orbCold.reduce((sum, s) => sum + s.gzip, 0))
  assert.deepEqual(orbCold.map((s) => s.url), [], 'cold #/learn must not fetch any orb/ogl chunk')
  assert.equal(coldScripts.some((s) => /ReviewView|CompanionMode|SignalOrb|CrystalizedBall|Strands|TeacherOrb/.test(s.url)), false)
  assert.ok(coldScripts.length > 0 && coldGzip > 0)
  cold = false

  // ---------- 2. Review teacher tab: default SignalOrb ----------
  await openReviewTeacher(page, base)
  let shot = await shellState(page)
  assert.equal(shot.skin, 'signal')
  assert.equal(shot.color, '#2852f5')
  assert.equal(shot.highlight, '#7ec9ff')
  await page.locator('.signal-orb__surface[data-ready]').waitFor()
  await wait(450)
  const signalPixels = await painted(page, '.signal-orb__surface')
  console.log('SignalOrb painted', signalPixels)
  assert.ok(signalPixels.ok, 'SignalOrb canvas must paint non-blank pixels')
  assert.ok(scripts.some((s) => /SignalOrb-/.test(s.url)), 'SignalOrb chunk loaded on demand')
  assert.equal(scripts.some((s) => /CrystalizedBall-|Strands-/.test(s.url)), false, 'other skins stay unloaded')

  // Open customizer, exercise scheme + custom colour inputs on skin 1.
  await page.locator('.teacher-intro .orb-customize-btn').click()
  await page.locator('[data-orb-customizer]').waitFor()
  assert.equal(await page.locator('[data-orb-customizer] [data-skin]').count(), 3)
  assert.equal(await page.locator('[data-orb-customizer] [data-scheme]').count(), 7)
  await page.locator('[data-scheme="clay"]').click()
  let prefs = await prefsOf(page)
  assert.equal(prefs.color, '#c96442')
  assert.equal(prefs.highlight, '#f5b78a')
  assert.equal(prefs.skin, 'signal')
  await setColor(page, 'color', '#b85c38')
  await setColor(page, 'highlight', '#ffd2a8')
  await wait(250)
  prefs = await prefsOf(page)
  assert.equal(prefs.color, '#b85c38')
  assert.equal(prefs.highlight, '#ffd2a8')
  shot = await shellState(page)
  assert.equal(shot.color, '#b85c38')
  assert.equal(shot.highlight, '#ffd2a8')
  await page.evaluate(() => document.fonts.ready)
  await wait(300)
  await page.screenshot({ path: join(shots, 'orb-signal-review.png'), animations: 'disabled' })
  const signalCustom = await painted(page, '.signal-orb__surface')
  assert.ok(signalCustom.ok)
  console.log('PASS SignalOrb default + clay scheme + custom hex persisted; palette open screenshot')

  // ---------- 3. CrystalizedBall: preset + custom colour ----------
  await page.locator('[data-orb-customizer] [data-skin="crystal"]').click()
  await page.locator('.teacher-intro [data-orb-shell][data-orb-skin="crystal"]').waitFor()
  await page.locator('.crystalized-ball canvas').waitFor()
  await page.locator('.crystalized-ball[data-ready]').waitFor()
  assert.ok(await page.locator('[data-orb-customizer] [data-crystal-preset]').count() === 8)
  await page.locator('[data-crystal-preset="aurora"]').click()
  prefs = await prefsOf(page)
  assert.equal(prefs.skin, 'crystal')
  assert.equal(prefs.crystalPreset, 'aurora')
  assert.equal(prefs.color, '#5cffc8')
  await setColor(page, 'color', '#ff3d81')
  await wait(2400)
  prefs = await prefsOf(page)
  assert.equal(prefs.color, '#ff3d81')
  shot = await shellState(page)
  assert.equal(shot.skin, 'crystal')
  assert.equal(shot.color, '#ff3d81')
  assert.ok(scripts.some((s) => /CrystalizedBall-/.test(s.url)), 'CrystalizedBall chunk loaded on demand')
  const crystalPixels = await painted(page, '.crystalized-ball canvas')
  console.log('CrystalizedBall painted', crystalPixels)
  assert.ok(crystalPixels.ok, 'CrystalizedBall canvas must paint non-blank pixels')
  await page.screenshot({ path: join(shots, 'orb-crystal-review.png'), animations: 'disabled' })
  console.log('PASS CrystalizedBall aurora preset + custom hex screenshot')

  // Hiding the tab cancels the crystal RAF loop; becoming visible again restarts it.
  const rafSize = () => page.evaluate(() => window.__rafLive.size)
  const liveVisible = await rafSize()
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await wait(350)
  const hiddenA = await rafSize()
  await wait(500)
  const hiddenB = await rafSize()
  console.log('CrystalizedBall RAF hidden', liveVisible, hiddenA, hiddenB)
  assert.ok(hiddenB <= 2 && hiddenB <= hiddenA, 'CrystalizedBall RAF loop must stop while document is hidden')
  await page.evaluate(() => {
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await wait(450)
  const resumed = await rafSize()
  console.log('CrystalizedBall RAF resumed', resumed)
  assert.ok(resumed > hiddenB, 'CrystalizedBall RAF loop must resume when document becomes visible')

  // IntersectionObserver invisibility also stops the loop, and restoring visibility resumes it.
  await page.locator('.teacher-intro [data-orb-shell]').evaluate((el) => { el.style.display = 'none' })
  await wait(350)
  const offA = await rafSize()
  await wait(500)
  const offB = await rafSize()
  console.log('CrystalizedBall RAF offscreen', offA, offB)
  assert.ok(offB <= 2 && offB <= offA, 'CrystalizedBall RAF loop must stop when its container is not intersecting')
  await page.locator('.teacher-intro [data-orb-shell]').evaluate((el) => { el.style.display = '' })
  await wait(450)
  const back = await rafSize()
  console.log('CrystalizedBall RAF back', back)
  assert.ok(back > offB, 'CrystalizedBall RAF loop must restart when its container is visible again')
  console.log('PASS CrystalizedBall cancels RAF when hidden/offscreen and resumes when visible')

  // ---------- 4. Strands: custom colour ----------
  await page.locator('[data-orb-customizer] [data-skin="strands"]').click()
  await page.locator('.teacher-intro [data-orb-shell][data-orb-skin="strands"]').waitFor()
  await page.locator('.strands-container canvas').waitFor()
  await page.locator('.strands-container[data-ready]').waitFor()
  await setColor(page, 'color', '#d97706')
  await setColor(page, 'highlight', '#fde68a')
  await wait(1800)
  prefs = await prefsOf(page)
  assert.equal(prefs.skin, 'strands')
  assert.equal(prefs.color, '#d97706')
  assert.equal(prefs.highlight, '#fde68a')
  assert.ok(scripts.some((s) => /Strands-/.test(s.url)), 'Strands chunk loaded on demand')
  const strandsPixels = await painted(page, '.strands-container canvas')
  console.log('Strands painted', strandsPixels)
  assert.ok(strandsPixels.ok, 'Strands canvas must paint non-blank pixels')
  await page.screenshot({ path: join(shots, 'orb-strands-review.png'), animations: 'disabled' })
  console.log('PASS Strands custom colour screenshot')

  // ---------- 5. Reload persistence + per-user isolation ----------
  await page.keyboard.press('Escape')
  await page.locator('[data-orb-customizer]').waitFor({ state: 'detached' })
  await page.reload()
  await page.locator('.review-head .seg-item').filter({ hasText: '老师带复习' }).click()
  await page.locator('.teacher-intro [data-orb-shell][data-orb-skin="strands"]').waitFor()
  await page.locator('.strands-container[data-ready]').waitFor()
  shot = await shellState(page)
  assert.equal(shot.color, '#d97706')
  assert.equal(shot.highlight, '#fde68a')
  assert.deepEqual(await prefsOf(page), { skin: 'strands', color: '#d97706', highlight: '#fde68a', crystalPreset: 'aurora' })

  await page.evaluate((t) => localStorage.setItem('lumina_bearer_token', t), issue('another-user'))
  await page.reload()
  await page.locator('.review-head .seg-item').filter({ hasText: '老师带复习' }).click()
  await page.locator('.teacher-intro [data-orb-shell][data-orb-skin="signal"]').waitFor()
  const other = await prefsOf(page, 'another-user')
  assert.equal(other, null, 'another user starts without prefs')
  shot = await shellState(page)
  assert.equal(shot.color, '#2852f5')
  assert.equal(shot.highlight, '#7ec9ff')
  assert.equal((await prefsOf(page, 'unified')).skin, 'strands')

  // Outside click closes; reset restores defaults for this account only.
  await page.locator('.teacher-intro .orb-customize-btn').click()
  await page.locator('[data-orb-customizer]').waitFor()
  await page.locator('.review-head .page-title, .page-title').first().click()
  await page.locator('[data-orb-customizer]').waitFor({ state: 'detached' })
  await page.locator('.teacher-intro .orb-customize-btn').click()
  await page.locator('[data-scheme="rose"]').click()
  assert.equal((await prefsOf(page, 'another-user')).color, '#e11d48')
  await page.locator('[data-orb-reset]').click()
  await page.locator('[data-orb-customizer]').waitFor({ state: 'detached' })
  assert.deepEqual(await prefsOf(page, 'another-user'), { skin: 'signal', color: '#2852f5', highlight: '#7ec9ff', crystalPreset: 'plasma' })
  shot = await shellState(page)
  assert.equal(shot.color, '#2852f5')
  assert.equal((await prefsOf(page, 'unified')).skin, 'strands')
  console.log('PASS reload persistence + per-user pref isolation + Esc/outside close + reset')

  // Restore the first account (persisted strands skin).
  await page.evaluate((t) => localStorage.setItem('lumina_bearer_token', t), token)
  await page.reload()
  await page.locator('.review-head .seg-item').filter({ hasText: '老师带复习' }).click()
  await page.locator('.teacher-intro [data-orb-shell][data-orb-skin="strands"]').waitFor()
  await page.locator('.strands-container[data-ready]').waitFor()

  // ---------- 6. Companion sync, dark theme, cleanup ----------
  await page.evaluate(() => { location.hash = '#/learn' })
  await page.locator('[data-tools-trigger]:visible').first().click()
  await page.getByRole('menuitemcheckbox', { name: '陪学模式' }).click()
  await page.locator('.dock .companion-orb-wrap [data-orb-shell]').waitFor()
  await page.locator('.dock .strands-container canvas').waitFor()
  await page.locator('.dock .strands-container[data-ready]').waitFor()
  const comp = await shellState(page, '.dock .companion-orb-wrap')
  assert.equal(comp.skin, 'strands')
  assert.equal(comp.color, '#d97706')
  assert.equal(comp.highlight, '#fde68a')
  await wait(1800)
  const compPixels = await painted(page, '.dock .strands-container canvas')
  console.log('Companion orb painted', compPixels)
  assert.ok(compPixels.ok, 'companion orb must paint')

  // Toggle dark theme from the tools menu while the companion is open.
  await page.locator('[data-tools-trigger]:visible').first().click()
  await page.getByRole('menuitem', { name: '深色外观' }).click()
  await page.locator('html[data-theme="dark"]').waitFor()
  await wait(700)
  await page.screenshot({ path: join(shots, 'orb-companion-dark.png'), animations: 'disabled' })
  console.log('PASS companion synced persisted skin/colour in dark theme screenshot')

  // Collapse the dock: orb unmounts and its RAF loop stops.
  const liveBefore = await page.evaluate(() => window.__rafLive.size)
  await page.getByRole('button', { name: '收起伴学舱' }).click()
  await page.locator('.dock').waitFor({ state: 'detached' })
  await page.locator('.capsule-orb').waitFor()
  await page.locator('.teacher-orb-shell').waitFor({ state: 'detached' })
  const capsule = await page.locator('.capsule-orb').evaluate((el) => ({
    c1: el.style.getPropertyValue('--c1'),
    c2: el.style.getPropertyValue('--c2'),
    c3: el.style.getPropertyValue('--c3'),
  }))
  assert.equal(capsule.c1, '#d97706')
  assert.equal(capsule.c2, '#fde68a')
  assert.match(capsule.c3, /color-mix/)
  await wait(350)
  const liveA = await page.evaluate(() => window.__rafLive.size)
  await wait(600)
  const liveB = await page.evaluate(() => window.__rafLive.size)
  console.log('RAF live ids: before collapse', liveBefore, 'after', liveA, liveB)
  assert.ok(liveB <= liveA, 'no orb RAF loop keeps spinning after collapsing the companion')
  assert.ok(liveB <= 2, 'orb animation loop stopped after collapse')

  assert.deepEqual(errors, [])
  assert.deepEqual(consoleErrors, [])
  console.log('PASS 0 pageerror, 0 console error across all skins and companion lifecycle')


  // ---------- 7. Every orb visual prop alters deterministic WebGL2 canvas pixels ----------
  const harnessName = 'orb-harness-' + process.pid + '.html'
  const harnessPath = join(web, harnessName)
  await writeFile(harnessPath, PROP_HARNESS)
  const vite = await createServer({ root: web, logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: false } })
  let propContext
  try {
    await vite.listen()
    const viteUrl = vite.resolvedUrls.local[0].replace(/\/$/, '')
    propContext = await browser.newContext({ viewport: { width: 560, height: 580 }, deviceScaleFactor: 1 })
    const propPage = await propContext.newPage()
    propPage.setDefaultTimeout(20000)
    const propErrors = []
    propPage.on('pageerror', (err) => propErrors.push(err.message))
    await propPage.goto(viteUrl + '/' + harnessName)
    await propPage.waitForFunction(() => typeof window.__mountOrb === 'function')
    await propPage.evaluate(() => window.__freezeOrbRaf())
    const mount = async (kind, props) => {
      await propPage.evaluate(({ kind, props }) => window.__mountOrb(kind, props), { kind, props })
      await wait(60)
    }
    const snap = (kind, key) => propPage.evaluate(({ kind, key }) => window.__snapOrb(kind, key), { kind, key })
    await mount('crystal', {})
    await propPage.locator('#crystal canvas').waitFor()
    await snap('crystal', 'crystal-same')
    await mount('crystal', {})
    assert.equal((await snap('crystal', 'crystal-same')).changed, 0, 'frozen-time crystal repaint must be deterministic')
    const crystalCases = [
      ['preset', { preset: 'plasma' }, { preset: 'ember' }], ['color', { color: '#F25BD0' }, { color: '#5CFFC8' }],
      ['theme', { theme: 'dark' }, { theme: 'light' }], ['size', { size: 0.5 }, { size: 0.95 }],
      ['strands', { strands: 2 }, { strands: 8 }], ['crackle', { crackle: 0 }, { crackle: 1.3 }],
      ['flares', { flares: 0 }, { flares: 1.4 }], ['glow', { glow: 0.2 }, { glow: 1.5 }],
      ['sparks', { sparks: 0 }, { sparks: 1.2 }], ['particleCount', { particleCount: 4000 }, { particleCount: 32000 }],
      ['fill', { fill: 0.2 }, { fill: 0.9 }], ['motion', { motion: 'rise' }, { motion: 'orbit' }],
      ['particleShape', { particleShape: 'round' }, { particleShape: 'square' }], ['depth', { depth: 0.15 }, { depth: 0.95 }],
      ['sway', { sway: 0 }, { sway: 1.1 }], ['twinkle', { twinkle: 0.1 }, { twinkle: 1.2 }],
      ['haze', { haze: 0.1 }, { haze: 1.2 }], ['speed', { speed: 0.3 }, { speed: 1.8 }],
      ['dustSpeed', { dustSpeed: 0.3 }, { dustSpeed: 2.0 }], ['state', { state: 'idle' }, { state: 'speaking' }],
      ['level', { state: 'thinking', level: 0.1 }, { state: 'thinking', level: 0.95 }],
      ['intro', { intro: false }, { intro: true }],
    ]
    for (const [prop, low, high] of crystalCases) {
      await mount('crystal', low)
      await snap('crystal', 'crystal-' + prop)
      await mount('crystal', high)
      const diff = await snap('crystal', 'crystal-' + prop)
      console.log('CrystalizedBall prop pixel diff', prop, diff)
      assert.ok(diff.ok && diff.changed > 20 && diff.ratio > 0.0005, 'CrystalizedBall prop ' + prop + ' must alter canvas pixels')
    }
    await mount('strands', {})
    await propPage.locator('#strands canvas').waitFor()
    await snap('strands', 'strands-same')
    await mount('strands', {})
    assert.equal((await snap('strands', 'strands-same')).changed, 0, 'frozen-time strands repaint must be deterministic')
    const defaultColors = ['#d95b56', '#ba5046', '#ffa24c', '#ffe0b3', '#93f1ff', '#3569fa', '#193d9b']
    const altColors = ['#22c55e', '#84cc16', '#f59e0b', '#f43f5e', '#a855f7', '#0ea5e9', '#14b8a6']
    const strandCases = [
      ['colors', { colors: defaultColors }, { colors: altColors }],
      ['color', { colors: undefined, color: '#d97706' }, { colors: undefined, color: '#2563eb' }],
      ['accent', { colors: undefined, color: '#d97706', accent: '#fde68a' }, { colors: undefined, color: '#d97706', accent: '#60a5fa' }],
      ['count', { count: 3 }, { count: 7 }], ['speed', { speed: 0.3 }, { speed: 1.8 }],
      ['amplitude', { amplitude: 0.2 }, { amplitude: 1.8 }], ['waviness', { waviness: 0.2 }, { waviness: 1.8 }],
      ['energy', { energy: 0 }, { energy: 1.5 }], ['thickness', { thickness: 0.3 }, { thickness: 2.0 }],
      ['spread', { spread: 0.4 }, { spread: 1.6 }], ['glow', { glow: 0.2 }, { glow: 1.8 }],
      ['taper', { taper: 0 }, { taper: 1.3 }], ['intensity', { intensity: 0.2 }, { intensity: 1.8 }],
      ['saturation', { saturation: 0.2 }, { saturation: 1.8 }], ['hueShift', { hueShift: 0 }, { hueShift: 140 }],
      ['scale', { scale: 0.5 }, { scale: 1.4 }], ['glass', { glass: false }, { glass: true }],
      ['glassSize', { glassSize: 0.5 }, { glassSize: 1.4 }], ['refraction', { refraction: 0 }, { refraction: 2 }],
      ['rim', { rim: 0 }, { rim: 2 }], ['dispersion', { dispersion: 0 }, { dispersion: 1.8 }],
      ['listening', { listening: false }, { listening: true }], ['level', { level: 0.1 }, { level: 1.0 }],
      ['intro', { intro: false }, { intro: true }], ['lightMode', { lightMode: false }, { lightMode: true }],
      ['opacity', { opacity: 0.2 }, { opacity: 1.3 }],
    ]
    for (const [prop, low, high] of strandCases) {
      await mount('strands', low)
      await snap('strands', 'strands-' + prop)
      await mount('strands', high)
      const diff = await snap('strands', 'strands-' + prop)
      console.log('Strands prop pixel diff', prop, diff)
      assert.ok(diff.ok && diff.changed > 20 && diff.ratio > 0.0005, 'Strands prop ' + prop + ' must alter canvas pixels')
    }
    assert.deepEqual(propErrors, [])
    console.log('PASS all ' + (crystalCases.length + strandCases.length) + ' orb visual props alter deterministic WebGL2 canvas pixels')
  } finally {
    await propContext?.close()
    await vite.close()
    await rm(harnessPath, { force: true })
  }

  // ---------- 8. No WebGL2: CrystalizedBall degrades to its CSS gradient fallback ----------
  const fallbackContext = await browser.newContext({ viewport: { width: 1540, height: 960 }, deviceScaleFactor: 2, locale: 'zh-CN' })
  const fallbackPage = await fallbackContext.newPage()
  fallbackPage.setDefaultTimeout(12000)
  const fallbackErrors = []
  fallbackPage.on('pageerror', (err) => fallbackErrors.push(err.message))
  await fallbackPage.addInitScript(({ token }) => {
    localStorage.setItem('lumina_bearer_token', token)
    localStorage.setItem('lumina.theme', 'light')
    localStorage.setItem('lumina:orb-prefs:unified', JSON.stringify({
      skin: 'crystal', color: '#ff3d81', highlight: '#f5b78a', crystalPreset: 'aurora',
    }))
    const original = HTMLCanvasElement.prototype.getContext
    window.__webgl2Blocked = 0
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (type === 'webgl2') {
        window.__webgl2Blocked += 1
        return null
      }
      return original.call(this, type, ...args)
    }
  }, { token })
  await fallbackPage.goto(base + '/#/review')
  await fallbackPage.locator('.review-head .seg-item').filter({ hasText: '老师带复习' }).click()
  await fallbackPage.locator('.teacher-intro [data-orb-shell][data-orb-skin="crystal"]').waitFor()
  const fallback = fallbackPage.locator('.teacher-intro .crystalized-ball[data-orb-fallback]')
  await fallback.waitFor()
  await fallback.locator('.orb-fallback-gradient').waitFor()
  assert.equal(await fallback.locator('canvas').count(), 0, 'failed WebGL2 probe must not append a blank canvas')
  assert.ok((await fallbackPage.evaluate(() => window.__webgl2Blocked)) >= 1, 'WebGL2 probe must run before engine creation')
  await wait(350)
  assert.deepEqual(fallbackErrors, [])
  console.log('PASS CrystalizedBall falls back to CSS gradient when WebGL2 is unavailable')
  await fallbackContext.close()
}, undefined)
