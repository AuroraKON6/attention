import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkTarget, excludedName, GuardError, initRoots, isWithin, readGuardedText, validateGlobPattern,
  validateRelative, type Root,
} from '../src/attention/pathGuard.ts'

let base = ''
let rootDir = ''
let outside = ''
let roots: Root[] = []
let hasFileLink = false
let hasLinkDir = false

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'attention-guard-'))
  rootDir = join(base, '资料 夹')
  outside = join(base, 'outside')
  mkdirSync(join(rootDir, 'notes'), { recursive: true })
  mkdirSync(join(rootDir, '.git'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(rootDir, 'notes', 'a.md'), '# 标题\n中文内容\n')
  writeFileSync(join(rootDir, '.env'), 'SECRET=1\n')
  writeFileSync(join(rootDir, '.git', 'config'), '[core]\n')
  writeFileSync(join(rootDir, 'id_rsa'), 'private key\n')
  writeFileSync(join(outside, 'secret.txt'), 'outside\n')
  mkdirSync(join(rootDir, '中文目录', '长路径'.repeat(8)), { recursive: true })
  writeFileSync(join(rootDir, '中文目录', '长路径'.repeat(8), '深层笔记.md'), '深层内容\n')
  try {
    symlinkSync(join(outside, 'secret.txt'), join(rootDir, 'link.txt'), 'file')
    hasFileLink = true
  } catch (error) {
    const code = (error as { code?: string }).code
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw error
  }
  if (process.platform === 'win32') symlinkSync(outside, join(rootDir, 'linkdir'), 'junction')
  else symlinkSync(outside, join(rootDir, 'linkdir'), 'dir')
  hasLinkDir = true
  roots = initRoots([{ id: 'folder1', label: '资料', path: rootDir }])
})

afterAll(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('attention path guard', () => {
  test('reads UTF-8 file under authorized root with canonical checks', () => {
    const result = readGuardedText('folder1/notes/a.md', roots)
    expect(result.text).toContain('中文内容')
    expect(result.name).toBe('a.md')
    expect(result.rel).toBe('notes/a.md')
  })

  test('rejects traversal, absolute, UNC, ADS, 8.3, device and trailing dot/space', () => {
    for (const bad of ['folder1/../outside/secret.txt', '/etc/passwd', 'C:\\Windows\\win.ini',
      'folder1/notes/a.md:stream', 'folder1/NOTE~1.MD', 'folder1/CON', 'folder1/notes./a.md',
      'folder1/notes /a.md', '\\\\server\\share', 'folder1\\notes\\a.md', 'folder1/notes/a.md\x00']) {
      expect(() => validateRelative(bad.replace(/^folder1\//, ''))).toThrow(GuardError)
    }
    expect(() => checkTarget('folder1/../outside/secret.txt', roots)).toThrow(GuardError)
    expect(() => checkTarget('/etc/passwd', roots)).toThrow(GuardError)
    expect(badSegmentUnsafe()).toBe(true)
  })

  function badSegmentUnsafe(): boolean {
    for (const part of ['CON', 'nul.txt', 'COM1', 'A~1.TXT', 'tail.', 'tail ', 'a:b']) {
      try {
        validateRelative('folder1/' + part)
        return false
      } catch {
        /* expected */
      }
    }
    return true
  }

  test('rejects symlinks, junctions and secret files inside the root', () => {
    if (hasFileLink) expect(() => checkTarget('folder1/link.txt', roots)).toThrow(GuardError)
    expect(hasLinkDir).toBe(true)
    expect(() => checkTarget('folder1/linkdir/secret.txt', roots)).toThrow(GuardError)
    expect(() => checkTarget('folder1/.env', roots)).toThrow(GuardError)
    expect(() => checkTarget('folder1/.git/config', roots)).toThrow(GuardError)
    expect(() => checkTarget('folder1/id_rsa', roots)).toThrow(GuardError)
    expect(excludedName('.env.local')).toBe(true)
    expect(excludedName('notes.md')).toBe(false)
  })

  test('reads nested Chinese long paths without escaping the root', () => {
    const nestedParts = ['中文目录', '长路径'.repeat(8), '深层笔记.md']
    const nestedVirtual = nestedParts.join('/')
    mkdirSync(join(rootDir, ...nestedParts.slice(0, -1)), { recursive: true })
    writeFileSync(join(rootDir, ...nestedParts), '深层内容\n')
    const result = readGuardedText('folder1/' + nestedVirtual, roots)
    expect(result.text).toContain('深层内容')
    expect(result.rel).toBe(nestedVirtual)
  })

  test('checks root boundaries with path.relative semantics', () => {
    expect(isWithin(rootDir, join(rootDir, 'notes', 'a.md'))).toBe(true)
    expect(isWithin(rootDir, outside + '/secret.txt')).toBe(false)
    expect(isWithin(rootDir, rootDir + '-evil/a.md')).toBe(false)
  })

  test('validates glob patterns against traversal', () => {
    expect(validateGlobPattern('**/*.md')).toBe('**/*.md')
    for (const bad of ['', '../etc/*', '/etc/*', 'C:\\*', '!secret', 'a\\b']) {
      expect(() => validateGlobPattern(bad)).toThrow(GuardError)
    }
  })
})
