/* Adapted from Tasihi89/vibe-learning (MIT License).
   Copyright (c) 2026 Tasihi89. */

export type VibeMark = { start: number; end: number; text: string }

export type VibeBlock =
  | { t: 'text'; md: string }
  | ({ t: 'view'; kind: string; title?: string; alt?: string } & Record<string, unknown>)

const KINDS = new Set([
  'draw', 'steps', 'compare', 'instance', 'formula',
  'tree', 'web', 'flow', 'cause', 'analogy', 'layers', 'timeline', 'scale',
])

const str = (v: unknown) => typeof v === 'string' && v.trim().length > 0

export function plain(value: string) {
  return String(value).replace(/\s+/g, ' ').trim()
}

/** Completed JSON objects in a JSONL stream, plus the index of an unfinished object. */
export function scan(text: string): { objs: unknown[]; tail: number } {
  const objs: unknown[] = []
  let depth = 0
  let start = -1
  let inStr = false
  let escp = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (escp) escp = false
      else if (ch === '\\') escp = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      if (depth > 0) inStr = true
      continue
    }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}' && depth > 0) {
      depth--
      if (depth === 0) {
        try { objs.push(JSON.parse(text.slice(start, i + 1))) } catch { /* skip a broken line */ }
        start = -1
      }
    }
  }
  return { objs, tail: depth > 0 ? start : -1 }
}

/** Close a partial JSON value so the tokens already received can render. */
export function repair(s: string): unknown {
  const stack: string[] = []
  const cuts: Array<[number, string]> = []
  let inStr = false
  let escp = false
  const closers = () => stack.slice().reverse().map(c => (c === '{' ? '}' : ']')).join('')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (escp) escp = false
      else if (ch === '\\') escp = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{' || ch === '[') stack.push(ch)
    else if (ch === '}' || ch === ']') {
      stack.pop()
      cuts.push([i + 1, closers()])
    } else if (ch === ',') cuts.push([i, closers()])
  }
  const tries = [
    inStr ? s.slice(0, escp ? -1 : undefined).replace(/\\u[0-9a-fA-F]{0,3}$/, '') + '"' + closers() : s + closers(),
  ]
  for (let k = cuts.length - 1; k >= 0 && tries.length < 6; k--) tries.push(s.slice(0, cuts[k][0]) + cuts[k][1])
  for (const t of tries) {
    try { return JSON.parse(t) } catch { /* try the previous cut */ }
  }
  return null
}

export function toBlocks(objs: unknown[], raw = ''): VibeBlock[] {
  const blocks: VibeBlock[] = []
  for (const o of objs) {
    if (!o || typeof o !== 'object') continue
    const row = o as Record<string, unknown>
    if (row.t === 'text' && str(row.md)) blocks.push({ t: 'text', md: String(row.md) })
    else if (row.t === 'view' && typeof row.kind === 'string' && KINDS.has(row.kind)) {
      blocks.push({ ...row, t: 'view', kind: row.kind })
    }
  }
  if (!blocks.length && str(raw) && !raw.trim().startsWith('{') && !raw.trim().startsWith('[')) {
    blocks.push({ t: 'text', md: raw.trim() })
  }
  return blocks
}

export function liveBlocks(raw: string): VibeBlock[] {
  const { objs, tail } = scan(raw)
  const all = objs.slice()
  if (tail >= 0) {
    const fixed = repair(raw.slice(tail))
    if (fixed && typeof fixed === 'object') all.push(fixed)
  }
  return toBlocks(all, tail >= 0 ? '' : raw)
}

/** Offsets stored with the quote; if the slice drifted, search for the quote. */
export function locate(full: string, mark: { start: number; end: number; text: string }): [number, number] | null {
  let a = mark.start
  let b = mark.end
  if (plain(full.slice(a, b)) !== plain(mark.text)) {
    a = full.indexOf(mark.text)
    if (a < 0) return null
    b = a + mark.text.length
  }
  return [a, b]
}

export function trimRange(full: string, start: number, end: number): [number, number] {
  let a = Math.min(start, end)
  let b = Math.max(start, end)
  while (a < b && /\s/.test(full[a] ?? '')) a++
  while (b > a && /\s/.test(full[b - 1] ?? '')) b--
  if (b - a > 600) b = a + 600
  return [a, b]
}
