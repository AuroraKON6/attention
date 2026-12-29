// Block structure for model text. Callers must emit strings with text nodes, never innerHTML.

export type MdBlock =
  | { type: 'h'; level: 3 | 4; text: string }
  | { type: 'hr' }
  | { type: 'quote'; text: string }
  | { type: 'code'; text: string }
  | { type: 'ul' | 'ol'; items: { text: string; children: MdBlock[] }[] }
  | { type: 'p'; text: string }

export type MdHost = (
  tag: string,
  props: { key?: string; className?: string } | null,
  ...children: unknown[]
) => unknown

const HR = /^(?:-{3,}|\*{3,}|_{3,})\s*$/
const HEAD = /^(#{1,6})\s+(\S.*)$/

function measure(line: string) {
  const mark = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/.exec(line.replace(/\t/g, '  '))
  if (!mark) return null
  return { indent: mark[1].length, ordered: /\d/.test(mark[2]), text: mark[3] }
}

function kind(line: string) {
  if (!line.trim()) return 'blank'
  const trim = line.trim()
  if (trim.startsWith('```')) return 'fence'
  if (HR.test(trim)) return 'hr'
  if (HEAD.test(trim)) return 'h'
  if (measure(line)) return 'item'
  if (/^>\s?/.test(line.trimStart())) return 'quote'
  return 'text'
}

function parseList(lines: string[], start: number, minIndent: number) {
  const first = measure(lines[start] ?? '')
  if (!first || first.indent < minIndent) return null
  const base = first.indent
  const items: { text: string; children: MdBlock[] }[] = []
  let i = start
  while (i < lines.length) {
    if (!lines[i].trim()) {
      let j = i + 1
      while (j < lines.length && !lines[j].trim()) j++
      const peek = measure(lines[j] ?? '')
      if (peek && peek.indent >= base && peek.ordered === first.ordered) {
        i = j
        continue
      }
      break
    }
    const cur = measure(lines[i])
    if (!cur || cur.indent < base || (cur.indent === base && cur.ordered !== first.ordered)) break
    if (cur.indent > base) {
      const nested = items.length ? parseList(lines, i, base + 2) : null
      if (!nested || nested.next <= i) break
      items[items.length - 1].children.push(nested.block)
      i = nested.next
      continue
    }
    const text = [cur.text]
    i++
    while (i < lines.length && kind(lines[i]) === 'text' && (lines[i].replace(/\t/g, '  ').match(/^\s*/)?.[0].length ?? 0) > base) {
      text.push(lines[i].trim())
      i++
    }
    items.push({ text: text.join('\n'), children: [] })
  }
  if (!items.length) return null
  return { block: { type: first.ordered ? 'ol' : 'ul', items } as MdBlock, next: i }
}

export function parseBlocks(source: string): MdBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MdBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const sort = kind(line)
    if (sort === 'blank') { i++; continue }
    if (sort === 'fence') {
      const body: string[] = []
      i++
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) body.push(lines[i++])
      if (i < lines.length) i++
      blocks.push({ type: 'code', text: body.join('\n') })
      continue
    }
    if (sort === 'hr') { blocks.push({ type: 'hr' }); i++; continue }
    if (sort === 'h') {
      const mark = HEAD.exec(line.trim())!
      blocks.push({ type: 'h', level: mark[1].length <= 3 ? 3 : 4, text: mark[2].trim() })
      i++
      continue
    }
    if (sort === 'quote') {
      const quote: string[] = []
      while (i < lines.length && kind(lines[i]) === 'quote') quote.push(lines[i++].trimStart().replace(/^>\s?/, ''))
      blocks.push({ type: 'quote', text: quote.join('\n') })
      continue
    }
    if (sort === 'item') {
      const list = parseList(lines, i, 0)
      if (!list) { i++; continue }
      blocks.push(list.block)
      i = list.next
      continue
    }
    const para: string[] = []
    while (i < lines.length && kind(lines[i]) === 'text') para.push(lines[i++])
    if (para.length) blocks.push({ type: 'p', text: para.join('\n') })
  }
  return blocks
}

function rows(text: string, h: MdHost, inline: (line: string) => unknown, path: string) {
  const out: unknown[] = []
  text.split('\n').forEach((line, i) => {
    if (i) out.push(h('br', { key: path + 'br' + i }))
    out.push(h('span', { key: path + 'l' + i, className: 'rich-md-line' }, inline(line)))
  })
  return out
}

function renderBlock(block: MdBlock, h: MdHost, inline: (line: string) => unknown, path: string): unknown {
  if (block.type === 'h') return h(block.level === 4 ? 'h4' : 'h3', { key: path }, ...rows(block.text, h, inline, path))
  if (block.type === 'hr') return h('hr', { key: path, className: 'rich-md-hr' })
  if (block.type === 'code') return h('pre', { key: path, className: 'rich-md-pre' }, h('code', null, block.text))
  if (block.type === 'quote') return h('blockquote', { key: path }, ...rows(block.text, h, inline, path))
  if (block.type === 'p') return h('p', { key: path }, ...rows(block.text, h, inline, path))
  return h(block.type, { key: path }, ...block.items.map((item, i) => {
    const id = path + 'i' + i
    return h('li', { key: id }, ...rows(item.text, h, inline, id),
      ...item.children.map((child, j) => renderBlock(child, h, inline, id + 'c' + j)))
  }))
}

export function renderMarkdown(text: string, h: MdHost, inline: (line: string) => unknown, className = 'rich-md') {
  return h('div', { className }, ...parseBlocks(text).map((block, i) => renderBlock(block, h, inline, 'b' + i)))
}
