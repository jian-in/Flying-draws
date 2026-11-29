import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_PRICE, preparePlaceImage, resolveValidateHome, spent } from '../scripts/validate-real.mjs'

const tempDirs: string[] = []
function makeTempDir(prefix = 'fd-validate-real-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('spent() returns zeros when sessions directory does not exist', () => {
  const home = makeTempDir()
  assert.deepEqual(spent(home), { cost: 0, calls: 0, hitRate: 0 })
})

test('spent() parses CRLF JSONL, skips non-dir files, corrupt trailing lines, and non-finite/negative records', () => {
  const home = makeTempDir()
  const sessions = join(home, 'agent', 'sessions')
  mkdirSync(sessions, { recursive: true })
  // Non-directory file directly under sessions/ (must be ignored without ENOTDIR)
  writeFileSync(join(sessions, 'stray-file.txt'), 'not a dir', 'utf8')

  const agentDir = join(sessions, 'fuxi')
  mkdirSync(agentDir, { recursive: true })
  // Non-directory file inside sessions/<agent>/ (must be ignored without ENOTDIR)
  writeFileSync(join(agentDir, 'index.json'), '{}', 'utf8')

  const sess1 = join(agentDir, 'sess-1')
  mkdirSync(sess1, { recursive: true })
  const lines = [
    JSON.stringify({ input: 1_000_000, output: 500_000, cacheRead: 400_000 }),
    '   ',
    JSON.stringify({ input: 200_000, output: 100_000 }), // missing cacheRead -> defaults to 0
    JSON.stringify({ input: 'bad', output: 100 }), // invalid input -> skipped
    JSON.stringify({ input: -10, output: 100 }), // negative -> skipped
    JSON.stringify({ input: 100, output: 50, cacheRead: -1 }), // negative cacheRead -> skipped
    'null', // non-object -> skipped
    '[1, 2, 3]', // array -> skipped
    '{"input": 500, "output":' // partial/corrupt trailing line -> skipped cleanly
  ].join('\r\n') + '\r\n'
  writeFileSync(join(sess1, 'cache-log.jsonl'), lines, 'utf8')

  const res = spent(home, DEFAULT_PRICE)
  assert.equal(res.calls, 2)
  // Call 1: 400k*0.04 + 600k*2 + 500k*8 = 0.016 + 1.2 + 4.0 = 5.216
  // Call 2: 0*0.04 + 200k*2 + 100k*8 = 0.4 + 0.8 = 1.2
  // Total = 6.416
  assert.ok(Math.abs(res.cost - 6.416) < 1e-9, `expected cost 6.416, got ${res.cost}`)
  // hitRate = 400_000 / 1_200_000 = 1/3
  assert.ok(Math.abs(res.hitRate - 400_000 / 1_200_000) < 1e-9, `expected hitRate 1/3, got ${res.hitRate}`)
  assert.ok(Number.isFinite(res.cost) && Number.isFinite(res.hitRate))
})

