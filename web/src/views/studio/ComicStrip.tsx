import { useEffect, useState } from 'react'
import { studio } from '../../api/v3_studio'
import { readComic } from './read'

function isAbort(err: unknown) {
  return typeof err === 'object' && !!err && (err as { name?: string }).name === 'AbortError'
}

function PanelArt({ url, scene }: { url: string; scene: string }) {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(!url)
  useEffect(() => {
    if (!url) { setSrc(null); setFailed(true); return }
    const ac = new AbortController()
    let dead = false
    let object = ''
    setFailed(false)
    setSrc(null)
    studio.asset(url, ac.signal).then((blob) => {
      if (dead) return
      object = URL.createObjectURL(blob)
      setSrc(object)
    }, (err) => { if (!dead && !isAbort(err)) setFailed(true) })
    return () => {
      dead = true
      ac.abort()
      if (object) URL.revokeObjectURL(object)
      setSrc(null)
      setFailed(false)
    }
  }, [url])
  if (failed || !url) return <div className="studio-panel-art is-vector"><p>{scene}</p></div>
  if (!src) return <div className="studio-panel-art" aria-hidden />
  return <div className="studio-panel-art"><img src={src} alt="" /></div>
}

export function ComicStrip({ content }: { content: unknown }) {
  const comic = readComic(content)
  return (
    <div className="studio-comic-wrap">
      <header>
        <h3>{comic.title || '四格漫画'}</h3>
        {!!comic.characters.length && <p>{comic.characters.join('、')}</p>}
      </header>
      <div className="studio-comic">
        {comic.panels.map((panel) => (
          <figure key={panel.index} className="studio-panel">
            <figcaption>{panel.caption || `第 ${panel.index + 1} 格`}</figcaption>
            <PanelArt url={panel.image_url} scene={panel.scene_desc} />
            <div className="studio-lines">
              {panel.scene_desc && panel.image_url && <p className="studio-scene">{panel.scene_desc}</p>}
              {panel.dialogue.map((line, i) => (
                <p key={i} className="studio-say"><strong>{line.speaker}</strong>{line.line}</p>
              ))}
            </div>
          </figure>
        ))}
      </div>
    </div>
  )
}
