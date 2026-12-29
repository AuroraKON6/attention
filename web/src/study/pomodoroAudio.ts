let context: AudioContext | undefined

// Shared by timer chimes and the offline noise mixer. Create/resume only after a user gesture.
export function audioContext(): AudioContext | undefined {
  try {
    if (typeof AudioContext === 'undefined') return undefined
    context ??= new AudioContext()
    if (context.state === 'suspended') void context.resume().catch(() => {})
    return context
  } catch {
    // Audio output can be unavailable on this device.
    return undefined
  }
}

// Unlock only from a user gesture. An expired browser permission must never block settlement.
export function enableSound() {
  audioContext()
}

function chime() {
  if (!context) enableSound()
  if (!context || context.state !== 'running') return
  const audio = context
  for (const [i, hz] of [659.25, 987.77].entries()) {
    const tone = audio.createOscillator()
    const gain = audio.createGain()
    const at = audio.currentTime + i * 0.18
    tone.frequency.value = hz
    gain.gain.setValueAtTime(0, at)
    gain.gain.linearRampToValueAtTime(0.095, at + 0.016)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 1.55)
    tone.connect(gain).connect(audio.destination)
    tone.start(at)
    tone.stop(at + 1.6)
    tone.onended = () => { tone.disconnect(); gain.disconnect() }
  }
}

export async function allowAlerts() {
  try {
    if (!isSecureContext || !('Notification' in window)) return false
    if (await Notification.requestPermission() !== 'granted') return false
    if ('serviceWorker' in navigator) await navigator.serviceWorker.register('/sw.js')
    return true
  } catch {
    return false
  }
}

export async function signal(title: string, sound: boolean, notify: boolean) {
  if (sound) chime()
  if (!notify || !('Notification' in window) || Notification.permission !== 'granted') return
  const options = { tag: 'lumina.pomodoro', silent: true }
  try {
    const sw = await navigator.serviceWorker?.getRegistration()
    if (sw?.active) await sw.showNotification(title, options)
    else {
      const alert = new Notification(title, options)
      alert.onclick = () => {
        alert.close()
        window.focus()
        location.hash = '/today'
      }
    }
  } catch {
    // In-app feedback remains available if the OS suppresses alerts.
  }
}
