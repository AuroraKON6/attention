import { ApiError, type LuminaApi } from './client'
import { SAMPLE_COURSE, SAMPLE_NOTES } from './sample'
import type { Edge, Me, Node, PlanItem, PreflightGap, Rating, SearchHit, SourceIn, SourceOut } from './types'
import { healthOf, retrievability, schedule } from '../lib/fsrs'
import { clock, firstSentence, uid } from '../lib/format'
import type { SourceMeta } from './sources'

export type DemoState = 'normal' | 'empty' | 'loading' | 'error' | 'quota' | 'offline'

interface Atom {
  ordinal: number
  concept_key: string
  body: string
  start_sec: number | null
  end_sec: number | null
  requires: string[]
}

interface Src {
  meta: SourceMeta
  atoms: Atom[]
}

const DAY = 86_400_000
const norm = (s: string) => s.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim()

export function tokenize(text: string): string[] {
  const out: string[] = []
  for (const m of norm(text).matchAll(/[a-z0-9]+|\p{Script=Han}/gu)) out.push(m[0])
  return out
}

function compile(input: SourceIn): Atom[] {
  const text = input.text?.trim()
  if (!text) return []
  const atoms: Atom[] = []
  let pending: Atom | null = null
  for (const raw of text.split(/\n+/)) {
    const line = raw.trim()
    if (!line) continue
    const heading = line.match(/^#+\s*(.+)$/)
    if (heading) {
      pending = { ordinal: atoms.length, concept_key: norm(heading[1]), body: '', start_sec: null, end_sec: null, requires: [] }
      atoms.push(pending)
      continue
    }
    if (pending && !pending.body) {
      pending.body = line
      continue
    }
    const timed = line.match(/^\[(\d+)-(\d+)\]\s*(.*)$/)
    const rest = timed ? timed[3] : line
    const colon = rest.match(/^([^：:]{1,24})[：:]\s*(.+)$/)
    atoms.push({
      ordinal: atoms.length,
      concept_key: norm(colon ? colon[1] : rest.slice(0, 24)),
      body: rest,
      start_sec: timed ? Number(timed[1]) : null,
      end_sec: timed ? Number(timed[2]) : null,
      requires: [],
    })
    pending = null
  }
  for (const atom of atoms) {
    const keys = input.requires?.[atom.ordinal] ??
      Array.from(atom.body.matchAll(/(?<![!\\])\[\[([^\[\]|\r\n]+)(?:\|[^\[\]\r\n]*)?\]\]/g), (m) => m[1])
    atom.requires = [...new Set(keys.map(norm).filter(Boolean))]
  }
  return atoms
}

function sleep<T>(value: T, ms = 160 + Math.random() * 220): Promise<T> {
  return new Promise((r) => setTimeout(() => r(value), ms))
}

export function createMockApi(demo: DemoState, userId = 'demo'): LuminaApi {
  const sources = new Map<string, Src>()
  const nodes = new Map<string, Node>()
  const previews = new Map<string, { preview_id: string; append: string }>()
  const voiceSessions = new Map<string, Set<string>>()
  const logs: { node_id: string; mode: 'note' | 'voice'; rating: Rating; at: number }[] = []
  const me: Me = {
    user_id: userId,
    plan: 'free',
    quota_month: new Date().toISOString().slice(0, 7),
    voice_limit_sec: 600,
    voice_used_sec: demo === 'quota' ? 600 : 188,
    avatar: { vrm_url: '', voice_id: 'linxi-soft', persona: { name: '林溪', style: '温柔耐心' } },
  }

  const refresh = (n: Node): Node => {
    const R = retrievability(n)
    return { ...n, retrievability: R, health: healthOf(n.last_rating, R) }
  }
  const allNodes = () => [...nodes.values()].map(refresh)

  function ingest(input: SourceIn): SourceOut {
    const existing = input.url ? [...sources.values()].find((s) => s.meta.url === input.url) : undefined
    const id = existing?.meta.id ?? uid('src')
    const atoms = existing?.atoms ?? compile(input)
    if (!existing) {
      sources.set(id, {
        meta: { id, title: input.title || input.url || '未命名资料', kind: input.kind, url: input.url ?? null },
        atoms,
      })
    }
    const now = new Date().toISOString()
    for (const a of atoms) {
      const nodeId = `${id}_n${a.ordinal}`
      if (nodes.has(nodeId)) continue
      nodes.set(nodeId, {
        source_id: id,
        node_id: nodeId,
        start_sec: a.start_sec,
        end_sec: a.end_sec,
        ordinal: a.ordinal,
        concept_key: a.concept_key,
        body: a.body,
        annotations: [],
        stability: null,
        difficulty: null,
        last_rating: null,
        last_review_at: null,
        next_review_at: now,
        retrievability: 0,
        health: 'blindspot',
      })
    }
    return {
      source_id: id,
      origin: atoms.length ? 'provided' : 'link',
      compiled: atoms.length > 0,
      cache_hit: Boolean(existing),
      vod_manifest_url: input.vod_manifest_url ?? null,
      nodes: atoms.map((a) => refresh(nodes.get(`${id}_n${a.ordinal}`)!)),
    }
  }

  function seedState(key: string, rating: Rating, stability: number, daysAgo: number) {
    const n = allNodes().find((x) => x.concept_key === key)
    if (!n) return
    const last = Date.now() - daysAgo * DAY
    nodes.set(n.node_id, {
      ...n,
      stability,
      difficulty: 4.2,
      last_rating: rating,
      last_review_at: new Date(last).toISOString(),
      next_review_at: new Date(last + Math.max(1, Math.round(stability)) * DAY).toISOString(),
    })
  }

  if (demo !== 'empty') {
    ingest(SAMPLE_COURSE)
    ingest(SAMPLE_NOTES)
    seedState('导数', 3, 40, 3)
    seedState('向量', 3, 30, 5)
    seedState('矩阵乘法', 3, 24, 4)
    seedState('神经网络', 3, 18, 2)
    seedState('损失函数', 4, 26, 3)
    seedState('偏导数', 3, 2, 4)
    seedState('梯度', 3, 2.3, 5)
    seedState('学习率', 2, 1.4, 2)
    const first = allNodes().find((n) => n.concept_key === '梯度')
    if (first) {
      nodes.set(first.node_id, {
        ...first,
        annotations: [{ id: 'a_seed', quote: '指向损失上升最快的方向', text: '所以更新时要取负号。' }],
      })
    }
  }

  function resolve(key: string): Node | undefined {
    const rank = { solid: 0, fading: 1, blindspot: 2 }
    return allNodes()
      .filter((n) => n.concept_key === key)
      .sort((a, b) => rank[a.health] - rank[b.health] || b.retrievability - a.retrievability || a.node_id.localeCompare(b.node_id))[0]
  }

  function edges(): Edge[] {
    const out: Edge[] = []
    for (const src of sources.values()) {
      for (const a of src.atoms) {
        for (const key of a.requires) {
          out.push({ from_id: resolve(key)?.node_id ?? null, to_id: `${src.meta.id}_n${a.ordinal}`, prereq_key: key })
        }
      }
    }
    return out
  }

  function getNode(id: string): Node {
    const n = nodes.get(id)
    if (!n) throw new ApiError(404, 'node_not_found')
    return n
  }

  function getSource(id: string): Src {
    const s = sources.get(id)
    if (!s) throw new ApiError(404, 'source_not_found')
    return s
  }

  function quality(body: string, transcript: string): number {
    const K = new Set(tokenize(body))
    const T = new Set(tokenize(transcript))
    let hit = 0
    for (const k of K) if (T.has(k)) hit++
    return hit / Math.max(1, K.size)
  }

  function applyRating(node: Node, rating: Rating, mode: 'note' | 'voice'): Node {
    const next = schedule(node, rating)
    const updated: Node = {
      ...node,
      stability: next.stability,
      difficulty: next.difficulty,
      last_rating: rating,
      last_review_at: new Date().toISOString(),
      next_review_at: next.next_review_at,
    }
    nodes.set(node.node_id, updated)
    logs.push({ node_id: node.node_id, mode, rating, at: Date.now() })
    return refresh(updated)
  }

  const guard = <T>(fn: () => T, opts: { failOnError?: boolean } = {}): Promise<T> => {
    if (demo === 'loading') return new Promise(() => {})
    if (demo === 'error' && opts.failOnError !== false) return sleep(null).then(() => Promise.reject(new ApiError(502, 'upstream_failed')))
    try {
      return sleep(fn())
    } catch (e) {
      return sleep(null).then(() => Promise.reject(e))
    }
  }

  return {
    mode: 'mock',
    userId,
    knownSources: () => [...sources.values()].map((s) => s.meta),
    me: () => guard(() => {
      const id = (window as Window & { __luminaUserId?: string }).__luminaUserId
      const row = structuredClone(me)
      if (id) row.user_id = id
      return row
    }, { failOnError: false }),
    patchMe: (avatar) => guard(() => ((me.avatar = avatar), structuredClone(me)), { failOnError: false }),
    createSource: (input) =>
      guard(() => {
        if (!input.url && !input.text?.trim()) throw new ApiError(422, 'url_or_text_required')
        if (input.url && !/^https?:\/\//i.test(input.url)) throw new ApiError(422, 'only_http_urls')
        return ingest(input)
      }, { failOnError: false }),
    preflight: (sourceId) =>
      guard(() => {
        const src = getSource(sourceId)
        const targets = new Set(src.atoms.map((a) => `${sourceId}_n${a.ordinal}`))
        const seen = new Map<string, PreflightGap>()
        for (const e of edges()) {
          if (!targets.has(e.to_id) || seen.has(e.prereq_key)) continue
          const from = e.from_id ? refresh(getNode(e.from_id)) : null
          if (from?.health === 'solid') continue
          seen.set(e.prereq_key, {
            concept_key: e.prereq_key,
            reason: from ? 'weak' : 'missing',
            from_id: from?.node_id ?? null,
            to_id: e.to_id,
            retrievability: from ? from.retrievability : null,
          })
        }
        const gaps = [...seen.values()].sort(
          (a, b) =>
            (a.reason === 'missing' ? 0 : 1) - (b.reason === 'missing' ? 0 : 1) ||
            (a.retrievability ?? 0) - (b.retrievability ?? 0) ||
            a.concept_key.localeCompare(b.concept_key),
        )
        const top = gaps.slice(0, 3)
        const warmup = top.map((g) => ({
          concept_key: g.concept_key,
          seconds: Math.round(60 / top.length),
          hint: g.from_id
            ? `回忆：${firstSentence(getNode(g.from_id).body)}`
            : `先用一句话回忆「${g.concept_key}」的定义，再继续看课。`,
        }))
        return { gaps, warmup }
      }),
    plan: (sourceId, mode) =>
      guard(() => {
        const src = getSource(sourceId)
        const own = src.atoms.map((a) => refresh(getNode(`${sourceId}_n${a.ordinal}`)))
        const item = (n: Node): PlanItem => ({
          source_id: n.source_id,
          node_id: n.node_id,
          start_sec: n.start_sec,
          end_sec: n.end_sec,
          summary: firstSentence(n.body),
        })
        const vod = null
        if (mode === 'digest') {
          const seen = new Set<string>()
          const items = own.filter((n) => !seen.has(n.concept_key) && seen.add(n.concept_key)).map(item)
          return { source_id: sourceId, playback_mode: mode, vod_manifest_url: vod, items, skip_ranges: [] }
        }
        if (mode === 'full') return { source_id: sourceId, playback_mode: mode, vod_manifest_url: vod, items: own.map(item), skip_ranges: [] }
        const mastered = new Map(allNodes().filter((n) => n.health === 'solid').map((n) => [n.concept_key, n]))
        const skip_ranges = own
          .filter((n) => n.start_sec != null && n.end_sec != null && mastered.has(n.concept_key))
          .map((n) => {
            const m = mastered.get(n.concept_key)!
            return {
              node_id: n.node_id,
              start_sec: n.start_sec!,
              end_sec: n.end_sec!,
              matched_node_id: m.node_id,
              reason: `已掌握「${n.concept_key}」· 留存 ${Math.round(m.retrievability * 100)}%`,
            }
          })
        const skipped = new Set(skip_ranges.map((r) => r.node_id))
        return {
          source_id: sourceId,
          playback_mode: mode,
          vod_manifest_url: vod,
          items: own.filter((n) => !skipped.has(n.node_id)).map(item),
          skip_ranges,
        }
      }),
    node: (id) => guard(() => refresh(getNode(id))),
    patchNode: (id, body) =>
      guard(() => {
        const n = { ...getNode(id), body }
        nodes.set(id, n)
        return refresh(n)
      }, { failOnError: false }),
    addAnnotation: (id, quote, text) =>
      guard(() => {
        const n = getNode(id)
        const a = { id: uid('a'), quote, text }
        nodes.set(id, { ...n, annotations: [...n.annotations, a] })
        return a
      }, { failOnError: false }),
    deleteAnnotation: (id, aid) =>
      guard(() => {
        const n = getNode(id)
        nodes.set(id, { ...n, annotations: n.annotations.filter((a) => a.id !== aid) })
      }, { failOnError: false }),
    diff: (id, selection) =>
      guard(() => {
        const n = getNode(id)
        const p = {
          preview_id: uid('pv'),
          append: `\n补充：「${selection.slice(0, 40)}」可以换个角度理解——把它放回「${n.concept_key}」的定义里，再举一个具体数值例子验证一次。`,
        }
        previews.set(id, p)
        return { node_id: id, ...p }
      }, { failOnError: false }),
    acceptDiff: (id, previewId) =>
      guard(() => {
        const p = previews.get(id)
        if (!p || p.preview_id !== previewId) throw new ApiError(404, 'preview_not_found')
        previews.delete(id)
        const n = { ...getNode(id) }
        n.body += p.append
        nodes.set(id, n)
        return refresh(n)
      }, { failOnError: false }),
    graph: () => guard(() => ({ nodes: allNodes(), edges: edges() })),
    exportMarkdown: (id) =>
      guard(() => {
        const notes = allNodes().filter((n) => id == null || n.source_id === id)
        const header = ['concept_key', 'health', 'stability', 'next_review_at'] as const
        const fields = header.map((key) => {
          const values = notes.map((n) => n[key])
          return `${key === 'concept_key' ? 'concept' : key}: ${JSON.stringify(values.length === 1 ? values[0] : values)}`
        })
        const sections = notes.map((n) => {
          const src = getSource(n.source_id)
          const parts = [`## ${n.concept_key}`]
          if (n.start_sec != null) {
            const label = `${clock(n.start_sec)}–${clock(n.end_sec)}`
            const url = src.meta.url && new URL(src.meta.url)
            if (url) url.searchParams.set('t', String(n.start_sec))
            parts.push(url ? `[${label}](<${url}>)` : label)
          }
          parts.push(n.body)
          const keys = src.atoms[n.ordinal].requires
          if (keys.length) parts.push('先修：' + keys.map((key) => `[[${key}]]`).join(' · '))
          for (const a of n.annotations) parts.push(`> [!note] L1 页边批注\n${a.quote}\n\n${a.text}`.replaceAll('\n', '\n> '))
          return parts.join('\n\n')
        })
        return new Blob([['---', ...fields, '---', '', sections.join('\n\n'), ''].join('\n')], { type: 'text/markdown;charset=utf-8' })
      }),
    due: (limit = 20) =>
      guard(() => {
        const items = allNodes()
          .filter((n) => Date.parse(n.next_review_at) <= Date.now())
          .sort((a, b) => a.retrievability - b.retrievability || a.next_review_at.localeCompare(b.next_review_at) || a.node_id.localeCompare(b.node_id))
        return { items: items.slice(0, limit), total: items.length }
      }),
    startVoice: (limit = 20) =>
      guard(() => {
        const due = allNodes()
          .filter((n) => Date.parse(n.next_review_at) <= Date.now())
          .sort((a, b) => a.retrievability - b.retrievability)
          .slice(0, limit)
        const session_id = uid('vs')
        voiceSessions.set(session_id, new Set(due.map((n) => n.node_id)))
        return {
          session_id,
          livekit_url: null,
          livekit_token: null,
          script: due.map((n) => ({
            source_id: n.source_id,
            node_id: n.node_id,
            start_sec: n.start_sec,
            prompt: `请解释〈${n.concept_key}〉`,
            explanation: firstSentence(n.body),
          })),
        }
      }),
    rate: (id, input) =>
      guard(() => {
        const node = refresh(getNode(id))
        if ('rating' in input) return { mode: 'note' as const, rating: input.rating, quality: null, node: applyRating(node, input.rating, 'note') }
        const session = voiceSessions.get(input.session_id)
        if (!session?.has(id)) throw new ApiError(404, 'session_item_not_found')
        if (me.voice_used_sec + input.seconds > me.voice_limit_sec) throw new ApiError(429, 'quota_exceeded')
        const q = input.transcript.trim() ? quality(node.body, input.transcript) : 0
        const rating = (q < 0.25 ? 1 : q < 0.5 ? 2 : q < 0.85 ? 3 : 4) as Rating
        me.voice_used_sec += input.seconds
        session.delete(id)
        return { mode: 'voice' as const, rating, quality: q, node: applyRating(node, rating, 'voice') }
      }, { failOnError: false }),
    summary: (days = 7) =>
      guard(() => {
        const since = Date.now() - days * DAY
        const recent = logs.filter((l) => l.at >= since)
        const seededHistory = demo === 'empty' ? 0 : 9
        return {
          days,
          review_count: recent.length + seededHistory,
          distinct_nodes: new Set(recent.map((l) => l.node_id)).size + (seededHistory ? 6 : 0),
          again_count: recent.filter((l) => l.rating === 1).length + (seededHistory ? 1 : 0),
          voice_count: recent.filter((l) => l.mode === 'voice').length + (seededHistory ? 2 : 0),
        }
      }),
    search: (q, limit = 20) =>
      guard(() => {
        const query = norm(q)
        if (!query) throw new ApiError(422, 'q_required')
        const qt = tokenize(query)
        const cosine = (text: string) => {
          const tf = new Map<string, number>()
          for (const t of tokenize(text)) tf.set(t, (tf.get(t) ?? 0) + 1)
          const qv = new Map<string, number>()
          for (const t of qt) qv.set(t, (qv.get(t) ?? 0) + 1)
          let dot = 0
          for (const [t, v] of qv) dot += v * (tf.get(t) ?? 0)
          const mag = (m: Map<string, number>) => Math.sqrt([...m.values()].reduce((s, v) => s + v * v, 0))
          return dot ? dot / (mag(qv) * mag(tf)) : 0
        }
        const snippet = (text: string) => {
          const i = norm(text).indexOf(query.slice(0, 4))
          const start = Math.max(0, (i < 0 ? 0 : i) - 18)
          return (start ? '…' : '') + text.slice(start, start + 72) + (start + 72 < text.length ? '…' : '')
        }
        const hits: SearchHit[] = []
        for (const n of allNodes()) {
          const src = sources.get(n.source_id)!
          const atom = src.atoms[n.ordinal]
          const channels: [SearchHit['channel'], string][] = [
            ['source', `${src.meta.title} ${atom?.body ?? ''}`],
            ['node', [n.body, ...n.annotations.map((a) => a.text)].join(' ')],
          ]
          let best: SearchHit | null = null
          for (const [channel, text] of channels) {
            const score = 0.6 * (norm(text).includes(query) ? 1 : 0) + 0.4 * cosine(text)
            if (score > 0 && (!best || score > best.score)) {
              best = { source_id: n.source_id, node_id: n.node_id, start_sec: n.start_sec, channel, score, snippet: snippet(channel === 'source' ? atom?.body ?? text : text) }
            }
          }
          if (best) hits.push(best)
        }
        hits.sort((a, b) => b.score - a.score || a.node_id.localeCompare(b.node_id))
        return { hits: hits.slice(0, limit) }
      }),
    tutorUrl: (sid) => `mock://tutor/${sid}`,
  }
}
