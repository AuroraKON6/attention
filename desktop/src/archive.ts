import { createWriteStream } from 'node:fs'
import { mkdir, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { buffer } from 'node:stream/consumers'
import type { Entry, ZipFile } from 'yauzl'

// Electron would try to mount app.asar before its first byte has been written.
const disk = process.versions.electron ? require('original-fs') : undefined

// yauzl 3.4's promise methods aren't in @types/yauzl yet.
interface Archive extends ZipFile {
  eachEntry(): AsyncIterable<Entry>
  openReadStreamPromise(entry: Entry): Promise<NodeJS.ReadableStream>
}
const { openPromise } = require('yauzl') as {
  openPromise(path: string, options: object): Promise<Archive>
}

function components(name: string) {
  const parts = name.split('/')
  if (parts.some(s => !s || s === '.' || s === '..' || /[\\:\0]|[. ]$/.test(s) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s))) throw Error('ZIP 路径非法')
  return parts
}

// Only leading ".." are meaningful here. A ".." after a link could walk
// outside the tree even if lexical normalization reported an internal target.
function linkTarget(name: string, raw: Buffer) {
  const value = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  let depth = name.split('/').length - (/^attention\.app\//i.test(name) ? 2 : 1)
  const parts = value.split('/')
  while (parts[0] === '..') {
    if (--depth < 0) throw Error('ZIP 链接越界')
    parts.shift()
  }
  components(parts.join('/'))
  return value
}

export async function extract(file: string, root: string, platform: string) {
  const zip = await openPromise(file, { autoClose: false, strictFileNames: true, validateEntrySizes: true })
  const entries: { path: string; entry: Entry; folder: boolean; target?: string }[] = []
  const links = new Set<string>()
  let size = 0
  try {
    for await (const entry of zip.eachEntry()) {
      size += entry.uncompressedSize
      if (entries.length >= 50000 || size > 4 * 1024 ** 3 || entry.isEncrypted()) throw Error('ZIP 超出限制')
      const folder = entry.fileName.endsWith('/')
      const name = entry.fileName.replace(/\/$/, '')
      const parts = components(name)
      const path = join(root, ...parts)
      const kind = (entry.externalFileAttributes >>> 16) & 0o170000
      if (kind === 0o120000) {
        if (platform !== 'darwin' || folder || entry.uncompressedSize > 4096) throw Error('ZIP 链接非法')
        const target = linkTarget(name, await buffer(await zip.openReadStreamPromise(entry)))
        links.add(name.normalize().toLowerCase())
        entries.push({ path, entry, folder, target })
      } else {
        if (kind && kind !== (folder ? 0o040000 : 0o100000)) throw Error('ZIP 文件类型非法')
        entries.push({ path, entry, folder })
      }
    }
    for (const { entry } of entries) {
      const parts = entry.fileName.replace(/\/$/, '').normalize().toLowerCase().split('/')
      while (parts.pop() && parts.length) if (links.has(parts.join('/'))) throw Error('ZIP 链接下禁止写入')
    }
    // A new directory, exclusive files, no writes through links even on case-insensitive volumes.
    await mkdir(root, { mode: 0o700 })
    for (const { path, entry, folder, target } of entries) {
      await mkdir(folder ? path : dirname(path), { recursive: true })
      if (folder || target) continue
      const mode = (entry.externalFileAttributes >>> 16) & 0o111 ? 0o755 : 0o644
      await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(path, { flags: 'wx', mode, fs: disk }))
    }
    for (const { path, target } of entries) if (target) await symlink(target, path)
  } finally {
    zip.close()
  }
}
