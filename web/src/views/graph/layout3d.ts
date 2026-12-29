import type { GraphNode } from '../../api/v3_graph'
import type { Link, Network } from './model'

export type Vec3 = { x: number; y: number; z: number }

export type Node3D = Vec3 & {
  index: number
  node: GraphNode
  vx: number
  vy: number
  vz: number
  r: number
  near: Set<string>
  folder: number
  isolated: boolean
}

export type Edge3D = {
  a: Node3D
  b: Node3D
  type: Link['type']
  index: number
}

export type Scene3DData = {
  nodes: Node3D[]
  edges: Edge3D[]
  byId: Map<string, Node3D>
  center: Vec3
  radius: number
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))

function fibonacciPoint(i: number, total: number, radius: number, phase = 0): Vec3 {
  const n = Math.max(1, total)
  const yNorm = n === 1 ? 0 : 1 - (2 * (i + 0.5)) / n
  const ring = Math.sqrt(Math.max(0, 1 - yNorm * yNorm))
  const theta = i * GOLDEN_ANGLE + phase
  return {
    x: Math.cos(theta) * ring * radius,
    y: yNorm * radius * 0.86,
    z: Math.sin(theta) * ring * radius,
  }
}

export function layout3D(net: Network): Scene3DData {
  const byId = new Map<string, Node3D>()
  const folders = new Map<string, number>([['', 0]])
  let idx = 0
  for (const node of net.nodes) {
    const path = node.type === 'document' ? node.folder_path : ''
    if (!folders.has(path)) folders.set(path, folders.size)
    byId.set(node.id, {
      index: idx++,
      node,
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      r: 0.52,
      near: new Set(),
      folder: folders.get(path)!,
      isolated: true,
    })
  }

  const edges: Edge3D[] = []
  let edgeIndex = 0
  for (const { source, target, type } of net.edges) {
    const a = byId.get(source)
    const b = byId.get(target)
    if (!a || !b) continue
    a.near.add(target)
    b.near.add(source)
    a.isolated = false
    b.isolated = false
    edges.push({ a, b, type, index: edgeIndex++ })
  }

  const nodes = [...byId.values()].sort(
    (a, b) => b.near.size - a.near.size || a.node.title.localeCompare(b.node.title),
  )
  nodes.forEach((n, i) => {
    n.index = i
    const deg = n.near.size
    const base = n.node.type === 'tag' ? .24 : .29
    n.r = Math.min(1.5, base + .195 * Math.sqrt(deg))
  })

  const connected = nodes.filter(n => !n.isolated)
  const isolated = nodes.filter(n => n.isolated)

  // Group connected components and seed them in distinct 3D volumes
  const seen = new Set<Node3D>()
  const components: Node3D[][] = []
  for (const root of connected) {
    if (seen.has(root)) continue
    const group: Node3D[] = [root]
    seen.add(root)
    for (let i = 0; i < group.length; i++) {
      for (const nid of group[i].near) {
        const other = byId.get(nid)
        if (other && !seen.has(other)) {
          seen.add(other)
          group.push(other)
        }
      }
    }
    components.push(group)
  }

  const totalScale = Math.max(7.2, 4.4 * Math.cbrt(Math.max(6, nodes.length)))
  components.forEach((group, ci) => {
    const anchor = components.length === 1
      ? { x: 0, y: 0, z: 0 }
      : fibonacciPoint(ci, components.length, totalScale * 0.62, 0.7)
    const localR = Math.max(4.6, 2.7 * Math.cbrt(group.length + 2))
    group.forEach((p, gi) => {
      if (gi === 0 && components.length === 1 && group.length > 2) {
        // Primary hub floats subtly above center
        p.x = 0.25
        p.y = 0.65
        p.z = -0.2
      } else {
        const shell = localR * (0.58 + 0.55 * Math.sqrt((gi + 1) / (group.length + 1)))
        const pt = fibonacciPoint(gi, group.length, shell, ci * 1.3 + 0.4)
        p.x = anchor.x + pt.x
        p.y = anchor.y + pt.y
        p.z = anchor.z + pt.z
      }
    })
  })

  // Place isolated nodes gracefully on an outer tilted 3D constellation shell
  const outerR = Math.max(totalScale * 1.12, connected.length ? 11.2 : 7.8)
  isolated.forEach((p, i) => {
    const pt = fibonacciPoint(i, isolated.length, outerR, 1.15)
    p.x = pt.x
    p.y = pt.y * 0.78
    p.z = pt.z
  })

  const scene: Scene3DData = {
    nodes,
    edges,
    byId,
    center: { x: 0, y: 0, z: 0 },
    radius: 12,
  }

  // Deterministic 3D force relaxation so the constellation opens balanced on frame 1
  const steps = nodes.length <= 240 ? 96 : nodes.length <= 700 ? 54 : 28
  for (let s = 0; s < steps; s++) {
    step3D(scene, 1 - (s / steps) * 0.65)
  }
  if (nodes.length <= 320) separateSilhouettes(nodes)
  finalizeBounds(scene)
  return scene
}

