import { useLayoutEffect, useRef } from 'react'
import { mountRich, type RichMount } from '../lib/richText'
import '../styles/rich.css'

/** Streaming-safe view of model text. The host node stays put; only the tail is rewritten. */
export function RichText({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const handle = useRef<RichMount | null>(null)
  useLayoutEffect(() => {
    const host = ref.current
    if (!host) return
    const mounted = mountRich(host, text)
    handle.current = mounted
    return () => {
      mounted.destroy()
      if (handle.current === mounted) handle.current = null
    }
  }, [])
  useLayoutEffect(() => { handle.current?.update(text) }, [text])
  return <span ref={ref} className="rich-text" />
}
