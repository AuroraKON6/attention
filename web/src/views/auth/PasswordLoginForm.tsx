import { useState, type FormEvent } from 'react'
import { ArrowRight, Eye, EyeOff, Lock, UserRound } from 'lucide-react'
import {
  isAuthApiError,
  type AuthClient,
  type AuthSuccess,
} from '../../api/v3_auth'
import { BrandLoader } from '../../components/BrandLoader'

export function PasswordLoginForm({
  client,
  identifier,
  onIdentifierChange,
  onSuccess,
}: {
  client: AuthClient
  identifier: string
  onIdentifierChange: (value: string) => void
  onSuccess: (result: AuthSuccess) => void
}) {
  const [password, setPassword] = useState('')
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const canSubmit = !busy && Boolean(identifier.trim()) && password.length > 0

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    if (!identifier.trim()) {
      setError('请输入账号')
      return
    }
    if (!password) {
      setError('请输入密码')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const result = await client.passwordLogin({ identifier: identifier.trim(), password })
      setPassword('')
      onSuccess(result)
    } catch (err) {
      if (isAuthApiError(err)) setError(err.message)
      else setError('登录失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="auth-form auth-password-form" onSubmit={handleSubmit} aria-busy={busy} noValidate>
      <div className="auth-field">
        <label htmlFor="auth-identifier">账号</label>
        <div className="auth-input-wrap">
          <span className="auth-input-icon" aria-hidden><UserRound size={16} strokeWidth={1.8} /></span>
          <input id="auth-identifier" name="identifier" type="text"
            autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            placeholder="用户名 / 邮箱 / 手机号" maxLength={254} value={identifier}
            onChange={(event) => {
              onIdentifierChange(event.target.value)
              setError(null)
            }} />
        </div>
      </div>

      <div className="auth-field">
        <label htmlFor="auth-password">密码</label>
        <div className="auth-input-wrap auth-password-wrap">
          <span className="auth-input-icon" aria-hidden><Lock size={16} strokeWidth={1.8} /></span>
          <input id="auth-password" name="password" type={visible ? 'text' : 'password'}
            autoComplete="current-password" placeholder="请输入密码" maxLength={256} value={password}
            onChange={(event) => {
              setPassword(event.target.value)
              setError(null)
            }} />
          <button type="button" className="auth-eye-btn"
            aria-label={visible ? '隐藏密码' : '显示密码'} aria-pressed={visible}
            title={visible ? '隐藏密码' : '显示密码'} onClick={() => setVisible((value) => !value)}>
            {visible ? <EyeOff size={16} strokeWidth={1.8} /> : <Eye size={16} strokeWidth={1.8} />}
          </button>
        </div>
      </div>

      {error && (
        <div className="auth-banner is-error" role="alert">
          <span>{error}</span>
        </div>
      )}

      <button type="submit" className="auth-submit" disabled={!canSubmit}>
        {busy ? <BrandLoader variant="inline" /> : null}
        <span>{busy ? '正在登录…' : '登录'}</span>
        {!busy && <ArrowRight size={16} strokeWidth={2} aria-hidden />}
      </button>
    </form>
  )
}
