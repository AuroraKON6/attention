import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import {
  MINI_TIMER_BACKGROUND, MINI_TIMER_CSP, MINI_TIMER_HEIGHT, MINI_TIMER_WIDTH, MiniTimerManager,
  escapeHtml, miniTimerDataUrl, miniTimerHtml, miniTimerPosition, miniTimerWindowOptions,
  validateMiniTimerSnapshot, isMiniTimerSmallAction,
} from '../out/miniTimer.js'
import { createMiniTimerBridge } from '../out/miniTimerPreload.js'

const valid = (overrides = {}) => ({
  phase: 'ready', remainingSec: 1500, endAt: null, running: false, label: '专注 · 数学', theme: 'light',
  ...overrides,
})
const focusSnapshot = (overrides = {}) => valid({
  phase: 'focus', remainingSec: 1500, endAt: 1_900_000_000_000, running: true, theme: 'dark', ...overrides,
})

test('mini timer snapshot validates all six fields, phases, bounds and plain labels', () => {
  assert.deepEqual(validateMiniTimerSnapshot(valid()), valid())
  assert.deepEqual(validateMiniTimerSnapshot(focusSnapshot()), focusSnapshot())
  for (const phase of ['paused', 'breakPaused', 'done', 'remote']) {
    assert.deepEqual(validateMiniTimerSnapshot(valid({ phase })), valid({ phase }))
  }
  assert.deepEqual(validateMiniTimerSnapshot(focusSnapshot({ phase: 'break' })),
    focusSnapshot({ phase: 'break' }))
  assert.deepEqual(validateMiniTimerSnapshot(valid({ remainingSec: 0, label: '😀'.repeat(40) })),
    valid({ remainingSec: 0, label: '😀'.repeat(40) }))
  assert.equal(isMiniTimerSmallAction('toggle'), true)
  assert.equal(isMiniTimerSmallAction('close'), true)
  assert.equal(isMiniTimerSmallAction('evil'), false)
  assert.equal(isMiniTimerSmallAction(42), false)

  const invalid = [
    null, undefined, [], 'snapshot', 3,
    (() => { const s = valid(); delete s.label; return s })(),
    { ...valid(), extra: true },
    valid({ phase: 'hydrating' }), valid({ phase: true }),
    valid({ remainingSec: -1 }), valid({ remainingSec: 86401 }), valid({ remainingSec: 1.5 }),
    valid({ remainingSec: '10' }), valid({ remainingSec: Number.NaN }),
    valid({ running: 'false' }),
    valid({ phase: 'focus', running: true, endAt: null }),
    valid({ phase: 'focus', running: false, endAt: 1_900_000_000_000 }),
    valid({ phase: 'focus', running: true, endAt: Number.POSITIVE_INFINITY }),
    valid({ phase: 'focus', running: true, endAt: 0 }),
    valid({ endAt: 1_900_000_000_000 }),
    valid({ running: true }),
    valid({ phase: 'paused', running: true, endAt: 1_900_000_000_000 }),
    valid({ label: '' }), valid({ label: '   ' }), valid({ label: 'a'.repeat(41) }),
    valid({ label: '😀'.repeat(41) }), valid({ label: 'a\nb' }), valid({ label: 'a\u0000b' }),
    valid({ label: 'a\u2028b' }), valid({ label: 42 }),
    valid({ theme: 'auto' }), valid({ theme: null }),
  ]
  for (const value of invalid) assert.throws(() => validateMiniTimerSnapshot(value), /迷你番茄钟/, JSON.stringify(value))
})

