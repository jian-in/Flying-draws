import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PDF_CROP_MAX_BASE64_LEN,
  PDF_CROP_MAX_SIDE,
  PDF_CROP_MIN_SCALE,
  PDF_CROP_TARGET_SCALE,
  PDF_INSERT_GAP_Y,
  clampRectToBounds,
  computeCropRenderScale,
  displaySizeForPdfCrop,
  formatPdfSourcePath,
  isPdfFile,
  moveRect,
  nextScaleForBase64Limit,
  normalizedRectToPagePixels,
  normalizedToViewRect,
  planVerticalStack,
  removeWhiteBackground,
  resizeRectByHandle,
  viewRectToNormalized,
  viewRectToPagePixels
} from '../src/renderer/src/canvas/pdfImportCore.ts'

test('isPdfFile 与 formatPdfSourcePath：正确识别 PDF 并剥离路径前缀', () => {
  assert.equal(isPdfFile({ name: '猪狗冲刺100题.pdf', type: 'application/pdf' }), true)
  assert.equal(isPdfFile({ name: 'BOOK.PDF', type: '' }), true)
  assert.equal(isPdfFile({ name: 'no-ext', type: 'application/pdf' }), true)
  assert.equal(isPdfFile({ name: 'scene.excalidraw', type: 'application/json' }), false)
  assert.equal(isPdfFile({ name: 'photo.png', type: 'image/png' }), false)

  assert.equal(formatPdfSourcePath('猪狗冲刺100题.pdf', 8), '猪狗冲刺100题.pdf#page=8')
  assert.equal(formatPdfSourcePath('E:\\BaiduNetdiskDownload\\猪狗冲刺100题.pdf', 12.9), '猪狗冲刺100题.pdf#page=12')
  assert.equal(formatPdfSourcePath('/tmp/demo/test.pdf', 0), 'test.pdf#page=1')
  assert.equal(formatPdfSourcePath('   ', 3), 'document.pdf#page=3')
})

test('viewRectToPagePixels：含缩放倍率、反向拖框与越界夹紧', () => {
  // 页面 600×800 pt，视图按 1.5x 显示（900×1200 px），导出按 2x 渲染（1200×1600 px）
  const px = viewRectToPagePixels(
    { x: 150, y: 300, w: 450, h: 300 },
    { viewScale: 1.5, targetScale: 2, pageWidthPt: 600, pageHeightPt: 800 }
  )
  assert.deepEqual(px, { x: 200, y: 400, w: 600, h: 400 })

  // 缩小视图（0.5x，300×400 px）且从右下往左上拖（负宽高）
  const reversed = viewRectToPagePixels(
    { x: 250, y: 300, w: -100, h: -50 },
    { viewScale: 0.5, targetScale: 2, pageWidthPt: 600, pageHeightPt: 800 }
  )
  assert.deepEqual(reversed, { x: 600, y: 1000, w: 400, h: 200 })

  // 选框部分越界时夹紧到整页像素范围内
  const clamped = viewRectToPagePixels(
    { x: -30, y: 700, w: 200, h: 300 },
    { viewScale: 1, targetScale: 2, pageWidthPt: 600, pageHeightPt: 800 }
  )
  assert.deepEqual(clamped, { x: 0, y: 1400, w: 340, h: 200 })

  // 完全在页面外或参数非法返回零面积矩形
  assert.deepEqual(
    viewRectToPagePixels({ x: 700, y: 100, w: 50, h: 50 }, { viewScale: 1, targetScale: 2, pageWidthPt: 600, pageHeightPt: 800 }),
    { x: 0, y: 0, w: 0, h: 0 }
  )
  assert.deepEqual(
    viewRectToPagePixels({ x: 10, y: 10, w: 50, h: 50 }, { viewScale: 0, targetScale: 2, pageWidthPt: 600, pageHeightPt: 800 }),
    { x: 0, y: 0, w: 0, h: 0 }
  )
})

