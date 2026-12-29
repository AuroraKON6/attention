import { useEffect, useRef, type ReactNode } from 'react'
import { FlaskConical, Keyboard, Moon, Orbit, Palette, Settings, Sparkles, Sun } from 'lucide-react'
import { useEscape } from '../lib/shortcuts'
import { navigate } from '../lib/hooks'
import { openMembershipModal } from '../lib/paywall'
import { useApp } from '../state/app'
import { cx } from '../lib/format'

const SETTINGS_RETURN_KEY = 'attention.settings.return'
const SETTINGS_KEY_PREFIX = 'attention.settings.v1:'

function openSettings() {
  const current = window.location.hash || '#/learn'
  if (!current.startsWith('#/settings')) {
    try { sessionStorage.setItem(SETTINGS_RETURN_KEY, current) } catch { /* storage unavailable */ }
  }
  window.location.hash = '/settings'
}

function prereqGraphEnabled(userId?: string | null): boolean {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY_PREFIX + (userId || 'guest')) ?? 'null') as { showPrereqGraph?: unknown } | null
    return raw?.showPrereqGraph !== false
  } catch {
    return true
  }
}

/** Keep the course-only shortcut for existing users. */
export function ToolsMenu({ onClose, onHelp, onSkin, place, children }: {
  onClose: () => void
  onHelp: () => void
  onSkin: () => void
  place: 'rail' | 'tabbar'
  children?: ReactNode
}) {
  const app = useApp()
  const box = useRef<HTMLDivElement>(null)
  useEscape(true, onClose)
  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (e.target instanceof Element && !box.current?.contains(e.target) && !e.target.closest('[data-tools-trigger]')) onClose()
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [onClose])
  const pick = (run: () => void) => () => {
    onClose()
    run()
  }
  const userId = app.authUser?.user_id ?? app.me?.user_id ?? null
  return (
    <div ref={box} className={cx('menu tools-menu', `is-${place}`)} role="menu" aria-label="工具">
      <button role="menuitem" className="menu-item" data-open-settings onClick={pick(openSettings)}>
        <Settings size={15} strokeWidth={1.7} style={{ color: 'var(--accent)' }} />
        <strong style={{ fontWeight: 650, color: 'var(--text)' }}>设置</strong>
        <kbd style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text-3)' }}>⌘ ,</kbd>
      </button>
      <div className="menu-sep" role="separator" />
      {prereqGraphEnabled(userId) && (
        <button role="menuitem" className="menu-item" onClick={pick(() => navigate('graph', { kind: 'concept' }))}>
          <Orbit size={15} strokeWidth={1.7} />
          先修星图
        </button>
      )}
      <button role="menuitemcheckbox" className="menu-item" aria-checked={app.companion} onClick={pick(() => {
        if (!app.companion && app.aiRequiresMembership) {
          openMembershipModal({ feature: 'AI 语音伴学' })
          return
        }
        app.setCompanion(!app.companion)
      })}>
        <Sparkles size={15} strokeWidth={1.7} />
        陪学模式
        <span className={cx('menu-switch', app.companion && 'is-on')} aria-hidden />
      </button>
      <button role="menuitem" className="menu-item" onClick={pick(() => app.setExamples(true))}>
        <FlaskConical size={15} strokeWidth={1.7} />
        可选示例
      </button>
      <button role="menuitem" className="menu-item" onClick={pick(onSkin)}>
        <Palette size={15} strokeWidth={1.7} />
        外观与皮肤
      </button>
      <div className="menu-sep" role="separator" />
      {children}
      <button role="menuitem" className="menu-item" onClick={pick(onHelp)}>
        <Keyboard size={15} strokeWidth={1.7} />
        快捷键
      </button>
      <button role="menuitem" className="menu-item" onClick={pick(app.toggleTheme)}>
        {app.theme === 'light' ? <Moon size={15} strokeWidth={1.7} /> : <Sun size={15} strokeWidth={1.7} />}
        {app.theme === 'light' ? '深色外观' : '浅色外观'}
      </button>
    </div>
  )
}

export default ToolsMenu
