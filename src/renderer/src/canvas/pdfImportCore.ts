// PDF 截题导入纯逻辑（零 DOM / pdfjs / Excalidraw 依赖，供 node --test 直接单测）。

/** 目标裁剪渲染倍率（相对 PDF 1x viewport） */
export const PDF_CROP_TARGET_SCALE = 2
/** 单张裁剪 PNG 最长边像素上限 */
export const PDF_CROP_MAX_SIDE = 2400
/** 单张裁剪 PNG base64 编码后的字符长度上限（严格不超过 3 MB） */
export const PDF_CROP_MAX_BASE64_LEN = 3_000_000
/** 降分辨率时的最低渲染倍率 */
export const PDF_CROP_MIN_SCALE = 0.25
/** 去白底默认阈值（0..255；R、G、B 均 >= 阈值时变透明） */
export const PDF_DEFAULT_WHITE_THRESHOLD = 240
/** 去白底滑块下限 */
export const PDF_MIN_WHITE_THRESHOLD = 180
/** 去白底滑块上限 */
export const PDF_MAX_WHITE_THRESHOLD = 255
/** 放上画布时多张题图的竖排间距（px） */
export const PDF_INSERT_GAP_Y = 24
/** 同一张题目卡片内多张题图的竖排间距（px，对齐 frameInsert.frameSizeFor 默认值） */
export const PDF_CARD_MEMBER_GAP = 16
/** 视图上有效选框的最小边长（CSS px） */
export const PDF_MIN_CROP_PX = 8
/** 放上画布时的显示比例（每 PDF pt 对应的画布逻辑 px；原图仍按 PDF_CROP_TARGET_SCALE = 2 渲染） */
export const PDF_CANVAS_PX_PER_PT = 1.5
/** 放上画布时的最大初始显示宽高（逻辑 px；随 PDF_CANVAS_PX_PER_PT 同步缩放，避免 A4 题宽被 720 截断） */
export const PDF_MAX_DISPLAY_WIDTH = Math.round(720 * PDF_CANVAS_PX_PER_PT)
export const PDF_MAX_DISPLAY_HEIGHT = Math.round(960 * PDF_CANVAS_PX_PER_PT)
/** 自动切题：默认题号标记（行首【例 N】，支持中间空格、全角数字及可选难度星标） */
export const PDF_PROBLEM_MARKER_RE = /^\s*[★☆*※●•·]?\s*【\s*例\s*([0-9０-９]+)\s*】/
/** 自动切题：带方括号的题干结束标记（遇到后停止框选，不把解答框进来） */
export const PDF_PROBLEM_STOP_MARKERS = [
  '解',
  '解析',
  '解答',
  '详解',
  '分析',
  '思路',
  '思路分析',
  '点拨',
  '答案',
  '参考答案',
  '证明',
  '证',
  '评注',
  '注'
] as const
/** 自动切题：无方括号、带冒号的行首结束标记（排除「注：」「证明：」以免误截题干） */
export const PDF_PROBLEM_COLON_STOP_MARKERS = [
  '解',
  '解析',
  '解答',
  '详解',
  '分析',
  '思路',
  '思路分析',
  '答案',
  '参考答案',
  '评注'
] as const

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** 归一化到 [0, 1] 的页面矩形，独立于视图缩放倍率。 */
export interface NormalizedRect {
  x: number
  y: number
  w: number
  h: number
}

export interface PdfCropSelection {
  id: string
  /** 1-based 页码 */
  page: number
  rect: NormalizedRect
  /** 同一道题的分组 ID（跨页延续的多个选框共用） */
  groupId?: string
  /** 题目显示标题（如「例 1」） */
  label?: string
  /** 是否由自动识别生成；用户手调位置或大小后清除，导出时仅对它自动裁掉多余上下留白 */
  autoDetected?: boolean
}

export interface PdfCroppedImage {
  id: string
  page: number
  dataURL: string
  naturalWidth: number
  naturalHeight: number
  displayWidth: number
  displayHeight: number
  /** 格式：`<PDF 文件名>#page=<页码>` */
  sourcePath: string
  /** 同一道题的分组 ID（跨页题图合入同一张卡片） */
  groupId?: string
  /** 卡片标题（如「例 1」） */
  label?: string
}

export interface PdfTextSpan {
  str: string
  x: number
  /** top-down 坐标（pt），0 位于页面顶部 */
  top: number
  bottom: number
  width: number
  height: number
}

export interface PdfPageTextInput {
  page: number
  width: number
  height: number
  spans: readonly PdfTextSpan[]
}

export interface PdfTextLine {
  text: string
  minX: number
  maxX: number
  top: number
  bottom: number
  maxHeight: number
}

export interface DetectPdfProblemsResult {
  selections: PdfCropSelection[]
  problemCount: number
  hasText: boolean
}

