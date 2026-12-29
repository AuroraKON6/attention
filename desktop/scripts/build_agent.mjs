#!/usr/bin/env node
// Standalone cross-platform builder for the headless Attention agent engine.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const agentDir = join(root, 'desktop', 'agent')
const PROXY_KEYS = ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']

// Every input to the standalone agent build is pinned here; nothing is fetched from another repository.
const CONFIG = {
  name: 'attention-agent',
  version: '1.1.0',
  bunVersion: '1.3.5',
  platforms: {
    'darwin-arm64': {
      binary: 'attention-agent',
      rg: 'rg',
      rgPackage: '@vscode/ripgrep-darwin-arm64',
      maxBytes: 83886080,
    },
    'win32-x64': {
      binary: 'attention-agent.exe',
      rg: 'rg.exe',
      rgPackage: '@vscode/ripgrep-win32-x64',
      maxBytes: 134217728,
    },
  },
  dependencies: {
    '@anthropic-ai/sdk': '0.80.0',
    'zod': '4.3.6',
    'picomatch': '4.0.4',
    '@vscode/ripgrep': '1.18.0',
  },
  overlay: {
    'src/attention/main.ts': 'd134a5ef33d8203b390112766e024e3673b201addb608b807529e53196cd2e32',
    'src/attention/ndjson.ts': '737d7054672a15d6442fc9f06f231b7e37e2a2b467431b75652533c7eec57d2d',
    'src/attention/pathGuard.ts': '454d91db6c9dc18e95782db27450f8ce3624222fb6ce44af813612f0d6651c0e',
    'src/attention/tools.ts': 'd1260a103d7d44b60237a0191278f0f3d030911884d175f56e699fd7f03fb890',
  },
  tests: ['pathGuard.test.ts', 'tools.test.ts'],
  forbiddenMetafile: [
    'src/main.tsx', 'QueryEngine', 'src/tools/', 'src/ink', 'src/components/',
    'node_modules/react', 'node_modules/ink', 'node_modules/sharp', 'image-processor',
    'services/mcp', 'AutoUpdater', 'BashTool', 'PowerShellTool', 'FileEditTool',
    'FileWriteTool', 'NotebookEditTool', 'AgentTool', 'TaskCreateTool', 'WebFetchTool',
    'opentelemetry', 'growthbook', 'node_modules/@vscode/ripgrep', '.node',
  ],
  forbiddenBinary: [
    'BashTool', 'PowerShellTool', 'FileEditTool', 'FileWriteTool', 'NotebookEditTool',
    'AgentTool', 'TaskCreateTool', 'TaskGetTool', 'TaskListTool', 'TaskOutputTool',
    'TaskStopTool', 'TaskUpdateTool', 'WebFetchTool', 'node_modules/services/mcp',
    'services/mcp', 'AutoUpdater', '@opentelemetry', 'growthbook', 'node_modules/sharp',
    'image-processor-napi', 'node_modules/react', 'node_modules/ink',
  ],
  forbiddenOutputExt: ['.node'],
  secretPatterns: [
    'sk-sp-[A-Za-z0-9_-]{12,}',
    'sk-[A-Za-z0-9]{32,}',
    'ATTENTION_RELAY_TOKEN=[A-Za-z0-9_-]{12,}',
  ],
}

function fail(message) {
  console.error('build_agent: FAIL ' + message)
  process.exit(1)
}

