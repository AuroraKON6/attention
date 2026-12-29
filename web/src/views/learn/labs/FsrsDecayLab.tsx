import { useMemo, useState } from 'react'
import { Segmented } from '../../../components/ui'
import type { Rating } from '../../../api/types'
import { RATING_LABEL } from '../../../lib/fsrs'
import { Finding, LabPanel, Slider } from './controls'
import { decayCurves, HORIZON, relearningExample } from './decay'
import type { LabProps } from './registry'

const example = relearningExample()
const colors = { 1: 'blind', 2: 'fading', 3: 'accent', 4: 'solid' } as const
const percent = (p: number) => `${(p * 100).toFixed(1)}%`
const left = (day: number) => `${100 * day / HORIZON}%`

function RetentionPlot({ curves, rating, day }: {
  curves: ReturnType<typeof decayCurves>
  rating: Rating
  day: number
}) {
  // Keep all four curves on one scale as the selected rating or day changes.
  const floor = Math.min(7, ...curves.map((c) => Math.floor(c.points[HORIZON] * 10)))
  const y = (p: number) => 100 * (1 - p) / (1 - floor / 10)
  const selected = curves[rating - 1]
  return (
    <div className="lab-retention" role="img" aria-label={`未来 30 天留存率，目标 90%，评${RATING_LABEL[rating]}后第 ${day} 天为 ${percent(selected.points[day])}`}>
      {[10, 9, 7, 5, 3, 1].filter((n) => n >= floor).map((n) => (
        <div key={n} className={n === 9 ? 'lab-grid lab-target' : 'lab-grid'} style={{ top: `${y(n / 10)}%` }}>
          <span>{n * 10}%</span>
        </div>
      ))}
      {[0, 7, 14, 21, HORIZON].map((t) => (
        <span className="lab-tick" key={t} style={{ left: left(t) }}>{t} 天</span>
      ))}
      <span className="lab-cursor" style={{ left: left(day) }} />
      <svg width="100%" height="100%" viewBox="0 0 300 100" preserveAspectRatio="none" aria-hidden>
        {[...curves.filter((c) => c !== selected), selected].map((curve) => (
          <polyline
            key={curve.rating}
            points={curve.points.map((p, i) => `${300 * i / HORIZON},${y(p)}`).join(' ')}
            fill="none" stroke={`var(--${colors[curve.rating]})`} vectorEffect="non-scaling-stroke"
            strokeWidth={curve === selected ? 2.5 : 1.5} opacity={curve === selected ? 1 : 0.55}
            strokeLinejoin="round" strokeLinecap="round"
          />
        ))}
      </svg>
      <span className={`lab-point lab-${colors[rating]}`} style={{ left: left(day), top: `${y(selected.points[day])}%` }} />
    </div>
  )
}

export default function FsrsDecayLab(props: LabProps) {
  const [mode, setMode] = useState<'note' | 'example'>('note')
  const [day, setDay] = useState(7)
  const [rating, setRating] = useState<Rating>(3)
  const [now] = useState(Date.now)
  const demo = mode === 'example'
  const { node } = props
  const curves = useMemo(() => demo ? decayCurves(example.state, example.now) : decayCurves(node, now), [demo, node, now])
  const { points, days } = curves[rating - 1]
  const context = demo ? '极弱记忆按期两次评「记牢」后' : node.last_review_at ? '根据当前复习记录' : '用新卡'
  const due = `预计 ${days} 天后复习`
  const comparison = `第 ${day} 天留存率 ${demo ? `${percent(example.baseline[day])} → ` : ''}${percent(points[day])}`

  return (
    <LabPanel
      {...props}
      observation={`我在 FSRS-6 实验里，${context}模拟评「${RATING_LABEL[rating]}」，${comparison}，目标 90%，${due}`}
    >
      <div className="lab-row">
        <Segmented<'note' | 'example'>
          label="复习情境" value={mode} onChange={setMode} size="sm"
          options={[{ value: 'note', label: '当前笔记' }, { value: 'example', label: '重学示例' }]}
        />
        <span className="lab-threshold">90% 目标</span>
      </div>
      <p className="lab-caption">
        {demo ? '从极弱记忆起，已按期两次评「记牢」。试试第三次。' : 'FSRS-6 预测未来 30 天留存率。模拟评分不写入记录。'}
      </p>
      <RetentionPlot curves={curves} rating={rating} day={day} />
      <Slider label="观察日" value={day} min={1} max={HORIZON} display={`${day} 天`} onChange={setDay} />
      <div className="lab-ratings" role="group" aria-label="模拟评分">
        {curves.map((curve) => (
          <button
            key={curve.rating} className={`lab-${colors[curve.rating]}`} type="button"
            aria-pressed={rating === curve.rating} onClick={() => setRating(curve.rating)}
          >
            <span>{RATING_LABEL[curve.rating]}</span>
            <b className="mono">{percent(curve.points[day])}</b>
          </button>
        ))}
      </div>
      <Finding tone={points[day] >= 0.9 ? 'solid' : 'fading'} title={due}>
        {demo
          ? `重学前后，${comparison}。`
          : `评「${RATING_LABEL[rating]}」后，第 ${day} 天留存率${points[day] >= 0.9 ? '达到' : '低于'}目标。`}
      </Finding>
    </LabPanel>
  )
}
