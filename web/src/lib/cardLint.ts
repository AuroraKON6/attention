// V14-19 local zero-model CardLint. Five deterministic checks; warnings are
// human-correctable, but missing_origin hard-blocks confirmation. No semantic model
// is used to fake validation (frozen contract §3).
import type { CardDraft, DraftCard, OriginV1 } from '../api/v14'

export type LintCode = 'answer_leak' | 'too_long' | 'multiple_blanks' | 'duplicate' | 'missing_origin'

export interface LintIssue {
  code: LintCode
  message: string
}

const BLANK = /\{\{c\d+::.*?\}\}|_{3,}|＿{3,}|\.{4,}|…{2,}|\[\s*_{2,}\s*\]|<blank>/g
const SENTENCE = /[^。！？!?；;\n]+/g

function norm(text: string): string {
  return text.normalize('NFKC').trim().toLocaleLowerCase().replace(/\s+/g, ' ')
}

export function countBlanks(text: string): number {
  return (text.match(BLANK) ?? []).length
}

export function draftOrigin(draft: Pick<CardDraft, 'card_draft' | 'origin'>): OriginV1 | null {
  const value = draft.card_draft?.origin ?? draft.origin ?? null
  if (!value || typeof value !== 'object' || value.v !== 1) return null
  if (Boolean(value.source_id) === Boolean(value.doc_id)) return null
  return value
}

/** `others` are the fronts of other cards/drafts from the SAME source. */
export function cardLint(
  draft: Pick<DraftCard, 'front' | 'back'> & { origin?: OriginV1 | null },
  others: string[] = [],
): LintIssue[] {
  const issues: LintIssue[] = []
  const front = draft.front ?? ''
  const back = draft.back ?? ''
  const nFront = norm(front)
  const nBack = norm(back)

  const backSentences = (back.match(SENTENCE) ?? []).map((s) => norm(s)).filter((s) => s.length >= 6)
  if (backSentences.some((s) => nFront.includes(s)) || (nBack.length >= 6 && nFront.includes(nBack))) {
    issues.push({ code: 'answer_leak', message: '正面包含了背面的完整答案，回忆会失效。' })
  }
  if (Array.from(front).length > 500 || Array.from(back).length > 2000) {
    issues.push({ code: 'too_long', message: '正面超过 500 字或背面超过 2000 字，请拆分。' })
  }
  if (countBlanks(front) !== 1) {
    issues.push({ code: 'multiple_blanks', message: '挖空数量应为 1 个，当前不是单空卡。' })
  }
  if (nFront && others.some((other) => norm(other) === nFront)) {
    issues.push({ code: 'duplicate', message: '同来源已有规范正面相同的卡片。' })
  }
  if (!draft.origin) {
    issues.push({ code: 'missing_origin', message: '缺少出处，禁止确认入队。' })
  }
  return issues
}

export function lintDraft(draft: CardDraft, others: string[] = []): LintIssue[] {
  const origin = draftOrigin(draft)
  const cards = draft.content?.cards?.length ? draft.content.cards : [{ front: '', back: '' }]
  return cards.flatMap((card) => cardLint({ ...card, origin }, others))
}

export function hasBlockingIssue(issues: LintIssue[]): boolean {
  return issues.some((issue) => issue.code === 'missing_origin')
}
