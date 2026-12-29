// Match the backend's paragraph + [seconds-seconds] line boundaries for the estimate.
function countNodes(text: string) {
  let count = 0
  let paragraph = false
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const timed = /^\[\d+\s*-\s*\d+\]/.test(line)
    if (timed || (line && !paragraph)) count++
    paragraph = Boolean(line) && !timed
  }
  return count
}

const seconds = (clock: string) => clock.split(/[:：]/).reduce((sum, n) => sum * 60 + Number(n), 0)
const chapter = /^\[?(\d{1,3}[:：](?:[0-5]\d[:：])?[0-5]\d)\]?(?:\s+|[：:、-]\s*)(.+)$/
const cue = /^(?:\d+\n)?((?:\d+:)?\d\d:\d\d)(?:[.,]\d+)?\s*-->\s*((?:\d+:)?\d\d:\d\d)(?:[.,]\d+)?[^\n]*\n(.+)$/s

export function previewImport(input: string, course: boolean) {
  let text = input.trim().replace(/\r\n?/g, '\n')
  let estimatedEnd = false
  if (course && text) {
    // Convert only complete, recognised formats. Keep mixed or free-form text intact.
    const blocks = text.replace(/^WEBVTT[^\n]*\n\s*/, '').split(/\n\s*\n/).map((block) => block.trim().match(cue))
    const lines = text.split('\n').map((s) => s.trim()).filter(Boolean).map((s) => s.match(chapter))
    if (blocks.every((b) => b !== null)) {
      text = blocks.map(([, start, end, body]) => {
        const from = seconds(start)
        return '[' + from + '-' + Math.max(from + 1, seconds(end)) + '] ' + body.replace(/\s*\n\s*/g, ' ')
      }).join('\n')
    } else if (lines.every((line) => line !== null)) {
      const starts = lines.map((line) => seconds(line[1]))
      if (starts.every((s, i) => i === 0 || s > starts[i - 1])) {
        estimatedEnd = true
        text = lines.map(([, , body], i) => '[' + starts[i] + '-' + (starts[i + 1] ?? starts[i] + 60) + '] ' + body).join('\n')
      }
    }
  }
  return { text, count: countNodes(text), estimatedEnd }
}
