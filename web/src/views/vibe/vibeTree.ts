/* Remark tree, mark merging, and the learning-map layout. Pure data, no DOM. */
import type { VibeMark } from './parser'

export const TAG_COLORS = [
  'red', 'pink', 'coral', 'orange', 'brown', 'sand', 'lime', 'green', 'mint', 'teal',
  'cyan', 'sky', 'indigo', 'violet', 'purple', 'magenta', 'gray', 'slate',
] as const

export type TagColor = (typeof TAG_COLORS)[number]

export const TAG_LABELS: Record<TagColor, string> = {
  red: '红', pink: '粉', coral: '珊瑚', orange: '橙', brown: '棕', sand: '沙',
  lime: '青柠', green: '绿', mint: '薄荷', teal: '蓝绿', cyan: '青', sky: '天蓝',
  indigo: '靛', violet: '堇', purple: '紫', magenta: '洋红', gray: '灰', slate: '石板',
}

export function isTag(value: string | null | undefined): value is TagColor {
  return !!value && (TAG_COLORS as readonly string[]).includes(value)
}

export interface Anchor {
  qa: string
  start: number
  end: number
  text: string
}

export interface VibeNode {
  id: string
  thread?: string
  q?: string
  at?: string
  color?: string | null
  anchor?: Anchor | null
  retell?: { qa: string } | null
  marks?: VibeMark[]
  qmarks?: VibeMark[]
}

export interface RemarkNode {
  thread: string
  anchor: Anchor
  children: RemarkNode[]
}

const threadOf = (q: VibeNode) => q.thread || ''

export function pageQAs<T extends VibeNode>(qas: T[], thread: string): T[] {
  return qas.filter(q => threadOf(q) === thread).slice().sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))
}

export function headOf<T extends VibeNode>(qas: T[], thread: string): T | undefined {
  if (!thread) return undefined
  return qas.find(q => threadOf(q) === thread && (q.anchor || q.retell)) ?? qas.find(q => threadOf(q) === thread)
}

export function remarkTree(qas: VibeNode[]): RemarkNode[] {
  const build = (thread: string, trail: Set<string>): RemarkNode[] => {
    if (trail.has(thread)) return []
    const next = new Set(trail)
    next.add(thread)
    const nodes: RemarkNode[] = []
    for (const id of pageQAs(qas, thread).filter(q => !q.retell).map(q => q.id)) {
      const group: RemarkNode[] = []
      const seen = new Set<string>()
      for (const q of qas) {
        if (!q.anchor || q.anchor.qa !== id || !q.thread || q.retell || seen.has(q.thread)) continue
        seen.add(q.thread)
        group.push({ thread: q.thread, anchor: q.anchor, children: build(q.thread, next) })
      }
      group.sort((a, b) => a.anchor.start - b.anchor.start)
      nodes.push(...group)
    }
    return nodes
  }
  return build('', new Set())
}

export function pageNotes(qas: VibeNode[], thread: string) {
  const ids = new Set(pageQAs(qas, thread).map(q => q.id))
  const seen = new Set<string>()
  const out: { thread: string; anchor: Anchor; qa: string }[] = []
  for (const q of qas) {
    if (!q.anchor || !q.thread || q.retell || seen.has(q.thread) || !ids.has(q.anchor.qa)) continue
    seen.add(q.thread)
    out.push({ thread: q.thread, anchor: q.anchor, qa: q.anchor.qa })
  }
  return out.sort((a, b) => a.anchor.start - b.anchor.start)
}

export function pathTo(qas: VibeNode[], thread: string): string[] {
  const chain: string[] = []
  const seen = new Set<string>()
  let t = thread
  while (t && !seen.has(t)) {
    seen.add(t)
    chain.unshift(t)
    const head = headOf(qas, t)
    if (!head?.anchor) break
    const parent = qas.find(q => q.id === head.anchor?.qa)
    t = parent ? threadOf(parent) : ''
  }
  return chain
}

export function pageLabel(qas: VibeNode[], thread: string, title: string) {
  if (!thread) return title || '学习'
  const head = headOf(qas, thread)
  if (head?.retell) return '复述'
  const text = head?.anchor?.text?.replace(/\s+/g, ' ').trim()
  return text ? (text.length > 18 ? text.slice(0, 18) + '…' : text) : '备注'
}

export function retellThreads(qas: VibeNode[]): string[] {
  const last: Record<string, string> = {}
  for (const q of qas) {
    const t = threadOf(q)
    if (t && (last[t] == null || String(q.at ?? '') > last[t])) last[t] = String(q.at ?? '')
  }
  return [...new Set(qas.filter(q => q.retell && q.thread).map(q => q.thread as string))]
    .sort((a, b) => (last[b] || '').localeCompare(last[a] || ''))
}

export function nestedThreads(qas: VibeNode[], thread: string): string[] {
  const out: string[] = []
  const walk = (t: string, seen: Set<string>) => {
    if (seen.has(t)) return
    seen.add(t)
    const ids = new Set(qas.filter(q => threadOf(q) === t).map(q => q.id))
    for (const kid of new Set(qas.filter(q => q.anchor && ids.has(q.anchor.qa) && q.thread && !q.retell).map(q => q.thread as string))) {
      out.push(kid)
      walk(kid, seen)
    }
  }
  walk(thread, new Set())
  return out
}

