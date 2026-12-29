import { useState } from 'react'
import type { ReportProgress } from '../../api/v3_studio'
import { RichText } from '../../components/RichText'
import { Blocks } from './blocks'
import type { ReportCheckpoint, ReportSection } from './read'

export function StudioReport({ markdown, format, sections, checkpoints, style, progress, onChange }: {
  markdown: string
  format: 'interactive' | 'document'
  sections: ReportSection[]
  checkpoints: ReportCheckpoint[]
  style: string
  progress: ReportProgress | null
  onChange: (next: ReportProgress) => void
}) {
  const valid = new Set(checkpoints.map((cp) => cp.id))
  const [done, setDone] = useState<Set<string>>(() => new Set(
    (progress?.completed_checkpoint_ids ?? []).filter((id) => typeof id === 'string' && valid.has(id)),
  ))
  const interactive = format === 'interactive' && (sections.length > 0 || checkpoints.length > 0)
  if (!interactive) {
    return <div className="studio-report" data-style={style} data-format={format}><Blocks text={markdown} /></div>
  }
  function toggle(id: string) {
    const next = new Set(done)
    if (next.has(id)) next.delete(id); else next.add(id)
    setDone(next)
    onChange({ completed_checkpoint_ids: [...next] })
  }
  return (
    <div className="studio-report report-interactive" data-style={style} data-format="interactive">
      <div className="ri-progress" role="status">
        <span>互动报告 · 已完成 {done.size} / {checkpoints.length} 个检查点</span>
        <i aria-hidden><b style={{ width: checkpoints.length ? `${Math.round(done.size / checkpoints.length * 100)}%` : '0%' }} /></i>
      </div>
      {sections.length > 0 && (
        <div className="ri-sections">
          {sections.map((section, i) => (
            <section key={section.title + i} className="ri-section">
              <h3><i aria-hidden>{section.icon}</i>{section.title}</h3>
              {section.body && <p><RichText text={section.body} /></p>}
              {section.points.length > 0 && <ul>{section.points.map((p, j) => <li key={j}><RichText text={p} /></li>)}</ul>}
            </section>
          ))}
        </div>
      )}
      {checkpoints.length > 0 && (
        <div className="ri-checkpoints" role="group" aria-label="检查点">
          <h3>检查点</h3>
          {checkpoints.map((cp, i) => {
            const on = done.has(cp.id)
            return (
              <div key={cp.id + i} className={`ri-checkpoint${on ? ' is-done' : ''}`}>
                <button type="button" role="checkbox" aria-checked={on} aria-label={cp.prompt} onClick={() => toggle(cp.id)}>
                  <i aria-hidden>{on ? '✓' : ''}</i>
                  <span>{cp.prompt}</span>
                </button>
                {cp.detail && <p><RichText text={cp.detail} /></p>}
                {cp.options.length > 0 && <ul>{cp.options.map((o, j) => <li key={j}>{o}</li>)}</ul>}
              </div>
            )
          })}
        </div>
      )}
      {markdown && (
        <details className="ri-source">
          <summary>查看 Markdown 原文</summary>
          <Blocks text={markdown} />
        </details>
      )}
    </div>
  )
}