test('mini timer window options enforce sandboxed preload and static CSP html', () => {
  const dark = miniTimerWindowOptions('dark', '/app/out/miniTimerPreload.js')
  assert.deepEqual(dark, {
    width: 280, height: 112, frame: false, resizable: false, maximizable: false, minimizable: false,
    fullscreenable: false, alwaysOnTop: true, skipTaskbar: true, show: false, hasShadow: true,
    backgroundColor: '#1A1917',
    webPreferences: {
      preload: '/app/out/miniTimerPreload.js', contextIsolation: true, nodeIntegration: false,
      sandbox: true, webSecurity: true, webviewTag: false,
    },
  })
  assert.equal(miniTimerWindowOptions('light', '/p.js').backgroundColor, '#FAF9F5')
  assert.equal(MINI_TIMER_WIDTH, 280)
  assert.equal(MINI_TIMER_HEIGHT, 112)
  assert.equal(MINI_TIMER_BACKGROUND.dark, '#1A1917')
  assert.deepEqual(miniTimerPosition({ x: 0, y: 25, width: 1440, height: 875 }), { x: 1148, y: 37 })
  assert.equal(escapeHtml('<img src=x onerror="1">&\''), '&lt;img src=x onerror=&quot;1&quot;&gt;&amp;&#39;')

  const html = miniTimerHtml()
  assert.ok(html.includes(`content="${MINI_TIMER_CSP}"`))
  assert.equal(MINI_TIMER_CSP, "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'")
  assert.ok(html.includes('250'))
  assert.ok(html.includes('00:00'))
  assert.ok(html.includes('textContent'))
  assert.ok(!html.includes('innerHTML'))
  assert.ok(!html.includes('<script src'))
  assert.ok(!html.includes('<link'))
  assert.equal(escapeHtml('a').includes('<'), false)
  const url = miniTimerDataUrl()
  assert.ok(url.startsWith('data:text/html;charset=utf-8,'))
  assert.ok(decodeURIComponent(url.slice('data:text/html;charset=utf-8,'.length)).includes(MINI_TIMER_CSP))
})

function mainContext() {
  const frame = { url: 'http://127.0.0.1:4321/#/today' }
  const listeners = {}
  const view = {
    mainFrame: frame,
    url: 'http://127.0.0.1:4321/#/today',
    sent: [],
    send(channel, ...args) { this.sent.push({ channel, args }) },
    on(event, cb) { (listeners[event] ||= []).push(cb) },
    removeListener(event, cb) { listeners[event] = (listeners[event] || []).filter(x => x !== cb) },
    setWindowOpenHandler(handler) { this.openHandler = handler },
    getURL() { return this.url },
    isDestroyed() { return false },
  }
  const window = {
    webContents: view, calls: [],
    restore() { this.calls.push('restore') },
    show() { this.calls.push('show') },
    focus() { this.calls.push('focus') },
    isDestroyed() { return false },
  }
  const local = url => typeof url === 'string' && url.split('#')[0] === 'http://127.0.0.1:4321/'
  return { window, view, frame, local }
}

function miniFactory() {
  const created = []
  const create = options => {
    const closed = []
    const wcListeners = {}
    const view = {
      sent: [], destroyed: false, mainFrame: { id: 'mini-frame' },
      send(channel, ...args) { this.sent.push({ channel, args }) },
      on(event, cb) { (wcListeners[event] ||= []).push(cb) },
      removeListener(event, cb) { wcListeners[event] = (wcListeners[event] || []).filter(x => x !== cb) },
      setWindowOpenHandler(handler) { this.openHandler = handler },
      isDestroyed() { return this.destroyed },
      emit(event, ...args) { for (const cb of [...(wcListeners[event] || [])]) cb(...args) },
      listenerCount(event) { return (wcListeners[event] || []).length },
    }
    const win = {
      options, webContents: view, showCount: 0, focusCount: 0, destroyCount: 0, bounds: null, loads: [],
      isDestroyed() { return view.destroyed },
      show() { this.showCount += 1 },
      focus() { this.focusCount += 1 },
      destroy() {
        if (view.destroyed) return
        view.destroyed = true
        this.destroyCount += 1
        for (const cb of [...closed]) cb()
      },
      on(event, cb) { if (event === 'closed') closed.push(cb) },
      removeListener(event, cb) {
        if (event !== 'closed') return
        const index = closed.indexOf(cb)
        if (index >= 0) closed.splice(index, 1)
      },
      loadURL(url) { this.loads.push(url); return Promise.resolve() },
      setBounds(bounds) { this.bounds = bounds },
      setBackgroundColor(color) { this.backgroundColor = color },
    }
    created.push(win)
    return win
  }
  return { create, created }
}

