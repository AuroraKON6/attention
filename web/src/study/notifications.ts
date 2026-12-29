import { api } from '../api'
import { study } from '../api/v3_study'
import { pluginEnabledFor, readSettingRaw } from '../lib/settingsFlags'

const deviceKey = (scope: string) => 'lumina.reminders.' + encodeURIComponent(scope)
const mobile = () => matchMedia('(pointer: coarse)').matches || /Android|Mobile/i.test(navigator.userAgent)

export function enabled(scope: string) {
  return 'Notification' in window && Notification.permission === 'granted' &&
    localStorage.getItem(deviceKey(scope)) === 'on'
}

export async function authorize(scope: string) {
  try {
    if (!isSecureContext || !('Notification' in window) || await Notification.requestPermission() !== 'granted') return false
    if (mobile()) await navigator.serviceWorker.register('/sw.js')
    localStorage.setItem(deviceKey(scope), 'on')
    return true
  } catch {
    return false
  }
}

export function silence(scope: string) {
  localStorage.setItem(deviceKey(scope), 'off')
}

export function localTime(tz: string) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format()
}

function localClock() {
  const now = new Date()
  return String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0')
}

function localDay() {
  const now = new Date()
  return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0')
}

function reviewAlertEnabled(settingsUserId: string): boolean {
  return readSettingRaw(settingsUserId, 'dailyReviewAlert', readSettingRaw(settingsUserId, 'fsrsNotify', true)) === true
}

function reviewAlertTime(settingsUserId: string): string {
  const time = /^([01]\d|2[0-3]):[0-5]\d$/
  const primary = readSettingRaw<unknown>(settingsUserId, 'dailyReviewTime', undefined)
  if (typeof primary === 'string' && time.test(primary)) return primary
  const fallback = readSettingRaw<unknown>(settingsUserId, 'reviewReminderTime', '20:00')
  return typeof fallback === 'string' && time.test(fallback) ? fallback : '20:00'
}

async function show(tag: string, count: number) {
  const title = 'FSRS-6 复习提醒'
  const options = { body: `今天有 ${count} 条笔记到期需要 FSRS-6 复习。`, tag }
  if (mobile()) {
    await navigator.serviceWorker.register('/sw.js')
    const registration = await navigator.serviceWorker.ready
    await registration.showNotification(title, options)
  } else {
    const notice = new Notification(title, options)
    notice.onclick = () => {
      notice.close()
      window.focus()
      location.hash = '/review'
    }
  }
}

// Opt-in belongs to this browser and verified account. A foreground page is required.
export function watchReminders(scope: string, settingsUserId = scope) {
  let disposed = false
  let checking = false
  const key = deviceKey(scope) + '.last'
  const quiet = () => disposed || !enabled(scope) || document.hidden ||
    document.querySelector('[role=dialog], .cm-editor, iframe') ||
    document.activeElement?.matches('textarea, input, [contenteditable=true]') ||
    Array.from(document.querySelectorAll('video, audio')).some(el => !(el as HTMLMediaElement).paused)
  async function check() {
    if (checking || quiet() || !reviewAlertEnabled(settingsUserId) || !pluginEnabledFor(settingsUserId, 'fsrs')) return
    if (localClock() < reviewAlertTime(settingsUserId)) return
    const day = localDay()
    if (localStorage.getItem(key) === day) return
    checking = true
    try {
      const preferences = await study.settings()
      if (preferences.settings.mode === 'free') return
      const due = await api.due(100)
      const count = due.total ?? due.items?.length ?? 0
      if (!count) return
      const once = async () => {
        if (quiet() || localStorage.getItem(key) === day) return
        await show('lumina.' + scope + '.' + day, count)
        localStorage.setItem(key, day)
      }
      if (navigator.locks) await navigator.locks.request(key, once)
      else await once()
    } catch {
      // Offline, denied or unsupported: the in-app list remains available.
    } finally {
      checking = false
    }
  }
  void check()
  const openReview = (event: MessageEvent) => {
    if (event.data === 'open-review') location.hash = '/review'
    if (event.data === 'open-today') location.hash = '/today'
  }
  navigator.serviceWorker?.addEventListener('message', openReview)
  const timer = window.setInterval(check, 60000)
  window.addEventListener('focus', check)
  window.addEventListener('hashchange', check)
  document.addEventListener('visibilitychange', check)
  window.addEventListener('study-reminders', check)
  window.addEventListener('attention:settings-changed', check)
  return () => {
    disposed = true
    navigator.serviceWorker?.removeEventListener('message', openReview)
    clearInterval(timer)
    window.removeEventListener('focus', check)
    window.removeEventListener('hashchange', check)
    document.removeEventListener('visibilitychange', check)
    window.removeEventListener('study-reminders', check)
    window.removeEventListener('attention:settings-changed', check)
  }
}
