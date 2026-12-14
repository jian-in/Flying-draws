// PDF 渲染、离线资源配置、密码/损坏处理、自动切题扫描、局部高分辨率裁剪、去白底与放上画布（支持每题一张卡片）。
// 纯计算函数拆在 pdfImportCore.ts，方便 node --test 脱离 DOM / pdfjs 直接运行。
import { flushSync } from 'react-dom'
import { CaptureUpdateAction, convertToExcalidrawElements } from '@excalidraw/excalidraw'
import * as pdfjsLib from 'pdfjs-dist'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { ImageSourceMeta } from '../../../shared/agent'
import { applyAuthorFilter, extractSeats, isDynamicSeats, masking } from './filters'
import { FRAME_PAD, FRAMES_PER_ROW, frameSizeFor, makeFrameElement, planNewFrames, uniqueFrameTitle } from './frameInsert'
import { placementArea, showElements, unmaskElements } from './scene'
import type { Api, AuthorFilter, HiddenMap, SceneEl, SkeletonList } from './types'
import {
  PDF_CARD_MEMBER_GAP,
  PDF_CROP_MAX_BASE64_LEN,
  PDF_CROP_MAX_SIDE,
  PDF_CROP_MIN_SCALE,
  PDF_CROP_TARGET_SCALE,
  PDF_DEFAULT_WHITE_THRESHOLD,
  PDF_INSERT_GAP_Y,
  computeCropRenderScale,
  detectPdfProblems,
  displaySizeForPdfCrop,
  formatPdfLoadError,
  formatPdfSourcePath,
  groupCroppedImagesForCards,
  nextScaleForBase64Limit,
  normalizedRectToPagePixels,
  planVerticalStack,
  removeWhiteBackground,
  trimBlankVerticalBounds,
  type DetectPdfProblemsResult,
  type NormalizedRect,
  type PdfCropSelection,
  type PdfCroppedImage,
  type PdfPageTextInput,
  type PdfTextSpan
} from './pdfImportCore'

export * from './pdfImportCore'
export type { PDFDocumentProxy, PDFPageProxy, RenderTask }

export type PdfPasswordReason = 'need' | 'incorrect'

export interface PdfPasswordHandler {
  (reason: PdfPasswordReason, submit: (password: string) => void, cancel: () => void): void
}

export interface OpenedPdfTask {
  promise: Promise<PDFDocumentProxy>
  cancel: () => Promise<void>
}

const PDF_LOAD_CANCELLED = 'PdfLoadCancelled'

let workerConfigured = false
function ensurePdfWorker(): void {
  if (workerConfigured) return
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
  workerConfigured = true
}

/** 构造随 renderer 离线打包的 pdf.js 辅助资源目录 URL（开发 http 与打包 file:// 均适用，零外网请求）。 */
export function resolvePdfjsAssetUrls(baseHref = window.location.href): {
  cMapUrl: string
  standardFontDataUrl: string
  wasmUrl: string
  iccUrl: string
} {
  return {
    cMapUrl: new URL('./pdfjs/cmaps/', baseHref).href,
    standardFontDataUrl: new URL('./pdfjs/standard_fonts/', baseHref).href,
    wasmUrl: new URL('./pdfjs/wasm/', baseHref).href,
    iccUrl: new URL('./pdfjs/iccs/', baseHref).href
  }
}

/** 判断异常是否为主动取消打开 PDF（例如在密码框点取消或关闭弹窗）。 */
export function isPdfLoadCancelled(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  return (err as { name?: unknown }).name === PDF_LOAD_CANCELLED
}

function makeCancelledError(): Error {
  const err = new Error('已取消打开 PDF')
  err.name = PDF_LOAD_CANCELLED
  return err
}

