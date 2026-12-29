const switchers = new Set<(id: string) => void>()

/** Register cleanup for lazy feature modules; invoked only on a real account switch. */
export function onUserSwitch(fn: (id: string) => void) {
  switchers.add(fn)
  return () => { switchers.delete(fn) }
}

export const subscribeUserSwitch = onUserSwitch

export function emitUserSwitch(id: string) {
  switchers.forEach((fn) => fn(id))
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('attention:user-switch', { detail: id }))
}
