// Shared local Studio v1.2 fixture server + cold-start #/learn gzip E2E (real web/dist + Chrome).
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { chromium } from 'playwright-core'

const here = dirname(fileURLToPath(import.meta.url))
export const webDir = resolve(here, '..')
export const rootDir = resolve(webDir, '..')
const distDir = join(webDir, 'dist')
const TOKEN = 'lane-b-token'
const nowIso = () => new Date().toISOString()
const KIND_LABEL = { audio: '音频概览', slides: '演示文稿', video: '视频概览', mindmap: '思维导图', report: '报告', flashcards: '闪卡', quiz: '测验', infographic: '信息图', website: '网站', comic: '漫画' }
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json', '.mjs': 'text/javascript; charset=utf-8' }

function hash(text) { let h = 2166136261; for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) } return Math.abs(h) }

const BRANCHES = [
  ['存储与页结构', '页、行格式与缓冲池如何决定 I/O 成本。', ['页与区', '行格式', '缓冲池命中']],
  ['关系模型与完整性', '从关系、元组到主键与外键约束。', ['三级模式', '实体完整性', '参照完整性']],
  ['数据库设计与 E-R 模型', '把业务实体、联系与约束画清楚。', ['E-R 图', '范式化', '反范式取舍']],
  ['关系代数', '选择、投影与连接如何组合成查询。', ['选择与投影', '连接运算', '集合运算']],
  ['SQL 语言操作', 'DDL 与 DML 的行为边界。', ['DDL 与 DML', '窗口函数', '子查询']],
  ['事务与隔离', 'ACID、隔离级别与 MVCC 快照读。', ['ACID', '隔离级别', 'MVCC 版本链']],
]

export function buildMindmapData(docId = 'doc_db') {
  const nodes = [{ id: 'n0', parent_id: null, title: '数据库系统原理', summary: '围绕存储、索引、事务与查询优化的知识地图。', block_id: '0', kind: 'root' }]
  const edges = []
  let n = 1
  for (const [bi, [title, summary, kids]] of BRANCHES.entries()) {
    const bid = 'n' + n++; nodes.push({ id: bid, parent_id: 'n0', title, summary, block_id: String(n * 128), kind: 'heading' }); edges.push({ source: 'n0', target: bid, type: 'contains' })
    for (const [ki, kid] of kids.entries()) {
      const kidId = 'n' + n++; nodes.push({ id: kidId, parent_id: bid, title: kid, summary: `${title} · 要点 ${ki + 1}`, block_id: String(n * 64), kind: 'heading' }); edges.push({ source: bid, target: kidId, type: 'contains' })
      if ((bi === 0 && ki === 0) || (bi === 5 && ki === 2)) {
        const sub = 'n' + n++; nodes.push({ id: sub, parent_id: kidId, title: '叶子节点细节', summary: `${kid} 的进一步拆解。`, block_id: String(n * 32), kind: 'heading' }); edges.push({ source: kidId, target: sub, type: 'contains' })
      }
    }
  }
  return { doc_id: docId, rev: 2, root_id: 'n0', nodes, edges }
}

function studioSources() {
  const t = nowIso()
  return [
    { ref: 'doc:doc_db', kind: 'note', title: '数据库系统原理笔记', chars: 14800, updated_at: t },
    { ref: 'doc:doc_http', kind: 'note', title: 'HTTP 与推理笔记', chars: 9200, updated_at: t },
    { ref: 'src:article-softmax', kind: 'article', title: 'Softmax 与温度', chars: 8640, updated_at: null },
    { ref: 'src:pdf-latency', kind: 'pdf', title: 'HTTP 往返时延讲义', chars: 12840, updated_at: null },
  ]
}

function notes() {
  const markdown = ['## 数据库系统原理：从页结构到事务隔离', '', '数据库把「读写一行数据」拆成页、索引与日志三条线索。B+ 树让范围查询顺序读取叶子节点，缓冲池把热点页留在内存；事务用 WAL、隔离级别与 MVCC 在并发和一致性之间取平衡。', '', '### 关键要点', '', '- 索引不是越多越好：选择性、最左前缀与回表成本决定收益。', '- 范围查询依赖 B+ 树有序叶子链表；哈希索引只适合等值查找。', '- MVCC 通过 undo 版本链与 Read View 实现一致性快照读。', '', '> 先确认问题，再选工具。优化前先看执行计划与实际行数。'].join('\n')
  return [
    { id: 'doc_db', parent_id: null, kind: 'note', title: '数据库系统原理笔记', tags: ['数据库', '索引'], rev: 2, updated_at: nowIso(), markdown, breadcrumbs: [{ id: 'doc_db', title: '数据库系统原理笔记' }] },
    { id: 'doc_http', parent_id: null, kind: 'note', title: 'HTTP 与推理笔记', tags: ['网络'], rev: 1, updated_at: nowIso(), markdown: '## HTTP 与推理笔记\n\n往返时延由连接握手、传输与排队组成。先建立连接，再复用连接。', breadcrumbs: [{ id: 'doc_http', title: 'HTTP 与推理笔记' }] },
  ]
}

function graphData() {
  const docs = notes()
  const concepts = [['c1', 'B+ 树索引', '有序叶子节点支撑范围扫描与排序。', 'solid', 0.82], ['c2', 'MVCC 快照读', 'Read View 决定哪些版本可见。', 'fading', 0.58], ['c3', '查询优化器', '基于统计信息比较候选计划的代价。', 'solid', 0.74]]
  const nodes = [
    ...docs.map((d, i) => ({ id: d.id, type: 'document', title: d.title, in_degree: 1 + i, out_degree: 2, degree: 3 + i, folder_path: '/学习笔记', folder_ids: [], summary: '把概念、索引与执行计划串起来的笔记。', tags: d.tags, word_count: 860 })),
    ...concepts.map(([id, title, summary, health, mastery], i) => ({ id, type: 'concept', source_id: 'src_db', title, summary, health, mastery, due: i === 1, next_review_at: nowIso(), in_degree: 1, out_degree: 1, degree: 2 })),
  ]
  const edges = [
    { source: 'doc_db', target: 'c1', type: 'related', reason: '索引与 B+ 树结构相关', weight: 2 },
    { source: 'doc_db', target: 'c2', type: 'related', reason: '事务隔离依赖 MVCC', weight: 2 },
    { source: 'doc_http', target: 'c3', type: 'related', reason: '代价估算贯穿系统', weight: 1 },
  ]
  return { nodes, edges, tags: ['数据库', '索引', '网络'], stats: { documents: docs.length, sources: 1, concepts: concepts.length, tags: 0, links: edges.length }, folders: [{ id: 'f1', path: '/学习笔记', title: '学习笔记' }] }
}

