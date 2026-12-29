// Production build, private temporary JWT account, real file chooser, same-origin Uvicorn.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const shots = join(root, '.orch/runs/run-lumina-v3-local-import/screenshots')
await mkdir(shots, { recursive: true })

await withServer(async ({ browser, base, token, pdfFile, read, calls }) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: 'zh-CN' })
  page.setDefaultTimeout(10000)
  const errors = [], paths = [], writes = []
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()) })
  page.on('pageerror', err => errors.push(err.message))
  page.on('websocket', () => errors.push('Unexpected WebSocket'))
  page.on('response', res => { if (res.status() >= 400) errors.push(res.status()) })
  page.on('request', req => {
    const path = new URL(req.url()).pathname
    paths.push(path)
    if (req.method() === 'POST') writes.push(path)
  })
  await page.addInitScript(({ base, token }) => {
    if (location.origin === base) localStorage.setItem('lumina_bearer_token', token)
  }, { base, token })
  const loc = selector => page.locator(selector)
  const click = name => page.getByRole('button', { name, exact: true }).click()
  const dialog = loc('.reader-import')
  const title = dialog.locator('input.input:not([inputmode])')
  const body = dialog.locator('textarea')
  const pick = async (file, subtitle = false) => {
    const chooser = page.waitForEvent('filechooser')
    await click(subtitle ? '选择本地字幕文件' : '选择本地文件')
    await (await chooser).setFiles(file)
  }
  const drop = async (name, data, type = 'text/plain') => {
    const transfer = await page.evaluateHandle(({ name, str, type }) => {
      const dt = new DataTransfer()
      dt.items.add(new File([Uint8Array.from(atob(str), ch => ch.charCodeAt(0))], name, { type }))
      return dt
    }, { name, str: Buffer.from(data).toString('base64'), type })
    await loc('.local-pick').dispatchEvent('dragover', { dataTransfer: transfer })
    await loc('.local-pick').dispatchEvent('drop', { dataTransfer: transfer })
    await transfer.dispose()
  }
  const capture = async name => {
    await page.evaluate(() => document.fonts.ready)
    await loc('.toast').first().waitFor({ state: 'hidden' })
    await page.screenshot({ path: join(shots, name + '.jpg'), quality: 92, animations: 'disabled', caret: 'hide' })
  }
  const ensure = async (name, text, label) => {
    await dialog.getByText(name, { exact: true }).waitFor()
    assert.equal(await title.inputValue(), label)
    assert.equal(await body.inputValue(), text)
    assert.ok((await loc('.local-pick').boundingBox()).height >= 44)
    assert.ok((await dialog.getByRole('button', { name: '清除' }).boundingBox()).height >= 44)
  }
  const submit = async path => {
    const response = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === path)
    await click('导入')
    const res = await response
    assert.equal(res.status(), 201)
    const source = await res.json()
    await page.waitForURL(url => url.hash.includes(source.source_id))
    return source
  }
  const add = async tab => {
    await loc('.library-sources [aria-label="添加资料"]').click()
    await dialog.waitFor()
    if (tab) await click(tab)
  }
  await page.goto(base + '/#/learn')
  await loc('.note-empty-actions').waitFor()
  assert.ok(!paths.some(p => /ImportDialog|PdfReader|pdf\.worker/.test(p)))
  await loc('.note-empty-actions').getByText('添加资料').click()
  await click('资料文本')
  await capture('choose')
  const dir = dirname(pdfFile)
  const md = join(dir, '光学.第1讲.md')
  const lecture = '# 光的传播\n\n折射定律描述光线穿过不同介质时的方向变化。\n\n**观察**：水中的铅笔看起来弯折了。'
  await writeFile(md, '\ufeff' + lecture.replaceAll('\n', '\r\n'))
  await pick(md)
  await ensure('光学.第1讲.md', lecture, '光学.第1讲')
  assert.match(await loc('.local-pick small').innerText(), /^\d+ B /)
  await click('清除')
  assert.equal(await title.inputValue(), '')
  assert.equal(await body.inputValue(), '')
  await pick(md)
  await ensure('光学.第1讲.md', lecture, '光学.第1讲')
  await capture('filled')
  await click('网课链接')
  assert.equal(await body.inputValue(), '')
  await click('资料文本')
  await ensure('光学.第1讲.md', lecture, '光学.第1讲')
  const edited = lecture + '\n\n思考题：入射角改变后会发生什么？'
  await body.fill(edited)
  for (const [name, data, msg] of [
    ['错误.docx', 'not a text file', /不支持这种文件/],
    ['无效.txt', [0xff, 0xfe, 0x80], /无法按 UTF-8 读取/],
    ['二进制.txt', [0x00, 0x41], /二进制内容/],
    ['空白.txt', '\n   ', /文件内容为空/],
  ]) {
    await drop(name, data)
    await dialog.getByRole('alert').getByText(msg).waitFor()
    await ensure('光学.第1讲.md', edited, '光学.第1讲')
  }
  const large = join(dir, '超限.txt')
  await writeFile(large, Buffer.alloc(8 * 1024 ** 2 + 1))
  await pick(large)
  await dialog.getByRole('alert').getByText(/超过 8 MiB/).waitFor()
  await ensure('光学.第1讲.md', edited, '光学.第1讲')
  await capture('oversize')
  assert.deepEqual(writes, [])
  const out = await submit('/v3/sources')
  assert.equal(out.title, '光学.第1讲')
  assert.equal(out.url, null)
  assert.equal(out.kind, 'article')
  assert.ok((await read('/v3/sources/' + out.source_id + '/units')).items.some(n => n.body.includes('思考题')))
  const paragraph = loc('.reader-article p').filter({ hasText: '折射定律' }).first()
  await paragraph.waitFor()
  await paragraph.evaluate(el => window.getSelection().setBaseAndExtent(el.firstChild, 0, el.firstChild, 4))
  await click('存摘录')
  await paragraph.locator('mark').waitFor()
  assert.equal(await paragraph.locator('mark').innerText(), '折射定律')
  await page.reload()
  await paragraph.locator('mark').waitFor()
  assert.equal((await read('/v3/annotations?source_id=' + out.source_id)).items[0].quote, '折射定律')
  await capture('highlight')
  console.log('PASS local MD chooser, BOM, CRLF, clear/reselect, errors, edit, submit and highlight after reload')

  await add('网页')
  await click('选择本地文件或粘贴私有文本')
  await title.fill('自定义标题')
  await drop('温度.txt', '摄氏度与华氏度的换算')
  await ensure('温度.txt', '摄氏度与华氏度的换算', '自定义标题')
  await click('清除')
  assert.equal(await title.inputValue(), '自定义标题')
  await body.fill('手动粘贴正文')
  assert.equal(await page.getByRole('button', { name: '导入', exact: true }).isEnabled(), true)
  await drop('温度.txt', '摄氏度与华氏度的换算')
  await ensure('温度.txt', '摄氏度与华氏度的换算', '自定义标题')
  assert.equal((await submit('/v3/sources')).title, '自定义标题')
  await loc('.reader-article').filter({ hasText: '摄氏度与华氏度的换算' }).waitFor()
  await add()
  await dialog.locator('input[inputmode=url]').fill('https://www.bilibili.com/video/BV16x411V7Qg?p=2')
  for (const [ext, contents] of [
    ['srt', '1\n00:00:01,123 --> 00:00:04,000\n第一课'],
    ['vtt', 'WEBVTT\n\n00:00.123 --> 00:02.000\n第一课'],
    ['json', '{"body":[{"from":1.2,"to":5,"content":"第一课"}]}'],
    ['json3', '{"events":[{"tStartMs":1234,"dDurationMs":5000,"segs":[{"utf8":"光的反射"}]}]}'],
  ]) {
    const filename = '物理课.' + ext
    const path = join(dir, filename)
    await writeFile(path, contents)
    await pick(path, true)
    await ensure(filename, contents, '物理课')
  }
  await capture('subtitles')
  const video = await submit('/v3/sources')
  assert.equal(video.kind, 'video')
  await loc('.cue-text').filter({ hasText: '光的反射' }).waitFor()
  assert.equal((await read('/v3/sources/' + video.source_id + '/timeline')).items[0].start_ms, 1234)
  assert.ok(!paths.some(p => /PdfReader|pdf\.worker/.test(p)))
  console.log('PASS article fallback, dropped TXT, manual title, SRT/VTT/JSON/JSON3 chooser, 1234 ms')

  await add('资料文本')
  await drop('误选讲义.pdf', await readFile(pdfFile), '')
  await dialog.getByRole('alert').getByText(/这是 PDF/).waitFor()
  await click('切换到 PDF')
  await dialog.getByText('误选讲义.pdf').waitFor()
  assert.ok(!paths.some(p => /PdfReader|pdf\.worker/.test(p)))
  const pdf = await submit('/v3/sources')
  assert.equal(pdf.unit_count, 100)
  await loc('[data-page="1"][aria-busy=false]').waitFor()
  assert.deepEqual(calls, [])
  assert.deepEqual(errors, [])
  console.log('PASS dropped PDF handed off and read without reselection, no console errors, WS or AI calls')
  await page.close()

  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
    hasTouch: true, isMobile: true, locale: 'zh-CN' })
  await phone.addInitScript(t => localStorage.setItem('lumina_bearer_token', t), token)
  await phone.goto(base + '/#/learn')
  await phone.locator('.note-empty-actions').getByText('添加资料').tap()
  await phone.getByRole('button', { name: '资料文本' }).tap()
  const mobile = phone.locator('.reader-import')
  const trigger = mobile.getByRole('button', { name: '选择本地文件' })
  assert.ok((await trigger.boundingBox()).height >= 44)
  const chooser = phone.waitForEvent('filechooser')
  await trigger.tap()
  const filename = '一份很长的讲义名称'.repeat(5) + '.Markdown'
  await writeFile(join(dir, filename), lecture)
  await (await chooser).setFiles(join(dir, filename))
  await mobile.getByText(filename, { exact: true }).waitFor()
  assert.equal(await mobile.locator('textarea').inputValue(), lecture)
  const clear = mobile.getByRole('button', { name: '清除' })
  assert.ok((await clear.boundingBox()).height >= 44)
  assert.ok(await phone.locator('.dialog').evaluate(el => el.scrollWidth <= el.clientWidth))
  await phone.screenshot({ path: join(shots, 'phone.jpg'), quality: 92, animations: 'disabled', caret: 'hide' })
  await clear.tap()
  assert.equal(await mobile.locator('textarea').inputValue(), '')
  await phone.close()
  console.log('PASS touch chooser, .Markdown, long name, no overflow and 44 px controls')
})
