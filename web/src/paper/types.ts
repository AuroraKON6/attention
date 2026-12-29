// Shared v1.4.2 paper suite types. Kept dependency-free so settings and lazy chunks stay tiny.

export type LearningStage = 'middle_high' | 'general' | 'exam_self' | 'undergrad' | 'grad_research'

export interface LearningProfile {
  learning_stage: LearningStage
  paper_suite_enabled: boolean
}

/** Only university and graduate/research stages may enable the optional paper suite. */
export const PAPER_STAGES: readonly LearningStage[] = ['undergrad', 'grad_research']

export const STAGE_OPTIONS: { value: LearningStage; label: string }[] = [
  { value: 'middle_high', label: '中学阶段' },
  { value: 'general', label: '通识与考证' },
  { value: 'exam_self', label: '自律备考' },
  { value: 'undergrad', label: '大学本科' },
  { value: 'grad_research', label: '研究生与科研' },
]

export const DEFAULT_LEARNING_PROFILE: LearningProfile = {
  learning_stage: 'general',
  paper_suite_enabled: false,
}

export function isPaperStage(stage: unknown): stage is LearningStage {
  return stage === 'undergrad' || stage === 'grad_research'
}

/** Tolerates missing/corrupt values from older `/me` responses; never enables an invalid combination. */
export function normalizeLearningProfile(raw: unknown): LearningProfile {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
  const stage = STAGE_OPTIONS.some((option) => option.value === value?.learning_stage)
    ? value!.learning_stage as LearningStage
    : DEFAULT_LEARNING_PROFILE.learning_stage
  const enabled = isPaperStage(stage) && value?.paper_suite_enabled === true
  return { learning_stage: stage, paper_suite_enabled: enabled }
}

export type ParseStatus = 'ok' | 'no_frontmatter' | 'invalid_frontmatter'

export interface PaperCitation {
  id: string
  verified: boolean
  source_id?: string
  source_title?: string
  source_kind?: string
  page?: number | null
  label?: string
}

export interface PaperCell {
  text: string | null
  citations: PaperCitation[]
  has_verified_evidence: boolean
}

export interface PaperCells {
  question: PaperCell
  method: PaperCell
  finding: PaperCell
  limitation: PaperCell
  source: PaperCell
}

export interface PaperDoc {
  id: string
  title: string
  rev: number
  updated_at: string
  parse_status: ParseStatus
  parse_reason: string | null
  read_pass: string | null
  cells: PaperCells
}

export interface PaperMatrixSnapshot {
  parent_id: string | null
  limit: number
  scanned_count: number
  over_limit: boolean
  docs: PaperDoc[]
}
