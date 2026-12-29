import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/base.css'
import './styles/ui.css'
import './styles/menu.css'
import './styles/shell.css'
import './styles/desktop-chrome.css'
import { bootApi } from './api'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { applyDesktopPlatform, syncTitleBarTheme } from './lib/desktopChrome'

function syncThemeColor(): void {
  const dark = document.documentElement.dataset.theme === 'dark'
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'theme-color'
    document.head.appendChild(meta)
  }
  meta.content = dark ? '#1A1917' : '#FAF9F5'
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
}
const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)')
const syncMotionPreference = () => document.documentElement.classList.toggle('reduce-motion', motionPreference.matches)
syncMotionPreference()
motionPreference.addEventListener('change', syncMotionPreference)
const savedTheme = localStorage.getItem('lumina.theme')
if (savedTheme === 'dark' || savedTheme === 'light') document.documentElement.dataset.theme = savedTheme
function syncViewportHeight(): void {
  const height = window.visualViewport?.height ?? window.innerHeight
  document.documentElement.style.setProperty('--app-vh', `${Math.round(height)}px`)
}
syncThemeColor()
syncViewportHeight()
new MutationObserver(syncThemeColor).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
window.addEventListener('resize', syncViewportHeight, { passive: true })
window.addEventListener('orientationchange', syncViewportHeight, { passive: true })
window.visualViewport?.addEventListener('resize', syncViewportHeight, { passive: true })
document.documentElement.classList.toggle('is-touch', (navigator.maxTouchPoints ?? 0) > 0)
document.documentElement.classList.toggle('is-desktop', Boolean(window.attentionDesktop))
applyDesktopPlatform()
syncTitleBarTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light')

void bootApi().then(() =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  ),
)
