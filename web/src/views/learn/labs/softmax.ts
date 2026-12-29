// Standardised dot products for five keys. Hold their relative pattern constant.
const scores = [1.4, 0.5, 0.1, -0.45, -1]

export function softmaxExperiment(dimension: number, scaled: boolean) {
  const logits = scores.map((score) => score * (scaled ? 1 : Math.sqrt(dimension)))
  const peak = Math.max(...logits)
  const weights = logits.map((z) => Math.exp(z - peak))
  const sum = weights.reduce((a, b) => a + b, 0)
  const probabilities = weights.map((w) => w / sum)
  const entropy = -probabilities.reduce((h, p) => h + p * Math.log2(p), 0)
  // Normalise the Softmax Jacobian trace by its maximum at uniform p.
  const sensitivity = probabilities.reduce((s, p) => s + p * (1 - p), 0) / (1 - 1 / scores.length)
  return { logits, probabilities, entropy, sensitivity }
}