function setup(overrides = {}) {
  const main = mainContext()
  const factory = miniFactory()
  const manager = new MiniTimerManager({
    preloadPath: '/app/out/miniTimerPreload.js',
    createWindow: overrides.create ?? (options => factory.create(options)),
    primaryWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
    guard: overrides.guard,
  })
  manager.attachMainWindow(overrides.window ?? main.window, main.local)
  return { manager, main, factory }
}

const flush = () => new Promise(resolve => setImmediate(resolve))
const mainEvent = main => ({ sender: main.view, senderFrame: main.frame })
const miniEvent = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame })

test('main IPC rejects foreign senders, frames, urls and malformed snapshots without side effects', () => {
  const { manager, main, factory } = setup()
  const validMain = mainEvent(main)
  for (const event of [
    { sender: {}, senderFrame: main.frame },
    { sender: main.view, senderFrame: { url: 'http://127.0.0.1:4321/' } },
  ]) {
    guardCall(() => manager.updateFromMain(event, valid()), /拒绝来自其他页面的请求/)
    guardCall(() => manager.openFromMain(event), /拒绝来自其他页面的请求/)
    guardCall(() => manager.closeFromMain(event), /拒绝来自其他页面的请求/)
  }
  main.view.url = 'https://evil.example/#/today'
  guardCall(() => manager.updateFromMain(validMain, valid()), /拒绝来自其他页面的请求/)
  guardCall(() => manager.openFromMain(validMain), /拒绝来自其他页面的请求/)
  main.view.url = 'http://127.0.0.1:4321/#/today'
  manager.updateFromMain(validMain, valid())
  assert.deepEqual(manager.cachedSnapshot(), valid())
  guardCall(() => manager.updateFromMain(validMain, { bad: true }), /迷你番茄钟/)
  assert.deepEqual(manager.cachedSnapshot(), valid())
  assert.equal(factory.created.length, 0)

  const detached = new MiniTimerManager({
    preloadPath: '/p.js', createWindow: options => miniFactory().create(options),
    primaryWorkArea: () => ({ x: 0, y: 0, width: 100, height: 100 }),
  })
  assert.equal(detached.isMainSender(validMain), false)
  guardCall(() => detached.updateFromMain(validMain, valid()), /拒绝来自其他页面的请求/)

  const blocked = setup({ guard: () => { throw Error('请先完成强制更新') } })
  guardCall(() => blocked.manager.updateFromMain(mainEvent(blocked.main), valid()), /强制更新/)
  guardCall(() => blocked.manager.openFromMain(mainEvent(blocked.main)), /强制更新/)
})

function guardCall(fn, pattern) {
  assert.throws(fn, pattern)
}

