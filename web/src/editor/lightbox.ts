type ActiveLightbox = { src: string; close: () => void }

let active: ActiveLightbox | null = null

export function closeImageLightbox(src?: string) {
  if (!active) return
  if (src && active.src !== src) return
  active.close()
}

export function openImageLightbox(src: string, alt = '原文裁图') {
  if (!src || typeof document === 'undefined') return
  closeImageLightbox()
  const openedAt = Date.now()
  const root = document.createElement('div')
  root.className = 'citation-lightbox'
  root.dataset.citationLightbox = 'true'
  root.setAttribute('role', 'dialog')
  root.setAttribute('aria-modal', 'true')
  root.setAttribute('aria-label', '放大查看裁图')

  const stage = document.createElement('div')
  stage.className = 'citation-lightbox-stage'
  const img = document.createElement('img')
  img.src = src
  img.alt = alt
  img.draggable = false
  stage.appendChild(img)

  const bar = document.createElement('div')
  bar.className = 'citation-lightbox-bar'
  const zoomLabel = document.createElement('span')
  zoomLabel.className = 'citation-lightbox-zoom'
  zoomLabel.setAttribute('aria-live', 'polite')

  let scale = 1
  let actual = false
  const apply = () => {
    img.style.transform = scale === 1 ? '' : 'scale(' + scale + ')'
    zoomLabel.textContent = actual && scale === 1 ? '1:1' : Math.round(scale * 100) + '%'
  }
  const zoom = (delta: number) => {
    scale = Math.min(4, Math.max(0.5, Math.round((scale + delta) * 100) / 100))
    apply()
  }
  const actualSize = () => {
    actual = true
    scale = 1
    img.classList.add('is-actual')
    apply()
  }

  const button = (text: string, label: string, run: () => void) => {
    const el = document.createElement('button')
    el.type = 'button'
    el.textContent = text
    el.setAttribute('aria-label', label)
    el.title = label
    el.onclick = run
    return el
  }
  const closeBtn = button('×', '关闭灯箱', () => close())
  bar.append(
    button('-', '缩小', () => zoom(-0.25)),
    zoomLabel,
    button('+', '放大', () => zoom(0.25)),
    button('1:1', '原始比例', actualSize),
    closeBtn,
  )
  root.append(stage, bar)
  apply()

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopImmediatePropagation()
      close()
    } else if (event.key === '+' || event.key === '=') {
      zoom(0.25)
    } else if (event.key === '-') {
      zoom(-0.25)
    }
  }
  const onWheel = (event: WheelEvent) => {
    event.preventDefault()
    zoom(event.deltaY < 0 ? 0.25 : -0.25)
  }
  const onRootClick = (event: MouseEvent) => {
    if (Date.now() - openedAt < 350) return
    const target = event.target as Node | null
    if (target === root || target === stage) close()
  }
  let closed = false
  function close() {
    if (closed) return
    closed = true
    window.removeEventListener('keydown', onKey, true)
    root.removeEventListener('wheel', onWheel)
    root.removeEventListener('click', onRootClick)
    root.remove()
    if (active && active.close === close) active = null
  }
  window.addEventListener('keydown', onKey, true)
  root.addEventListener('wheel', onWheel, { passive: false })
  root.addEventListener('click', onRootClick)
  active = { src, close }
  document.body.appendChild(root)
  closeBtn.focus()
}
