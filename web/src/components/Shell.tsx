import { lazy, Suspense, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Moon, Sun } from 'lucide-react'
import { useShortcut } from '../lib/shortcuts'
import { navigate, type Space } from '../lib/hooks'
import { subscribeMembershipModal, type PaywallRequest } from '../lib/paywall'
import { useRail } from '../lib/railState'
import { useApp } from '../state/app'
import { audioActive, onAudioActive } from '../state/audioActive'
import { emitUserSwitch } from '../state/userSwitch'
import { useActiveSkin } from '../theme/skinGate'
import type { SkinPageKey } from '../theme/backgrounds/types'
import { FocusProvider } from '../study/FocusTimer'
import { cx } from '../lib/format'
import { OFFLINE_AI_MESSAGE } from '../state/desktopAuth'

const CompanionMode = lazy(() => import('../views/companion/CompanionMode'))
const ExamplesDialog = lazy(() => import('../views/examples/ExamplesDialog'))
const MembershipModal = lazy(() => import('../views/auth/MembershipModal'))
const SkinStage = lazy(() => import('../theme/backgrounds/SkinStage'))
const MiniAudioBar = lazy(() => import('./MiniAudioBar').then((m) => ({ default: m.MiniAudioBar })))
const ShortcutsHelp = lazy(() => import('./ShortcutsHelp'))
const TopBar = lazy(() => import('./TopBar'))
const NavRail = lazy(() => import('./NavRail'))
const hasMiniTimer = typeof window !== 'undefined' &&
  typeof (window as unknown as { attentionDesktop?: { miniTimerUpdate?: unknown } }).attentionDesktop?.miniTimerUpdate === 'function'
const MiniTimerBridge = hasMiniTimer ? lazy(() => import('../study/MiniTimerBridge')) : null

const SKIN_PAGES: Record<Space, SkinPageKey> = {
  learn: 'learn', studio: 'learn', index: 'index', graph: 'graph', today: 'today', review: 'review',
}

export function LogoMark({ size = 22, className }: { size?: number; className?: string }) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const leftPrism = `leftPrism-${uid}`
  const highPrism = `highPrism-${uid}`
  return (
    <svg width={size} height={size} viewBox="0 0 201 259" aria-hidden fill="none"
      className={cx('logo-mark', className)} preserveAspectRatio="xMidYMid meet">
      <defs>
        <linearGradient id={leftPrism} x1="42" y1="254" x2="85" y2="201" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F8BCB8" />
          <stop offset="25%" stopColor="#CABAF9" />
          <stop offset="55%" stopColor="#B8EAF7" />
          <stop offset="75%" stopColor="#D2F6DF" />
          <stop offset="90%" stopColor="#FCEDB4" />
          <stop offset="100%" stopColor="#F9CBC7" />
        </linearGradient>
        <linearGradient id={highPrism} x1="85" y1="177" x2="135" y2="97" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F8BCB8" />
          <stop offset="25%" stopColor="#CABAF9" />
          <stop offset="55%" stopColor="#B8EAF7" />
          <stop offset="75%" stopColor="#D2F6DF" />
          <stop offset="90%" stopColor="#FCEDB4" />
          <stop offset="100%" stopColor="#F9CBC7" />
        </linearGradient>
      </defs>
      <path fill={`url(#${leftPrism})`} fillRule="evenodd" d="M43 213V258.6L71.7 235.3V187Z" />
      <path fill={`url(#${highPrism})`} fillRule="evenodd" d="M86 114V183.1L114.8 159.65V91Z" />
      <path fill="currentColor" fillRule="evenodd"
        d="M0 136L28.7 112.6V203.6L0 227ZM43 79.65L71.7 56.2V191.5L43 215.2ZM86 23.6L114.8 0V93.8L86 117.25ZM129 56.25L157.7 79.6V258.6L129 235.2ZM172 112.6L200.7 136V227L172 203.6Z" />
    </svg>
  )
}

export function ThemeToggle({ className }: { className?: string }) {
  const { theme, toggleTheme } = useApp()
  return (
    <button
      className={cx('btn btn-ghost btn-icon', className)}
      onClick={toggleTheme}
      aria-label={theme === 'light' ? '切换到深色' : '切换到浅色'}
      title={theme === 'light' ? '深色' : '浅色'}
    >
      {theme === 'light' ? <Moon size={16} strokeWidth={1.7} /> : <Sun size={16} strokeWidth={1.7} />}
    </button>
  )
}

