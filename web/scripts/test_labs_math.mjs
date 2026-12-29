// Node 22.18+ can run the same TypeScript modules as the browser, without a test transpiler.
import assert from 'node:assert/strict'
import test from 'node:test'
import { retrievability, schedule } from '../src/lib/fsrs.ts'
import { backprop, initialBackprop, stepBackprop } from '../src/views/learn/labs/backprop.ts'
import { decayCurves, HORIZON, relearningExample } from '../src/views/learn/labs/decay.ts'
import { forecast, gradient, loss, MAX_STEPS, trajectory } from '../src/views/learn/labs/descent.ts'
import { matchLab } from '../src/views/learn/labs/registry.ts'
import { softmaxExperiment } from '../src/views/learn/labs/softmax.ts'

const close = (a, b, tolerance = 1e-12) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≠ ${b}`)
const day = 86_400_000
const now = Date.parse('2026-06-01T08:00:00Z')
const fresh = { stability: null, difficulty: null, last_review_at: null }

test('only match relevant concepts, with title priority over prose and vanishing over generic gradients', () => {
  const match = (concept_key, body = '') => matchLab({ concept_key, body })?.id
  for (const key of ['梯度', '梯度下降', '随机梯度下降', '学习率', '损失函数', 'gradient_descent', 'SGD']) {
    assert.equal(match(key, '反向传播'), 'descent')
  }
  for (const key of ['反向传播', '链式法则', '梯度消失', '计算图', 'backpropagation', 'chain_rule', 'vanishing gradients']) {
    assert.equal(match(key, '损失函数'), 'backprop')
  }
  for (const key of ['自注意力', '注意力', 'Transformer', '缩放点积', 'Softmax', 'scaled dot-product attention']) {
    assert.equal(match(key, '损失函数'), 'softmax')
  }
  for (const key of ['记忆', '遗忘曲线', '遗忘', '复习', 'FSRS-6']) {
    assert.equal(match(key, 'Softmax'), 'decay')
  }
  assert.equal(match('神经网络', '对上一层的输出作线性变换与激活。'), undefined)
  assert.equal(match('过拟合', '泛化能力'), undefined)
  assert.equal(match('误差', '梯度下降用到反向传播计算的导数。'), 'backprop')
  assert.equal(match('优化器', '尝试降低学习率。'), 'descent')
  assert.equal(match('权重分配', '通过 sOftMaX 得到概率。'), 'softmax')
  assert.equal(match('复习', '回顾遗忘曲线。'), 'decay')
  assert.equal(match('树的遍历', '缩放图片以查看细节。'), undefined)
  assert.equal(match('温度梯度', '沿导体测温。'), undefined)
  assert.equal(match('微积分', '偏导数是梯度的一部分。'), undefined)
  assert.equal(match(''), undefined)
})

test('chain rule agrees with centered finite differences at all six gradients for both activations', () => {
  const h = 1e-5
  let worst = 0
  function check(f, x, analytic) {
    const error = Math.abs((f(x + h) - f(x - h)) / (2 * h) - analytic)
    assert(error < 1e-6, 'gradient error: ' + error)
    worst = Math.max(worst, error)
  }
  for (const activation of ['relu', 'sigmoid']) {
    for (const x of [-2, -0.5, 0.3, 1.5, 2]) {
      for (const w2 of [-1.3, 0.8]) {
        const s = { ...initialBackprop, activation, x, w2 }
        const g = backprop(s)
        const lossAt = (prediction) => 0.5 * (prediction - s.y) ** 2
        const fromActivation = (a) => lossAt(w2 * a)
        const fromZ = (z) => fromActivation(activation === 'relu' ? Math.max(0, z) : 1 / (1 + Math.exp(-z)))
        close(g.L, fromZ(s.w1 * s.x + s.b1))
        check(lossAt, g.yHat, g.dL_dyHat)
        check(fromActivation, g.a1, g.dL_da1)
        check(fromZ, g.z1, g.dL_dz1)
        for (const key of ['w1', 'b1', 'w2']) {
          check((v) => backprop({ ...s, [key]: v }).L, s[key], g['dL_d' + key])
        }
      }
    }
  }
  console.log('120 centered differences, max absolute error:', worst)
})

test('dead ReLU cuts the gradient at and below zero, sigmoid saturation tracks both tails', () => {
  for (const x of [-2, 0]) {
    const s = { ...initialBackprop, x, b1: 0 }
    const g = backprop(s)
    assert(g.deadRelu && !g.saturated && g.dL_da1 !== 0)
    assert.deepEqual([g.a1, g.da1_dz1, g.dL_dz1, g.dL_dw1, g.dL_db1, g.dL_dw2], Array(6).fill(0))
    assert.deepEqual(stepBackprop(s, 0.05).state, s)
    assert.equal(stepBackprop(s, 0.05).deltaLoss, 0)
  }
  for (const z of [-4, -2, 0, 2, 4]) {
    const g = backprop({ ...initialBackprop, x: 0, b1: z, activation: 'sigmoid' })
    assert(!g.deadRelu)
    close(g.da1_dz1, g.a1 * (1 - g.a1))
    assert.equal(g.saturated, Math.abs(z) === 4)
  }
})

test('one simultaneous SGD step strictly lowers the example loss for ReLU and sigmoid', () => {
  for (const activation of ['relu', 'sigmoid']) {
    const start = Object.freeze({ ...initialBackprop, activation })
    const g = backprop(start)
    const step = stepBackprop(start, 0.05)
    const { state, lossBefore, lossAfter, deltaLoss } = step
    for (const key of ['w1', 'b1', 'w2']) close(state[key], start[key] - 0.05 * g['dL_d' + key])
    assert.deepEqual(stepBackprop(start, 0.05), step)
    close(lossBefore, g.L)
    close(lossAfter, backprop(state).L)
    close(deltaLoss, lossAfter - lossBefore)
    assert(lossBefore > lossAfter && deltaLoss < 0)
    console.log(activation, lossBefore, '→', lossAfter)
  }
})

test('loss gradients agree with numerical derivatives on both terrains', () => {
  for (const terrain of ['convex', 'double']) {
    for (const x of [-1.8, -0.7, 0, 0.5, 1.3]) {
      const h = 1e-5
      close(gradient(x, terrain), (loss(x + h, terrain) - loss(x - h, terrain)) / (2 * h), 1e-8)
    }
  }
  for (const x of [-Math.sqrt(0.91), Math.sqrt(0.91)]) {
    close(loss(x, 'double'), 0)
    close(gradient(x, 'double'), 0)
  }
  assert.ok(loss(0, 'double') > 0)
})

test('convex descent reaches the minimum, slows, oscillates or diverges at the predicted rate', () => {
  const path = (rate, momentum = 0) => trajectory('convex', rate, momentum, MAX_STEPS)
  assert.deepEqual(trajectory('convex', 0.4, 0, 0), [-1.8])
  assert.equal(forecast('convex', 0.01, 0), 'slow')
  assert.ok(Math.abs(path(0.01).at(-1)) > 0.9)
  assert.equal(forecast('convex', 0.18, 0), 'steady')
  assert.ok(Math.abs(path(0.18).at(-1)) < 1e-5)
  close(path(0.4)[1], 0)
  assert.equal(forecast('convex', 0.79, 0), 'oscillating')
  assert.equal(forecast('convex', 0.8, 0), 'cycling')
  path(0.8).forEach((x) => close(Math.abs(x), 1.8))
  for (const rate of [0.81, 0.95, 1.2]) {
    assert.equal(forecast('convex', rate, 0), 'diverging')
    const run = path(rate)
    assert.ok(run.slice(1).every((x, i) => Math.abs(x) > Math.abs(run[i])))
  }
  assert.equal(forecast('convex', 0.95, 0.25), 'oscillating')
  assert.ok(Math.abs(path(0.95, 0.25).at(-1)) < 0.05)
  assert.equal(forecast('convex', 1, 0.25), 'cycling')
  assert.equal(forecast('convex', 1.01, 0.25), 'diverging')
})

test('all 4,560 combinations of terrain, learning rate and momentum stay finite', () => {
  for (const terrain of ['convex', 'double']) {
    for (let i = 1; i <= 120; i++) {
      for (let j = 0; j <= 18; j++) {
        const path = trajectory(terrain, i / 100, j / 20, MAX_STEPS)
        assert.equal(path.length, MAX_STEPS + 1)
        assert.ok(path.every((x) => Number.isFinite(x) && Number.isFinite(loss(x, terrain))))
      }
    }
  }
  close(trajectory('double', 0.18, 0, MAX_STEPS).at(-1), -Math.sqrt(0.91), 1e-5)
  assert.equal(forecast('double', 0.95, 0), 'cycling')
})

test('Softmax sums to one for all dimensions, entropy and Jacobian trace have valid bounds', () => {
  const scaled = softmaxExperiment(4, true)
  for (let d = 4; d <= 128; d++) {
    for (const enabled of [false, true]) {
      const result = softmaxExperiment(d, enabled)
      const { logits, probabilities: p, entropy, sensitivity } = result
      assert.ok(logits.every(Number.isFinite))
      assert.ok(p.every((x) => x >= 0 && x <= 1))
      close(p.reduce((a, b) => a + b), 1)
      assert.ok(entropy >= 0 && entropy <= Math.log2(p.length))
      assert.ok(sensitivity >= 0 && sensitivity <= 1)
      close(sensitivity, (1 - p.reduce((s, x) => s + x * x, 0)) / (1 - 1 / p.length))
      if (enabled) assert.deepEqual(result, scaled)
    }
  }
})

test('removing scaling sharpens the distribution and saturates the local gradient', () => {
  const sharp = softmaxExperiment(128, false)
  const scaled = softmaxExperiment(128, true)
  assert.ok(sharp.probabilities[0] > 0.9999 && sharp.entropy < 0.001 && sharp.sensitivity < 0.001)
  assert.ok(scaled.probabilities[0] < 0.55 && scaled.entropy > 1.8 && scaled.sensitivity > 0.8)
  assert.ok(sharp.entropy < softmaxExperiment(4, false).entropy)
})

test('FSRS-6 projects all four ratings from the same unmodified card for 0–30 days', () => {
  for (const age of [null, 0, 7, 90]) {
    const card = Object.freeze(age == null ? fresh : {
      stability: 2.3065, difficulty: 4, last_review_at: new Date(now - age * day).toISOString(),
    })
    const curves = decayCurves(card, now)
    assert.deepEqual(curves.map((c) => c.rating), [1, 2, 3, 4])
    for (const { rating, days, points } of curves) {
      const plan = schedule(card, rating, now)
      assert.equal(days, plan.days)
      assert.equal(points.length, HORIZON + 1)
      assert.equal(points[0], 1)
      points.forEach((p, i) => {
        assert.ok(p > 0 && p <= 1)
        if (i) assert.ok(p <= points[i - 1])
        close(p, retrievability({ ...plan, last_review_at: new Date(now).toISOString() }, now + i * day))
      })
    }
  }
})

test('90% target, fresh card and weak-memory example reflect real FSRS-6 outcomes', () => {
  close(retrievability({ stability: 7, difficulty: 5, last_review_at: new Date(now).toISOString() }, now + 7 * day), 0.9)
  const curves = decayCurves(fresh, now)
  assert.deepEqual(curves.map((c) => c.days), [1, 1, 2, 8])
  assert.deepEqual(curves.map((c) => Math.round(1000 * c.points[7])), [582, 753, 808, 911])
  const example = relearningExample()
  const good = decayCurves(example.state, example.now)[2]
  close(example.baseline[7], 0.2561, 0.0001)
  assert.ok(example.baseline[30] < example.baseline[7])
  close(good.points[7], 0.901, 0.0005)
  assert.equal(good.days, 7)
})
