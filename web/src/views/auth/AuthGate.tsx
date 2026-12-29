import { lazy, Suspense, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Lock,
  Mail,
  Moon,
  RefreshCw,
  Smartphone,
  Sparkles,
  Sun,
} from 'lucide-react'
import {
  classifyIdentifier,
  createAuthClient,
  isAbortError,
  isAuthApiError,
  loadAuthBaseUrl,
  type AuthClient,
  type AuthConfig,
  type AuthDelivery,
  type AuthPurpose,
  type AuthSuccess,
  type AuthUser,
} from '../../api/v3_auth'
import { LogoMark } from '../../components/Shell'
import { BrandLoader } from '../../components/BrandLoader'
import { PasswordLoginForm } from './PasswordLoginForm'
import { OfflineEntry } from './OfflineEntry'
import type { DesktopAuthStateLike } from '../../state/desktopAuth'
import '../../styles/auth-gate.css'

type Theme = 'light' | 'dark'

const FEATURES = [
  { icon: Lock, title: '本地隐私笔记与图谱', text: '资料与思考留在你的设备，双向链接织成自己的知识网络。' },
  { icon: Sparkles, title: 'AI 图解与 Studio', text: '把难懂的概念讲清、画出来，变成可以反复观看的作品。' },
  { icon: RefreshCw, title: 'FSRS-6 遗忘曲线复习', text: '在快要忘记的那一刻准时出现，把短时记忆变成长期理解。' },
]

const GuestPracticeModal = lazy(() => import('../../components/GuestPracticeModal'))

