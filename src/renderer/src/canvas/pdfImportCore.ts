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
/** 视图上有效选框的最小边长（CSS px） */
export const PDF_MIN_CROP_PX = 8
/** 放上画布时的最大初始显示宽高（逻辑 px） */
export const PDF_MAX_DISPLAY_WIDTH = 720
export const PDF_MAX_DISPLAY_HEIGHT = 960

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

/** 计算题图放到画布上的初始显示尺寸（按 PDF 1x 点数等比夹紧，保留高清原图像素）。 */
export function displaySizeForPdfCrop(
  cropWidthPt: number,
  cropHeightPt: number,
  maxWidth = PDF_MAX_DISPLAY_WIDTH,
  maxHeight = PDF_MAX_DISPLAY_HEIGHT
): { w: number; h: number } {
  const w0 = Number.isFinite(cropWidthPt) && cropWidthPt > 0 ? cropWidthPt : 320
  const h0 = Number.isFinite(cropHeightPt) && cropHeightPt > 0 ? cropHeightPt : 180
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
