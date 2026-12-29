import { lazy, Suspense, useEffect, useSyncExternalStore } from 'react'
import { AppProvider, useApp } from './state/app'
import { api, apiMode } from './api'
import { Shell } from './components/Shell'
import { BrandLoader } from './components/BrandLoader'
import { useRoute } from './lib/hooks'
import { LearnView } from './views/learn/LearnView'

const IndexView = lazy(() => import('./views/IndexView').then((m) => ({ default: m.IndexView })))
const GraphView = lazy(() => import('./views/GraphView').then((m) => ({ default: m.GraphView })))
const ReviewView = lazy(() => import('./views/ReviewView').then((m) => ({ default: m.ReviewView })))
const TodayView = lazy(() => import('./study/TodayView'))
const AuthScreen = lazy(() => import('./views/auth/AuthScreen'))
const SettingsView = lazy(() => import('./views/settings/SettingsView'))
const DesktopUpdateWatcher = window.attentionDesktop && lazy(() => import('./views/desktop/DesktopUpdateWatcher'))
const OfflineBanner = lazy(() => import('./views/auth/OfflineEntry').then((m) => ({ default: m.OfflineBanner })))

const ROUTE_TITLES: Record<string, string> = {
  learn: '学习现场', studio: 'Studio 创作', index: '全库 AI', graph: '知识图谱',
  review: '间隔复习', today: '今日学习计划', companion: '学习陪伴',
}
const DEFAULT_TITLE = 'Attention — attention is all we need'
const SETTINGS_RETURN_KEY = 'attention.settings.return'
const ONBOARDING_KEY_PREFIX = 'attention.onboarding.v1:'
const SETTINGS_KEY_PREFIX = 'attention.settings.v1:'

function isSettingsHash(): boolean {
  return typeof window !== 'undefined' && (window.location.hash === '#/settings' || window.location.hash.startsWith('#/settings?'))
}

function subscribeHash(callback: () => void): () => void {
  window.addEventListener('hashchange', callback)
  return () => window.removeEventListener('hashchange', callback)
}

function useSettingsRoute(): boolean {
  return useSyncExternalStore(subscribeHash, isSettingsHash)
}

function recordOnboardingVisit(userId: string, visit: string): void {
  try {
    const key = ONBOARDING_KEY_PREFIX + userId
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null') as { visited?: unknown } | null
    const visited = Array.isArray(raw?.visited) ? raw!.visited.filter((item): item is string => typeof item === 'string') : []
    if (visited.includes(visit)) return
    localStorage.setItem(key, JSON.stringify({ visited: [...visited, visit].slice(0, 40) }))
    const bridge = (window as unknown as { attentionDesktop?: { uiPrefsSave?: unknown } }).attentionDesktop
    if (typeof bridge?.uiPrefsSave === 'function') {
      void import('./theme/prefsBridge').then(({ syncDesktopUiPrefs }) => syncDesktopUiPrefs(userId))
    }
  } catch { /* storage unavailable */ }
}

function defaultSpaceFor(userId: string): string {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY_PREFIX + userId) ?? 'null') as { defaultSpace?: unknown } | null
    if (raw && typeof raw.defaultSpace === 'string' && ['learn', 'index', 'graph', 'today', 'review'].includes(raw.defaultSpace)) {
      return raw.defaultSpace
    }
  } catch { /* storage unavailable */ }
  return 'learn'
}

function Spaces() {
  const route = useRoute()
  const { me, authUser } = useApp()
  const userId = authUser?.user_id ?? me?.user_id ?? ''
  useEffect(() => {
    const label = ROUTE_TITLES[route.space]
    document.title = label ? `${label} · Attention` : DEFAULT_TITLE
    return () => { document.title = DEFAULT_TITLE }
  }, [route.space])
  useEffect(() => {
    // useRoute caches the hash while mounted; Spaces remounts after #/settings, so re-sync the current hash.
    window.dispatchEvent(new Event('hashchange'))
  }, [])
  useEffect(() => {
    if (!me) return
    const raw = window.location.hash
    if (raw && raw !== '#' && raw !== '#/') return
    const target = defaultSpaceFor(authUser?.user_id ?? me.user_id)
    window.location.hash = '/' + target
  }, [me, authUser])
  useEffect(() => {
    if (!userId) return
    const [path, query = ''] = window.location.hash.replace(/^#\/?/, '').split('?')
    const params = new URLSearchParams(query)
    const visits: string[] = []
    if (path === 'graph') visits.push('graph')
    if (path === 'today') visits.push('today')
    if (path === 'review') visits.push('review')
    if (path === 'studio') visits.push('studio')
    if (path === 'index' && params.get('topic')) visits.push('vibe')
    if (!visits.length) return
    const timer = window.setTimeout(() => {
      const currentPath = window.location.hash.replace(/^#\/?/, '').split('?')[0]
      if (currentPath !== path) return
      for (const visit of visits) recordOnboardingVisit(userId, visit)
    }, 250)
    return () => window.clearTimeout(timer)
  }, [route.space, route.params, userId])
  useEffect(() => {
    if (!me || apiMode !== 'live') return
    let active = true
    let stop: (() => void) | undefined
    const settingsUserId = authUser?.user_id ?? me.user_id
    void import('./study/notifications').then(({ watchReminders }) => {
      if (active) stop = watchReminders(api.userId, settingsUserId)
    })
    return () => { active = false; stop?.() }
  }, [me?.user_id, authUser?.user_id])
  return (
    <Shell space={route.space}>
      {(route.space === 'learn' || route.space === 'studio') && (
        <LearnView params={route.params} studioRoute={route.space === 'studio'} />
      )}
      <Suspense fallback={<BrandLoader variant="panel" label="正在切换视图…" />}>
        {route.space === 'index' && <IndexView params={route.params} />}
        {route.space === 'graph' && <GraphView params={route.params} />}
        {route.space === 'review' && <ReviewView />}
        {route.space === 'today' && <TodayView key={me?.user_id} />}
      </Suspense>
    </Shell>
  )
}

function Root() {
  const { authStatus } = useApp()
  const settingsRoute = useSettingsRoute()
  useEffect(() => {
    if (authStatus !== 'authenticated') return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return
      if (!(event.metaKey || event.ctrlKey) || event.key !== ',') return
      if (isSettingsHash()) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
      event.preventDefault()
      try { sessionStorage.setItem(SETTINGS_RETURN_KEY, window.location.hash || '#/learn') } catch { /* storage unavailable */ }
      window.location.hash = '/settings'
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [authStatus])
  if (authStatus === 'loading') return <BrandLoader variant="splash" label="正在进入学习现场…" />
  if (authStatus === 'unauthenticated') {
    return <Suspense fallback={<BrandLoader variant="splash" />}><AuthScreen /></Suspense>
  }
  if (settingsRoute) {
    return (
      <Suspense fallback={<BrandLoader variant="splash" label="正在打开设置中心…" />}>
        <SettingsView />
      </Suspense>
    )
  }
  return <Spaces />
}

function AppFrame() {
  const { offline, authStatus } = useApp()
  return (
    <>
      {authStatus === 'authenticated' && offline && (
        <Suspense fallback={null}><OfflineBanner /></Suspense>
      )}
      <Root />
    </>
  )
}

export function App() {
  return (
    <AppProvider>
      <AppFrame />
      {DesktopUpdateWatcher && <DesktopUpdateWatcher />}
    </AppProvider>
  )
}
