import { execFile } from 'node:child_process'
import { isAbsolute, relative as pathRelative } from 'node:path'
import picomatch from 'picomatch'
import {
  badSegment, checkTarget, encodeVirtual, excludedName, GuardError, parseVirtual, readGuardedText,
  statRootDir, validateGlobPattern, walkRoot, type Root,
} from './pathGuard'

export const TOOL_DEFINITIONS = [
  {
    name: 'Read',
    description: '读取授权目录中的文本、PDF、Office 或图片文件（file_path 使用 根标识/相对路径）。',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: '根标识/相对路径，例如 folder1/notes.md' },
        offset: { type: 'integer', minimum: 0, description: '起始行号（从 0 开始）' },
        limit: { type: 'integer', minimum: 1, maximum: 2000, description: '最多读取的行数' },
      },
      required: ['file_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'Glob',
    description: '按 glob 模式列出授权目录中的文件（禁止绝对路径与 ..）。',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '相对 glob 模式，例如 **/*.md' },
        path: { type: 'string', description: '可选的 根标识[/子目录]' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'Grep',
    description: '在授权目录中搜索正则匹配（只读，限制结果数量）。',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则表达式' },
        path: { type: 'string', description: '可选的 根标识[/子目录]' },
        glob: { type: 'string', description: '文件过滤 glob' },
        output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] },
        '-A': { type: 'integer', minimum: 0, maximum: 5 },
        '-B': { type: 'integer', minimum: 0, maximum: 5 },
        '-C': { type: 'integer', minimum: 0, maximum: 5 },
        context: { type: 'integer', minimum: 0, maximum: 5 },
        '-n': { type: 'boolean' },
        '-i': { type: 'boolean' },
        type: { type: 'string' },
        head_limit: { type: 'integer', minimum: 0 },
        offset: { type: 'integer', minimum: 0 },
        multiline: { type: 'boolean' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
]

export const WEB_SEARCH_TOOL = { type: 'web_search_20250305' as const, name: 'web_search', max_uses: 3 }

export interface ToolContext {
  roots: Root[]
  rgPath: string
  apiBase: string
  token: string
  signal?: AbortSignal
  status?: (text: string) => void
  citation?: (citation: Record<string, unknown>) => void
  fetchImpl?: typeof fetch
}

const ALLOWED_FLAGS = { Read: ['file_path', 'offset', 'limit'], Glob: ['pattern', 'path'],
  Grep: ['pattern', 'path', 'glob', 'output_mode', '-A', '-B', '-C', 'context', '-n', '-i', 'type',
    'head_limit', 'offset', 'multiline'] }

function strictObject(input: unknown, name: string): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new GuardError('invalid_input')
  const allowed = new Set(ALLOWED_FLAGS[name as keyof typeof ALLOWED_FLAGS])
  for (const key of Object.keys(input as object)) {
    if (!allowed.has(key)) throw new GuardError('invalid_input')
  }
  return input as Record<string, unknown>
}

function optionalInt(value: unknown, low: number, high: number, name: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high) {
    throw new GuardError('invalid_' + name)
  }
  return value
}

function optionalBool(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new GuardError('invalid_' + name)
  return value
}

function clampText(text: string, max: number): string {
  if (Buffer.byteLength(text, 'utf8') <= max) return text
  let out = ''
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, 'utf8') > max) break
    out += ch
  }
  return out + '\n[已截断]'
}

function cite(ctx: ToolContext, rootId: string, rel: string, snippet: string): void {
  ctx.citation?.({ kind: 'file', root_id: rootId, path: rel, title: rel.split('/').pop() || rel,
    snippet: snippet.slice(0, 180) })
}

function lineFormat(text: string, offset: number, limit: number): { output: string; start: number; total: number } {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const start = Math.min(offset, lines.length)
  const slice = lines.slice(start, start + limit)
  const output = slice.map((line, index) => `${start + index + 1}: ${line}`).join('\n')
  return { output, start, total: lines.length }
}

