// Run from web/ with "node scripts/e2e_browser.mjs". No Playwright dependency in the app.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const web = fileURLToPath(new URL('../', import.meta.url))
export const root = resolve(web, '..')
export const shots = join(root, '.orch/runs/run-lumina-v3-w1/screenshots')
const require = createRequire(import.meta.url)

function driver() {
  const paths = [
    process.env.PLAYWRIGHT_CORE_PATH, 'playwright-core', 'playwright',
  ]
  for (const path of paths.filter(Boolean)) {
    let entry
    try { entry = require.resolve(path) } catch { continue }
    console.log('Playwright:', entry)
    return require(entry).chromium
  }
  throw new Error('Set PLAYWRIGHT_CORE_PATH to an existing playwright-core package directory.')
}

export async function startBrowser() {
  const chromium = driver()
  const executablePath = process.env.CHROME_PATH
  const options = executablePath ? { executablePath }
    : existsSync(chromium.executablePath()) ? { channel: 'chromium' } : { channel: 'chrome' }
  return chromium.launch({ ...options, headless: true, args: ['--enable-unsafe-swiftshader'] })
}

export function startServer(db, secret) {
  const env = { ...process.env, LUMINA_DB: db, PYTHONDONTWRITEBYTECODE: '1',
    UV_PROJECT_ENVIRONMENT: join(web, 'node_modules/.venv'), NO_COLOR: '1' }
  // Exercise the server's built-in local providers. Never contact configured paid services.
  for (const name of ['LUMINA_DATABASE_URL', 'LUMINA_JWT_SECRET', 'OPENAI_EMBEDDING_MODEL', 'LUMINA_BILIBILI_PUBLIC_META',
    'LUMINA_SUBTITLE_ENDPOINT', 'OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_MODEL',
    'LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET']) delete env[name]
  if (secret) env.LUMINA_JWT_SECRET = secret
  const child = spawn('uv', ['run', '--frozen', 'uvicorn', 'lumina.app:app',
    '--host', '127.0.0.1', '--port', '0', '--no-use-colors', '--no-access-log'], {
    env, cwd: root, detached: true, stdio: ['ignore', 'ignore', 'pipe'],
  })
  let log = ''
  const ready = new Promise((resolveReady, reject) => {
    const timeout = setTimeout(() => reject(new Error('Uvicorn startup timed out\n' + log)), 60000)
    child.stderr.on('data', (chunk) => {
      log = (log + chunk).slice(-6000)
      const url = log.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
      if (url) {
        clearTimeout(timeout)
        resolveReady(url)
      }
    })
    child.once('error', (error) => { clearTimeout(timeout); reject(error) })
    child.once('exit', () => { clearTimeout(timeout); reject(new Error(log)) })
  })
  async function stop() {
    if (!child.pid || child.exitCode != null || child.signalCode) return
    const exit = once(child, 'exit')
    const signal = (name) => {
      try { process.kill(-child.pid, name) } catch (e) { if (e.code !== 'ESRCH') throw e }
    }
    signal('SIGTERM')
    const timeout = setTimeout(() => signal('SIGKILL'), 5000)
    try { await exit } finally { clearTimeout(timeout) }
  }
  return { ready, stop, logs: () => log }
}


export async function tool(page, name) {
  await page.locator('[data-tools-trigger]:visible').click()
  await page.locator('.tools-menu .menu-item').filter({ hasText: name }).click()
}

export async function openLab(page, id) {
  await tool(page, '可选示例')
  const names = { descent: '学习率', backprop: '链式法则', softmax: 'Softmax', decay: '7 天后' }
  await page.locator('.examples-item').filter({ hasText: names[id] }).click()
  const lab = page.locator('.examples-lab')
  await lab.locator('.lab-panel').waitFor()
  return lab
}
