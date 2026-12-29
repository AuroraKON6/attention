// Deterministic README asset capture for Attention v1.4.2: real local Uvicorn + temporary
// SQLite database, synthetic teaching content only, zero external network or model calls.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { root } from './e2e_host.mjs'
import { withServer } from './unified_host.mjs'

const OUT = process.env.README_ASSETS_DIR?.trim() || join(root, 'docs/assets')
const WORK = await mkdtemp(join(tmpdir(), 'attention-readme-assets-'))
const PY = join(root, '.venv/bin/python')
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const TODAY_CSS = '.study-page{padding:12px 24px 14px!important;overflow:hidden!important}.study-wrap{max-width:none!important;display:grid!important;grid-template-columns:minmax(0,1.08fr) minmax(0,.92fr)!important;gap:8px 16px!important;align-content:start!important}.study-wrap>.study-line{grid-column:1/-1;grid-row:1;margin:0!important}.study-page h1{font-size:26px!important}.study-wrap>.today-hero{grid-column:1/-1;grid-row:2;margin:0!important;padding:12px var(--inset)!important}.study-wrap>.today-hero h2{font-size:18px!important}.quick-actions{display:none!important}.study-grid{grid-column:1;grid-row:3;display:block!important;min-width:0}.study-aside{display:none!important}.reflection-card{grid-column:2;grid-row:3;margin:0!important;align-self:start}.reflection-calendar{display:none!important}.study-focus{--size:176px!important}.study-focus .focus-head{padding:8px 16px 4px!important}.study-focus .focus-presets button{min-height:32px!important;font-size:13px!important}.study-focus .pomo-scene{padding-block:4px!important}.study-focus .pomo-controls{padding:2px 0 4px!important}.study-focus .pomo-controls .btn{height:40px!important}.study-focus .pomo-caption{min-height:38px!important;padding:0 0 4px!important}.study-focus .goal-picker,.study-focus .pomo-summary{display:none!important}.activity-heatmap{grid-column:1/-1;grid-row:4;margin:0!important;padding:8px var(--inset)!important;gap:8px!important}.activity-heatmap .hm-total-number{font-size:38px!important}.activity-heatmap .hm-head{gap:6px 18px!important}.activity-heatmap .hm-scroll{padding-bottom:2px!important}'
const VIBE_CSS = '.vibe-main{padding:12px clamp(14px,2vw,32px) 18px!important}.vibe-main .vibe-prose{font-size:15px!important;line-height:1.65!important}.vibe-qa{margin-bottom:10px!important}.vibe-q{font-size:18px!important;margin-bottom:4px!important}.vibe-fig{margin:8px 0!important;padding:8px 10px!important}.vibe-fig figcaption{margin-bottom:4px!important}.vibe-st{row-gap:6px!important}.vibe-dw svg{max-height:220px!important;width:auto!important;margin-inline:auto!important}.vibe-st-bar button{min-height:30px!important}.vibe-cites{margin-top:4px!important}.vibe-starters{gap:6px!important}.vibe-compose{padding:4px 10px 6px!important}.vibe-compose .prompt-bar__field{gap:8px!important;padding:8px 10px 6px!important}'
const FLOW_CSS = '.flow-toolbar{padding:5px 12px!important}.flow-node{padding:0 8px!important}.flow-node-text{font-size:19px!important;font-weight:700!important;line-height:1.15!important}.flow-edge-label{font-size:15px!important;min-height:28px!important;padding:3px 10px!important;border-radius:10px!important;color:var(--text)!important;background:var(--surface-2)!important;font-weight:600!important}'
const TOKEN = { value: '' }, AUTH = () => ({ Authorization: 'Bearer ' + TOKEN.value })
// ---------- Synthetic model boundary (loopback only) ----------
const SLIDE_DECK = {
  subtitle: '从 Q、K、V 到多头注意力：Transformer 如何让每个位置直接看见全序列。',
  slides: [
    { id: 's1', title: '注意力机制：让每个位置看见全序列', layout: 'cover', visual_prompt: 'warm editorial prism and light rays', bullets: ['自注意力直接建模任意两个位置之间的关系', 'Transformer 完全移除循环与卷积结构', '训练可并行，长程依赖的路径更短'], speaker_note: '开场先抛出问题：为什么一句话里的第一个词和最后一个词可以直接互相影响？' },
    { id: 's2', title: '缩放点积注意力', layout: 'text_image', visual_prompt: 'query key value matrix diagram, warm paper', bullets: ['Q 查询、K 键、V 值来自同一输入的线性投影', '先用 Q·Kᵀ 给每对位置打分', '除以 √d_k 后做 softmax，再对 V 加权求和'], speaker_note: '强调缩放因子是为了避免点积随维度增大而进入 softmax 饱和区。' },
    { id: 's3', title: '一次注意力的四步计算', layout: 'process', visual_prompt: 'four step editorial flow', bullets: ['线性投影得到 Q、K、V', 'Q·Kᵀ 缩放打分', 'softmax 归一化为权重', '权重矩阵与 V 相乘得到输出'], speaker_note: '沿着图从左到右讲一遍，每一步停一下确认形状。' },
    { id: 's4', title: '多头注意力：并行看不同的关系', layout: 'comparison', visual_prompt: 'eight parallel heads editorial comparison', bullets: ['h = 8 个头在不同子空间计算注意力', '每个头维度 d_k = 64，总计算量与单头相当', '拼接后做输出投影，融合多种关系'], speaker_note: '可以类比为八个读者同时阅读同一段文字，各自关注不同的线索。' },
    { id: 's5', title: '残差、LayerNorm 与位置编码', layout: 'summary', visual_prompt: 'residual stream and sine wave, warm minimal', bullets: ['子层输出与输入相加：x + Sublayer(x)', 'LayerNorm 稳定训练，FFN 逐位置做非线性变换', '正弦位置编码为无序的自注意力注入顺序信息'], speaker_note: '收束到架构图：一个 Encoder 层 = 多头注意力 + FFN，各自带残差与 LayerNorm。' },
  ],
}
const leaf = (id, label, note) => ({ id, label, note, children: [] })
const branch = (id, label, note, children) => ({ id, label, note, children })
const MIND_MAP = { root: branch('root', '自注意力机制', '让序列中的每个位置直接读取全序列：Q·Kᵀ 打分、softmax 归一化、对 V 加权求和。', [
  branch('input', '输入表示', '词嵌入与位置编码相加，得到 d_model = 512 的向量序列。', [
    leaf('embed', '词嵌入', '把 token 映射为连续向量。'), leaf('pos', '位置编码', '正弦/余弦函数注入顺序信息。'), leaf('dim', '维度 512', '每个头 64 维，共 8 个头。')]),
  branch('core', '缩放点积注意力', 'Attention(Q, K, V) = softmax(QKᵀ / √d_k) V。', [
    leaf('qkv', 'Q / K / V 投影', '同一输入经过三个可学习矩阵。'), leaf('scale', '缩放 √d_k', '防止点积过大导致 softmax 饱和。'), leaf('softmax', 'softmax 加权 V', '每个输出是值的加权平均。')]),
  branch('multi', '多头注意力', '并行计算 h 个子空间，再拼接投影。', [
    leaf('heads', 'h = 8 个头', '每个头关注不同的关系模式。'), leaf('concat', '拼接 + 输出投影', 'W^O 融合各头信息。')]),
  branch('block', '残差与前馈', '每个子层都包在 Add & Norm 中。', [
    leaf('addnorm', 'Add & Norm', 'x + Sublayer(x) 后做 LayerNorm。'), leaf('ffn', '前馈网络 FFN', '512 → 2048 → 512，逐位置共享。')]),
  branch('train', '训练与推理', '并行训练与自回归解码的结合。', [
    leaf('warmup', '学习率预热', '先升后降的 Adam 学习率策略。'), leaf('smooth', '标签平滑', 'ε = 0.1 缓解过拟合。')]),
]) }
const VIBE_STEPS = [
  { say: '输入序列先变成词向量，再加上位置编码。' }, { say: '线性投影得到 Q、K、V，Q·Kᵀ 给每对位置打分。' },
  { say: '除以 √d_k 后做 softmax，再对 V 加权求和得到输出。' },
]
const VIBE_SVG = `<svg viewBox="0 0 720 308">
<text x="360" y="24" font-size="16" font-weight="700" text-anchor="middle" fill="var(--ink)">缩放点积注意力 · 一次计算的全过程</text>
<rect x="18" y="64" width="142" height="52" rx="12" fill="var(--sheet)" stroke="var(--rule)" stroke-width="1.5"/><text x="89" y="87" font-size="15" text-anchor="middle" fill="var(--ink)">输入嵌入 X</text><text x="89" y="105" font-size="12" text-anchor="middle" fill="var(--ink-3)">序列长度 n × 512</text>
<rect x="18" y="138" width="142" height="42" rx="12" fill="var(--accent-soft)"/><text x="89" y="164" font-size="14" text-anchor="middle" fill="var(--ink)">位置编码相加</text>
<path d="M89 116v20M83 130l6 6 6-6" fill="none" stroke="var(--ink-2)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
<rect x="202" y="52" width="118" height="38" rx="10" fill="var(--sheet)" stroke="var(--rule)" stroke-width="1.5"/><text x="261" y="76" font-size="15" text-anchor="middle" fill="var(--ink)">Q 查询</text>
<rect x="202" y="106" width="118" height="38" rx="10" fill="var(--sheet)" stroke="var(--rule)" stroke-width="1.5"/><text x="261" y="130" font-size="15" text-anchor="middle" fill="var(--ink)">K 键</text>
<rect x="202" y="160" width="118" height="38" rx="10" fill="var(--accent-soft)"/><text x="261" y="184" font-size="15" text-anchor="middle" fill="var(--ink)">V 值</text>
<path d="M160 90h14l10 -20M160 90h24M160 90h14l10 26" fill="none" stroke="var(--ink-2)" stroke-width="2" stroke-linecap="round"/>
<rect x="350" y="58" width="176" height="132" rx="16" fill="var(--sheet)" stroke="var(--accent)" stroke-width="2"/><text x="438" y="92" font-size="16" font-weight="700" text-anchor="middle" fill="var(--ink)">缩放点积注意力</text><text x="438" y="124" font-size="14" text-anchor="middle" fill="var(--ink-2)">Q·Kᵀ / √d_k</text><text x="438" y="150" font-size="14" text-anchor="middle" fill="var(--ink-2)">→ softmax 权重</text><text x="438" y="174" font-size="13" text-anchor="middle" fill="var(--accent)">再与 V 加权求和</text>
<path d="M320 90c14 0 14 22 30 22M320 124h30M320 160c14 0 14 -22 30 -22" fill="none" stroke="var(--ink-2)" stroke-width="2"/>
<path d="M526 124h44M562 116l10 8 -10 8" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
<rect x="572" y="92" width="132" height="64" rx="12" fill="var(--accent-soft)" stroke="var(--accent)" stroke-width="1.5"/><text x="638" y="119" font-size="15" font-weight="700" text-anchor="middle" fill="var(--ink)">上下文输出 Z</text><text x="638" y="140" font-size="12" text-anchor="middle" fill="var(--ink-2)">每个位置看见全序列</text>
<rect x="202" y="232" width="318" height="52" rx="12" fill="var(--sheet)" stroke="var(--rule)" stroke-width="1.2"/><text x="361" y="253" font-size="13" text-anchor="middle" fill="var(--ink-2)">权重矩阵每一行经 softmax 归一化，和为 1</text><text x="361" y="272" font-size="13" text-anchor="middle" fill="var(--ink-3)">高权重表示当前位置主要读取哪个位置的信息</text>
<path d="M438 190v34M432 218l6 6 6 -6" fill="none" stroke="var(--ink-3)" stroke-width="1.8" stroke-linecap="round"/>
</svg>`
const VIBE_BLOCKS = [
  { t: 'text', md: '自注意力的输出按三步得到：先线性投影出 **Q、K、V**，再用 $QK^{\\top}/\\sqrt{d_k}$ 打分并做 softmax，最后对 **V** 加权求和。[1]' },
  { t: 'view', kind: 'steps', title: '缩放点积注意力的三步计算', alt: '输入嵌入经过 Q、K、V 投影与 softmax 加权求和得到上下文输出。', steps: VIBE_STEPS, svg: VIBE_SVG },
  { t: 'text', md: '缩放因子 $\\sqrt{d_k}$ 让点积的方差保持稳定；多个头并行计算不同子空间的关系，再拼接投影回 $d_{model}$。[2]' },
  { t: 'meta', title: '自注意力如何计算', scope: '从 Q、K、V 到加权求和，看懂缩放点积注意力的一步计算。', starters: ['为什么要除以 √d_k？', '多头注意力比单头强在哪？', '位置编码是怎么加进去的？'] },
]

