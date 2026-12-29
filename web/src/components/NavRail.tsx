import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { CalendarDays, Ellipsis, Layers, NotebookPen, Orbit, PanelLeft, Search, X, type LucideIcon } from 'lucide-react'
import { cx } from '../lib/format'
import { navigate, type Space } from '../lib/hooks'
import type { RailState } from '../lib/railState'
import { useEscape } from '../lib/shortcuts'
import { OFFLINE_AI_MESSAGE } from '../state/desktopAuth'
import { useApp } from '../state/app'
import { FocusIndicator } from '../study/FocusTimer'

const ToolsMenu = lazy(() => import('./ToolsMenu'))
const SkinPicker = lazy(() => import('../views/desktop/SkinPicker'))
const DesktopPanel = window.attentionDesktop && lazy(() => import('../views/desktop/DesktopPanel'))

export const SPACES: { id: Space; label: string; hint: string; icon: LucideIcon }[] = [
  { id: 'learn', label: '工作台', hint: '工作台 · 阅读与笔记', icon: NotebookPen },
  { id: 'index', label: '全库 AI', hint: '全库 AI · 全库检索 (⌘ K)', icon: Search },
  { id: 'graph', label: '知识图谱', hint: '知识图谱', icon: Orbit },
  { id: 'today', label: '今日', hint: '今日 · 学习计划', icon: CalendarDays },
  { id: 'review', label: '复习', hint: '间隔复习', icon: Layers },
]

export interface NavRailProps {
  space: Space | 'settings'
  rail: RailState
  logo: ReactNode
  desktopIcon?: ReactNode
  appChrome?: boolean
  onOpenSpace?: (id: Space) => void
  onHelp?: () => void
}

