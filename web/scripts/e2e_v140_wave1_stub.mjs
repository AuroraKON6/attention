// Contract-stub HTTP server for e2e_v140_wave1.mjs: serves the real web/dist build and
// answers the frozen v1.4.0 Wave 1B wire shapes (V14-18..29) without any external model.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
export const webDir = resolve(here, '..')
const distDir = join(webDir, 'dist')
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.mp4': 'video/mp4',
  '.wasm': 'application/wasm', '.mjs': 'text/javascript; charset=utf-8',
}
const now = () => new Date().toISOString()
const hash64 = (value) => createHash('sha256').update(String(value)).digest('hex')
const TOKEN = 'wave1b-token'
const LONG_FRONT = '导数刻画瞬时变化率。'.repeat(60)

function seed() {
  const authUser = {
    user_id: 'u1', username: 'u1', email: 'u1@attention.test', phone: null, display_name: '测试学员',
    role: 'user', is_test: true, plan: 'pro', plan_until: '2027-01-01T00:00:00Z', ai_unlimited: false,
  }
  const docMarkdown = '## 导数笔记\n\n导数刻画函数在某一点的瞬时变化率。可导一定连续。'
  const doc = {
    id: 'doc_1', parent_id: null, kind: 'note', title: '导数笔记', tags: ['数学'], rev: 1, updated_at: now(),
    ai_excluded: 0, effective_ai_excluded: 0, markdown: docMarkdown, breadcrumbs: [{ id: 'doc_1', title: '导数笔记' }],
  }
  const src = {
    source_id: 'src_1', kind: 'article', title: '导数原文', url: null, origin: 'provided', compiled: true,
    unit_count: 1, reader_rev: 1, ownership: 'private', snapshot_hash: 'snap_1', resume: null,
    provider: null, has_timeline: false,
    capabilities: { text_layer: true, timeline: false, seek: false, attach_image: false, image_mode: false },
  }
  const badCard = { front: LONG_FRONT, back: '导数刻画瞬时变化率。', tag: '' }
  const cardDraft = (id, title, cards, origin) => ({
    schema_version: 2, id, studio_kind: 'flashcards', title, mode: 'local', status: 'draft', rev: 1,
    source_refs: origin?.source_id ? ['src:' + origin.source_id] : [], source_count: origin?.source_id ? 1 : 0,
    created_at: now(), updated_at: now(), summary: '', config_json: {}, outline_json: null,
    content: { cards }, content_rev: 1, estimated_calls: 0, actual_calls: 0, error: null,
    card_draft: { origin: origin ?? null, created_at: now() },
  })
  const due = [
    {
      node_id: 'n1', source_id: 'src_1', start_sec: null, ordinal: 0, concept_key: '瞬时变化率',
      body: '导数刻画函数在某一点的瞬时变化率。', end_sec: null, annotations: [],
      stability: 2.1, difficulty: 4.2, last_rating: 3, last_review_at: '2026-12-20T00:00:00Z',
      next_review_at: '2026-12-26T00:00:00Z', retrievability: 0.91, health: 'solid',
      schedule_rev: 0, preview_days: { 1: 1, 2: 2, 3: 3, 4: 4 },
      origin: {
        v: 1, source_id: 'src_1', doc_id: null, locator: { type: 'article', block_id: '0' },
        rev: 'snap_1', excerpt: '导数刻画函数在某一点的瞬时变化率。', page: null, utf16_start: 0, utf16_end: 16,
      },
    },
    {
      node_id: 'n2', source_id: 'src_1', start_sec: null, ordinal: 0, concept_key: '连续与可导',
      body: '可导一定连续。', end_sec: null, annotations: [],
      stability: 1.2, difficulty: 5.0, last_rating: 2, last_review_at: '2026-12-19T00:00:00Z',
      next_review_at: '2026-12-26T00:00:00Z', retrievability: 0.80, health: 'fading',
      schedule_rev: 2, preview_days: { 1: 1, 2: 2, 3: 3, 4: 4 }, origin: null,
    },
  ]
  return {
    authUser, docs: { doc_1: doc }, sources: [src],
    annotations: [], originStale: true,
    works: {
      draft_bad: cardDraft('draft_bad', '缺出处草稿', [badCard, badCard], null),
      art_flash: {
        id: 'art_flash', studio_kind: 'flashcards', title: '导数闪卡', mode: 'local', status: 'ready', rev: 2,
        schema_version: 2, source_refs: ['doc:doc_1'], source_count: 1, created_at: now(), updated_at: now(),
        summary: '', content: { cards: [{ front: '导数刻画____变化率。', back: '瞬时', tag: '' }] },
        content_rev: 1, estimated_calls: 0, actual_calls: 0, error: null, config_json: {}, outline_json: null,
        progress_json: null, enrollments: [], note_save: null,
      },
    },
    due, studyRev: 3,
    study: { mode: 'free', minutes: 120, tz: 'Asia/Shanghai', source_ids: [], reminder: null, recall: true,
      daily_new_limit: 20, review_seconds_estimate: 45 },
    activation: {
      activated: true, eligible: true, unknown: false, first_paid_at: '2026-12-01T00:00:00Z',
      own_material_answer_count: 3, reporting_enabled: false, window_end: '2026-12-08T00:00:00Z',
    },
    agentMode: false, staleOnce: true, previewHashes: [], lastPreviewHash: '', previewSeq: 0,
    requests: [], bad: [], exports: [], draftSeq: 0, annotSeq: 0, rateCalls: [], enrollCalls: [],
    seasonRedeem: [], byokRedeem: [], seasonCancel: [], reportingCalls: [], docPatches: [],
  }
}

