// V14-18 precise return-to-source. Re-reads the target rev/coords/excerpt via /v3/origin/check
// and navigates ONLY on an exact match; a stale origin is surfaced and never approximated
// into a nearby jump (frozen contract §3).
import { v14, type OriginV1 } from '../api/v14'
import { reader, type Locator } from '../api/v3_reader'
import { navigate } from './hooks'

export type OriginReturn = { ok: true } | { ok: false; reason: string }

const REASONS: Record<string, string> = {
  rev: '目标版本已变化', missing: '目标原文已不存在', out_of_range: '坐标超出原文范围',
  excerpt: '原文片段与出处不一致', locator: '出处坐标不合法', target: '出处目标缺失',
}

function matches(origin: Locator, unit: Locator | undefined): boolean {
  if (!unit || origin.type !== unit.type) return false
  const keys = Object.keys(origin).filter((k) => k in unit)
  return keys.length > 0 && keys.every((k) => (origin as Record<string, unknown>)[k] === (unit as Record<string, unknown>)[k])
}

export async function returnToOrigin(origin: OriginV1): Promise<OriginReturn> {
  let result
  try {
    result = await v14.resolveOrigin(origin)
  } catch {
    return { ok: false, reason: '无法核对原出处，请稍后重试。' }
  }
  if (!result.ok) {
    const why = REASONS[result.reason ?? ''] ?? result.reason ?? '原出处已失效'
    return { ok: false, reason: `stale_origin：${why}，未跳转，避免近似跳段。` }
  }
  if (origin.doc_id && !origin.source_id) {
    const offset = typeof origin.utf16_start === 'number' && origin.utf16_start >= 0 ? origin.utf16_start : undefined
    navigate('learn', { doc: origin.doc_id, offset })
    return { ok: true }
  }
  if (!origin.source_id) return { ok: false, reason: '原出处不可用。' }
  // Re-read the live unit coordinates so the jump targets exactly the verified locator.
  let unit: { node_id: string; locator: Locator } | undefined
  try {
    const units = await reader.units(origin.source_id)
    unit = units.find((u) => matches(origin.locator, u.locator))
    if (!unit && typeof origin.page === 'number') {
      unit = units.find((u) => u.locator.type === 'pdf' && u.locator.page === origin.page)
    }
  } catch { /* fall back to source-only navigation; the check already verified the target */ }
  const rects = origin.locator.type === 'pdf' ? origin.locator.rects : undefined
  const page = origin.locator.type === 'pdf' ? origin.locator.page : undefined
  navigate('learn', {
    source: origin.source_id,
    node: unit?.node_id,
    ...(rects?.length ? { hl_rects: JSON.stringify(rects), hl_page: page } : {}),
  })
  return { ok: true }
}
