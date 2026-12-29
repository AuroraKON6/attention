import { Component, type CSSProperties, type ErrorInfo, type ReactNode } from 'react'

type State = { error: Error | null; attempt: number }

const pageStyle: CSSProperties = {
  position: 'fixed', inset: 0, zIndex: 1000, display: 'grid', placeItems: 'center', padding: 24,
  background: 'var(--bg, #FAF9F5)', color: 'var(--text, #26211D)',
  fontFamily: 'var(--font-sans, system-ui, sans-serif)', textAlign: 'center',
}
const cardStyle: CSSProperties = { maxWidth: 420, display: 'grid', gap: 12, justifyItems: 'center' }
const buttonStyle: CSSProperties = {
  minHeight: 44, padding: '0 20px', border: 0, borderRadius: 12, cursor: 'pointer',
  background: 'var(--accent, #C96442)', color: 'var(--text-on-accent, #fff)', font: '600 14px var(--font-sans, system-ui)',
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null, attempt: 0 }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn('[Attention] view render failed', error?.message, info.componentStack?.slice(0, 600))
  }

  private recover = () => this.setState(state => ({ error: null, attempt: state.attempt + 1 }))

  render() {
    if (!this.state.error) {
      return <div key={this.state.attempt} style={{ display: 'contents' }}>{this.props.children}</div>
    }
    return (
      <div className="error-boundary" role="alert" style={pageStyle}>
        <div style={cardStyle}>
          <h1 style={{ margin: 0, fontSize: 24, letterSpacing: '-0.02em' }}>页面暂时出了点问题</h1>
          <p style={{ margin: 0, color: 'var(--text-2, #574E46)', lineHeight: 1.7 }}>
            当前视图渲染异常，你的笔记与学习记录已安全保存。
          </p>
          <button type="button" style={buttonStyle} onClick={this.recover}>一键恢复当前页</button>
        </div>
      </div>
    )
  }
}

export default ErrorBoundary
