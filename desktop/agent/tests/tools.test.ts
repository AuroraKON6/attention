import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rgPath as packagedRgPath } from '@vscode/ripgrep'
import { GuardError, initRoots, type Root } from '../src/attention/pathGuard.ts'
import { executeTool, TOOL_DEFINITIONS, type ToolContext } from '../src/attention/tools.ts'

let base = ''
let rootDir = ''
let roots: Root[] = []
let ctx: ToolContext
let rgBinary = ''

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'attention-tools-'))
  rootDir = join(base, '资料库')
  mkdirSync(join(rootDir, '物理', '子目录'), { recursive: true })
  mkdirSync(join(rootDir, '数学'), { recursive: true })
  writeFileSync(join(rootDir, '物理', '光学.md'), '# 光学\n折射定律描述光路。\n反射定律描述回声。\n')
  writeFileSync(join(rootDir, '物理', '力学.md'), '# 力学\n牛顿第二定律。\n')
  writeFileSync(join(rootDir, '物理', '子目录', '热学.md'), '# 热学\n热传导定律。\n')
  writeFileSync(join(rootDir, '数学', '公式.md'), '# 数学\n折射定律的兄弟目录干扰。\n')
  writeFileSync(join(rootDir, '兄弟.md'), '# 兄弟\n折射定律出现在根目录。\n')
  writeFileSync(join(rootDir, '.env'), 'API_KEY=secret\n')
  writeFileSync(join(rootDir, 'demo.pdf'), '%PDF-fake')
  roots = initRoots([{ id: 'folder1', label: '资料', path: rootDir }])
  rgBinary = process.env.ATTENTION_AGENT_RG_PATH || packagedRgPath
  ctx = {
    roots, rgPath: rgBinary, apiBase: 'http://127.0.0.1:9/v3/agent/runs/test', token: 'run-token',
  }
})

afterAll(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('trimmed attention tools', () => {
  test('exposes only Read, Glob and Grep schemas', () => {
    expect(TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual(['Read', 'Glob', 'Grep'])
  })

  test('Read formats line numbers, enforces limits and emits a file citation', async () => {
    const statuses: string[] = []
    const citations: Record<string, unknown>[] = []
    const output = await executeTool('Read', { file_path: 'folder1/物理/光学.md', offset: 1, limit: 1 }, {
      ...ctx, status: (text) => statuses.push(text), citation: (c) => citations.push(c),
    })
    expect(output).toContain('2: 折射定律描述光路。')
    expect(output).not.toContain('牛顿')
    expect(statuses[0]).toBe('正在读取 光学.md…')
    expect(citations[0]).toMatchObject({ kind: 'file', root_id: 'folder1', path: '物理/光学.md', title: '光学.md' })
    expect(JSON.stringify(citations)).not.toContain(rootDir)
  })

  test('Read delegates PDF/Office/images to the sidecar files/read endpoint', async () => {
    const requests: Array<{ url: string; auth: string | undefined; body: Record<string, unknown> }> = []
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(url), auth: new Headers(init?.headers).get('authorization') ?? undefined,
        body: JSON.parse(String(init?.body)),
      })
      return new Response(JSON.stringify({ text: '提取文本', kind: 'pdf', name: 'demo.pdf' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    const output = await executeTool('Read', { file_path: 'folder1/demo.pdf' }, { ...ctx, fetchImpl })
    expect(output).toContain('提取文本')
    expect(requests[0].url).toBe('http://127.0.0.1:9/v3/agent/runs/test/files/read')
    expect(requests[0].auth).toBe('Bearer run-token')
    expect(requests[0].body).toEqual({ root: 'folder1', path: 'demo.pdf' })
  })

  test('rejects forged tools and malformed paths', async () => {
    for (const name of ['Bash', 'Edit', 'Write', 'WebFetch', 'mcp__x', 'WebSearch']) {
      await expect(executeTool(name, {}, ctx)).rejects.toThrow(GuardError)
    }
    await expect(executeTool('Read', { file_path: '../etc/passwd' }, ctx)).rejects.toThrow(GuardError)
    await expect(executeTool('Read', { file_path: 'folder1/.env' }, ctx)).rejects.toThrow(GuardError)
    await expect(executeTool('Read', { file_path: 'folder1/光学.md', extra: 1 }, ctx)).rejects.toThrow(GuardError)
  })

  test('Glob lists matching relative virtual paths and never secret files', async () => {
    const output = await executeTool('Glob', { pattern: '**/*.md', path: 'folder1' }, ctx)
    expect(output).toContain('folder1/物理/光学.md')
    expect(output).toContain('folder1/物理/力学.md')
    expect(output).not.toContain('.env')
    expect(output).not.toContain(rootDir)
    const globEnv = await executeTool('Glob', { pattern: '**/*', path: 'folder1' }, ctx)
    expect(globEnv).not.toContain('.env')
  })

  test('Grep in a nested Chinese subdirectory scans only that subtree with correct relative paths', async () => {
    const files = await executeTool('Grep', {
      pattern: '定律', path: 'folder1/物理', output_mode: 'files_with_matches',
    }, ctx)
    const lines = files.split('\n')
    expect(lines).toContain('folder1/物理/光学.md')
    expect(lines).toContain('folder1/物理/力学.md')
    expect(lines).toContain('folder1/物理/子目录/热学.md')
    expect(lines.includes('folder1/数学/公式.md')).toBe(false)
    expect(lines.includes('folder1/兄弟.md')).toBe(false)
    expect(files.includes('物理/物理')).toBe(false)
    const content = await executeTool('Grep', {
      pattern: '热传导', path: 'folder1/物理/子目录', output_mode: 'content', head_limit: 0,
    }, ctx)
    expect(content).toContain('folder1/物理/子目录/热学.md')
    expect(content).not.toContain('公式.md')
    await expect(executeTool('Grep', { pattern: '定律', path: 'folder1/物理/../数学' }, ctx)).rejects.toThrow(GuardError)
  })

  test('packaged ripgrep is present at ATTENTION_AGENT_RG_PATH or @vscode/ripgrep', () => {
    expect(rgBinary.length > 0).toBe(true)
    expect(existsSync(rgBinary)).toBe(true)
    expect(rgBinary.includes('node_modules')).toBe(true)
  })

  test('Grep reports rg_unavailable when the configured ripgrep path is missing', async () => {
    await expect(executeTool('Grep', { pattern: '定律', path: 'folder1' },
      { ...ctx, rgPath: join(base, 'missing-rg-binary') })).rejects.toThrow('rg_unavailable')
  })

  test('Grep runs rg without shell, caps output and keeps relative paths', async () => {
    const output = await executeTool('Grep', {
      pattern: '定律', path: 'folder1', output_mode: 'content', head_limit: 0,
    }, ctx)
    expect(output).toContain('folder1/物理/光学.md')
    expect(output).toContain('折射定律')
    expect(output).not.toContain(rootDir)
    const files = await executeTool('Grep', { pattern: '定律', path: 'folder1', output_mode: 'files_with_matches' }, ctx)
    expect(files).toContain('folder1/物理/力学.md')
    const none = await executeTool('Grep', { pattern: '不存在的词', path: 'folder1' }, ctx)
    expect(none).toBe('(No matches found)')
  })
})
