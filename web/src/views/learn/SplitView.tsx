import { useRef, type ReactNode } from 'react'
import { cx } from '../../lib/format'

export type SplitMode = 'both' | 'left' | 'right'

const MIN_PX = 320

/** Reading on the left, writing on the right. Each side scrolls on its own and keeps ≥320 px. */
export function SplitView({
  left,
  right,
  mode,
  ratio,
  defaultRatio,
  onRatio,
}: {
  left: ReactNode
  right: ReactNode
  mode: SplitMode
  ratio: number
  defaultRatio: number
  onRatio: (r: number) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)

  const divider = window.matchMedia('(max-width: 1280px)').matches ? 44 : 12
  const clamp = (r: number) => {
    const width = (box.current?.clientWidth ?? 0) - divider
    if (width <= 0) return r
    if (width < MIN_PX * 2) return 0.5
    const min = MIN_PX / width
    return Math.min(1 - min, Math.max(min, r))
  }

  const at = (clientX: number) => {
    const rect = box.current!.getBoundingClientRect()
    return clamp((clientX - rect.left - divider / 2) / (rect.width - divider))
  }

  const r = ratio
  const minPane = `min(${MIN_PX}px, calc((100% - ${divider}px) / 2))`
  return (
    <div
      ref={box}
      className={cx('split', `is-${mode}`)}
      style={mode === 'both' ? { gridTemplateColumns: `minmax(${minPane}, ${r}fr) ${divider}px minmax(${minPane}, ${1 - r}fr)` } : undefined}
    >
      <div className="split-pane" hidden={mode === 'right'}>
        {left}
      </div>
      {mode === 'both' && (
        <div
          className="split-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整阅读与笔记宽度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(r * 100)}
          tabIndex={0}
          onPointerDown={(e) => {
            dragging.current = true
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => dragging.current && onRatio(at(e.clientX))}
          onPointerUp={() => (dragging.current = false)}
          onPointerCancel={() => (dragging.current = false)}
          onDoubleClick={() => onRatio(defaultRatio)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') onRatio(clamp(r - 0.02))
            if (e.key === 'ArrowRight') onRatio(clamp(r + 0.02))
          }}
        >
          <span />
        </div>
      )}
      <div className="split-pane" hidden={mode === 'left'}>
        {right}
      </div>
    </div>
  )
}
