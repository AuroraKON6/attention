import { lazy } from 'react'
import type { Node } from '../../../api/types'

export interface LabProps {
  node: Node
  onAskTutor: (text: string) => void
}

// Specific phrases can occur in prose. Ambiguous short names are title-only.
// The title takes precedence over the body, and vanishing gradients over general descent.
export const labs = [
  {
    id: 'backprop',
    title: '梯度如何沿链式法则传回？',
    keywords: /反向传播|反向传递|链式法则|梯度消失|计算图|\b(?:backprop(?:agation)?|back propagation|chain rule|vanishing gradients?|computation(?:al)? graphs?)\b/i,
    component: lazy(() => import('./BackpropChainRuleLab')),
  },
  {
    id: 'descent',
    title: '学习率多大才合适？',
    keywords: /梯度下降|学习率|损失函数|\b(?:sgd|gradient descent|learning rate|loss function)\b/i,
    concept: /^(?:梯度|gradients?)$/i,
    component: lazy(() => import('./GradientDescentLab')),
  },
  {
    id: 'softmax',
    title: 'Softmax 前为何要缩放？',
    keywords: /注意力机制|点积注意力|缩放点积|\b(?:softmax|transformers?|scaled dot[ -]product|self[ -]attention)\b/i,
    concept: /注意力|\battention\b/i,
    component: lazy(() => import('./SoftmaxScalingLab')),
  },
  {
    id: 'decay',
    title: '7 天后还能记住多少？',
    keywords: /遗忘曲线|记忆曲线|间隔复习|\b(?:fsrs|forgetting curve|spaced repetition)\b/i,
    concept: /遗忘|记忆|复习|^(?:memory|forgetting|review)$/i,
    component: lazy(() => import('./FsrsDecayLab')),
  },
]

export function matchLab(node: Pick<Node, 'concept_key' | 'body'>) {
  const key = node.concept_key.trim().replace(/[_-]+/g, ' ')
  return labs.find((lab) => lab.keywords.test(key) || lab.concept?.test(key))
    ?? labs.find((lab) => lab.keywords.test(node.body))
}