function estimateCalls(kind, opt = {}) {
  if (kind === 'audio' || kind === 'video') return 5
  if (kind === 'slides') { const pages = Math.max(3, Math.min(20, Number(opt.page_count) || 8)); return opt.use_image_model === false ? 1 : 1 + (opt.visual_mode === 'illustrated' ? pages : Math.min(4, pages)) }
  if (kind === 'comic') return 1 + Math.max(2, Math.min(8, Number(opt.panels) || 4))
  if (kind === 'flashcards') return 1 + (opt.include_images ? (opt.count === 'less' ? 6 : opt.count === 'more' ? 16 : 10) : 0)
  if (kind === 'quiz') return 1 + (opt.include_images ? (opt.count === 'less' ? 5 : opt.count === 'more' ? 15 : 10) : 0)
  if (kind === 'infographic') return 1 + (opt.use_image_model === false ? 0 : 1)
  return 1
}

function defaultSlideOutline(title, pageCount) {
  const layouts = ['cover', 'agenda', 'comparison', 'metrics', 'process', 'text_image', 'summary', 'text_image', 'comparison', 'metrics', 'process', 'text_image', 'summary', 'agenda', 'comparison', 'metrics', 'process', 'text_image', 'summary', 'text_image']
  const titles = [title, '目录 · 这次拆解的四个问题', '索引扫描 vs 全表扫描', '关键指标：索引带来的读取提速', '一条慢查询的优化流程', '页结构与缓冲池如何决定 I/O 成本', '要点回顾：把原则变成检查清单', '延伸：从执行计划回到表设计']
  const bulletSets = [
    ['从页结构、索引、事务到查询优化，把零散概念串成一条主线。', '每一页先给结论，再回到原文核对依据。', '适合 10 分钟讲解或作为复习提纲。'],
    ['为什么同样的 SQL 有时快上百倍', 'B+ 树如何支撑范围排序', '事务隔离与 MVCC 的取舍', '优化器如何估算代价'],
    ['索引扫描：沿有序叶子节点顺序读取，范围查询更快。', '全表扫描：选择度高或表很小时反而更稳定。', '决定因素：选择性、回表成本与统计信息。'],
    ['12×：命中复合索引后的典型读取提速', '4 层：B+ 树高度通常不超过四层', '2 个：最左前缀匹配与覆盖索引', '0 次：覆盖索引可避免回表'],
    ['解析与绑定：确认对象与权限', '生成候选计划并估算代价', '选择访问路径与连接顺序', '执行并回看实际行数，修正统计信息'],
    ['一页大小通常为 8–16 KiB，行记录按聚簇索引存放。', '缓冲池命中时无需访问磁盘，I/O 成本大幅下降。', '顺序扫描按区预读，适合大范围统计。'],
    ['先看选择性：范围窄、基数高优先索引。', '再看最左前缀：复合索引列顺序要贴合查询。', '最后看回表：能覆盖就不要多查一次主键。', '用执行计划验证，而不是凭感觉加索引。'],
    ['把表、索引与查询一起设计，避免只盯单条 SQL。', '上线前用真实数据量回放慢查询日志。', '持续观察统计信息与锁等待。'],
  ]
  const notes = [
    '开场先抛出问题：为什么一条查询会突然变慢？停顿两秒再进入目录。', '用四个问题串起全篇，提醒听众最后会回到检查清单。',
    '左右对比时先让大家猜哪个更快，再给出结论与边界。', '指出这些数字用于说明方法，不是固定基准；强调实测。',
    '按步骤讲，每一步只讲一件事，最后回到执行计划。', '用“页是搬运单位”这个类比解释 I/O。',
    '邀请听众合上讲义，复述四条检查清单。', '收尾提醒：设计表结构与索引时就要考虑查询模式。',
  ]
  const count = Math.max(3, Math.min(20, Math.round(Number(pageCount) || 8)))
  return {
    subtitle: `围绕《${title}》的 ${count} 页演示`,
    slides: Array.from({ length: count }, (_, i) => ({
      id: 's' + (i + 1), title: i === 0 ? title : titles[i % titles.length] + (i >= titles.length ? `（${i + 1}）` : ''),
      bullets: bulletSets[i % bulletSets.length], layout: layouts[i % layouts.length],
      visual_prompt: `为第 ${i + 1} 页绘制与主题匹配的编辑式插图`, speaker_note: notes[i % notes.length],
    })),
  }
}

function defaultVideoOutline(title) {
  const scenes = [
    ['开场：为什么查询会变慢', '一个慢查询日志里的真实问题', '先提出问题：同样的表结构，为什么换一个查询条件就慢了几十倍？'],
    ['概念一：B+ 树与有序叶子', '索引叶子节点形成有序链表', '索引把数据按顺序组织起来，范围查询只需要沿着叶子节点顺序读取。'],
    ['概念二：选择性决定路径', '高选择性条件 vs 大范围扫描', '选择性越高，索引过滤掉的行越多；小表或大范围统计时全表扫描反而更稳。'],
    ['步骤：读懂执行计划', '从估算行数到实际行数', '先看访问类型，再看估算行数与实际行数的差距，最后核对统计信息。'],
    ['总结：三条检查清单', '选择性、最左前缀、回表成本', '把这三条检查清单带回下一次表设计与 SQL 优化。'],
  ]
  return { summary: `围绕《${title}》的 5 镜说明视频`, scenes: scenes.map(([name, point, narration], i) => ({ id: 'v' + (i + 1), title: name, visual_points: [point, '原文依据：数据库系统原理笔记'], narration })) }
}

function slidesContent(work) {
  const cfg = work.config_json || {}
  const outline = work.outline_json || defaultSlideOutline(work.title, cfg.page_count)
  const illustrated = cfg.visual_mode === 'illustrated'
  const slides = (outline.slides || []).map((s, i) => {
    const asset = { kind: 'image', asset_id: `stua_${work.id}_${i}`, image_url: `/v3/studio/assets/stua_${work.id}_${i}` }
    if (illustrated) return { ...s, visual: asset }
    if (s.layout === 'comparison') return { ...s, visual: { kind: 'diagram', diagram: { type: 'comparison', left: { title: '索引扫描', points: ['沿有序叶子节点顺序读取', '范围查询与排序更省 I/O'] }, right: { title: '全表扫描', points: ['顺序读取整块数据页', '小表或高选择性时更稳定'] } } } }
    if (s.layout === 'metrics') return { ...s, visual: { kind: 'diagram', diagram: { type: 'metrics', items: [{ value: '12×', label: '命中复合索引后的读取提速' }, { value: '4 层', label: 'B+ 树常见高度' }, { value: '2 个', label: '最左前缀与覆盖索引' }, { value: '0 次', label: '覆盖索引避免回表' }] } } }
    if (s.layout === 'process') return { ...s, visual: { kind: 'diagram', diagram: { type: 'process', items: [{ title: '解析与绑定', detail: '确认对象与权限' }, { title: '估算代价', detail: '比较候选计划' }, { title: '选择路径', detail: '确定访问与连接顺序' }, { title: '执行校验', detail: '回看实际行数' }] } } }
    if (s.layout === 'cover' || s.layout === 'text_image' || s.layout === 'summary') return { ...s, visual: asset }
    return { ...s, visual: null }
  })
  return { subtitle: outline.subtitle, slides }
}

