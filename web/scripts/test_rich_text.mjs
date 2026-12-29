// Node runs the same TypeScript modules as the editor. KaTeX stays unloaded unless a delimiter exists.
import assert from 'node:assert/strict'
import test from 'node:test'
import katex from 'katex'
import { renderMarkdown } from '../src/components/richBlocks.ts'
import { mountRich, normalizeMath, parseRich } from '../src/lib/richText.ts'

const limit = String.raw`\lim_{\Delta x \to 0} \frac{\Delta y}{\Delta x}`
const shape = segs => segs.map(seg => {
  if (seg.type === 'text' || seg.type === 'code') return [seg.type, seg.text]
  if (seg.type === 'math') return [seg.display ? 'display' : 'inline', seg.kind, seg.src]
  return [seg.type, shape(seg.children)]
})

test('inline, display, paren and bracket formulas keep their source', () => {
  assert.deepEqual(shape(parseRich(`导数本质是极限过程 $${limit}$。`)), [
    ['text', '导数本质是极限过程 '], ['inline', 'dollar', limit], ['text', '。'],
  ])
  assert.deepEqual(shape(parseRich(`$$${limit}$$`)), [['display', 'dollars', limit]])
  assert.deepEqual(shape(parseRich(`\\(${limit}\\)`)), [['inline', 'paren', limit]])
  assert.deepEqual(shape(parseRich(`\\[${limit}\\]`)), [['display', 'bracket', limit]])
  assert.deepEqual(shape(parseRich('作者称其为 **瞬时变化率**，也可记作 \\(f\'(x)\\)。')), [
    ['text', '作者称其为 '], ['bold', [['text', '瞬时变化率']]], ['text', '，也可记作 '],
    ['inline', 'paren', "f'(x)"], ['text', '。'],
  ])
  assert.deepEqual(shape(parseRich('见 `代码` 与 *斜体*')), [
    ['text', '见 '], ['code', '代码'], ['text', ' 与 '], ['italic', [['text', '斜体']]],
  ])
})

test('code hides formulas and emphasis, and a star inside a formula stays there', () => {
  assert.deepEqual(shape(parseRich('`$\\lim$ **不是加粗**`')), [['code', '$\\lim$ **不是加粗**']])
  assert.deepEqual(shape(parseRich('$a*b$')), [['inline', 'dollar', 'a*b']])
  assert.deepEqual(shape(parseRich('**见 $x$**')), [['bold', [['text', '见 '], ['inline', 'dollar', 'x']]]])
})

test('currency amounts are not formulas', () => {
  for (const sample of ['$10 到 $20', '$50 和 $100', '售价 $10。']) {
    assert.deepEqual(shape(parseRich(sample)), [['text', sample]])
  }
  assert.equal(normalizeMath('$10 到 $20'), '$10 到 $20')
})

test('saved callouts turn latex delimiters into markdown dollars without rewriting prose', () => {
  const prose = '**更通俗**：把两种选择并排看。'
  assert.equal(normalizeMath(prose), prose)
  assert.equal(normalizeMath(`行内 \\(f'(x)\\) 与\n\\[\n${limit}\n\\]`), `行内 $f'(x)$ 与\n$$${limit}$$`)
  assert.equal(normalizeMath('`\\(x\\)`'), '`\\(x\\)`')
  assert.equal(normalizeMath(`$${limit}$`), `$${limit}$`)
})

test('hostile markup stays text, and KaTeX trust rejects active content', () => {
  const hostile = '<img src=x onerror=alert(1)>'
  assert.deepEqual(shape(parseRich('正文 ' + hostile)), [['text', '正文 ' + hostile]])
  assert.deepEqual(shape(parseRich('$' + hostile + '$')), [['inline', 'dollar', hostile]])
  const host = installDom()
  mountRich(host, `正文 ${hostile} 与 $${limit}$ **加粗** \`代码\``)
  assert.equal(host.querySelectorAll('img').length, 0)
  assert.equal(host.querySelectorAll('script').length, 0)
  assert.match(host.textContent, /<img src=x onerror=alert\(1\)>/)
  assert.equal(host.querySelectorAll('strong')[0].textContent, '加粗')
  assert.equal(host.querySelectorAll('code')[0].textContent, '代码')
  assert.match(host.querySelectorAll('.rich-math')[0].textContent, /\\lim_/)
  const opts = { throwOnError: true, trust: false, strict: 'ignore', output: 'htmlAndMathml' }
  const live = html => /<\s*script\b|<\s*img\b|<\s*a\b|\son\w+\s*=|javascript\s*:/i
    .test(html.replace(/<annotation[\s\S]*?<\/annotation>/g, ''))
  for (const src of [hostile, String.raw`\htmlData{onclick=alert(1)}{x}`, String.raw`\href{javascript:alert(1)}{x}`]) {
    const html = katex.renderToString(src, opts)
    assert.equal(live(html), false)
  }
  assert.match(katex.renderToString(hostile, opts), /&lt;/)
})

