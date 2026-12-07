import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PDF_CANVAS_PX_PER_PT,
  PDF_CROP_MAX_BASE64_LEN,
  PDF_CROP_MAX_SIDE,
  PDF_CROP_MIN_SCALE,
  PDF_CROP_TARGET_SCALE,
  PDF_INSERT_GAP_Y,
  PDF_MAX_DISPLAY_HEIGHT,
  PDF_MAX_DISPLAY_WIDTH,
  PDF_PROBLEM_STOP_MARKERS,
  clampRectToBounds,
  computeCropRenderScale,
  countProblemGroups,
  detectPdfProblems,
  displaySizeForPdfCrop,
  formatPdfLoadError,
  formatPdfSourcePath,
  groupCroppedImagesForCards,
  groupSpansIntoLines,
  isPdfFile,
  matchProblemStart,
  matchProblemStop,
  moveRect,
  nextScaleForBase64Limit,
  normalizedRectToPagePixels,
  normalizedToViewRect,
  planVerticalStack,
  removeWhiteBackground,
  resizeRectByHandle,
  selectionDisplayTag,
  toHalfWidthDigits,
  trimBlankVerticalBounds,
  viewRectToNormalized,
  viewRectToPagePixels,
  type PdfCroppedImage,
  type PdfPageTextInput,
  type PdfTextSpan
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
  assert.equal(PDF_CANVAS_PX_PER_PT, 1.5)
  assert.equal(PDF_CROP_TARGET_SCALE, 2)
  assert.equal(PDF_MAX_DISPLAY_WIDTH, 1080)
  assert.equal(PDF_MAX_DISPLAY_HEIGHT, 1440)
  assert.deepEqual(displaySizeForPdfCrop(500, 200), { w: 750, h: 300 })
  assert.deepEqual(displaySizeForPdfCrop(510, 164), { w: 765, h: 246 })
  assert.deepEqual(displaySizeForPdfCrop(595, 842), { w: 893, h: 1263 })
  assert.deepEqual(displaySizeForPdfCrop(1440, 720), { w: 1080, h: 540 })
  assert.deepEqual(displaySizeForPdfCrop(500, 200, 720, 960, 1), { w: 500, h: 200 })
})

const span = (str: string, x: number, top: number, w = 200, h = 12): PdfTextSpan => ({
  str,
  x,
  top,
  bottom: top + h,
  width: w,
  height: h
})

test('matchProblemStart 与 toHalfWidthDigits：支持空格、全角数字、星标，不误命中正文引用', () => {
  assert.equal(toHalfWidthDigits('例１０２'), '例102')
  assert.deepEqual(matchProblemStart('【例1】求极限'), { number: 1, title: '例 1', raw: '【例1】' })
  assert.deepEqual(matchProblemStart('  【 例  12 】 已知函数'), { number: 12, title: '例 12', raw: '【 例  12 】' })
  assert.deepEqual(matchProblemStart('【例１００】设总体'), { number: 100, title: '例 100', raw: '【例１００】' })
  assert.deepEqual(matchProblemStart('★【例 7】难度题'), { number: 7, title: '例 7', raw: '★【例 7】' })
  assert.equal(matchProblemStart('由【例 3】的结论可得'), null, '正文中间引用不能切成新题')
  assert.equal(matchProblemStart('【例 0】无效题号'), null)
  assert.equal(matchProblemStart('【解析】略'), null)
})

test('matchProblemStop：命中方括号与行首冒号解答标记，不误截题干中的「注：」「证明：」', () => {
  assert.ok(PDF_PROBLEM_STOP_MARKERS.includes('解'))
  assert.ok(PDF_PROBLEM_STOP_MARKERS.includes('解析'))
  assert.ok(PDF_PROBLEM_STOP_MARKERS.includes('分析'))
  assert.ok(PDF_PROBLEM_STOP_MARKERS.includes('答案'))

  assert.equal(matchProblemStop('【解】由洛必达法则'), '解')
  assert.equal(matchProblemStop('【 解 析 】先求导'), '解析')
  assert.equal(matchProblemStop('【分析】观察分母'), '分析')
  assert.equal(matchProblemStop('【参考答案】C'), '参考答案')
  assert.equal(matchProblemStop('【注】本题易错'), '注')
  assert.equal(matchProblemStop('解：令 t = x^2'), '解')
  assert.equal(matchProblemStop('（答案）：1/2'), '答案')
  assert.equal(matchProblemStop('注：其中 e 为自然底数'), null, '无括号注：不误截题干')
  assert.equal(matchProblemStop('证明：当 x>0 时不等式成立'), null, '无括号证明：不误截题干')
  assert.equal(matchProblemStop('求方程的解：x^2=1'), null)
})