function log(message) {
  console.log('build_agent: ' + message)
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function sha256Bytes(data) {
  return createHash('sha256').update(data).digest('hex')
}

function sha256TextFile(path) {
  const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
  return sha256Bytes(Buffer.from(text, 'utf8'))
}

function copyTextLf(from, to) {
  const text = readFileSync(from, 'utf8').replace(/\r\n/g, '\n')
  writeFileSync(to, text, 'utf8')
}

function hostPlatformName() {
  return `${process.platform}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
}

function resolveRipgrep(workDir, rgPackage, rgName) {
  const nodeModules = join(workDir, 'node_modules')
  const candidates = [
    join(nodeModules, ...rgPackage.split('/'), 'bin', rgName),
    join(nodeModules, '@vscode', 'ripgrep', 'bin', rgName),
  ]
  const rootReal = realpathSync(nodeModules)
  const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    const canonical = realpathSync(candidate)
    if (!fold(canonical).startsWith(fold(rootReal) + fold(sep))) fail('ripgrep binary escapes node_modules')
    if (statSync(canonical).size < 1024) fail('ripgrep binary is too small: ' + rgName)
    if (process.platform !== 'win32') chmodSync(canonical, 0o755)
    return canonical
  }
  fail(`ripgrep binary missing in node_modules for ${rgPackage} (${rgName})`)
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeout ?? 30 * 60 * 1000,
  })
  if (result.error) {
    if (options.allowFail) return { status: 1, stdout: '', stderr: String(result.error.message || result.error) }
    fail(`${cmd} ${args.join(' ')}: ${result.error.message || result.error}`)
  }
  if (result.status !== 0 && !options.allowFail) {
    const tail = options.capture ? `\n${(result.stdout || '') + (result.stderr || '')}`.slice(-2000) : ''
    fail(`${cmd} ${args.join(' ')} exited ${result.status}${tail}`)
  }
  return { status: result.status ?? 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function parseArgs() {
  const argv = process.argv.slice(2)
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]
    if (!item.startsWith('--')) fail('unexpected argument ' + item)
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true'
    args[item.slice(2)] = value
  }
  return args
}

function findBun(required) {
  const names = process.platform === 'win32' ? ['bun.exe', 'bun.cmd', 'bun'] : ['bun']
  const candidates = []
  if (process.env.BUN_BIN) candidates.push(process.env.BUN_BIN)
  for (const name of names) {
    const probe = spawnSync(name, ['--version'], { encoding: 'utf8' })
    if (probe.status === 0 && probe.stdout.trim()) candidates.push(name)
  }
  const homeBun = process.platform === 'win32' ? join(homedir(), '.bun', 'bin', 'bun.exe') : join(homedir(), '.bun', 'bin', 'bun')
  candidates.push(homeBun)
  for (const candidate of candidates) {
    const version = spawnSync(candidate, ['--version'], { encoding: 'utf8' })
    if (version.status !== 0) continue
    const found = version.stdout.trim()
    if (found !== required) fail(`bun ${found} found at ${candidate}; need ${required}`)
    return candidate
  }
  fail(`bun ${required} not found (set BUN_BIN or install to ~/.bun/bin)`)
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, base, out)
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join('/'))
  }
  return out
}

function verifyInputs(cfg) {
  const pkg = JSON.parse(readFileSync(join(agentDir, 'package.json'), 'utf8'))
  const deps = pkg.dependencies || {}
  const expected = cfg.dependencies || {}
  if (Object.keys(deps).sort().join(',') !== Object.keys(expected).sort().join(',')) {
    fail('desktop/agent/package.json dependencies differ from the pinned build config')
  }
  const trusted = Array.isArray(pkg.trustedDependencies) ? pkg.trustedDependencies : []
  if (!trusted.includes('@vscode/ripgrep')) {
    fail('desktop/agent/package.json must list @vscode/ripgrep in trustedDependencies')
  }
  for (const [name, version] of Object.entries(expected)) {
    if (deps[name] !== version) fail(`dependency ${name} must be pinned to ${version}`)
  }
  const lockPath = join(agentDir, 'bun.lock')
  if (!existsSync(lockPath)) fail('missing desktop/agent/bun.lock')
  const lock = readFileSync(lockPath, 'utf8')
  for (const [name, version] of Object.entries(expected)) {
    if (!lock.includes(`${name}@${version}`)) fail(`bun.lock does not pin ${name}@${version}`)
  }
  if (/npmmirror|taobao|tencent/i.test(lock)) fail('bun.lock contains a non-official mirror')
  const overlayRoot = join(agentDir, 'overlay')
  const files = walkFiles(overlayRoot)
  const declared = Object.keys(cfg.overlay || {}).sort()
  if (files.sort().join(',') !== declared.join(',')) {
    fail(`overlay file list mismatch: ${files.sort().join(',')} vs ${declared.join(',')}`)
  }
  for (const rel of declared) {
    const actual = sha256TextFile(join(overlayRoot, rel))
    if (actual !== cfg.overlay[rel]) fail(`overlay hash mismatch for ${rel}`)
  }
  for (const testName of cfg.tests || []) {
    if (!existsSync(join(agentDir, 'tests', testName))) fail(`missing agent test ${testName}`)
  }
  if (!existsSync(join(agentDir, 'NOTICE.txt'))) fail('missing desktop/agent/NOTICE.txt')
  return { pkg, lock }
}

function prepareWork(cfg, workDir) {
  const overlayRoot = join(agentDir, 'overlay')
  for (const rel of Object.keys(cfg.overlay)) {
    const from = join(overlayRoot, ...rel.split('/'))
    const target = join(workDir, ...rel.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    copyTextLf(from, target)
  }
  copyTextLf(join(agentDir, 'package.json'), join(workDir, 'package.json'))
  copyTextLf(join(agentDir, 'bun.lock'), join(workDir, 'bun.lock'))
  copyTextLf(join(agentDir, 'NOTICE.txt'), join(workDir, 'NOTICE.txt'))
  const testsDir = join(workDir, 'tests')
  mkdirSync(testsDir, { recursive: true })
  for (const testName of cfg.tests || []) {
    copyTextLf(join(agentDir, 'tests', testName), join(testsDir, testName))
  }
  log('prepared standalone agent workspace')
}

function installAndTest(cfg, workDir, bun) {
  const env = { ...process.env }
  for (const key of PROXY_KEYS) delete env[key]
  run(bun, ['install', '--frozen-lockfile'], { cwd: workDir, env })
  for (const [name, version] of Object.entries(cfg.dependencies)) {
    const installed = JSON.parse(readFileSync(join(workDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8'))
    if (installed.version !== version) fail(`installed ${name}@${installed.version} != ${version}`)
  }
  for (const forbidden of ['react', 'react-dom', 'ink', 'sharp']) {
    if (existsSync(join(workDir, 'node_modules', forbidden))) fail(`forbidden dependency installed: ${forbidden}`)
  }
  const nodeFiles = []
  const scan = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) scan(full)
      else if (entry.name.endsWith('.node')) nodeFiles.push(full)
    }
  }
  scan(join(workDir, 'node_modules'))
  if (nodeFiles.length) fail('native .node module installed: ' + nodeFiles.length)
  const hostPlatform = hostPlatformName()
  const hostSpec = cfg.platforms[hostPlatform] || {
    rg: process.platform === 'win32' ? 'rg.exe' : 'rg',
    rgPackage: `@vscode/ripgrep-${process.platform}-${process.arch}`,
  }
  const hostRg = resolveRipgrep(workDir, hostSpec.rgPackage, hostSpec.rg)
  const rgProbe = run(hostRg, ['--version'], { capture: true, timeout: 30000 })
  if (!rgProbe.stdout.toLowerCase().includes('ripgrep')) fail('packaged ripgrep probe failed')
  run(bun, ['test', 'tests'], {
    cwd: workDir, env: { ...env, ATTENTION_AGENT_RG_PATH: hostRg },
  })
  log(`unit tests passed (ripgrep=node_modules/${hostSpec.rgPackage}/bin/${hostSpec.rg})`)
}

function scanForbidden(cfg, metafilePath, binaryPath) {
  const meta = JSON.parse(readFileSync(metafilePath, 'utf8'))
  const inputs = Object.keys(meta.inputs || {})
  if (!inputs.length) fail('metafile has no inputs')
  const allowed = /^(?:src\/attention\/[A-Za-z0-9_.-]+\.ts|(?:\.\/)?node_modules\/.+)$/
  for (const input of inputs) {
    const normalized = input.replace(/\\/g, '/').replace(/^\.\//, '')
    if (!allowed.test(normalized) || normalized.includes('..')) fail('unexpected bundle input ' + normalized)
    const lower = normalized.toLowerCase()
    for (const token of cfg.forbiddenMetafile || []) {
      if (lower.includes(String(token).toLowerCase())) fail(`forbidden metafile input (${token})`)
    }
  }
  if (!inputs.some((item) => item.replace(/\\/g, '/').endsWith('src/attention/main.ts'))) {
    fail('metafile missing agent entry')
  }
  const data = readFileSync(binaryPath)
  const text = data.toString('latin1').toLowerCase()
  for (const token of cfg.forbiddenBinary || []) {
    if (text.includes(String(token).toLowerCase())) fail(`forbidden binary marker: ${token}`)
  }
  const raw = data.toString('latin1')
  for (const pattern of cfg.secretPatterns || []) {
    const regex = new RegExp(pattern)
    if (regex.test(raw)) fail('binary contains a credential pattern')
  }
  return inputs.length
}

function probe(binary, rg, platform, cfg) {
  const out = run(binary, ['--version'], { capture: true, timeout: 30000 })
  if (!/^attention-agent\s+1\.1\.0/.test(out.stdout.trim())) fail('unexpected --version output')
  const rgOut = run(rg, ['--version'], { capture: true, timeout: 30000 })
  if (!rgOut.stdout.toLowerCase().includes('ripgrep')) fail('rg --version failed')
  log(`probe passed (${platform})`)
}

function main() {
  const args = parseArgs()
  const platform = args.platform
  if (!platform) fail('--platform darwin-arm64|win32-x64 is required')
  const cfg = CONFIG
  const spec = cfg.platforms[platform]
  if (!spec) fail('unsupported platform ' + platform)
  const bun = findBun(cfg.bunVersion)
  verifyInputs(cfg)
  const outArg = args.out || args['out-dir'] || ''
  const finalDir = outArg ? resolve(outArg) : join(root, 'dist', 'attention-agent', platform)
  const tempRoot = mkdtempSync(join(tmpdir(), 'attention-agent-build-'))
  const workDir = join(tempRoot, 'agent')
  mkdirSync(workDir, { recursive: true })
  try {
    prepareWork(cfg, workDir)
    installAndTest(cfg, workDir, bun)
    const outDir = join(workDir, 'out')
    mkdirSync(outDir, { recursive: true })
    const binaryOut = join(outDir, spec.binary)
    const metafilePath = join(workDir, 'metafile.json')
    const bunTarget = platform === 'win32-x64' ? 'bun-windows-x64' : 'bun-' + platform
    run(bun, ['build', 'src/attention/main.ts', '--compile', '--minify', '--metafile=' + metafilePath,
      '--target=' + bunTarget, '--outfile', binaryOut], { cwd: workDir })
    if (!existsSync(binaryOut)) fail('compiled binary missing')
    if (process.platform !== 'win32') chmodSync(binaryOut, 0o755)
    const rgSource = resolveRipgrep(workDir, spec.rgPackage, spec.rg)
    const rgOut = join(outDir, spec.rg)
    copyFileSync(rgSource, rgOut)
    if (process.platform !== 'win32') chmodSync(rgOut, 0o755)
    if (platform.startsWith('darwin') && process.platform === 'darwin') {
      for (const target of [binaryOut, rgOut]) {
        run('codesign', ['--sign', '-', '--force', target])
        run('codesign', ['--verify', '--strict', target])
      }
      log('codesign ad-hoc verified')
    }
    // Bun 1.3.5 does not emit metafiles in compile mode; derive the same input graph via sourcemap analysis.
    if (!existsSync(metafilePath)) {
      const analyzeDir = join(workDir, 'analyze')
      run(bun, ['build', 'src/attention/main.ts', '--target=bun', '--minify', '--sourcemap=external',
        '--outdir=' + analyzeDir], { cwd: workDir })
      const mapPath = join(analyzeDir, 'main.js.map')
      if (!existsSync(mapPath)) fail('unable to derive module graph for scanning')
      const map = JSON.parse(readFileSync(mapPath, 'utf8'))
      const inputs = {}
      const realWork = realpathSync(workDir)
      for (const source of map.sources || []) {
        const rawSource = String(source)
        let canonical = ''
        for (const candidate of [resolve(analyzeDir, rawSource), resolve(realWork, rawSource)]) {
          if (!existsSync(candidate)) continue
          try {
            canonical = realpathSync(candidate)
            break
          } catch {
            /* try the next candidate */
          }
        }
        if (!canonical) canonical = resolve(analyzeDir, rawSource)
        const normalized = relative(realWork, canonical).split(sep).join('/')
        if (!normalized || normalized.startsWith('..') || normalized.startsWith('/')) {
          fail('input escapes build root: ' + normalized)
        }
        inputs[normalized] = { bytes: 0, imports: [] }
      }
      writeFileSync(metafilePath, JSON.stringify({ inputs, outputs: { [spec.binary]: { bytes: statSync(binaryOut).size } } }))
    }
    const inputCount = scanForbidden(cfg, metafilePath, binaryOut)
    const size = statSync(binaryOut).size
    if (size > spec.maxBytes) fail(`binary ${size} exceeds budget ${spec.maxBytes}`)
    const hostPlatform = hostPlatformName()
    if (hostPlatform === platform) probe(binaryOut, rgOut, platform, cfg)
    else log(`cross target ${platform}: host probe skipped (host ${hostPlatform})`)
    const manifest = {
      name: cfg.name, version: cfg.version, platform,
      bunVersion: cfg.bunVersion, binary: { file: spec.binary, bytes: size, sha256: sha256File(binaryOut) },
      rg: { file: spec.rg, bytes: statSync(rgOut).size, sha256: sha256File(rgOut) },
      overlay: cfg.overlay, metafileInputs: inputCount, limitBytes: spec.maxBytes,
      lockSha256: sha256File(join(agentDir, 'bun.lock')),
    }
    rmSync(finalDir, { recursive: true, force: true })
    mkdirSync(finalDir, { recursive: true })
    copyFileSync(binaryOut, join(finalDir, spec.binary))
    copyFileSync(rgOut, join(finalDir, spec.rg))
    copyFileSync(join(agentDir, 'NOTICE.txt'), join(finalDir, 'NOTICE.txt'))
    const manifestText = JSON.stringify(manifest, null, 2) + '\n'
    writeFileSync(join(finalDir, 'manifest.json'), manifestText)
    for (const name of readdirSync(finalDir)) {
      if ((cfg.forbiddenOutputExt || []).some((ext) => name.toLowerCase().endsWith(ext))) {
        fail('forbidden output file: ' + name)
      }
    }
    const outFiles = readdirSync(finalDir).sort()
    const allowedOut = [spec.binary, spec.rg, 'NOTICE.txt', 'manifest.json'].sort()
    if (outFiles.join(',') !== allowedOut.join(',')) fail('unexpected output files: ' + outFiles.join(','))
    log(`OK platform=${platform} binaryBytes=${size} sha256=${manifest.binary.sha256} metafileInputs=${inputCount} out=${relative(root, finalDir) || finalDir}`)
    log(`MANIFEST ${JSON.stringify(manifest)}`)
  } finally {
    if (!process.env.AGENT_KEEP_TEMP) rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    else log('kept temp dir ' + tempRoot)
  }
}

main()