function readTheme(): Theme {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

export interface AuthGateProps {
  /** Optional pre-built client (for example an Electron IPC bridge). */
  client?: AuthClient
  /** Initial Mac mini auth origin; falls back to localStorage and same-origin. */
  baseUrl?: string
  initialMode?: AuthPurpose
  onAuthenticated?: (result: AuthSuccess) => void
  onTokenChange?: (token: string | null) => void
  /** Explicit desktop offline entry signal; undefined in a normal browser. */
  offlineState?: DesktopAuthStateLike | null
  onOfflineEntered?: () => Promise<void> | void
}

/**
 * 01-Peak brand hero: five prism slats, a refracted rainbow beam and slow
 * orbital rings drawn with inline SVG and CSS keyframes. No media requests.
 */
function BrandHero({ theme }: { theme: Theme }) {
  return (
    <figure
      className="auth-brand-visual"
      data-auth-brand-visual=""
      data-theme={theme}
      aria-label="Attention 01-Peak 品牌动画"
    >
      <svg viewBox="0 0 560 315" role="img" aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id="abv-slat" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="var(--abv-slat-hi)" />
            <stop offset="0.48" stopColor="var(--abv-slat-mid)" />
            <stop offset="1" stopColor="var(--abv-slat-lo)" />
          </linearGradient>
          <linearGradient id="abv-beam" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="#f8bcb8" stopOpacity="0" />
            <stop offset="0.16" stopColor="#f8bcb8" />
            <stop offset="0.3" stopColor="#cabaf9" />
            <stop offset="0.45" stopColor="#b8eaf7" />
            <stop offset="0.6" stopColor="#d2f6df" />
            <stop offset="0.75" stopColor="#fcedb4" />
            <stop offset="0.9" stopColor="#f9cbc7" />
            <stop offset="1" stopColor="#f9cbc7" stopOpacity="0" />
          </linearGradient>
          <radialGradient id="abv-halo" cx="50%" cy="46%" r="52%">
            <stop offset="0" stopColor="var(--abv-halo)" stopOpacity="0.55" />
            <stop offset="0.62" stopColor="var(--abv-halo)" stopOpacity="0.12" />
            <stop offset="1" stopColor="var(--abv-halo)" stopOpacity="0" />
          </radialGradient>
          <filter id="abv-blur" x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="7" />
          </filter>
        </defs>

        <rect className="abv-backdrop" x="0" y="0" width="560" height="315" rx="0" />
        <ellipse className="abv-halo" cx="280" cy="150" rx="230" ry="132" fill="url(#abv-halo)" />

        <g className="abv-orbits" fill="none" stroke="var(--abv-ring)" strokeWidth="1">
          <ellipse cx="280" cy="156" rx="208" ry="86" strokeDasharray="2 9" opacity="0.7" />
          <ellipse className="abv-orbit-b" cx="280" cy="156" rx="164" ry="118" strokeDasharray="1 7" opacity="0.5" />
          <ellipse className="abv-orbit-c" cx="280" cy="156" rx="236" ry="58" strokeDasharray="16 12" opacity="0.36" />
          <circle cx="280" cy="156" r="128" strokeDasharray="1 5" opacity="0.42" />
        </g>

        <g className="abv-orbital-dots" fill="var(--abv-dot)">
          <circle className="abv-dot-a" cx="486" cy="146" r="3.2" />
          <circle className="abv-dot-b" cx="96" cy="184" r="2.4" />
          <circle className="abv-dot-c" cx="330" cy="48" r="2.1" />
          <circle className="abv-dot-a" cx="196" cy="264" r="2.6" />
        </g>

        <g className="abv-beam" transform="translate(280 160) rotate(-18)">
          <polygon className="abv-beam-core" points="-196,-10 196,-34 196,30 -196,12" fill="url(#abv-beam)" opacity="0.82" filter="url(#abv-blur)" />
          <polygon className="abv-beam-line" points="-196,-2 196,-17 196,7 -196,7" fill="url(#abv-beam)" opacity="0.72" />
        </g>

        <g className="abv-prisms">
          {[
            { x: 126, y: 96, h: 128, w: 26 },
            { x: 176, y: 66, h: 186, w: 28 },
            { x: 228, y: 34, h: 246, w: 30 },
            { x: 282, y: 72, h: 184, w: 28 },
            { x: 334, y: 104, h: 124, w: 26 },
          ].map((bar, i) => (
            <g key={bar.x} className={`abv-slat abv-slat-${i}`} style={{ ['--abv-i' as string]: i }}>
              <rect x={bar.x} y={bar.y} width={bar.w} height={bar.h} rx="5" fill="url(#abv-slat)" />
              <rect x={bar.x + 4} y={bar.y + 6} width="4" height={bar.h - 12} rx="2" fill="var(--abv-glint)" opacity="0.55" />
              <path
                className="abv-spire"
                d={`M${bar.x + bar.w / 2} ${bar.y - 12} L${bar.x + bar.w + 3} ${bar.y + 6} L${bar.x + bar.w / 2} ${bar.y + 18} L${bar.x - 3} ${bar.y + 6} Z`}
                fill="var(--abv-cap)"
                opacity="0.9"
              />
            </g>
          ))}
        </g>

        <g className="abv-refraction" fill="none" strokeLinecap="round">
          <path className="abv-ray abv-ray-0" d="M256 186 C330 198 402 210 474 236" stroke="#f8bcb8" />
          <path className="abv-ray abv-ray-1" d="M254 194 C328 212 400 228 468 252" stroke="#cabaf9" />
          <path className="abv-ray abv-ray-2" d="M258 200 C332 220 404 242 462 266" stroke="#b8eaf7" />
          <path className="abv-ray abv-ray-3" d="M260 206 C336 230 402 254 456 278" stroke="#d2f6df" />
          <path className="abv-ray abv-ray-4" d="M262 212 C334 240 398 264 448 288" stroke="#fcedb4" />
        </g>

        <g className="abv-sparkles" fill="var(--abv-spark)">
          <circle className="abv-spark abv-spark-0" cx="154" cy="118" r="2.4" />
          <circle className="abv-spark abv-spark-1" cx="244" cy="64" r="2.8" />
          <circle className="abv-spark abv-spark-2" cx="322" cy="104" r="2.2" />
          <circle className="abv-spark abv-spark-3" cx="404" cy="196" r="2.6" />
          <circle className="abv-spark abv-spark-4" cx="210" cy="232" r="2.1" />
        </g>
      </svg>
    </figure>
  )
}

/**
 * Split sign-in / register gate: brand panel on the left, authentication form on the right.
 */
export function AuthGate({
  client: injectedClient,
  baseUrl,
  initialMode = 'login',
  onAuthenticated,
  onTokenChange,
  offlineState,
  onOfflineEntered,
}: AuthGateProps) {
  const [mode, setMode] = useState<AuthPurpose>(initialMode)
  const [method, setMethod] = useState<'otp' | 'password'>('otp')
  const [identifier, setIdentifier] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [code, setCode] = useState('')
  const [cooldown, setCooldown] = useState(0)
  const [sending, setSending] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [delivery, setDelivery] = useState<AuthDelivery | null>(null)
  const [devCode, setDevCode] = useState<string | null>(null)
  const [config, setConfig] = useState<AuthConfig | null>(null)
  const [configState, setConfigState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [reloadKey, setReloadKey] = useState(0)
  const [serverUrl, setServerUrl] = useState(() => (baseUrl ?? loadAuthBaseUrl()).trim())
  const [theme, setTheme] = useState<Theme>(readTheme)
  const [authedUser, setAuthedUser] = useState<AuthUser | null>(null)
  const [guest, setGuest] = useState(false)

  const authClient = useMemo(
    () => injectedClient ?? createAuthClient({ baseUrl: () => serverUrl }),
    [injectedClient, serverUrl],
  )
  const hint = useMemo(() => classifyIdentifier(identifier), [identifier])

  // V14-21: reaching the unauthenticated gate (logout / account switch) wipes any
  // in-memory outbound audit immediately. Lazy-mounted, so no cold-entry cost.
  useEffect(() => {
    window.dispatchEvent(new Event('attention:outbound-audit-clear'))
  }, [])

  useEffect(() => {
    if (baseUrl === undefined) return
    setServerUrl(baseUrl.trim())
  }, [baseUrl])

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    setConfigState('loading')
    authClient.config(controller.signal)
      .then((next) => {
        if (!active) return
        setConfig(next)
        setConfigState('ready')
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return
        setConfig(null)
        setConfigState('error')
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [authClient, reloadKey])

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = window.setTimeout(() => setCooldown((value) => Math.max(0, value - 1)), 1000)
    return () => window.clearTimeout(timer)
  }, [cooldown])

  function toggleTheme() {
    const next: Theme = theme === 'light' ? 'dark' : 'light'
    setTheme(next)
    if (typeof document !== 'undefined') document.documentElement.dataset.theme = next
    try {
      localStorage.setItem('lumina.theme', next)
    } catch {
      /* theme still applies for this session */
    }
    window.dispatchEvent(new CustomEvent('attention:theme-changed', { detail: next }))
  }

  function switchMode(next: AuthPurpose) {
    if (next === mode) return
    setMode(next)
    setError(null)
    setNotice(null)
    setCode('')
    setDevCode(null)
    setDelivery(null)
  }

  function handleIdentifierChange(value: string) {
    setIdentifier(value)
    setCode('')
    setError(null)
    setNotice(null)
    setDevCode(null)
    setDelivery(null)
    setCooldown(0)
  }

  async function handleSendCode() {
    if (sending || cooldown > 0) return
    const current = classifyIdentifier(identifier)
    if (!current.valid) {
      setError(current.message || '请输入有效的邮箱或手机号')
      return
    }
    setSending(true)
    setError(null)
    setNotice(null)
    setDevCode(null)
    try {
      const result = await authClient.sendCode(identifier.trim(), mode)
      setDelivery(result.delivery)
      setDevCode(result.dev_code ?? null)
      setCooldown(Math.max(1, result.cooldown_sec || 60))
      setNotice(
        result.delivery === 'email'
          ? '验证码已发送至你的邮箱，请查收。'
          : result.delivery === 'sms'
            ? '验证码已发送至你的手机，请注意查收。'
            : '本地测试验证码已生成。',
      )
    } catch (err) {
      if (isAuthApiError(err)) {
        if (err.status === 429 && err.retryAfter) setCooldown(Math.max(1, Math.ceil(err.retryAfter)))
        setError(err.message)
      } else {
        setError('发送失败，请稍后重试')
      }
    } finally {
      setSending(false)
    }
  }

  async function handleVerify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (verifying) return
    const current = classifyIdentifier(identifier)
    if (!current.valid) {
      setError(current.message || '请输入有效的邮箱或手机号')
      return
    }
    if (!/^\d{6}$/.test(code)) {
      setError('请输入 6 位数字验证码')
      return
    }
    setVerifying(true)
    setError(null)
    setNotice(null)
    try {
      const input = {
        identifier: identifier.trim(),
        code,
        purpose: mode,
        ...(mode === 'register' && displayName.trim() ? { display_name: displayName.trim() } : {}),
      }
      const result = await authClient.verify(input)
      setAuthedUser(result.user)
      setCode('')
      setDevCode(null)
      setNotice(`登录成功，欢迎 ${result.user.display_name}。`)
      onTokenChange?.(result.token)
      onAuthenticated?.(result)
    } catch (err) {
      if (isAuthApiError(err)) {
        if (err.status === 429 && err.retryAfter) {
          setCooldown((value) => Math.max(value, Math.ceil(err.retryAfter ?? 0)))
        }
        setError(err.message)
      } else {
        setError('验证失败，请稍后重试')
      }
    } finally {
      setVerifying(false)
    }
  }

  function handlePasswordSuccess(result: AuthSuccess) {
    setAuthedUser(result.user)
    setError(null)
    setNotice(`登录成功，欢迎 ${result.user.display_name}。`)
    onTokenChange?.(result.token)
    onAuthenticated?.(result)
  }

  const otpEnabled = config ? config.otp_login_enabled !== false : true
  const allowRegister = config ? config.allow_self_register !== false && otpEnabled : true
  const passwordOnly = config !== null && !otpEnabled
  const activeMethod = passwordOnly ? 'password' : method
  const tabCount = (otpEnabled ? 1 : 0) + 1 + (allowRegister ? 1 : 0)
  const activeTab = activeMethod === 'password' ? (otpEnabled ? 1 : 0) : mode === 'register' && allowRegister ? tabCount - 1 : 0
  const canSend = !sending && cooldown <= 0
  const canSubmit = !verifying && hint.valid && code.length === 6

  useEffect(() => {
    if (!config) return
    if (!otpEnabled && method !== 'password') setMethod('password')
    if (mode === 'register' && !allowRegister) setMode('login')
  }, [config, otpEnabled, allowRegister, mode, method])

  return (
    <div className="auth-gate">
      <aside className="auth-brand-panel">
        <div className="auth-brand-top">
          <span className="auth-logo" aria-hidden>
            <LogoMark size={26} />
          </span>
          <div className="auth-brand-text">
            <span className="auth-brand-name">Attention</span>
            <span className="auth-brand-tag">attention is all we need</span>
          </div>
        </div>

        <div className="auth-brand-main">
          <BrandHero theme={theme} />

          <ul className="auth-features" aria-label="产品核心">
            {FEATURES.map(({ icon: Icon, title, text }) => (
              <li key={title}>
                <span className="auth-feature-icon" aria-hidden><Icon size={16} strokeWidth={1.8} /></span>
                <span className="auth-feature-copy">
                  <strong>{title}</strong>
                  <span>{text}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>

        <p className="auth-brand-foot">为认真理解世界的你而造 · 笔记与索引永久免费</p>
      </aside>

      <main className="auth-form-panel">
        <div className="auth-form-top">
          <button type="button" className="auth-theme-toggle" onClick={toggleTheme}
            aria-label={theme === 'light' ? '切换到深色主题' : '切换到浅色主题'}
            title={theme === 'light' ? '深色主题' : '浅色主题'}>
            {theme === 'light' ? <Moon size={16} strokeWidth={1.7} /> : <Sun size={16} strokeWidth={1.7} />}
          </button>
        </div>

        <div className="auth-form-shell">
          {!passwordOnly && (
            <div className="auth-tabs" role="tablist" aria-label="登录或注册"
              style={{ gridTemplateColumns: `repeat(${tabCount}, minmax(0, 1fr))` }}>
              <span
                className="auth-tab-indicator"
                aria-hidden
                style={{
                  width: `calc(${100 / tabCount}% - 4px)`,
                  transform: `translateX(calc(${activeTab} * (100% + 4px)))`,
                }}
              />
              {otpEnabled && (
                <button type="button" role="tab" aria-selected={activeMethod === 'otp' && mode === 'login'}
                  className="auth-tab" onClick={() => { setMethod('otp'); switchMode('login') }}>验证码登录</button>
              )}
              <button type="button" role="tab" aria-selected={activeMethod === 'password'} className="auth-tab"
                onClick={() => { setMethod('password'); setError(null); setNotice(null) }}>账号密码</button>
              {allowRegister && (
                <button type="button" role="tab" aria-selected={activeMethod === 'otp' && mode === 'register'}
                  className="auth-tab" onClick={() => { setMethod('otp'); switchMode('register') }}>注册新账号</button>
              )}
            </div>
          )}

          <OfflineEntry state={offlineState} onEntered={onOfflineEntered} />

          <header className="auth-heading">
            <h1>{activeMethod === 'password' ? '欢迎回来' : mode === 'login' ? '欢迎回来' : '开始新的理解'}</h1>
            <p>
              {activeMethod === 'password'
                ? passwordOnly
                  ? '内测邀请制 · 请输入管理员分配的账号与密码'
                  : '使用管理员分配的账号和密码登录，继续你的学习现场。'
                : mode === 'login'
                  ? '用邮箱或手机号接收 6 位验证码，继续你的学习现场。'
                  : '只需一个邮箱或手机号，笔记与索引永久免费，云端 AI 可按需升级会员。'}
            </p>
          </header>

          {activeMethod === 'password' ? (
            <PasswordLoginForm client={authClient} identifier={identifier}
              onIdentifierChange={handleIdentifierChange} onSuccess={handlePasswordSuccess} />
          ) : (
          <form className="auth-form" onSubmit={handleVerify} aria-busy={verifying || sending} noValidate>
            <div className="auth-field">
              <label htmlFor="auth-identifier">邮箱或手机号</label>
              <div className={`auth-input-wrap${identifier && !hint.valid ? ' is-invalid' : ''}`}>
                <span className="auth-input-icon" aria-hidden>
                  {hint.kind === 'email'
                    ? <Mail size={16} strokeWidth={1.8} />
                    : <Smartphone size={16} strokeWidth={1.8} />}
                </span>
                <input id="auth-identifier" name="identifier" type="text"
                  inputMode={hint.kind === 'email' ? 'email' : 'tel'} autoComplete="username"
                  autoCapitalize="none" autoCorrect="off" spellCheck={false}
                  placeholder="name@example.com 或 13800138000" value={identifier}
                  onChange={(event) => handleIdentifierChange(event.target.value)}
                  aria-describedby="auth-identifier-hint" />
              </div>
              <p
                id="auth-identifier-hint"
                className={`auth-field-hint${identifier ? (hint.valid ? ' is-ok' : ' is-bad') : ''}`}
              >
                {identifier && hint.message
                  ? hint.message
                  : '支持邮箱或中国大陆手机号，自动识别格式。'}
              </p>
            </div>

            {mode === 'register' && (
              <div className="auth-field">
                <label htmlFor="auth-display-name">昵称（可选）</label>
                <input id="auth-display-name" name="display_name" className="auth-plain-input" type="text"
                  maxLength={40} autoComplete="nickname" placeholder="希望我们怎么称呼你？"
                  value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
              </div>
            )}

            <div className="auth-field">
              <label htmlFor="auth-code">6 位验证码</label>
              <div className="auth-code-row">
                <input id="auth-code" name="code" className="auth-code-input" type="text"
                  inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6}
                  placeholder="000000" value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} />
                <button
                  type="button"
                  className="auth-code-btn"
                  onClick={handleSendCode}
                  disabled={!canSend}
                >
                  {sending && <BrandLoader variant="inline" />}
                  {sending ? '发送中…' : cooldown > 0 ? `${cooldown}s 后重发` : '获取验证码'}
                </button>
              </div>
            </div>

            {devCode && delivery === 'local_test' && (
              <div className="auth-devcode" role="status">
                <div className="auth-devcode-main">
                  <span className="auth-devcode-label">测试模式验证码</span>
                  <strong className="auth-devcode-value">{devCode}</strong>
                </div>
                <button type="button" className="auth-devcode-fill" onClick={() => setCode(devCode)}>
                  一键填入
                </button>
                <p>当前为本地测试发码，接入邮箱/短信服务后自动改为真发。</p>
              </div>
            )}

            {error && (
              <div className="auth-banner is-error" role="alert">
                <AlertCircle size={15} />
                <span>{error}</span>
              </div>
            )}

            {notice && !error && (
              <div className="auth-banner is-ok" role="status">
                <CheckCircle2 size={15} />
                <span>{notice}</span>
              </div>
            )}

            <button type="submit" className="auth-submit" disabled={!canSubmit}>
              {verifying ? <BrandLoader variant="inline" /> : null}
              <span>
                {verifying
                  ? '正在验证…'
                  : authedUser
                    ? `已登录：${authedUser.display_name}`
                    : mode === 'login' ? '登录' : '注册并登录'}
              </span>
              {!verifying && !authedUser && <ArrowRight size={16} strokeWidth={2} aria-hidden />}
            </button>
          </form>
          )}

          <div className={`auth-server-status is-${configState}`} role="status" aria-live="polite" data-auth-server-status>
            {configState === 'loading' ? (
              <>
                <span className="auth-status-dot is-loading" aria-hidden />
                <span>正在连接服务器…</span>
              </>
            ) : configState === 'error' ? (
              <>
                <span className="auth-status-dot is-warn" aria-hidden />
                <span>无法连接服务器</span>
                <button type="button" className="auth-status-retry" onClick={() => setReloadKey((value) => value + 1)}>
                  重试
                </button>
              </>
            ) : (
              <>
                <span className="auth-status-dot is-ok" aria-hidden />
                <span>已连接服务器</span>
              </>
            )}
          </div>

          <button type="button" className="auth-guest-entry" data-guest-entry onClick={() => setGuest(true)}>
            先体验一下（无需账号）
          </button>
        </div>
      </main>
      {guest && (
        <Suspense fallback={null}>
          <GuestPracticeModal onClose={() => setGuest(false)} />
        </Suspense>
      )}
    </div>
  )
}

export default AuthGate
