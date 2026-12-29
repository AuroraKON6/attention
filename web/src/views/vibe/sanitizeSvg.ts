/* Adapted from Tasihi89/vibe-learning (MIT License).
   Copyright (c) 2026 Tasihi89.
   Strict allowlist sanitizer: forbidden tags, event handlers, and external URLs never survive. */

const CAP = 32768
const TAGS = [
  'svg', 'g', 'defs', 'marker', 'clipPath', 'mask', 'linearGradient', 'radialGradient', 'stop',
  'pattern', 'symbol', 'use', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path',
  'text', 'tspan', 'textPath', 'title', 'desc',
]
const ATTRS = [
  'viewBox', 'preserveAspectRatio', 'id', 'class', 'style', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height', 'd', 'points', 'dx', 'dy', 'fill', 'fill-opacity',
  'fill-rule', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
  'stroke-linejoin', 'stroke-opacity', 'opacity', 'transform', 'text-anchor', 'dominant-baseline',
  'alignment-baseline', 'font-size', 'font-weight', 'font-style', 'font-family', 'letter-spacing',
  'marker-start', 'marker-mid', 'marker-end', 'markerWidth', 'markerHeight', 'refX', 'refY', 'orient',
  'markerUnits', 'clip-path', 'mask', 'offset', 'stop-color', 'stop-opacity', 'gradientUnits',
  'gradientTransform', 'spreadMethod', 'data-step', 'data-say', 'aria-label', 'aria-hidden', 'role', 'href',
]
const FORBIDDEN = new Set([
  'script', 'style', 'image', 'foreignobject', 'a', 'iframe', 'object', 'embed', 'audio', 'video',
  'canvas', 'animate', 'animatemotion', 'animatetransform', 'set', 'mpath', 'handler', 'listener',
])
const PRESENTATION = new Set([
  'fill', 'stroke', 'fill-opacity', 'stroke-opacity', 'fill-rule', 'stroke-width', 'stroke-dasharray',
  'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'font-size', 'font-weight', 'font-style',
  'font-family', 'letter-spacing', 'text-anchor', 'dominant-baseline', 'alignment-baseline', 'stop-color',
  'stop-opacity', 'marker-start', 'marker-mid', 'marker-end', 'clip-path', 'mask',
])

const canonTag = new Map(TAGS.map(t => [t.toLowerCase(), t]))
const canonAttr = new Map(ATTRS.map(a => [a.toLowerCase(), a]))
canonAttr.set('xlink:href', 'href')

type El = { tag: string; attrs: Array<[string, string]>; kids: Array<El | string> }

let seq = 0
const DANGER = /\\|\/\*|[\u0000-\u001f\u007f]|[<>{}]|@import|expression\s*\(|javascript\s*:|vbscript\s*:|data\s*:/i
const SAFE_VALUE = /^(?:none|currentColor|transparent|inherit|[a-zA-Z]{3,24}|#[0-9a-fA-F]{3,8}|rgba?\([^)]{0,80}\)|-?(?:\d*\.)?\d+(?:px|em|rem|%)?|var\(--[a-z0-9-]+\)|url\(\s*#(?:[A-Za-z_][\w:.-]*)\s*\)|url\(\s*['"]#[^'"]+['"]\s*\)|"[^"]{0,80}"|'[^']{0,80}')(?:\s+(?:none|currentColor|transparent|[a-zA-Z]{3,24}|#[0-9a-fA-F]{3,8}|-?(?:\d*\.)?\d+(?:px|em|rem|%)?|var\(--[a-z0-9-]+\)|"[^"]{0,40}"|'[^']{0,40}'))*$/

function decode(s: string) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, ent: string) => {
    if (ent[0] === '#') {
      const cp = ent[1] === 'x' || ent[1] === 'X' ? Number.parseInt(ent.slice(2), 16) : Number.parseInt(ent.slice(1), 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    }
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    return named[ent.toLowerCase()] ?? m
  })
}

