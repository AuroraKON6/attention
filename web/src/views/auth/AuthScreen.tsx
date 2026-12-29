import { useEffect, useMemo, useState } from 'react'
import {
  createAuthClient,
  createBridgedAuthClient,
  type AuthBridge,
  type AuthConfig,
  type AuthUser,
} from '../../api/v3_auth'
import { useApp, type AuthUserSummary } from '../../state/app'
import type { DesktopAuthStateLike } from '../../state/desktopAuth'
import { AuthGate } from './AuthGate'

const AUTH_BASE_KEY = 'lumina.auth.baseUrl'
const SESSION_KEY = 'lumina.auth.session'

interface DesktopAuthResponse {
  ok: boolean
  status?: number
  data?: unknown
  detail?: string
  code?: string
  retryAfter?: number
}

interface DesktopAuthState extends DesktopAuthStateLike {
  loggedIn?: boolean
  authServerUrl?: string
  user?: AuthUserSummary | null
  error?: string
  errorStatus?: number
  errorCode?: string
  retryAfter?: number
}

interface DesktopAuthBridge {
  authState?: () => Promise<DesktopAuthState>
  onAuthState?: (listener: (state: DesktopAuthState) => void) => () => void
  authConfig?: () => Promise<DesktopAuthResponse>
  authSendCode?: (input: { identifier: string; purpose: 'login' | 'register' }) => Promise<DesktopAuthResponse>
  authVerify?: (input: { identifier: string; code: string; purpose: 'login' | 'register'; display_name?: string }) => Promise<DesktopAuthState>
  authPasswordLogin?: (identifier: string, password: string) => Promise<DesktopAuthState>
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function desktopBridge(): DesktopAuthBridge | undefined {
  return typeof window === 'undefined' ? undefined : (window as Window & { attentionDesktop?: DesktopAuthBridge }).attentionDesktop
}

function authConfigFromState(account: AuthUserSummary): AuthConfig {
  return {
    auth_required: true,
    channels: ['email', 'phone'],
    dev_otp: false,
    smtp_configured: false,
    sms_configured: false,
    password_login_enabled: true,
    otp_login_enabled: true,
    allow_self_register: true,
    test_accounts: [{
      user_id: account.user_id,
      username: account.username ?? null,
      email: account.email ?? null,
      phone: account.phone ?? null,
      display_name: account.display_name,
      role: account.role ?? 'user',
      is_test: true,
      plan: account.plan,
      plan_until: account.plan_until ?? null,
      ai_unlimited: account.ai_unlimited === true,
    }],
  }
}

export default function AuthScreen() {
  const { refreshAuth } = useApp()
  const desktop = desktopBridge()
  const useDesktopBridge = Boolean(desktop && typeof desktop.authSendCode === 'function')
  const [desktopServer, setDesktopServer] = useState<string>()
  const [desktopState, setDesktopState] = useState<DesktopAuthState | null>(null)

  useEffect(() => {
    if (!useDesktopBridge || !desktop?.authState) return
    let alive = true
    const adopt = (state: DesktopAuthState | null) => {
      if (!alive || !state) return
      setDesktopState(state)
      if (typeof state.authServerUrl === 'string') setDesktopServer(state.authServerUrl)
    }
    void desktop.authState().then(adopt).catch(() => {})
    const off = desktop.onAuthState?.(adopt)
    return () => { alive = false; off?.() }
  }, [desktop, useDesktopBridge])

  const desktopClient = useMemo(() => {
    if (!useDesktopBridge || !desktop) return undefined
    const bridge: AuthBridge = async (path, init) => {
      if (path === '/auth/config') {
        const res = desktop.authConfig ? await desktop.authConfig() : { ok: false, status: 503, detail: '认证服务不可用' }
        return res.ok ? jsonResponse(res.status ?? 200, res.data) : jsonResponse(res.status || 503, {
          detail: res.detail ?? '无法连接认证服务', ...(res.code ? { code: res.code } : {}),
        })
      }
      if (path === '/auth/send-code') {
        const input = JSON.parse(String(init.body ?? '{}')) as { identifier: string; purpose: 'login' | 'register' }
        const res = await desktop.authSendCode!(input)
        if (res.ok) return jsonResponse(res.status ?? 200, res.data)
        return jsonResponse(res.status || 400, {
          detail: res.detail ?? '发送失败', ...(res.code ? { code: res.code } : {}),
          ...(typeof res.retryAfter === 'number' ? { retry_after: res.retryAfter } : {}),
        })
      }
      if (path === '/auth/verify') {
        const input = JSON.parse(String(init.body ?? '{}')) as {
          identifier: string; code: string; purpose: 'login' | 'register'; display_name?: string
        }
        const state = await desktop.authVerify!(input)
        if (state?.loggedIn && state.user && !state.error) {
          return jsonResponse(200, {
            token: 'desktop-session', expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: authConfigFromState(state.user).test_accounts[0],
          })
        }
        return jsonResponse(state?.errorStatus || 400, {
          detail: state?.error || '验证失败',
          ...(state?.errorCode ? { code: state.errorCode } : {}),
          ...(typeof state?.retryAfter === 'number' ? { retry_after: state.retryAfter } : {}),
        })
      }
      if (path === '/auth/password-login') {
        const input = JSON.parse(String(init.body ?? '{}')) as { identifier: string; password: string }
        const state = desktop.authPasswordLogin
          ? await desktop.authPasswordLogin(input.identifier, input.password)
          : { loggedIn: false, error: '当前环境不支持账号密码登录', errorStatus: 503 }
        if (state?.loggedIn && state.user && !state.error) {
          return jsonResponse(200, {
            ok: true, token: 'desktop-session', expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: authConfigFromState(state.user).test_accounts[0],
          })
        }
        return jsonResponse(state?.errorStatus || 400, {
          detail: state?.error || '账号或密码错误',
          ...(state?.errorCode ? { code: state.errorCode } : {}),
          ...(typeof state?.retryAfter === 'number' ? { retry_after: state.retryAfter } : {}),
        })
      }
      return jsonResponse(404, { detail: 'not_found' })
    }
    return createBridgedAuthClient(bridge, { persistToken: false })
  }, [desktop, useDesktopBridge])

  const webClient = useMemo(() => {
    if (useDesktopBridge) return undefined
    return createAuthClient({
      baseUrl: () => {
        try { return localStorage.getItem(AUTH_BASE_KEY) || '' } catch { return '' }
      },
      persistToken: false,
    })
  }, [useDesktopBridge])

  async function onAuthenticated(result: { user: AuthUser; token: string }) {
    if (useDesktopBridge) {
      await refreshAuth()
      return
    }
    let devOtp = false
    try { devOtp = Boolean((await webClient?.config())?.dev_otp) } catch { /* dev hint stays hidden */ }
    let server = ''
    try {
      server = (localStorage.getItem(AUTH_BASE_KEY) || '').replace(/\/+$/, '')
      localStorage.setItem('lumina_bearer_token', result.token)
      localStorage.setItem('lumina.auth.token', result.token)
      localStorage.setItem(SESSION_KEY, JSON.stringify({ user: result.user, server, devOtp }))
    } catch { /* storage may be unavailable */ }
    window.location.reload()
  }

  if (useDesktopBridge) {
    return (
      <AuthGate
        client={desktopClient}
        baseUrl={desktopServer}
        offlineState={desktopState}
        onOfflineEntered={() => refreshAuth()}
        onAuthenticated={result => void onAuthenticated(result)}
      />
    )
  }
  return (
    <AuthGate
      onTokenChange={(token) => {
        if (!token) return
        try { localStorage.setItem('lumina_bearer_token', token) } catch { /* ignore */ }
      }}
      onAuthenticated={result => void onAuthenticated(result)}
    />
  )
}
