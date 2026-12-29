import { useEffect, useState } from 'react'
import { ChevronDown, Timer, X } from 'lucide-react'
import type { Preflight as PreflightData } from '../../api/types'
import { Button } from '../../components/ui'
import { cx, pct } from '../../lib/format'

/** The 60-second pre-class warm-up. Renders nothing when there are no gaps. */
export function Preflight({ data, onOpenNode }: { data: PreflightData; onOpenNode: (nodeId: string) => void }) {
  const [open, setOpen] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [elapsed, setElapsed] = useState<number | null>(null)
  const total = data.warmup.reduce((s, w) => s + w.seconds, 0)

  useEffect(() => {
    if (elapsed == null || elapsed >= total) return
    const t = window.setTimeout(() => setElapsed((e) => (e ?? 0) + 1), 1000)
    return () => window.clearTimeout(t)
  }, [elapsed, total])

  if (!data.gaps.length || dismissed) return null
  const missing = data.gaps.filter((g) => g.reason === 'missing').length
  const weak = data.gaps.length - missing
  let acc = 0
  const current = elapsed == null ? -1 : data.warmup.findIndex((w) => (acc += w.seconds) > elapsed)

  return (
    <section className={cx('preflight', open && 'is-open')}>
      <div className="preflight-head">
        <button className="preflight-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <span className="preflight-icon">
            <Timer size={14} strokeWidth={1.8} />
          </span>
          <span className="preflight-title">开课前 60 秒</span>
          <span className="preflight-sub">
            {missing > 0 && <span>{missing} 个前置缺失</span>}
            {missing > 0 && weak > 0 && <span className="sep">·</span>}
            {weak > 0 && <span>{weak} 个薄弱</span>}
          </span>
          <ChevronDown size={14} className="preflight-chev" />
        </button>
        <Button variant="ghost" size="sm" icon={<X size={13} />} aria-label="今天先跳过" title="今天先跳过" onClick={() => setDismissed(true)} />
      </div>

      {open && (
        <div className="preflight-body">
          <ol className="warmup">
            {data.warmup.map((w, i) => {
              const gap = data.gaps.find((g) => g.concept_key === w.concept_key)
              return (
                <li key={w.concept_key} className={cx('warmup-item', i === current && 'is-current', current > i && 'is-done')}>
                  <span className="warmup-idx mono">{i + 1}</span>
                  <div className="warmup-main">
                    <div className="warmup-head">
                      <span className="warmup-key">{w.concept_key}</span>
                      {gap && (
                        <span className={cx('pill', gap.reason === 'missing' ? 'pill-blindspot' : 'pill-fading')}>
                          {gap.reason === 'missing' ? '缺失' : `薄弱 · 留存 ${pct(gap.retrievability)}`}
                        </span>
                      )}
                    </div>
                    <p className="warmup-hint">{w.hint}</p>
                  </div>
                  <span className="warmup-sec mono">{w.seconds}s</span>
                  {gap?.from_id && (
                    <button className="warmup-link" onClick={() => onOpenNode(gap.from_id!)}>
                      看笔记
                    </button>
                  )}
                </li>
              )
            })}
          </ol>
          <div className="preflight-foot">
            {elapsed == null ? (
              <Button size="sm" variant="soft" onClick={() => setElapsed(0)}>
                开始 60 秒热身
              </Button>
            ) : (
              <div className="preflight-progress">
                <div className="progress">
                  <i style={{ width: `${Math.min(100, (elapsed / total) * 100)}%` }} />
                </div>
                <span className="mono subtle">{elapsed >= total ? '热身完成' : `${total - elapsed}s`}</span>
              </div>
            )}
            {data.gaps.length > data.warmup.length && (
              <span className="subtle">另有 {data.gaps.length - data.warmup.length} 项可在星图中查看</span>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
