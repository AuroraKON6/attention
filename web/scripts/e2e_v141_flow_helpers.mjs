// Shared geometry/parsing helpers for the v1.4.1 flow E2E scenarios.
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function flowBlocks(markdown) {
  const blocks = []
  const lines = markdown.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!/^```attention-flow\s*$/.test(lines[i])) continue
    for (let j = i + 1; j < lines.length; j++) {
      if (/^```\s*$/.test(lines[j])) {
        blocks.push(lines.slice(i + 1, j).join('\n'))
        i = j
        break
      }
    }
  }
  return blocks
}

export function parseFlowSvg(svg) {
  const width = Number(svg.match(/<svg[^>]*width="([\d.]+)"/)?.[1] ?? 0)
  const height = Number(svg.match(/<svg[^>]*height="([\d.]+)"/)?.[1] ?? 0)
  const nodes = []
  for (const match of svg.matchAll(/<g data-flow-node-id="([^"]+)" data-node-type="([^"]+)">(.*?)<\/g>/g)) {
    const inner = match[3]
    const rect = inner.match(/<rect[^>]*x="([\d.-]+)"[^>]*y="([\d.-]+)"[^>]*width="([\d.-]+)"[^>]*height="([\d.-]+)"/)
    if (rect) {
      nodes.push({ id: match[1], type: match[2], x: Number(rect[1]), y: Number(rect[2]), w: Number(rect[3]), h: Number(rect[4]) })
      continue
    }
    const poly = inner.match(/<polygon[^>]*points="([^"]+)"/)
    if (poly) {
      const pts = poly[1].trim().split(/\s+/).map((pair) => pair.split(',').map(Number))
      const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1])
      const x = Math.min(...xs); const y = Math.min(...ys)
      nodes.push({ id: match[1], type: match[2], x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y })
    }
  }
  const labels = []
  for (const match of svg.matchAll(/<g data-flow-edge-label="([^"]+)"><rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/g)) {
    labels.push({ id: match[1], x: Number(match[2]), y: Number(match[3]), w: Number(match[4]), h: Number(match[5]) })
  }
  return { width, height, nodes, labels }
}

export function overlaps(a, b, pad = 0.5) {
  return a.x < b.x + b.w - pad && a.x + a.w > b.x + pad && a.y < b.y + b.h - pad && a.y + a.h > b.y + pad
}

export function segmentHitsBox(a, b, rect, pad = 0.5) {
  const minX = rect.x - pad; const maxX = rect.x + rect.w + pad
  const minY = rect.y - pad; const maxY = rect.y + rect.h + pad
  let t0 = 0; let t1 = 1
  const dx = b.x - a.x; const dy = b.y - a.y
  const clip = (p, q) => {
    if (p === 0) return q >= 0
    const t = q / p
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t }
    else { if (t < t0) return false; if (t < t1) t1 = t }
    return true
  }
  return clip(-dx, a.x - minX) && clip(dx, maxX - a.x) && clip(-dy, a.y - minY) && clip(dy, maxY - a.y)
}

export async function waitUntil(fn, label, timeout = 12000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const value = await fn()
    if (value) return value
    await wait(120)
  }
  throw new Error('timeout waiting for ' + label)
}

export async function openFlow(page, base, noteId, dialog) {
  await page.goto(base + '/#/learn?doc=' + noteId, { waitUntil: 'networkidle' })
  await page.locator('[data-testid="flow-preview"]').waitFor()
  await page.locator('[data-flow-edit]').click()
  await dialog.waitFor()
  await page.locator('[data-flow-canvas] .react-flow__node').first().waitFor()
}

export async function editNodeLabel(page, id, value) {
  await page.locator(`[data-testid="flow-editor"] [data-flow-node-id="${id}"]`).dblclick()
  await page.locator('[data-flow-node-input]').waitFor()
  await page.locator('[data-flow-node-input]').fill(value)
  await page.locator('[data-flow-node-input]').press('Enter')
}

export async function editEdgeLabel(page, id, value) {
  await page.locator(`[data-testid="flow-editor"] [data-flow-edge-id="${id}"]`).click()
  await page.locator('[data-flow-edge-input]').waitFor()
  await page.locator('[data-flow-edge-input]').fill(value)
}
