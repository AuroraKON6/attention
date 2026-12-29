import { Resvg } from '@resvg/resvg-js'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const output = new URL('../assets/', import.meta.url)
mkdirSync(output, { recursive: true })

function validPath(name, check) {
  try {
    const file = new URL(name, output)
    if (!existsSync(file)) return false
    const bytes = readFileSync(file)
    return bytes.length > 1024 && check(bytes)
  } catch {
    return false
  }
}

const validBrandIcons = () =>
  validPath('icon.png', (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) &&
  validPath('icon.icns', (b) => b.subarray(0, 4).toString('ascii') === 'icns') &&
  validPath('icon.ico', (b) => b.readUInt16LE(0) === 0 && b.readUInt16LE(2) === 1 && b.readUInt16LE(4) > 0)

const force = process.argv.includes('--force')
if (!force && validBrandIcons()) {
  console.log('Keeping existing brand icons (03-Book); pass --force to regenerate placeholders.')
  process.exit(0)
}
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
<defs>
  <linearGradient id="clay" x2=".35" y2="1">
    <stop stop-color="#f29c67"/><stop offset=".55" stop-color="#d66f49"/><stop offset="1" stop-color="#ae472d"/>
  </linearGradient>
  <linearGradient id="paper" x2="0" y2="1">
    <stop stop-color="#fffef5"/><stop offset="1" stop-color="#ffe7ba"/>
  </linearGradient>
</defs>
<rect x="63" y="70" width="898" height="898" rx="206" fill="#772f1b"/>
<rect x="63" y="54" width="898" height="898" rx="206" fill="url(#clay)"/>
<path d="M200 384 Q360 380 512 495 Q664 380 824 384 V708 Q675 705 512 805 Q349 705 200 708Z" fill="#923a26"/>
<circle cx="512" cy="324" r="90" fill="#ffda85"/>
<path d="M213 338 Q360 336 492 456 V731 Q378 638 213 636 Z" fill="url(#paper)"/>
<path d="M811 338 Q664 336 532 456 V731 Q646 638 811 636 Z" fill="url(#paper)"/>
<path d="M278 448 Q363 461 431 514 M278 533 Q363 546 431 599 M746 448 Q661 461 593 514 M746 533 Q661 546 593 599"
  fill="none" stroke="#d97851" stroke-width="28" stroke-linecap="round"/>
</svg>`
const png = width => Buffer.from(new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng())
const save = (ext, data) => writeFileSync(new URL('icon.' + ext, output), data)
save('png', png(1024))

function chunk(id, data) {
  const head = Buffer.alloc(8)
  head.write(id)
  head.writeUInt32BE(data.length + 8, 4)
  return Buffer.concat([head, data])
}
const sizes = { icp4:16, icp5:32, icp6:64, ic07:128, ic08:256, ic09:512, ic10:1024,
  ic11:32, ic12:64, ic13:256, ic14:512 }
save('icns', chunk('icns', Buffer.concat(Object.entries(sizes).map(([id,w]) => chunk(id,png(w))))))
const windows = [16,24,32,48,64,128,256]
const header = Buffer.alloc(6 + windows.length * 16)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(windows.length, 4)
let offset = header.length
const images = windows.map((w,i) => {
  const data = png(w), pos = 6 + i * 16
  header[pos] = header[pos + 1] = w % 256
  header.writeUInt16LE(1, pos + 4)
  header.writeUInt16LE(32, pos + 6)
  header.writeUInt32LE(data.length, pos + 8)
  header.writeUInt32LE(offset, pos + 12)
  offset += data.length
  return data
})
save('ico', Buffer.concat([header, ...images]))