test('preparePlaceImage() detects MIME and parses dimensions for PNG, JPEG, GIF89a, WebP (VP8/VP8L/VP8X), and SVG', () => {
  const dir = makeTempDir('fd-place-img-')

  // 1. PNG (640 x 480)
  const png = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
  png.write('IHDR', 12, 'ascii')
  png.writeUInt32BE(640, 16)
  png.writeUInt32BE(480, 20)
  const pngPath = join(dir, 'sample.png')
  writeFileSync(pngPath, png)
  const resPng = preparePlaceImage(pngPath)
  assert.equal(resPng.mimeType, 'image/png')
  assert.equal(resPng.w, 640)
  assert.equal(resPng.h, 480)
  assert.ok(resPng.dataURL.startsWith('data:image/png;base64,'))

  // 2. JPEG (SOF0: 800 x 600) even with wrong extension .bin
  const jpg = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 dummy len=4
    0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0, len=11, precision=8
    0x02, 0x58, // height = 600
    0x03, 0x20, // width = 800
    0x03, 0x01, 0x11, 0x00
  ])
  const jpgPath = join(dir, 'photo.jpg')
  writeFileSync(jpgPath, jpg)
  const resJpg = preparePlaceImage(jpgPath)
  assert.equal(resJpg.mimeType, 'image/jpeg')
  assert.equal(resJpg.w, 800)
  assert.equal(resJpg.h, 600)
  assert.ok(resJpg.dataURL.startsWith('data:image/jpeg;base64,'))

  // 3. GIF89a (320 x 240)
  const gif = Buffer.alloc(10)
  gif.write('GIF89a', 0, 'ascii')
  gif.writeUInt16LE(320, 6)
  gif.writeUInt16LE(240, 8)
  const gifPath = join(dir, 'anim.gif')
  writeFileSync(gifPath, gif)
  const resGif = preparePlaceImage(gifPath)
  assert.equal(resGif.mimeType, 'image/gif')
  assert.equal(resGif.w, 320)
  assert.equal(resGif.h, 240)
  assert.ok(resGif.dataURL.startsWith('data:image/gif;base64,'))

  // 4. WebP VP8 (lossy 512 x 384)
  const webp = Buffer.alloc(30)
  webp.write('RIFF', 0, 'ascii')
  webp.write('WEBP', 8, 'ascii')
  webp.write('VP8 ', 12, 'ascii')
  webp[23] = 0x9d; webp[24] = 0x01; webp[25] = 0x2a
  webp.writeUInt16LE(512, 26)
  webp.writeUInt16LE(384, 28)
  const webpPath = join(dir, 'img.webp')
  writeFileSync(webpPath, webp)
  const resWebp = preparePlaceImage(webpPath)
  assert.equal(resWebp.mimeType, 'image/webp')
  assert.equal(resWebp.w, 512)
  assert.equal(resWebp.h, 384)
  assert.ok(resWebp.dataURL.startsWith('data:image/webp;base64,'))

  // 5. WebP VP8X (extended 1280 x 720)
  const webpx = Buffer.alloc(30)
  webpx.write('RIFF', 0, 'ascii')
  webpx.write('WEBP', 8, 'ascii')
  webpx.write('VP8X', 12, 'ascii')
  // w - 1 = 1279 = 0x0004FF -> FF 04 00
  webpx[24] = 0xff; webpx[25] = 0x04; webpx[26] = 0x00
  // h - 1 = 719 = 0x0002CF -> CF 02 00
  webpx[27] = 0xcf; webpx[28] = 0x02; webpx[29] = 0x00
  const webpxPath = join(dir, 'ext.webp')
  writeFileSync(webpxPath, webpx)
  const resWebpx = preparePlaceImage(webpxPath)
  assert.equal(resWebpx.mimeType, 'image/webp')
  assert.equal(resWebpx.w, 1280)
  assert.equal(resWebpx.h, 720)

  // 6. SVG (width/height and viewBox)
  const svg1 = join(dir, 'vec1.svg')
  writeFileSync(svg1, '<svg xmlns="http://www.w3.org/2000/svg" width="250px" height="125"><rect width="250" height="125"/></svg>', 'utf8')
  const resSvg1 = preparePlaceImage(svg1)
  assert.equal(resSvg1.mimeType, 'image/svg+xml')
  assert.equal(resSvg1.w, 250)
  assert.equal(resSvg1.h, 125)

  const svg2 = join(dir, 'vec2.svg')
  writeFileSync(svg2, '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 768"></svg>', 'utf8')
  const resSvg2 = preparePlaceImage(svg2)
  assert.equal(resSvg2.mimeType, 'image/svg+xml')
  assert.equal(resSvg2.w, 1024)
  assert.equal(resSvg2.h, 768)

  // 7. Invalid, directory, or missing file throws clear error
  const bad = join(dir, 'bad.bin')
  writeFileSync(bad, Buffer.from([1, 2, 3, 4]))
  assert.throws(() => preparePlaceImage(bad), /不支持的图片格式/)
  assert.throws(() => preparePlaceImage(dir), /不是文件/)
  assert.throws(() => preparePlaceImage(join(dir, 'nope.png')), /找不到图片文件/)
})

test('spent() rejects non-number token fields (null, boolean, empty string) without inflating calls', () => {
  const home = makeTempDir('fd-spent-types-')
  const sess = join(home, 'agent', 'sessions', 'fuxi', 's1')
  mkdirSync(sess, { recursive: true })
  const lines = [
    JSON.stringify({ input: 1_000_000, output: 500_000, cacheRead: 200_000 }),
    JSON.stringify({ input: null, output: 5 }),
    JSON.stringify({ input: true, output: false }),
    JSON.stringify({ input: '', output: '' }),
    JSON.stringify({ input: 100, output: 50, cacheRead: '10' }),
    JSON.stringify({ input: 100, output: 50, cacheRead: true })
  ].join('\n') + '\n'
  writeFileSync(join(sess, 'cache-log.jsonl'), lines, 'utf8')
  const res = spent(home, DEFAULT_PRICE)
  assert.equal(res.calls, 1)
  // 200k*0.04 + 800k*2 + 500k*8 = 0.008 + 1.6 + 4.0 = 5.608
  assert.ok(Math.abs(res.cost - 5.608) < 1e-9, `expected cost 5.608, got ${res.cost}`)
  assert.ok(Math.abs(res.hitRate - 0.2) < 1e-9, `expected hitRate 0.2, got ${res.hitRate}`)
})

test('resolveValidateHome() trims --home / env and rejects whitespace-only explicit --home', () => {
  assert.throws(() => resolveValidateHome('   '), /--home 不能为空/)
  assert.throws(() => resolveValidateHome('', 'out/ignored'), /--home 不能为空/)

  const fallbackFromBlankEnv = resolveValidateHome(undefined, '   ')
  assert.equal(fallbackFromBlankEnv.endsWith(join('out', 'validate-home')), true)

  const trimmedExplicit = resolveValidateHome('  out/validate-custom  ')
  assert.equal(trimmedExplicit.endsWith(join('out', 'validate-custom')), true)
})