test('归一化坐标往返与 normalizedRectToPagePixels：缩放切换不漂移', () => {
  const norm = viewRectToNormalized({ x: 180, y: 240, w: 360, h: 480 }, 900, 1200)
  assert.ok(Math.abs(norm.x - 0.2) < 1e-9)
  assert.ok(Math.abs(norm.y - 0.2) < 1e-9)
  assert.ok(Math.abs(norm.w - 0.4) < 1e-9)
  assert.ok(Math.abs(norm.h - 0.4) < 1e-9)

  // 缩放到 1.8 倍视图（1620×2160）
  const view2 = normalizedToViewRect(norm, 1620, 2160)
  assert.ok(Math.abs(view2.x - 324) < 1e-9)
  assert.ok(Math.abs(view2.y - 432) < 1e-9)
  assert.ok(Math.abs(view2.w - 648) < 1e-9)
  assert.ok(Math.abs(view2.h - 864) < 1e-9)

  // 导出到 2x 页面像素（A4 595×842 → 1190×1684）
  const px = normalizedRectToPagePixels(norm, 595, 842, 2)
  assert.equal(px.pageW, 1190)
  assert.equal(px.pageH, 1684)
  assert.equal(px.x, 238)
  assert.equal(px.y, Math.floor(0.2 * 1684))
  assert.equal(px.x + px.w, Math.ceil(0.6 * 1190))
  assert.equal(px.y + px.h, Math.ceil(0.6 * 1684))
})

test('removeWhiteBackground：精确阈值边界、彩色像素保护与本来就透明的像素保持不变', () => {
  const rgba = new Uint8ClampedArray([
    240, 240, 240, 255, // 恰好等于阈值 240 -> 变透明
    255, 255, 255, 255, // 纯白 -> 变透明
    239, 255, 255, 255, // R=239 低于阈值（浅青）-> 保留不透明
    255, 255, 200, 255, // B=200 低于阈值（浅黄高亮）-> 保留不透明
    20, 20, 20, 255, // 黑字 -> 保留
    250, 250, 250, 128, // 半透明近白 -> 变透明
    120, 120, 120, 128, // 半透明灰 -> 保持原 alpha=128
    255, 255, 255, 0, // 本来就透明（白 RGB）-> 保持透明且 RGB 不变
    10, 20, 30, 0 // 本来就透明（深 RGB）-> 保持透明且 RGB 不变
  ])

  removeWhiteBackground(rgba, 240)

  assert.equal(rgba[3], 0, '恰好等于阈值应透明')
  assert.equal(rgba[7], 0, '纯白应透明')
  assert.equal(rgba[11], 255, '任一通道低于阈值应保留')
  assert.equal(rgba[15], 255, '浅黄高亮应保留')
  assert.equal(rgba[19], 255, '黑字应保留')
  assert.equal(rgba[23], 0, '半透明近白应透明')
  assert.equal(rgba[27], 128, '半透明灰应维持原 alpha')
  assert.deepEqual([...rgba.slice(28, 32)], [255, 255, 255, 0], '原透明白像素原样保留')
  assert.deepEqual([...rgba.slice(32, 36)], [10, 20, 30, 0], '原透明深色像素原样保留')

  // 极端阈值：255 只去纯白，254 不去
  const edge255 = new Uint8ClampedArray([254, 255, 255, 255, 255, 255, 255, 255])
  removeWhiteBackground(edge255, 255)
  assert.equal(edge255[3], 255)
  assert.equal(edge255[7], 0)

  // 极端阈值：0 去掉所有非透明像素，原本 alpha=0 仍为 0
  const edge0 = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 0])
  removeWhiteBackground(edge0, 0)
  assert.equal(edge0[3], 0)
  assert.equal(edge0[7], 0)
})

test('computeCropRenderScale：默认 2x 渲染，最长边严格不超过 2400 px', () => {
  // 普通题目 500×200 pt -> 2x = 1000×400 px
  const normal = computeCropRenderScale(500, 200)
  assert.equal(normal.scale, PDF_CROP_TARGET_SCALE)
  assert.deepEqual({ w: normal.width, h: normal.height }, { w: 1000, h: 400 })

  // 恰好 1200×600 pt -> 2x = 2400×1200 px
  const exact = computeCropRenderScale(1200, 600)
  assert.equal(exact.scale, 2)
  assert.equal(exact.width, PDF_CROP_MAX_SIDE)
  assert.equal(exact.height, 1200)

  // 超宽图 2000×1000 pt -> 压到 2400×1200 px（scale = 1.2）
  const wide = computeCropRenderScale(2000, 1000)
  assert.ok(Math.abs(wide.scale - 1.2) < 1e-9)
  assert.equal(wide.width, PDF_CROP_MAX_SIDE)
  assert.equal(wide.height, 1200)

  // 超高图 800×3200 pt -> 压到 600×2400 px（scale = 0.75）
  const tall = computeCropRenderScale(800, 3200)
  assert.ok(Math.abs(tall.scale - 0.75) < 1e-9)
  assert.equal(tall.width, 600)
  assert.equal(tall.height, PDF_CROP_MAX_SIDE)

  // 非法输入返回 0
  assert.deepEqual(computeCropRenderScale(0, 100), { scale: 0, width: 0, height: 0 })
})

