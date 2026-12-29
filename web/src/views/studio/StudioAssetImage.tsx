import { useEffect, useState, type ReactNode } from 'react'
import { studio } from '../../api/v3_studio'

function isAbort(err: unknown) {
  return typeof err === 'object' && !!err && (err as { name?: string }).name === 'AbortError'
}

/** Authenticated studio asset via fetch → Blob → ObjectURL, revoked on cleanup. */
export function StudioAssetImage({
  url, alt = '', className = '', fallback = null, onLoaded,
}: {
  url: string | null | undefined
  alt?: string
  className?: string
  fallback?: ReactNode
  onLoaded?: () => void
}) {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(!url)

  useEffect(() => {
    if (!url) { setSrc(null); setFailed(true); return }
    const ac = new AbortController()
    let dead = false
    let object = ''
    setSrc(null)
    setFailed(false)
    studio.asset(url, ac.signal).then((blob) => {
      if (dead) return
      object = URL.createObjectURL(blob)
      setSrc(object)
      onLoaded?.()
    }, (err) => {
      if (!dead && !isAbort(err)) setFailed(true)
    })
    return () => {
      dead = true
      ac.abort()
      if (object) URL.revokeObjectURL(object)
      setSrc(null)
      setFailed(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])

  if (failed) return <>{fallback}</>
  if (!src) return <span className={`sai-loading ${className}`} aria-hidden="true" />
  return <img className={`sai-img ${className}`} src={src} alt={alt} draggable={false} />
}
