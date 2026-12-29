import { useEffect, useEffectEvent } from 'react'

// Later layers take precedence, even when focus stays on the button that opened them.
const layers: (() => void)[] = []

export function useEscape(active: boolean, dismiss: () => void) {
  const close = useEffectEvent(dismiss)
  useEffect(() => {
    if (!active) return
    const layer = () => close()
    layers.push(layer)
    return () => {
      layers.splice(layers.indexOf(layer), 1)
    }
  }, [active])
}

function dismissTop() {
  const close = layers.at(-1)
  close?.()
  return Boolean(close)
}

/** Return true only if the current view handled the key. */
export function useShortcut(handle: (key: string) => boolean) {
  const run = useEffectEvent(handle)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey) return
      const target = e.target
      if (e.key === 'Escape') {
        if (!e.repeat && dismissTop()) e.preventDefault()
        return
      }
      if (document.querySelector('[aria-modal="true"]')) return
      const command = (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'k'
      if (!command) {
        if (e.ctrlKey || e.metaKey || (e.shiftKey && e.key !== '?')) return
        if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]'))) return
        if (document.querySelector('#shortcut-help') && e.key !== '?') return
      }
      if (e.repeat) {
        if (e.key === ' ' || command) e.preventDefault()
        return
      }
      if (run(command ? 'Mod+k' : e.key)) e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}
