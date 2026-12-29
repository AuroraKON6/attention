import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'

export class GuardError extends Error {
  constructor(public readonly code: string) {
    super(code)
    this.name = 'GuardError'
  }
}

export interface Root {
  id: string
  label: string
  path: string
  real: string
}

const EXCLUDED_DIRS = new Set(['.git', '.ssh', 'node_modules', '.attention-relay', '.svn', '.hg', '__pycache__'])
const EXCLUDED_FILE = /^(?:\.env.*|\.npmrc$|\.netrc$|preferences\.json$|\.auth-secret$|(?:lumina|auth|r3-cache)\.sqlite3(?:-.*)?$|credentials.*|secrets?.*|id_rsa.*|id_dsa.*|id_ecdsa.*|id_ed25519.*|.*\.(?:pem|key|p12|pfx|kdbx|crt|jks))$/i
const SHORT_NAME = /~[0-9]{1,6}(?:\.[A-Za-z0-9]{0,8})?$/
const DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const ROOT_ID = /^[A-Za-z0-9_-]{1,32}$/

export function initRoots(raw: unknown): Root[] {
  if (!Array.isArray(raw)) throw new GuardError('invalid_roots')
  const roots: Root[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new GuardError('invalid_roots')
    const value = item as Record<string, unknown>
    const id = value.id
    const path = value.path
    if (typeof id !== 'string' || !ROOT_ID.test(id) || seen.has(id) || typeof path !== 'string' || !path || path.includes('\x00')) {
      throw new GuardError('invalid_roots')
    }
    let real: string
    try {
      if (/^\\\\/.test(path) || /^\/\//.test(path)) throw new GuardError('invalid_roots')
      real = realpathSync.native(path)
      const st = lstatSync(real)
      if (!st.isDirectory() || st.isSymbolicLink()) throw new GuardError('invalid_roots')
      const home = realpathSync.native(process.env.HOME || process.env.USERPROFILE || '')
      if (relative(real, home) === '' || relative(real, '/').split(sep).filter(Boolean).length === 0) {
        throw new GuardError('invalid_roots')
      }
    } catch (error) {
      if (error instanceof GuardError) throw error
      throw new GuardError('invalid_roots')
    }
    seen.add(id)
    roots.push({ id, label: typeof value.label === 'string' ? value.label : '', path, real })
  }
  return roots
}

export function encodeVirtual(rootId: string, ...parts: string[]): string {
  return [rootId, ...parts.filter(Boolean)].join('/')
}

export function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

export function badSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..' || segment.length > 255) return true
  if ([...segment].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return true
  if (segment !== segment.replace(/[ .]+$/, '')) return true
  if (/[<>"|?*:]/.test(segment)) return true
  if (SHORT_NAME.test(segment) || DEVICE.test(segment)) return true
  return false
}

export function excludedName(name: string): boolean {
  const folded = name.toLowerCase()
  return EXCLUDED_DIRS.has(folded) || EXCLUDED_FILE.test(folded)
}

export function validateRelative(rel: string): string[] {
  if (typeof rel !== 'string' || !rel || rel.length > 1024 || rel.includes('\x00') || rel.includes('\\')) {
    throw new GuardError('invalid_path')
  }
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) throw new GuardError('invalid_path')
  const parts = rel.split('/')
  for (const segment of parts) {
    if (badSegment(segment)) throw new GuardError('invalid_path')
    if (excludedName(segment)) throw new GuardError('path_forbidden')
  }
  return parts
}

export function parseVirtual(raw: unknown, roots: Root[]): { root: Root; parts: string[]; rel: string } {
  if (typeof raw !== 'string' || !raw || raw.length > 1024 || raw.includes('\x00') || raw.includes('\\')) {
    throw new GuardError('invalid_path')
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw new GuardError('invalid_path')
  const segments = raw.split('/')
  const root = roots.find((item) => item.id === segments[0])
  if (!root) throw new GuardError('invalid_root')
  const parts = segments.slice(1)
  if (!parts.length) throw new GuardError('invalid_path')
  for (const segment of parts) {
    if (badSegment(segment)) throw new GuardError('invalid_path')
    if (excludedName(segment)) throw new GuardError('path_forbidden')
  }
  return { root, parts, rel: parts.join('/') }
}

function reparse(st: ReturnType<typeof lstatSync>): boolean {
  const extra = st as unknown as { isSymbolicLink(): boolean }
  return st.isSymbolicLink() || extra.isSymbolicLink()
}

export interface Target {
  root: Root
  rel: string
  virtual: string
  abs: string
  stat: ReturnType<typeof lstatSync>
}

export function checkTarget(raw: unknown, roots: Root[], options: { allowDir?: boolean } = {}): Target {
  const { root, parts, rel } = parseVirtual(raw, roots)
  let current = root.real
  let st: ReturnType<typeof lstatSync>
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index])
    let next: ReturnType<typeof lstatSync>
    try {
      next = lstatSync(current)
    } catch {
      throw new GuardError('file_not_found')
    }
    if (reparse(next)) throw new GuardError('path_forbidden')
    const last = index === parts.length - 1
    if (!last && !next.isDirectory()) throw new GuardError('file_not_found')
    st = next
  }
  let canonical: string
  let after: ReturnType<typeof lstatSync>
  try {
    canonical = realpathSync.native(current)
    after = lstatSync(canonical)
  } catch {
    throw new GuardError('file_not_found')
  }
  if (reparse(after) || !isWithin(root.real, canonical)) throw new GuardError('path_forbidden')
  const isDir = after.isDirectory()
  if (!(after.isFile() || (options.allowDir && isDir))) throw new GuardError('path_forbidden')
  return { root, rel, virtual: encodeVirtual(root.id, rel), abs: canonical, stat: after }
}

