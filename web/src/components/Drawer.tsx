import type { ReactNode } from 'react'
import { useEscape } from '../lib/shortcuts'

/** Slide-in panel for tablets and phones; the page behind stays put and keeps its scroll. */
export function Drawer({ side, label, onClose, children }: { side: 'left' | 'right'; label: string; onClose: () => void; children: ReactNode }) {
  useEscape(true, onClose)
  return (
    <div className="drawer-layer">
      <div className="drawer-scrim" onClick={onClose} aria-hidden />
      <div className={`drawer is-${side}`} role="dialog" aria-label={label}>
        {children}
      </div>
    </div>
  )
}