function videoContent(work) {
  const outline = work.outline_json || defaultVideoOutline(work.title)
  return { summary: outline.summary || work.title, has_audio: false, scenes: (outline.scenes || []).map((s, i) => ({ index: i, title: s.title, visual_points: s.visual_points || ['关键画面'], narration: s.narration || '', start_sec: i * 6, end_sec: i * 6 + 6, accent: ['forest', 'amber', 'indigo'][i % 3] })) }
}

function mindmapContent(work) {
  const root = {
    id: 'root', label: work.title.replace(/ · .*$/, ''), note: '把存储、索引、事务与优化的关系画成一张可逐级展开的图。',
    children: BRANCHES.map(([label, note, kids], i) => ({
      id: 'b' + (i + 1), label, note,
      children: kids.map((kid, j) => ({ id: `b${i + 1}-${j + 1}`, label: kid, note: `${label}：${kid} 的关键结论与原文依据。`, children: i === 5 && j === 2 ? [{ id: 'b6-3-1', label: '版本链回收', note: 'undo 日志在无人需要旧版本后回收。', children: [] }] : [] })),
    })),
  }
  return { root }
}

function reportContent(work) {
  const cfg = work.config_json || {}
  const style = cfg.template === 'learning_overview' ? 'guide' : (cfg.template || 'guide')
  if (cfg.format === 'document') return { style, format: 'document', markdown: '## 学习指南\n\n### 1. 归一化\n\n把一组分数变成概率，先核对原文再下结论。\n\n### 2. 三步笔记\n\n- 通读时只划重点\n- 复述用自己的话\n- 每张卡片只留一个问题\n\n> 证据不足时直接写「原文没说」，不要补情节。' }
  return {
    style: 'guide', format: 'interactive', markdown: '## 学习概览\n\n把数据库系统原理拆成可检查的四个核心概念。',
    sections: [
      { title: '核心概念', icon: '1', body: '数据库系统围绕存储、索引、事务与查询优化展开。', points: ['B+ 树让范围查询顺序读取', 'MVCC 用版本链实现快照读'] },
      { title: '易混点对比', icon: '2', body: '索引扫描并非永远更快，选择性与回表成本决定路径。', points: ['小表或大范围统计 → 全表扫描', '窄范围、高基数 → 索引扫描'] },
      { title: '步骤清单', icon: '3', points: ['先看选择性', '再看最左前缀', '最后看回表成本'] },
      { title: '自测提示', icon: '4', points: ['能用一句话说明 B+ 树为什么适合范围查询'] },
    ],
    checkpoints: [
      { id: 'cp1', prompt: '能用自己的话解释 B+ 树为什么适合范围查询吗？', detail: '提示：从有序叶子节点链表说起。' },
      { id: 'cp2', prompt: '什么情况下全表扫描反而比索引扫描更稳定？', detail: '提示：考虑选择性、表大小与回表成本。' },
      { id: 'cp3', prompt: 'MVCC 如何让读操作不阻塞写操作？', detail: '提示：Read View 与 undo 版本链。' },
    ],
  }
}

function cardsContent(work) {
  const cfg = work.config_json || {}
  const n = cfg.count === 'less' ? 6 : cfg.count === 'more' ? 16 : 10
  const pairs = [
    ['B+ 树索引为什么适合范围查询？', '叶子节点按顺序相连，范围查询只需顺序读取。', '索引'], ['什么是最左前缀原则？', '复合索引按定义顺序匹配，跳过前导列通常无法使用。', '索引'],
    ['全表扫描什么时候更稳定？', '表很小、范围很大或选择度低时，顺序读取更可预测。', '优化'], ['MVCC 的 Read View 决定什么？', '它决定当前事务能看到哪些版本的行记录。', '事务'],
    ['覆盖索引是什么？', '查询所需列都在索引里，无需回表读取主键数据。', '索引'], ['事务隔离级别解决什么问题？', '控制并发事务之间脏读、不可重复读与幻读的可见性。', '事务'],
  ]
  return { cards: Array.from({ length: n }, (_, i) => { const [front, back, tag] = pairs[i % pairs.length]; return { front: i < pairs.length ? front : `${front}（${i + 1}）`, back, tag, ...(cfg.include_images ? { image_url: `/v3/studio/assets/stua_card_${i % 4}`, asset_id: `stua_card_${i % 4}` } : {}) } }) }
}

function quizContent(work) {
  const cfg = work.config_json || {}
  const types = Array.isArray(cfg.question_types) && cfg.question_types.length ? cfg.question_types : ['single', 'multiple']
  const n = cfg.count === 'less' ? 5 : cfg.count === 'more' ? 15 : 10
  const img = (i) => cfg.include_images ? { image_url: `/v3/studio/assets/stua_quiz_${i}`, asset_id: `stua_quiz_${i}` } : {}
  const base = []
  if (types.includes('single')) base.push({ id: 'q1', type: 'single', question: '哪一项最适合加速按范围排序的查询？', options: ['B+ 树索引', '哈希索引', '位图索引', '全文索引'], answer_index: 0, explanation: 'B+ 树叶子节点有序且以链表相连，范围扫描顺序读取；哈希索引只适合等值查找。', trap_tag: '索引', ...img(0) })
  if (types.includes('multiple')) base.push({ id: 'q2', type: 'multiple', question: '关于复合索引，以下哪些说法正确？', options: ['要尽量匹配最左前缀', '索引列越多越好', '覆盖索引可以避免回表', '对每个查询条件都单独建索引'], answer_indices: [0, 2], explanation: '最左前缀决定能否命中，覆盖索引避免回表；列越多维护成本越高。', trap_tag: '复合索引', ...img(1) })
  if (types.includes('fill')) base.push({ id: 'q3', type: 'fill', question: '事务的 ACID 中，A 代表什么？', options: [], accepted_answers: ['原子性', 'Atomicity', 'atomicity'], explanation: 'A 是 Atomicity（原子性）：事务内操作要么全部提交，要么全部回滚。', trap_tag: '事务' })
  if (types.includes('short')) base.push({ id: 'q4', type: 'short', question: '用一句话说明 MVCC 如何避免读写互相阻塞。', options: [], rubric: '答出快照读与 undo 版本链即可：读操作根据 Read View 读取可见版本，无需等待写事务。', explanation: '写操作生成新版本，读操作沿版本链找到可见的旧版本，读写因此互不阻塞。', trap_tag: 'MVCC' })
  if (!base.length) base.push({ id: 'q1', type: 'single', question: '哪一项最适合加速等值查询？', options: ['哈希索引', '全文索引', 'B+ 树', '位图'], answer_index: 0, explanation: '哈希索引按哈希桶定位，适合等值查询。', trap_tag: '索引' })
  while (base.length < n) { const i = base.length + 1; base.push({ id: 'q' + i, type: 'single', question: `第 ${i} 题：关于查询优化的说法，哪一项更合理？`, options: ['先看执行计划与实际行数', '索引越多越好', '忽略统计信息', '所有查询都加覆盖索引'], answer_index: 0, explanation: '优化从观察开始：先看执行计划与实际行数，再决定索引与改写。', trap_tag: '优化', ...img(i % 4) }) }
  return { questions: base.slice(0, n) }
}