export interface PdfCardGroup {
  groupId: string
  title: string
  images: PdfCroppedImage[]
}

export type ResizeHandle = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se'

const clamp = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value

/** 判断文件是否为 PDF（按 MIME 或扩展名）。 */
export function isPdfFile(file: { name?: string | null; type?: string | null }): boolean {
  const type = (file.type ?? '').trim().toLowerCase()
  if (type === 'application/pdf') return true
  const name = (file.name ?? '').trim()
  return /\.pdf$/i.test(name)
}

/** 生成写进 imageMeta.sourcePath 的来源标识：`<短文件名>#page=<页码>`。 */
export function formatPdfSourcePath(fileName: string, page: number): string {
  const trimmed = fileName.trim()
  const base = trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1) || 'document.pdf'
  const safePage = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1
  return `${base}#page=${safePage}`
}

/** 把可能带负宽高的矩形规范化为正宽高。 */
export function normalizeRect(rect: Rect): Rect {
  const x = rect.w < 0 ? rect.x + rect.w : rect.x
  const y = rect.h < 0 ? rect.y + rect.h : rect.y
  return { x, y, w: Math.abs(rect.w), h: Math.abs(rect.h) }
}

/** 将视图坐标矩形夹紧到 [0, maxW] × [0, maxH]，可选保证最小边长（若画幅足够大）。 */
export function clampRectToBounds(rect: Rect, maxW: number, maxH: number, minSize = 0): Rect {
  if (!(maxW > 0 && maxH > 0)) return { x: 0, y: 0, w: 0, h: 0 }
  const n = normalizeRect(rect)
  const x0 = clamp(n.x, 0, maxW)
  const y0 = clamp(n.y, 0, maxH)
  const x1 = clamp(n.x + n.w, 0, maxW)
  const y1 = clamp(n.y + n.h, 0, maxH)
  let w = x1 - x0
  let h = y1 - y0
  let x = x0
  let y = y0
  if (minSize > 0) {
    const mw = Math.min(minSize, maxW)
    const mh = Math.min(minSize, maxH)
    if (w < mw) {
      w = mw
      x = clamp(x, 0, maxW - w)
    }
    if (h < mh) {
      h = mh
      y = clamp(y, 0, maxH - h)
    }
  }
  return { x, y, w, h }
}

/** 视图 CSS 像素矩形 → 归一化 [0, 1] 页面矩形。 */
export function viewRectToNormalized(viewRect: Rect, viewWidth: number, viewHeight: number): NormalizedRect {
  if (!(viewWidth > 0 && viewHeight > 0)) return { x: 0, y: 0, w: 0, h: 0 }
  const clamped = clampRectToBounds(viewRect, viewWidth, viewHeight)
  return {
    x: clamped.x / viewWidth,
    y: clamped.y / viewHeight,
    w: clamped.w / viewWidth,
    h: clamped.h / viewHeight
  }
}

/** 归一化 [0, 1] 页面矩形 → 视图 CSS 像素矩形。 */
export function normalizedToViewRect(norm: NormalizedRect, viewWidth: number, viewHeight: number): Rect {
  if (!(viewWidth > 0 && viewHeight > 0)) return { x: 0, y: 0, w: 0, h: 0 }
  const c = clampRectToBounds(norm, 1, 1)
  return {
    x: c.x * viewWidth,
    y: c.y * viewHeight,
    w: c.w * viewWidth,
    h: c.h * viewHeight
  }
}

/**
 * 将当前视图缩放倍率（viewScale）下的选框坐标，换算为目标渲染倍率（targetScale）下的整数页面像素矩形。
 * 选框完全落在页面外或参数非法时返回宽高为 0 的矩形。
 */
