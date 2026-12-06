// PDF 渲染、局部高分辨率裁剪、去白底与放上 Excalidraw 画布。
// 纯计算函数拆在 pdfImportCore.ts，方便 node --test 脱离 DOM / pdfjs 直接运行。
import { flushSync } from 'react-dom'
import { CaptureUpdateAction, convertToExcalidrawElements } from '@excalidraw/excalidraw'
import * as pdfjsLib from 'pdfjs-dist'
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { ImageSourceMeta } from '../../../shared/agent'
import { applyAuthorFilter, extractSeats, isDynamicSeats } from './filters'
import { showElements, unmaskElements, visibleArea } from './scene'
import type { Api, AuthorFilter, HiddenMap, SceneEl, SkeletonList } from './types'
import {
  PDF_CROP_MAX_BASE64_LEN,
  PDF_CROP_MAX_SIDE,
  PDF_CROP_MIN_SCALE,
  PDF_CROP_TARGET_SCALE,
  PDF_DEFAULT_WHITE_THRESHOLD,
  PDF_INSERT_GAP_Y,
  computeCropRenderScale,
  displaySizeForPdfCrop,
  formatPdfSourcePath,
  nextScaleForBase64Limit,
  normalizedRectToPagePixels,
  planVerticalStack,
  removeWhiteBackground,
  type NormalizedRect,
  type PdfCropSelection,
  type PdfCroppedImage
} from './pdfImportCore'

export * from './pdfImportCore'
export type { PDFDocumentProxy, PDFPageProxy, RenderTask }

let workerConfigured = false
function ensurePdfWorker(): void {
  if (workerConfigured) return
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
  workerConfigured = true
}

/** 载入本地 PDF File（完全离线，不发起任何网络请求）。 */
export async function loadPdfDocument(file: File): Promise<PDFDocumentProxy> {
  ensurePdfWorker()
  const bytes = new Uint8Array(await file.arrayBuffer())
  const task = pdfjsLib.getDocument({
    data: bytes,
    // 不传远程 cMapUrl / standardFontDataUrl，避免任何外网请求
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: pdfjsLib.VerbosityLevel.ERRORS
  } as Parameters<typeof pdfjsLib.getDocument>[0])
  return task.promise
}

/** 释放 PDF 文档及其底层 worker 资源（pdfjs-dist 6.x 通过 loadingTask.destroy() 销毁）。 */
export async function destroyPdfDocument(doc: PDFDocumentProxy): Promise<void> {
  await doc.loadingTask.destroy()
}

/** 判断 pdfjs 异常是否为正常取消渲染（切页或缩放时触发）。 */
export function isPdfRenderCancelled(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  return (err as { name?: unknown }).name === 'RenderingCancelledException'
}

/** 把指定 PDF 页渲染到给定 canvas，返回可取消的 RenderTask。 */
export function renderPdfPageToCanvas(
  page: PDFPageProxy,
  canvas: HTMLCanvasElement,
  scale: number,
  dpr = 1
): { task: RenderTask; cssWidth: number; cssHeight: number } {
  const outputScale = Math.max(1, dpr)
  const viewport = page.getViewport({ scale })
  const pixelWidth = Math.max(1, Math.round(viewport.width * outputScale))
  const pixelHeight = Math.max(1, Math.round(viewport.height * outputScale))
  canvas.width = pixelWidth
  canvas.height = pixelHeight
  canvas.style.width = `${viewport.width}px`
  canvas.style.height = `${viewport.height}px`
  const task = page.render({
    canvas,
    viewport,
    transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined
  })
  return { task, cssWidth: viewport.width, cssHeight: viewport.height }
}