test('singleton window, cached snapshot replay, secure load and update forwarding', async () => {
  const { manager, main, factory } = setup()
  const validMain = mainEvent(main)
  manager.updateFromMain(validMain, valid())
  assert.equal(factory.created.length, 0)
  manager.openFromMain(validMain)
  assert.equal(factory.created.length, 1)
  const win = factory.created[0]
  assert.deepEqual(win.options, miniTimerWindowOptions('light', '/app/out/miniTimerPreload.js'))
  assert.deepEqual(win.bounds, { x: 1148, y: 12, width: 280, height: 112 })
  assert.equal(win.loads.length, 1)
  assert.ok(win.loads[0].startsWith('data:text/html;charset=utf-8,'))
  assert.deepEqual(win.webContents.openHandler(), { action: 'deny' })
  const nav = { prevented: false, preventDefault() { this.prevented = true } }
  win.webContents.emit('will-navigate', nav)
  assert.equal(nav.prevented, true)
  assert.equal(win.webContents.sent.filter(s => s.channel === 'mini-timer:snapshot').length, 1)
  assert.deepEqual(win.webContents.sent[0].args, [valid()])
  win.webContents.emit('did-finish-load')
  assert.equal(win.webContents.sent.filter(s => s.channel === 'mini-timer:snapshot').length, 2)
  await flush()
  assert.equal(win.showCount, 1)
  assert.equal(win.focusCount, 1)

  manager.openFromMain(validMain)
  assert.equal(factory.created.length, 1)
  assert.equal(win.showCount, 2)
  assert.equal(win.focusCount, 2)

  const next = focusSnapshot()
  manager.updateFromMain(validMain, next)
  assert.deepEqual(win.webContents.sent.at(-1), { channel: 'mini-timer:snapshot', args: [next] })
  manager.openFromMain(validMain)
  assert.equal(win.backgroundColor, '#1A1917')

  manager.updateFromMain(validMain, valid({ theme: 'dark' }))
  manager.closeFromMain(validMain)
  assert.equal(manager.currentWindow(), null)
  assert.equal(manager.cachedSnapshot(), null)
  manager.updateFromMain(validMain, valid({ theme: 'dark' }))
  manager.openFromMain(validMain)
  assert.equal(factory.created.length, 2)
  assert.equal(factory.created[1].options.backgroundColor, '#1A1917')
})

test('small-window control validates sender, whitelists actions and forwards to main only', async () => {
  const { manager, main, factory } = setup()
  const validMain = mainEvent(main)
  manager.updateFromMain(validMain, focusSnapshot())
  manager.openFromMain(validMain)
  await flush()
  const win = factory.created[0]
  const fromMini = miniEvent(win)

  assert.equal(manager.handleSmallControl({ sender: main.view, senderFrame: {} }, 'toggle'), false)
  assert.equal(manager.handleSmallControl({ sender: {}, senderFrame: {} }, 'toggle'), false)
  assert.equal(manager.handleSmallControl(fromMini, 'evil'), false)
  assert.equal(manager.handleSmallControl(fromMini, 42), false)
  assert.equal(main.view.sent.length, 0)

  assert.equal(manager.handleSmallControl(fromMini, 'toggle'), true)
  assert.deepEqual(main.view.sent.at(-1), { channel: 'desktop:miniTimerControl', args: ['toggle'] })
  assert.equal(manager.handleSmallControl(fromMini, 'reset'), true)
  assert.deepEqual(main.view.sent.at(-1), { channel: 'desktop:miniTimerControl', args: ['reset'] })
  assert.equal(win.destroyCount, 0)

  assert.equal(manager.handleSmallControl(fromMini, 'focusMain'), true)
  assert.deepEqual(main.window.calls, ['restore', 'show', 'focus'])

  assert.equal(manager.handleSmallReady({ sender: main.view }), false)
  win.webContents.sent.length = 0
  assert.equal(manager.handleSmallReady(fromMini), true)
  assert.deepEqual(win.webContents.sent, [{ channel: 'mini-timer:snapshot', args: [focusSnapshot()] }])

  assert.equal(manager.handleSmallControl(fromMini, 'close'), true)
  assert.equal(win.destroyCount, 1)
  assert.equal(manager.currentWindow(), null)
  assert.equal(manager.cachedSnapshot(), null)
  assert.equal(manager.handleSmallControl(fromMini, 'close'), false)
})