export function viewRectToPagePixels(
  viewRect: Rect,
  opts: {
    viewScale: number
    targetScale: number
    pageWidthPt: number
    pageHeightPt: number
  }
): Rect {
  const { viewScale, targetScale, pageWidthPt, pageHeightPt } = opts
  if (
    !(Number.isFinite(viewScale) && viewScale > 0) ||
    !(Number.isFinite(targetScale) && targetScale > 0) ||
    !(Number.isFinite(pageWidthPt) && pageWidthPt > 0) ||
    !(Number.isFinite(pageHeightPt) && pageHeightPt > 0)
  ) {
    return { x: 0, y: 0, w: 0, h: 0 }
  }
  const viewW = pageWidthPt * viewScale
  const viewH = pageHeightPt * viewScale
  const n = normalizeRect(viewRect)
  const vx0 = clamp(n.x, 0, viewW)
  const vy0 = clamp(n.y, 0, viewH)
  const vx1 = clamp(n.x + n.w, 0, viewW)
  const vy1 = clamp(n.y + n.h, 0, viewH)
  if (vx1 <= vx0 || vy1 <= vy0) return { x: 0, y: 0, w: 0, h: 0 }

  const pageW = Math.max(1, Math.round(pageWidthPt * targetScale))
  const pageH = Math.max(1, Math.round(pageHeightPt * targetScale))
  const ratio = targetScale / viewScale
  const eps = 1e-9
  const x0 = clamp(Math.floor(vx0 * ratio + eps), 0, pageW - 1)
  const y0 = clamp(Math.floor(vy0 * ratio + eps), 0, pageH - 1)
  const x1 = clamp(Math.ceil(vx1 * ratio - eps), x0 + 1, pageW)
  const y1 = clamp(Math.ceil(vy1 * ratio - eps), y0 + 1, pageH)
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

/** 将归一化选框换算为指定渲染倍率下的整数页面像素矩形（同时返回整页像素尺寸）。 */
export function normalizedRectToPagePixels(
  norm: NormalizedRect,
  pageWidthPt: number,
  pageHeightPt: number,
  renderScale: number
): Rect & { pageW: number; pageH: number } {
  if (
    !(Number.isFinite(pageWidthPt) && pageWidthPt > 0) ||
    !(Number.isFinite(pageHeightPt) && pageHeightPt > 0) ||
    !(Number.isFinite(renderScale) && renderScale > 0)
  ) {
    return { x: 0, y: 0, w: 0, h: 0, pageW: 0, pageH: 0 }
  }
  const pageW = Math.max(1, Math.round(pageWidthPt * renderScale))
  const pageH = Math.max(1, Math.round(pageHeightPt * renderScale))
  const c = clampRectToBounds(norm, 1, 1)
  if (c.w <= 0 || c.h <= 0) return { x: 0, y: 0, w: 0, h: 0, pageW, pageH }

  const eps = 1e-9
  const x0 = clamp(Math.floor(c.x * pageW + eps), 0, pageW - 1)
  const y0 = clamp(Math.floor(c.y * pageH + eps), 0, pageH - 1)
  const x1 = clamp(Math.ceil((c.x + c.w) * pageW - eps), x0 + 1, pageW)
  const y1 = clamp(Math.ceil((c.y + c.h) * pageH - eps), y0 + 1, pageH)
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, pageW, pageH }
}

/**
 * 计算单张裁剪图的实际渲染倍率与像素尺寸：
 * 默认尽量按 targetScale（2x）渲染，且最长边不超过 maxSide（2400 px）。
 */
export function computeCropRenderScale(
  cropWidthPt: number,
  cropHeightPt: number,
  targetScale = PDF_CROP_TARGET_SCALE,
  maxSide = PDF_CROP_MAX_SIDE
): { scale: number; width: number; height: number } {
  if (
    !(Number.isFinite(cropWidthPt) && cropWidthPt > 0) ||
    !(Number.isFinite(cropHeightPt) && cropHeightPt > 0) ||
    !(Number.isFinite(targetScale) && targetScale > 0) ||
    !(Number.isFinite(maxSide) && maxSide >= 1)
  ) {
    return { scale: 0, width: 0, height: 0 }
  }
  const longPt = Math.max(cropWidthPt, cropHeightPt)
  const scale = Math.min(targetScale, maxSide / longPt)
  return {
    scale,
    width: Math.max(1, Math.min(Math.floor(maxSide), Math.round(cropWidthPt * scale))),
    height: Math.max(1, Math.min(Math.floor(maxSide), Math.round(cropHeightPt * scale)))
  }
}

/**
 * PNG base64 长度超过上限时，计算下一次降分辨率倍率；未超限或已到底线时返回 null。
 */
export function nextScaleForBase64Limit(
  currentScale: number,
  base64Length: number,
  maxBase64Length = PDF_CROP_MAX_BASE64_LEN,
  minScale = PDF_CROP_MIN_SCALE
): number | null {
  if (!(Number.isFinite(currentScale) && currentScale > 0)) return null
  if (!(Number.isFinite(base64Length) && base64Length > maxBase64Length)) return null
  if (currentScale <= minScale + 1e-4) return null
  // 按面积比缩小并留 15% 余量，单次至少降到 0.85x，避免反复微调
  const ratio = Math.sqrt((maxBase64Length * 0.85) / base64Length)
  const next = Math.max(minScale, currentScale * Math.min(0.85, ratio))
  return next < currentScale - 1e-4 ? next : null
}

/**
 * 原地去掉接近白色的背景像素（把 R、G、B 均 >= threshold 的非透明像素 alpha 设为 0）。
 * - 使用三通道最小值（r >= t && g >= t && b >= t），避免浅黄/浅蓝等彩色区域被误删。
 * - 本来就透明的像素（alpha === 0）原样保留，不改动 RGB 或 alpha。
 */
