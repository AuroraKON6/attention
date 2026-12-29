import type { GraphNode } from '../../api/v3_graph'
import type { Link, Network } from './model'

export type Point = { x: number; y: number }
export type View = Point & { k: number }
export type Particle = Point & {
  node: GraphNode
  vx: number
  vy: number
  r: number
  near: Set<string>
  fixed: boolean
  opacity: number
}
export type Arc = { a: Particle; b: Particle; type: Link['type']; opacity: number }
export type Scene = { particles: Particle[]; arcs: Arc[]; byId: Map<string, Particle> }

const angle = Math.PI * (3 - Math.sqrt(5))

export function layout(net: Network, previous: Map<string, Point>, aspect: number): Scene {
  const byId = new Map<string, Particle>()
  for (const node of net.nodes) {
    byId.set(node.id, { node, x: 0, y: 0, vx: 0, vy: 0, r: 0, near: new Set(), fixed: false, opacity: 1 })
  }
  const arcs = net.edges.map(({ source, target, type }) => {
    const a = byId.get(source)!
    const b = byId.get(target)!
    a.near.add(target)
    b.near.add(source)
    return { a, b, type, opacity: 1 }
  })
  const particles = [...byId.values()].sort((a, b) =>
    b.near.size - a.near.size || a.node.title.localeCompare(b.node.title))
  // Seed connected components together, leaving the outer spiral for loose notes.
  const seen = new Set<Particle>()
  const stretch = Math.sqrt(Math.max(.5, Math.min(2.2, aspect)))
  let cluster = 0
  for (const root of particles) {
    if (seen.has(root)) continue
    const origin = 70 * Math.sqrt(seen.size)
    const cx = origin * Math.cos(cluster * angle)
    const cy = origin * Math.sin(cluster++ * angle)
    const group = [root]
    seen.add(root)
    for (let i = 0; i < group.length; i++) {
      const p = group[i]
      const pin = previous.get(p.node.id)
      p.x = pin?.x ?? (cx + 68 * Math.sqrt(i) * Math.cos(i * angle)) * stretch
      p.y = pin?.y ?? (cy + 68 * Math.sqrt(i) * Math.sin(i * angle)) / stretch
      p.r = Math.min(26, 4 + 3.65 * Math.sqrt(p.near.size))
      for (const id of [...p.near].sort((a, b) => byId.get(a)!.node.title.localeCompare(byId.get(b)!.node.title))) {
        const other = byId.get(id)!
        if (!seen.has(other)) {
          group.push(other)
          seen.add(other)
        }
      }
    }
  }
  return { particles, arcs, byId }
}

export function fit(scene: Scene, width: number, height: number): View {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
  for (const p of scene.particles) {
    left = Math.min(left, p.x)
    right = Math.max(right, p.x)
    top = Math.min(top, p.y)
    bottom = Math.max(bottom, p.y)
  }
  if (!scene.particles.length) return { x: width / 2, y: height / 2, k: 1 }
  const w = Math.max(width * .52, width - 165)
  const h = Math.max(height * .46, height - 157)
  const k = Math.min(1.65, w / Math.max(1, right - left), h / Math.max(1, bottom - top))
  return { x: (width - (left + right) * k) / 2, y: (height - (top + bottom) * k) / 2 - 16, k }
}