export interface ReadResult {
  text: string
  virtual: string
  rel: string
  name: string
  size: number
}

export function readGuardedText(raw: unknown, roots: Root[], maxBytes = 512 * 1024): ReadResult {
  const target = checkTarget(raw, roots)
  const expected = target.stat
  let fd = -1
  try {
    fd = openSync(target.abs, 'r')
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
      throw new GuardError('path_forbidden')
    }
    const capped = Math.min(maxBytes, 4 * 1024 * 1024)
    const buffer = Buffer.alloc(capped + 1)
    let total = 0
    while (total <= capped) {
      const count = readSync(fd, buffer, total, Math.min(65536, capped + 1 - total), null)
      if (count <= 0) break
      total += count
    }
    if (total > maxBytes) throw new GuardError('file_too_large')
    const rawBytes = buffer.subarray(0, total)
    const canonical = realpathSync.native(target.abs)
    const after = lstatSync(canonical)
    if (reparse(after) || !isWithin(target.root.real, canonical) ||
        after.dev !== opened.dev || after.ino !== opened.ino || !after.isFile()) {
      throw new GuardError('path_forbidden')
    }
    if (rawBytes.includes(0)) throw new GuardError('invalid_text')
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)
    } catch {
      throw new GuardError('invalid_text')
    }
    return { text, virtual: target.virtual, rel: target.rel, name: basename(target.rel), size: total }
  } catch (error) {
    if (error instanceof GuardError) throw error
    throw new GuardError('path_forbidden')
  } finally {
    if (fd >= 0) closeSync(fd)
  }
}

export function fileKind(name: string): 'pdf' | 'docx' | 'pptx' | 'image' | 'text' {
  const lower = name.toLowerCase()
  if (lower.endsWith('.pdf')) return 'pdf'
  if (lower.endsWith('.docx')) return 'docx'
  if (lower.endsWith('.pptx')) return 'pptx'
  if (/\.(png|jpe?g|webp|gif)$/.test(lower)) return 'image'
  return 'text'
}

export function validateGlobPattern(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.length > 200 || raw.includes('\x00') || raw.includes('\\')) {
    throw new GuardError('invalid_glob')
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw) || raw.includes('..')) throw new GuardError('invalid_glob')
  if (raw.startsWith('!')) throw new GuardError('invalid_glob')
  return raw
}

export interface WalkHit {
  virtual: string
  rootId: string
  rel: string
}

export function walkRoot(root: Root, baseParts: string[], maxEntries = 5000, maxDepth = 12): WalkHit[] {
  const baseAbs = baseParts.length ? join(root.real, ...baseParts) : root.real
  const baseRel = baseParts.join('/')
  const out: WalkHit[] = []
  const stack: Array<{ abs: string; rel: string; depth: number }> = [{ abs: baseAbs, rel: baseRel, depth: baseParts.length }]
  let entries = 0
  while (stack.length) {
    const current = stack.pop()!
    if (current.depth > maxDepth) continue
    let list: Array<{ name: string }>
    try {
      list = readdirSync(current.abs, { withFileTypes: true }) as unknown as Array<{ name: string }>
    } catch {
      continue
    }
    list.sort((a, b) => a.name.localeCompare(b.name))
    for (const dirent of list) {
      entries += 1
      if (entries > maxEntries) return out
      const name = dirent.name
      if (excludedName(name) || badSegment(name)) continue
      const abs = join(current.abs, name)
      let st: ReturnType<typeof lstatSync>
      try {
        st = lstatSync(abs)
      } catch {
        continue
      }
      if (reparse(st)) continue
      const rel = current.rel ? `${current.rel}/${name}` : name
      if (st.isDirectory()) {
        stack.push({ abs, rel, depth: current.depth + 1 })
      } else if (st.isFile()) {
        const canonical = (() => {
          try { return realpathSync.native(abs) } catch { return '' }
        })()
        if (!canonical || !isWithin(root.real, canonical)) continue
        out.push({ virtual: encodeVirtual(root.id, rel), rootId: root.id, rel })
      }
    }
  }
  return out
}

export function statRootDir(raw: unknown, roots: Root[]): { root: Root; parts: string[]; abs: string } {
  if (typeof raw !== 'string' || !raw) throw new GuardError('invalid_path')
  const segments = raw.split('/')
  const root = roots.find((item) => item.id === segments[0])
  if (!root) throw new GuardError('invalid_root')
  const parts = segments.slice(1)
  for (const part of parts) {
    if (badSegment(part)) throw new GuardError('invalid_path')
    if (excludedName(part)) throw new GuardError('path_forbidden')
  }
  const abs = parts.length ? join(root.real, ...parts) : root.real
  try {
    const st = lstatSync(abs)
    if (reparse(st) || !st.isDirectory() || !isWithin(root.real, realpathSync.native(abs))) {
      throw new GuardError('path_forbidden')
    }
  } catch (error) {
    if (error instanceof GuardError) throw error
    throw new GuardError('file_not_found')
  }
  return { root, parts, abs }
}

export function withinRootDir(root: Root, dir: string): boolean {
  try {
    const st = statSync(dir)
    if (!st.isDirectory()) return false
    return isWithin(root.real, realpathSync.native(dir))
  } catch {
    return false
  }
}