function websiteHtml(work) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${work.title}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
<style>body{margin:0;font-family:system-ui,-apple-system,'PingFang SC',sans-serif;background:#faf7f1;color:#2b241e}main{max-width:820px;margin:0 auto;padding:36px 22px}h1{font-size:32px;letter-spacing:-.03em;margin:0 0 8px}p{line-height:1.7;color:#6c5e52}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:22px 0}.card{padding:16px;border:1px solid #e7ded2;border-radius:14px;background:#fff}.card b{display:block;font-size:24px;color:#c96442}button{padding:10px 16px;border:0;border-radius:999px;background:#c96442;color:#fff;font-weight:700;cursor:pointer}output{display:inline-block;margin-left:10px;font-weight:700}</style></head>
<body><main><p style="color:#c96442;font-weight:700;letter-spacing:.12em;font-size:12px">INTERACTIVE STUDY GUIDE</p><h1>数据库系统原理 · 互动指南</h1><p>点击卡片或按钮体验沙箱内的交互脚本；本页面只使用内联样式与脚本，不访问外部资源。</p><div class="grid"><div class="card"><b>12×</b>索引命中后的读取提速</div><div class="card"><b>4 层</b>B+ 树常见高度</div><div class="card"><b>2 个</b>最左前缀与覆盖索引</div></div><button id="next" type="button">切换检查项</button><output id="out">准备就绪</output><script>const items=['确认选择性','检查最左前缀','核对回表成本','回看执行计划'];let i=0;document.getElementById('next').addEventListener('click',()=>{i=(i+1)%items.length;document.getElementById('out').textContent=items[i]})</script></main></body></html>`
}

function comicContent() {
  const panels = [['线索', '小禾翻开执行计划', '小禾', '为什么同一张表，换个条件就变慢了？'], ['追问', '小林指向扫描行数', '小林', '是不是索引没有用上？'], ['查证', '两人对照最左前缀', '小禾', '看，复合索引跳过了前导列。'], ['复述', '小禾合上笔记本', '小林', '记住：先看选择性，再看最左前缀。']]
  return { title: '四格：一条慢查询的排查', characters: ['小禾', '小林'], panels: panels.map(([caption, scene, speaker, line], index) => ({ index, caption, scene_desc: scene + '。', dialogue: [{ speaker, line }], image_url: `/v3/studio/assets/stua_comic_${index}`, asset_id: `stua_comic_${index}` })) }
}

function contentFor(work) {
  const kind = work.studio_kind
  if (kind === 'slides') return slidesContent(work)
  if (kind === 'video') return videoContent(work)
  if (kind === 'mindmap') return mindmapContent(work)
  if (kind === 'report') return reportContent(work)
  if (kind === 'flashcards') return cardsContent(work)
  if (kind === 'quiz') return quizContent(work)
  if (kind === 'website') return { html: websiteHtml(work) }
  if (kind === 'comic') return comicContent()
  if (kind === 'infographic') return {
    headline: '一页看懂查询优化', subtitle: '从选择性、最左前缀到覆盖索引。', theme: 'forest',
    stats: [{ label: '检查项', value: '4' }, { label: '索引收益', value: '12×' }, { label: '回表', value: '可避免' }],
    sections: [{ title: '先看选择性', icon: '1', points: ['范围窄、基数高优先考虑索引', '用统计信息确认预估行数'] }, { title: '再看最左前缀', icon: '2', points: ['复合索引列顺序贴合查询', '跳过前导列通常无法命中'] }, { title: '最后看回表', icon: '3', points: ['覆盖索引减少一次主键查询', '范围过大时全表扫描更稳定'] }, { title: '验证', icon: '4', points: ['对比执行计划与实际行数', '上线后用真实数据量回放'] }],
    takeaway: '把选择性、最左前缀与回表成本写进每次表设计评审。',
  }
  if (kind === 'audio') return {
    summary: '两位主持人从一条慢查询出发，聊清 B+ 树、选择性与事务隔离。', has_audio: false, duration_est_sec: 24,
    dialogue: [{ speaker: '小林', text: '同一张表，为什么换个查询条件就慢了几十倍？' }, { speaker: '小禾', text: '先别急着加索引，看看选择性有多高。' }, { speaker: '小林', text: '那 B+ 树为什么适合范围查询？' }, { speaker: '小禾', text: '叶子节点有序相连，范围读取只要顺着链表走。' }, { speaker: '小林', text: '如果查询的列都在索引里呢？' }, { speaker: '小禾', text: '那就是覆盖索引，可以少一次回表。' }],
  }
  return { summary: '已完成' }
}

function summarize(work) {
  const c = work.content || {}
  if (work.studio_kind === 'website') return '交互式网站 · 沙箱预览'
  if (c.subtitle) return String(c.subtitle).slice(0, 60)
  if (c.summary) return String(c.summary).slice(0, 80)
  if (c.headline) return String(c.headline).slice(0, 80)
  if (c.title) return String(c.title).slice(0, 80)
  if (c.sections) return '互动式报告 · 含检查点'
  if (c.cards) return `${c.cards.length} 张抽认卡`
  if (c.questions) return `${c.questions.length} 道题`
  if (c.root) return '可逐级展开的思维导图'
  return '已完成'
}

function assetSvg(id) {
  const h = hash(id)
  const palettes = [['#f6efe2', '#c96442', '#2f6f62', '#e7c27a', '#fbf4e8'], ['#1d1b18', '#e08b6c', '#d9b37b', '#6f9d92', '#2a2621'], ['#eef4ec', '#3f6f60', '#c98c3f', '#9fc4b6', '#f7fbf6'], ['#f3ecf8', '#6a5a9a', '#d99a6c', '#cfc4e6', '#fbf8ff']]
  const [bg, a, b, c, panel] = palettes[h % palettes.length]
  const cx = 360 + (h % 280), cy = 240 + (h % 130)
  const bars = [0, 1, 2, 3, 4, 5].map((i) => `<rect x="${820 + i * 46}" y="${540 - (60 + ((h >> (i * 2)) % 220))}" width="26" height="${60 + ((h >> (i * 2)) % 220)}" rx="13" fill="${i % 2 ? a : c}" opacity="${0.55 + (i % 3) * 0.12}"/>`).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${bg}"/><stop offset="1" stop-color="${panel}"/></linearGradient><radialGradient id="r" cx="0.35" cy="0.3" r="0.75"><stop offset="0" stop-color="${a}" stop-opacity=".9"/><stop offset="1" stop-color="${a}" stop-opacity="0"/></radialGradient></defs><rect width="1280" height="720" fill="url(#g)"/><circle cx="${cx}" cy="${cy}" r="250" fill="url(#r)"/><circle cx="${1180 - (h % 180)}" cy="${120 + (h % 90)}" r="150" fill="${b}" opacity=".2"/><circle cx="${cx}" cy="${cy}" r="128" fill="${a}" opacity=".88"/><circle cx="${cx + 150}" cy="${cy + 70}" r="92" fill="none" stroke="${b}" stroke-width="22" opacity=".5"/><path d="M80 ${560 - (h % 80)} C 300 ${320 + (h % 90)}, 520 ${620 - (h % 70)}, 780 ${380 + (h % 60)}" fill="none" stroke="${a}" stroke-width="16" stroke-linecap="round" opacity=".72"/><path d="M120 ${620 - (h % 60)} C 360 ${470 + (h % 50)}, 600 ${660 - (h % 40)}, 820 ${500 + (h % 40)}" fill="none" stroke="${b}" stroke-width="8" stroke-linecap="round" opacity=".45"/><g opacity=".86"><rect x="120" y="118" width="220" height="122" rx="28" fill="${panel}" opacity=".86"/><rect x="150" y="146" width="130" height="18" rx="9" fill="${a}"/><rect x="150" y="180" width="160" height="12" rx="6" fill="${b}" opacity=".55"/><rect x="150" y="202" width="96" height="12" rx="6" fill="${b}" opacity=".35"/></g>${bars}<g fill="${a}" opacity=".32">${Array.from({ length: 7 }, (_, i) => Array.from({ length: 5 }, (_, j) => `<circle cx="${90 + i * 26}" cy="${400 + j * 26}" r="3.4"/>`).join('')).join('')}</g></svg>`
}

