import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check } from 'lucide-react'
import { api, apiMode, ApiError, docs } from '../api'
import type { SourceMeta } from '../api'
import { mergeSources } from '../api/sources'
import type { Avatar, Me } from '../api/types'
import type { LearningProfile } from '../paper/types'
import { mergeAuthIntoMe, normalizeAuthUser } from './authUser'
import { emitUserSwitch } from './userSwitch'
import { syncTitleBarTheme } from '../lib/desktopChrome'
import {
  authBase, clearAuthStorage, desktopBridge, hydrateDesktopPrefs, readMarker, readProfile, setIdentity,
  setOfflineRuntime, validateMarker, writeMarker,
  type DesktopAuthStateLike,
} from './desktopAuth'

export type Theme = 'light' | 'dark'
export type AuthStatus = 'loading' | 'unauthenticated' | 'authenticated'

export interface AuthUserSummary {
  user_id: string
  email?: string | null
  phone?: string | null
  display_name: string
  plan: 'free' | 'pro'
  plan_until?: string | null
  username?: string | null
  role?: string
  is_test?: boolean
  ai_unlimited?: boolean
  ai_used?: number
  ai_limit?: number
  storage_bytes?: number
  storage_limit_bytes?: number
}

interface AppCtx {
  theme: Theme
  toggleTheme: () => void
  me: Me | null
  setAvatar: (a: Avatar) => Promise<void>
  addVoiceUsage: (sec: number) => void
  /** Re-read GET /me so voice_used_sec / voice_limit_sec match the server. */
  refreshMe: () => Promise<void>
  /** Apply an authoritative learning-profile PATCH response without waiting for /me. */
  syncLearningProfile: (profile: LearningProfile) => void
  sources: SourceMeta[]
  refreshSources: () => Promise<void>
  /** Loads the explicit sample course; only reachable from the optional examples. */
  loadSample: () => Promise<string | null>
  /** Bumped whenever note/review data changes so other spaces refetch. */
  version: number
  bump: () => void
  toast: (msg: ReactNode) => void
  /** Companion mode (tutor socket, 3D stage) is off unless the user turns it on. */
  companion: boolean
  setCompanion: (on: boolean) => void
  examples: boolean
  setExamples: (open: boolean) => void
  authStatus: AuthStatus
  authUser: AuthUserSummary | null
  isPro: boolean
  aiRequiresMembership: boolean
  authDevMode: boolean
  offline: boolean
  offlineReason: string | null
  offlineSince: string | null
  retryOnline: () => Promise<'online' | 'offline' | 'signed_out' | 'error'>
  logout: () => Promise<void>
  redeemCode: (code: string) => Promise<{ ok: boolean; error?: string; plan?: 'free' | 'pro' }>
  /** V14-27/28: season (90-day absolute), one-time BYOK unlock and non-blocking cancellation. */
  redeemSeason: (code: string, seasonId: string) => Promise<{
    ok: boolean; error?: string; plan?: 'free' | 'pro'; plan_until?: string | null; first_paid_at?: string | null
  }>
  redeemByok: (code: string) => Promise<{ ok: boolean; error?: string; byok_unlocked_at?: string | null }>
  cancelSeason: (reason?: string | null) => Promise<{
    ok: boolean; error?: string; plan_until?: string | null; feedback_recorded?: boolean
  }>
  refreshAuth: () => Promise<void>
}

const Ctx = createContext<AppCtx | null>(null)

export function useApp(): AppCtx {
  const c = useContext(Ctx)
  if (!c) throw new Error('useApp outside provider')
  return c
}

