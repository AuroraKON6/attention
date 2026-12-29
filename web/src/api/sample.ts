import type { SourceIn } from './types'

// Real SourceIn payloads: the same body works against the live backend (§3 time-line
// format `[start-end] 概念：正文`) and the in-memory mock.

export const SAMPLE_COURSE: SourceIn = {
  kind: 'course',
  title: '深度学习公开课 · 反向传播与梯度下降',
  // 3Blue1Brown《深度学习之反向传播算法 上篇》官方 B 站译本（上篇时长 834s，
  // 与本示例时间轴的末段对齐），可直接由 player.bilibili.com 官方播放器内嵌。
  url: 'https://www.bilibili.com/video/BV16x411V7Qg',
  // Blank lines keep one paragraph per atom for the backend compiler, whose
  // `[start-end] 概念：正文` grammar matches the mock's line-based parser.
  text: [
    '[0-72] 神经网络：神经网络是一串可学习的函数组合，每一层把上一层的输出线性变换后再经过非线性激活。层数越深，能表达的函数越复杂。',
    '[72-180] 损失函数：损失函数衡量模型预测与真实标签之间的差距。训练的目标就是让它在全部样本上的平均值尽可能小。',
    '[180-300] 梯度：梯度是损失对每个参数的偏导数组成的向量。它指向损失上升最快的方向，长度代表陡峭程度。',
    '[300-420] 梯度下降：梯度下降沿负梯度方向小步更新参数。重复这一步，参数会逐渐滑向损失曲面的低谷。',
    '[420-560] 反向传播：反向传播利用链式法则，从输出层开始逐层把误差信号传回前面的层。它让一次前向加一次反向就能算出全部梯度。',
    '[560-680] 学习率：学习率决定每一步走多远。太大会在谷底来回震荡甚至发散，太小则收敛极慢。',
    '[680-780] 随机梯度下降：随机梯度下降每次只用一个小批量样本估计梯度。噪声反而帮助模型跳出尖锐的局部极小。',
    '[780-834] 过拟合：过拟合是模型记住了训练集的噪声，在新数据上表现变差。正则化与早停是最常用的对策。',
  ].join('\n\n'),
  requires: {
    '2': ['偏导数'],
    '3': ['梯度'],
    '4': ['链式法则', '梯度'],
    '5': ['梯度下降'],
    '6': ['梯度下降'],
    '7': ['损失函数'],
  },
}

export const SAMPLE_NOTES: SourceIn = {
  kind: 'markdown',
  title: '微积分与线性代数速记',
  text: [
    '导数：导数描述函数在某一点的瞬时变化率。几何上是切线的斜率。',
    '偏导数：偏导数是在多元函数中固定其他变量，只对一个变量求导。它是梯度的组成部分。',
    '向量：向量是有大小和方向的量，可以看作空间中的一个箭头，也可以看作一列数。',
    '矩阵乘法：矩阵乘法把一个线性变换作用到另一个之上。神经网络每一层的线性部分就是一次矩阵乘法。',
  ].join('\n\n'),
}