test('groupSpansIntoLines：同一行拆散的【、例、1、】合并成完整行并按 x 排序', () => {
  const lines = groupSpansIntoLines([
    span('】求极限', 100, 120, 80, 12),
    span('【', 57, 120, 12, 12),
    span('1', 86, 121, 10, 11),
    span('例', 70, 120, 12, 12)
  ])
  assert.equal(lines.length, 1)
  assert.equal(lines[0].text, '【例1】求极限')
  assert.equal(lines[0].minX, 57)
  assert.equal(lines[0].maxX, 180)
})

test('detectPdfProblems：切分同页多题、去掉重复页眉页脚与页码、在【解析】处截止', () => {
  const header = () => span('冲刺 100 题', 350, 20, 180, 10)
  const footer = (n: number) => span(`冲刺-${n}`, 500, 800, 40, 10)
  const pages: PdfPageTextInput[] = [
    {
      page: 1,
      width: 595,
      height: 842,
      spans: [
        header(),
        span('【例 1】求极限。', 57, 100, 200, 12),
        span('（1）第一小题', 57, 130, 200, 12),
        span('【解析】使用洛必达法则。', 57, 220, 300, 12),
        span('计算得结果为 1/2。', 57, 250, 240, 12),
        span('【例 2】设函数连续。', 57, 420, 480, 12),
        footer(1)
      ]
    },
    {
      page: 2,
      width: 595,
      height: 842,
      spans: [header(), span('【例 3】求渐近线。', 57, 80, 300, 12), footer(2)]
    },
    {
      page: 3,
      width: 595,
      height: 842,
      spans: [header(), span('【例 4】证明存在性。', 57, 80, 300, 12), footer(3)]
    }
  ]

  const res = detectPdfProblems(pages)
  assert.equal(res.hasText, true)
  assert.equal(res.problemCount, 4)
  assert.equal(res.selections.length, 4)
  assert.deepEqual(
    res.selections.map((s) => ({ p: s.page, label: s.label, auto: s.autoDetected })),
    [
      { p: 1, label: '例 1', auto: true },
      { p: 1, label: '例 2', auto: true },
      { p: 2, label: '例 3', auto: true },
      { p: 3, label: '例 4', auto: true }
    ]
  )
  // 例 1 必须在【解析】(y=220) 之前结束，且不能包含页眉 (bottom=30)
  const ex1 = res.selections[0].rect
  assert.ok(ex1.y * 842 > 30, '例 1 不得包含页眉')
  assert.ok((ex1.y + ex1.h) * 842 <= 218, '例 1 必须在【解析】之前截止')
  // 例 2 必须在页脚 (y=800) 之前结束
  const ex2 = res.selections[1].rect
  assert.ok((ex2.y + ex2.h) * 842 <= 794, '例 2 不得包含页脚')
  // 宽度应覆盖对称正文宽度（x=57..538 外扩 14pt）
  assert.ok(ex1.x * 595 <= 45)
  assert.ok((ex1.x + ex1.w) * 595 >= 540)
})

test('detectPdfProblems：跨页题干延续归入同一题；跨页解答与居中章节标题不误延续', () => {
  const pages: PdfPageTextInput[] = [
    {
      page: 1,
      width: 595,
      height: 842,
      spans: [
        span('【例 10】已知分段函数如下：', 57, 680, 320, 12),
        span('（1）讨论连续性；', 57, 720, 200, 12)
      ]
    },
    {
      page: 2,
      width: 595,
      height: 842,
      spans: [
        // 延续例 10 的题干
        span('（2）求极值点。', 57, 72, 200, 12),
        // 例 11 后紧跟【解】，解答跨到第 3 页
        span('【例 11】求积分。', 57, 300, 200, 12),
        span('【解】换元令 u = sin x', 57, 400, 260, 12)
      ]
    },
    {
      page: 3,
      width: 595,
      height: 842,
      spans: [
        // 例 11 的解答延续：不应被归入例 11 题干
        span('因此原式等于 2。', 57, 72, 200, 12),
        span('【例 12】无解答题。', 57, 240, 220, 12)
      ]
    },
    {
      page: 4,
      width: 595,
      height: 842,
      spans: [
        // 居中大号章节标题 + 说明：不应被归入例 12 跨页延续
        span('概率统计篇', 249, 60, 96, 16),
        span('注：以下为概率专项', 57, 100, 200, 12),
        span('【例 13】随机变量。', 57, 160, 220, 12)
      ]
    },
    // 封底空白页
    { page: 5, width: 595, height: 842, spans: [] }
  ]

  const res = detectPdfProblems(pages)
  assert.equal(res.problemCount, 4)
  assert.equal(res.selections.length, 5)
  assert.equal(res.selections[0].label, '例 10')
  assert.equal(res.selections[1].label, '例 10')
  assert.equal(res.selections[1].page, 2)
  assert.equal(res.selections[0].groupId, res.selections[1].groupId, '跨页两段必须共用 groupId')
  assert.equal(selectionDisplayTag(res.selections, 0), '例 10 (1/2)')
  assert.equal(selectionDisplayTag(res.selections, 1), '例 10 (2/2)')
  assert.equal(countProblemGroups(res.selections), 4)
  assert.deepEqual(
    res.selections.slice(2).map((s) => `${s.page}:${s.label}`),
    ['2:例 11', '3:例 12', '4:例 13']
  )
})