function esc(s: string) {
  return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] ?? c))
}

function rewriteLocalUrl(value: string, map: Map<string, string>): string | null {
  let bad = false
  const next = value.replace(/url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/gi, (_m, q: string, id: string) => {
    const idNext = map.get(id)
    if (!idNext) { bad = true; return '' }
    return `url(${q}#${idNext}${q})`
  })
  if (bad || /url\s*\(/i.test(next.replace(/url\(\s*(['"]?)#[^'")\s]+\1\s*\)/gi, ''))) return null
  return next
}

function safeCssValue(raw: string, map: Map<string, string>): string | null {
  const value = raw.trim()
  if (!value || DANGER.test(raw) || DANGER.test(value)) return null
  const next = rewriteLocalUrl(value, map)
  if (next == null || DANGER.test(next) || !SAFE_VALUE.test(next)) return null
  return next
}

function safeStyle(raw: string, map: Map<string, string>) {
  const out: string[] = []
  for (const part of raw.split(';')) {
    const idx = part.indexOf(':')
    if (idx < 0) continue
    const prop = part.slice(0, idx).trim().toLowerCase()
    if (!PRESENTATION.has(prop)) continue
    const value = safeCssValue(part.slice(idx + 1), map)
    if (!value) continue
    out.push(`${prop}: ${value}`)
  }
  return out.join('; ')
}

function rewrite(name: string, value: string, map: Map<string, string>): string | null {
  const lower = name.toLowerCase()
  if (lower === 'style') return safeStyle(value, map) || null
  if (DANGER.test(value)) return null
  if (lower === 'href' || lower === 'xlink:href') {
    if (!/^#[A-Za-z_][\w:.-]*$/.test(value)) return null
    const next = map.get(value.slice(1))
    return next ? `#${next}` : null
  }
  if (PRESENTATION.has(lower)) return safeCssValue(value, map)
  const next = /url\s*\(/i.test(value) ? rewriteLocalUrl(value, map) : value
  return next && !DANGER.test(next) ? next : null
}

function collectIds(el: El, map: Map<string, string>, prefix: string, used: Set<string>) {
  for (const [name, value] of el.attrs) {
    if (name !== 'id' || !/^[A-Za-z_][\w:.-]*$/.test(value) || map.has(value)) continue
    let next = `${prefix}-${value}`
    let n = 2
    while (used.has(next)) next = `${prefix}-${value}-${n++}`
    used.add(next)
    map.set(value, next)
  }
  for (const kid of el.kids) if (typeof kid !== 'string') collectIds(kid, map, prefix, used)
}

function filter(el: El, map: Map<string, string>, taken: Set<string>): El | null {
  const tag = canonTag.get(el.tag.toLowerCase())
  if (!tag || FORBIDDEN.has(el.tag.toLowerCase())) return null
  const attrs: Array<[string, string]> = []
  for (const [name, value] of el.attrs) {
    if (name.toLowerCase().startsWith('on')) continue
    const canon = name === 'id' ? 'id' : canonAttr.get(name.toLowerCase())
    if (!canon) continue
    if (canon === 'id') {
      const next = map.get(value)
      if (next && !taken.has(next)) {
        taken.add(next)
        attrs.push(['id', next])
      }
      continue
    }
    const next = rewrite(name, value, map)
    if (next) attrs.push([canon, next])
  }
  const kids: Array<El | string> = []
  for (const kid of el.kids) {
    if (typeof kid === 'string') {
      if (kid) kids.push(kid)
    } else {
      const child = filter(kid, map, taken)
      if (child) kids.push(child)
    }
  }
  return { tag, attrs, kids }
}

function serialize(el: El): string {
  const attrs = el.attrs.map(([k, v]) => ` ${k}="${esc(v)}"`).join('')
  if (!el.kids.length) return `<${el.tag}${attrs}/>`
  return `<${el.tag}${attrs}>${el.kids.map(k => (typeof k === 'string' ? esc(k) : serialize(k))).join('')}</${el.tag}>`
}

function parse(input: string): El | null {
  let i = 0
  const s = input
  const skip = () => { while (i < s.length && /\s/.test(s[i] ?? '')) i++ }
  const nameAt = () => {
    const m = /^[A-Za-z_][\w:.-]*/.exec(s.slice(i))
    if (!m) return ''
    i += m[0].length
    return m[0]
  }
  const skipForbidden = (name: string, self: boolean) => {
    if (self) return
    const lower = name.toLowerCase()
    let depth = 1
    while (i < s.length && depth > 0) {
      const next = s.indexOf('<', i)
      if (next < 0) { i = s.length; return }
      i = next + 1
      const close = s[i] === '/'
      if (close) i++
      const n = nameAt().toLowerCase()
      const end = s.indexOf('>', i)
      if (end < 0) { i = s.length; return }
      const empty = s[end - 1] === '/'
      i = end + 1
      if (n !== lower) continue
      if (!close && !empty) depth++
      else if (close) depth--
    }
  }
  const readAttrs = () => {
    const attrs: Array<[string, string]> = []
    while (i < s.length) {
      skip()
      if (s[i] === '>' || s[i] === '/') break
      const name = nameAt()
      if (!name) return null
      skip()
      if (s[i] !== '=') return null
      i++
      skip()
      const q = s[i]
      if (q !== '"' && q !== "'") return null
      i++
      const end = s.indexOf(q, i)
      if (end < 0) return null
      attrs.push([name, decode(s.slice(i, end))])
      i = end + 1
    }
    return attrs
  }
  function node(): El | string | null {
    if (s.startsWith('<!--', i)) {
      const end = s.indexOf('-->', i)
      if (end < 0) return null
      i = end + 3
      return ''
    }
    if (s.startsWith('<![CDATA[', i)) {
      const end = s.indexOf(']]>', i)
      if (end < 0) return null
      const text = s.slice(i + 9, end)
      i = end + 3
      return text
    }
    if (s.startsWith('<?', i)) {
      const end = s.indexOf('?>', i)
      if (end < 0) return null
      i = end + 2
      return ''
    }
    if (s[i] !== '<') {
      const next = s.indexOf('<', i)
      const text = decode(s.slice(i, next < 0 ? s.length : next))
      i = next < 0 ? s.length : next
      return text
    }
    if (s.startsWith('</', i)) return null
    i++
    const name = nameAt()
    if (!name) return null
    const attrs = readAttrs()
    if (!attrs) return null
    skip()
    const self = s.startsWith('/>', i)
    if (self) i += 2
    else if (s[i] === '>') i++
    else return null
    if (FORBIDDEN.has(name.toLowerCase())) {
      skipForbidden(name, self)
      return ''
    }
    const kids: Array<El | string> = []
    if (!self) {
      while (i < s.length && !s.startsWith('</', i)) {
        const child = node()
        if (child == null) break
        if (child !== '') kids.push(child)
      }
      const close = new RegExp('^</\\s*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*>', 'i').exec(s.slice(i))
      if (!close) return null
      i += close[0].length
    }
    return { tag: name, attrs, kids }
  }
  skip()
  const root = node()
  if (!root || typeof root === 'string') return null
  return root
}

/** Sanitize one SVG and prefix every id so markers from different diagrams cannot collide. */
export function sanitizeSvg(raw: string, prefix?: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > CAP) return ''
  const at = raw.search(/<svg[\s>/]/i)
  if (at < 0) return ''
  const slice = raw.slice(at)
  if (slice.length > CAP) return ''
  const root = parse(slice)
  if (!root || root.tag.toLowerCase() !== 'svg') return ''
  const pre = prefix || `v${++seq}`
  const map = new Map<string, string>()
  collectIds(root, map, pre, new Set())
  const clean = filter(root, map, new Set())
  return clean ? serialize(clean) : ''
}