test('nextScaleForBase64Limit：未超 3MB 不降档，超限按面积比降档且不低于下限', () => {
  assert.equal(nextScaleForBase64Limit(2, PDF_CROP_MAX_BASE64_LEN), null)
  assert.equal(nextScaleForBase64Limit(2, 1_500_000), null)
  assert.equal(nextScaleForBase64Limit(PDF_CROP_MIN_SCALE, 5_000_000), null)

  // 略超 3MB：最多保留 0.85x
  const slight = nextScaleForBase64Limit(2, PDF_CROP_MAX_BASE64_LEN + 50_000)
  assert.ok(slight !== null)
  assert.ok(slight <= 2 * 0.85 + 1e-9 && slight >= PDF_CROP_MIN_SCALE)

  // 严重超限（12MB）：显著降档
  const heavy = nextScaleForBase64Limit(2, 12_000_000)
  assert.ok(heavy !== null)
  assert.ok(heavy < slight!)
  assert.ok(heavy >= PDF_CROP_MIN_SCALE)

  // 极端超限：夹紧到 PDF_CROP_MIN_SCALE
  const floor = nextScaleForBase64Limit(0.4, 50_000_000)
  assert.equal(floor, PDF_CROP_MIN_SCALE)
})

test('moveRect / resizeRectByHandle / clampRectToBounds：拖动与缩放不越界、不小于最小尺寸', () => {
  assert.deepEqual(moveRect({ x: 100, y: 100, w: 200, h: 150 }, 500, -200, 500, 400), {
    x: 300,
    y: 0,
    w: 200,
    h: 150
  })

  // 向右下拉 nw 手柄超过右下角时保留最小尺寸 12
  const shrunk = resizeRectByHandle({ x: 100, y: 100, w: 100, h: 80 }, 'nw', 300, 300, 500, 400, 12)
  assert.deepEqual(shrunk, { x: 188, y: 168, w: 12, h: 12 })

  // 向右下拉 se 手柄越界时夹紧到页面右下角
  const grown = resizeRectByHandle({ x: 300, y: 250, w: 100, h: 80 }, 'se', 500, 500, 500, 400, 12)
  assert.deepEqual(grown, { x: 300, y: 250, w: 200, h: 150 })

  // clampRectToBounds 保证 minSize
  assert.deepEqual(clampRectToBounds({ x: 495, y: 395, w: 2, h: 2 }, 500, 400, 10), {
    x: 490,
    y: 390,
    w: 10,
    h: 10
  })
})

test('planVerticalStack 与 displaySizeForPdfCrop：竖排 24px 间距、视野居中且左对齐', () => {
  const placed = planVerticalStack(
    [
      { w: 400, h: 120 },
      { w: 300, h: 180 }
    ],
    { x: 100, y: 200, w: 1000, h: 800 }
  )
  // 视野中心 (600, 600)，最大宽 400 -> x=400；总高 120+24+180=324 -> startY=438
  assert.deepEqual(placed, [
    { x: 400, y: 438, w: 400, h: 120 },
    { x: 400, y: 438 + 120 + PDF_INSERT_GAP_Y, w: 300, h: 180 }
  ])

  assert.deepEqual(planVerticalStack([], { x: 0, y: 0, w: 800, h: 600 }), [])
  assert.deepEqual(displaySizeForPdfCrop(500, 200), { w: 500, h: 200 })
  assert.deepEqual(displaySizeForPdfCrop(1440, 720), { w: 720, h: 360 })
})
