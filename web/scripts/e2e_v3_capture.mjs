// Supplement the denial path with an isolated synthetic frame. Never request an OS surface.
import assert from 'node:assert/strict'
import { withServer } from './unified_host.mjs'

await withServer(async ({ base, token, api, browser, read }) => {
  const video = await api('/v3/sources', {
    kind: 'video', title: 'Synthetic frame',
    url: 'https://www.bilibili.com/video/BV16x411V7Qg?p=2',
    text: 'WEBVTT\n\n00:00.000 --> 00:10.000\nFirst\n\n00:10.734 --> 00:21.000\nSecond',
  }, 'POST', 'unified')
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  page.setDefaultTimeout(8000)
  await page.route('https://player.bilibili.com/**', r => r.fulfill({ contentType: 'text/html', body: 'offline' }))
  await page.addInitScript(({ token, base }) => {
    if (location.origin !== base) return
    localStorage.setItem('lumina_bearer_token', token)
    navigator.mediaDevices.getDisplayMedia = async options => {
      if (options.audio !== false || options.video.displaySurface !== 'browser') throw Error('Unexpected device')
      const canvas = document.createElement('canvas')
      canvas.width = 480
      canvas.height = 270
      const ctx = canvas.getContext('2d')
      const stream = canvas.captureStream(20)
      const [track] = stream.getVideoTracks()
      window.synthetic = track
      track.getSettings = () => ({ displaySurface: 'browser' })
      track.cropTo = async target => {
        if (!(target instanceof CropTarget)) throw Error('Expected a Chrome crop target')
        window.didCrop = true
        let i = 0
        const timer = setInterval(() => {
          if (track.readyState === 'ended') return clearInterval(timer)
          ctx.fillStyle = '#1b6081'
          ctx.fillRect(0, 0, 480, 270)
          ctx.fillStyle = 'white'
          ctx.font = '24px sans-serif'
          ctx.fillText('Synthetic lecture frame ' + i++, 40, 135)
        }, 50)
      }
      return stream
    }
  }, { token, base })
  await page.goto(base + '/#/learn?source=' + video.source_id)
  const click = name => page.getByRole('button', { name, exact: true }).click()
  await click('0:10.734')
  await page.locator('.reader iframe').waitFor()
  const before = (await read('/v3/entitlements')).storage_bytes
  await click('截帧')
  await page.locator('img[alt="仅本地裁图预览"]').waitFor()
  assert.ok(await page.evaluate(() => window.didCrop && window.synthetic.readyState === 'ended'))
  assert.equal((await read('/v3/entitlements')).storage_bytes, before)
  const result = page.waitForResponse(r => r.url().endsWith('/v3/annotations') && r.request().method() === 'POST')
  await click('确认保存')
  assert.equal((await result).status(), 201)
  const [frame] = (await read('/v3/annotations?source_id=' + video.source_id)).items
  assert.equal(frame.anchor.start_ms, 10734)
  const image = await fetch(base + frame.image_url, { headers: { Authorization: 'Bearer ' + token } })
  assert.ok(image.ok)
  const bytes = (await image.arrayBuffer()).byteLength
  const after = await read('/v3/entitlements')
  assert.ok(bytes > 0 && after.storage_bytes - before === bytes && after.ai_used === 0)
  assert.deepEqual(errors, [])
  console.log('PASS synthetic Chrome frame: native CropTarget, stopped stream, preview before commit, timestamp 10734 ms, net bytes', bytes)
})
