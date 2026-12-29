import type Katex from 'katex'

// KaTeX (JS, CSS and fonts) is fetched the first time a note actually contains a formula.
let katex: typeof Katex | null = null
let loading: Promise<typeof Katex> | null = null

export function katexReady(): boolean {
  return katex != null
}

export function loadKatex(): Promise<typeof Katex> {
  return (loading ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([mod]) => {
    katex = mod.default
    return katex
  }))
}

/** Renders into `el`; on a syntax error keeps the raw source visible and returns the message. */
export function renderMath(el: HTMLElement, src: string, display: boolean): string | null {
  if (!katex) {
    el.textContent = display ? src : `$${src}$`
    return null
  }
  try {
    katex.render(src, el, { displayMode: display, throwOnError: true, trust: false, strict: 'ignore', output: 'htmlAndMathml' })
    return null
  } catch (e) {
    el.textContent = display ? src : `$${src}$`
    return e instanceof Error ? e.message : String(e)
  }
}
