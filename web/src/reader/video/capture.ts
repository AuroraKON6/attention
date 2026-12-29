interface RegionTrack extends MediaStreamTrack {
  cropTo(target: unknown): Promise<void>
}
type RegionWindow = Window & { CropTarget?: { fromElement(el: Element): Promise<unknown> } }

export async function capture(frame: HTMLIFrameElement, signal: AbortSignal): Promise<Blob> {
  const crop = (window as RegionWindow).CropTarget
  const fallback = '未能获取本标签页的视频画面，已保留时间点。也可粘贴或上传裁好的图片。'
  if (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia || !crop) throw Error(fallback)
  // Region Capture only accepts targets from the tab actually shared. Never draw the uncropped track.
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { displaySurface: 'browser' }, audio: false, preferCurrentTab: true,
  } as DisplayMediaStreamOptions)
  const stop = () => stream.getTracks().forEach(t => t.stop())
  signal.addEventListener('abort', stop, { once: true })
  const video = document.createElement('video')
  const c = document.createElement('canvas')
  let timer = 0
  try {
    const track = stream.getVideoTracks()[0] as RegionTrack
    if (signal.aborted || !frame.isConnected || track.getSettings().displaySurface !== 'browser' || !track.cropTo) throw Error(fallback)
    const ready = async () => {
      await track.cropTo(await crop.fromElement(frame))
      video.muted = true
      video.srcObject = stream
      await video.play()
      await new Promise<void>(done => video.requestVideoFrameCallback(() => done()))
    }
    await Promise.race([ready(), new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(Error(fallback)), 4000)
    })])
    if (signal.aborted || !frame.isConnected || !video.videoWidth || !video.videoHeight) throw Error(fallback)
    const scale = Math.min(1, Math.sqrt(8e6 / (video.videoWidth * video.videoHeight)))
    c.width = Math.floor(video.videoWidth * scale)
    c.height = Math.floor(video.videoHeight * scale)
    const ctx = c.getContext('2d')!
    ctx.drawImage(video, 0, 0, c.width, c.height)
    stop()
    const data = ctx.getImageData(0, 0, c.width, c.height).data
    let lit = 0
    for (let i = 0; i < data.length; i += 16) {
      if (Math.max(data[i], data[i + 1], data[i + 2]) > 24) lit++
    }
    if (lit < c.width * c.height / 400) throw Error(fallback)
    return await new Promise<Blob>((resolve, reject) => c.toBlob(b => {
      if (b && b.size <= 3 * 1024 ** 2) resolve(b)
      else reject(Error(fallback))
    }, 'image/webp', 0.9))
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    stop()
    video.srcObject = null
    c.width = c.height = 0
  }
}