/** 打开本地 PDF File（离线 CMap/标准字体/wasm/ICC，支持加密密码回调与取消）。 */
export function openPdfDocument(file: File, opts?: { onPassword?: PdfPasswordHandler }): OpenedPdfTask {
  ensurePdfWorker()
  let cancelled = false
  let activeTask: PDFDocumentLoadingTask | null = null

  const cancel = async (): Promise<void> => {
    cancelled = true
    if (activeTask) {
      const t = activeTask
      activeTask = null
      await t.destroy().catch(() => undefined)
    }
  }

  const promise = (async (): Promise<PDFDocumentProxy> => {
    const buffer = await file.arrayBuffer()
    if (cancelled) throw makeCancelledError()
    const bytes = new Uint8Array(buffer)
    if (bytes.byteLength === 0) {
      throw new Error('empty pdf')
    }
    const assets = resolvePdfjsAssetUrls()
    const task = pdfjsLib.getDocument({
      data: bytes,
      cMapUrl: assets.cMapUrl,
      cMapPacked: true,
      standardFontDataUrl: assets.standardFontDataUrl,
      wasmUrl: assets.wasmUrl,
      iccUrl: assets.iccUrl,
      useSystemFonts: true,
      isEvalSupported: false,
      verbosity: pdfjsLib.VerbosityLevel.ERRORS
    } as Parameters<typeof pdfjsLib.getDocument>[0])
    activeTask = task

    if (opts?.onPassword) {
      const handler = opts.onPassword
      task.onPassword = (updatePassword: (password: string) => void, reason: number) => {
        if (cancelled) {
          void cancel()
          return
        }
        const kind: PdfPasswordReason =
          reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD ? 'incorrect' : 'need'
        handler(
          kind,
          (password: string) => {
            if (!cancelled) updatePassword(password)
          },
          () => {
            void cancel()
          }
        )
      }
    }

    try {
      const doc = await task.promise
      if (cancelled) {
        await doc.loadingTask.destroy().catch(() => undefined)
        throw makeCancelledError()
      }
      return doc
    } catch (err) {
      if (cancelled) throw makeCancelledError()
      throw err
    }
  })()

  return { promise, cancel }
}

/** 载入本地 PDF File（简化封装，不带交互式密码回调）。 */
export async function loadPdfDocument(file: File): Promise<PDFDocumentProxy> {
  return openPdfDocument(file).promise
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

/** 扫描整份 PDF 文本层，自动识别【例 N】题干区域（支持进度回调与取消）。 */
export async function scanPdfProblems(
  doc: PDFDocumentProxy,
  opts?: {
    onProgress?: (done: number, total: number) => void
    shouldCancel?: () => boolean
  }
): Promise<DetectPdfProblemsResult | null> {
  const total = doc.numPages
  const pages: PdfPageTextInput[] = []
  for (let p = 1; p <= total; p += 1) {
    if (opts?.shouldCancel?.()) return null
    const page = await doc.getPage(p)
    if (opts?.shouldCancel?.()) return null
    const viewport = page.getViewport({ scale: 1 })
    const content = await page.getTextContent()
    const spans: PdfTextSpan[] = []
    for (const raw of content.items) {
      if (!('str' in raw) || typeof raw.str !== 'string' || !raw.str.length) continue
      const tx = pdfjsLib.Util.transform(viewport.transform, raw.transform)
      const h = Math.max(1, Math.abs(raw.height) || Math.hypot(tx[2], tx[3]) || 10)
      const baselineY = tx[5]
      const x = tx[4]
      const w = Math.max(0, Number.isFinite(raw.width) ? raw.width : 0)
      spans.push({
        str: raw.str,
        x,
        top: baselineY - h,
        bottom: baselineY,
        width: w,
        height: h
      })
    }
    pages.push({ page: p, width: viewport.width, height: viewport.height, spans })
    opts?.onProgress?.(p, total)
  }
  return detectPdfProblems(pages)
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

/** 局部高分辨率渲染单个选框并导出为 PNG data URL（最长边 <= 2400px，base64 <= 3MB；自动识别框会紧缩上下纯白留白）。 */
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
  const trimVertical = Boolean(selection.autoDetected)

  const page = await doc.getPage(selection.page)
  const baseViewport = page.getViewport({ scale: 1 })
  const cropWidthPt = Math.max(1, selection.rect.w * baseViewport.width)
  const cropHeightPt = Math.max(1, selection.rect.h * baseViewport.height)
  const initial = computeCropRenderScale(cropWidthPt, cropHeightPt, targetScale, maxSide)
  let scale = initial.scale > 0 ? initial.scale : 1

  const canvas = document.createElement('canvas')
  const trimCanvas = trimVertical ? document.createElement('canvas') : null
  let lastDataURL = ''
  let lastW = 1
  let lastH = 1
  let effectiveHeightPt = cropHeightPt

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

    let outCanvas = canvas
    let outH = h
    let imgData: ImageData | null = null
    if (removeWhite || trimVertical) {
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) throw new Error('无法读取裁剪画布像素')
      imgData = ctx.getImageData(0, 0, w, h)
      if (removeWhite) {
        removeWhiteBackground(imgData.data, threshold)
        ctx.putImageData(imgData, 0, 0)
      }
      if (trimVertical && trimCanvas) {
        const bounds = trimBlankVerticalBounds(imgData.data, w, h, {
          blankThreshold: removeWhite ? Math.min(threshold, 248) : 248,
          padTop: Math.round(8 * scale),
          padBottom: Math.round(10 * scale)
        })
        if (bounds.height < h) {
          trimCanvas.width = w
          trimCanvas.height = bounds.height
          const tctx = trimCanvas.getContext('2d')
          if (tctx) {
            tctx.clearRect(0, 0, w, bounds.height)
            tctx.drawImage(canvas, 0, bounds.top, w, bounds.height, 0, 0, w, bounds.height)
            outCanvas = trimCanvas
            outH = bounds.height
          }
        }
      }
    }

    const dataURL = outCanvas.toDataURL('image/png')
    const comma = dataURL.indexOf(',')
    const base64Len = comma >= 0 ? dataURL.length - comma - 1 : dataURL.length
    lastDataURL = dataURL
    lastW = w
    lastH = outH
    effectiveHeightPt = cropHeightPt * (outH / h)
    if (base64Len <= maxBase64Len) break
    const next = nextScaleForBase64Limit(scale, base64Len, maxBase64Len, PDF_CROP_MIN_SCALE)
    if (next === null) break
    scale = next
  }

  canvas.width = 0
  canvas.height = 0
  if (trimCanvas) {
    trimCanvas.width = 0
    trimCanvas.height = 0
  }

  const display = displaySizeForPdfCrop(cropWidthPt, effectiveHeightPt)
  return {
    id: selection.id,
    page: selection.page,
    dataURL: lastDataURL,
    naturalWidth: lastW,
    naturalHeight: lastH,
    displayWidth: display.w,
    displayHeight: display.h,
    sourcePath: formatPdfSourcePath(fileName, selection.page),
    ...(selection.groupId ? { groupId: selection.groupId } : {}),
    ...(selection.label ? { label: selection.label } : {})
  }
}

