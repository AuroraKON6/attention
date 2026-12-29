import { ListTree } from 'lucide-react'
import { apiMode } from '../../api'
import type { ConceptTarget } from '../../api/v3_ai'
import { Button } from '../../components/ui'
import { cx } from '../../lib/format'
import { openMembershipModal } from '../../lib/paywall'
import { useApp } from '../../state/app'
import { OFFLINE_AI_MESSAGE } from '../../state/desktopAuth'
import { selectConceptJob, startConceptExtraction, targetKey, useConceptStore } from './conceptStore'

export default function ConceptButton({ target, title, prepare }: {
  target: ConceptTarget
  title: string
  prepare?: () => Promise<boolean>
}) {
  const { refreshMe, toast, aiRequiresMembership, offline } = useApp()
  const { jobs, open } = useConceptStore()
  const key = targetKey(target)
  const mine = jobs.filter((job) => targetKey(job.target) === key)
  const running = mine.some((job) => job.status === 'running')
  if (apiMode !== 'live') return null

  function openLatest() {
    const live = mine.find((job) => job.status === 'running') ?? (!open ? mine.at(-1) : undefined)
    if (!live) return false
    selectConceptJob(live.id)
    return true
  }

  return (
    <Button className={cx('concept-trigger', running && 'is-running')} variant="ghost" size="sm"
      icon={running ? <i className="concept-pulse" aria-hidden /> : <ListTree size={16} />}
      aria-label="提炼知识点" aria-pressed={running}
      title="提炼知识点 · 使用云端模型时消耗 1 次 AI 额度"
      onClick={() => {
        if (offline) { toast(OFFLINE_AI_MESSAGE); return }
        if (aiRequiresMembership) { openMembershipModal({ feature: '提炼知识点' }); return }
        if (openLatest()) return
        startConceptExtraction({
          target,
          title,
          prepare,
          onDone: (job) => {
            refreshMe()
            const count = job.result?.concepts.length ?? 0
            toast(count ? `《${job.title}》已提炼 ${count} 个知识点` : `《${job.title}》内容较少，暂未提炼出独立知识点`)
          },
        })
        refreshMe()
      }}>
      <span>{running ? '提炼中' : '提炼知识点'}</span>
    </Button>
  )
}
