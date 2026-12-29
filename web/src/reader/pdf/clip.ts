type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>

export function cropBounds(canvas: { width: number; height: number }, page: Box, box: Box) {
  const sx = canvas.width / page.width
  const sy = canvas.height / page.height
  const x = Math.max(0, Math.floor((box.left - page.left) * sx))
  const y = Math.max(0, Math.floor((box.top - page.top) * sy))
  const w = Math.min(canvas.width, Math.ceil((box.left + box.width - page.left) * sx)) - x
  const h = Math.min(canvas.height, Math.ceil((box.top + box.height - page.top) * sy)) - y
  if (w < 2 || h < 2 || (w === canvas.width && h === canvas.height)) throw Error('请选择局部公式或图表。')
  return { x, y, w, h }
}

export async function clip(canvas: HTMLCanvasElement, box: Box) {
  const { x, y, w, h } = cropBounds(canvas, canvas.getBoundingClientRect(), box)
  const crop = document.createElement('canvas')
  crop.width = w
  crop.height = h
  crop.getContext('2d')!.drawImage(canvas, x, y, w, h, 0, 0, w, h)
  try {
    return await new Promise<Blob>((resolve, reject) => crop.toBlob(
      b => b ? resolve(b) : reject(Error('裁图失败，请缩小选区后重试。')), 'image/png'))
  } finally {
    crop.width = crop.height = 0
  }
}
