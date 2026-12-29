import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const MAX_UI_PREFS_BYTES = 3 * 1024 * 1024
export const UI_USER_ID = /^[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,127}$/

export function validUiUserId(userId: unknown): userId is string {
  return typeof userId === 'string' && UI_USER_ID.test(userId)
}

function prefsFile(dataDir: string) {
  return join(dataDir, 'ui-prefs.json')
}

function parseAll(raw: string): Record<string, unknown> {
  let data: unknown
  try { data = JSON.parse(raw) } catch { throw Error('界面偏好存储已损坏') }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('界面偏好存储格式无效')
  const out: Record<string, unknown> = Object.create(null)
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (!validUiUserId(key)) continue
    Object.defineProperty(out, key, { value, enumerable: true, configurable: true, writable: true })
  }
  return out
}

async function readAll(path: string): Promise<Record<string, unknown>> {
  try { return parseAll(await readFile(path, 'utf8')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null)
    throw error
  }
}

function serialize(data: unknown): string {
  let text: string | undefined
  try { text = JSON.stringify(data) } catch { throw Error('界面偏好数据无效') }
  if (text === undefined) throw Error('界面偏好数据无效')
  if (Buffer.byteLength(text, 'utf8') > MAX_UI_PREFS_BYTES) throw Error('界面偏好超过单用户 3 MB 上限')
  return text
}

export async function loadUiPrefs(dataDir: string, userId: string): Promise<unknown> {
  if (!validUiUserId(userId)) throw Error('用户标识无效')
  const all = await readAll(prefsFile(dataDir))
  return Object.prototype.hasOwnProperty.call(all, userId) ? all[userId] : null
}

export async function saveUiPrefs(dataDir: string, userId: string, data: unknown): Promise<void> {
  if (!validUiUserId(userId)) throw Error('用户标识无效')
  const text = serialize(data)
  const path = prefsFile(dataDir)
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const all = await readAll(path)
  let value: unknown
  try { value = JSON.parse(text) } catch { throw Error('界面偏好数据无效') }
  Object.defineProperty(all, userId, { value, enumerable: true, configurable: true, writable: true })
  const tmp = path + '.' + randomUUID()
  await writeFile(tmp, JSON.stringify(all), { flag: 'wx', mode: 0o600 })
  try { await rename(tmp, path) } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

/** Serialized per-user JSON UI preference store shared by the Electron IPC bridge. */
export class UiPrefsStore {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private dataDir: string) {}

  load(userId: string) {
    return loadUiPrefs(this.dataDir, userId)
  }

  save(userId: string, data: unknown) {
    const run = this.queue.then(() => saveUiPrefs(this.dataDir, userId, data))
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }
}
