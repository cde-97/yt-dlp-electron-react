/**
 * 用纯 Node.js 内置模块生成一个 64x64 的 RGBA PNG 图标（蓝色圆角方块 + "Y"字）
 * 运行：node scripts/gen-icon.cjs
 */
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const SIZE = 256
const RADIUS = 28
// 主色 #3b82f6
const BG = { r: 59, g: 130, b: 246, a: 255 }
const FG = { r: 255, g: 255, b: 255, a: 255 }

function inRoundRect(x, y, size, r) {
  const left = r, right = size - 1 - r
  const top = r, bottom = size - 1 - r
  if (x >= left && x <= right && y >= 0 && y < size) return true
  if (y >= top && y <= bottom && x >= 0 && x < size) return true
  // 四个圆角
  const corners = [[r, r], [right, r], [r, bottom], [right, bottom]]
  return corners.some(([cx, cy]) => (x - cx) ** 2 + (y - cy) ** 2 <= r ** 2)
}

/** 判断像素是否在简化的 "Y" 字形内（针对 64px 图标） */
function inLetterY(x, y) {
  const cx = SIZE / 2, scale = SIZE / 64
  // Y 的两条上斜线和一条竖线（简化为像素范围判断）
  const lw = Math.round(5 * scale) // 笔画宽度
  const topY = Math.round(12 * scale), midY = Math.round(30 * scale), botY = Math.round(52 * scale)
  // 左斜线：从 (14,12) → (32,30)
  const leftSlope = (y - topY) - ((midY - topY) / (cx - 14 * scale)) * (x - 14 * scale)
  if (y >= topY && y <= midY && Math.abs(leftSlope) < lw * 1.8) return true
  // 右斜线：从 (50,12) → (32,30)
  const rightSlope = (y - topY) - ((midY - topY) / (cx - 50 * scale)) * (x - 50 * scale)
  if (y >= topY && y <= midY && Math.abs(rightSlope) < lw * 1.8) return true
  // 竖线：从 (32,30) → (32,52)
  if (y >= midY && y <= botY && Math.abs(x - cx) < lw) return true
  return false
}

// 生成像素数据
const pixels = []
for (let y = 0; y < SIZE; y++) {
  pixels.push(0) // PNG 行过滤器字节（None）
  for (let x = 0; x < SIZE; x++) {
    if (!inRoundRect(x, y, SIZE, RADIUS)) {
      pixels.push(0, 0, 0, 0) // 透明
    } else if (inLetterY(x, y)) {
      pixels.push(FG.r, FG.g, FG.b, FG.a)
    } else {
      pixels.push(BG.r, BG.g, BG.b, BG.a)
    }
  }
}

const rawData = Buffer.from(pixels)
const compressed = zlib.deflateSync(rawData)

// CRC32 计算
function crc32(buf) {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[i] = c
  }
  let crc = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8)
  return (crc ^ 0xFFFFFFFF) >>> 0
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length)
  const crcInput = Buffer.concat([typeBytes, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput))
  return Buffer.concat([lenBuf, typeBytes, data, crcBuf])
}

// IHDR
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8  // bit depth
ihdr[9] = 6  // RGBA
ihdr[10] = 0 // deflate
ihdr[11] = 0 // adaptive filter
ihdr[12] = 0 // no interlace

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), // PNG 签名
  makeChunk('IHDR', ihdr),
  makeChunk('IDAT', compressed),
  makeChunk('IEND', Buffer.alloc(0)),
])

const outPath = path.join(__dirname, '..', 'public', 'icon.png')
fs.writeFileSync(outPath, png)
console.log(`图标已生成：${outPath}（${png.length} bytes）`)
