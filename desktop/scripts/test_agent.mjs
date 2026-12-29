import { cpSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const agent = join(dirname(fileURLToPath(import.meta.url)), '../agent')
const work = mkdtempSync(join(tmpdir(), 'attention-agent-test-'))
const run = (args, cwd) => {
  const result = spawnSync(process.env.BUN || 'bun', args, { cwd, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
try {
  run(['install', '--frozen-lockfile'], agent)
  cpSync(join(agent, 'overlay/src'), join(work, 'src'), { recursive: true })
  cpSync(join(agent, 'tests'), join(work, 'tests'), { recursive: true })
  symlinkSync(join(agent, 'node_modules'), join(work, 'node_modules'), 'dir')
  const tests = readdirSync(join(work, 'tests')).filter(name => name.endsWith('.test.ts')).sort()
  run(['test', ...tests.map(name => join('tests', name))], work)
} finally {
  rmSync(work, { recursive: true, force: true })
}
