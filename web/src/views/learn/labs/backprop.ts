export type BackpropState = {
  x: number
  w1: number
  b1: number
  w2: number
  y: number
  activation: 'relu' | 'sigmoid'
}

export const initialBackprop: BackpropState = {
  x: 1.5, w1: 0.8, b1: 0.3, w2: 1.2, y: 0.6, activation: 'relu',
}

export function backprop({ x, w1, b1, w2, y, activation }: BackpropState) {
  const z1 = w1 * x + b1
  const relu = activation === 'relu'
  // Use the small exponential on either tail so sigmoid' survives rounding of a1 to 1.
  const t = Math.exp(-Math.abs(z1))
  const a1 = relu ? Math.max(0, z1) : (z1 < 0 ? t : 1) / (1 + t)
  const yHat = w2 * a1
  const L = 0.5 * (yHat - y) ** 2

  const deadRelu = relu && z1 <= 0
  const da1_dz1 = relu ? Number(z1 > 0) : t / (1 + t) ** 2
  const saturated = !relu && da1_dz1 < 0.05
  const dL_dyHat = yHat - y
  const dL_dw2 = deadRelu ? 0 : dL_dyHat * a1
  const dL_da1 = dL_dyHat * w2
  const dL_dz1 = deadRelu ? 0 : dL_da1 * da1_dz1
  const dL_dw1 = deadRelu ? 0 : dL_dz1 * x
  const dL_db1 = dL_dz1

  return { z1, a1, yHat, L, da1_dz1, dL_dyHat, dL_dw2, dL_da1, dL_dz1, dL_dw1, dL_db1, deadRelu, saturated }
}

export function stepBackprop(state: BackpropState, lr: number) {
  const g = backprop(state)
  const next = {
    ...state,
    w1: state.w1 - lr * g.dL_dw1,
    b1: state.b1 - lr * g.dL_db1,
    w2: state.w2 - lr * g.dL_dw2,
  }
  const lossAfter = backprop(next).L
  return { state: next, lossBefore: g.L, lossAfter, deltaLoss: lossAfter - g.L }
}