/** Wave 2 pre-wired smoke: point the real production bundle at a live backend URL. */
export async function runRealServerSmoke(base, token = '') {
  const browser = await launchChrome()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  if (token) await context.addInitScript((t) => { try { localStorage.setItem('lumina_bearer_token', t) } catch { /* sandboxed */ } }, token)
  const page = await context.newPage(), app = watch(page)
  try {
    await page.goto(base.replace(/\/+$/, '') + '/#/learn', { waitUntil: 'networkidle' })
    await page.locator('.rail').waitFor({ timeout: 20000 })
    const toggle = page.getByRole('button', { name: 'Studio 创作台', exact: true })
    await toggle.waitFor()
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
    await page.locator('.studio-dock').waitFor({ timeout: 15000 })
    assert.equal(await page.locator('.studio-tile strong').count(), 10)
    await page.locator('.studio-grid').getByRole('button', { name: '演示文稿', exact: true }).click()
    await page.locator('.sc-dialog[data-kind="slides"]').waitFor({ timeout: 15000 })
    await page.locator('.sc-foot').waitFor()
    await page.keyboard.press('Escape')
    assert.deepEqual(app.pageErrors, [], 'real-server pageerror: ' + app.pageErrors.join(' | '))
    console.log('PASS real-server smoke:', base)
  } finally { await context.close(); await browser.close() }
}

function send(res, status, body, headers = {}) {
  if (body === undefined || body === null) { res.writeHead(status, headers); res.end(); return }
  if (Buffer.isBuffer(body) || typeof body === 'string') { res.writeHead(status, headers); res.end(body); return }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(body))
}
async function readBody(req) { let raw = ''; for await (const chunk of req) raw += chunk; if (!raw) return {}; try { return JSON.parse(raw) } catch { return {} } }