export function removeWhiteBackground(rgba: Uint8ClampedArray, threshold = PDF_DEFAULT_WHITE_THRESHOLD): Uint8ClampedArray {
  const safe = Number.isFinite(threshold) ? threshold : PDF_DEFAULT_WHITE_THRESHOLD
  const t = clamp(Math.round(safe), 0, 255)
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue
    if (rgba[i] >= t && rgba[i + 1] >= t && rgba[i + 2] >= t) {
      rgba[i + 3] = 0
    }
  }
  return rgba
}

/** 计算题图放到画布上的初始显示尺寸（按每 pt `PDF_CANVAS_PX_PER_PT` 像素换算并等比夹紧，保留高清原图像素）。 */
export function displaySizeForPdfCrop(
  cropWidthPt: number,
  cropHeightPt: number,
  maxWidth = PDF_MAX_DISPLAY_WIDTH,
  maxHeight = PDF_MAX_DISPLAY_HEIGHT,
  pxPerPt = PDF_CANVAS_PX_PER_PT
): { w: number; h: number } {
  const ratio = Number.isFinite(pxPerPt) && pxPerPt > 0 ? pxPerPt : PDF_CANVAS_PX_PER_PT
  const w0 = (Number.isFinite(cropWidthPt) && cropWidthPt > 0 ? cropWidthPt : 320) * ratio
  const h0 = (Number.isFinite(cropHeightPt) && cropHeightPt > 0 ? cropHeightPt : 180) * ratio
  const scale = Math.min(1, maxWidth / w0, maxHeight / h0)
  return {
    w: Math.max(1, Math.round(w0 * scale)),
    h: Math.max(1, Math.round(h0 * scale))
  }
}

/**
 * 计算多张题图竖排落位：整列以当前视野中央居中、各张左对齐，竖向间距默认 24 px。
 */
export function planVerticalStack(
  sizes: readonly { w: number; h: number }[],
  view: { x: number; y: number; w: number; h: number } | null,
  gap = PDF_INSERT_GAP_Y
): Rect[] {
  if (!sizes.length) return []
  const maxW = Math.max(...sizes.map((s) => Math.max(1, s.w)))
  const totalH = sizes.reduce((sum, s) => sum + Math.max(1, s.h), 0) + gap * (sizes.length - 1)
  const cx = view ? view.x + view.w / 2 : 0
  const cy = view ? view.y + view.h / 2 : 0
  const startX = Math.round(cx - maxW / 2)
  let y = Math.round(cy - totalH / 2)
  return sizes.map((s) => {
    const w = Math.max(1, Math.round(s.w))
    const h = Math.max(1, Math.round(s.h))
    const box = { x: startX, y, w, h }
    y += h + gap
    return box
  })
}

/** 拖动选框并夹紧在页面边界内，保持宽高不变。 */
export function moveRect(start: Rect, dx: number, dy: number, maxW: number, maxH: number): Rect {
  if (!(maxW > 0 && maxH > 0)) return { x: 0, y: 0, w: 0, h: 0 }
  const w = Math.min(Math.abs(start.w), maxW)
  const h = Math.min(Math.abs(start.h), maxH)
  return {
    x: clamp(start.x + dx, 0, maxW - w),
    y: clamp(start.y + dy, 0, maxH - h),
    w,
    h
  }
}

/** 拖动手柄调整选框大小，夹紧在页面边界内且不小于 minSize。 */
export function resizeRectByHandle(
  start: Rect,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  maxW: number,
  maxH: number,
  minSize = PDF_MIN_CROP_PX
): Rect {
  if (!(maxW > 0 && maxH > 0)) return { x: 0, y: 0, w: 0, h: 0 }
  const n = normalizeRect(start)
  const mw = Math.min(minSize, maxW)
  const mh = Math.min(minSize, maxH)
  let x0 = clamp(n.x, 0, maxW)
  let y0 = clamp(n.y, 0, maxH)
  let x1 = clamp(n.x + n.w, x0, maxW)
  let y1 = clamp(n.y + n.h, y0, maxH)

  if (handle.includes('w')) x0 = clamp(n.x + dx, 0, x1 - mw)
  if (handle.includes('e')) x1 = clamp(n.x + n.w + dx, x0 + mw, maxW)
  if (handle.includes('n')) y0 = clamp(n.y + dy, 0, y1 - mh)
  if (handle.includes('s')) y1 = clamp(n.y + n.h + dy, y0 + mh, maxH)

  return { x: x0, y: y0, w: Math.max(mw, x1 - x0), h: Math.max(mh, y1 - y0) }
}