test('every lifecycle hook destroys once, clears cached snapshot and allows a fresh window', async () => {
  const hooks = ['onMainWindowClosed', 'onBeforeQuit', 'onAuthLoggedOut', 'onBackupRestore', 'onInstallQuit']
  for (const hook of hooks) {
    const { manager, main, factory } = setup()
    const validMain = mainEvent(main)
    manager.updateFromMain(validMain, valid())
    manager.openFromMain(validMain)
    await flush()
    const win = factory.created[0]
    manager[hook]()
    assert.equal(win.destroyCount, 1, hook)
    assert.equal(manager.currentWindow(), null, hook)
    assert.equal(manager.cachedSnapshot(), null, hook)
    assert.equal(win.webContents.listenerCount('will-navigate'), 0, hook)
    assert.equal(win.webContents.listenerCount('did-finish-load'), 0, hook)
    manager[hook]()
    manager.destroyMiniTimer()
    assert.equal(win.destroyCount, 1, `${hook} idempotent`)

    const fresh = focusSnapshot()
    manager.updateFromMain(validMain, fresh)
    assert.equal(factory.created.length, 1, `${hook} update never creates window`)
    assert.deepEqual(manager.cachedSnapshot(), fresh)
    manager.openFromMain(validMain)
    assert.equal(factory.created.length, 2, `${hook} reopens with fresh snapshot`)
    assert.deepEqual(factory.created[1].webContents.sent[0], { channel: 'mini-timer:snapshot', args: [fresh] })
    manager.destroyMiniTimer()
  }
})

test('main-window close event and small-window close action share the idempotent teardown', () => {
  const { manager, main, factory } = setup()
  const validMain = mainEvent(main)
  manager.updateFromMain(validMain, valid())
  manager.openFromMain(validMain)
  const first = factory.created[0]
  first.webContents.emit('did-finish-load')
  first.destroy()
  assert.equal(manager.currentWindow(), null)
  assert.equal(manager.cachedSnapshot(), null)
  manager.destroyMiniTimer()
  assert.equal(first.destroyCount, 1)

  manager.updateFromMain(validMain, focusSnapshot())
  manager.openFromMain(validMain)
  const second = factory.created[1]
  manager.handleSmallControl(miniEvent(second), 'close')
  assert.equal(second.destroyCount, 1)
  manager.handleSmallControl(miniEvent(second), 'close')
  assert.equal(second.destroyCount, 1)
  assert.equal(manager.currentWindow(), null)
})

test('mini-timer preload bridge only sends whitelisted controls and validated snapshots', () => {
  const listeners = {}
  const sent = []
  const ipc = {
    on(channel, cb) { (listeners[channel] ||= []).push(cb) },
    removeListener(channel, cb) { listeners[channel] = (listeners[channel] || []).filter(x => x !== cb) },
    send(channel, ...args) { sent.push([channel, ...args]) },
  }
  const bridge = createMiniTimerBridge(ipc)
  const received = []
  const off = bridge.onSnapshot(snapshot => received.push(snapshot))
  assert.equal(listeners['mini-timer:snapshot'].length, 1)
  listeners['mini-timer:snapshot'][0](null, valid())
  listeners['mini-timer:snapshot'][0](null, { ...valid(), extra: 1 })
  assert.deepEqual(received, [valid()])
  bridge.control('toggle')
  bridge.control('close')
  bridge.control('evil')
  bridge.control(null)
  bridge.ready()
  assert.deepEqual(sent, [
    ['mini-timer:control', 'toggle'],
    ['mini-timer:control', 'close'],
    ['mini-timer:ready'],
  ])
  off()
  assert.equal(listeners['mini-timer:snapshot'].length, 0)
})


