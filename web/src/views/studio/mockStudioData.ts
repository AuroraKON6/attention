import { ApiError } from '../../api/http'
import type {
  ChatBody, ChatHandlers, StudioArtifact, StudioCitation, StudioSource, WorkStatus,
} from '../../api/v3_studio'
import type { Enrollment, NoteSave, WorkProgress } from '../../api/v3_studio'

export const FORMULA = '$\\mathrm{softmax}(z_i)=\\frac{e^{z_i}}{\\sum_j e^{z_j}}$'
export const SUM = '$$\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}$$'

export type MockMeta = {
  status: WorkStatus
  rev: number
  content_rev: number
  updated_at: string
  config_json: unknown
  outline_json: unknown
  error: string | null
  estimated_calls: number
  actual_calls: number
  progress_json: WorkProgress
  enrollments: Enrollment[]
  note_save: NoteSave | null
}

export let catalog: StudioSource[] = []
export const rows = new Map<string, StudioArtifact>()
export const workMeta = new Map<string, MockMeta>()
export const voiced = new Set<string>()
export const panels = new Map<string, number>()
let wavCache: Blob | null = null

export function emptyMeta(fields: Partial<MockMeta> & Pick<MockMeta, 'status' | 'updated_at'>): MockMeta {
  return {
    rev: 1, content_rev: 1, config_json: null, outline_json: null, error: null,
    estimated_calls: 1, actual_calls: 1, progress_json: { quiz: null, report: null },
    enrollments: [], note_save: null, ...fields,
  }
}

export function abortError() {
  try { return new DOMException('aborted', 'AbortError') } catch { const e = new Error('aborted'); e.name = 'AbortError'; return e }
}

export function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return }
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(abortError()) }, { once: true })
  })
}

type Probe = Window & {
  __studioBlock?: Promise<void> | null
  __studioHold?: number
  __studioFail?: number
  __studioFlight?: { inflight: number; max: number; order: string[] }
  __artifactBlock?: Promise<void> | null
  __artifactWaiting?: number
}

export function probe() { return window as Probe }

export const flight = { inflight: 0, max: 0, order: [] as string[] }

export function publishFlight() {
  probe().__studioFlight = { inflight: flight.inflight, max: flight.max, order: flight.order.slice() }
}

export function waitGate(gate: Promise<void>, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return }
    const onAbort = () => reject(abortError())
    signal?.addEventListener('abort', onAbort, { once: true })
    gate.then(() => {
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) reject(abortError())
      else resolve()
    }, (err) => {
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
  })
}

export async function mockSources(): Promise<{ items: StudioSource[] }> {
  const { docs } = await import('../../api')
  const notes = await docs.paths()
  const items: StudioSource[] = notes.map((n) => ({
    ref: 'doc:' + n.id,
    kind: 'note',
    title: n.title,
    chars: Math.max(720, [...n.title].length * 160 + [...n.path].length * 24),
    updated_at: new Date().toISOString(),
  }))
  items.push(
    { ref: 'src:pdf-latency', kind: 'pdf', title: 'HTTP 往返时延讲义', chars: 12840, updated_at: null },
    { ref: 'src:article-softmax', kind: 'article', title: 'Softmax 与温度', chars: 8640, updated_at: null },
    { ref: 'src:video-tcp', kind: 'video', title: 'TCP 握手精讲', chars: 9100, updated_at: null },
    { ref: 'src:text-sprint', kind: 'text', title: '考前速记文本', chars: 2400, updated_at: null },
  )
  catalog = items
  return { items }
}

function cites(refs: string[]): StudioCitation[] {
  return refs.map((ref, i) => {
    const hit = catalog.find((s) => s.ref === ref)
    const kind = hit?.kind ?? (ref.startsWith('doc:') ? 'note' : 'text')
    return { index: i + 1, ref, kind, title: hit?.title ?? '资料' }
  })
}