function initialTheme(): Theme {
  const saved = localStorage.getItem('lumina.theme')
  if (saved === 'light' || saved === 'dark') return saved
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>(initialTheme)
  const [me, setMe] = useState<Me | null>(null)
  const [sources, setSources] = useState<SourceMeta[]>(() => api.knownSources())
  const [version, setVersion] = useState(0)
  const [toasts, setToasts] = useState<{ id: number; msg: ReactNode }[]>([])
  const [authStatus, setAuthStatus] = useState<AuthStatus>('loading')
  const [authUser, setAuthUser] = useState<AuthUserSummary | null>(null)
  const [authDevMode, setAuthDevMode] = useState(false)
  const [offline, setOfflineState] = useState(false)
  const [offlineInfo, setOfflineInfo] = useState<{ reason: string | null; since: string | null }>({ reason: null, since: null })
  const offlineRef = useRef(false)
  const retryingOnline = useRef(false)
  // Deliberately not persisted: every cold start reads and writes with zero 3D, sockets or RAF.
  const [companion, setCompanionState] = useState(false)
  const [examples, setExamples] = useState(false)
  const sessionSeq = useRef(0)
  const profileSeqRef = useRef(0)
  const authUserRef = useRef<AuthUserSummary | null>(null)
  const setAuth = (user: AuthUserSummary | null) => {
    const previous = authUserRef.current?.user_id ?? ''
    authUserRef.current = user
    setAuthUser(user)
    setMe((m) => mergeAuthIntoMe(m, user))
    if (user && previous && previous !== user.user_id) emitUserSwitch(user.user_id)
  }
  const applyProfile = (profile: Me, reqSeq: number, uid: string | undefined, profileSeq: number) => {
    const user = authUserRef.current
    if (reqSeq !== sessionSeq.current || user?.user_id !== uid || (uid && profile.user_id !== uid)) return
    setMe((prev) => {
      const next = mergeAuthIntoMe(profile, user)
      return next && prev && profileSeq !== profileSeqRef.current
        ? { ...next, learning_profile: prev.learning_profile } : next
    })
  }
  const applyOfflineState = (on: boolean, state?: DesktopAuthStateLike) => {
    offlineRef.current = on
    setOfflineState(on)
    setOfflineInfo(on ? { reason: state?.offlineReason ?? null, since: state?.offlineSince ?? null } : { reason: null, since: null })
    setOfflineRuntime(on)
  }
  const clearAuth = () => {
    sessionSeq.current += 1; setAuth(null); setIdentity(null); setAuthDevMode(false); setMe(null); setAuthStatus('unauthenticated')
    applyOfflineState(false)
    // Always notify: a cold start can hold a bearer profile in `me` without ever populating authUserRef.
    emitUserSwitch('')
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('lumina.theme', theme)
    syncTitleBarTheme(theme)
  }, [theme])

  useEffect(() => {
    const sync = (event: Event) => {
      const next = (event as CustomEvent<unknown>).detail
      if (next === 'light' || next === 'dark') setTheme(next)
    }
    window.addEventListener('attention:theme-changed', sync)
    return () => window.removeEventListener('attention:theme-changed', sync)
  }, [])

  const loadSources = useCallback(async () => {
    const seq = sessionSeq.current
    try {
      const server = await docs.sources()
      if (sessionSeq.current !== seq) return
      setSources(mergeSources(server, api.knownSources()))
    } catch {
      if (sessionSeq.current !== seq) return
      setSources(api.knownSources())
    }
  }, [])

  const refreshSources = loadSources

  const syncSession = async (seq: number, guard: (uid?: string) => boolean, boot: boolean) => {
    const bridge = desktopBridge()
    if (bridge?.authState) {
      const state = await bridge.authState().catch(() => null) ?? null
      if (!guard()) return
      if (!state) return boot ? clearAuth() : undefined
      const user = normalizeAuthUser(state.user)
      if (!state.loggedIn || !user) return clearAuth()
      applyOfflineState(state.mode === 'offline', state)
      const uid = user.user_id
      setIdentity(uid)
      setAuth(user)
      if (boot) setAuthDevMode(Boolean(state.devOtp))
      try {
        const ps = profileSeqRef.current
        const profile = await readProfile()
        if (!guard(uid)) return
        applyProfile(profile, seq, uid, ps)
      } catch (error) {
        if (!guard(uid)) return
        if (error instanceof ApiError && error.status === 401) return clearAuth()
        if (boot) setMe(null)
      }
      await loadSources()
      if (!guard(uid)) return
      if (boot) await hydrateDesktopPrefs(uid)
      if (!guard(uid)) return
      setAuthStatus('authenticated')
      return
    }
    applyOfflineState(false)
    const token = localStorage.getItem('lumina_bearer_token')?.trim()
    if (!token) return clearAuth()
    const marker = readMarker()
    let user: AuthUserSummary | null = null
    if (marker) {
      const check = await validateMarker(token, marker)
      if (!guard()) return
      if (!check.ok) {
        if (check.invalid) clearAuthStorage()
        return clearAuth()
      }
      user = check.user
      setAuth(user)
    }
    let uid = user?.user_id
    const ps = profileSeqRef.current
    const profile = await readProfile().catch(() => null)
    if (!guard(uid)) return
    if (!profile) { clearAuth(); return }
    if (user) {
      if (user.user_id !== profile.user_id) return clearAuth()
      writeMarker({ ...marker!, user })
      if (!boot) setIdentity(uid!)
      setAuthDevMode(Boolean(marker!.devOtp))
    }
    if (!boot && !user) uid = authUserRef.current?.user_id
    applyProfile(profile, seq, uid, ps)
    if (boot) {
      await loadSources()
      if (guard(uid)) setAuthStatus('authenticated')
    } else {
      refreshSources()
      if (user) setAuthStatus('authenticated')
    }
  }

  useEffect(() => {
    let alive = true
    const bootSeq = sessionSeq.current
    const guard = (uid?: string) => alive && sessionSeq.current === bootSeq && (!uid || authUserRef.current?.user_id === uid)
    const boot = async () => {
      if (apiMode === 'mock') {
        try {
          const profile = await api.me()
          if (!guard()) return
          setMe(profile)
          await loadSources()
          if (!guard()) return
          setAuthStatus('authenticated')
        } catch {
          if (!guard()) return
          clearAuth()
        }
        return
      }
      // Live web mode is fail-closed: no token never mounts the Shell, regardless of backend JWT config.
      await syncSession(bootSeq, guard, true)
    }
    void boot()
    return () => { alive = false }
  }, [loadSources])

  useEffect(() => {
    const bridge = desktopBridge()
    if (!bridge?.onAuthState) return
    return bridge.onAuthState((state) => {
      const user = normalizeAuthUser(state?.user)
      if (state?.loggedIn && user) {
        const cameOnline = offlineRef.current && state.mode !== 'offline'
        if (authUserRef.current?.user_id !== user.user_id) sessionSeq.current += 1
        const seq = sessionSeq.current
        applyOfflineState(state.mode === 'offline', state)
        setIdentity(user.user_id)
        setAuth(user)
        const ps = profileSeqRef.current
        void readProfile().then((p) => applyProfile(p, seq, user.user_id, ps), () => {})
        if (cameOnline) void loadSources()
        void hydrateDesktopPrefs(user.user_id).then(() => { if (seq === sessionSeq.current && authUserRef.current?.user_id === user.user_id) setAuthStatus('authenticated') })
      } else if (!state?.loggedIn) {
        sessionSeq.current += 1
        clearAuth()
      }
    })
  }, [loadSources])

  const refreshAuth = useCallback(async () => {
    const seq = sessionSeq.current
    await syncSession(seq, () => sessionSeq.current === seq, false)
  }, [loadSources])

  const retryOnline = useCallback(async (): Promise<'online' | 'offline' | 'signed_out' | 'error'> => {
    const bridge = desktopBridge()
    if (!bridge?.authRetryOnline || retryingOnline.current) return offlineRef.current ? 'offline' : 'online'
    retryingOnline.current = true
    try {
      const state = await bridge.authRetryOnline().catch(() => null)
      if (!state) return 'error'
      const user = normalizeAuthUser(state.user)
      if (state.loggedIn && user && state.mode === 'offline') {
        applyOfflineState(true, state)
        setIdentity(user.user_id)
        setAuth(user)
        setAuthStatus('authenticated')
        return 'offline'
      }
      if (!state.loggedIn || !user) {
        clearAuthStorage()
        clearAuth()
        setSources(api.knownSources())
        return 'signed_out'
      }
      const seq = ++sessionSeq.current
      applyOfflineState(false, state)
      setIdentity(user.user_id)
      setAuth(user)
      const guard = (uid?: string) => sessionSeq.current === seq && (!uid || authUserRef.current?.user_id === uid)
      try {
        const ps = profileSeqRef.current
        const profile = await readProfile()
        if (guard(user.user_id)) applyProfile(profile, seq, user.user_id, ps)
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) { clearAuth(); return 'signed_out' }
      }
      await loadSources()
      if (!guard(user.user_id)) return 'error'
      await hydrateDesktopPrefs(user.user_id)
      if (!guard(user.user_id)) return 'error'
      setAuthStatus('authenticated')
      return 'online'
    } finally {
      retryingOnline.current = false
    }
  }, [loadSources])

  const logout = useCallback(async () => {
    const bridge = desktopBridge()
    sessionSeq.current += 1
    if (bridge?.authLogout) {
      await bridge.authLogout()
    } else {
      try {
        const token = localStorage.getItem('lumina_bearer_token')?.trim()
        const marker = readMarker()
        const base = authBase(marker)
        if (token) {
          await fetch(base + '/auth/logout', {
            method: 'POST', headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000),
          }).catch(() => {})
        }
      } catch { /* local state is cleared when the web logout call fails */ }
    }
    clearAuthStorage()
    clearAuth()
    setSources(api.knownSources())
  }, [])

  const redeemCode = useCallback(async (raw: string): Promise<{ ok: boolean; error?: string; plan?: 'free' | 'pro' }> => {
    const code = raw.trim()
    if (!code) return { ok: false, error: '请输入兑换码或测试激活码' }
    const seq = sessionSeq.current, uid = authUserRef.current?.user_id
    const stale = () => sessionSeq.current !== seq || authUserRef.current?.user_id !== uid
    const bridge = desktopBridge()
    if (bridge?.authRedeem) {
      try {
        const result = await bridge.authRedeem(code)
        if (stale()) return { ok: false, error: '请先登录后再激活' }
        const user = normalizeAuthUser(result)
        if (!user) return { ok: false, error: '激活响应无效，请稍后重试' }
        setAuth(user)
        setAuthStatus('authenticated')
        return { ok: true, plan: user.plan }
      } catch (error) {
        return { ok: false, error: error instanceof Error && error.message ? error.message : '激活失败，请稍后重试' }
      }
    }
    const token = localStorage.getItem('lumina_bearer_token')?.trim()
    if (!token) return { ok: false, error: '请先登录后再激活' }
    const marker = readMarker()
    const base = authBase(marker)
    try {
      const response = await fetch(base + '/auth/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(8000),
      })
      const parsed: unknown = await response.json().catch(() => null)
      const data = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
      if (!response.ok) {
        return { ok: false, error: typeof data.detail === 'string' ? data.detail : '激活失败，请稍后重试' }
      }
      if (stale()) return { ok: false, error: '请先登录后再激活' }
      const user = normalizeAuthUser(data.user)
      if (!user) return { ok: false, error: '认证服务响应无效' }
      writeMarker({ ...(marker ?? { server: base }), user })
      setAuth(user)
      setAuthStatus('authenticated')
      return { ok: true, plan: user.plan }
    } catch {
      return { ok: false, error: '无法连接认证服务，请稍后重试' }
    }
  }, [])

  // V14-27/28 auth calls are lazy so their helper code never grows the cold entry bundle.
  const redeemSeason = useCallback(async (code: string, seasonId: string) =>
    (await import('./authActions')).redeemSeason(code, seasonId), [])

  const redeemByok = useCallback(async (code: string) =>
    (await import('./authActions')).redeemByok(code), [])

  const cancelSeason = useCallback(async (reason?: string | null) =>
    (await import('./authActions')).cancelSeason(reason), [])

  const toast = useCallback((msg: ReactNode) => {
    const id = Date.now() + Math.random()
    setToasts((t) => [...t.slice(-2), { id, msg }])
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 2800)
  }, [])

  const bump = useCallback(() => setVersion((v) => v + 1), [])

  const loadSample = useCallback(async () => {
    const { SAMPLE_COURSE, SAMPLE_NOTES } = await import('../api/sample')
    const course = await api.createSource(SAMPLE_COURSE)
    await api.createSource(SAMPLE_NOTES)
    refreshSources()
    bump()
    return course.source_id
  }, [refreshSources, bump])

  const setAvatar = useCallback(async (a: Avatar) => {
    const seq = sessionSeq.current, uid = authUserRef.current?.user_id, ps = profileSeqRef.current
    setMe((m) => (m ? { ...m, avatar: a } : m))
    try { applyProfile(await api.patchMe(a), seq, uid, ps) } catch { /* optimistic: the stage already switched */ }
  }, [])

  const addVoiceUsage = useCallback(
    (sec: number) => setMe((m) => (m ? { ...m, voice_used_sec: Math.min(m.voice_limit_sec, Math.max(0, m.voice_used_sec + sec)) } : m)),
    [],
  )

  const refreshMe = useCallback(() => {
    const seq = sessionSeq.current, uid = authUserRef.current?.user_id, ps = profileSeqRef.current
    return readProfile().then((p) => applyProfile(p, seq, uid, ps), () => {})
  }, [])

  const syncLearningProfile = useCallback((profile: LearningProfile) => {
    profileSeqRef.current++
    setMe((m) => (m ? { ...m, learning_profile: profile } : m))
  }, [])

  useEffect(() => {
    if (apiMode !== 'mock') return
    const probe = window as Window & { __refreshMe?: () => void }
    probe.__refreshMe = refreshMe
    return () => { delete probe.__refreshMe }
  }, [refreshMe])

  const setCompanion = setCompanionState

  const isPro = authUser ? authUser.plan === 'pro' : me?.plan === 'pro'
  const aiRequiresMembership = Boolean(authUser && authUser.plan !== 'pro' && !authUser.ai_unlimited)

  const value = useMemo<AppCtx>(
    () => ({
      theme,
      toggleTheme: () => setTheme((t) => (t === 'light' ? 'dark' : 'light')),
      me,
      setAvatar,
      addVoiceUsage,
      refreshMe,
      syncLearningProfile,
      sources,
      refreshSources,
      loadSample,
      version,
      bump,
      toast,
      companion,
      setCompanion,
      examples,
      setExamples,
      authStatus,
      authUser,
      isPro,
      aiRequiresMembership,
      authDevMode,
      offline,
      offlineReason: offlineInfo.reason,
      offlineSince: offlineInfo.since,
      retryOnline,
      logout,
      redeemCode,
      redeemSeason,
      redeemByok,
      cancelSeason,
      refreshAuth,
    }),
    [theme, me, sources, version, authStatus, authUser, authDevMode, offline, offlineInfo, companion, examples],
  )

  return (
    <Ctx.Provider value={value}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className="toast">
            <Check size={14} strokeWidth={2} />
            <span>{t.msg}</span>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  )
}