/** 从已渲染的源 canvas 裁出一小块并按当前开关生成去白底预览。 */
export function renderWhiteRemovalPreview(
  sourceCanvas: HTMLCanvasElement,
  targetCanvas: HTMLCanvasElement,
  normRect: NormalizedRect,
  opts: { removeWhite: boolean; threshold: number; maxWidth: number; maxHeight: number }
): void {
  const sw = sourceCanvas.width
  const sh = sourceCanvas.height
  if (!(sw > 0 && sh > 0)) return
  const sx = Math.max(0, Math.min(sw - 1, Math.floor(normRect.x * sw)))
  const sy = Math.max(0, Math.min(sh - 1, Math.floor(normRect.y * sh)))
  const rx = Math.max(sx + 1, Math.min(sw, Math.ceil((normRect.x + normRect.w) * sw)))
  const ry = Math.max(sy + 1, Math.min(sh, Math.ceil((normRect.y + normRect.h) * sh)))
  const cw = rx - sx
  const ch = ry - sy
  const fit = Math.min(1, opts.maxWidth / cw, opts.maxHeight / ch)
  const dw = Math.max(1, Math.round(cw * fit))
  const dh = Math.max(1, Math.round(ch * fit))
  targetCanvas.width = dw
  targetCanvas.height = dh
  const ctx = targetCanvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return
  ctx.clearRect(0, 0, dw, dh)
  ctx.drawImage(sourceCanvas, sx, sy, cw, ch, 0, 0, dw, dh)
  if (opts.removeWhite) {
    const imgData = ctx.getImageData(0, 0, dw, dh)
    removeWhiteBackground(imgData.data, opts.threshold)
    ctx.putImageData(imgData, 0, 0)
  }
}

/** 局部高分辨率渲染单个选框并导出为 PNG data URL（自动控制最长边 <= 2400px 且 base64 <= 3MB）。 */
export async function exportPdfCrop(
  doc: PDFDocumentProxy,
  fileName: string,
  selection: PdfCropSelection,
  opts?: {
    removeWhite?: boolean
    threshold?: number
    targetScale?: number
    maxSide?: number
    maxBase64Len?: number
  }
): Promise<PdfCroppedImage> {
  const removeWhite = opts?.removeWhite ?? true
  const threshold = opts?.threshold ?? PDF_DEFAULT_WHITE_THRESHOLD
  const targetScale = opts?.targetScale ?? PDF_CROP_TARGET_SCALE
  const maxSide = opts?.maxSide ?? PDF_CROP_MAX_SIDE
  const maxBase64Len = opts?.maxBase64Len ?? PDF_CROP_MAX_BASE64_LEN

  const page = await doc.getPage(selection.page)
  const baseViewport = page.getViewport({ scale: 1 })
  const cropWidthPt = Math.max(1, selection.rect.w * baseViewport.width)
  const cropHeightPt = Math.max(1, selection.rect.h * baseViewport.height)
  const initial = computeCropRenderScale(cropWidthPt, cropHeightPt, targetScale, maxSide)
  let scale = initial.scale > 0 ? initial.scale : 1

  const canvas = document.createElement('canvas')
  let lastDataURL = ''
  let lastW = 1
  let lastH = 1

  // 最多尝试 6 档降分辨率，确保 base64 体积不超过上限
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const px = normalizedRectToPagePixels(selection.rect, baseViewport.width, baseViewport.height, scale)
    const w = Math.max(1, Math.min(maxSide, px.w))
    const h = Math.max(1, Math.min(maxSide, px.h))
    canvas.width = w
    canvas.height = h
    const viewport = page.getViewport({ scale })
    // pdfjs CanvasGraphics 先应用 transform 再应用 viewport.transform，平移 (-px.x, -px.y) 即只画选框区域
    const task = page.render({
      canvas,
      viewport,
      transform: [1, 0, 0, 1, -px.x, -px.y],
      background: '#ffffff'
    })
    await task.promise
    if (removeWhite) {
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) throw new Error('无法读取裁剪画布像素')
      const imgData = ctx.getImageData(0, 0, w, h)
      removeWhiteBackground(imgData.data, threshold)
      ctx.putImageData(imgData, 0, 0)
    }
    const dataURL = canvas.toDataURL('image/png')
    const comma = dataURL.indexOf(',')
    const base64Len = comma >= 0 ? dataURL.length - comma - 1 : dataURL.length
    lastDataURL = dataURL
    lastW = w
    lastH = h
    if (base64Len <= maxBase64Len) break
    const next = nextScaleForBase64Limit(scale, base64Len, maxBase64Len, PDF_CROP_MIN_SCALE)
    if (next === null) break
    scale = next
  }

  // 释放离屏画布占用的显存/内存
  canvas.width = 0
  canvas.height = 0

  const display = displaySizeForPdfCrop(cropWidthPt, cropHeightPt)
  return {
    id: selection.id,
    page: selection.page,
    dataURL: lastDataURL,
    naturalWidth: lastW,
    naturalHeight: lastH,
    displayWidth: display.w,
    displayHeight: display.h,
    sourcePath: formatPdfSourcePath(fileName, selection.page)
  }
}