function replyFor(body: ChatBody, found: StudioCitation[]) {
  const mark = found.slice(0, 2).map((c) => '[' + c.index + ']').join('')
  const name = found[0]?.title ?? '这份资料'
  const follow = body.messages.filter((m) => m.role === 'user').length > 1
  const lead = follow ? '顺着上一问再看一层。\n\n' : ''
  const preset = body.preset ?? 'free'
  if (preset === 'quiz') {
    return lead + `先合上《${name}》，试着回答这三问 ${mark}\n\n1. 通读时为什么先不记？\n2. 复述和抄写差在哪里？\n3. 温度升高时，${FORMULA} 的分布会变平还是变尖？\n\n答案先留白，写完再对原文。`
  }
  if (preset === 'traps') {
    return lead + `高频易错点 ${mark}\n\n- **把超时当成失败**。超时只说明还没收到回复。\n- **把 softmax 当成排序**。它做的是归一化：${FORMULA}\n- **一张卡片塞两件事**。《${name}》要求每张卡只留一个可复述的点。`
  }
  if (preset === 'plain') {
    return lead + `用大白话串起来 ${mark}\n\n先通读，只划重点；再合上书自己讲一遍；最后拆成卡片。概率那一行也不神秘：${FORMULA} 就是让所有分数加起来等于 1。类比到排队取号：号码让队伍有序，但号码本身不是队伍。`
  }
  if (preset === 'cheatsheet') {
    return lead + `冲刺急救表 ${mark}\n\n- 条件：有原文，才有依据\n- 公式：${FORMULA}\n- 步骤：通读 → 复述 → 卡片\n- 适用范围：概念能用一句话说清的时候\n\n求和也可以一起记：${SUM}`
  }
  return lead + `这些资料把「先理解，再复述」和归一化放在一起看 ${mark}\n\n**核心关系**可以写成 ${FORMULA}\n\n- 分数要先变成比例，比较才有意义。依据《${name}》。\n- 笔记方法仍是三步：通读、复述、卡片。\n\n请核对原文后再写进笔记。`
}

export async function mockChat(body: ChatBody, handlers: ChatHandlers, signal?: AbortSignal) {
  const found = cites(body.source_refs)
  const used = found.reduce((n, c) => n + (catalog.find((s) => s.ref === c.ref)?.chars ?? 0), 0)
  handlers.onMeta?.({ citations: found, context_chars: Math.min(used, 100000), sources_used: found.length })
  const reply = replyFor(body, found)
  for (let i = 0; i < reply.length;) {
    await wait(18, signal)
    let step = Math.min(16, reply.length - i)
    if (reply.startsWith('$$', i)) {
      const end = reply.indexOf('$$', i + 2)
      if (end > i) step = end + 2 - i
    } else if (reply[i] === '$') {
      const end = reply.indexOf('$', i + 1)
      if (end > i) step = end + 1 - i
    }
    handlers.onDelta?.(reply.slice(i, i + step))
    i += step
  }
  handlers.onDone?.({ mode: 'local', reply })
}

function toneWav() {
  if (wavCache) return wavCache
  const seconds = 12, rate = 8000, n = seconds * rate, data = n * 2
  const buf = new ArrayBuffer(44 + data), view = new DataView(buf)
  const write = (o: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)) }
  write(0, 'RIFF')
  view.setUint32(4, 36 + data, true)
  write(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  write(36, 'data')
  view.setUint32(40, data, true)
  for (let i = 0; i < n; i++) {
    const t = i / rate
    const env = Math.min(1, t * 10) * Math.min(1, (seconds - t) * 6)
    const freq = 196 + (Math.floor(t / 2) % 3) * 49
    view.setInt16(44 + i * 2, Math.sin(2 * Math.PI * freq * t) * 0.16 * env * 32767, true)
  }
  wavCache = new Blob([buf], { type: 'audio/wav' })
  return wavCache
}

export async function mockMedia(id: string) {
  if (!voiced.has(id)) throw new ApiError(404, 'file_not_found')
  return toneWav()
}

export async function mockAsset(url: string) {
  const id = url.split('/').filter(Boolean).pop() || url
  const seed = panels.get(id) ?? 0
  const canvas = document.createElement('canvas')
  const scale = 2, w = 800, h = 520
  canvas.width = w * scale
  canvas.height = h * scale
  const g = canvas.getContext('2d')
  if (!g) throw new ApiError(500, 'canvas_unavailable')
  g.scale(scale, scale)
  const palettes = [['#f6f0e4', '#2f6f62', '#e7c27a'], ['#f3efe6', '#8a6232', '#d7e3dc'], ['#f7f1ea', '#535c98', '#ead9b0'], ['#f4efe6', '#6a5a9a', '#f0d0c4']]
  const [bg, ink, sun] = palettes[seed % palettes.length]
  g.fillStyle = bg
  g.fillRect(0, 0, w, h)
  g.fillStyle = sun
  g.beginPath()
  g.arc(180 + seed * 36, 150, 68, 0, Math.PI * 2)
  g.fill()
  g.fillStyle = '#e7dcc4'
  g.fillRect(60, 348, 680, 16)
  g.fillStyle = ink
  g.beginPath()
  g.arc(300, 300, 42, 0, Math.PI * 2)
  g.arc(500, 286, 42, 0, Math.PI * 2)
  g.fill()
  g.fillRect(278, 336, 40, 88)
  g.fillRect(478, 324, 40, 100)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.9))
  if (!blob) throw new ApiError(500, 'webp_unavailable')
  return blob
}