test('block markers become structure and hostile markup stays text', () => {
  const sample = [
    '### 3. 矩阵乘法的意义',
    '',
    '正文 <img src=x onerror=alert(1)> 与 <script>alert(1)</script>',
    '',
    '* **易错点**：先看形状',
    '  * 矩阵乘法的本质是线性变换',
    '  * 第二层 $x$',
    '',
    '1. 第一步',
    '2) 第二步',
    '',
    '> 引用保持原文',
    '',
    '---',
    '',
    '```js',
    '### 不要当标题',
    '* 不要当列表',
    '---',
    '<script>alert(1)</script>',
    '```',
    '',
    '###### 小标题',
  ].join('\n')
  installDom()
  const view = renderMarkdown(sample, (tag, props, ...children) => {
    const el = document.createElement(tag)
    if (props?.className) el.className = props.className
    for (const child of children) if (child != null) el.append(typeof child === 'string' ? document.createTextNode(child) : child)
    return el
  }, line => {
    const span = document.createElement('span')
    mountRich(span, line)
    return span
  })
  assert.equal(view.querySelectorAll('h3')[0].textContent, '3. 矩阵乘法的意义')
  assert.doesNotMatch(view.querySelectorAll('h3')[0].textContent, /#/)
  assert.equal(view.querySelectorAll('h4')[0].textContent, '小标题')
  const lists = view.querySelectorAll('ul')
  assert.ok(lists.some(ul => ul.parent?.tagName === 'LI'))
  assert.equal(view.querySelectorAll('ol')[0].querySelectorAll('li').length, 2)
  assert.equal(view.querySelectorAll('blockquote').length, 1)
  assert.equal(view.querySelectorAll('hr')[0].className, 'rich-md-hr')
  const code = view.querySelectorAll('pre')[0].textContent
  assert.match(code, /### 不要当标题/)
  assert.match(code, /\n---\n/)
  assert.match(code, /<script>alert\(1\)<\/script>/)
  assert.equal(view.querySelectorAll('script').length, 0)
  assert.equal(view.querySelectorAll('img').length, 0)
  assert.match(view.textContent, /<img src=x onerror=alert\(1\)>/)
  assert.equal(view.querySelectorAll('strong')[0].textContent, '易错点')
})

function installDom() {
  class TextNode {
    constructor(value) { this.nodeValue = String(value); this.nodeType = 3; this.childNodes = []; this.isConnected = true }
    get textContent() { return this.nodeValue }
    set textContent(value) { this.nodeValue = String(value) }
    remove() { detach(this) }
  }
  class El {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.nodeType = 1
      this.className = ''
      this.childNodes = []
      this.isConnected = true
      this.title = ''
      this.dataset = {}
    }
    set textContent(value) { this.childNodes = []; if (value) this.append(new TextNode(value)) }
    get textContent() { return this.childNodes.map(node => node.textContent ?? '').join('') }
    set innerHTML(value) { throw new Error('innerHTML ' + value) }
    append(...nodes) { for (const node of nodes) { node.parent = this; node.isConnected = this.isConnected; this.childNodes.push(node) } }
    replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes) }
    get lastChild() { return this.childNodes.at(-1) ?? null }
    remove() { detach(this) }
    querySelectorAll(sel) {
      const out = []
      const walk = node => {
        if (node.nodeType === 1 && match(node, sel)) out.push(node)
        for (const child of node.childNodes) walk(child)
      }
      walk(this)
      return out
    }
  }
  const detach = node => {
    node.isConnected = false
    for (const child of node.childNodes ?? []) child.isConnected = false
    if (node.parent) node.parent.childNodes = node.parent.childNodes.filter(child => child !== node)
  }
  const match = (el, sel) => sel.startsWith('.') ? el.className.split(/\s+/).includes(sel.slice(1)) : el.tagName === sel.toUpperCase()
  globalThis.document = { createElement: tag => new El(tag), createTextNode: value => new TextNode(value) }
  return document.createElement('div')
}
