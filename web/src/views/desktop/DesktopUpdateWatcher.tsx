import { lazy, Suspense, useEffect, useState } from 'react'
import type { ForceUpdateState } from './ForceUpdateGate'

const ForceUpdateGate = lazy(() => import('./ForceUpdateGate'))

interface DesktopUpdateBridge {
  getUpdateState?: () => Promise<ForceUpdateState>
  onUpdateState?: (listener: (state: ForceUpdateState) => void) => () => void
}

/** Desktop-only mandatory update watcher; web mode never mounts or fetches this chunk. */
export default function DesktopUpdateWatcher() {
  const [update, setUpdate] = useState<ForceUpdateState | null>(null)
  useEffect(() => {
    const bridge = (window as unknown as { attentionDesktop?: DesktopUpdateBridge }).attentionDesktop
    if (!bridge) return
    let active = true
    if (bridge.getUpdateState) {
      void bridge.getUpdateState()
        .then((state) => { if (active) setUpdate(state) })
        .catch(() => {})
    }
    const off = bridge.onUpdateState?.((state) => setUpdate(state))
    return () => { active = false; off?.() }
  }, [])
  if (!update?.mandatory) return null
  return (
    <Suspense fallback={<div className="force-update-booting" role="status" aria-label="正在准备强制更新" />}>
      <ForceUpdateGate state={update} />
    </Suspense>
  )
}