export function step3D(scene: Scene3DData, alpha: number) {
  const { nodes, edges } = scene
  const n = nodes.length
  if (n <= 1) return

  const repulsionSpan = 19.5
  const repulsionK = 4.4
  const gravity = 0.014 / Math.max(1, Math.cbrt(n / 14))

  // Repulsion: exact pairwise for <= 320 nodes, spatial hash grid for large graphs
  if (n <= 320) {
    for (let i = 0; i < n; i++) {
      const p = nodes[i]
      for (let j = i + 1; j < n; j++) {
        const q = nodes[j]
        let dx = p.x - q.x
        let dy = p.y - q.y
        let dz = p.z - q.z
        let d2 = dx * dx + dy * dy + dz * dz
        if (d2 > repulsionSpan * repulsionSpan) continue
        if (d2 < 0.0004) {
          const angle = (i + j + 1) * GOLDEN_ANGLE
          dx = Math.cos(angle) * 0.08
          dy = (((i * 7 + j) % 5) - 2) * 0.04
          dz = Math.sin(angle) * 0.08
          d2 = dx * dx + dy * dy + dz * dz
        }
        const d = Math.sqrt(d2)
        const minDist = p.r + q.r + 2.85
        const push = d < minDist
          ? ((minDist - d) * 0.46 + repulsionK / (d2 + 0.9)) / d
          : ((repulsionSpan - d) / repulsionSpan) * (repulsionK / (d2 + 1.4)) / d
        const fx = dx * push
        const fy = dy * push
        const fz = dz * push
        p.vx += fx
        p.vy += fy
        p.vz += fz
        q.vx -= fx
        q.vy -= fy
        q.vz -= fz
      }
    }
  } else {
    const cell = repulsionSpan
    const buckets = new Map<string, Node3D[]>()
    for (const p of nodes) {
      const cx = Math.floor(p.x / cell)
      const cy = Math.floor(p.y / cell)
      const cz = Math.floor(p.z / cell)
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          for (let oz = -1; oz <= 1; oz++) {
            const list = buckets.get(`${cx + ox},${cy + oy},${cz + oz}`)
            if (!list) continue
            for (const q of list) {
              const dx = p.x - q.x || 0.01
              const dy = p.y - q.y || 0.01
              const dz = p.z - q.z || 0.01
              const d2 = dx * dx + dy * dy + dz * dz
              if (d2 > cell * cell) continue
              const d = Math.sqrt(d2)
              const push = ((cell - d) / cell) * (repulsionK / (d2 + 1.6)) / d
              p.vx += dx * push
              p.vy += dy * push
              p.vz += dz * push
              q.vx -= dx * push
              q.vy -= dy * push
              q.vz -= dz * push
            }
          }
        }
      }
      const key = `${cx},${cy},${cz}`
      const bucket = buckets.get(key)
      if (bucket) bucket.push(p)
      else buckets.set(key, [p])
    }
  }

  // Spring attraction along real edges
  for (const { a, b, type } of edges) {
    if (a === b) continue
    const dx = b.x - a.x
    const dy = b.y - a.y
    const dz = b.z - a.z
    const d = Math.max(0.05, Math.hypot(dx, dy, dz))
    const rest = (type === 'member' ? 5.8 : type === 'citation' ? 8.0 : 7.4) + a.r + b.r
    const pull = (1 - rest / d) * 0.135
    const wa = pull / Math.sqrt(Math.max(1, a.near.size))
    const wb = pull / Math.sqrt(Math.max(1, b.near.size))
    a.vx += dx * wa
    a.vy += dy * wa
    a.vz += dz * wa
    b.vx -= dx * wb
    b.vy -= dy * wb
    b.vz -= dz * wb
  }

  // Spherical centering & outer orbital shell guidance for isolated nodes
  const shellTarget = Math.max(9, 4.15 * Math.cbrt(Math.max(8, n)))
  for (const p of nodes) {
    if (p.isolated) {
      const dist = Math.max(0.1, Math.hypot(p.x, p.y, p.z))
      const radialPull = (shellTarget - dist) * 0.032 / dist
      p.vx += p.x * radialPull
      p.vy += p.y * radialPull * 0.85
      p.vz += p.z * radialPull
    } else {
      const hubPull = gravity * (1 + 0.14 * Math.sqrt(p.near.size))
      p.vx -= p.x * hubPull
      p.vy -= p.y * hubPull * 1.12
      p.vz -= p.z * hubPull
    }
    p.vx = Math.max(-1.6, Math.min(1.6, p.vx * 0.62))
    p.vy = Math.max(-1.6, Math.min(1.6, p.vy * 0.62))
    p.vz = Math.max(-1.6, Math.min(1.6, p.vz * 0.62))
    p.x += p.vx * alpha
    p.y += p.vy * alpha
    p.z += p.vz * alpha
  }
}

