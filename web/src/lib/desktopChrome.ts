type ChromeBridge = {
  platform?: string
  setTitleBarTheme?: (theme: 'light' | 'dark') => Promise<unknown>
}

function bridge(): ChromeBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as Window & { attentionDesktop?: ChromeBridge }).attentionDesktop
}

/** Marks the root platform so CSS can reserve native title-bar drag and caption areas. */
export function applyDesktopPlatform(): void {
  const platform = bridge()?.platform
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux') {
    document.documentElement.dataset.platform = platform
  }
}

export function syncTitleBarTheme(theme: 'light' | 'dark'): void {
  const send = bridge()?.setTitleBarTheme
  if (typeof send !== 'function') return
  try { void Promise.resolve(send(theme)).catch(() => { /* older desktop shells */ }) } catch { /* older desktop shells */ }
}
