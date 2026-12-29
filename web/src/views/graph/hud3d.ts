import * as THREE from 'three'
import type { Node3D, Scene3DData } from './layout3d'
import type { Highlights3D } from './scene3d'

export type ProjectedLabel = {
  id: string
  text: string
  x: number
  y: number
  opacity: number
  scale: number
  zIndex: number
  tier: 'focus' | 'neighbor' | 'normal' | 'dim'
  color: string
}

export function pickNode3D(
  x: number,
  y: number,
  width: number,
  height: number,
  camera: THREE.PerspectiveCamera,
  raycaster: THREE.Raycaster,
  pickables: THREE.Mesh[],
  nodes: Node3D[],
  touch: boolean,
): string | null {
  const ndc = new THREE.Vector2((x / Math.max(1, width)) * 2 - 1, -(y / Math.max(1, height)) * 2 + 1)
  raycaster.setFromCamera(ndc, camera)
  const hits = raycaster.intersectObjects(pickables, false)
  if (hits.length) {
    return (hits[0].object.userData.nodeId as string) ?? null
  }
  const threshold = touch ? 28 : 14
  const tmp = new THREE.Vector3()
  let bestId: string | null = null
  let bestScore = Infinity
  for (const n of nodes) {
    tmp.set(n.x, n.y, n.z).project(camera)
    if (tmp.z < -1 || tmp.z > 1) continue
    const sx = (tmp.x * 0.5 + 0.5) * width
    const sy = (-tmp.y * 0.5 + 0.5) * height
    const d = Math.hypot(sx - x, sy - y)
    if (d <= threshold && d < bestScore) {
      bestScore = d
      bestId = n.node.id
    }
  }
  return bestId
}

export function projectLabels3D(
  data: Scene3DData,
  camera: THREE.PerspectiveCamera,
  width: number,
  height: number,
  hl: Highlights3D,
  zoom: number,
  colorOf: (n: Node3D) => string,
): ProjectedLabel[] {
  const focusId = hl.hover ?? hl.result ?? hl.selected
  const focusNode = focusId ? data.byId.get(focusId) ?? null : null
  const hasFilter = !!(focusNode || hl.matches)
  const maxLabels = width < 700 ? 14 : width < 1100 ? 20 : 28
  const fovRad = THREE.MathUtils.degToRad(camera.fov)
  const tmp = new THREE.Vector3()

  type Candidate = {
    n: Node3D
    sx: number
    sy: number
    dist: number
    screenR: number
    priority: number
    tier: ProjectedLabel['tier']
  }
  const candidates: Candidate[] = []
  const spheres: { x: number; y: number; r: number }[] = []
  for (const n of data.nodes) {
    tmp.set(n.x, n.y, n.z)
    const dist = camera.position.distanceTo(tmp)
    tmp.project(camera)
    if (tmp.z < -1 || tmp.z > 1) continue
    const sx = (tmp.x * 0.5 + 0.5) * width
    const sy = (-tmp.y * 0.5 + 0.5) * height
    if (sx < -40 || sx > width + 40 || sy < -20 || sy > height + 20) continue
    const screenR = (n.r / Math.max(0.5, dist * Math.tan(fovRad / 2))) * (height * 0.5)
    spheres.push({ x: sx, y: sy, r: screenR + 2 })
    const isFocus = n.node.id === focusId
    const isNeighbor = !!focusNode?.near.has(n.node.id)
    const isMatch = !hl.hover && !!hl.matches?.has(n.node.id)
    const tier: ProjectedLabel['tier'] = isFocus
      ? 'focus'
      : isNeighbor || isMatch
        ? 'neighbor'
        : hasFilter
          ? 'dim'
          : 'normal'
    if (tier !== 'focus' && n.near.size < 5 && zoom < hl.display.threshold - .24) continue
    const priority = (tier === 'focus' ? 1000 : tier === 'neighbor' ? 500 : tier === 'normal' ? 100 : 10)
      + n.near.size * 12 - dist * 1.4
    candidates.push({ n, sx, sy, dist, screenR, priority, tier })
  }
  candidates.sort((a, b) => b.priority - a.priority)

  const occupied: { x1: number; y1: number; x2: number; y2: number }[] = []
  const out: ProjectedLabel[] = []
  const camDist = camera.position.length()
  const minDist = Math.max(6, camDist - data.radius)
  const maxDist = camDist + data.radius * 1.35

  for (const c of candidates) {
    if (out.length >= maxLabels && c.tier !== 'focus' && c.tier !== 'neighbor') continue
    const maxChars = c.tier === 'focus' ? 20 : c.tier === 'neighbor' ? 15 : 12
    const chars = Array.from(c.n.node.title)
    const raw = chars.slice(0, maxChars).join('') + (chars.length > maxChars ? '…' : '')
    const text = (c.n.node.type === 'tag' ? '#' : '') + raw
    const estW = Math.min(212, Math.max(54, text.length * 12 + 26))
    const estH = 24
    const lx = Math.max(estW / 2 + 8, Math.min(width - estW / 2 - 8, c.sx))
    const gap = Math.max(10, c.screenR + 6)
    const options = [c.sy + gap, c.sy - gap - estH]
    const ly = options.find(y => {
      if (y < 16 || y + estH > height - 58) return false
      const x1 = lx - estW / 2 - 3, x2 = lx + estW / 2 + 3
      if (occupied.some(b => x1 < b.x2 && x2 > b.x1 && y < b.y2 && y + estH > b.y1)) return false
      return c.tier === 'focus' || !spheres.some(p => p.x + p.r > x1 && p.x - p.r < x2 &&
        p.y + p.r > y && p.y - p.r < y + estH)
    })
    if (ly === undefined) continue
    occupied.push({ x1: lx - estW / 2 - 3, y1: ly - 3, x2: lx + estW / 2 + 3, y2: ly + estH + 3 })

    const depthFactor = THREE.MathUtils.clamp(1 - (c.dist - minDist) / Math.max(8, maxDist - minDist), 0, 1)
    const opacity = c.tier === 'focus'
      ? 1
      : c.tier === 'neighbor'
        ? 0.94
        : c.tier === 'dim'
          ? 0.14
          : 0.44 + depthFactor * 0.52
    const scale = c.tier === 'focus' ? 1.04 : 0.88 + depthFactor * 0.12
    out.push({
      id: c.n.node.id,
      text,
      x: Math.round(lx),
      y: Math.round(ly),
      opacity: opacity * (c.tier === 'focus' || c.n.near.size >= 5 ? 1 :
        THREE.MathUtils.clamp((zoom - hl.display.threshold + .24) / .24, 0, 1)),
      scale,
      zIndex: c.tier === 'focus' ? 40 : c.tier === 'neighbor' ? 30 : Math.round(5 + depthFactor * 20),
      tier: c.tier,
      color: colorOf(c.n),
    })
  }
  return out
}