async function readViaSidecar(target: { root: Root; rel: string; virtual: string }, kind: string,
  ctx: ToolContext): Promise<string> {
  const url = ctx.apiBase.replace(/\/+$/, '') + '/files/read'
  const fetchImpl = ctx.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ctx.token },
      body: JSON.stringify({ root: target.root.id, path: target.rel }),
      signal: ctx.signal,
    })
  } catch (error) {
    if (ctx.signal?.aborted) throw new GuardError('interrupted')
    throw new GuardError('file_read_failed')
  }
  if (!response.ok) {
    let detail = 'file_read_failed'
    try {
      const data = (await response.json()) as { detail?: unknown }
      if (typeof data?.detail === 'string') detail = data.detail
    } catch { /* keep generic */ }
    throw new GuardError(detail)
  }
  let data: { text?: unknown; kind?: unknown; name?: unknown }
  try {
    data = (await response.json()) as { text?: unknown; kind?: unknown; name?: unknown }
  } catch {
    throw new GuardError('file_read_failed')
  }
  if (typeof data.text !== 'string') throw new GuardError('file_read_failed')
  const name = target.rel.split('/').pop() || '文件'
  cite(ctx, target.root.id, target.rel, data.text)
  return clampText(`[文件 ${name} · ${kind}]\n${data.text}`, 20000)
}

async function runRead(input: unknown, ctx: ToolContext): Promise<string> {
  const value = strictObject(input, 'Read')
  if (typeof value.file_path !== 'string' || !value.file_path) throw new GuardError('invalid_path')
  const offset = optionalInt(value.offset, 0, 1_000_000, 'offset') ?? 0
  const limit = optionalInt(value.limit, 1, 2000, 'limit') ?? 2000
  const virtual = value.file_path
  const { root, rel } = parseVirtual(virtual, ctx.roots)
  const name = rel.split('/').pop() || rel
  ctx.status?.(`正在读取 ${name}…`)
  const lower = name.toLowerCase()
  const kind = lower.endsWith('.pdf') ? 'pdf' : lower.endsWith('.docx') ? 'docx'
    : lower.endsWith('.pptx') ? 'pptx' : /\.(png|jpe?g|webp|gif)$/.test(lower) ? 'image' : 'text'
  if (kind !== 'text') return readViaSidecar({ root, rel, virtual }, kind, ctx)
  const result = readGuardedText(virtual, ctx.roots)
  cite(ctx, root.id, result.rel, result.text)
  const formatted = lineFormat(result.text, offset, limit)
  const header = `[文件 ${result.name} · 共 ${formatted.total} 行 · 显示自第 ${formatted.start + 1} 行]\n`
  return clampText(header + (formatted.output || '(空文件)'), 20000)
}

interface BaseDir { root: Root; parts: string[]; abs: string }

function basesFor(pathValue: unknown, roots: Root[]): BaseDir[] {
  if (pathValue === undefined || pathValue === null) return roots.map((root) => ({ root, parts: [], abs: root.real }))
  if (typeof pathValue !== 'string' || !pathValue) throw new GuardError('invalid_path')
  const dir = statRootDir(pathValue, roots)
  return [{ root: dir.root, parts: dir.parts, abs: dir.abs }]
}

function runGlob(input: unknown, ctx: ToolContext): string {
  const value = strictObject(input, 'Glob')
  const pattern = validateGlobPattern(value.pattern)
  const bases = basesFor(value.path, ctx.roots)
  ctx.status?.('正在检索本地目录…')
  const match = picomatch(pattern, { dot: false, nocase: process.platform === 'win32', nonegate: true })
  const found: string[] = []
  for (const base of bases) {
    const prefix = base.parts.join('/')
    for (const hit of walkRoot(base.root, base.parts)) {
      const relToBase = prefix ? hit.rel.slice(prefix.length + 1) : hit.rel
      if (match(relToBase)) {
        found.push(hit.virtual)
        if (found.length >= 200) break
      }
    }
    if (found.length >= 200) break
  }
  found.sort()
  return found.length ? found.join('\n') : '(No files found)'
}

function rgEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH || '', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }
  if (process.platform === 'win32') {
    env.SystemRoot = process.env.SystemRoot || 'C:\\Windows'
    env.PATHEXT = process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD'
  }
  return env
}

function execRg(rgPath: string, args: string[], cwd: string,
  signal?: AbortSignal): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(rgPath, args, {
      cwd, timeout: 8000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: rgEnv(),
      ...(signal ? { signal } : {}),
    }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout: String(stdout) })
      const errCode = (error as { code?: unknown }).code
      if (errCode === 1) return resolve({ code: 1, stdout: String(stdout ?? '') })
      if (signal?.aborted) return reject(new GuardError('interrupted'))
      if (errCode === 'ENOENT' || String(stderr || '').includes('ENOENT')) {
        return reject(new GuardError('rg_unavailable'))
      }
      return reject(new GuardError('grep_failed'))
    })
  })
}

function normalizeRgPath(rawPath: string, baseAbs: string): string {
  let p = rawPath
  if (isAbsolute(p)) {
    const rel = pathRelative(baseAbs, p)
    if (rel.startsWith('..') || isAbsolute(rel)) throw new GuardError('path_forbidden')
    p = rel
  }
  p = p.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p)) throw new GuardError('path_forbidden')
  return p
}

interface GrepOptions {
  pattern: string
  rgPath: string
  bases: BaseDir[]
  glob?: string
  mode: 'content' | 'files_with_matches' | 'count'
  before: number
  after: number
  lineNumber: boolean
  ignoreCase: boolean
  typeName?: string
  headLimit: number
  offset: number
  multiline: boolean
}

async function runGrep(input: unknown, ctx: ToolContext): Promise<string> {
  const value = strictObject(input, 'Grep')
  if (typeof value.pattern !== 'string' || !value.pattern || value.pattern.length > 200 || value.pattern.includes('\x00')) {
    throw new GuardError('invalid_pattern')
  }
  const modeRaw = value.output_mode ?? 'files_with_matches'
  if (modeRaw !== 'content' && modeRaw !== 'files_with_matches' && modeRaw !== 'count') {
    throw new GuardError('invalid_output_mode')
  }
  const glob = value.glob === undefined || value.glob === null ? undefined : validateGlobPattern(value.glob)
  const context = optionalInt(value.context, 0, 5, 'context')
  const before = optionalInt(value['-B'], 0, 5, 'context') ?? context ?? 0
  const after = optionalInt(value['-A'], 0, 5, 'context') ?? context ?? 0
  const lineNumber = optionalBool(value['-n'], 'n') ?? true
  const ignoreCase = optionalBool(value['-i'], 'i') ?? false
  const multiline = optionalBool(value.multiline, 'multiline') ?? false
  let typeName: string | undefined
  if (value.type !== undefined && value.type !== null) {
    if (typeof value.type !== 'string' || !/^[A-Za-z0-9_+-]{1,32}$/.test(value.type)) throw new GuardError('invalid_type')
    typeName = value.type
  }
  const rawHead = optionalInt(value.head_limit, 0, 1_000_000, 'head_limit')
  const headLimit = rawHead === undefined || rawHead === 0 ? 100 : Math.min(rawHead, 100)
  const offset = optionalInt(value.offset, 0, 10_000, 'offset') ?? 0
  const bases = basesFor(value.path, ctx.roots)
  ctx.status?.('正在检索本地目录…')
  const rgPath = ctx.rgPath || process.env.ATTENTION_AGENT_RG_PATH || process.env.ATTENTION_AGENT_RG || ''
  if (!rgPath) throw new GuardError('rg_unavailable')
  const opts: GrepOptions = { pattern: value.pattern, rgPath, bases, glob, mode: modeRaw, before, after,
    lineNumber, ignoreCase, typeName, headLimit, offset, multiline }
  return await grepBases(opts, ctx)
}