// Separate silhouettes in the initial camera plane, retaining depth for rotation.
function separateSilhouettes(nodes: Node3D[]) {
  const s = Math.sin(.56), c = Math.cos(.56), u = Math.sin(1.14), v = Math.cos(1.14)
  const points = nodes.map(n => ({
    x: (n.x * c - n.z * s) * 1.34,
    y: n.y * u - v * (n.x * s + n.z * c),
    z: (n.y * v + u * (n.x * s + n.z * c)) * .76,
    node: n,
  }))
  for (let tick = 0; tick < 24; tick++) {
    for (let i = 0; i < points.length; i++) {
      const a = points[i]
      for (let j = 0; j < i; j++) {
        const b = points[j]
        const dx = a.x - b.x, dy = a.y - b.y
        const d = Math.sqrt(dx * dx + dy * dy) || .01
        const gap = a.node.r + b.node.r + 2.45
        if (d >= gap) continue
        const force = .42 * (gap - d) / d
        a.x += dx * force
        b.x -= dx * force
        a.y += dy * force
        b.y -= dy * force
      }
    }
  }
  for (const { x, y, z, node } of points) {
    node.x = c * x - s * v * y + s * u * z
    node.y = u * y + v * z
    node.z = -s * x - c * v * y + c * u * z
  }
}

function finalizeBounds(scene: Scene3DData) {
  const { nodes } = scene
  if (!nodes.length) return
  let cx = 0
  let cy = 0
  let cz = 0
  for (const p of nodes) {
    cx += p.x
    cy += p.y
    cz += p.z
  }
  cx /= nodes.length
  cy /= nodes.length
  cz /= nodes.length
  let maxR = 4.5
  let sumX2 = 0
  let sumY2 = 0
  let sumZ2 = 0
  for (const p of nodes) {
    p.x -= cx
    p.y -= cy
    p.z -= cz
    sumX2 += p.x * p.x
    sumY2 += p.y * p.y
    sumZ2 += p.z * p.z
  }
  // Guard against degenerate flat layouts on tiny graphs (ensure genuine 3D volume)
  if (nodes.length >= 3) {
    const spreadX = Math.sqrt(sumX2 / nodes.length)
    const spreadY = Math.sqrt(sumY2 / nodes.length)
    const spreadZ = Math.sqrt(sumZ2 / nodes.length)
    const maxSpread = Math.max(spreadX, spreadY, spreadZ, 1)
    if (spreadZ < maxSpread * 0.35) {
      nodes.forEach((p, i) => {
        p.z += Math.sin(i * GOLDEN_ANGLE + 0.5) * maxSpread * 0.45
      })
    }
    if (spreadY < maxSpread * 0.3) {
      nodes.forEach((p, i) => {
        p.y += Math.cos(i * GOLDEN_ANGLE + 0.9) * maxSpread * 0.38
      })
    }
  }
  for (const p of nodes) {
    maxR = Math.max(maxR, Math.hypot(p.x, p.y, p.z) + p.r)
  }
  scene.center = { x: 0, y: 0, z: 0 }
  scene.radius = maxR
}
