// Wave 1B (V14-18..28) additive learning surface. Every endpoint here is optional
// for old clients; the wire shapes follow the frozen v1.4.0 contract §3. This module
// is only imported by lazy views so it never grows the cold-start entry bundle.
import { ApiError, createTransport } from './http'
import type { Locator } from './v3_reader'

const env = import.meta.env
const base = env.VITE_LUMINA_API_BASE ?? (env.PROD ? '' : '/api')
const rawUser = new URLSearchParams(location.search).get('user') ?? env.VITE_LUMINA_USER ?? 'demo'
const transport = createTransport(base, rawUser)
const enc = encodeURIComponent

/** V14-18 native origin attached to a derived atom (source_id XOR doc_id). */
export interface OriginV1 {
  v: 1
  source_id: string | null
  doc_id: string | null
  locator: Locator
  rev: number | string
  excerpt: string
  page?: number
  utf16_start?: number
  utf16_end?: number
}

/** `POST /v3/origin/check`: exact rev/coordinates/excerpt match, never an approximate jump. */
export interface OriginCheck {
  ok: boolean
  detail?: 'stale_origin' | string
  reason?: string
}

/** V14-19 card draft (bounded studio work; never a node until confirmed). */
export interface DraftCard {
  front: string
  back: string
  tag?: string
}

export interface CardDraft {
  id: string
  title: string
  rev: number
  status: string
  studio_kind?: string
  content: { cards: DraftCard[] }
  card_draft?: { origin?: OriginV1 | null; created_at?: string } | null
  origin?: OriginV1 | null
  lint?: unknown
  confirmable?: boolean
  created_at?: string
  updated_at?: string
}

/** V14-21 same-source outbound preview (zero model calls, zero quota). */
export interface OutboundPreview {
  context_hash: string
  chars: number
  images: number
  speech_chars: number
  service: string
  version: string
  purpose: string
}

/** V14-28 first-week activation projection. */
export interface Activation {
  activated: boolean
  eligible: boolean
  unknown: boolean
  first_paid_at: string | null
  window_end: string | null
  own_material_answer_count: number
  reporting_enabled: boolean
}

export interface TranscribeResult {
  source_id: string
  derived_source_id: string
  page: number
  saved_as: 'transcribed' | string
  review_required: boolean
}

