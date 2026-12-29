// SVG -> every app-icon asset the installers need. Pure Node (sharp ships prebuilt libvips+librsvg),
// so it runs identically on Linux, Windows and macOS. Outputs are meant to be COMMITTED.
//
//   build/brand/logo.svg -> build/icon.png (1024), build/icon.ico, build/icon.icns, build/icons/<N>x<N>.png
//
// Tray icons are NOT generated here: resources/tray/*.png are the hand-checked exports of
// build/brand/tray*.svg (16 px grid, strokes on whole pixels), see resources/tray/README.md.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = fileURLToPath(new URL('..', import.meta.url))
const p = (rel) => `${root}${rel}`

/** Render an SVG at an exact pixel size: rasterize at the density that maps its intrinsic width to `size`. */
async function renderPng(svg, size) {
  const { width = size } = await sharp(svg).metadata() // intrinsic width at 72 dpi
  const density = Math.min(2400, Math.max(1, (72 * size) / width))
  return sharp(svg, { density })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toBuffer()
}

/** ICO: sizes < 256 as classic 32-bit BMP (max compatibility: NSIS, old shells), 256 as PNG. */
async function makeIco(svg, sizes) {
  const images = []
  for (const size of sizes) {
    if (size >= 256) {
      images.push({ size, data: await renderPng(svg, size) })
      continue
    }
    const { data: rgba } = await sharp(await renderPng(svg, size)).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const maskRow = Math.ceil(size / 32) * 4
    const dib = Buffer.alloc(40 + size * size * 4 + maskRow * size)
    dib.writeUInt32LE(40, 0) // BITMAPINFOHEADER
    dib.writeInt32LE(size, 4)
    dib.writeInt32LE(size * 2, 8) // XOR + AND mask
    dib.writeUInt16LE(1, 12)
    dib.writeUInt16LE(32, 14)
    dib.writeUInt32LE(size * size * 4 + maskRow * size, 20)
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const src = ((size - 1 - y) * size + x) * 4 // bottom-up
        const dst = 40 + (y * size + x) * 4
        dib[dst] = rgba[src + 2] // B
        dib[dst + 1] = rgba[src + 1] // G
        dib[dst + 2] = rgba[src] // R
        dib[dst + 3] = rgba[src + 3] // A
      }
    }
    images.push({ size, data: dib }) // AND mask stays all-zero: alpha channel is used
  }
  const header = Buffer.alloc(6 + 16 * images.length)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  let offset = header.length
  images.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i
    header[e] = size >= 256 ? 0 : size
    header[e + 1] = size >= 256 ? 0 : size
    header.writeUInt16LE(1, e + 4)
    header.writeUInt16LE(32, e + 6)
    header.writeUInt32LE(data.length, e + 8)
    header.writeUInt32LE(offset, e + 12)
    offset += data.length
  })
  return Buffer.concat([header, ...images.map((i) => i.data)])
}

/** ICNS with PNG payloads (the layout `iconutil` produces for a full .iconset). */
async function makeIcns(svg) {
  const entries = [
    ['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024],
    ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512]
  ]
  const chunks = []
  for (const [type, size] of entries) {
    const png = await renderPng(svg, size)
    const head = Buffer.alloc(8)
    head.write(type, 0, 'ascii')
    head.writeUInt32BE(png.length + 8, 4)
    chunks.push(head, png)
  }
  const body = Buffer.concat(chunks)
  const head = Buffer.alloc(8)
  head.write('icns', 0, 'ascii')
  head.writeUInt32BE(body.length + 8, 4)
  return Buffer.concat([head, body])
}

const appSvg = await readFile(p('build/brand/logo.svg'))
await mkdir(p('build/icons'), { recursive: true })

const written = []
const out = async (rel, buf) => {
  await writeFile(p(rel), buf)
  written.push(`${rel} (${buf.length} B)`)
}

await out('build/icon.png', await renderPng(appSvg, 1024))
for (const s of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) await out(`build/icons/${s}x${s}.png`, await renderPng(appSvg, s))
await out('build/icon.ico', await makeIco(appSvg, [16, 24, 32, 48, 64, 128, 256]))
await out('build/icon.icns', await makeIcns(appSvg))

console.log(written.join('\n'))
