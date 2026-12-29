import { useEffect, useState } from 'react'
import { GraduationCap } from 'lucide-react'
import { apiMode } from '../../api'
import {
  STAGE_OPTIONS, isPaperStage, normalizeLearningProfile,
  type LearningProfile, type LearningStage,
} from '../../paper/types'
import { updateLearningProfile } from '../../paper/profileApi'
import { useApp } from '../../state/app'
import { Card, SettingRow } from './settingsUi'

/**
 * V14.2 learning-stage gate. Reads `me.learning_profile` (no extra cold request); saves both
 * fields through the dedicated profile route and refreshes `/me`.
 */
export function LearningStageCard() {
  const { me, offline, toast, refreshMe, syncLearningProfile } = useApp()
  const initial = normalizeLearningProfile(me?.learning_profile)
  const [stage, setStage] = useState<LearningStage>(initial.learning_stage)
  const [paper, setPaper] = useState(initial.paper_suite_enabled)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const locked = offline || apiMode !== 'live' || !me

  useEffect(() => {
    setStage(initial.learning_stage)
    setPaper(initial.paper_suite_enabled)
    // Only resync when the server-backed profile identity/values change, never mid-edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.user_id, me?.learning_profile?.learning_stage, me?.learning_profile?.paper_suite_enabled])

  const eligible = isPaperStage(stage)
  const effectivePaper = eligible && paper

  const changeStage = (next: LearningStage) => {
    setStage(next)
    if (!isPaperStage(next)) setPaper(false)
  }

  const save = async () => {
    if (locked || saving) return
    const payload: LearningProfile = { learning_stage: stage, paper_suite_enabled: effectivePaper }
    setSaving(true)
    setError('')
    try {
      const saved = await updateLearningProfile(payload)
      const normalized = normalizeLearningProfile(saved)
      setStage(normalized.learning_stage)
      setPaper(normalized.paper_suite_enabled)
      syncLearningProfile(normalized)
      toast('学习阶段设置已保存')
      try { await refreshMe() } catch { /* PATCH response is authoritative */ }
    } catch {
      setError('保存失败，请检查网络或稍后重试')
      toast('学习阶段设置保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card
      title="学习阶段与论文套件"
      desc="选择当前学习阶段；论文三遍模板与证据矩阵仅在大学本科或研究生与科研阶段可用。"
      icon={<GraduationCap size={17} />}
      testId="learning-stage"
    >
      <div data-learning-stage-card="" className="sc-stack">
        <SettingRow title="学习阶段" desc="仅影响工具入口，不改变已有笔记与资料。" stacked>
          <select
            className="sc-select"
            data-learning-stage-select=""
            aria-label="学习阶段"
            value={stage}
            disabled={locked || saving}
            onChange={(event) => changeStage(event.target.value as LearningStage)}
          >
            {STAGE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </SettingRow>
        <SettingRow
          title="论文套件"
          desc="在笔记顶部插入三遍研读模板，并从目录按需打开只读证据对比矩阵。"
        >
          <button
            type="button"
            role="switch"
            aria-checked={effectivePaper}
            aria-label="开启论文套件"
            data-paper-suite-toggle=""
            className={`sc-switch${effectivePaper ? ' is-on' : ''}`}
            disabled={locked || !eligible || saving}
            onClick={() => setPaper((value) => !value)}
          >
            <span className="sc-switch-thumb" aria-hidden />
          </button>
        </SettingRow>
        <p className="sc-hint" data-paper-suite-hint="">
          {locked
            ? '离线或演示模式：使用默认学习阶段，暂不可保存。'
            : !eligible
              ? '仅「大学本科」与「研究生与科研」阶段可开启论文套件；其他阶段保持关闭。'
              : effectivePaper
                ? '已开启：笔记工具栏可插入论文三遍模板，目录可按需打开证据对比矩阵。'
                : '开启后可在笔记顶部插入三遍研读模板，并从目录打开只读证据对比矩阵。'}
        </p>
        <div className="sc-inline-actions">
          <button
            type="button"
            className="sc-btn sc-btn-accent"
            data-learning-stage-save=""
            disabled={locked || saving}
            onClick={() => void save()}
          >
            {saving ? '保存中…' : '保存学习阶段'}
          </button>
          {error && <span className="sc-alert is-error" role="alert">{error}</span>}
        </div>
      </div>
    </Card>
  )
}
