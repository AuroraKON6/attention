export interface Embed {
  provider: 'youtube' | 'bilibili'
  label: string
  src: (startSec: number, opts?: { autoplay?: boolean }) => string
}

/** Official iframe embeds only — Lumina never downloads, stores or proxies video. */
export function embedFor(url: string | null | undefined): Embed | null {
  if (!url) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  const host = u.hostname.replace(/^www\.|^m\./, '')
  if (host === 'youtube.com' || host === 'youtu.be') {
    const id = host === 'youtu.be' ? u.pathname.slice(1) : u.searchParams.get('v') ?? u.pathname.split('/embed/')[1]
    if (!id) return null
    return {
      provider: 'youtube',
      label: 'YouTube',
      // enablejsapi lets the parent drive play/pause/seek with postMessage and read
      // real progress back from infoDelivery. Without `origin` YouTube drops commands.
      src: (s, opts) =>
        `https://www.youtube-nocookie.com/embed/${id}?enablejsapi=1&origin=${encodeURIComponent(
          typeof window !== 'undefined' ? window.location.origin : '',
        )}&start=${Math.floor(s)}&autoplay=${opts?.autoplay === false ? 0 : 1}&rel=0&modestbranding=1&playsinline=1`,
    }
  }
  if (host === 'bilibili.com' || host === 'b23.tv') {
    const bvid = u.pathname.match(/(BV[0-9A-Za-z]+)/)?.[1]
    if (!bvid) return null
    const page = u.searchParams.get('p') ?? '1'
    return {
      provider: 'bilibili',
      label: 'Bilibili',
      // B 站没有稳定的 JS API：暂停/跳秒通过以 t=<sec> + autoplay 重载 iframe 来对齐锚点。
      src: (s, opts) =>
        `https://player.bilibili.com/player.html?bvid=${bvid}&page=${page}&t=${Math.floor(s)}&autoplay=${
          opts?.autoplay === false ? 0 : 1
        }&danmaku=0&high_quality=1`,
    }
  }
  return null
}
