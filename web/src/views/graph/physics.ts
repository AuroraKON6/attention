import type { Scene, Particle } from './layout'

export const defaultForces = { center: 42, repel: 62, link: 58, distance: 136 }
export type Forces = typeof defaultForces

// One simulation tick per 60 Hz frame after warm-up. Neighbouring grid cells bound repulsion work.
export class Simulation {
  private heat = 1
  private quiet = 0
  running = true
  forces = defaultForces
  constructor(readonly scene: Scene) {}

  wake(forces = this.forces) {
    this.forces = forces
    this.running = true
    this.heat = 1
    this.quiet = 0
  }

  /** Keep one dragged node alive without reheating the rest of the map. */
  dragWake() {
    this.running = true
    this.quiet = 0
    this.heat = Math.min(0.38, Math.max(this.heat, 0.32))
  }

  step(aspect: number) {
    if (!this.running) return
    const { center, repel, link, distance } = this.forces
    const { particles, arcs } = this.scene
    const span = 100 + 1.75 * repel
    const buckets = new Map<number, Particle[]>()
    const gravity = .00039 * center / Math.max(1, Math.sqrt(particles.length / 22))
    const ratio = Math.max(.5, Math.min(2, aspect))
    let held = false
    for (const p of particles) {
      p.vx -= p.x * gravity / ratio
      p.vy -= p.y * gravity * ratio
      const key = Math.floor(p.x / span) + Math.floor(p.y / span) * 65536
      for (let x = -1; x <= 1; x++) {
        for (let y = -65536; y <= 65536; y += 65536) {
          const nearby = buckets.get(key + x + y)
          if (!nearby) continue
          for (const q of nearby) {
            const dx = p.x - q.x || .01
            const dy = p.y - q.y || .01
            const d2 = dx * dx + dy * dy
            if (d2 >= span * span) continue
            const d = Math.sqrt(d2)
            const collision = Math.max(0, p.r + q.r + 14 - d) * .5
            const force = (collision + .0013 * repel * (span - d)) / d
            p.vx += dx * force
            p.vy += dy * force
            q.vx -= dx * force
            q.vy -= dy * force
          }
        }
      }
      const bucket = buckets.get(key)
      if (bucket) bucket.push(p)
      else buckets.set(key, [p])
    }

    for (const { a, b, type } of arcs) {
      const dx = b.x - a.x, dy = b.y - a.y
      const d = Math.max(1, Math.sqrt(dx * dx + dy * dy))
      const rest = distance * (type === 'member' ? .72 : type === 'related' ? 1.15 : 1) + a.r + b.r
      const force = (1 - rest / d) * link * (type === 'related' ? .00085 : .0028)
      // Distribute force by degree. A dense hub should not oscillate with the sum of all its springs.
      const wa = force / (1 + .28 * (a.near.size - 1))
      const wb = force / (1 + .28 * (b.near.size - 1))
      a.vx += dx * wa
      a.vy += dy * wa
      b.vx -= dx * wb
      b.vy -= dy * wb
    }
    let energy = 0
    for (const p of particles) {
      if (p.fixed) {
        held = true
        p.vx = p.vy = 0
        continue
      }
      p.vx = Math.min(28, Math.max(-28, p.vx * .73))
      p.vy = Math.min(28, Math.max(-28, p.vy * .73))
      p.x += p.vx * this.heat
      p.y += p.vy * this.heat
      energy = Math.max(energy, (p.vx ** 2 + p.vy ** 2) * this.heat ** 2)
    }
    if (!held) this.heat *= .967
    this.quiet = energy < .0036 ? this.quiet + 1 : 0
    if (this.quiet >= 5 && !held) {
      this.running = false
      for (const p of particles) p.vx = p.vy = 0
    }
  }
}