export async function startMockServer({ port = 0 } = {}) {
  const state = { token: TOKEN, account: { plan: 'pro', ai_used: 12, ai_limit: 100, ai_unlimited: false }, works: new Map(), exports: [], assetRequests: [], insightCalls: 0, mindmapRequests: 0, chatCalls: 0, jobRequests: [], badRequests: [], nextId: 0 }
  const sources = studioSources(), docs = notes(), timers = new Set()
  const schedule = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn() }, ms); timers.add(t) }
  const bumpAi = (calls) => { if (!state.account.ai_unlimited) state.account.ai_used = Math.min(state.account.ai_limit + 50, state.account.ai_used + calls) }
  const summaryOf = (w) => ({ id: w.id, studio_kind: w.studio_kind, title: w.title, mode: w.mode, source_count: w.source_count, created_at: w.created_at, summary: w.summary, schema_version: 2, status: w.status, rev: w.rev, updated_at: w.updated_at, estimated_calls: w.estimated_calls, actual_calls: w.actual_calls, error: w.error })
  function buildWork(kind, body) {
    const cfg = { ...(body.options && typeof body.options === 'object' ? body.options : {}) }
    if (typeof body.instruction === 'string' && body.instruction.trim()) cfg.instruction = body.instruction.trim().slice(0, 500)
    const refs = Array.isArray(body.source_refs) ? body.source_refs : []
    const first = sources.find((s) => refs.includes(s.ref)) || sources[0]
    const title = (body.title || `${first?.title || '学习资料'} · ${KIND_LABEL[kind] || kind}`).slice(0, 120)
    return { id: `stu_${String(++state.nextId).padStart(3, '0')}_${Math.random().toString(36).slice(2, 6)}`, studio_kind: kind, title, mode: 'model', source_count: refs.length, source_refs: refs, created_at: nowIso(), updated_at: nowIso(), summary: '草稿', schema_version: 2, status: 'draft', rev: 1, content: null, config_json: cfg, outline_json: null, estimated_calls: estimateCalls(kind, cfg), actual_calls: 0, error: null }
  }
  function finishOutline(work, outline) { work.status = 'outline_ready'; work.outline_json = outline; work.content = null; work.rev += 1; work.updated_at = nowIso(); work.actual_calls = 1; work.summary = '大纲待审'; bumpAi(1) }
  function finishReady(work) { work.content = contentFor(work); work.status = 'ready'; work.rev += 1; work.updated_at = nowIso(); work.actual_calls = work.estimated_calls; work.summary = summarize(work); bumpAi(work.actual_calls) }
  function startOutline(work) { work.status = 'running'; work.summary = '正在准备大纲'; work.error = null; work.updated_at = nowIso(); work.rev += 1; const outline = work.studio_kind === 'video' ? defaultVideoOutline(work.title) : defaultSlideOutline(work.title, work.config_json?.page_count); schedule(() => finishOutline(work, outline), 650) }
  function startGenerate(work) { work.status = 'running'; work.summary = '正在生成'; work.error = null; work.updated_at = nowIso(); work.rev += 1; schedule(() => finishReady(work), 750) }

  async function api(req, res, url, body) {
    const { pathname } = url, query = Object.fromEntries(url.searchParams.entries()), method = req.method
    if (method === 'GET' && pathname === '/me') return send(res, 200, { user_id: 'lane-b-user', plan: state.account.plan, quota_month: '2026-12', voice_limit_sec: 3600, voice_used_sec: 0, ai_unlimited: state.account.ai_unlimited, ai_used: state.account.ai_used, ai_limit: state.account.ai_limit, ai_day: '2026-12-19', plan_until: null, storage_bytes: 1480000, storage_limit_bytes: 1073741824, avatar: { vrm_url: '', voice_id: '', persona: { name: '小禾', style: '温暖清晰' } } })
    if (method === 'GET' && pathname === '/v3/entitlements') return send(res, 200, { plan: state.account.plan, storage_bytes: 1480000, storage_limit_bytes: 1073741824, ai_used: state.account.ai_used, ai_limit: state.account.ai_limit, ai_unlimited: state.account.ai_unlimited, plan_until: null })
    if (method === 'GET' && (pathname === '/v3/ai/capabilities' || pathname === '/v3/studio/capabilities')) return send(res, 200, { configured: true, provider: 'bailian', chat_model: 'qwen-plus', chat_models: [{ id: 'qwen-plus', tag: '推荐' }], vision_enabled: true, tts_enabled: true, embedding_enabled: false, image_enabled: true, image_model: 'qwen-image-3.0-pro', asr_enabled: false, note_context_limit: 60000, studio_context_limit: 100000 })
    if (method === 'GET' && pathname === '/v3/sources') return send(res, 200, { items: [{ source_id: 'src_db', kind: 'pdf', title: '事务与隔离级别讲义', url: null, origin: 'provided', compiled: true, unit_count: 16 }], next_cursor: null })
    if (method === 'GET' && pathname === '/v3/tags') return send(res, 200, { items: [{ tag: '数据库', count: 2 }, { tag: '索引', count: 1 }], next_cursor: null })
    if (method === 'GET' && pathname === '/v3/documents/suggest') return send(res, 200, { items: docs.map((d) => ({ id: d.id, title: d.title, path: d.title })), next_cursor: null })
    if (method === 'GET' && pathname === '/v3/documents') { const parent = query.parent_id ?? null; return send(res, 200, { items: docs.filter((d) => (d.parent_id ?? null) === parent).map(({ markdown: _m, ...meta }) => meta), next_cursor: null }) }
    const docMatch = pathname.match(/^\/v3\/documents\/([^/]+)(\/(links|backlinks))?$/)
    if (method === 'GET' && docMatch) {
      if (docMatch[3]) return send(res, 200, { items: [], next_cursor: null })
      const doc = docs.find((d) => d.id === decodeURIComponent(docMatch[1]))
      return doc ? send(res, 200, doc) : send(res, 404, { detail: 'document_not_found' })
    }
    if (method === 'GET' && pathname === '/v3/graph') return send(res, 200, graphData())
    if (method === 'GET' && pathname === '/v3/graph/mindmap') { state.mindmapRequests += 1; return send(res, 200, buildMindmapData(query.doc_id || 'doc_db')) }
    if (method === 'POST' && pathname === '/v3/graph/insight') {
      state.insightCalls += 1
      const ids = Array.isArray(body.node_ids) ? body.node_ids : [], map = new Map(buildMindmapData(body.doc_id || 'doc_db').nodes.map((n) => [n.id, n])), labels = ids.map((id) => map.get(id)?.title || id), compare = ids.length === 2
      const markdown = compare ? `## 关联异同对比\n\n**${labels[0]}** 与 **${labels[1]}** 都服务于查询效率，但一个决定访问路径，另一个约束并发可见性。\n\n- 共同点：都依赖对数据组织方式的准确理解。\n- 差异：前者影响执行计划，后者影响事务隔离。` : `## 关联深讲：${labels[0] || '节点'}\n\n把「${labels[0] || '节点'}」放回数据库系统里看：它解决的是**让读写更可预测**的问题。\n\n- 直觉类比：像图书馆的目录卡片，先定位再取书。\n- 适用边界：选择性、并发度与数据规模变化时需要重新评估。`
      return send(res, 200, { cache_key: 'mock:' + ids.join('|'), cached: false, kind: compare ? 'compare' : 'explain', markdown, citations: ids.slice(0, 2).map((id, i) => ({ doc_id: body.doc_id || 'doc_db', block_id: map.get(id)?.block_id || String(i), label: map.get(id)?.title || id })) })
    }
    if (method === 'GET' && pathname === '/v3/studio/sources') return send(res, 200, { items: sources })
    if (method === 'GET' && pathname === '/v3/studio/artifacts') return send(res, 200, { items: [...state.works.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)).map(summaryOf) })
    const artIdMatch = pathname.match(/^\/v3\/studio\/artifacts\/([^/]+)(?:\/([^/]+))?$/)
    if (artIdMatch) {
      const id = decodeURIComponent(artIdMatch[1]), action = artIdMatch[2], work = state.works.get(id)
      if (!work) return send(res, 404, { detail: 'artifact_not_found' })
      if (method === 'GET' && !action) return send(res, 200, work)
      if (method === 'DELETE' && !action) { state.works.delete(id); return send(res, 204, null) }
      if (method === 'POST' && action === 'enroll-fsrs') return send(res, 200, { source_id: 'src_review_' + id.slice(-4), enrolled: Array.isArray(body.indices) ? body.indices.length : 1 })
      if (method === 'POST' && action === 'save-note') return send(res, 200, { doc_id: 'doc_db', title: work.title })
    }
    if (method === 'POST' && pathname === '/v3/studio/jobs') {
      state.jobRequests.push(body)
      const kind = body.studio_kind, mode = body.mode || 'generate'
      if (!KIND_LABEL[kind] || !Array.isArray(body.source_refs) || !body.source_refs.length || body.source_refs.length > 50 || (typeof body.instruction === 'string' && body.instruction.length > 500)) return send(res, 422, { detail: 'invalid_request' })
      if (mode === 'outline' && kind !== 'slides' && kind !== 'video') return send(res, 422, { detail: 'outline_unsupported' })
      const work = buildWork(kind, body), cfg = work.config_json
      if (mode === 'generate' && ((kind === 'slides' && cfg.review_outline) || (kind === 'video' && cfg.review_notes))) return send(res, 422, { detail: 'outline_required' })
      state.works.set(work.id, work)
      if (mode === 'draft') { work.summary = '草稿'; return send(res, 201, work) }
      if (mode === 'outline') { startOutline(work); return send(res, 202, work) }
      startGenerate(work); return send(res, 202, work)
    }
    const workMatch = pathname.match(/^\/v3\/studio\/works\/([^/]+)(?:\/([^/]+))?$/)
    if (workMatch) {
      const id = decodeURIComponent(workMatch[1]), action = workMatch[2], work = state.works.get(id)
      if (!work) return send(res, 404, { detail: 'artifact_not_found' })
      if (method === 'GET' && !action) return send(res, 200, work)
      if (method === 'PATCH' && action === 'config') {
        if (work.status !== 'draft') return send(res, 409, { detail: 'invalid_state' })
        if (body.base_rev !== work.rev) return send(res, 409, { detail: 'revision_conflict', current_rev: work.rev })
        if (Array.isArray(body.source_refs) && (!body.source_refs.length || body.source_refs.length > 50)) return send(res, 422, { detail: 'invalid_request' })
        if (body.title != null) work.title = String(body.title).slice(0, 120)
        if (body.options !== undefined) work.config_json = { ...body.options }
        if ('instruction' in body) {
          const cfg = { ...(work.config_json || {}) }
          if (body.instruction) cfg.instruction = String(body.instruction).trim().slice(0, 500)
          else delete cfg.instruction
          work.config_json = cfg
        }
        if (Array.isArray(body.source_refs)) { work.source_refs = body.source_refs; work.source_count = body.source_refs.length }
        work.rev += 1; work.updated_at = nowIso(); work.estimated_calls = estimateCalls(work.studio_kind, work.config_json)
        return send(res, 200, work)
      }
      if (method === 'PATCH' && action === 'outline') {
        if (work.status !== 'outline_ready') return send(res, 409, { detail: 'invalid_state' })
        if (body.base_rev !== work.rev) return send(res, 409, { detail: 'revision_conflict', current_rev: work.rev })
        if (!body.outline || typeof body.outline !== 'object') return send(res, 422, { detail: 'invalid_request' })
        const ids = (work.studio_kind === 'slides' ? body.outline.slides : body.outline.scenes)?.map((s) => s?.id)
        if (Array.isArray(ids) && new Set(ids).size !== ids.length) return send(res, 422, { detail: 'invalid_request' })
        work.outline_json = body.outline
        if (work.studio_kind === 'slides' && Array.isArray(body.outline.slides)) work.config_json = { ...(work.config_json || {}), page_count: body.outline.slides.length }
        work.rev += 1; work.updated_at = nowIso(); work.summary = '大纲已更新'
        return send(res, 200, work)
      }
      if (method === 'POST' && action === 'render') {
        if (work.status !== 'draft' && work.status !== 'outline_ready') return send(res, 409, { detail: 'invalid_state' })
        if (body.base_rev !== work.rev) return send(res, 409, { detail: 'revision_conflict', current_rev: work.rev })
        const cfg = work.config_json || {}, needsOutline = work.status === 'draft' && ((work.studio_kind === 'slides' && cfg.review_outline) || (work.studio_kind === 'video' && cfg.review_notes))
        if (needsOutline) startOutline(work); else startGenerate(work)
        return send(res, 202, work)
      }
      if (method === 'GET' && action === 'export.pptx') {
        if (work.studio_kind !== 'slides' || work.status !== 'ready') return send(res, 409, { detail: 'invalid_state' })
        state.exports.push({ type: 'pptx', id: work.id, title: work.title })
        return send(res, 200, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(`Attention PPTX ${work.title} ${work.rev}`)]), { 'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'Content-Disposition': `attachment; filename="attention-slides.pptx"; filename*=UTF-8''${encodeURIComponent(work.title + '.pptx')}`, 'Cache-Control': 'private, no-store' })
      }
      if (method === 'GET' && action === 'export.html') {
        if (work.studio_kind !== 'website' || work.status !== 'ready') return send(res, 409, { detail: 'invalid_state' })
        state.exports.push({ type: 'html', id: work.id, title: work.title })
        return send(res, 200, work.content?.html || '<!doctype html><title>attention</title>', { 'Content-Type': 'text/html; charset=utf-8', 'Content-Disposition': `attachment; filename="attention-website.html"; filename*=UTF-8''${encodeURIComponent(work.title)}.html`, 'Cache-Control': 'private, no-store' })
      }
    }
    if (method === 'GET' && pathname.startsWith('/v3/studio/assets/')) {
      const id = decodeURIComponent(pathname.slice('/v3/studio/assets/'.length)); state.assetRequests.push(id)
      return send(res, 200, assetSvg(id), { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'private, no-store' })
    }
    if (method === 'POST' && pathname === '/v3/studio/chat') {
      state.chatCalls += 1
      const last = Array.isArray(body.messages) ? body.messages.filter((m) => m.role === 'user').at(-1)?.content : ''
      const reply = `围绕「${String(last || '').slice(0, 24)}」：先看选择性，再看执行计划。`
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' })
      res.write(`event: meta\ndata: ${JSON.stringify({ citations: [{ index: 1, ref: 'doc:doc_db', kind: 'note', title: '数据库系统原理笔记' }], context_chars: 1480, sources_used: 1 })}\n\n`)
      res.write(`event: delta\ndata: ${JSON.stringify({ text: reply })}\n\n`)
      res.write(`event: done\ndata: ${JSON.stringify({ mode: 'model', reply })}\n\n`); res.end(); return
    }
    state.badRequests.push(`${method} ${pathname}`); return send(res, 404, { detail: 'not_found' })
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1'), pathname = decodeURIComponent(url.pathname)
      if (pathname === '/me' || pathname.startsWith('/v3/')) {
        if (req.headers.authorization !== `Bearer ${state.token}`) return send(res, 401, { detail: 'unauthorized' })
        const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req)
        return await api(req, res, url, body)
      }
      const rel = pathname === '/' || pathname === '/index.html' ? 'index.html' : pathname.replace(/^\/+/, '')
      if (rel.includes('..')) return send(res, 403, 'forbidden', { 'Content-Type': 'text/plain' })
      const file = join(distDir, rel)
      if (!existsSync(file)) {
        if (!extname(rel)) return send(res, 200, readFileSync(join(distDir, 'index.html')), { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' })
        state.badRequests.push(`GET ${pathname}`); return send(res, 404, 'not_found', { 'Content-Type': 'text/plain' })
      }
      return send(res, 200, readFileSync(file), { 'Content-Type': MIME[extname(rel).toLowerCase()] || 'application/octet-stream', 'Cache-Control': rel === 'index.html' ? 'no-store' : 'public, max-age=3600' })
    } catch (err) { send(res, 500, { detail: String(err?.message || err) }) }
  })
  await new Promise((resolveStart, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolveStart) })
  return {
    base: `http://127.0.0.1:${server.address().port}`, state,
    async close() { for (const t of timers) clearTimeout(t); timers.clear(); await new Promise((r) => server.close(r)) },
  }
}