function workbenchQuery() {
  const q = new URLSearchParams((window.location.hash.split('?')[1] ?? '').split('#')[0])
  return { doc: q.get('doc'), source: q.get('source'), offset: q.get('offset'), node: q.get('node'), t: q.get('t') }
}

export function Shell({ space, children }: { space: Space; children: ReactNode }) {
  const {
    me, companion, setCompanion, examples, setExamples, authUser, isPro, authDevMode,
    aiRequiresMembership, offline, redeemCode, redeemSeason, redeemByok, refreshAuth, refreshMe, toast, theme,
  } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? null
  const pageKey = SKIN_PAGES[space]
  const activeSkin = useActiveSkin(userId, pageKey)
  const rail = useRail(space)
  const [help, setHelp] = useState(false)
  const [audioOn, setAudioOn] = useState(() => audioActive())
  const lastUser = useRef('')
  const [member, setMember] = useState<PaywallRequest | null>(null)

  useEffect(() => onAudioActive(() => setAudioOn(true)), [])
  useEffect(() => {
    const id = userId ?? ''
    if (!id || id === lastUser.current) return
    if (lastUser.current) emitUserSwitch(id)
    lastUser.current = id
  }, [userId])
  useEffect(() => subscribeMembershipModal((request) => setMember(request)), [])
  useEffect(() => { if (companion && aiRequiresMembership) setCompanion(false) }, [companion, aiRequiresMembership, setCompanion])
  useShortcut((key) => {
    if (key === 'Mod+k') {
      setHelp(false)
      if (offline) { toast(OFFLINE_AI_MESSAGE); return true }
      if (space === 'index') {
        const input = document.querySelector<HTMLInputElement>('.search-input')
        input?.focus()
        input?.select()
      } else navigate('index')
      return true
    }
    if (key !== '?') return false
    setHelp(!help)
    return true
  })
  useEffect(() => {
    if (!help) return
    const close = (e: PointerEvent) => {
      if (e.target instanceof Element && !e.target.closest('#shortcut-help')) setHelp(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [help])

  const openSpace = (id: Space) => {
    if (offline && id === 'index') { toast(OFFLINE_AI_MESSAGE); return }
    navigate(id === 'learn' && space === 'studio' ? 'learn' : id, id === 'learn' && space === 'studio' ? workbenchQuery() : undefined)
  }

  return (
    <FocusProvider today={space === 'today'}><div className="shell" data-rail={rail.layout}>
      <Suspense fallback={null}><TopBar space={space} /></Suspense>
      <Suspense fallback={null}>
        <NavRail space={space} rail={rail} logo={<LogoMark size={30} />} desktopIcon={<LogoMark size={15} />}
          appChrome onOpenSpace={openSpace} onHelp={() => setHelp(true)} />
      </Suspense>
      {MiniTimerBridge && <Suspense fallback={null}><MiniTimerBridge /></Suspense>}
      <main className="stage">
        {activeSkin && (
          <Suspense fallback={null}>
            <SkinStage key={`${userId ?? 'guest'}:${pageKey}:${activeSkin}`} userId={userId} pageKey={pageKey} theme={theme} />
          </Suspense>
        )}
        {children}
      </main>
      {audioOn && <Suspense fallback={null}><MiniAudioBar /></Suspense>}
      {help && <Suspense fallback={null}><ShortcutsHelp /></Suspense>}
      {companion && (
        <Suspense fallback={null}>
          <CompanionMode />
        </Suspense>
      )}
      {examples && (
        <Suspense fallback={null}>
          <ExamplesDialog onClose={() => setExamples(false)} />
        </Suspense>
      )}
      {member && (
        <Suspense fallback={null}>
          <MembershipModal
            open
            request={member}
            currentPlan={isPro ? 'pro' : 'free'}
            devMode={authDevMode}
            devCode="ATTENTION-PRO-TEST"
            onClose={() => setMember(null)}
            onRedeem={async (code) => {
              const result = await redeemCode(code)
              if (result.ok) {
                await refreshAuth()
                refreshMe()
                window.dispatchEvent(new CustomEvent('attention:desktop-restarted'))
              }
              return result
            }}
            onSeasonRedeem={async (code, seasonId) => {
              const result = await redeemSeason(code, seasonId)
              if (result.ok) { refreshAuth(); refreshMe() }
              return result
            }}
            onByokRedeem={redeemByok}
          />
        </Suspense>
      )}
    </div></FocusProvider>
  )
}