function peer(path, body, res, calls) {
  const json = (data) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
  const messages = body?.messages ?? []
  const system = String(messages[0]?.content ?? '')
  const last = String(messages.at(-1)?.content ?? '')
  if (body?.response_format?.type === 'json_object' || /JSON Schema/.test(last) || /JSON Schema/.test(system)) {
    const content = /SlideOutline/.test(last + system) ? SLIDE_DECK : MIND_MAP
    return json({ choices: [{ message: { content: JSON.stringify(content) } }] })
  }
  if (!body?.stream) {
    return json({ choices: [{ message: { content: '自注意力让每个位置直接读取全序列信息。[1]' } }] })
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  for (const block of VIBE_BLOCKS) {
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: JSON.stringify(block) + '\n' } }] }) + '\n\n')
  }
  res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n')
  res.write('data: [DONE]\n\n')
  res.end()
}

const PDF_SCRIPT = String.raw`
import json, sys
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, NameObject, DictionaryObject
out, meta = sys.argv[1], sys.argv[2]
writer = PdfWriter()
def font(base):
    return writer._add_object(DictionaryObject({NameObject('/Type'): NameObject('/Font'),
        NameObject('/Subtype'): NameObject('/Type1'), NameObject('/BaseFont'): NameObject('/' + base)}))
fonts = DictionaryObject({NameObject('/F1'): font('Helvetica'), NameObject('/F2'): font('Helvetica-Bold')})
def add(lines):
    page = writer.add_blank_page(width=612, height=792)
    page[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'): fonts})
    ops, texts = ['0.988 0.984 0.972 rg 0 0 612 792 re f'], []
    for text, size, x, y, bold, color in lines:
        esc = text.replace('\\', '\\\\').replace('(', '\\(').replace(')', '\\)')
        ops += [f'{color} rg', 'BT /%s %d Tf %d %d Td (%s) Tj ET' % ('F2' if bold else 'F1', size, x, y, esc)]
        texts.append(text)
    stream = DecodedStreamObject(); stream.set_data('\n'.join(ops).encode('latin-1'))
    page[NameObject('/Contents')] = writer._add_object(stream)
    return '\n'.join(texts)
ink, soft, accent = '0.15 0.13 0.11', '0.35 0.31 0.27', '0.75 0.35 0.22'
p1 = add([('Attention Is All We Need', 24, 56, 706, True, ink), ('Synthetic Teaching Handout  |  Transformer Reading Group', 10.5, 56, 684, False, soft),
    ('1. Introduction', 14, 56, 640, True, accent), ('Recurrent networks process a sequence one step at a time.', 12, 56, 606, False, ink),
    ('Self-attention instead compares every position with every other position', 12, 56, 584, False, ink),
    ('in parallel, so long-range dependencies need fewer hops.', 12, 56, 562, False, ink),
    ('A Transformer block stacks multi-head attention with a feed-forward', 12, 56, 540, False, ink),
    ('network, residual connections and layer normalization.', 12, 56, 518, False, ink), ('Each layer keeps the model width d_model = 512 throughout.', 12, 56, 492, False, soft)])
p2 = add([('2. Scaled Dot-Product Attention', 16, 56, 724, True, accent), ('Each token is projected into a query Q, a key K and a value V.', 12, 56, 688, False, ink),
    ('The dot product measures how much two positions relate to each other.', 12, 56, 666, False, ink),
    ('A softmax over the scaled scores gives a distribution for each row.', 12, 56, 644, False, ink),
    ('Attention(Q, K, V) = softmax(Q K^T / sqrt(d_k)) V', 18, 56, 588, True, ink),
    ('Dividing by sqrt(d_k) keeps the dot products from growing with width.', 12, 56, 546, False, ink),
    ('The weights multiply V, so each output is a weighted sum of values.', 12, 56, 524, False, ink),
    ('Rows of the attention matrix sum to one after normalization.', 12, 56, 502, False, soft), ('Figure 2. Scaled dot-product attention pipeline.', 10.5, 56, 470, False, soft)])
p3 = add([('3. Multi-Head Attention and Positional Encoding', 16, 56, 724, True, accent), ('Instead of one attention function, run h = 8 heads in parallel.', 12, 56, 688, False, ink),
    ('Each head uses d_k = d_v = d_model / h = 64 dimensions.', 12, 56, 666, False, ink), ('Concatenate the heads and apply the output projection W^O.', 12, 56, 644, False, ink),
    ('Because self-attention is order invariant, add sinusoidal encodings.', 12, 56, 622, False, ink), ('Residual connections and layer normalization stabilize deep stacks.', 12, 56, 600, False, ink),
    ('The feed-forward network applies two linear layers per position.', 12, 56, 578, False, ink), ('Dropout 0.1 and label smoothing 0.1 regularize training.', 12, 56, 556, False, soft)])
writer.write(out)
json.dump([{'page': 1, 'text': p1}, {'page': 2, 'text': p2}, {'page': 3, 'text': p3}], open(meta, 'w'), ensure_ascii=False)
`
function sendJson(res, status, data, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', ...extra })
  res.end(JSON.stringify(data))
}
async function compress(src, dst, maxWidth = 0) {
  const args = [src, dst, String(maxWidth)]
  const script = String.raw`
import os, sys
from PIL import Image, ImageStat
src, dst, max_w = sys.argv[1], sys.argv[2], int(sys.argv[3])
img = Image.open(src).convert('RGB')
if max_w and img.width > max_w:
    img = img.resize((max_w, round(img.height * max_w / img.width)), Image.LANCZOS)
assert ImageStat.Stat(img.convert('L')).stddev[0] > 6, 'blank screenshot'
for width, colors in ((img.width, 256), (img.width, 192), (img.width, 128), (min(img.width, 2400), 256), (min(img.width, 2000), 256), (min(img.width, 1800), 256)):
    size = img if width == img.width else img.resize((width, round(img.height * width / img.width)), Image.LANCZOS)
    if width == min(img.width, 1800) and size.width > 1800:
        continue
    q = size.quantize(colors=colors, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    q.save(dst, optimize=True)
    if os.path.getsize(dst) <= 650_000:
        break
n = os.path.getsize(dst)
assert 30_000 <= n <= 700_000, f'{dst} unexpected size: {n}'
assert width >= 1680 and size.height >= 900, f'{dst} too small: {size.width}x{size.height}'
print(width, size.height, n)
`
  const out = execFileSync(PY, ['-c', script, ...args], { encoding: 'utf8' }).trim().split(' ')
  return { width: Number(out[0]), height: Number(out[1]), bytes: Number(out[2]) }
}
function track(page, errors) {
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
  return page
}
async function capture(page, name, { fullPage = false, maxWidth = 0, theme = 'light' } = {}) {
  await page.evaluate(() => document.fonts.ready)
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 4500 }).catch(() => {})
  await page.mouse.move(2, 2)
  await wait(180)
  const [text, html] = await page.evaluate(() => [document.body.innerText, document.documentElement.outerHTML])
  const banned = ['Lumina' + ' Study', 'konkon' + '-' + 'pi', '1380013' + '8000', '.mp4', 'attention-light', 'attention-dark', '<video', '<audio']
  for (const bad of banned.slice(0, 4)) assert.ok(!text.includes(bad), `${name}: visible text leaked ${bad}`)
  for (const bad of banned.slice(4)) assert.ok(!html.includes(bad), `${name}: DOM leaked ${bad}`)
  const raw = join(WORK, name + '.png')
  await page.screenshot({ path: raw, type: 'png', fullPage, animations: 'disabled', caret: 'hide' })
  const info = await compress(raw, join(OUT, name), maxWidth)
  console.log(`ASSET ${name} ${info.width}x${info.height} ${info.bytes}B theme=${theme}`)
  return info
}
function contextFor(browser, token, theme, extra = {}, raw = {}) {
  return browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: 'zh-CN',
    colorScheme: theme, reducedMotion: 'reduce' }).then(async (context) => {
    await context.addInitScript(({ token, theme, stored, raws }) => {
      if (token) {
        localStorage.setItem('lumina_bearer_token', token)
        if (raws.marker) {
          localStorage.setItem('lumina.auth.session', raws.marker)
          localStorage.setItem('lumina.auth.baseUrl', raws.authBase)
        }
      }
      localStorage.setItem('lumina.theme', theme)
      for (const [key, value] of Object.entries(stored || {})) localStorage.setItem(key, JSON.stringify(value))
    }, { token, theme, stored: extra, raws: raw })
    return context
  })
}
const authRaw = () => ({ marker: JSON.stringify({ user: AUTH_USER, server: authBase, devOtp: false }), authBase })
const AUTH_USER = { user_id: 'unified', email: null, phone: null, display_name: '知远', plan: 'pro', plan_until: null }
let authStub = null
let authBase = ''
try {
  await mkdir(OUT, { recursive: true })
  authStub = createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }); return res.end() }
    if (req.url === '/auth/config') return sendJson(res, 200, { auth_required: true, channels: ['email', 'phone'], dev_otp: false, smtp_configured: true, sms_configured: false, password_login_enabled: true, otp_login_enabled: true, allow_self_register: true, test_accounts: [] })
    if (req.url === '/auth/me' && req.headers.authorization) return sendJson(res, 200, { user: AUTH_USER })
    sendJson(res, 404, { detail: 'not_found' })
  })
  await new Promise((resolve) => authStub.listen(0, '127.0.0.1', resolve))
  authBase = 'http://127.0.0.1:' + authStub.address().port
  await withServer(async (host) => {
    const { browser, base, token, api, read, issue } = host
    TOKEN.value = token
    const post = (path, data) => api(path, data, 'POST', 'unified')
    const patch = (path, data) => api(path, data, 'PATCH', 'unified')
    const get = async (path) => { const res = await fetch(base + path, { headers: AUTH() }); assert.ok(res.ok, path + ' ' + res.status); return res.json() }
    const py = (script, ...args) => execFileSync(PY, ['-c', script, join(host.dir, 'empty.sqlite'), ...args], { cwd: root, encoding: 'utf8' })

    // 1. Paper suite enabled; upgrade the synthetic account once it exists.
    await patch('/v3/settings/learning-profile', { learning_stage: 'grad_research', paper_suite_enabled: true })
    py(`import sys
from datetime import timedelta
from lumina import db
conn = db.connect(sys.argv[1])
with db.tx(conn, 'unified'):
    conn.execute('UPDATE users SET plan=?, plan_until=? WHERE id=?', ('pro_month', db.fmt(db.now() + timedelta(days=30)), 'unified'))
conn.close()`)

    // 2. Synthetic PDF with matching text index.
    const pdfPath = join(WORK, 'attention-handout.pdf'), metaPath = join(WORK, 'pages.json')
    execFileSync(PY, ['-c', PDF_SCRIPT, pdfPath, metaPath], { cwd: root })
    const form = new FormData()
    form.append('kind', 'pdf'); form.append('title', 'Attention Is All You Need · 讲义.pdf')
    form.append('pages', readFileSync(metaPath, 'utf8'))
    form.append('file', new Blob([readFileSync(pdfPath)], { type: 'application/pdf' }), 'attention-handout.pdf')
    const upRes = await fetch(base + '/v3/sources', { method: 'POST', headers: AUTH(), body: form })
    assert.ok(upRes.ok, 'upload pdf ' + upRes.status)
    const pdf = await upRes.json()
    const pdfId = pdf.source_id
    const units = (await get(`/v3/sources/${pdfId}/units?limit=100`)).items
    const detail = await get('/v3/sources/' + pdfId)

    // 3. Notes: main deep-reading note, flow note, shared concept stubs, paper notes.
    const mainNote = await post('/v3/documents', { kind: 'note', title: '注意力机制 · 论文精读笔记',
      markdown: '# 注意力机制 · 论文精读笔记\n\n自注意力让每个位置直接读取全序列。\n' })
    const flowDoc = {
      version: 1, direction: 'TB', title: 'Transformer 前向流程',
      nodes: [
        { id: 'n1', type: 'start_end', label: '输入序列', pos: { x: 40, y: 0 } },
        { id: 'n2', type: 'process', label: '词嵌入+位置', pos: { x: 25, y: 84 } },
        { id: 'n3', type: 'process', label: '多头自注意力', pos: { x: 25, y: 176 } },
        { id: 'n4', type: 'process', label: '残差&归一化', pos: { x: 25, y: 268 } },
        { id: 'n5', type: 'process', label: '前馈网络 FFN', pos: { x: 25, y: 360 } },
        { id: 'n6', type: 'process', label: '残差&归一化', pos: { x: 25, y: 452 } },
        { id: 'n7', type: 'start_end', label: '上下文表示', pos: { x: 40, y: 544 } },
      ],
      edges: [
        { id: 'e1', from: 'n1', to: 'n2', label: '词元序列' }, { id: 'e2', from: 'n2', to: 'n3', label: 'Q / K / V' },
        { id: 'e3', from: 'n3', to: 'n4', label: '8 个头拼接' }, { id: 'e4', from: 'n4', to: 'n5', label: '残差相加' },
        { id: 'e5', from: 'n5', to: 'n6', label: '逐位置变换' }, { id: 'e6', from: 'n6', to: 'n7', label: '残差相加' },
      ],
    }
    const flowNote = await post('/v3/documents', { kind: 'note', title: 'Transformer 前向流程图',
      markdown: ['# Transformer 前向流程图', '', '把编码器一层的前向计算画成流程图，方便对照论文图 1。', '',
        '```attention-flow', JSON.stringify(flowDoc, null, 2), '```', ''].join('\n') })
    const linkA = await post('/v3/documents', { kind: 'note', title: '多头注意力', markdown: '# 多头注意力\n\n把 8 个头的结果拼接后做输出投影。\n' })
    const linkB = await post('/v3/documents', { kind: 'note', title: '位置编码', markdown: '# 位置编码\n\n正弦与余弦位置编码为自注意力注入顺序信息。\n' })

    // Paper folder + 3 synthetic paper notes (frontmatter + verified citations).
    const folder = await post('/v3/documents', { kind: 'folder', title: '论文证据 · Transformer 专题' })
    const pages = [1, 2, 3]
    const annByPage = {}
    const rects = { 1: [0.09, 0.225, 0.72, 0.035], 2: [0.09, 0.305, 0.66, 0.035], 3: [0.09, 0.122, 0.68, 0.035] }
    for (const pageNo of pages) {
      const unit = units.find((u) => u.locator?.page === pageNo)
      const quote = Array.from(unit.body).slice(0, 60).join('')
      const ann = await post('/v3/annotations', { source_id: pdfId, node_id: unit.node_id, quote,
        comment: `第 ${pageNo} 页证据`, intent: 'highlight', client_id: 'readme-ann-p' + pageNo,
        anchor: { type: 'pdf', page: pageNo, from: 0, to: quote.length, rects: [rects[pageNo]], v: 1, snapshot_hash: detail.snapshot_hash } })
      annByPage[pageNo] = ann
    }
    py(`import sqlite3, sys
conn = sqlite3.connect(sys.argv[1], timeout=15)
for page, old in zip((1, 2, 3), sys.argv[2:5]):
    conn.execute('UPDATE annotations SET id=? WHERE id=? AND user_id=?', ('p%d' % page, old, 'unified'))
conn.commit(); conn.close()`, annByPage[1].id, annByPage[2].id, annByPage[3].id)
    annByPage[1] = { id: 'p1' }; annByPage[2] = { id: 'p2' }; annByPage[3] = { id: 'p3' }
    const paperDefs = [
      { title: 'Attention Is All We Need · 三遍研读', pass: 2,
        q: '自注意力能否替代循环结构，在长序列上并行建模依赖？',
        m: '缩放点积注意力 softmax(QK^T/sqrt(d_k))V，多头并行，残差加 LayerNorm。',
        f: 'WMT14 英德 BLEU 28.4，训练成本显著低于循环网络。',
        l: '自注意力对序列长度是平方复杂度，长文本仍需分块或稀疏化。',
        s: 'Attention Is All We Need (2017)' },
      { title: 'BERT · 预训练与微调 · 三遍研读', pass: 2,
        q: '双向 Transformer 预训练能否迁移到多类下游理解任务？',
        m: '掩码语言模型 + 下一句预测，12 层双向编码器微调。',
        f: 'GLUE 平均分提升 7.7，11 项任务刷新最好成绩。',
        l: '预训练成本高，掩码假设在生成式任务上并不自然。',
        s: 'BERT (2019)' },
      { title: 'ViT · 一张图胜过千言万语 · 三遍研读', pass: 1,
        q: '纯 Transformer 在大规模图像分类上能否超过卷积网络？',
        m: '把图像切成 16×16 图块序列，线性投影后送入编码器。',
        f: '大规模预训练后，ViT-H/14 在 ImageNet 达到 88.55%。',
        l: '中小数据规模上弱于卷积归纳偏置，需要强数据增强。',
        s: 'ViT (2021)' },
    ]
    const annToken = (id) => `lumina://annotation/${id}`
    const paperDocs = []
    for (const [index, def] of paperDefs.entries()) {
      const cite = annToken(annByPage[index === 0 ? 2 : index === 1 ? 1 : 3].id)
      const extraRef = index === 2 ? ' lumina://annotation/ann_missing_readme' : ''
      const markdown = ['---', `read_pass: ${def.pass}`, `question: ${def.q} ${cite}${extraRef}`,
        `method: ${def.m} ${cite}`, `finding: ${def.f} ${cite}`, `limitation: ${def.l}`, `source: ${def.s}`, '---', '',
        `# ${def.title}`, '', '## 第一遍 快速分诊', '', '先读标题、摘要与图表，判断这篇论文是否值得精读。', '',
        '## 第二遍 方法与证据批判', '', '对照图表检查假设、基线与消融实验，至少写一条反例或局限。', ''].join('\n')
      paperDocs.push(await post('/v3/documents', { kind: 'note', title: def.title, parent_id: folder.id, markdown }))
    }

    // 4. Today data: heatmap history, reflection, focus and records.
    const activity = await get('/v3/study/activity')
    const today = activity.today, tz = activity.tz
    py(`import json, sqlite3, sys
from datetime import date, timedelta
db, today_s, tz = sys.argv[1], sys.argv[2], sys.argv[3]
today = date.fromisoformat(today_s); ts = lambda d, h=10: f'{d.isoformat()}T{h:02d}:00:00.000000Z'
conn = sqlite3.connect(db, timeout=15); rows = []
conf = {0: ('steady', '今天把自注意力的来龙去脉讲顺了，明天继续推导多头拼接。'), 1: ('great', '把 Q、K、V 和 √d_k 的直觉讲清楚了，复述很顺。'),
  2: ('steady', '整理完缩放点积公式，明天再做一遍矩阵推导。'), 4: ('calm', '读完多头注意力这一节，节奏刚好。'),
  6: ('tired', '长文有点吃力，先记下没看懂的残差连接。'), 9: ('steady', '回看位置编码，正弦函数其实很好记。'),
  13: ('great', '第一次把三遍研读模板完整填完。'), 19: ('calm', '复习了二十张卡片，记忆留存很稳。'),
  27: ('steady', '把作业里的注意力权重画成了热力图。'), 38: ('tired', '晚上状态一般，只做了轻量回顾。')}
for step in range((today - date(today.year, 1, 1)).days + 1):
    d = date(today.year, 1, 1) + timedelta(days=step); off = (today - d).days
    if off == 0:
        items = [{'kind': 'record', 'text': '用三句话复述了缩放点积注意力，并补上 √d_k 的直觉。', 'at': f'{today}T01:30:00.000000Z'},
                 {'kind': 'record', 'text': '整理三遍研读模板第二遍：方法与证据对照。', 'at': f'{today}T03:20:00.000000Z'},
                 {'kind': 'reflection', 'state': conf[0][0], 'text': conf[0][1], 'updated_at': f'{today}T08:00:00.000000Z'}]
        rows.append(('unified', d.isoformat(), tz, 'gentle', json.dumps(items, ensure_ascii=False), 3180, ts(today, 12), 3)); continue
    h = (d.toordinal() * 2654435761) % 100
    if off >= 5 and off not in conf and h >= 52: continue
    level = 1 + (h * 7 + d.day) % 4; focus = 900 * max(1, level - 1) + (420 if level % 2 else 0)
    items = [{'kind': 'record', 'text': '完成当天阅读与卡片复习。', 'at': ts(d, 8)} for _ in range(max(0, level - 1))]
    if off in conf: items.append({'kind': 'reflection', 'state': conf[off][0], 'text': conf[off][1], 'updated_at': ts(d, 20)})
    mode = 'free' if level == 1 else 'gentle'
    rows.append(('unified', d.isoformat(), tz, mode, json.dumps(items, ensure_ascii=False), 0 if mode == 'free' else focus,
                 None if mode == 'free' else ts(d, 21), 1))
conn.execute('DELETE FROM study_days WHERE user_id=?', ('unified',))
conn.executemany('INSERT INTO study_days(user_id,local_day,tz,mode,items_json,focus_sec,checked_at,rev) VALUES (?,?,?,?,?,?,?,?)', rows)
conn.commit(); conn.close()`, today, tz)

    // 5. Studio works generated by the real backend + loopback peer.
    const makeWork = async (kind, options, title) => {
      const created = await post('/v3/studio/jobs', { studio_kind: kind, mode: 'generate', source_refs: ['doc:' + mainNote.id], title, options })
      for (let i = 0; i < 160; i++) {
        const work = await get('/v3/studio/works/' + created.id)
        if (work.status === 'ready') return work
        if (work.status === 'failed') throw new Error(`${kind} failed: ${work.error}`)
        await wait(120)
      }
      throw new Error(kind + ' generation timeout')
    }
    const mindmap = await makeWork('mindmap', { language: 'zh-CN' }, 'Transformer 架构 · 思维导图')
    const slides = await makeWork('slides', { format: 'presentation', visual_mode: 'editorial', theme: 'warm_paper', page_count: 5, use_image_model: false, language: 'zh-CN' }, '自注意力机制 · 演示文稿')

    // 6. Vibe topic with rich SVG steps + library citations.
    const created = await post('/v3/vibe/topics', { question: '自注意力机制是怎么计算的？' })
    const topicId = created.topic.id
    const askRes = await fetch(base + '/v3/vibe/topics/' + topicId + '/ask', { method: 'POST',
      headers: { ...AUTH(), 'Content-Type': 'application/json' }, body: JSON.stringify({ question: '自注意力机制是怎么计算的？', effort: 1, scope: 'all' }) })
    assert.ok(askRes.ok, 'vibe ask ' + askRes.status)
    await askRes.text()

    const baseMain = await get('/v3/documents/' + mainNote.id)
    await patch('/v3/documents/' + mainNote.id, { base_rev: baseMain.rev, markdown: [
      '> **一句话主线**：自注意力让每个位置直接读取全序列，用 Q·Kᵀ 打分并对 V 加权求和。', '',
      '## 缩放点积注意力', '', '$\\mathrm{Attention}(Q,K,V)=\\mathrm{softmax}(QK^{\\top}/\\sqrt{d_k})V$', '',
      '关联笔记：[[Transformer 前向流程图]]、[[多头注意力]]、[[位置编码]]。', ''].join('\n') })

    // ---------- Shot 01: Today (light + dark, full page fits a tall viewport) ----------
    for (const theme of ['light', 'dark']) {
      const ctx = await contextFor(browser, token, theme, {}, authRaw())
      const page = await ctx.newPage()
      page.setDefaultTimeout(20000)
      const errors = []
      track(page, errors)
      await page.goto(base + '/#/today', { waitUntil: 'networkidle' })
      await page.locator('[data-today-hero]').waitFor()
      await page.locator('.activity-heatmap[data-ready="true"]').waitFor()
      await page.locator('[data-reflection-card]').waitFor()
      await page.waitForFunction(() => document.querySelector('[data-testid="heatmap-total"]')?.textContent !== '—')
      await page.waitForFunction(() => document.querySelector('[data-reflection-text]')?.value?.length > 10)
      await page.waitForLoadState('networkidle')
      await wait(400)
      await page.addStyleTag({ content: TODAY_CSS })
      await wait(500)
      const boxes = await page.evaluate(() => ['.rail', '[data-today-hero]', '.study-focus', '[data-reflection-card]', '.activity-heatmap'].map((sel) => { const r = document.querySelector(sel)?.getBoundingClientRect(); return r ? [r.top, r.bottom] : null }))
      assert.ok(boxes.every((b) => b && b[0] >= 0 && b[1] <= 900.5), 'today sections must fit 1440x900: ' + JSON.stringify(boxes))
      const todayInfo = await capture(page, `01-today-${theme}.png`, { theme })
      assert.deepEqual([todayInfo.width, todayInfo.height], [2880, 1800])
      assert.deepEqual(errors, [], `today ${theme} errors: ${errors.join(' | ')}`)
      await ctx.close()
    }

    // ---------- Shot 02: PDF box-select citation + rich Markdown note ----------
    {
      const ctx = await contextFor(browser, token, 'light', { 'lumina.ws.lib': true, 'lumina.ws.ctx': false }, authRaw())
      const page = await ctx.newPage()
      page.setDefaultTimeout(25000)
      const errors = []
      track(page, errors)
      await page.goto(base + '/#/learn?doc=' + mainNote.id + '&source=' + pdfId, { waitUntil: 'networkidle' })
      await page.locator('.cm-content').waitFor()
      await page.locator('[data-page="1"][aria-busy=false]').waitFor()
      await page.locator('.page-number').fill('2')
      await page.locator('.page-number').press('Enter')
      await page.locator('[data-page="2"][aria-busy=false]').waitFor()
      const formula = page.locator('[data-page="2"] .textLayer span').filter({ hasText: 'Attention(Q' }).first()
      await formula.waitFor()
      await page.getByRole('button', { name: '框选公式/图表' }).click()
      const box = await formula.boundingBox()
      await page.mouse.move(box.x - 8, box.y - 7)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width + 8, box.y + box.height + 7, { steps: 8 })
      await page.mouse.up()
      await page.locator('img[alt="仅本地裁图预览"]').waitFor()
      await page.getByRole('button', { name: '确认并插入当前笔记' }).click()
      let ann, saved
      for (let i = 0; i < 80 && !(ann && saved); i += 1) {
        const list = await get('/v3/annotations?source_id=' + pdfId)
        ann = list.items.find((a) => a.anchor?.type === 'pdf' && a.anchor?.page === 2 && a.image_url)
        const doc = await get('/v3/documents/' + mainNote.id)
        if (ann && doc.markdown.includes(ann.id)) saved = doc
        else await wait(150)
      }
      assert.ok(ann && saved, 'box-selected annotation + autosave missing')
      await page.close()
      const finalMd = [
        '> **一句话主线**：自注意力让序列中的每个位置直接读取全序列，用 **Q·Kᵀ** 打分、softmax 归一化，再对 **V** 加权求和。', '',
        '## 缩放点积注意力', '',
        '缩放因子 $\\frac{1}{\\sqrt{d_k}}$ 防止高维点积把 softmax 推入饱和区：', '',
        '$$', '\\mathrm{Attention}(Q,K,V)=\\mathrm{softmax}\\!\\left(\\frac{QK^{\\top}}{\\sqrt{d_k}}\\right)V', '$$', '',
        `![框选公式](lumina://annotation/${ann.id}/image)`, '',
        `> 公式出自讲义第 2 页，可点击回跳原文核对符号：[出处 · 第 2 页](lumina://annotation/${ann.id})`, '',
        '## 关联笔记与下一步', '',
        '- 继续阅读：[[Transformer 前向流程图]] 与 [[多头注意力]]', '- 相关概念：多头注意力把 $h=8$ 个子空间并行拼接后投影。', '- 待验证：[[位置编码]] 在更长序列上的外推表现。', ''
      ].join('\n')
      for (let i = 0; i < 10; i += 1) {
        const cur = await get('/v3/documents/' + mainNote.id)
        if (cur.markdown === finalMd) break
        const res = await fetch(base + '/v3/documents/' + mainNote.id, { method: 'PATCH',
          headers: { ...AUTH(), 'Content-Type': 'application/json' }, body: JSON.stringify({ base_rev: cur.rev, markdown: finalMd }) })
        if (!res.ok && res.status !== 409) assert.fail('patch note ' + res.status)
        await wait(250)
      }
      assert.equal((await get('/v3/documents/' + mainNote.id)).markdown, finalMd)
      const viewer = await ctx.newPage()
      viewer.setDefaultTimeout(25000)
      track(viewer, errors)
      await viewer.goto(base + '/#/learn?doc=' + mainNote.id + '&source=' + pdfId + '&annotation=' + ann.id, { waitUntil: 'networkidle' })
      await viewer.locator('.source-pane').waitFor()
      await viewer.locator('.note-scroll .katex').first().waitFor()
      await viewer.locator('[data-page="2"] .pdf-mark.is-target').waitFor()
      await viewer.locator('.citation-thumb img').waitFor()
      await viewer.waitForFunction(() => document.querySelector('.page-number')?.value === '2')
      await wait(400)
      await capture(viewer, '02-reader-pdf-citation-light.png')
      assert.deepEqual(errors, [], 'pdf shot errors: ' + errors.join(' | '))
      await ctx.close()
    }

    // ---------- Shot 03: dark attention-flow fullscreen editor ----------
    {
      const ctx = await contextFor(browser, token, 'dark', { 'lumina.ws.lib': true, 'lumina.ws.ctx': false }, authRaw())
      const page = await ctx.newPage()
      page.setDefaultTimeout(20000)
      const errors = []
      track(page, errors)
      await page.goto(base + '/#/learn?doc=' + flowNote.id, { waitUntil: 'networkidle' })
      await page.locator('.cm-content').waitFor()
      await page.locator('[data-flow-edit]').first().click()
      await page.locator('[data-testid="flow-editor"]').waitFor()
      await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor()
      await page.addStyleTag({ content: FLOW_CSS })
      await wait(600)
      await page.locator('[data-flow-export-svg]').waitFor()
      assert.equal(await page.locator('[data-flow-canvas] .react-flow__node').count(), 7)
      const flowZoom = await page.locator('.react-flow__viewport').evaluate((el) => new DOMMatrixReadOnly(getComputedStyle(el).transform).a)
      assert.ok(flowZoom >= 0.85, 'flow zoom too small: ' + flowZoom)
      const canvasBox = await page.locator('[data-flow-canvas]').boundingBox()
      await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2)
      const flowInfo = await capture(page, '03-notes-flowchart-dark.png', { theme: 'dark' })
      assert.deepEqual([flowInfo.width, flowInfo.height], [2880, 1800])
      assert.deepEqual(errors, [], 'flow shot errors: ' + errors.join(' | '))
      await ctx.close()
    }

    // ---------- Shot 04: Studio mindmap (collapsible) + 10-tool workbench ----------
    {
      const ctx = await contextFor(browser, token, 'light', { 'lumina.ws.lib': true, 'lumina.ws.ctx': false }, authRaw())
      const page = await ctx.newPage()
      page.setDefaultTimeout(20000)
      const errors = []
      track(page, errors)
      page.on('response', (r) => { if (r.status() >= 400) console.log('HTTP_ERR', r.status(), r.url()) })
      await page.goto(base + '/#/studio?doc=' + mainNote.id + '&artifact=' + mindmap.id, { waitUntil: 'networkidle' })
      await page.locator('.studio-sheet[data-kind="mindmap"][data-status="ready"]').waitFor()
      const map = page.locator('.collapsible-mindmap[data-mindmap="studio"]')
      await map.waitFor()
      await map.getByRole('button', { name: '全部展开' }).click()
      await page.waitForFunction(() => document.querySelectorAll('.collapsible-mindmap[data-mindmap="studio"] .cmm-node-wrap').length >= 18)
      await map.getByRole('button', { name: '适应画布' }).click()
      await wait(500)
      await capture(page, '04-studio-mindmap-light.png')
      assert.equal(slides.status, 'ready')
      assert.deepEqual(errors, [], 'studio shot errors: ' + errors.join(' | '))
      await ctx.close()
    }

    // ---------- Shot 05: v1.4.2 paper evidence comparison matrix ----------
    {
      const ctx = await contextFor(browser, token, 'light', { 'lumina.tree.unified': [folder.id] }, authRaw())
      const page = await ctx.newPage()
      page.setDefaultTimeout(20000)
      const errors = []
      track(page, errors)
      await page.goto(base + '/#/learn?doc=' + paperDocs[0].id, { waitUntil: 'networkidle' })
      await page.locator('.cm-content').waitFor()
      await page.locator(`[data-paper-matrix-open][data-paper-parent="${folder.id}"]`).click()
      const modal = page.getByTestId('paper-matrix-modal')
      await modal.waitFor()
      await page.locator('[data-paper-matrix-table]').waitFor()
      await page.locator('[data-paper-citation-jump]').first().waitFor()
      await wait(300)
      await capture(page, '05-paper-matrix-light.png')
      assert.deepEqual(errors, [], 'matrix shot errors: ' + errors.join(' | '))
      await ctx.close()
    }

    // ---------- Shot 06: dark #/index Vibe interactive diagram ----------
    {
      const ctx = await contextFor(browser, token, 'dark', {
        'attention_skin_v1:unified': { skinId: 'aurora-waves', overlay: 0.34, blur: 0 },
        'attention.settings.v1:unified': { skinScopes: { index: true, learn: false, graph: false, today: false, review: false } },
      }, authRaw())
      const page = await ctx.newPage()
      page.setDefaultTimeout(25000)
      const errors = []
      track(page, errors)
      await page.goto(base + '/#/index?topic=' + topicId, { waitUntil: 'networkidle' })
      await page.locator('.vibe-qa .vibe-st').waitFor()
      await page.locator('.vibe-cites').first().waitFor()
      await page.waitForFunction(() => document.querySelectorAll('.vibe-st svg').length > 0)
      await page.getByRole('button', { name: '下一步', exact: true }).click()
      await page.getByRole('button', { name: '下一步', exact: true }).click()
      await page.waitForFunction(() => document.querySelector('.vibe-st-dot.on[aria-label="第 3 步"]'))
      await page.addStyleTag({ content: VIBE_CSS })
      await page.evaluate(() => document.fonts.ready)
      await wait(600)
      const citeBox = await page.locator('.vibe-cites').first().boundingBox()
      assert.ok(citeBox && citeBox.y >= 0 && citeBox.y + citeBox.height <= 900, 'vibe citations must be inside the 16:10 frame')
      const vibeInfo = await capture(page, '06-vibe-diagram-dark.png', { theme: 'dark' })
      assert.deepEqual([vibeInfo.width, vibeInfo.height], [2880, 1800])
      assert.deepEqual(errors, [], 'vibe shot errors: ' + errors.join(' | '))
      await ctx.close()
    }

    // ---------- Shot 07: clean MIT auth gate with 01-Peak SVG hero ----------
    {
      const ctx = await contextFor(browser, null, 'light')
      const page = await ctx.newPage()
      page.setDefaultTimeout(20000)
      const errors = []
      track(page, errors)
      await page.addInitScript((value) => localStorage.setItem('lumina.auth.baseUrl', value), authBase)
      await page.goto(base + '/#/learn', { waitUntil: 'networkidle' })
      await page.locator('[data-auth-brand-visual] svg').waitFor()
      await page.locator('[data-auth-server-status]').filter({ hasText: '已连接服务器' }).waitFor()
      assert.equal(await page.locator('.auth-brand-panel video, .auth-brand-panel audio').count(), 0)
      assert.equal(await page.locator('[data-auth-brand-visual] .abv-prisms .abv-slat').count(), 5)
      await page.locator('#auth-identifier').fill('researcher@example.com')
      await page.evaluate(() => document.fonts.ready)
      await wait(400)
      await capture(page, '07-auth-brand-light.png')
      assert.equal((await page.locator('.auth-gate').innerText()).includes('13800138000'), false)
      assert.deepEqual(errors, [], 'auth shot errors: ' + errors.join(' | '))
      await ctx.close()
    }
  }, peer)
} finally {
  authStub?.close()
  await rm(WORK, { recursive: true, force: true })
}
console.log('README_ASSETS_OK')