/** 按选框顺序逐张导出 PDF 裁剪图，支持进度回调。 */
export async function exportPdfCrops(
  doc: PDFDocumentProxy,
  fileName: string,
  selections: readonly PdfCropSelection[],
  opts?: {
    removeWhite?: boolean
    threshold?: number
    onProgress?: (done: number, total: number) => void
  }
): Promise<PdfCroppedImage[]> {
  const results: PdfCroppedImage[] = []
  for (let i = 0; i < selections.length; i += 1) {
    const img = await exportPdfCrop(doc, fileName, selections[i], {
      removeWhite: opts?.removeWhite,
      threshold: opts?.threshold
    })
    results.push(img)
    opts?.onProgress?.(i + 1, selections.length)
  }
  return results
}

function makePdfId(prefix: string, index: number): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12)
  return `${prefix}_${Date.now().toString(36)}_${index}_${rand}`
}

/**
 * 将裁出的 PDF 题图按顺序竖排放入画布当前视野中央（间距 24 px），
 * 写入 `customData.flyingdraws.imageMeta` 并在插入后自动选中。
 */
export function insertPdfImagesToCanvas(
  api: Api,
  images: readonly PdfCroppedImage[],
  opts: {
    hiddenState: HiddenMap
    filter: AuthorFilter
    primaryAgent: string | null
    gap?: number
  }
): SceneEl[] {
  if (!images.length) return []
  type ImageEl = Extract<SceneEl, { type: 'image' }>
  type BinaryFileData = Parameters<Api['addFiles']>[0][number]

  const elements = unmaskElements(api.getSceneElementsIncludingDeleted(), opts.hiddenState)
  const view = visibleArea(api.getAppState())
  const placements = planVerticalStack(
    images.map((img) => ({ w: img.displayWidth, h: img.displayHeight })),
    view,
    opts.gap ?? PDF_INSERT_GAP_Y
  )

  const now = Date.now()
  const filesToAdd: BinaryFileData[] = []
  const skeletons: Record<string, unknown>[] = []
  const metaByElementId = new Map<string, ImageSourceMeta>()

  for (let i = 0; i < images.length; i += 1) {
    const item = images[i]
    const box = placements[i]
    const fileId = makePdfId('pdf_file', i) as NonNullable<ImageEl['fileId']>
    const elementId = makePdfId('pdf_img', i)
    filesToAdd.push({
      id: fileId,
      dataURL: item.dataURL as BinaryFileData['dataURL'],
      mimeType: 'image/png',
      created: now
    })
    skeletons.push({
      type: 'image',
      id: elementId,
      fileId,
      x: box.x,
      y: box.y,
      width: box.w,
      height: box.h
    })
    metaByElementId.set(elementId, {
      naturalWidth: item.naturalWidth,
      naturalHeight: item.naturalHeight,
      sourcePath: item.sourcePath
    })
  }

  api.addFiles(filesToAdd)
  const created = convertToExcalidrawElements(skeletons as unknown as SkeletonList, { regenerateIds: false })
  const added = created.map((el) => {
    const imageMeta = metaByElementId.get(el.id)
    if (!imageMeta) return el as SceneEl
    return {
      ...el,
      customData: {
        ...el.customData,
        flyingdraws: {
          imageMeta
        }
      }
    } as SceneEl
  })

  const selectedElementIds: Record<string, true> = {}
  for (const el of added) selectedElementIds[el.id] = true

  const nextAll = [...elements, ...added]
  if (opts.hiddenState.size > 0) {
    opts.hiddenState.clear()
    flushSync(() => {
      api.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER })
    })
  }
  if (opts.filter !== 'all') {
    flushSync(() => {
      api.updateScene({
        elements: nextAll,
        appState: { selectedElementIds },
        captureUpdate: CaptureUpdateAction.IMMEDIATELY
      })
    })
    applyAuthorFilter(api, opts.filter, opts.hiddenState, opts.primaryAgent, isDynamicSeats(extractSeats(nextAll)))
  } else {
    api.updateScene({
      elements: nextAll,
      appState: { selectedElementIds },
      captureUpdate: CaptureUpdateAction.IMMEDIATELY
    })
  }

  const addedIds = new Set(added.map((a) => a.id))
  const visibleAdded = api.getSceneElements().filter((el) => addedIds.has(el.id) && el.opacity > 0)
  showElements(api, visibleAdded, false)
  return added
}
