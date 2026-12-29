// Failure injection only at the HTTP boundary of the same-origin production build.
import assert from 'node:assert/strict'

export async function faultCases({ browser, base, api, token }) {
  const errors = []
  const create = (data, who) => api('/v3/documents', data, 'POST', who)
  async function open(who, context) {
    const page = context ? await context.newPage() : await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(5000)
    page.on('pageerror', e => errors.push(e.message))
    await page.addInitScript(jwt => localStorage.setItem('lumina_bearer_token', jwt), token(who))
    return page
  }

  async function rejected(status) {
    const who = 'retry-' + status
    const note = await create({ kind: 'note', title: '保存' + status }, who)
    const endpoint = '/v3/documents/' + note.id
    const page = await open(who)
    const requests = []
    const draftKey = 'lumina.draft.jwt.' + who + '.' + note.id
    const draft = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), draftKey)
    await page.clock.install()
    await page.route(base + endpoint, route => {
      if (route.request().method() !== 'PATCH') return route.continue()
      requests.push(route.request().postDataJSON())
      // 422 comes from the real validator. Other errors are deterministic transport injections.
      if (status === 422 || requests.length > 1) return route.continue()
      return route.fulfill({ status, json: { detail: 'test_status_' + status } })
    })
    await page.goto(base + '/#/learn?doc=' + note.id)
    await page.locator('.cm-content').focus()
    const failure = page.waitForResponse(r => r.url() === base + endpoint && r.request().method() === 'PATCH')
    if (status === 422) await page.locator('.note-title-input').fill('标题/不能含斜杠')
    await page.locator('.cm-content').focus()
    await page.keyboard.insertText('本地正文')
    assert.equal((await failure).status(), status)
    await page.locator(status === 503 ? '.save-state.is-busy' : '.save-state.is-error').waitFor()
    assert.equal((await draft()).markdown, '本地正文')
    for (let i = 0; i < 3; i++) await page.clock.fastForward(16_000)
    await page.waitForLoadState('networkidle')
    if (status !== 503) {
      assert.equal(requests.length, 1, 'Automatic retry after ' + status)
      assert.equal((await draft()).markdown, '本地正文')
      await page.locator('.note-sheet').getByText(new RegExp(String(status))).waitFor()
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await page.reload()
      await page.locator('.save-state.is-error').waitFor()
      await page.clock.fastForward(16_000)
      assert.equal(requests.length, 1, 'Resubmission on reload after ' + status)
      if (status === 422) await page.locator('.note-title-input').fill('已修正标题')
      else await page.getByRole('button', { name: '重试保存' }).click()
    }
    await page.locator('.save-state.is-saved').waitFor()
    assert.equal(requests.length, 2)
    assert.equal(await draft(), null)
    assert.equal((await api(endpoint, undefined, 'GET', who)).markdown, '本地正文')
    await page.close()
    console.log('PASS PATCH', status, status === 503 ? 'transient retry' : 'no retry for 48s, draft across reload, recovery')
  }

  async function scopedTree() {
    const a = 'scope-a', b = 'scope-b'
    const folder = await create({ kind: 'folder', title: '已展开' }, a)
    await create({ kind: 'note', title: '仅甲可见', parent_id: folder.id }, a)
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await open(a, context)
    await page.addInitScript(id => {
      localStorage.setItem('lumina.tree.jwt.scope-a', JSON.stringify([id]))
      window.unscopedAccess = []
      for (const method of ['getItem', 'setItem']) {
        const original = Storage.prototype[method]
        Storage.prototype[method] = function (key, ...args) {
          if (key === 'lumina.tree.') window.unscopedAccess.push(method)
          return original.call(this, key, ...args)
        }
      }
    }, folder.id)
    const me = Promise.withResolvers()
    await page.route(base + '/me', route => { me.resolve(route) }, { times: 1 })
    await page.goto(base + '/?user=scope-b#/learn')
    await page.locator('body').waitFor()
    const pending = await me.promise
    assert.deepEqual(await page.evaluate(() => window.unscopedAccess), [])
    await pending.continue()
    await page.locator('.tree-main[title="仅甲可见"]').waitFor()
    assert.deepEqual(await page.evaluate(() => window.unscopedAccess), [])
    // Same origin, same storage, different token and a spoofed URL identity.
    await page.close()
    const asB = await open(b, context)
    const parents = []
    asB.on('request', r => {
      const parent = new URL(r.url()).searchParams.get('parent_id')
      if (parent) parents.push(parent)
    })
    await asB.goto(base + '/?user=scope-a#/learn')
    await asB.getByText('开始第一篇笔记').waitFor()
    assert.deepEqual(parents, [])
    assert.deepEqual(await asB.evaluate(() => JSON.parse(localStorage.getItem('lumina.tree.jwt.scope-a'))), [folder.id])
    await context.close()
    console.log('PASS delayed /me, no empty tree scope, A/B same storage')
  }

  async function sidebar() {
    const who = 'sidebar'
    const note = await create({ kind: 'note', title: '当前笔记', markdown: '[[关联笔记]]', tags: ['几何'] }, who)
    await create({ kind: 'note', title: '关联笔记', markdown: '[[当前笔记]]' }, who)
    const page = await open(who)
    for (const path of ['/tags', '/documents/' + note.id + '/links', '/documents/' + note.id + '/backlinks']) {
      await page.route(base + '/v3' + path + '?*', route => route.fulfill({ status: 503 }), { times: 1 })
    }
    await page.goto(base + '/#/learn?doc=' + note.id)
    const retry = name => page.getByRole('button', { name: '重新载入' + name })
    for (const label of ['标签', '出链', '反向链接']) await retry(label).waitFor()
    assert.ok(await page.locator('.cm-content').isEditable())
    for (const label of ['标签', '出链', '反向链接']) await retry(label).click()
    await page.locator('.tag-chip').filter({ hasText: '几何' }).waitFor()
    await page.locator('.link-item.is-resolved').waitFor()
    await page.locator('.backlink').filter({ hasText: '关联笔记' }).waitFor()
    await page.route(/\/v3\/documents\?[^/]*tag=/, route => route.fulfill({ status: 503 }), { times: 1 })
    await page.locator('.tag-chip').filter({ hasText: '几何' }).click()
    await retry('标签筛选').click()
    await page.locator('.tree[aria-label="标签 几何"] .tree-main[title="当前笔记"]').waitFor()
    await page.close()
    console.log('PASS sidebar retries for tags, filter, outbound links and backlinks')
  }

  for (const status of [422, 403, 404, 429, 503]) await rejected(status)
  await scopedTree()
  await sidebar()
  assert.deepEqual(errors, [])
}