function send(res, status, body, headers = {}) {
  if (typeof body === 'string' || Buffer.isBuffer(body)) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers })
    res.end(body)
  } else {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
    res.end(JSON.stringify(body))
  }
}

export async function startStubServer() {
  const state = seed()
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = decodeURIComponent(url.pathname)
      if (pathname === '/me' || pathname.startsWith('/v3/') || pathname.startsWith('/auth/') || pathname.startsWith('/reviews/')) {
        let raw = ''
        for await (const chunk of req) raw += chunk
        let body = {}
        try { body = raw ? JSON.parse(raw) : {} } catch { body = {} }
        const query = Object.fromEntries(url.searchParams)
        const method = req.method || 'GET'
        const auth = req.headers.authorization === 'Bearer ' + TOKEN
        state.requests.push({ method, pathname, query, body, auth })
        const reply = (status, data, headers) => send(res, status, data, headers)
        const notFound = () => { state.bad.push(`${method} ${pathname}`); return reply(404, { detail: 'not_found' }) }

        if (method === 'GET' && pathname === '/auth/config') {
          return reply(200, {
            auth_required: true, channels: ['email', 'phone'], dev_otp: false, smtp_configured: false,
            sms_configured: false, password_login_enabled: true, otp_login_enabled: true,
            allow_self_register: true, test_accounts: [],
          })
        }
        if (method === 'GET' && pathname === '/auth/me') {
          return auth ? reply(200, { user: state.authUser }) : reply(401, { detail: 'unauthorized' })
        }
        if (method === 'POST' && pathname === '/auth/logout') return reply(200, { ok: true })
        if (method === 'POST' && pathname === '/auth/season/redeem') {
          state.seasonRedeem.push(body)
          const until = new Date(Date.parse('2026-12-26T00:00:00Z') + 90 * 86400_000).toISOString().replace('.000', '')
          state.authUser = { ...state.authUser, plan: 'pro', plan_until: until }
          return reply(200, { ok: true, user: state.authUser, plan_until: until, repeated: false,
            first_paid_at: state.activation.first_paid_at })
        }
        if (method === 'POST' && pathname === '/auth/byok/redeem') {
          state.byokRedeem.push(body)
          return reply(200, { ok: true, byok_unlocked: true, byok_unlocked_at: now(), user: state.authUser })
        }
        if (method === 'POST' && pathname === '/auth/season/cancel') {
          state.seasonCancel.push(body)
          state.authUser = { ...state.authUser, plan: 'free', plan_until: null }
          return reply(200, { ok: true, user: state.authUser, feedback_recorded: typeof body.reason === 'string',
            cancelled_until: null })
        }

        if (!auth && pathname !== '/me') return reply(401, { detail: 'unauthorized' })
        if (method === 'GET' && pathname === '/me') {
          return reply(200, {
            user_id: 'u1', plan: state.authUser.plan, quota_month: '2026-12', voice_limit_sec: 600,
            voice_used_sec: 0, ai_unlimited: false, avatar: { vrm_url: '', voice_id: '', persona: { name: '林溪', style: '温和' } },
            plan_until: state.authUser.plan_until, ai_used: 0, ai_limit: 100, ai_day: '2026-12-26',
            storage_bytes: 0, storage_limit_bytes: 1073741824,
          })
        }
        if (method === 'GET' && pathname === '/v3/entitlements') {
          return reply(200, {
            plan: state.authUser.plan === 'pro' ? 'pro_month' : 'free', plan_until: state.authUser.plan_until,
            storage_bytes: 0, storage_limit_bytes: 1073741824, ai_used: 0, ai_limit: 100, ai_day: '2026-12-26',
            ai_unlimited: false, features: { multiple_sources: true, deep_model: true },
          })
        }
        const doc = pathname.match(/^\/v3\/documents\/([^/]+)$/)
        if (doc && method === 'GET') {
          const row = state.docs[doc[1]]
          return row ? reply(200, { ...row, effective_ai_excluded: row.ai_excluded ?? 0 }) : notFound()
        }
        if (doc && method === 'PATCH') {
          const row = state.docs[doc[1]]
          if (!row) return notFound()
          if (body.base_rev !== row.rev) return reply(409, { detail: 'revision_conflict', rev: row.rev })
          state.docPatches.push({ id: doc[1], body })
          Object.assign(row, { rev: row.rev + 1, updated_at: now(), ...(body.ai_excluded != null ? { ai_excluded: body.ai_excluded } : {}) })
          if (typeof body.markdown === 'string') row.markdown = body.markdown
          if (typeof body.title === 'string') row.title = body.title
          return reply(200, { ...row, effective_ai_excluded: row.ai_excluded ?? 0 })
        }
        if (/^\/v3\/documents\/[^/]+\/(links|backlinks)$/.test(pathname) && method === 'GET') {
          return reply(200, { items: [], next_cursor: null })
        }
        if (method === 'GET' && pathname === '/v3/documents') {
          const rows = Object.values(state.docs).map(({ markdown: _m, breadcrumbs: _b, ...meta }) => meta)
          return reply(200, { items: rows, next_cursor: null })
        }
        if (method === 'GET' && pathname === '/v3/documents/suggest') return reply(200, { items: [], next_cursor: null })
        if (method === 'GET' && pathname === '/v3/tags') return reply(200, { items: [], next_cursor: null })
        if (method === 'GET' && pathname === '/v3/sources') {
          return reply(200, { items: state.sources.map(({ snapshot_hash: _s, resume: _r, capabilities: _c, ...item }) => item), next_cursor: null })
        }
        const ink = pathname.match(/^\/v3\/sources\/([^/]+)\/ink\/(\d+)$/)
        if (ink && (method === 'GET' || method === 'PUT')) {
          const page = Number(ink[2])
          if (method === 'PUT') state.sources.find((s) => s.source_id === ink[1]).reader_rev += 1
          const row = state.sources.find((s) => s.source_id === ink[1])
          return reply(200, { reader_rev: row?.reader_rev ?? 1, page, client_id: null, strokes: body.strokes ?? [] })
        }
        const srcMatch = pathname.match(/^\/v3\/sources\/([^/]+)(?:\/(units|resume|file))?$/)
        if (srcMatch) {
          const row = state.sources.find((s) => s.source_id === srcMatch[1])
          if (!row) return notFound()
          if (srcMatch[2] === 'units' && method === 'GET') {
            return reply(200, { items: [{ node_id: 'n1', ordinal: 0, kind: 'paragraph',
              body: '导数刻画函数在某一点的瞬时变化率。可导一定连续。',
              locator: { type: 'article', block_id: '0' } }], next_cursor: null })
          }
          if (srcMatch[2] === 'resume' && method === 'PATCH') {
            row.reader_rev += 1
            row.resume = { node_id: body.node_id, locator: body.locator }
            return reply(200, { reader_rev: row.reader_rev, resume: row.resume })
          }
          if (!srcMatch[2] && method === 'GET') return reply(200, row)
        }
        if (method === 'GET' && pathname === '/v3/annotations') {
          return reply(200, { items: state.annotations.filter((a) => !query.source_id || a.source_id === query.source_id), next_cursor: null })
        }
        if (method === 'POST' && pathname === '/v3/annotations') {
          state.annotSeq += 1
          const ann = { id: 'ann_' + state.annotSeq, source_id: body.source_id, node_id: body.node_id,
            anchor: body.anchor, quote: body.quote ?? '', comment: body.comment ?? '',
            intent: body.intent ?? 'highlight', markdown: '> ' + (body.quote ?? '') }
          state.annotations.push(ann)
          return reply(200, ann)
        }
        if (method === 'POST' && pathname === '/v3/origin/check') {
          return reply(200, state.originStale
            ? { ok: false, detail: 'stale_origin', reason: 'rev' }
            : { ok: true })
        }
        if (method === 'GET' && pathname === '/reviews/due') {
          return reply(200, { items: state.due, total: state.due.length, overdue_total: 2,
            daily_new_remaining: 0, estimated_minutes: 3 })
        }
        if (method === 'GET' && pathname === '/reviews/calendar') {
          return reply(200, { range: query.range || 'month', anchor: query.anchor || '2026-12-26',
            today: '2026-12-26', start: '2026-12-01', end: '2026-12-31', tz: 'Asia/Shanghai',
            summary: { due: 2, overdue: 2, done: 0, scheduled: 0 }, days: [],
            months: [{ month: 12, due: 2, done: 0, scheduled: 0 }] })
        }
        const rate = pathname.match(/^\/reviews\/([^/]+)\/rate$/)
        if (rate && method === 'POST') {
          state.rateCalls.push({ node_id: rate[1], body })
          const row = state.due.find((item) => item.node_id === rate[1])
          const extra = body.intent === 'extra_practice'
          if (!extra && row) row.schedule_rev += 1
          return reply(200, { mode: 'note', rating: body.rating, quality: null,
            node: row ? { ...row, schedule_rev: extra ? row.schedule_rev : row.schedule_rev } : {},
            schedule_rev: row?.schedule_rev ?? 0, preview_days: { 1: 1, 2: 2, 3: 3, 4: 4 },
            ...(extra ? { sched_rating: null } : {}) })
        }
        if (method === 'GET' && pathname === '/reviews/summary') {
          return reply(200, { days: 7, review_count: 0, distinct_nodes: 0, again_count: 0, voice_count: 0 })
        }
        if (method === 'GET' && pathname === '/v3/ai/capabilities') {
          return reply(200, { configured: true, provider: 'bailian', chat_model: 'qwen4-max',
            chat_models: [{ id: 'qwen4-max', tag: '云端' }], vision_enabled: true, tts_enabled: false,
            embedding_enabled: false, ai_mode: state.agentMode ? 'relay' : 'custom',
            agent_available: state.agentMode, agent_route: state.agentMode ? 'relay' : 'none',
            text_configured: true, image_configured: false, tts_configured: false })
        }
        if (method === 'POST' && pathname === '/v3/ai/outbound-preview') {
          state.previewSeq += 1
          const contextHash = hash64(`${body.purpose}:${body.query ?? ''}:${state.previewSeq}`)
          state.lastPreviewHash = contextHash
          state.previewHashes.push(contextHash)
          return reply(200, { context_hash: contextHash, chars: String(body.query ?? '').length,
            images: body.purpose === 'vision' ? 1 : 0, speech_chars: 0, service: 'bailian/qwen4-max',
            version: 'outbound:1:live_index', purpose: body.purpose })
        }
        if (method === 'GET' && pathname === '/v3/search') {
          return reply(200, { hits: [{ channel: 'source', score: 1, title: '导数原文',
            snippet: '导数刻画函数在某一点的瞬时变化率。',
            target: { source_id: 'src_1', node_id: 'n1', start_sec: null, locator: { type: 'article', block_id: '0' } } }] })
        }
        if (method === 'POST' && pathname === '/v3/search/ask') {
          if (state.staleOnce) {
            state.staleOnce = false
            return reply(409, { detail: 'outbound_preview_stale' })
          }
          const answer = '导数刻画函数在某一点的瞬时变化率。[1] 这是一句没有证据支撑的推测。'
          const citations = [{ index: 1, title: '导数原文', snippet: '导数刻画函数在某一点的瞬时变化率。',
            channel: 'source', passage: '导数刻画函数在某一点的瞬时变化率。',
            segments: [{ target: { source_id: 'src_1', node_id: 'n1' }, start: 0, end: 16, text: '导数刻画函数在某一点的瞬时变化率。' }],
            target: { source_id: 'src_1', node_id: 'n1', start_sec: null, locator: { type: 'article', block_id: '0' } } }]
          return reply(200, { answer, mode: 'model', provider: 'bailian', model: 'qwen4-max', citations, hits: [],
            coverage: { included_pages: [1], uncovered_pages: [2], truncated: true } })
        }
        if (method === 'POST' && pathname === '/v3/agent/ask/stream') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' })
          const ev = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          const citations = [{ index: 1, title: '导数原文', snippet: '导数刻画函数在某一点的瞬时变化率。',
            channel: 'source', passage: '导数刻画函数在某一点的瞬时变化率。',
            segments: [{ target: { source_id: 'src_1', node_id: 'n1' }, start: 0, end: 16, text: '导数刻画函数在某一点的瞬时变化率。' }],
            target: { source_id: 'src_1', node_id: 'n1', start_sec: null, locator: { type: 'article', block_id: '0' } } }]
          ev('meta', { mode: 'model', model: 'qwen4-max', citations, run_id: 'run_agent_1' })
          ev('delta', { text: '导数刻画瞬时变化率。[1] 越界[9] 未知[2] 半截[3' })
          await new Promise((r) => setTimeout(r, 900))
          ev('delta', { text: '。' })
          ev('done', { answer: '导数刻画瞬时变化率。[1] 越界[9] 未知[2] 半截[3。', mode: 'model',
            provider: 'bailian', model: 'qwen4-max', citations, hits: [], run_id: 'run_agent_1',
            coverage: { included_pages: [1], uncovered_pages: [2], truncated: true } })
          return res.end()
        }
        // ---- Studio (V14-19 card drafts + V14-26 exports) ----
        if (method === 'GET' && pathname === '/v3/studio/sources') {
          return reply(200, { items: [{ ref: 'doc:doc_1', kind: 'note', title: '导数笔记', chars: 40, updated_at: null }] })
        }
        if (method === 'GET' && pathname === '/v3/studio/artifacts') {
          const items = Object.values(state.works).map(({ content: _c, source_refs: _r, ...item }) => item)
          return reply(200, { items })
        }
        if (method === 'POST' && pathname === '/v3/studio/card-drafts') {
          state.draftSeq += 1
          const id = 'draft_' + state.draftSeq
          const work = {
            schema_version: 2, id, studio_kind: 'flashcards', title: body.title || '选区卡片', mode: 'local',
            status: 'draft', rev: 1, source_refs: body.origin?.source_id ? ['src:' + body.origin.source_id] : [],
            source_count: body.origin?.source_id ? 1 : 0, created_at: now(), updated_at: now(), summary: '',
            config_json: {}, outline_json: null, content: { cards: body.cards }, content_rev: 1,
            estimated_calls: 0, actual_calls: 0, error: null,
            card_draft: { origin: body.origin ?? null, created_at: now() },
          }
          state.works[id] = work
          return reply(201, work)
        }
        const cdpatch = pathname.match(/^\/v3\/studio\/card-drafts\/([^/]+)$/)
        if (cdpatch && method === 'PATCH') {
          const work = state.works[cdpatch[1]]
          if (!work) return notFound()
          if (body.base_rev !== work.rev) return reply(409, { detail: 'revision_conflict', rev: work.rev })
          work.content = { cards: body.cards }
          work.rev += 1
          work.content_rev = (work.content_rev || 1) + 1
          return reply(200, work)
        }
        const art = pathname.match(/^\/v3\/studio\/artifacts\/([^/]+)$/)
        if (art && method === 'GET') return state.works[art[1]] ? reply(200, state.works[art[1]]) : notFound()
        if (art && method === 'DELETE') {
          if (!state.works[art[1]]) return notFound()
          delete state.works[art[1]]
          res.writeHead(204)
          return res.end()
        }
        const enroll = pathname.match(/^\/v3\/studio\/artifacts\/([^/]+)\/enroll-fsrs$/)
        if (enroll && method === 'POST') {
          if (!state.works[enroll[1]]) return notFound()
          state.enrollCalls.push({ id: enroll[1], body })
          return reply(201, { source_id: 'enr_' + enroll[1], enrolled: body.indices?.length ?? 1,
            already_enrolled: false, rev: 2, lint: [] })
        }
        const work = pathname.match(/^\/v3\/studio\/works\/([^/]+)$/)
        if (work && method === 'GET') return state.works[work[1]] ? reply(200, state.works[work[1]]) : notFound()
        const exp = pathname.match(/^\/v3\/studio\/works\/([^/]+)\/export-(selftest\.html|anki\.tsv)$/)
        if (exp && method === 'GET') {
          if (!state.works[exp[1]]) return notFound()
          state.exports.push({ id: exp[1], kind: exp[2] })
          if (exp[2] === 'selftest.html') {
            return reply(200, '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><h1>导数闪卡</h1>',
              { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': 'attachment; filename="selftest.html"' })
          }
          return reply(200, '#separator:tab\n#html:true\n导数刻画____变化率。\t瞬时\tPDF · 第 1 页\n',
            { 'Content-Type': 'text/tab-separated-values; charset=utf-8', 'Content-Disposition': 'attachment; filename="cards.tsv"' })
        }
        // ---- V14-23 settings + V14-28 activation ----
        if (method === 'GET' && pathname === '/v3/study/settings') {
          return reply(200, { settings: state.study, rev: state.studyRev })
        }
        if (method === 'PATCH' && pathname === '/v3/study/settings') {
          if (body.base_rev !== state.studyRev) return reply(409, { detail: 'revision_conflict', rev: state.studyRev })
          state.study = { ...state.study, ...body }
          delete state.study.base_rev
          state.studyRev += 1
          return reply(200, { settings: state.study, rev: state.studyRev })
        }
        if (method === 'GET' && pathname === '/v3/activation') return reply(200, state.activation)
        if (method === 'POST' && pathname === '/v3/activation/reporting') {
          state.reportingCalls.push(body)
          state.activation = { ...state.activation, reporting_enabled: body.enabled === true }
          return reply(200, { reporting_enabled: body.enabled === true })
        }
        return notFound()
      }
      const rel = pathname === '/' || pathname === '/index.html' ? 'index.html' : pathname.replace(/^\/+/, '')
      if (rel.includes('..')) return send(res, 403, 'forbidden')
      const file = join(distDir, rel)
      if (!existsSync(file)) {
        if (!extname(rel)) return send(res, 200, readFileSync(join(distDir, 'index.html')), { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' })
        state.bad.push(`GET ${pathname}`)
        return send(res, 404, 'not_found')
      }
      return send(res, 200, readFileSync(file), { 'Content-Type': MIME[extname(rel).toLowerCase()] || 'application/octet-stream', 'Cache-Control': rel === 'index.html' ? 'no-store' : 'public, max-age=3600' })
    } catch (err) {
      send(res, 500, { detail: String(err?.message || err) })
    }
  })
  await new Promise((resolveStart, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveStart) })
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    state,
    async close() { await new Promise((r) => server.close(r)) },
  }
}