test('compiled miniTimerPreload is self-contained with no relative require', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const compiled = join(here, '..', 'out', 'miniTimerPreload.js')
  assert.equal(existsSync(compiled), true, 'desktop build must emit out/miniTimerPreload.js')
  const code = readFileSync(compiled, 'utf8')
  assert.doesNotMatch(code, /require\(\s*['"]\.{1,2}\//, 'sandboxed preload must not require relative modules')
  assert.doesNotMatch(code, /require\(\s*['"]node:/, 'sandboxed preload must not require node built-ins')
  assert.doesNotMatch(code, /miniTimer_1|\.\/miniTimer/, 'preload must inline channel and validation helpers')
  const requires = [...code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map(match => match[1])
  assert.deepEqual(requires, ['electron'], 'only electron may be required by the sandboxed preload')
})

test('real Electron sandbox preload exposes bridge, updates countdown and reaches IPC controls', async (t) => {
  const require = createRequire(import.meta.url)
  const here = dirname(fileURLToPath(import.meta.url))
  const dir = await mkdtemp(join(tmpdir(), 'attention-mini-preload-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const mainScript = join(dir, 'main.cjs')
  const resultFile = join(dir, 'result.json')
  await writeFile(mainScript, `
const { app, BrowserWindow, ipcMain } = require('electron')
const { writeFileSync } = require('node:fs')
const [preload, outFile, miniPath] = process.argv.slice(2)
const mini = require(miniPath)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-gpu')
app.whenReady().then(async () => {
  const controls = []
  let readyCount = 0
  ipcMain.on('mini-timer:control', (_event, action) => { controls.push(action) })
  const win = new BrowserWindow({ show: false,
    webPreferences: mini.miniTimerWindowOptions('light', preload).webPreferences })
  win.webContents.on('preload-error', (_event, _path, error) => {
    writeFileSync(outFile, JSON.stringify({ preloadError: String(error) }))
    app.quit()
  })
  ipcMain.on('mini-timer:ready', async () => {
    readyCount += 1
    if (readyCount > 1) return
    win.webContents.send('mini-timer:snapshot', {
      phase: 'focus', remainingSec: 5, endAt: Date.now() + 5000, running: true, label: '数学专注', theme: 'dark',
    })
    setTimeout(async () => {
      const api = await win.webContents.executeJavaScript(
        "typeof window.attentionMiniTimer + ':' + ['onSnapshot','control','ready'].map(k => typeof window.attentionMiniTimer?.[k]).join(',')")
      const first = await win.webContents.executeJavaScript("document.getElementById('time').textContent")
      const phase = await win.webContents.executeJavaScript("document.getElementById('phase').textContent")
      const theme = await win.webContents.executeJavaScript("document.body.getAttribute('data-theme')")
      await win.webContents.executeJavaScript(
        "for (const id of ['toggle','reset','focus','close']) document.getElementById(id).click()")
      setTimeout(async () => {
        const later = await win.webContents.executeJavaScript("document.getElementById('time').textContent")
        writeFileSync(outFile, JSON.stringify({ readyCount, api, first, later, phase, theme, controls }))
        app.quit()
      }, 1100)
    }, 350)
  })
  await win.loadURL(mini.miniTimerDataUrl())
})
`)
  const electron = require('electron')
  const child = spawn(electron, [
    mainScript, join(here, '..', 'out', 'miniTimerPreload.js'), resultFile, join(here, '..', 'out', 'miniTimer.js'),
  ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, windowsHide: true })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdout.resume()
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', (exitCode, signal) => resolve(exitCode ?? signal))
  })
  assert.equal(code, 0, 'real Electron sandbox process must exit cleanly: ' + stderr.slice(0, 800))
  assert.equal(existsSync(resultFile), true, 'real Electron sandbox process must write result: ' + stderr.slice(0, 800))
  const result = JSON.parse(await readFile(resultFile, 'utf8'))
  assert.equal(result.preloadError, undefined, 'sandbox preload must load without relative-require errors')
  assert.equal(result.readyCount, 1)
  assert.equal(result.api, 'object:function,function,function')
  assert.equal(result.phase, '专注中')
  assert.equal(result.theme, 'dark')
  assert.equal(result.first, '00:05')
  assert.ok(Number(result.later.slice(0, 2)) * 60 + Number(result.later.slice(3)) < 5, 'countdown must tick down from snapshot: ' + result.later)
  assert.deepEqual(result.controls, ['toggle', 'reset', 'focusMain', 'close'])
})