test('detectPdfProblems：无文本层（扫描版）与无【例 N】题号时返回空列表与准确 hasText', () => {
  const scanned = detectPdfProblems([{ page: 1, width: 595, height: 842, spans: [] }])
  assert.deepEqual(scanned, { selections: [], problemCount: 0, hasText: false })

  const otherBook = detectPdfProblems([
    { page: 1, width: 595, height: 842, spans: [span('1. 计算下列积分', 57, 100, 200, 12)] }
  ])
  assert.deepEqual(otherBook, { selections: [], problemCount: 0, hasText: true })
})

test('trimBlankVerticalBounds：裁掉上下纯白/透明留白并保留边距，全白图原样返回', () => {
  const w = 4
  const h = 20
  const rgba = new Uint8ClampedArray(w * h * 4)
  // 全部填纯白不透明
  rgba.fill(255)
  // 全白图不裁成 0
  assert.deepEqual(trimBlankVerticalBounds(rgba, w, h, { padTop: 2, padBottom: 2 }), { top: 0, height: h })

  // 第 6 行放一个黑色像素，第 10 行放一个半透明深色像素，第 2 行放一个透明黑像素（应忽略）
  const setPx = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    const i = (y * w + x) * 4
    rgba[i] = r
    rgba[i + 1] = g
    rgba[i + 2] = b
    rgba[i + 3] = a
  }
  setPx(1, 2, 0, 0, 0, 0)
  setPx(2, 6, 10, 10, 10, 255)
  setPx(0, 10, 50, 50, 50, 180)

  const trimmed = trimBlankVerticalBounds(rgba, w, h, { padTop: 2, padBottom: 3 })
  // first=6 -> top=4；last=10 -> bottom=14；height=10
  assert.deepEqual(trimmed, { top: 4, height: 10 })
})

test('groupCroppedImagesForCards：跨页同题合并进一张卡片，手动选框独立成卡', () => {
  const mk = (id: string, page: number, extra?: Partial<PdfCroppedImage>): PdfCroppedImage => ({
    id,
    page,
    dataURL: 'data:image/png;base64,AA==',
    naturalWidth: 400,
    naturalHeight: 120,
    displayWidth: 200,
    displayHeight: 60,
    sourcePath: `book.pdf#page=${page}`,
    ...extra
  })
  const groups = groupCroppedImagesForCards([
    mk('a', 1, { groupId: 'p1', label: '例 1' }),
    mk('b', 2, { groupId: 'p1', label: '例 1' }),
    mk('c', 2),
    mk('d', 3, { groupId: 'p2', label: '例 2' })
  ])
  assert.equal(groups.length, 3)
  assert.equal(groups[0].title, '例 1')
  assert.deepEqual(groups[0].images.map((i) => i.id), ['a', 'b'])
  assert.equal(groups[1].title, '题目 1')
  assert.deepEqual(groups[1].images.map((i) => i.id), ['c'])
  assert.equal(groups[2].title, '例 2')
})

test('formatPdfLoadError：密码、无效/截断 PDF 与损坏错误转成可读中文', () => {
  assert.match(formatPdfLoadError({ name: 'PasswordException', code: 1 }), /已加密.*密码/)
  assert.match(formatPdfLoadError({ name: 'PasswordException', code: 2 }), /密码不正确/)
  assert.match(formatPdfLoadError({ name: 'InvalidPDFException', message: 'Invalid PDF structure.' }), /不是有效的 PDF|损坏/)
  assert.match(formatPdfLoadError(new Error('empty pdf')), /损坏|不完整/)
  assert.match(formatPdfLoadError(new Error('Bad XRef entry')), /损坏|不完整/)
  assert.match(formatPdfLoadError(new Error('custom boom')), /无法打开 PDF：custom boom/)
})