async function grepBases(opts: GrepOptions, ctx: ToolContext): Promise<string> {
  const files = new Map<string, { count: number }>()
  const lines: string[] = []
  const seen = new Set<string>()
  let matchCount = 0
  for (const base of opts.bases) {
    const args = ['--no-config', '--no-messages', '--color=never', '--json', '--max-filesize=2M',
      '--max-count=100', '--threads=1', '--glob=!.git/**', '--glob=!**/node_modules/**', '--glob=!**/.ssh/**',
      '--glob=!**/.attention-relay/**', '--glob=!**/.env*', '--glob=!**/*.pem', '--glob=!**/*.key']
    if (opts.multiline) args.push('-U', '--multiline-dotall')
    if (opts.ignoreCase) args.push('-i')
    if (opts.glob) args.push(`--glob=${opts.glob}`)
    if (opts.typeName) args.push(`--type=${opts.typeName}`)
    if (opts.mode === 'content') {
      if (opts.before) args.push(`-B${opts.before}`)
      if (opts.after) args.push(`-A${opts.after}`)
    }
    args.push(`--regexp=${opts.pattern}`, '.')
    let result: { code: number; stdout: string }
    try {
      result = await execRg(opts.rgPath, args, base.abs, ctx.signal)
    } catch (error) {
      if (error instanceof GuardError) throw error
      throw new GuardError('grep_failed')
    }
    for (const rawLine of result.stdout.split(/\r?\n/)) {
      if (!rawLine.trim()) continue
      let event: Record<string, unknown>
      try {
        event = JSON.parse(rawLine) as Record<string, unknown>
      } catch {
        continue
      }
      const type = event.type
      if (type !== 'match' && type !== 'context') continue
      const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>
      const pathObj = (data.path && typeof data.path === 'object' ? data.path : {}) as Record<string, unknown>
      if (typeof pathObj.text !== 'string') continue
      let relBase: string
      try {
        relBase = normalizeRgPath(pathObj.text, base.abs)
      } catch {
        throw new GuardError('path_forbidden')
      }
      for (const segment of relBase.split('/')) {
        if (badSegment(segment)) throw new GuardError('invalid_path')
        if (excludedName(segment)) throw new GuardError('path_forbidden')
      }
      const fullRel = base.parts.length ? [...base.parts, relBase].join('/') : relBase
      const virtual = encodeVirtual(base.root.id, fullRel)
      checkTarget(virtual, ctx.roots)
      const lineNumber = typeof data.line_number === 'number' ? data.line_number : 0
      const linesObj = (data.lines && typeof data.lines === 'object' ? data.lines : {}) as { text?: unknown }
      const text = typeof linesObj.text === 'string' ? linesObj.text.replace(/\r?\n$/, '') : ''
      if (type === 'match') {
        matchCount += 1
        const entry = files.get(virtual) ?? { count: 0 }
        entry.count += 1
        files.set(virtual, entry)
        if (opts.mode === 'content' && lines.length < 400) {
          const prefix = opts.lineNumber ? `${virtual}:${lineNumber}:` : `${virtual}:`
          const line = clampText(prefix + text, 400)
          if (!seen.has(line)) {
            seen.add(line)
            lines.push(line)
          }
        }
      } else if (opts.mode === 'content' && lines.length < 400) {
        const prefix = opts.lineNumber ? `${virtual}-${lineNumber}-` : `${virtual}-`
        lines.push(clampText(prefix + text, 400))
      }
      if (matchCount >= 800) break
    }
    if (matchCount >= 800) break
  }
  let output: string[]
  if (opts.mode === 'files_with_matches') {
    output = [...files.keys()].sort()
  } else if (opts.mode === 'count') {
    output = [...files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([file, item]) => `${file}:${item.count}`)
  } else {
    output = lines
  }
  output = output.slice(opts.offset, opts.offset + opts.headLimit)
  if (!output.length) return '(No matches found)'
  return clampText(output.join('\n'), 16000)
}

export async function executeTool(name: string, input: unknown, ctx: ToolContext): Promise<string> {
  if (name === 'Read') return await runRead(input, ctx)
  if (name === 'Glob') return runGlob(input, ctx)
  if (name === 'Grep') return await runGrep(input, ctx)
  throw new GuardError('tool_not_allowed')
}

export const TOOL_NAMES = new Set(['Read', 'Glob', 'Grep'])
