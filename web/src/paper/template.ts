// Static three-pass paper reading template. Loaded only after an explicit toolbar click.
// Values stay single-line plain text; no double-square-bracket tokens appear anywhere.

export const PAPER_TEMPLATE = `---
read_pass: 1
question: 这篇论文要解决的核心问题是什么（用一句话写清）
method: 作者用什么数据、方法与实验设计来回答（单行概括）
finding: 最关键的发现或结论是什么（单行概括）
limitation: 有哪些局限、反例或尚未验证的前提（单行概括）
source: 论文标题、作者年份与可核验出处（单行填写）
---

# 论文三遍研读模板

> 用法：先补全上方 frontmatter 的单行摘要，再按三遍顺序推进；每一遍只做该遍的事，避免一上来就陷进细节。

## 第一遍：快速分诊（5–10 分钟）

- 读标题、摘要、引言最后两段、章节标题与图表，回答：这篇论文值不值得精读？
- 用一句话写出问题与结论，标出你不确定的术语。
- 检查作者、年份、发表渠道与样本规模，判断证据等级。

## 第二遍：方法与证据批判（30–60 分钟）

- 画清方法主线：输入、关键假设、模型或实验流程、评估指标。
- 逐条核对结论与图表是否对应；记录基线、消融实验与对照条件。
- 写下至少一条局限或反例：数据偏差、评测泄漏、外部效度不足。

## 第三遍：复现与综合（按需）

- 用自己的话复述核心贡献，并列出可复现所需的数据、代码与算力。
- 把结论与已有笔记连接：哪些概念被支持、被修正或被推翻？
- 给出下一步行动：实验清单、追问清单或待读参考文献。`

export const FRONTMATTER_RE = /^\ufeff?---[ \t]*\r?\n/

export function hasFrontmatter(text: string): boolean {
  return FRONTMATTER_RE.test(text)
}
