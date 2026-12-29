// Node 22.18+ runs the same TypeScript modules as the browser.
import assert from 'node:assert/strict'
import test from 'node:test'
import { liveBlocks, locate, repair, scan, toBlocks, trimRange } from '../src/views/vibe/parser.ts'
import { sanitizeSvg } from '../src/views/vibe/sanitizeSvg.ts'
import { layoutMap, mergeMarks, remarkTree } from '../src/views/vibe/vibeTree.ts'

test('scan keeps finished JSONL objects and points at the unfinished tail', () => {
  const done = scan('{"t":"text","md":"升力"}\n{"t":"meta","title":"飞机"}')
  assert.equal(done.objs.length, 2)
  assert.equal(done.tail, -1)
  const partial = scan('{"t":"text","md":"升力"}\n{"t":"text","md":"还在写')
  assert.equal(partial.objs.length, 1)
  assert.ok(partial.tail > 0)
  assert.equal((partial.objs[0]).md, '升力')
})

test('repair closes a partial JSON object so the arrived text can render', () => {
  const fixed = repair('{"t":"text","md":"飞机靠升力')
  assert.equal(fixed.t, 'text')
  assert.equal(fixed.md, '飞机靠升力')
  const blocks = liveBlocks('{"t":"text","md":"先说结论"}\n{"t":"view","kind":"draw","title":"升力","svg":"<svg')
  assert.equal(blocks[0].t, 'text')
  assert.equal(blocks[1].kind, 'draw')
  assert.equal(toBlocks([{ t: 'meta', title: '忽略' }, { t: 'text', md: '留下' }]).length, 1)
})

test('locate falls back to the quote and trimRange drops surrounding space', () => {
  assert.deepEqual(locate('机翼产生升力', { start: 0, end: 2, text: '机翼' }), [0, 2])
  assert.deepEqual(locate('机翼产生升力', { start: 0, end: 2, text: '升力' }), [4, 6])
  assert.equal(locate('机翼', { start: 0, end: 1, text: '没有' }), null)
  assert.deepEqual(trimRange('  升力  ', 0, 6), [2, 4])
})

test('sanitizeSvg strips active content and rewrites ids per diagram', () => {
  const evil = [
    '<svg viewBox="0 0 10 10" id="arrow">',
    '<script>alert(1)</script>',
    '<style>@import "https://evil.test/x.css";</style>',
    '<image href="https://evil.test/a.png"/>',
    '<foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></body></foreignObject>',
    '<animate attributeName="x"/>',
    '<a href="javascript:alert(1)"><text>点我</text></a>',
    '<rect id="arrow" width="10" height="10" onclick="alert(1)" fill="url(#arrow)" href="#arrow"',
    ' style="fill:url(https://evil.test/a);stroke:var(--accent);expression(alert(1))"/>',
    '</svg>',
  ].join('')
  const a = sanitizeSvg(evil, 'v1')
  const b = sanitizeSvg('<svg id="arrow"><rect fill="url(#arrow)"/></svg>', 'v2')
  assert.match(a, /<rect/)
  assert.match(a, /id="v1-arrow"/)
  assert.match(a, /url\(#v1-arrow\)/)
  assert.match(a, /var\(--accent\)/)
  assert.doesNotMatch(a, /script|onclick|foreign|animate|javascript|https:|expression|@import|<image|<a[\s>]|<style/i)
  assert.match(b, /id="v2-arrow"/)
  assert.match(b, /url\(#v2-arrow\)/)
  assert.doesNotMatch(a, /id="arrow"/)
  assert.equal(sanitizeSvg('<svg>' + 'x'.repeat(40000) + '</svg>'), '')
  assert.equal(sanitizeSvg('<div><script>alert(1)</script></div>'), '')
})

test('sanitizeSvg drops obfuscated paint urls and rewrites local ones', () => {
  const kept = sanitizeSvg([
    '<svg><linearGradient id="g1"/><marker id="arrow"/>',
    '<path fill="url(#g1)" marker-end="url(#arrow)"',
    ' style="fill:var(--accent-soft);stroke:var(--accent);marker-end:url(#arrow)"/>',
    '</svg>',
  ].join(''), 'v9')
  assert.match(kept, /fill="url\(#v9-g1\)"/)
  assert.match(kept, /marker-end="url\(#v9-arrow\)"/)
  assert.match(kept, /fill: var\(--accent-soft\)/)
  assert.match(kept, /stroke: var\(--accent\)/)
  assert.match(kept, /marker-end: url\(#v9-arrow\)/)
  for (const raw of [
    '<svg><path fill="u\\72l(https://evil.test/x)"/></svg>',
    '<svg><path stroke="u/**/rl(https://evil.test/y)"/></svg>',
    '<svg><path clip-path="u\\72l(https://evil.test/z)"/></svg>',
    '<svg><path style="fill:u\\72l(https://evil.test/s)"/></svg>',
  ]) {
    const out = sanitizeSvg(raw, 'v1')
    assert.match(out, /<path\b/)
    assert.doesNotMatch(out, /evil\.test|\\72|\/\*|url\(/i)
  }
})

test('remark tree nests notes and leaves retell threads detached', () => {
  const qas = [
    { id: 'a', q: '飞机为什么能飞', thread: '', at: '1' },
    { id: 'b', q: '迎角呢', thread: 't1', at: '2', anchor: { qa: 'a', start: 0, end: 2, text: '飞机' } },
    { id: 'c', q: '再往下', thread: 't2', at: '3', anchor: { qa: 'b', start: 0, end: 2, text: '迎角' } },
    { id: 'r', q: '我来讲', thread: 'tr', at: '4', retell: { qa: 'a' } },
  ]
  const tree = remarkTree(qas)
  assert.equal(tree.length, 1)
  assert.equal(tree[0].thread, 't1')
  assert.equal(tree[0].children[0].thread, 't2')
  assert.equal(JSON.stringify(tree).includes('tr'), false)
  const merged = mergeMarks([{ start: 0, end: 2, text: '飞机' }], '飞机为什么能飞', 2, 5)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].text, '飞机为什么')
  assert.deepEqual(merged[0], { start: 0, end: 5, text: '飞机为什么' })
  const map = layoutMap(qas, 't1', '飞机')
  assert.ok(map.nodes.some(n => n.thread === 't1' && n.kind === 'page'))
  assert.ok(map.nodes.some(n => n.thread === 'tr'))
  const detached = layoutMap(qas.slice(3), 'tr', '复述')
  assert.ok(detached.nodes.some(n => n.thread === 'tr' && n.current))
  assert.ok(map.paths.length > 0)
  assert.ok(map.width > 240)
})