export default function NavRail({ space, rail, logo, desktopIcon, appChrome = true, onOpenSpace, onHelp }: NavRailProps) {
  const app = useApp()
  const [tools, setTools] = useState<'rail' | 'tabbar' | null>(null)
  const [desktopOpen, setDesktopOpen] = useState(false)
  const [skinOpen, setSkinOpen] = useState(false)
  const [available, setAvailable] = useState(false)
  const [tip, setTip] = useState<{ id: string; top: number } | null>(null)

  useEscape(skinOpen, () => setSkinOpen(false))
  useEffect(() => {
    if (!rail.overlay) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      rail.closeOverlay()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [rail.overlay, rail.closeOverlay])
  useEffect(() => {
    const bridge = window.attentionDesktop
    if (!bridge || !appChrome) return
    const show = ({ phase }: { phase: string }) => setAvailable(['available', 'downloading', 'verifying', 'ready'].includes(phase))
    void bridge.getUpdateState().then(show, () => {})
    return bridge.onUpdateState(show)
  }, [appChrome])
  useEffect(() => {
    if (!appChrome) return
    const open = () => {
      if (!window.attentionDesktop || !DesktopPanel) return
      setTools(null)
      setDesktopOpen(true)
    }
    window.addEventListener('attention:open-desktop-settings', open)
    return () => window.removeEventListener('attention:open-desktop-settings', open)
  }, [appChrome])

  const current = (id: Space) => id === space || (id === 'learn' && space === 'studio')
  const openSpace = (id: Space) => {
    rail.closeOverlay()
    if (onOpenSpace) { onOpenSpace(id); return }
    if (app.offline && id === 'index') { app.toast(OFFLINE_AI_MESSAGE); return }
    navigate(id)
  }
  const toolsButton = (place: 'rail' | 'tabbar') => ({
    'data-tools-trigger': true,
    'aria-haspopup': 'menu' as const,
    'aria-expanded': tools === place,
    onClick: () => setTools(tools === place ? null : place),
  })
  const closeTools = () => setTools(null)
  const dot = available && <span data-update-dot aria-label="有新版" style={{ color: 'var(--accent)', fontSize: 12 }}>●</span>
  const desktopItem = DesktopPanel && (
    <button role="menuitem" className="menu-item" onClick={() => { closeTools(); setDesktopOpen(true) }}>
      {desktopIcon}桌面设置与更新{dot}
    </button>
  )
  const expanded = rail.overlay || !rail.collapsed
  const toggleLabel = rail.overlay ? '关闭导航抽屉' : rail.collapsed ? (rail.overlayMode ? '展开导航' : '展开导航') : '收起导航'
  const tipProps = (id: Space) => ({
    onMouseEnter: (event: React.MouseEvent<HTMLButtonElement>) => {
      if (!rail.collapsed || rail.overlay) return
      const box = event.currentTarget.getBoundingClientRect()
      setTip({ id, top: box.top + box.height / 2 })
    },
    onMouseLeave: () => setTip((value) => value?.id === id ? null : value),
    onFocus: (event: React.FocusEvent<HTMLButtonElement>) => {
      if (!rail.collapsed || rail.overlay) return
      const box = event.currentTarget.getBoundingClientRect()
      setTip({ id, top: box.top + box.height / 2 })
    },
    onBlur: () => setTip((value) => value?.id === id ? null : value),
  })

  return (
    <>
      {rail.overlay && <div className="rail-backdrop" data-rail-backdrop onClick={rail.closeOverlay} />}
      <nav className={cx('rail', rail.collapsed && 'is-collapsed', rail.overlay && 'is-overlay')}
        data-rail-overlay={rail.overlay ? 'true' : undefined} aria-label="主导航">
        <div className="rail-logo" title="Attention · attention is all we need">
          {logo}
          <span className="rail-logo-name">Attention</span>
          <small className="rail-logo-tagline">attention is all we need</small>
        </div>
        <div className="rail-items">
          {SPACES.map(({ id, label, hint, icon: Icon }) => {
            const shown = tip?.id === id && rail.collapsed && !rail.overlay
            return (
              <button key={id} type="button" className="rail-item"
                aria-current={current(id) ? 'page' : undefined} aria-label={hint}
                onClick={() => openSpace(id)} {...tipProps(id)}>
                <Icon size={18} strokeWidth={1.8} aria-hidden />
                <span className={cx('rail-tip', shown && 'is-shown')}
                  style={shown ? { top: tip.top } : undefined}>{label}</span>
                {appChrome && id === 'today' && space !== 'today' && <FocusIndicator />}
              </button>
            )
          })}
        </div>
        <div className="rail-foot">
          {appChrome && (
            <div className="menu-anchor">
              <button className="btn btn-ghost btn-icon" aria-label="工具" title="工具" {...toolsButton('rail')}>
                <Ellipsis size={17} strokeWidth={1.7} />
                {dot}
              </button>
              {tools === 'rail' && <Suspense fallback={null}><ToolsMenu place="rail" onClose={closeTools} onHelp={() => onHelp?.()} onSkin={() => setSkinOpen(true)}>{desktopItem}</ToolsMenu></Suspense>}
            </div>
          )}
          <button type="button" className="btn btn-ghost btn-icon rail-toggle" data-rail-toggle
            aria-label={toggleLabel} title={toggleLabel} aria-expanded={expanded}
            onClick={() => { setTip(null); rail.toggle() }}>
            <PanelLeft size={17} strokeWidth={1.8} />
          </button>
        </div>
      </nav>
      {appChrome && (
        <nav className="tabbar" aria-label="主导航" style={{ gridTemplateColumns: `repeat(${SPACES.length + 1}, 1fr)` }}>
          {SPACES.map(({ id, label, icon: Icon }) => (
            <button key={id} type="button" className="tab" aria-current={current(id) ? 'page' : undefined} onClick={() => openSpace(id)}>
              <Icon size={20} strokeWidth={current(id) ? 1.9 : 1.6} />
              {id === 'today' && space !== 'today' && <FocusIndicator />}
              <span>{label}</span>
            </button>
          ))}
          <div className="menu-anchor tab-anchor">
            <button className="tab" {...toolsButton('tabbar')}>
              <Ellipsis size={20} strokeWidth={1.6} />
              <span>更多{dot}</span>
            </button>
            {tools === 'tabbar' && <Suspense fallback={null}><ToolsMenu place="tabbar" onClose={closeTools} onHelp={() => onHelp?.()} onSkin={() => setSkinOpen(true)}>{desktopItem}</ToolsMenu></Suspense>}
          </div>
        </nav>
      )}
      {appChrome && DesktopPanel && desktopOpen && (
        <Suspense fallback={null}><DesktopPanel onClose={() => setDesktopOpen(false)} /></Suspense>
      )}
      {appChrome && skinOpen && (
        <div className="skin-quick-backdrop" role="presentation" onClick={() => setSkinOpen(false)}>
          <div className="skin-quick" role="dialog" aria-modal="true" aria-label="外观与皮肤"
            onClick={(event) => event.stopPropagation()}>
            <button type="button" className="skin-quick-close" aria-label="关闭外观设置" onClick={() => setSkinOpen(false)}>
              <X size={18} strokeWidth={1.8} />
            </button>
            <Suspense fallback={<p className="skin-picker-message">正在加载外观设置…</p>}>
              <SkinPicker />
            </Suspense>
          </div>
        </div>
      )}
    </>
  )
}
