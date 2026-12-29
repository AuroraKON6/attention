import { Suspense, useState } from 'react'
import { ArrowLeft, BookOpenText, ChevronRight, FlaskConical } from 'lucide-react'
import type { Node } from '../../api/types'
import { Banner, Button, Dialog } from '../../components/ui'
import { BrandLoader } from '../../components/BrandLoader'
import { navigate } from '../../lib/hooks'
import { useApp } from '../../state/app'
import { companionBus } from '../../state/companion'
import { openMembershipModal } from '../../lib/paywall'
import { labs } from '../learn/labs/registry'
import '../../styles/examples.css'

const DEMO: Node = {
  source_id: 'example',
  node_id: 'example',
  start_sec: null,
  ordinal: 0,
  concept_key: '可选示例',
  body: '',
  end_sec: null,
  annotations: [],
  stability: null,
  difficulty: null,
  last_rating: null,
  last_review_at: null,
  next_review_at: new Date().toISOString(),
  retrievability: 1,
  health: 'solid',
}

/** Opt-in demos. Nothing here loads until the user picks it. */
export default function ExamplesDialog({ onClose }: { onClose: () => void }) {
  const app = useApp()
  const [active, setActive] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lab = labs.find((l) => l.id === active)

  const loadCourse = async () => {
    setBusy(true)
    setError(null)
    try {
      const id = await app.loadSample()
      if (!id) throw new Error()
      onClose()
      navigate('learn', { source: id })
    } catch {
      setError('示例课程载入失败，请稍后再试')
    } finally {
      setBusy(false)
    }
  }

  const ask = (text: string) => {
    if (app.aiRequiresMembership) { openMembershipModal({ feature: 'AI 语音伴学' }); return }
    if (!app.companion) app.setCompanion(true)
    companionBus.send((p) => p.say(text))
  }

  return (
    <Dialog
      wide={Boolean(lab)}
      title={
        lab ? (
          <span className="examples-title">
            <Button variant="ghost" size="sm" icon={<ArrowLeft size={15} />} aria-label="返回示例列表" onClick={() => setActive(null)} />
            {lab.title}
          </span>
        ) : (
          '可选示例'
        )
      }
      onClose={onClose}
    >
      {error && <Banner tone="danger" title={error} onClose={() => setError(null)} />}
      {lab ? (
        <Suspense fallback={<div className="examples-loading"><BrandLoader variant="panel" label="正在加载示例…" /></div>}>
          <div className="examples-lab">
            <lab.component node={DEMO} onAskTutor={ask} />
          </div>
        </Suspense>
      ) : (
        <div className="examples">
          <p className="dialog-text">这些内容只用来体验交互，不会写入你的笔记库。</p>
          <button className="examples-item" type="button" disabled={busy} onClick={loadCourse}>
            <BookOpenText size={16} strokeWidth={1.7} aria-hidden />
            <span>
              <strong>示例课程</strong>
              <small>一份带时间轴的公开课活笔记，可边看边记</small>
            </span>
            <ChevronRight size={15} aria-hidden />
          </button>
          <div className="examples-label">交互实验</div>
          {labs.map((l) => (
            <button key={l.id} className="examples-item" type="button" onClick={() => setActive(l.id)}>
              <FlaskConical size={16} strokeWidth={1.7} aria-hidden />
              <span>
                <strong>{l.title}</strong>
              </span>
              <ChevronRight size={15} aria-hidden />
            </button>
          ))}
        </div>
      )}
    </Dialog>
  )
}
