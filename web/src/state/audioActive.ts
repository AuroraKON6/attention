let active = false
const listeners = new Set<() => void>()

export function audioActive() {
  return active
}

export function notifyAudioActive() {
  if (active) return
  active = true
  listeners.forEach((fn) => fn())
}

export function onAudioActive(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