/** 把全角数字（０-９）转成半角（0-9）。 */
export function toHalfWidthDigits(text: string): string {
  return text.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

/** 匹配行首例题题号标记（默认【例 N】，支持空格与全角数字）。 */
export function matchProblemStart(
  lineText: string,
  pattern: RegExp = PDF_PROBLEM_MARKER_RE
): { number: number; title: string; raw: string } | null {
  const m = pattern.exec(lineText)
  if (!m?.[1]) return null
  const num = Number.parseInt(toHalfWidthDigits(m[1]), 10)
  if (!Number.isFinite(num) || num <= 0) return null
  return { number: num, title: `例 ${num}`, raw: m[0].trim() }
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const BRACKET_STOP_RE = new RegExp(
  `^\\s*【\\s*(${PDF_PROBLEM_STOP_MARKERS.map((s) => s.split('').map(escapeRe).join('\\s*')).join('|')})\\s*】`
)
const COLON_STOP_RE = new RegExp(
  `^\\s*(?:[（(]\\s*)?(${PDF_PROBLEM_COLON_STOP_MARKERS.map((s) => s.split('').map(escapeRe).join('\\s*')).join('|')})(?:\\s*[）)])?\\s*[:：]`
)

/** 匹配题干结束标记（【解】/【解析】/【答案】/解：等），命中返回归一化标记名。 */
export function matchProblemStop(lineText: string): string | null {
  const m1 = BRACKET_STOP_RE.exec(lineText)
  if (m1?.[1]) return m1[1].replace(/\s+/g, '')
  const m2 = COLON_STOP_RE.exec(lineText)
  if (m2?.[1]) return m2[1].replace(/\s+/g, '')
  return null
}

/** 将同一页的 text spans 按 baseline 容差合并成按从上到下排序的文本行。 */
export function groupSpansIntoLines(spans: readonly PdfTextSpan[], baselineTolerance = 5): PdfTextLine[] {
  const valid = spans
    .filter((s) => s.str.trim().length > 0 && Number.isFinite(s.top) && Number.isFinite(s.bottom))
    .slice()
    .sort((a, b) => a.bottom - b.bottom || a.x - b.x)
  const buckets: { items: PdfTextSpan[]; minX: number; maxX: number; top: number; bottom: number; maxHeight: number; refBottom: number }[] = []
  for (const s of valid) {
    const last = buckets[buckets.length - 1]
    const w = Math.max(0, Number.isFinite(s.width) ? s.width : 0)
    const h = Math.max(1, Number.isFinite(s.height) ? s.height : s.bottom - s.top)
    if (last && Math.abs(s.bottom - last.refBottom) <= baselineTolerance) {
      last.items.push(s)
      last.minX = Math.min(last.minX, s.x)
      last.maxX = Math.max(last.maxX, s.x + w)
      last.top = Math.min(last.top, s.top)
      last.bottom = Math.max(last.bottom, s.bottom)
      last.maxHeight = Math.max(last.maxHeight, h)
    } else {
      buckets.push({ items: [s], minX: s.x, maxX: s.x + w, top: s.top, bottom: s.bottom, maxHeight: h, refBottom: s.bottom })
    }
  }
  return buckets
    .map((b) => {
      b.items.sort((a, c) => a.x - c.x)
      return {
        text: b.items.map((i) => i.str).join(''),
        minX: b.minX,
        maxX: b.maxX,
        top: b.top,
        bottom: b.bottom,
        maxHeight: b.maxHeight
      }
    })
    .sort((a, b) => a.top - b.top || a.minX - b.minX)
}

const PAGE_NUM_ONLY_RE = /^(?:[-—–]\s*)?[0-9０-９]+(?:\s*[-—–])?$|^第\s*[0-9０-９]+\s*页(?:\s*\/\s*共\s*[0-9０-９]+\s*页)?$/
const normalizeEdgeText = (s: string): string => s.trim().replace(/[0-9０-９]+/g, '#').replace(/\s+/g, ' ')

function isSectionHeadingLine(line: PdfTextLine, pageWidth: number, bodyFontHeight: number, bodyMinX: number): boolean {
  const trimmed = line.text.trim()
  if (!trimmed || trimmed.length > 28) return false
  if (line.maxHeight < bodyFontHeight * 1.24) return false
  const centerX = (line.minX + line.maxX) / 2
  const nearCenter = Math.abs(centerX - pageWidth / 2) <= pageWidth * 0.14
  const indented = line.minX >= bodyMinX + 40
  return nearCenter && indented
}

/**
 * 在多页 PDF 文本层中自动识别【例 N】例题区域，返回可直接放进弹窗的归一化选框。
 * - 自动过滤跨页重复页眉页脚与页码行；
 * - 遇到解答结束标记（PDF_PROBLEM_STOP_MARKERS）或居中大号章节标题时提前截止；
 * - 上一页题干未结束且下一页顶部在首个新题号/结束标记前仍有正文行时，自动生成同一题的跨页延续框；
 * - 为嵌入式图片公式（如 MathType 分式/积分/大括号）在题号上方预留适量边距，宽度按正文对称宽度外扩。
 */
export function detectPdfProblems(pages: readonly PdfPageTextInput[]): DetectPdfProblemsResult {
  const sorted = pages.slice().sort((a, b) => a.page - b.page)
  const grouped = sorted.map((p) => ({
    page: p.page,
    width: p.width,
    height: p.height,
    lines: groupSpansIntoLines(p.spans)
  }))
  const hasText = grouped.some((g) => g.lines.length > 0)
  if (!hasText) return { selections: [], problemCount: 0, hasText: false }

  // 统计跨多页重复出现在顶部 8% 或底部 8% 的页眉/页脚模板（数字归一化为 #）
  const edgePageCounts = new Map<string, number>()
  const minRepeat = grouped.length >= 3 ? 3 : Infinity
  for (const g of grouped) {
    if (!(g.height > 0)) continue
    const seen = new Set<string>()
    for (const line of g.lines) {
      if (matchProblemStart(line.text)) continue
      const isTop = line.top < g.height * 0.08
      const isBot = line.bottom > g.height * 0.92
      if (!isTop && !isBot) continue
      const key = `${isTop ? 'H' : 'F'}:${normalizeEdgeText(line.text)}`
      if (!seen.has(key)) {
        seen.add(key)
        edgePageCounts.set(key, (edgePageCounts.get(key) ?? 0) + 1)
      }
    }
  }
  const repeatedEdges = new Set<string>()
  for (const [k, c] of edgePageCounts) if (c >= minRepeat) repeatedEdges.add(k)

  // 剥离每页页眉页脚，并统计正文行中位字高与左右边界
  const heights: number[] = []
  let globalMinX = Infinity
  let globalMaxX = 0
  const cleaned = grouped.map((g) => {
    let headerBottom = 0
    let footerTop = g.height
    const bodyLines: PdfTextLine[] = []
    for (const line of g.lines) {
      const isStart = Boolean(matchProblemStart(line.text))
      const topKey = `H:${normalizeEdgeText(line.text)}`
      const botKey = `F:${normalizeEdgeText(line.text)}`
      const isHeader =
        !isStart &&
        ((line.top < g.height * 0.08 && repeatedEdges.has(topKey)) || line.bottom <= g.height * 0.048)
      const isFooter =
        !isStart &&
        ((line.bottom > g.height * 0.92 && repeatedEdges.has(botKey)) ||
          line.top >= g.height * 0.935 ||
          (line.top >= g.height * 0.89 && PAGE_NUM_ONLY_RE.test(line.text.trim())))
      if (isHeader) {
        headerBottom = Math.max(headerBottom, line.bottom)
      } else if (isFooter) {
        footerTop = Math.min(footerTop, line.top)
      } else {
        bodyLines.push(line)
        heights.push(line.maxHeight)
        if (isStart || line.minX >= 0) globalMinX = Math.min(globalMinX, Math.max(0, line.minX))
        if (line.maxX <= g.width) globalMaxX = Math.max(globalMaxX, line.maxX)
      }
    }
    const contentTop = headerBottom > 0 ? Math.min(g.height, headerBottom + 6) : g.height * 0.04
    const contentBottom = footerTop < g.height ? Math.max(contentTop + 1, footerTop - 8) : g.height * 0.95
    return { ...g, bodyLines, contentTop, contentBottom }
  })

  heights.sort((a, b) => a - b)
  const bodyFontHeight = heights.length ? heights[Math.floor(heights.length / 2)] : 12
  const refMinX = Number.isFinite(globalMinX) ? globalMinX : 48

  type PageEvent =
    | { kind: 'start'; lineIdx: number; line: PdfTextLine; number: number; title: string }
    | { kind: 'stop'; lineIdx: number; line: PdfTextLine; marker: string }
    | { kind: 'heading'; lineIdx: number; line: PdfTextLine }

  const selections: PdfCropSelection[] = []
  let problemCount = 0
  let cropSeq = 1
  let active: { groupId: string; label: string } | null = null

  const pushBox = (
    page: number,
    pageW: number,
    pageH: number,
    left: number,
    right: number,
    top: number,
    bottom: number,
    owner: { groupId: string; label: string }
  ) => {
    const x0 = clamp(left, 0, pageW)
    const x1 = clamp(right, x0, pageW)
    const y0 = clamp(top, 0, pageH)
    const y1 = clamp(bottom, y0, pageH)
    if (x1 - x0 < 8 || y1 - y0 < 8) return
    selections.push({
      id: `auto_${cropSeq++}`,
      page,
      rect: {
        x: x0 / pageW,
        y: y0 / pageH,
        w: (x1 - x0) / pageW,
        h: (y1 - y0) / pageH
      },
      groupId: owner.groupId,
      label: owner.label,
      autoDetected: true
    })
  }

  for (const g of cleaned) {
    if (!(g.width > 0 && g.height > 0)) continue
    const { bodyLines, contentTop, contentBottom } = g
    if (!bodyLines.length) {
      // 整页空白（例如封面/封底/分隔空白页），中断跨页延续
      active = null
      continue
    }

    const padX = 14
    // 为三行分段函数大括号、矩阵、积分上下限等高于中文基线的嵌入式公式预留上边距（仍受 gap * 0.35 与上方标题边界约束）
    const topMathPad = Math.min(46, g.height * 0.056)
    const startLinesMinX = bodyLines.filter((l) => matchProblemStart(l.text)).map((l) => l.minX)
    const pageMinX = startLinesMinX.length ? Math.min(...startLinesMinX) : Math.min(refMinX, ...bodyLines.map((l) => l.minX))
    const pageMaxX = Math.max(globalMaxX, g.width - pageMinX, ...bodyLines.map((l) => l.maxX))
    const boxLeft = Math.max(0, pageMinX - padX)
    const boxRight = Math.min(g.width, pageMaxX + padX)

    const events: PageEvent[] = []
    for (let i = 0; i < bodyLines.length; i++) {
      const line = bodyLines[i]
      const start = matchProblemStart(line.text)
      if (start) {
        events.push({ kind: 'start', lineIdx: i, line, number: start.number, title: start.title })
        continue
      }
      const stop = matchProblemStop(line.text)
      if (stop) {
        events.push({ kind: 'stop', lineIdx: i, line, marker: stop })
        continue
      }
      if (isSectionHeadingLine(line, g.width, bodyFontHeight, pageMinX)) {
        events.push({ kind: 'heading', lineIdx: i, line })
      }
    }

    // 预计算本页每个 start 事件的上沿（为嵌入式公式预留上边距，同时不侵入上方标题或上一题末行）
    const startTopOf = (evIdx: number): number => {
      const ev = events[evIdx]
      if (ev.lineIdx === 0) return Math.max(contentTop, ev.line.top - topMathPad)
      const prevLine = bodyLines[ev.lineIdx - 1]
      const gap = Math.max(0, ev.line.top - prevLine.bottom)
      const prevEv = evIdx > 0 ? events[evIdx - 1] : null
      const separatedByNonStart = prevEv && (prevEv.kind === 'stop' || prevEv.kind === 'heading')
      const pad = separatedByNonStart
        ? Math.min(topMathPad, Math.max(2, gap - 4))
        : Math.min(topMathPad, Math.max(4, gap * 0.35))
      return Math.max(contentTop, prevLine.bottom + 2, ev.line.top - pad)
    }

    const endBottomBefore = (nextEvIdx: number, lastLineBottom: number): number => {
      const nextEv = events[nextEvIdx]
      if (nextEv.kind === 'start') {
        const nextTop = startTopOf(nextEvIdx)
        return clamp(nextTop - 4, Math.min(lastLineBottom + 4, nextEv.line.top - 2), nextEv.line.top - 2)
      }
      return clamp(nextEv.line.top - 6, Math.min(lastLineBottom + 4, nextEv.line.top - 2), nextEv.line.top - 2)
    }

    // 处理上一页未结束题干的跨页延续
    const firstEvIdx = events.length ? 0 : -1
    const leadingEnd = firstEvIdx >= 0 ? events[0].lineIdx : bodyLines.length
    if (active && leadingEnd > 0) {
      const firstLead = bodyLines[0]
      const lastLead = bodyLines[leadingEnd - 1]
      const top = Math.max(contentTop, firstLead.top - topMathPad)
      const bottom = firstEvIdx >= 0 ? endBottomBefore(0, lastLead.bottom) : contentBottom
      pushBox(g.page, g.width, g.height, boxLeft, boxRight, top, bottom, active)
    }

    if (events.length === 0) continue

    for (let e = 0; e < events.length; e++) {
      const ev = events[e]
      if (ev.kind === 'stop' || ev.kind === 'heading') {
        active = null
        continue
      }
      problemCount += 1
      active = { groupId: `prob_${problemCount}_${ev.number}`, label: ev.title }
      const top = startTopOf(e)
      const nextEvIdx = e + 1 < events.length ? e + 1 : -1
      const lastOwnIdx = nextEvIdx >= 0 ? Math.max(ev.lineIdx, events[nextEvIdx].lineIdx - 1) : bodyLines.length - 1
      const lastOwnBottom = bodyLines[lastOwnIdx].bottom
      const bottom = nextEvIdx >= 0 ? endBottomBefore(nextEvIdx, lastOwnBottom) : contentBottom
      pushBox(g.page, g.width, g.height, boxLeft, boxRight, top, bottom, active)
    }
  }

  return { selections, problemCount, hasText: true }
}

/**
 * 找出图像上下方向有效（非空白/非透明）像素行范围，并保留 padPx 边距。
 * 用于自动识别题图导出时裁掉答题区大片纯白留白；整张全白时返回原范围。
 */
export function trimBlankVerticalBounds(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  opts?: { blankThreshold?: number; padTop?: number; padBottom?: number }
): { top: number; height: number } {
  if (!(width > 0 && height > 0) || rgba.length < width * height * 4) {
    return { top: 0, height: Math.max(0, height) }
  }
  const t = clamp(Math.round(opts?.blankThreshold ?? 248), 0, 255)
  const padTop = Math.max(0, Math.round(opts?.padTop ?? 16))
  const padBottom = Math.max(0, Math.round(opts?.padBottom ?? 16))
  const rowStride = width * 4

  const rowHasInk = (y: number): boolean => {
    const start = y * rowStride
    const end = start + rowStride
    for (let i = start; i < end; i += 4) {
      if (rgba[i + 3] === 0) continue
      if (rgba[i] < t || rgba[i + 1] < t || rgba[i + 2] < t) return true
    }
    return false
  }

  let first = -1
  for (let y = 0; y < height; y++) {
    if (rowHasInk(y)) {
      first = y
      break
    }
  }
  if (first === -1) return { top: 0, height }

  let last = first
  for (let y = height - 1; y > first; y--) {
    if (rowHasInk(y)) {
      last = y
      break
    }
  }
  const top = Math.max(0, first - padTop)
  const bottom = Math.min(height, last + 1 + padBottom)
  return { top, height: Math.max(1, bottom - top) }
}

/** 按 groupId 聚合裁剪后的题图，供「每题一张卡片」建框；无 groupId 的手动选框各占一张卡片。 */
export function groupCroppedImagesForCards(images: readonly PdfCroppedImage[]): PdfCardGroup[] {
  const groups: PdfCardGroup[] = []
  const byKey = new Map<string, PdfCardGroup>()
  let manualSeq = 1
  for (const img of images) {
    const key = img.groupId?.trim()
    if (key) {
      const existing = byKey.get(key)
      if (existing) {
        existing.images.push(img)
        continue
      }
      const group: PdfCardGroup = {
        groupId: key,
        title: img.label?.trim() || `题目 ${manualSeq++}`,
        images: [img]
      }
      byKey.set(key, group)
      groups.push(group)
    } else {
      const group: PdfCardGroup = {
        groupId: img.id,
        title: img.label?.trim() || `题目 ${manualSeq++}`,
        images: [img]
      }
      groups.push(group)
    }
  }
  return groups
}

/** 统计选框对应的题目数（跨页同题计 1 题，手动无分组选框各计 1 题）。 */
export function countProblemGroups(selections: readonly Pick<PdfCropSelection, 'id' | 'groupId'>[]): number {
  const seen = new Set<string>()
  for (const s of selections) seen.add(s.groupId?.trim() || s.id)
  return seen.size
}

/** 生成选框左上角徽章文案（如「例 1」「例 1 (2)」或「#1」）。 */
export function selectionDisplayTag(
  selections: readonly Pick<PdfCropSelection, 'id' | 'groupId' | 'label'>[],
  index: number
): string {
  const cur = selections[index]
  if (!cur) return `#${index + 1}`
  const label = cur.label?.trim()
  if (!label) return `#${index + 1}`
  if (!cur.groupId) return label
  const same = selections.filter((s) => s.groupId === cur.groupId)
  if (same.length <= 1) return label
  const part = same.findIndex((s) => s.id === cur.id) + 1
  return `${label} (${part}/${same.length})`
}

/** 把 pdf.js 打开文件时的异常转成可读的中文提示。 */
export function formatPdfLoadError(err: unknown): string {
  const rec = err && typeof err === 'object' ? (err as { name?: unknown; message?: unknown; code?: unknown }) : null
  const name = typeof rec?.name === 'string' ? rec.name : ''
  const raw = typeof rec?.message === 'string' ? rec.message.trim() : err instanceof Error ? err.message.trim() : String(err ?? '').trim()
  const lower = raw.toLowerCase()

  if (name === 'PasswordException') {
    return rec?.code === 2 ? 'PDF 密码不正确，请重试。' : '此 PDF 已加密，需要输入密码才能打开。'
  }
  if (name === 'InvalidPDFException' || lower.includes('invalid pdf structure') || lower.includes('pdf header')) {
    return '文件不是有效的 PDF，或已损坏/截断，无法打开。'
  }
  if (name === 'MissingPDFException') {
    return '找不到该 PDF 文件，可能已被移动或删除。'
  }
  if (name === 'UnexpectedResponseException') {
    return '读取 PDF 数据失败，请检查文件是否完整。'
  }
  if (
    name === 'FormatError' ||
    lower.includes('xref') ||
    lower.includes('startxref') ||
    lower.includes('corrupt') ||
    lower.includes('truncated') ||
    lower.includes('empty pdf')
  ) {
    return 'PDF 文件已损坏或内容不完整，无法解析。'
  }
  if (!raw) return '无法打开 PDF 文件，请确认文件未损坏。'
  const short = raw.length > 180 ? `${raw.slice(0, 180)}…` : raw
  return `无法打开 PDF：${short}`
}
