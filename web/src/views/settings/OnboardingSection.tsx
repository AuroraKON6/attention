import { Check, CircleDashed, Rocket } from 'lucide-react'
import { navigate } from '../../lib/hooks'
import { useApp } from '../../state/app'
import type { NoteEntry } from './notes'
import { onboardingProgress } from './onboarding'
import { loadOnboarding } from './settingsStore'
import { Card, ProgressRing } from './settingsUi'

export function OnboardingSection({ notes }: { notes: NoteEntry[] }) {
  const app = useApp()
  const userId = app.authUser?.user_id ?? app.me?.user_id ?? null
  const onboarding = loadOnboarding(userId)
  const { steps, done, total } = onboardingProgress({
    loggedIn: Boolean(app.authUser),
    noteCount: notes.length,
    sourceCount: app.sources.length,
    visited: onboarding.visited,
  })

  const go = (step: (typeof steps)[number]) => {
    if (!step.target) return
    if (step.target === 'learn') {
      const first = notes[0]
      navigate('learn', step.id === 'note' && first ? { doc: first.id } : undefined)
      return
    }
    navigate(step.target)
  }

  return (
    <div className="sc-stack">
      <Card
        title="Attention 入门清单"
        desc="每完成一步都会自动点亮；访问对应页面或完成真实操作后，进度会实时更新。"
        icon={<Rocket size={17} />}
        testId="onboarding"
      >
        <div className="sc-onboarding-head">
          <div className="sc-onboarding-ring" data-onboarding-progress={`${done}/${total}`}>
            <ProgressRing value={done} total={total} size={60} stroke={5} />
            <strong>{done}/{total}</strong>
          </div>
          <div className="sc-onboarding-summary">
            <h3>{done === total ? '全部完成，学习习惯已经建立！' : done >= total / 2 ? '进展很棒，继续保持节奏。' : '从第一步开始，把 Attention 变成你的学习现场。'}</h3>
            <p>已完成 {done} 项，还有 {total - done} 项待体验。点击未完成项右侧的「去完成 →」可直接跳到对应功能页，返回后会自动打勾。</p>
          </div>
        </div>

        <ol className="sc-onboarding-list">
          {steps.map((step, index) => (
            <li
              key={step.id}
              className={`sc-onboarding-item${step.done ? ' is-done' : ''}`}
              data-onboarding-step={step.id}
              data-done={step.done ? 'true' : 'false'}
            >
              <span className="sc-onboarding-check" aria-hidden>
                {step.done ? <Check size={15} strokeWidth={2.4} /> : <CircleDashed size={15} strokeWidth={1.8} />}
              </span>
              <span className="sc-onboarding-index" aria-hidden>{index + 1}</span>
              <div className="sc-onboarding-text">
                <strong>{step.title}</strong>
                <p>{step.description}</p>
              </div>
              <div className="sc-onboarding-action">
                {step.done ? (
                  <span className="sc-done-badge"><Check size={13} />已完成</span>
                ) : step.target ? (
                  <button type="button" className="sc-btn sc-btn-accent" data-onboarding-go onClick={() => go(step)}>
                    {step.actionLabel}
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  )
}
