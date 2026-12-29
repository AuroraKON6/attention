export type Terrain = 'convex' | 'double'
export const MAX_STEPS = 24

// A smooth double well has minima at ±√0.91 and no cusp at the origin.
export function loss(x: number, terrain: Terrain) {
  const distance = terrain === 'convex' ? x : Math.sqrt(x * x + 0.09) - 1
  return 1.25 * distance ** 2
}

export function gradient(x: number, terrain: Terrain) {
  return 2.5 * x * (terrain === 'convex' ? 1 : 1 - 1 / Math.sqrt(x * x + 0.09))
}

export function trajectory(terrain: Terrain, rate: number, momentum: number, steps: number) {
  let x = -1.8
  let velocity = 0
  const path = [x]
  for (let i = 0; i < steps; i++) {
    velocity = momentum * velocity - rate * gradient(x, terrain)
    x += velocity
    path.push(x)
  }
  return path
}

export const criticalRate = (momentum: number) => 2 * (1 + momentum) / 2.5

export function forecast(terrain: Terrain, rate: number, momentum: number) {
  const q = 1 + momentum - 2.5 * rate
  const slow = rate <= 0.04 && momentum < 0.5
  if (terrain === 'convex') {
    // Roots of z² − qz + β. At the upper stability limit one root is −1.
    const gap = criticalRate(momentum) - rate
    if (gap < -1e-10) return 'diverging'
    if (Math.abs(gap) < 1e-10) return 'cycling'
    if (slow) return 'slow'
    if (q < 0 || q * q < 4 * momentum - 1e-10) return 'oscillating'
  } else {
    // For nonlinear terrain, inspect a longer run from the same starting point.
    const path = trajectory(terrain, rate, momentum, 160)
    const tail = path.slice(-12)
    if (Math.abs(path[path.length - 1]) > 100) return 'diverging'
    if (slow) return 'slow'
    if (tail.some((x) => loss(x, terrain) > 0.001)) return 'cycling'
    if (path.some((x, i) => i > 0 && loss(x, terrain) > loss(path[i - 1], terrain) + 1e-8)) return 'oscillating'
  }
  return 'steady'
}
