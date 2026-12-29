import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, readlink, rm, writeFile, readdir, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import yazl from 'yazl'
import { newer, httpUrl, updateUrl, Updater } from '../out/updater.js'
import { extract } from '../out/archive.js'
import { launchInstaller, installer } from '../out/installer.js'
import { apply, authServer, authTokenForServer, DEFAULT_AUTH_SERVER, DEFAULT_UPDATE_URL, defaults, load, previewSecret, save, testAi, tokenOriginFor } from '../out/config.js'
import { aiEnvironment, authorizationFor, Sidecar } from '../out/sidecar.js'
import { feed } from '../out/main.js'
import { splashHtml } from '../out/splash.js'

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "Attention ' & $()-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
const TEST_AUTH = 'https://auth.example.com'
const defaultAuthFromEnv = (value) => {
  const configPath = createRequire(import.meta.url).resolve('../out/config.js')
  const env = { ...process.env }; if (value === undefined) delete env.ATTENTION_DEFAULT_AUTH_SERVER; else env.ATTENTION_DEFAULT_AUTH_SERVER = value
  const result = spawnSync(process.execPath, ['-e', `console.log(JSON.stringify(require(${JSON.stringify(configPath)}).DEFAULT_AUTH_SERVER))`], { env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout)
}
async function zip(entries) {
  const file = new yazl.ZipFile()
  for (const [name, data, mode] of entries) {
    if (name.endsWith('/')) file.addEmptyDirectory(name, { mode })
    else file.addBuffer(Buffer.from(data), name, { mode })
  }
  file.end()
  return buffer(file.outputStream)
}

test('strict SemVer, numeric prereleases and build metadata', () => {
  for (const v of ['1.0', 'v1.0.1', '01.0.1', '1.0.2-01', '1.0.2-a..x', '1.2.3 ', '1.0.2+','1.2.3\n', null]) {
    assert.throws(() => newer(v, '1.0.0'))
  }
  assert.ok(newer('1.0.0-beta.10','1.0.0-beta.2'))
  assert.ok(newer('1.0.0','1.0.0-rc'))
  assert.ok(!newer('1.0.0+new','1.0.0+old'))
  assert.ok(!newer('1.0.0','1.0.1'))
  for (const v of ['file:///a','data:,hi','javascript:alert(1)','ftp://host','https://user@host']) {
    assert.throws(() => httpUrl(v, 'http://localhost/'))
  }
})

test('updater URL guard allows HTTPS and exact loopback HTTP only', () => {
  for (const url of [
    'http://example.com/a', 'http://127.0.0.1.evil/', 'http://user@localhost/',
    'http://2130706433/', 'http://0x7f000001/', 'http://localhost./', 'http://localhost:0/',
    'http://localhost:65536/', 'http://localhost\\@example.com/', 'http://local host/',
    'http://127.0.0.1./', 'http://[0:0:0:0:0:0:0:1]/', 'file:///tmp/update.zip', 'data:application/json,{}',
    'https://example.com/\u0000', 'https://example.com/\n', 'https://user:pass@example.com/a', 'https://example.com:0/a',
  ]) assert.throws(() => updateUrl(url), url)
  for (const [url, base] of [
    ['http://example.com/a', 'http://127.0.0.1:8080/latest.json'], ['http://127.0.0.1/a', 'https://example.com/latest.json'],
    ['//example.com/a', 'http://127.0.0.1:8080/latest.json'],
  ]) assert.throws(() => updateUrl(url, base), url + ' @ ' + base)
  for (const [url, base, out] of [
    ['https://example.com/releases/latest.json', undefined, 'https://example.com/releases/latest.json'],
    ['http://127.0.0.1:8080/a', undefined, 'http://127.0.0.1:8080/a'], ['http://localhost:8080/a', undefined, 'http://localhost:8080/a'],
    ['http://LOCALHOST/a', undefined, 'http://localhost/a'], ['http://[::1]:8080/a', undefined, 'http://[::1]:8080/a'],
    ['files/mac.zip', 'https://example.com/releases/latest.json', 'https://example.com/releases/files/mac.zip'],
    ['files/mac.zip', 'http://127.0.0.1:8080/releases/latest.json', 'http://127.0.0.1:8080/releases/files/mac.zip'],
  ]) assert.equal(updateUrl(url, base), out)
  assert.equal(httpUrl('http://relay.example.com:8814'), 'http://relay.example.com:8814/')
})

test('updater revalidates every redirect and final package URL', async t => {
  const {updater, feed, manifest} = await fixture(t)
  manifest.platforms['darwin-arm64'].url = 'http://example.com/pack.zip'
  const packState = await updater.check(feed)
  assert.equal(packState.phase, 'error'); assert.match(packState.error, /HTTPS|环回/)
  const server = createServer((req, res) => {
    const code = Number(req.url.slice(1))
    if ([301,302,303,307,308].includes(code)) return res.writeHead(code, {Location: 'http://example.com/update.json'}).end()
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  for (const code of [301,302,303,307,308]) {
    const state = await updater.check(`http://127.0.0.1:${server.address().port}/${code}`)
    assert.equal(state.phase, 'error', 'redirect ' + code)
    assert.match(state.error, /环回主机/)
  }
})

test('zip refuses traversal, absolute paths, escaping symlinks and writes through links', async t => {
  const dir = await temp(t), path = join(dir, 'test.zip')
  const benign = await zip([['xx/a', 'escape']])
  const rename = s => Buffer.from(benign.toString('latin1').replaceAll('xx/a', s), 'latin1')
  for (const bytes of [
    rename('../a'), rename('/tmp'), rename('x:/a'), rename('..\\a'),
    await zip([['dir/a', '../../a', 0o120777]]),
    await zip([['dir/a', '/tmp/a', 0o120777]]),
    await zip([['a', 'b', 0o120777], ['a/file', 'surprise']]),
    await zip([['a', 'b/../../a', 0o120777]]),
    await zip([['Attention.app/Contents/link', '../../sibling', 0o120777]]),
  ]) {
    await writeFile(path, bytes)
    const payload = join(dir, 'payload')
    await assert.rejects(extract(path, payload, 'darwin'))
    assert.equal(existsSync(join(dir, 'a')), false)
    assert.equal(existsSync(join(payload, 'b/file')), false)
    await rm(payload, { recursive: true, force: true })
  }
  await writeFile(path, await zip([['Versions/A/Foo','ok'], ['Versions/Current','A',0o120777],
    ['Foo','Versions/Current/Foo',0o120777]]))
  await assert.rejects(extract(path, join(dir,'win'), 'win32'))
  if (process.platform === 'win32') return // No developer-mode symlink privilege required.
  await extract(path, join(dir,'good'), 'darwin')
  assert.equal(await readlink(join(dir,'good/Foo')), 'Versions/Current/Foo')
  assert.equal(await readFile(join(dir,'good/Foo'),'utf8'), 'ok')
})

test('zip rejects directory entries beneath symlink ancestors', async t => {
  const dir = await temp(t), path = join(dir, 'test.zip')
  await writeFile(path, await zip([['a', 'b', 0o120777], ['a/sub/', '', 0o040755]]))
  await assert.rejects(extract(path, join(dir, 'payload'), 'darwin'), /ZIP 链接下禁止写入/)
  assert.equal(existsSync(join(dir, 'payload')), false)
})

test('Electron runtime writes app.asar as a normal file', async t => {
  const require = createRequire(import.meta.url)
  const root = await temp(t), pkg = join(root,'update.zip'), dest = join(root,'payload')
  await writeFile(pkg, await zip([['Attention.app/Contents/Resources/app.asar','raw bytes']]))
  const probe = spawnSync(require('electron'), ['-e',
    "require(process.argv[1]).extract(process.argv[2], process.argv[3], 'darwin').catch(e=>{console.error(e); process.exitCode=1})",
    require.resolve('../out/archive.js'),pkg,dest],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',timeout:15000})
  assert.equal(probe.status,0,probe.stderr)
  assert.equal(await readFile(join(dest,'Attention.app/Contents/Resources/app.asar'),'utf8'),'raw bytes')
})

async function fixture(t) {
  const root = await temp(t), events = [], app = join(root,'Attention.app')
  const bytes = await zip([['Attention.app/Contents/MacOS/Attention', '1.0.1', 0o100755]])
  const pack = { kind: 'zip', url:'files/mac.zip', size:bytes.length,
    sha256:createHash('sha256').update(bytes).digest('hex') }
  const manifest = {version:'1.0.1', platforms:{'darwin-arm64':pack}}
  const server = createServer((req, res) => {
    if (req.url === '/updates/latest.json') return res.end(JSON.stringify(manifest))
    if (req.url === '/updates/bad') return res.writeHead(302,{Location:'file:///invalid'}).end()
    if (req.url !== '/updates/files/mac.zip') return res.writeHead(404).end()
    res.write(bytes.subarray(0,60))
    setTimeout(() => res.end(bytes.subarray(60)), 50)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => server.close())
  const feed = 'http://127.0.0.1:' + server.address().port + '/updates/latest.json'
  const updater = new Updater({ app, platform:'darwin', arch:'arm64', version:'1.0.0', portable:false,
    local:root, notify: s => events.push(s) })
  return {root, app, manifest, pack, feed, updater, events}
}

test('loopback relative URL, streaming progress and mandatory verification', async t => {
  const {feed, updater, pack, events} = await fixture(t)
  assert.equal((await updater.check(feed)).phase,'available')
  const done = await updater.download()
  assert.equal(done.phase,'ready', done.error)
  assert.ok(events.some(s => s.phase === 'downloading' && s.total === pack.size && s.transferred === 60 && s.percent > 0))
  assert.ok(events.some(s => s.phase === 'verifying'))
  assert.equal(done.percent,100)
})

test('bad digest is deleted before extraction, no install allowed', async t => {
  const {feed, updater, pack, root} = await fixture(t)
  pack.sha256 = '0'.repeat(64)
  await updater.check(feed)
  assert.match((await updater.download()).error,/SHA-256/)
  assert.deepEqual(await readdir(join(root,'.attention-update')),[])
  await assert.rejects(updater.install(0))
})

test('modifications after download are refused and removed on install', async t => {
  const {feed, updater, root} = await fixture(t)
  await updater.check(feed)
  assert.equal((await updater.download()).phase,'ready')
  const stage = join(root,'.attention-update')
  await writeFile(join(stage,(await readdir(stage))[0],'update.zip'), 'tampered')
  await assert.rejects(updater.install(0), /SHA-256/)
  assert.deepEqual(await readdir(stage),[])
})

test('reject invalid versions, size, protocols, redirect and stale offers', async t => {
  const {feed, updater, pack, manifest} = await fixture(t)
  for (const version of ['0.9.0','1.0.0','1.0.1-02']) {
    manifest.version = version
    assert.notEqual((await updater.check(feed)).phase,'available')
  }
  manifest.version = '1.0.2'
  for (const url of ['javascript:x','file:///tmp/bad','data:,bad','bad']) {
    pack.url = url
    const s = await updater.check(feed)
    assert.equal((s.phase === 'available' ? await updater.download() : s).phase,'error')
  }
  pack.url = 'files/mac.zip'
  pack.size = 2 ** 31
  assert.equal((await updater.check(feed)).phase,'error')
  pack.size = 10
  await updater.check(feed)
  assert.equal((await updater.download()).phase,'error')
})

test('Windows PowerShell uses only process environment, waits, installs and rolls back', () => {
  for (const kind of ['nsis','zip']) {
    const attack = "C:\\Apps\\O'Brien & $(calc) [x]"
    const {args, env, command} = installer('win32', kind, attack, attack+'2', attack+'3', 12, 34)
    assert.match(command,/powershell\.exe$/i)
    assert.equal(env.ATTN_APP, attack)
    assert.equal(env.ATTN_NEW, attack+'2')
    assert.ok(!args.join(' ').includes(attack))
    const script = args.at(-1)
    assert.match(script,/Wait-Process/)
    assert.match(script,/\$env:ATTN_SIDE/)
    assert.match(script,/Attention\.exe/)
    assert.doesNotMatch(script,/Invoke-Expression|cmd\.exe/i)
    assert.match(script, kind === 'nsis' ? /\/S/ : /\.bak/)
  }
})

for (const fail of [false,true]) test('macOS physical swap 1.0.0 → 1.0.1, rollback=' + fail,
  { skip: process.platform !== 'darwin' }, async t => {
    const root = await temp(t), app = join(root, 'Attention.app')
    const stage = join(root,'.attention-update','test'), next = join(stage,'payload','Attention.app')
    for (const path of [app, next]) {
      await mkdir(join(path,'Contents/MacOS'), {recursive:true})
      await copyFile('/usr/bin/true', join(path,'Contents/MacOS/Attention'))
      await writeFile(join(path,'Contents/Info.plist'),'<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Attention</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>')
      await writeFile(join(path,'version'), path === app ? '1.0.0' : '1.0.1')
    }
    const child = await launchInstaller(installer('darwin','zip',app,fail ? next+'-missing' : next,stage,0,0))
    child.ref()
    const [code] = await once(child, 'exit')
    assert.equal(code === 0, !fail)
    assert.equal(await readFile(join(app,'version'),'utf8'), fail ? '1.0.0' : '1.0.1')
    assert.ok(!existsSync(app+'.bak'))
  })


test('custom BYOK settings validate, encrypt and mask secrets across legacy files', async t => {
  const dir = await temp(t), file = join(dir, 'preferences.json')
  const store = {
    available: () => true,
    encrypt: value => Buffer.from('sealed:' + value).toString('base64'),
    decrypt: value => Buffer.from(value, 'base64').toString('utf8').replace(/^sealed:/, ''),
  }
  const unseen = { ...store, available: () => false }
  await writeFile(file, JSON.stringify({ relayUrl: 'https://relay.example.org', updateUrl: '', autoCheckUpdates: true,
    encrypted: store.encrypt('relay-secret-token-9876') }))
  const loaded = await load(file, store)
  assert.equal(loaded.aiMode, 'relay')
  assert.equal(loaded.customProvider, 'bailian')
  assert.equal(loaded.customBaseUrl, '')
  assert.equal(loaded.customModel, '')
  assert.equal(loaded.customApiKey, '')
  assert.equal(loaded.relayToken, 'relay-secret-token-9876')

  assert.equal(previewSecret(''), '')
  assert.equal(previewSecret('short-12'), '••••••••')
  assert.equal(previewSecret('sk-abcdefgh12345678'), 'sk-••••••5678')

  for (const bad of ['file:///tmp/key', 'ftp://host/v1', 'https://user:pass@host/v1', 'https://host/v1?a=1',
    'https://host/v1#frag', 'https://host/v1\r\nX-Key: y', 'https://host/v1\u0000']) {
    assert.throws(() => apply(defaults, { aiMode: 'custom', customBaseUrl: bad }), /设置值无效|地址/)
  }
  assert.throws(() => apply(defaults, { aiMode: 'invalid' }), /AI 接入方式无效/)
  assert.throws(() => apply(defaults, { customProvider: 'deepseek' }), /服务商无效/)
  assert.throws(() => apply(defaults, { customModel: 'bad\nmodel' }), /设置值无效/)
  assert.throws(() => apply(defaults, { customApiKey: 'bad key' }), /API 密钥/)
  assert.throws(() => apply(loaded, { relayUrl: 'https://other.example.org' }), /服务器已变更/)

  const next = apply(loaded, { aiMode: 'custom', customProvider: 'openai', customBaseUrl: 'https://api.deepseek.com/v1/',
    customModel: 'deepseek-chat, deepseek-reasoner', customApiKey: 'sk-custom-secret-123456' })
  assert.equal(next.customBaseUrl, 'https://api.deepseek.com/v1')
  assert.equal(next.customProvider, 'openai')
  assert.equal(previewSecret(next.customApiKey), 'sk-••••••3456')
  await save(file, next, store)
  const raw = await readFile(file, 'utf8')
  assert.ok(!raw.includes('sk-custom-secret-123456') && !raw.includes('relay-secret-token-9876'))
  const persisted = JSON.parse(raw)
  assert.equal(persisted.customApiKey, undefined)
  assert.equal(persisted.relayToken, undefined)
  assert.equal(typeof persisted.customEncrypted, 'string')
  assert.equal(typeof persisted.encrypted, 'string')
  const reread = await load(file, store)
  assert.equal(reread.aiMode, 'custom')
  assert.equal(reread.customApiKey, 'sk-custom-secret-123456')
  assert.equal(reread.relayToken, 'relay-secret-token-9876')
  await assert.rejects(load(file, unseen), /钥匙串不可用/)
  await assert.rejects(save(file, next, unseen), /钥匙串不可用/)
  const relayAgain = apply(reread, { aiMode: 'relay', customApiKey: '' })
  assert.equal(relayAgain.aiMode, 'relay')
  assert.equal(relayAgain.customApiKey, '')
})

test('sidecar AI environment is isolated per aiMode and custom test redacts keys', async t => {
  const bailian = aiEnvironment(apply(defaults, { aiMode: 'custom', customProvider: 'bailian',
    customBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', customModel: 'qwen3.8-flash',
    customApiKey: 'sk-bailian-key-123456' }))
  assert.deepEqual(bailian, { DASHSCOPE_API_KEY: 'sk-bailian-key-123456',
    DASHSCOPE_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', BAILIAN_CHAT_MODEL: 'qwen3.8-flash' })
  assert.ok(!Object.keys(bailian).some(key => /^OPENAI_|^ATTENTION_/.test(key)))
  assert.deepEqual(aiEnvironment(apply(defaults, { aiMode: 'custom', customApiKey: 'sk-minimal-key-123456' })),
    { DASHSCOPE_API_KEY: 'sk-minimal-key-123456' })
  const openai = aiEnvironment(apply(defaults, { aiMode: 'custom', customProvider: 'openai',
    customBaseUrl: 'https://api.deepseek.com/v1', customModel: 'deepseek-chat', customApiKey: 'sk-openai-key-123456' }))
  assert.deepEqual(openai, { OPENAI_API_KEY: 'sk-openai-key-123456',
    OPENAI_BASE_URL: 'https://api.deepseek.com/v1', OPENAI_MODEL: 'deepseek-chat' })
  assert.ok(!Object.keys(openai).some(key => /^DASHSCOPE_|^BAILIAN_|^ATTENTION_/.test(key)))
  assert.deepEqual(aiEnvironment({ ...defaults, aiMode: 'custom' }), {})
  assert.deepEqual(aiEnvironment({ ...defaults, relayUrl: 'https://relay.example.org', relayToken: 'relay-token-123456' }),
    { ATTENTION_RELAY_URL: 'https://relay.example.org', ATTENTION_RELAY_TOKEN: 'relay-token-123456' })

  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer sk-test-key-123456')
      return res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"bad key"}')
    if (req.url === '/v1/models')
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }))
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const input = { aiMode: 'custom', customProvider: 'openai', customBaseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    customModel: 'deepseek-chat', customApiKey: 'sk-test-key-123456' }
  const ok = await testAi(defaults, input)
  assert.equal(ok.ok, true, ok.error)
  assert.equal(ok.configured, true)
  assert.deepEqual(ok.models, ['deepseek-chat'])
  const bad = await testAi(defaults, { ...input, customApiKey: 'sk-wrong-secret-key-654321' })
  assert.equal(bad.ok, false)
  assert.equal(bad.error, 'API 密钥不正确')
  assert.ok(!bad.error.includes('sk-wrong-secret-key-654321'))
})

test('auth server URL validates strictly and auth token encrypts at rest', async t => {
  const dir = await temp(t), file = join(dir, 'preferences.json')
  const store = {
    available: () => true,
    encrypt: value => Buffer.from('sealed:' + value).toString('base64'),
    decrypt: value => Buffer.from(value, 'base64').toString('utf8').replace(/^sealed:/, ''),
  }
  const unseen = { ...store, available: () => false }
  await writeFile(file, JSON.stringify({ relayUrl: '', updateUrl: '', autoCheckUpdates: true }))
  const legacy = await load(file, store)
  assert.equal(legacy.authServerUrl, '')
  assert.equal(legacy.authToken, '')
  assert.equal(authServer(legacy), '')
  assert.equal(authServer(apply(legacy, { authServerUrl: 'https://auth.example.org/' })), 'https://auth.example.org')
  assert.equal(authServer(apply(legacy, { relayUrl: 'https://relay.example.org' })), 'https://relay.example.org')
  for (const bad of ['file:///tmp/auth', 'ftp://auth.example.org', 'https://user:pass@auth.example.org',
    'https://auth.example.org/?a=1', 'https://auth.example.org/#frag', 'https://auth.example.org\r\nX-Inject: yes']) {
    assert.throws(() => apply(legacy, { authServerUrl: bad }), /地址|设置值无效/)
  }
  assert.throws(() => apply(legacy, { authToken: 'bad token value' }), /认证令牌/)
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0X2xlYXJuZXJfMSJ9.signature0123456789'
  const signed = apply(legacy, { authServerUrl: 'http://127.0.0.1:8814/', authToken: token })
  assert.equal(signed.authServerUrl, 'http://127.0.0.1:8814')
  await save(file, signed, store)
  const raw = await readFile(file, 'utf8')
  assert.ok(!raw.includes(token), 'auth token must never be written in plaintext')
  const persisted = JSON.parse(raw)
  assert.equal(typeof persisted.authEncrypted, 'string')
  assert.equal(persisted.authToken, undefined)
  const reread = await load(file, store)
  assert.equal(reread.authToken, token)
  assert.equal(reread.authServerUrl, 'http://127.0.0.1:8814')
  await assert.rejects(load(file, unseen), /钥匙串不可用/)
  const loggedOut = apply(reread, { authToken: '' })
  await save(file, loggedOut, store)
  const cleared = JSON.parse(await readFile(file, 'utf8'))
  assert.equal('authEncrypted' in cleared, false)
  assert.equal((await load(file, store)).authToken, '')
})

test('public zero-config defaults and updater feed resolution', () => {
  assert.equal(DEFAULT_AUTH_SERVER, '')
  assert.equal(defaultAuthFromEnv(undefined), '')
  assert.equal(defaultAuthFromEnv(TEST_AUTH), TEST_AUTH); assert.equal(defaultAuthFromEnv(TEST_AUTH + '/'), TEST_AUTH)
  for (const bad of ['not a url', 'ftp://auth.example.com', 'https://user:pass@auth.example.com', 'https://auth.example.com/path',
    'https://auth.example.com/?a=1', 'https://auth.example.com/#frag', 'https://auth.example.com:0']) assert.equal(defaultAuthFromEnv(bad), '', bad)
  assert.equal(DEFAULT_UPDATE_URL, 'https://github.com/AuroraKON6/attention-releases/releases/latest/download/latest.json')
  assert.equal(authServer(defaults), '')
  assert.equal(authServer(apply(defaults, { authServerUrl: TEST_AUTH })), TEST_AUTH)
  assert.equal(authServer(apply(defaults, { relayUrl: TEST_AUTH })), TEST_AUTH)
  assert.equal(authServer(apply(defaults, { authServerUrl: 'http://relay.example.com:8814/' })), 'http://relay.example.com:8814')
  for (const prefs of [defaults, { updateUrl: '', relayUrl: '' }]) assert.equal(feed(prefs), DEFAULT_UPDATE_URL)
  assert.equal(feed({ updateUrl: '', relayUrl: 'http://relay.example.com:8814' }), 'http://relay.example.com:8814/updates/latest.json')
  assert.equal(feed(apply(defaults, { relayUrl: 'https://relay.example.org/' })), 'https://relay.example.org/updates/latest.json')
  assert.equal(feed({ updateUrl: 'https://updates.example.org/latest.json', relayUrl: 'http://relay.example.com:8814' }),
    'https://updates.example.org/latest.json')
  assert.equal(feed(apply(defaults, { updateUrl: 'https://updates.example.org/latest.json',
    relayUrl: TEST_AUTH })), 'https://updates.example.org/latest.json')
  // Only a verified auth token bound to the exact sidecar target reaches the sidecar; others never leak.
  const token = 'test-auth-token-123456'
  assert.deepEqual(aiEnvironment({ ...defaults, authToken: token, authServerUrl: TEST_AUTH }, token),
    { ATTENTION_RELAY_URL: TEST_AUTH, ATTENTION_RELAY_TOKEN: token })
  assert.deepEqual(aiEnvironment({ ...defaults, authToken: token, authServerUrl: TEST_AUTH, authTokenOrigin: 'https://other.example.com' }, token),
    { ATTENTION_RELAY_URL: TEST_AUTH, ATTENTION_RELAY_TOKEN: '' })
  assert.deepEqual(aiEnvironment({ ...defaults, authToken: token }), { ATTENTION_RELAY_URL: '', ATTENTION_RELAY_TOKEN: '' })
})

test('GitHub Releases style 302 redirects to an external CDN verify the SHA-256 digest', async t => {
  const root = await temp(t), app = join(root, 'Attention.app')
  const bytes = await zip([['Attention.app/Contents/MacOS/Attention', '1.0.4', 0o100755]])
  const digest = createHash('sha256').update(bytes).digest('hex')
  const cdn = createServer((req, res) => {
    if (req.url === '/assets/latest.json') {
      const manifest = { version: '1.0.4', platforms: { 'darwin-arm64': {
        kind: 'zip', size: bytes.length, sha256: digest,
        url: `http://127.0.0.1:${origin.address().port}/AuroraKON6/attention-releases/releases/download/v1.0.4/Attention-1.0.4-arm64-mac.zip`,
      } } }
      return res.end(JSON.stringify(manifest))
    }
    if (req.url !== '/assets/Attention-1.0.4-arm64-mac.zip') return res.writeHead(404).end()
    res.write(bytes.subarray(0, 40))
    setTimeout(() => res.end(bytes.subarray(40)), 20)
  })
  cdn.listen(0, '127.0.0.1')
  await once(cdn, 'listening')
  t.after(() => cdn.close())
  const cdnBase = 'http://127.0.0.1:' + cdn.address().port
  const origin = createServer((req, res) => {
    if (req.url === '/AuroraKON6/attention-releases/releases/latest/download/latest.json')
      return res.writeHead(302, { Location: cdnBase + '/assets/latest.json' }).end()
    if (req.url === '/AuroraKON6/attention-releases/releases/download/v1.0.4/Attention-1.0.4-arm64-mac.zip')
      return res.writeHead(302, { Location: cdnBase + '/assets/Attention-1.0.4-arm64-mac.zip' }).end()
    res.writeHead(404).end()
  })
  origin.listen(0, '127.0.0.1')
  await once(origin, 'listening')
  t.after(() => origin.close())
  const feedUrl = 'http://127.0.0.1:' + origin.address().port
    + '/AuroraKON6/attention-releases/releases/latest/download/latest.json'
  const updater = new Updater({ app, platform: 'darwin', arch: 'arm64', version: '1.0.3', portable: false,
    local: root, notify: () => {} })
  const offer = await updater.check(feedUrl)
  assert.equal(offer.phase, 'available', offer.error)
  assert.equal(offer.latestVersion, '1.0.4')
  assert.equal(offer.total, bytes.length)
  const done = await updater.download()
  assert.equal(done.phase, 'ready', done.error)
  assert.equal(done.percent, 100)
})

test('sidecar relay environment prefers manual token, uses verified auth session, respects custom AI', () => {
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0X2xlYXJuZXJfMSJ9.signature0123456789'
  const authOnly = apply(defaults, { authToken: token, authServerUrl: 'http://127.0.0.1:8814' })
  assert.deepEqual(aiEnvironment(authOnly, token), {
    ATTENTION_RELAY_URL: 'http://127.0.0.1:8814', ATTENTION_RELAY_TOKEN: token })
  assert.deepEqual(aiEnvironment(authOnly, undefined), {
    ATTENTION_RELAY_URL: '', ATTENTION_RELAY_TOKEN: '' })
  const explicitRelay = apply(defaults, { relayUrl: 'https://relay.example.org', authToken: token })
  assert.deepEqual(aiEnvironment(explicitRelay, token), {
    ATTENTION_RELAY_URL: 'https://relay.example.org', ATTENTION_RELAY_TOKEN: token })
  assert.deepEqual(aiEnvironment(explicitRelay), {
    ATTENTION_RELAY_URL: 'https://relay.example.org', ATTENTION_RELAY_TOKEN: '' })
  const manual = apply(authOnly, { relayUrl: 'https://relay.example.org', relayToken: 'manual-relay-token-1234' })
  assert.deepEqual(aiEnvironment(manual), {
    ATTENTION_RELAY_URL: 'https://relay.example.org', ATTENTION_RELAY_TOKEN: 'manual-relay-token-1234' })
  assert.deepEqual(aiEnvironment(manual, ''), {
    ATTENTION_RELAY_URL: 'https://relay.example.org', ATTENTION_RELAY_TOKEN: 'manual-relay-token-1234' })
  const custom = apply(authOnly, { aiMode: 'custom', customProvider: 'openai', customApiKey: 'sk-byok-key-123456' })
  assert.deepEqual(aiEnvironment(custom), { OPENAI_API_KEY: 'sk-byok-key-123456' })
  assert.deepEqual(aiEnvironment(apply(authOnly, { authToken: '' }), ''),
    { ATTENTION_RELAY_URL: '', ATTENTION_RELAY_TOKEN: '' })
})

test('desktop splash html is self-contained, themed and paints the 01-Peak mark', () => {
  for (const dark of [false, true]) {
    const html = splashHtml(dark)
    assert.match(html, /^<!doctype html>/i)
    assert.ok(html.includes('attention is all we need'))
    assert.ok(html.includes('01-Peak'))
    assert.ok(html.includes('<svg'))
    assert.ok(html.includes('<linearGradient'))
    // All five 01-Peak prism bars plus both rainbow refraction beams are inline.
    for (const d of ['M0 136L28.7 112.6V203.6L0 227Z', 'M43 79.65L71.7 56.2V191.5L43 215.2Z',
      'M86 23.6L114.8 0V93.8L86 117.25Z', 'M129 56.25L157.7 79.6V258.6L129 235.2Z',
      'M172 112.6L200.7 136V227L172 203.6Z', 'M43 213V258.6L71.7 235.3V187Z',
      'M86 114V183.1L114.8 159.65V91Z']) assert.ok(html.includes(d), d)
    assert.ok(html.includes(dark ? '#1A1917' : '#FAF9F5'), 'splash background must follow native dark mode')
    assert.ok(html.includes(dark ? '#FAF9F5' : '#141413'), 'splash ink must follow native dark mode')
    assert.ok(html.includes('prefers-reduced-motion'))
    // Zero active content: no scripts, event handlers, external URLs, subresources or links.
    assert.doesNotMatch(html, /<script/i)
    assert.doesNotMatch(html, /<link|<img|<iframe|<object|<embed/i)
    assert.doesNotMatch(html, /https?:\/\//i)
    assert.doesNotMatch(html, /\b(?:src|href)\s*=/i)
    assert.doesNotMatch(html, /\bon[a-z]+\s*=/i)
    assert.doesNotMatch(html, /javascript:/i)
    assert.doesNotMatch(html, /url\((?!\s*#)/i)
  }
})

test('local sidecar JWT is issued per authenticated user and never without a session', () => {
  const sidecar = new Sidecar('backend', 'data', 'web', () => {})
  assert.equal(sidecar.bearer(), undefined)
  assert.equal(sidecar.bearer(''), undefined)
  assert.equal(authorizationFor(null, id => sidecar.bearer(id)), undefined)
  assert.equal(authorizationFor({}, id => sidecar.bearer(id)), undefined)
  assert.equal(sidecar.bearer('bad id\n'), undefined)
  const first = sidecar.bearer('test_learner_1')
  assert.match(first, /^Bearer [^.]+\.[^.]+\.[^.]+$/)
  const claims = JSON.parse(Buffer.from(first.slice(7).split('.')[1], 'base64url').toString('utf8'))
  assert.equal(claims.sub, 'test_learner_1')
  const other = sidecar.bearer('test_learner_2')
  const otherClaims = JSON.parse(Buffer.from(other.slice(7).split('.')[1], 'base64url').toString('utf8'))
  assert.equal(otherClaims.sub, 'test_learner_2')
  assert.notEqual(first, other)
  assert.equal(authorizationFor({ user_id: 'test_learner_1' }, id => sidecar.bearer(id)), first)
  assert.equal(authorizationFor({ user_id: 'test_learner_1' }, () => undefined), undefined)
})

test('legacy dual-empty auth token stays bound to localhost and never leaks to public server or sidecar', async t => {
  const dir = await temp(t), file = join(dir, 'preferences.json')
  const store = {
    available: () => true,
    encrypt: value => Buffer.from('sealed:' + value).toString('base64'),
    decrypt: value => Buffer.from(value, 'base64').toString('utf8').replace(/^sealed:/, ''),
  }
  const legacyToken = 'legacy-local-auth-token-0123456789'
  await writeFile(file, JSON.stringify({ authEncrypted: store.encrypt(legacyToken) }))
  const prefs = await load(file, store)
  assert.equal(prefs.authToken, legacyToken)
  assert.equal(prefs.authTokenOrigin, '')
  assert.equal(tokenOriginFor(prefs), 'http://127.0.0.1:8814')
  assert.equal(authServer(prefs), '')
  assert.equal(authTokenForServer(prefs, DEFAULT_AUTH_SERVER), undefined)
  assert.equal(authTokenForServer(prefs, TEST_AUTH), undefined)
  assert.equal(authTokenForServer(prefs, 'http://127.0.0.1:8814'), legacyToken)
  assert.deepEqual(aiEnvironment({ ...prefs, relayUrl: TEST_AUTH }, undefined), { ATTENTION_RELAY_URL: TEST_AUTH, ATTENTION_RELAY_TOKEN: '' })
  const signed = apply(prefs, { authTokenOrigin: TEST_AUTH + '/' })
  assert.equal(signed.authTokenOrigin, TEST_AUTH); assert.equal(authTokenForServer(signed, TEST_AUTH), legacyToken)
  assert.deepEqual(aiEnvironment(signed, undefined), { ATTENTION_RELAY_URL: '', ATTENTION_RELAY_TOKEN: '' })
  assert.throws(() => apply(prefs, { authTokenOrigin: 'https://auth.example.org/?a=1' }), /地址|设置值无效/)
  assert.equal(apply(signed, { authToken: '' }).authTokenOrigin, '')
  await save(file, signed, store)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).authTokenOrigin, TEST_AUTH)
  assert.equal((await load(file, store)).authTokenOrigin, TEST_AUTH)
})

test('reset during slow check discards stale offer and locking excludes passive checking', async t => {
  let seen, release
  const requested = new Promise(r => { seen = r })
  const response = new Promise(r => { release = r })
  const server = createServer((req, res) => {
    seen()
    void response.then(() => res.end(JSON.stringify({ version: '1.0.1',
      platforms: { 'darwin-arm64': { kind: 'zip', url: 'files/mac.zip', size: 10, sha256: '0'.repeat(64) } } })))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const dir = await temp(t), events = []
  const updater = new Updater({ app: join(dir, 'Attention.app'), platform: 'darwin', arch: 'arm64', version: '1.0.0',
    portable: false, local: dir, notify: s => events.push(s.phase) })
  const pending = updater.check(`http://127.0.0.1:${server.address().port}/latest.json`)
  await requested
  assert.equal(updater.state.phase, 'checking')
  assert.equal(updater.locking, false)
  assert.equal(updater.busy, true)
  await updater.reset()
  assert.equal(updater.state.phase, 'idle')
  release()
  const result = await pending
  assert.equal(result.phase, 'idle')
  assert.equal(updater.state.phase, 'idle')
  assert.ok(!events.includes('available') && !events.includes('up-to-date'))
  for (const phase of ['downloading', 'verifying', 'installing']) {
    updater.state = { ...updater.state, phase }
    assert.equal(updater.locking, true, phase)
  }
  updater.state = { ...updater.state, phase: 'idle' }
  assert.equal(updater.locking, false)
})

// Controller-level session, anti-leak and update-cache regressions live in controller.test.mjs.
import './mandatory.test.mjs'
import './controller.test.mjs'
import './regressions.test.mjs'
import './round2.test.mjs'
import './uiPrefs.test.mjs'
import './password_unlimited.test.mjs'
import './redeem_race.test.mjs'
import './windows_chrome.test.mjs'