export const v14 = {
  /** V14-18: re-read target rev/coords/excerpt; only an exact match may navigate. */
  async resolveOrigin(origin: OriginV1): Promise<OriginCheck> {
    try {
      return await transport.call<OriginCheck>('POST', '/v3/origin/check', { origin })
    } catch (e) {
      // The real backend reports a stale origin as 409 {detail:'stale_origin', reason}.
      if (e instanceof ApiError && e.status === 409) {
        const body = e.body as { detail?: unknown; reason?: unknown } | null
        if (body?.detail === 'stale_origin') {
          return { ok: false, detail: 'stale_origin',
            ...(typeof body.reason === 'string' ? { reason: body.reason } : {}) }
        }
      }
      throw e
    }
  },

  /** V14-19: drafts are bounded `kind=studio, origin=studio` works, never nodes/FSRS cards. */
  async createDraft(body: { title?: string; cards: DraftCard[]; origin: OriginV1 | null }): Promise<CardDraft> {
    return transport.call<CardDraft>('POST', '/v3/studio/card-drafts', {
      ...(body.title ? { title: body.title } : {}),
      cards: body.cards.map((c) => ({ front: c.front, back: c.back, tag: c.tag ?? '' })),
      origin: body.origin ?? {},
    })
  },
  async drafts(): Promise<{ items: CardDraft[] }> {
    const res = await transport.call<{ items: Array<Partial<CardDraft>> }>('GET', '/v3/studio/artifacts')
    // There is no separate draft list route: card drafts are Studio works carrying `card_draft`.
    const rows = (res.items ?? []).filter((item) => Boolean(item.card_draft))
    const items = await Promise.all(rows.map(async (item) => {
      try {
        const full = await transport.call<CardDraft>('GET', `/v3/studio/artifacts/${enc(item.id ?? '')}`)
        return full.card_draft ? full : null
      } catch {
        return null
      }
    }))
    return { items: items.filter((item): item is CardDraft => item !== null) }
  },
  patchDraft: (id: string, body: { base_rev: number; cards: DraftCard[]; title?: string }) =>
    transport.call<CardDraft>('PATCH', `/v3/studio/card-drafts/${enc(id)}`, {
      base_rev: body.base_rev,
      cards: body.cards.map((c) => ({ front: c.front, back: c.back, tag: c.tag ?? '' })),
      ...(body.title ? { title: body.title } : {}),
    }),
  removeDraft: (id: string) => transport.call<void>('DELETE', `/v3/studio/artifacts/${enc(id)}`),
  /** Confirmation reuses the existing Studio enroll-fsrs path; the server blocks missing origin. */
  confirmDraft: (id: string, indices?: number[]) =>
    transport.call<{ source_id: string; enrolled: number; already_enrolled: boolean; rev: number; lint?: unknown }>(
      'POST', `/v3/studio/artifacts/${enc(id)}/enroll-fsrs`, indices?.length ? { indices } : {},
    ),

  /** V14-21: preview the exact outbound material; execution must echo context_hash. */
  outboundPreview(body: {
    purpose: string; source_refs?: string[]; target?: string; query?: string; scope?: string
    source?: string; upload_ids?: string[]; grant_ids?: string[]; web_search?: boolean; annotation_id?: string
  }) {
    const payload: Record<string, unknown> = { purpose: body.purpose }
    if (body.source_refs?.length) payload.source_refs = body.source_refs
    if (body.target) payload.target = body.target
    if (body.query) payload.query = body.query
    if (body.scope) payload.scope = body.scope
    if (body.source) payload.source = body.source
    if (body.upload_ids?.length) payload.upload_ids = body.upload_ids
    if (body.grant_ids?.length) payload.grant_ids = body.grant_ids
    if (body.web_search) payload.web_search = true
    if (body.annotation_id) payload.annotation_id = body.annotation_id
    return transport.call<OutboundPreview>('POST', '/v3/ai/outbound-preview', payload)
  },

  /** V14-24: explicit image-page import for scanned PDFs (no silent OCR). */
  async imagePdf(file: File, title?: string): Promise<{ source_id: string; title?: string; capabilities?: { image_mode?: boolean; text_layer?: boolean } }> {
    const body = new FormData()
    body.append('kind', 'pdf')
    body.append('file', file)
    if (title) body.append('title', title)
    const res = await fetch(base + '/v3/sources/image-pdf', {
      method: 'POST', body,
      headers: transport.token ? { Authorization: 'Bearer ' + transport.token } : { 'X-User-Id': rawUser },
    })
    if (!res.ok) {
      const data = await res.json().catch(() => null)
      throw new ApiError(res.status, data?.detail ?? res.statusText, data)
    }
    return res.json()
  },

  /** V14-24: single-box visual transcript saved as a derived「AI 转写·待核对」source. */
  visionTranscribe: (sourceId: string, page: number, text: string) =>
    transport.call<TranscribeResult>('POST', `/v3/sources/${enc(sourceId)}/transcribe`, { page, text }),

  /** V14-28: local first-week activation; reporting stays opt-in and off by default. */
  activation: () => transport.call<Activation>('GET', '/v3/activation'),
  setActivationReporting: (enabled: boolean) =>
    transport.call<{ reporting_enabled: boolean }>('POST', '/v3/activation/reporting', { enabled }),
}

/** V14-26 permanently-free offline exports (no membership, no quota reservation). */
export async function downloadWorkExport(workId: string, kind: 'selftest.html' | 'anki.tsv'): Promise<void> {
  const res = await transport.request('GET', `/v3/studio/works/${enc(workId)}/export-${kind}`)
  const blob = await res.blob()
  const disposition = res.headers.get('Content-Disposition') ?? ''
  const star = disposition.match(/filename\*=UTF-8''([^;]+)/i)
  const plain = disposition.match(/filename="?([^";]+)"?/i)
  const fallback = kind === 'selftest.html' ? 'selftest.html' : 'anki.tsv'
  const filename = star ? decodeURIComponent(star[1]) : plain ? plain[1] : fallback
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