/** 按选框顺序逐张导出 PDF 裁剪图，支持进度回调与取消。 */
export async function exportPdfCrops(
  doc: PDFDocumentProxy,
  fileName: string,
  selections: readonly PdfCropSelection[],
  opts?: {
    removeWhite?: boolean
    threshold?: number
    onProgress?: (done: number, total: number) => void
    shouldCancel?: () => boolean
  }
): Promise<PdfCroppedImage[]> {
  const results: PdfCroppedImage[] = []
  for (let i = 0; i < selections.length; i += 1) {
    if (opts?.shouldCancel?.()) throw makeCancelledError()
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
 * 将裁出的 PDF 题图放入画布，写入 `customData.flyingdraws.imageMeta`：
 * - `asFrames` 为 false（默认）：按顺序竖排在当前视野中央（间距 24 px），插入后选中全部图片。
 * - `asFrames` 为 true：每道题建一张 Excalidraw frame 卡片（跨页同题合并进同一张，成员竖排间距 16 px），
 *   按 `planNewFrames`（每行最多 4 张，接在已有最后一张卡片后）摆放，卡片位于成员之前，插入后选中新卡片并滚到第一张。
 */
export function insertPdfImagesToCanvas(
  api: Api,
  images: readonly PdfCroppedImage[],
  opts: {
    hiddenState: HiddenMap
    filter: AuthorFilter
    primaryAgent: string | null
    gap?: number
    asFrames?: boolean
  }
): SceneEl[] {
  if (!images.length) return []
  type ImageEl = Extract<SceneEl, { type: 'image' }>
  type BinaryFileData = Parameters<Api['addFiles']>[0][number]

  const elements = unmaskElements(api.getSceneElementsIncludingDeleted(), opts.hiddenState)
  const now = Date.now()
  const filesToAdd: BinaryFileData[] = []
  const added: SceneEl[] = []
  const selectedIds: string[] = []
  let focusFirstFrameId: string | null = null

  if (opts.asFrames) {
    const groups = groupCroppedImagesForCards(images)
    const sizes = groups.map((g) =>
      frameSizeFor(
        g.images.map((img) => ({ w: img.displayWidth, h: img.displayHeight })),
        PDF_CARD_MEMBER_GAP
      )
    )
    const boxes = planNewFrames(elements, sizes, FRAMES_PER_ROW)
    const knownForTitles: SceneEl[] = [...elements]
    let imgSeq = 0

    for (let gi = 0; gi < groups.length; gi += 1) {
      const group = groups[gi]
      const box = boxes[gi]
      const frameId = makePdfId('pdf_frame', gi)
      const title = uniqueFrameTitle(knownForTitles, group.title)
      const frameEl = makeFrameElement(frameId, title, box)
      knownForTitles.push(frameEl)
      if (!focusFirstFrameId) focusFirstFrameId = frameEl.id
      selectedIds.push(frameEl.id)

      const memberSkeletons: Record<string, unknown>[] = []
      const metaById = new Map<string, ImageSourceMeta>()
      let cursorY = box.y + FRAME_PAD
      for (const item of group.images) {
        const fileId = makePdfId('pdf_file', imgSeq) as NonNullable<ImageEl['fileId']>
        const elementId = makePdfId('pdf_img', imgSeq)
        imgSeq += 1
        filesToAdd.push({
          id: fileId,
          dataURL: item.dataURL as BinaryFileData['dataURL'],
          mimeType: 'image/png',
          created: now
        })
        memberSkeletons.push({
          type: 'image',
          id: elementId,
          fileId,
          x: box.x + FRAME_PAD,
          y: cursorY,
          width: item.displayWidth,
          height: item.displayHeight
        })
        metaById.set(elementId, {
          naturalWidth: item.naturalWidth,
          naturalHeight: item.naturalHeight,
          sourcePath: item.sourcePath
        })
        cursorY += item.displayHeight + PDF_CARD_MEMBER_GAP
      }

      const createdMembers = convertToExcalidrawElements(memberSkeletons as unknown as SkeletonList, { regenerateIds: false })
      const members = createdMembers.map((el) => {
        const imageMeta = metaById.get(el.id)
        return {
          ...el,
          frameId,
          ...(imageMeta
            ? {
                customData: {
                  ...el.customData,
                  flyingdraws: { imageMeta }
                }
              }
            : {})
        } as SceneEl
      })

      // 卡片放在它的题图前面（层级在下）
      added.push(frameEl, ...members)
    }
    api.addFiles(filesToAdd)
  } else {
    const view = placementArea(api.getAppState())
    const placements = planVerticalStack(
      images.map((img) => ({ w: img.displayWidth, h: img.displayHeight })),
      view,
      opts.gap ?? PDF_INSERT_GAP_Y
    )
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
    for (const el of created) {
      const imageMeta = metaByElementId.get(el.id)
      const nextEl = (
        imageMeta
          ? {
              ...el,
              customData: {
                ...el.customData,
                flyingdraws: { imageMeta }
              }
            }
          : el
      ) as SceneEl
      added.push(nextEl)
      selectedIds.push(nextEl.id)
    }
  }

  const selectedElementIds: Record<string, true> = {}
  for (const id of selectedIds) selectedElementIds[id] = true

  const nextAll = [...elements, ...added]
  if (opts.hiddenState.size > 0) {
    opts.hiddenState.clear()
    flushSync(() => {
      api.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER })
    })
  }
  if (masking(opts.filter, opts.hiddenState)) {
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

  if (focusFirstFrameId) {
    const firstFrame = api.getSceneElements().filter((el) => el.id === focusFirstFrameId && el.opacity > 0)
    showElements(api, firstFrame, false)
  } else {
    const addedIds = new Set(added.map((a) => a.id))
    const visibleAdded = api.getSceneElements().filter((el) => addedIds.has(el.id) && el.opacity > 0)
    showElements(api, visibleAdded, false)
  }
  return added
}

export { formatPdfLoadError }