export async function launchChrome() {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const options = { headless: true, args: ['--enable-unsafe-swiftshader', '--force-color-profile=srgb'] }
  return existsSync(chrome) ? chromium.launch({ ...options, executablePath: chrome }) : chromium.launch({ ...options, channel: 'chrome' })
}

export function watch(page) {
  const pageErrors = [], consoleErrors = [], requests = [], failed = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text() + ' @ ' + (msg.location()?.url || '')) })
  page.on('request', (req) => requests.push(new URL(req.url()).pathname))
  page.on('requestfailed', (req) => failed.push(req.url() + ' ' + req.failure()?.errorText))
  page.on('websocket', (ws) => pageErrors.push('unexpected WebSocket ' + ws.url()))
  return { pageErrors, consoleErrors, requests, failed }
}

async function runCold() {
  const fixture = await startMockServer(), browser = await launchChrome()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' })
  await context.addInitScript((token) => { localStorage.setItem('lumina_bearer_token', token); localStorage.setItem('lumina.theme', 'dark') }, fixture.state.token)
  const page = await context.newPage(), app = watch(page)
  try {
    await page.goto(fixture.base + '/#/learn', { waitUntil: 'networkidle' })
    await page.locator('.rail').waitFor({ timeout: 15000 }); await page.waitForTimeout(450)
    const resources = await page.evaluate(() => performance.getEntriesByType('resource').map((entry) => new URL(entry.name)).filter((url) => url.origin === location.origin && /\.(js|css)$/.test(url.pathname)).map((url) => url.pathname))
    assert.ok(app.requests.includes('/me'), 'cold #/learn must authenticate through /me')
    const forbidden = resources.filter((path) => /\/assets\/(StudioConfigModal|SlideDeck|OutlineEditor|WebsitePreview|CollapsibleMindMap|ArtifactViewer|StudioDock|StudioView|StudioAssetImage|MindMapView|GraphView|PaperMatrixModal|paper-matrix|paperMatrix|paper-export|paper-template|template-|studio-config|studio-slides|collapsible-mindmap|FlowPreview|FlowEditorModal|FlowCanvas|flow-|xyflow|dagre)[^/]*\.(js|css)$/i.test(path))
    assert.deepEqual(forbidden, [], 'cold #/learn loaded forbidden lazy chunks: ' + JSON.stringify(forbidden))
    assert.deepEqual(app.requests.filter((p) => p.startsWith('/v3/studio') || p.startsWith('/v3/graph')), [], 'cold #/learn called Studio/Graph API')
    assert.deepEqual(app.requests.filter((p) => p.startsWith('/v3/documents/paper-matrix') || p.startsWith('/v3/settings/learning-profile')), [], 'cold #/learn called paper APIs')
    const manifest = resources.map((name) => { const raw = readFileSync(join(distDir, name.replace(/^\//, ''))); return { file: name.replace(/^\/assets\//, ''), raw: raw.length, gzip: gzipSync(raw, { level: 9 }).length } })
    const entryJs = manifest.find((m) => /^index-[^/]+\.js$/.test(m.file)), entryCss = manifest.find((m) => /^index-[^/]+\.css$/.test(m.file))
    assert.ok(entryJs && entryCss, 'cold #/learn must load index JS + CSS')
    const BASE = { js: 121031, css: 15133 } // measured at base commit 7edceb3, gzip level 9
    const delta = (entryJs.gzip - BASE.js) + (entryCss.gzip - BASE.css)
    assert.ok(delta < 2500, `cold #/learn gzip delta must be < 2500 B, got ${delta}`)
    console.log('V12_COLD_MANIFEST ' + JSON.stringify({ manifest, delta, baseline: BASE }))
    await page.getByRole('button', { name: 'Studio 创作台', exact: true }).click()
    await page.locator('.studio-dock').waitFor({ timeout: 15000 })
    assert.ok(app.requests.some((p) => /StudioDock-[^/]+\.js$/.test(p)), 'opening Studio must lazy-load StudioDock')
    assert.ok(!app.requests.some((p) => /StudioConfigModal[^/]*\.(js|css)$/.test(p)), 'config modal must wait for tile click')
    await page.locator('.studio-grid').getByRole('button', { name: '演示文稿', exact: true }).click()
    await page.locator('.sc-dialog[data-kind="slides"]').waitFor({ timeout: 15000 })
    assert.ok(app.requests.some((p) => /StudioConfigModal[^/]+\.js$/.test(p)), 'tile click must lazy-load StudioConfigModal')
    assert.ok(!app.requests.some((p) => /(SlideDeck|WebsitePreview|CollapsibleMindMap|OutlineEditor)[^/]*\.(js|css)$/.test(p)), 'unopened viewers must not be fetched')
    await page.keyboard.press('Escape'); await page.locator('.sc-dialog').waitFor({ state: 'hidden' })
    assert.deepEqual(app.pageErrors, [], 'cold pageerror: ' + app.pageErrors.join(' | '))
    assert.deepEqual(app.consoleErrors, [], 'cold console error: ' + app.consoleErrors.join(' | '))
    assert.deepEqual(app.failed, [], 'cold failed requests: ' + app.failed.join(' | '))
    assert.deepEqual(fixture.state.badRequests, [], 'unexpected 404 requests: ' + fixture.state.badRequests.join(' | '))
    console.log('PASS e2e_v12_cold: delta=' + delta + ' B (<2500), lazy config only after open')
  } finally { await context.close(); await browser.close(); await fixture.close() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runCold()
