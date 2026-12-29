/**
 * Zero-dependency QR Code encoder (byte mode, ECC level L, versions 1–10).
 * Pure TypeScript so the mobile settings QR never calls a third-party image API.
 */

const ECC_CODEWORDS_PER_BLOCK = [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18]
const NUM_ECC_BLOCKS = [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4]
const ALIGNMENT_POSITIONS: number[][] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]
const MAX_VERSION = 10
const QUIET_ZONE = 4

export interface QrMatrix {
  version: number
  size: number
  modules: boolean[][]
}

function rawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2
    result -= (25 * numAlign - 10) * numAlign - 55
    if (version >= 7) result -= 36
  }
  return result
}

function dataCodewords(version: number): number {
  return Math.floor(rawDataModules(version) / 8) - ECC_CODEWORDS_PER_BLOCK[version] * NUM_ECC_BLOCKS[version]
}

function utf8Bytes(text: string): number[] {
  return Array.from(new TextEncoder().encode(text))
}

function pickVersion(byteCount: number): number | null {
  for (let version = 1; version <= MAX_VERSION; version++) {
    const countBits = version <= 9 ? 8 : 16
    const needed = 4 + countBits + byteCount * 8
    if (needed <= dataCodewords(version) * 8) return version
  }
  return null
}

function appendBits(bits: number[], value: number, length: number): void {
  for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
}

function buildDataCodewords(bytes: number[], version: number): number[] {
  const capacity = dataCodewords(version) * 8
  const bits: number[] = []
  appendBits(bits, 0b0100, 4)
  appendBits(bits, bytes.length, version <= 9 ? 8 : 16)
  for (const byte of bytes) appendBits(bits, byte, 8)
  appendBits(bits, 0, Math.min(4, capacity - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0
    for (let j = 0; j < 8; j++) value = (value << 1) | bits[i + j]
    data.push(value)
  }
  for (let pad = 0xec; data.length * 8 < capacity; pad ^= 0xec ^ 0x11) data.push(pad)
  return data
}

function gfMul(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z & 0xff
}

function divisorPoly(degree: number): number[] {
  const result = new Array<number>(degree).fill(0)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j], root)
      if (j + 1 < degree) result[j] ^= result[j + 1]
    }
    root = gfMul(root, 0x02)
  }
  return result
}

function remainder(data: number[], divisor: number[]): number[] {
  const result = new Array<number>(divisor.length).fill(0)
  for (const byte of data) {
    const factor = byte ^ result.shift()!
    result.push(0)
    for (let i = 0; i < divisor.length; i++) result[i] ^= gfMul(divisor[i], factor)
  }
  return result
}

function addEccAndInterleave(data: number[], version: number): number[] {
  const numBlocks = NUM_ECC_BLOCKS[version]
  const eccLen = ECC_CODEWORDS_PER_BLOCK[version]
  const rawCodewords = Math.floor(rawDataModules(version) / 8)
  const shortBlockLen = Math.floor(rawCodewords / numBlocks)
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks)
  const divisor = divisorPoly(eccLen)
  const blocks: number[][] = []
  let offset = 0
  for (let i = 0; i < numBlocks; i++) {
    const dataLen = shortBlockLen - eccLen + (i < numShortBlocks ? 0 : 1)
    const chunk = data.slice(offset, offset + dataLen)
    offset += dataLen
    const ecc = remainder(chunk, divisor)
    const block = i < numShortBlocks ? [...chunk, 0] : [...chunk]
    blocks.push([...block, ...ecc])
  }
  const result: number[] = []
  const blockLen = shortBlockLen + 1
  for (let i = 0; i < blockLen; i++) {
    for (let j = 0; j < numBlocks; j++) {
      if (i !== shortBlockLen - eccLen || j >= numShortBlocks) result.push(blocks[j][i])
    }
  }
  return result
}

function buildMatrix(codewords: number[], version: number): QrMatrix {
  const size = version * 4 + 17
  const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  const isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))

  const setFn = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    modules[y][x] = dark
    isFunction[y][x] = true
  }

  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        setFn(cx + dx, cy + dy, dist !== 2 && dist !== 4)
      }
    }
  }

  const drawAlignment = (cx: number, cy: number) => {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        setFn(cx + dx, cy + dy, dist !== 1)
      }
    }
  }

  for (let i = 0; i < size; i++) {
    setFn(6, i, i % 2 === 0)
    setFn(i, 6, i % 2 === 0)
  }
  drawFinder(3, 3)
  drawFinder(size - 4, 3)
  drawFinder(3, size - 4)
  const align = ALIGNMENT_POSITIONS[version]
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      const corner = (i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)
      if (!corner) drawAlignment(align[i], align[j])
    }
  }

  const drawFormatBits = (mask: number) => {
    const data = (0b01 << 3) | mask // ECC level L = 01
    let rem = data
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412
    const bit = (index: number) => ((bits >>> index) & 1) !== 0
    for (let i = 0; i <= 5; i++) setFn(8, i, bit(i))
    setFn(8, 7, bit(6))
    setFn(8, 8, bit(7))
    setFn(7, 8, bit(8))
    for (let i = 9; i < 15; i++) setFn(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, bit(i))
    setFn(8, size - 8, true)
  }
  drawFormatBits(0)

  if (version >= 7) {
    let rem = version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const bits = (version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFn(a, b, dark)
      setFn(b, a, dark)
    }
  }

  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!isFunction[y][x] && bitIndex < totalBits) {
          modules[y][x] = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0
          bitIndex++
        }
      }
    }
  }

  // Fixed mask pattern 0: invert modules where (x + y) is even.
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!isFunction[y][x] && (x + y) % 2 === 0) modules[y][x] = !modules[y][x]
    }
  }
  return { version, size, modules }
}

export function encodeQr(text: string): QrMatrix | null {
  if (!text) return null
  const bytes = utf8Bytes(text)
  const version = pickVersion(bytes.length)
  if (version === null) return null
  const data = buildDataCodewords(bytes, version)
  const codewords = addEccAndInterleave(data, version)
  return buildMatrix(codewords, version)
}

/** Single SVG path for all dark modules, in a coordinate space including a 4-module quiet zone. */
export function qrSvgPath(matrix: QrMatrix): { path: string; viewBoxSize: number; moduleCount: number } {
  const { size, modules } = matrix
  const chunks: string[] = []
  for (let y = 0; y < size; y++) {
    let runStart = -1
    for (let x = 0; x <= size; x++) {
      const dark = x < size && modules[y][x]
      if (dark && runStart < 0) runStart = x
      if (!dark && runStart >= 0) {
        chunks.push(`M${runStart} ${y}h${x - runStart}v1h${-(x - runStart)}z`)
        runStart = -1
      }
    }
  }
  return { path: chunks.join(''), viewBoxSize: size + QUIET_ZONE * 2, moduleCount: size }
}
