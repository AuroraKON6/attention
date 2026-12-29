import { useEffect, useState } from 'react'
import { Crown, LogOut, Maximize2, Moon, Search, Sun, Timer } from 'lucide-react'
import { navigate, type Space } from '../lib/hooks'
import { useEscape } from '../lib/shortcuts'
import { openMembershipModal } from '../lib/paywall'
import { cx } from '../lib/format'
import { useApp } from '../state/app'
import { OFFLINE_AI_MESSAGE } from '../state/desktopAuth'
import { useClock, useFocus } from '../study/FocusTimer'

const TITLES: Record<Space, string> = {
  learn: '学习现场', studio: 'Studio 创作', index: '全库 AI', graph: '知识图谱', today: '今日学习计划', review: '间隔复习',
}
const PHASES: Record<string, string> = {
  ready: '就绪', focus: '专注', paused: '暂停', break: '休息', breakPaused: '休息暂停', done: '完成', remote: '远程',
}

function pad(n: number) {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0')
}

type MiniOpenBridge = { miniTimerOpen?: () => unknown }

function syncMiniTimer() {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event('attention:mini-timer-sync'))
}

function openMiniTimer() {
  if (typeof window === 'undefined') return
  const bridge = (window as unknown as { attentionDesktop?: MiniOpenBridge }).attentionDesktop
  if (typeof bridge?.miniTimerOpen !== 'function') return
  syncMiniTimer()
  try {
    void Promise.resolve(bridge.miniTimerOpen()).then(syncMiniTimer, () => { /* optional bridge */ })
    syncMiniTimer()
  } catch { /* optional bridge */ }
}

export default function TopBar({ space }: { space: Space }) {
  const { me, authUser, isPro, offline, logout, toast, theme, toggleTheme } = useApp()
  const { frame } = useFocus()
  const time = useClock(frame)
  const [accountOpen, setAccountOpen] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [miniAvailable, setMiniAvailable] = useState(false)

  useEffect(() => {
    const bridge = (window as unknown as { attentionDesktop?: MiniOpenBridge }).attentionDesktop
    setMiniAvailable(typeof bridge?.miniTimerOpen === 'function')
  }, [])
  useEscape(accountOpen, () => setAccountOpen(false))
  useEffect(() => {
    if (!accountOpen) return
    const close = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.account-menu') && !event.target.closest('[data-account-trigger]')) {
        setAccountOpen(false)
      }
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [accountOpen])

  const account = authUser ?? (me ? {
    user_id: me.user_id, email: null, phone: null, display_name: me.user_id,
    plan: isPro ? 'pro' as const : 'free' as const,
  } : null)
  const aiUnlimited = authUser ? authUser.ai_unlimited === true : me?.ai_unlimited === true
  const phase = frame?.round.phase ?? 'ready'
  const secs = time ? time.seconds : 25 * 60
  const openSearch = () => {
    if (offline) { toast(OFFLINE_AI_MESSAGE); return }
    if (space === 'index') {
      const input = document.querySelector<HTMLInputElement>('.search-input')
      input?.focus()
      input?.select()
      return
    }
    navigate('index')
  }

  return (
    <header className="topbar" data-topbar>
      <strong className="topbar-title" data-topbar-title>{TITLES[space]}</strong>
      <div className="topbar-actions">
        <button type="button" className="topbar-pill topbar-search" data-global-search aria-label="搜索笔记与资料" title="全库检索 (⌘ K)" onClick={openSearch}>
          <Search size={15} strokeWidth={1.8} aria-hidden />
          <kbd className="topbar-kbd">⌘K</kbd>
        </button>
        <div className="topbar-timer" data-topbar-timer role="group" onClick={() => navigate('today')}>
          <button type="button" className="topbar-pill topbar-timer-main" aria-label="查看今日番茄钟">
            <Timer size={15} strokeWidth={1.8} aria-hidden />
            <span className="topbar-timer-phase">{PHASES[phase] ?? phase}</span>
            <time>{pad(secs / 60)}:{pad(secs % 60)}</time>
          </button>
          {miniAvailable && (
            <button type="button" className="topbar-mini" data-mini-timer-trigger aria-label="打开置顶迷你番茄钟" title="迷你番茄钟"
              onClick={(event) => { event.stopPropagation(); openMiniTimer() }}>
              <Maximize2 size={13} strokeWidth={1.9} aria-hidden />
            </button>
          )}
        </div>
        <button type="button" className="btn btn-ghost btn-icon topbar-icon" data-theme-toggle
          onClick={toggleTheme} aria-label={theme === 'light' ? '切换到深色' : '切换到浅色'}
          title={theme === 'light' ? '深色' : '浅色'}>
          {theme === 'light' ? <Moon size={16} strokeWidth={1.7} /> : <Sun size={16} strokeWidth={1.7} />}
        </button>
        <div className="menu-anchor account-anchor topbar-account">
          <button type="button" className="rail-user" data-account-trigger aria-haspopup="menu"
            aria-expanded={accountOpen} aria-label="账号菜单"
            title={account ? `${account.display_name} · ${aiUnlimited ? '内测特权 · AI 无限额度 · 无限制' : isPro ? 'Pro 会员' : '免费版'}` : '账号'}
            onClick={() => setAccountOpen((open) => !open)}>
            {(account?.display_name ?? '·').slice(0, 1).toUpperCase()}
          </button>
          {accountOpen && account && (
            <div className="menu menu-right account-menu" role="menu" aria-label="账号菜单">
              <div className="account-menu-head">
                <span className="account-menu-avatar" aria-hidden>{account.display_name.slice(0, 1).toUpperCase()}</span>
                <div className="account-menu-id">
                  <strong>{account.display_name}</strong>
                  <span>{account.email || account.phone || account.user_id}</span>
                  <span className={cx('account-plan-badge', isPro || aiUnlimited ? 'is-pro' : 'is-free')}>
                    {(isPro || aiUnlimited) && <Crown size={11} aria-hidden />}{aiUnlimited ? '内测特权 · AI 无限额度 · 无限制' : isPro ? 'Pro 会员' : '免费版'}
                  </span>
                </div>
              </div>
              {authUser && !isPro && !aiUnlimited && (
                <button type="button" role="menuitem" className="menu-item account-upgrade"
                  onClick={() => { setAccountOpen(false); openMembershipModal({ feature: 'AI 会员' }) }}>
                  <Crown size={15} strokeWidth={1.7} />
                  升级会员 · 解锁全部 AI
                </button>
              )}
              <div className="menu-sep" role="separator" />
              <button type="button" role="menuitem" className="menu-item is-danger" disabled={loggingOut}
                onClick={() => {
                  setAccountOpen(false)
                  setLoggingOut(true)
                  void logout().catch(() => toast('退出登录失败，请稍后重试')).finally(() => setLoggingOut(false))
                }}>
                <LogOut size={15} strokeWidth={1.7} />
                {loggingOut ? '正在退出…' : '退出登录'}
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  )
}
