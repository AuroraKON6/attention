import { useEffect, useState } from 'react'
import { reader } from '../../api/v3_reader'

export function SourceImage({ sourceId, imageId, alt, blockId, target, onAsk, onZoom }: {
  sourceId: string
  imageId: string
  alt: string
  blockId: string
  target: boolean
  onAsk: (blob: Blob) => void
  onZoom: (url: string, alt: string) => void
}) {
  const [url, setUrl] = useState<string>()
  const [blob, setBlob] = useState<Blob>()
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let active = true
    let created = ''
    setUrl(undefined)
    setBlob(undefined)
    setFailed(false)
    void reader.sourceImage(sourceId, imageId).then((data) => {
      if (!active) return
      created = URL.createObjectURL(data)
      setBlob(data)
      setUrl(created)
    }, () => {
      if (active) setFailed(true)
    })
    return () => {
      active = false
      if (created) URL.revokeObjectURL(created)
    }
  }, [sourceId, imageId])

  return <figure className="article-figure" data-block={blockId} data-kind="image"
    data-target={target ? 'true' : undefined}>
    {url ? <img src={url} alt={alt} loading="lazy" onClick={() => onZoom(url, alt)} /> :
      failed ? <span className="article-image-missing">图片加载失败：{alt}</span> :
        <span className="article-image-missing" role="status">正在加载图片…</span>}
    <figcaption>
      <span>{alt}</span>
      {url && <button type="button" onClick={() => onZoom(url, alt)}>放大</button>}
      <button type="button" disabled={!blob} onClick={() => blob && onAsk(blob)}>问 AI</button>
    </figcaption>
  </figure>
}