export function mergeMarks(list: VibeMark[] | undefined, full: string, start: number, end: number): VibeMark[] {
  let a = start
  let b = end
  const keep: VibeMark[] = []
  for (const m of list ?? []) {
    if (m.end < a || m.start > b) keep.push(m)
    else {
      a = Math.min(a, m.start)
      b = Math.max(b, m.end)
    }
  }
  for (; a < b; a += 600) {
    const end = Math.min(b, a + 600)
    keep.push({ start: a, end, text: full.slice(a, end) })
  }
  return keep.sort((x, y) => x.start - y.start)
}

export interface MapLine { qa: string; text: string }
export interface MapNode {
  id: string
  kind: 'page' | 'mark'
  x: number
  y: number
  w: number
  h: number
  thread: string
  qa?: string
  mark?: number
  part?: 'q' | 'a'
  title: string
  lines: MapLine[]
  color?: string | null
  current: boolean
}
export interface MapPath { d: string; mark: boolean }
export interface MapLayout { width: number; height: number; nodes: MapNode[]; paths: MapPath[] }

const BW = 240
const GX = 48
const HH = 44
const RH = 46
const MW = 170
const MH = 44
const GY = 14
const R = 8

/** Left-to-right pages. Marks and child pages branch from the question they came from. */
export function layoutMap(qas: VibeNode[], page: string, title: string): MapLayout {
  const nodes: MapNode[] = []
  const paths: MapPath[] = []
  let width = BW
  const seen = new Set<string>()
  const colX = (d: number) => d * (BW + GX)
  const notes = (qaId: string) => pageNotes(qas, threadOf(qas.find(q => q.id === qaId) || { id: '' })).filter(n => n.qa === qaId)
  const retells = (qaId: string) => {
    const got = new Set<string>()
    const out: string[] = []
    for (const q of qas) if (q.retell?.qa === qaId && q.thread && !got.has(q.thread)) { got.add(q.thread); out.push(q.thread) }
    return out
  }
  const block = (t: string, d: number, top: number): number => {
    if (seen.has(t)) return top
    seen.add(t)
    const qs = pageQAs(qas, t)
    const x = colX(d)
    const head = headOf(qas, t)
    width = Math.max(width, x + BW)
    nodes.push({
      id: 'p:' + (t || 'root'),
      kind: 'page', x, y: top, w: BW, h: HH + Math.max(qs.length, 1) * RH,
      thread: t,
      title: t ? (head?.retell ? '复述' : `「${(head?.anchor?.text || '备注').replace(/\s+/g, ' ').trim()}」`) : (title || '学习'),
      lines: qs.map(q => ({ qa: q.id, text: q.q || '' })),
      color: isTag(head?.color) ? head?.color : null,
      current: t === page,
    })
    let cursor = top
    qs.forEach((q, i) => {
      type Kid = { at: number; mark?: VibeMark; part?: 'q' | 'a'; index?: number; thread?: string }
      const kids: Kid[] = (q.qmarks ?? []).map((m, j) => ({ at: j, mark: m, part: 'q' as const, index: j }))
      const rest: Kid[] = []
      ;(q.marks ?? []).forEach((m, j) => rest.push({ at: m.start, mark: m, part: 'a', index: j }))
      for (const n of notes(q.id)) rest.push({ at: n.anchor.start, thread: n.thread })
      for (const rt of retells(q.id)) rest.push({ at: 1e9, thread: rt })
      rest.sort((a, b) => a.at - b.at)
      kids.push(...rest)
      if (!kids.length) return
      const mid = top + HH + i * RH + RH / 2
      const kx = colX(d + 1)
      const tx = x + BW + GX / 2
      const ys: { y: number; mark: boolean }[] = []
      for (const k of kids) {
        const off = k.mark ? MH / 2 : HH / 2
        const kt = Math.max(cursor, mid - off)
        let bottom = kt
        if (k.mark && k.part && k.index != null) {
          nodes.push({
            id: `m:${q.id}:${k.part}:${k.index}`, kind: 'mark', x: kx, y: kt, w: MW, h: MH,
            thread: t, qa: q.id, mark: k.index, part: k.part, title: k.mark.text, lines: [], color: null, current: false,
          })
          width = Math.max(width, kx + MW)
          bottom = kt + MH
        } else if (k.thread) bottom = block(k.thread, d + 1, kt)
        ys.push({ y: kt + off, mark: !!k.mark })
        cursor = bottom + GY
      }
      const lastY = ys[ys.length - 1]?.y ?? mid
      paths.push({ d: `M${x + BW} ${mid} H${tx}${lastY > mid ? ` V${lastY - R}` : ''}`, mark: false })
      for (const row of ys) {
        paths.push({
          d: (row.y > mid ? `M${tx} ${row.y - R} Q${tx} ${row.y},${tx + R} ${row.y}` : `M${tx} ${row.y}`) + ` H${kx}`,
          mark: row.mark,
        })
      }
    })
    return Math.max(top + HH + Math.max(qs.length, 1) * RH, cursor - GY)
  }
  let height = Math.max(block('', 0, 0), 80)
  // A recall outlives its source remark. Keep it reachable as an independent root.
  for (const thread of retellThreads(qas)) {
    if (!seen.has(thread)) height = block(thread, 0, height + GY)
  }
  return { width, height, nodes, paths }
}
