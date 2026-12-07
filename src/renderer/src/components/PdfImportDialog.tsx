// PDF 截题导入弹窗：左栏懒渲染缩略图、右栏可缩放页图与多选框（支持跨页、拖动、改大小、删除）、底栏去白底预览。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  PDF_DEFAULT_WHITE_THRESHOLD,
  PDF_MAX_WHITE_THRESHOLD,
  PDF_MIN_CROP_PX,
  PDF_MIN_WHITE_THRESHOLD,
  countProblemGroups,
  destroyPdfDocument,
  exportPdfCrops,
  formatPdfLoadError,
  isPdfLoadCancelled,
  isPdfRenderCancelled,
  moveRect,
  normalizeRect,
  normalizedToViewRect,
  openPdfDocument,
  renderPdfPageToCanvas,
  renderWhiteRemovalPreview,
  resizeRectByHandle,
  scanPdfProblems,
  selectionDisplayTag,
  viewRectToNormalized,
  type NormalizedRect,
  type PDFDocumentProxy,
  type PdfCropSelection,
  type PdfCroppedImage,
  type PdfPasswordReason,
  type Rect,
  type ResizeHandle
} from '../canvas/pdfImport'
import './PdfImportDialog.css'

const THUMB_WIDTH = 118
const THUMB_CACHE_LIMIT = 48
const MIN_ZOOM = 0.5
const MAX_ZOOM = 3
const ZOOM_STEP = 0.25
const STAGE_PAD_X = 48
const DEFAULT_SAMPLE_RECT: NormalizedRect = { x: 0.12, y: 0.18, w: 0.42, h: 0.14 }
const RESIZE_HANDLES: readonly ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

type DragState =
  | { kind: 'create'; pointerId: number; originX: number; originY: number; rect: Rect }
  | { kind: 'move'; pointerId: number; id: string; originX: number; originY: number; start: Rect }
  | { kind: 'resize'; pointerId: number; id: string; handle: ResizeHandle; originX: number; originY: number; start: Rect }

type PasswordPromptState = {
  reason: PdfPasswordReason
  submit: (password: string) => void
  cancel: () => void
}

type DetectNotice = {
  tone: 'ok' | 'warn'
  text: string
}

export function PdfImportDialog(props: {
  file: File
  onImport: (images: PdfCroppedImage[], opts: { asFrames: boolean }) => void
  onClose: () => void
}) {
  const { file, onImport, onClose } = props
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [defaultAspect, setDefaultAspect] = useState(595 / 842)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [passwordPrompt, setPasswordPrompt] = useState<PasswordPromptState | null>(null)
  const [passwordValue, setPasswordValue] = useState('')
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [passwordSubmitting, setPasswordSubmitting] = useState(false)
  const [currentPage, setCurrentPage] = useState(1)
  const [pageInput, setPageInput] = useState('1')
  const [zoomFactor, setZoomFactor] = useState(1)
  const [stageWidth, setStageWidth] = useState(760)
  const [pageSize, setPageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [pageRenderSeq, setPageRenderSeq] = useState(0)
  const [pageBusy, setPageBusy] = useState(false)

  const [selections, setSelections] = useState<PdfCropSelection[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [draftRect, setDraftRect] = useState<Rect | null>(null)
  const [asFrames, setAsFrames] = useState(false)
  const [scanning, setScanning] = useState<{ done: number; total: number } | null>(null)
  const [detectNotice, setDetectNotice] = useState<DetectNotice | null>(null)

  const [removeWhite, setRemoveWhite] = useState(true)
  const [threshold, setThreshold] = useState(PDF_DEFAULT_WHITE_THRESHOLD)
  const [exporting, setExporting] = useState<{ done: number; total: number } | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [thumbs, setThumbs] = useState<Record<number, string>>({})

  const dialogRef = useRef<HTMLDivElement | null>(null)
  const passwordInputRef = useRef<HTMLInputElement | null>(null)
  const thumbsRootRef = useRef<HTMLDivElement | null>(null)
  const thumbBtnRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const stageRef = useRef<HTMLDivElement | null>(null)
  const pageCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const scanCancelRef = useRef(false)
  const exportCancelRef = useRef(false)
  const nextIdRef = useRef(1)
  const visiblePagesRef = useRef<Set<number>>(new Set())
  const thumbCacheOrderRef = useRef<number[]>([])
  const thumbRenderedRef = useRef<Set<number>>(new Set())
  const thumbInFlightRef = useRef<Set<number>>(new Set())

  // 弹窗打开时聚焦，让键盘快捷键（Esc / 翻页 / Delete）立即可用
  useEffect(() => {
    dialogRef.current?.focus()
  }, [])

  // 密码提示弹出或输错重试时自动聚焦密码框
  useEffect(() => {
    if (!passwordPrompt) return
    const input = passwordInputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [passwordPrompt])

  // 载入 PDF 文档；支持加密密码交互、损坏文件提示；切文件或卸载时销毁释放 worker 资源
  useEffect(() => {
    let alive = true
    let loaded: PDFDocumentProxy | null = null
    scanCancelRef.current = true
    exportCancelRef.current = true
    setDoc(null)
    setPageCount(0)
    setLoadError(null)
    setPasswordPrompt(null)
    setPasswordValue('')
    setPasswordError(null)
    setPasswordSubmitting(false)
    setExportError(null)
    setScanning(null)
    setDetectNotice(null)
    setAsFrames(false)
    setCurrentPage(1)
    setPageInput('1')
    setZoomFactor(1)
    setSelections([])
    setActiveId(null)
    setThumbs({})
    setPageSize({ w: 0, h: 0 })
    visiblePagesRef.current.clear()
    thumbCacheOrderRef.current = []
    thumbRenderedRef.current.clear()
    thumbInFlightRef.current.clear()

    const opened = openPdfDocument(file, {
      onPassword: (reason, submit, cancel) => {
        if (!alive) {
          cancel()
          return
        }
        setPasswordSubmitting(false)
        setPasswordError(reason === 'incorrect' ? '密码不正确，请重新输入。' : null)
        setPasswordPrompt({ reason, submit, cancel })
      }
    })

    void opened.promise
      .then(async (pdf) => {
        if (!alive) {
          await destroyPdfDocument(pdf)
          return
        }
        loaded = pdf
        setPasswordPrompt(null)
        setPasswordSubmitting(false)
        setPasswordError(null)
        if (pdf.numPages >= 1) {
          const first = await pdf.getPage(1)
          const vp = first.getViewport({ scale: 1 })
          if (alive && vp.width > 0 && vp.height > 0) setDefaultAspect(vp.width / vp.height)
        }
        if (!alive) return
        setDoc(pdf)
        setPageCount(pdf.numPages)
      })
      .catch((err) => {
        if (!alive || isPdfLoadCancelled(err)) return
        setPasswordPrompt(null)
        setPasswordSubmitting(false)
        setLoadError(formatPdfLoadError(err))
      })

    return () => {
      alive = false
      scanCancelRef.current = true
      exportCancelRef.current = true
      void opened.cancel()
      if (loaded) void destroyPdfDocument(loaded).catch(() => undefined)
    }
  }, [file])

  // 监听右栏容器宽度，用于「适应宽度」
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = () => {
      const next = Math.max(240, el.clientWidth - STAGE_PAD_X)
      setStageWidth((prev) => (Math.abs(prev - next) >= 2 ? next : prev))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Ctrl/Cmd + 滚轮缩放（显式 passive: false，避免浏览器缩放整个页面或打印警告）
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      setZoomFactor((prev) => {
        const next = Math.round((prev + (e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP)) * 100) / 100
        return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next))
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // 左侧缩略图：IntersectionObserver 懒渲染 + 串行队列 + LRU 上限（保障上百页流畅）
  useEffect(() => {
    const root = thumbsRootRef.current
    if (!doc || !root || pageCount <= 0) return
    let cancelled = false
    let pumping = false
    const offscreen = document.createElement('canvas')

    const pump = async () => {
      if (pumping || cancelled) return
      pumping = true
      try {
        while (!cancelled) {
          // 只渲染当前仍停留在可视区附近、且尚未渲染的页
          let target: number | null = null
          for (const p of visiblePagesRef.current) {
            if (!thumbRenderedRef.current.has(p) && !thumbInFlightRef.current.has(p)) {
              target = p
              break
            }
          }
          if (target === null) break
          thumbInFlightRef.current.add(target)
          try {
            const page = await doc.getPage(target)
            if (cancelled || !visiblePagesRef.current.has(target)) continue
            const base = page.getViewport({ scale: 1 })
            const scale = THUMB_WIDTH / Math.max(1, base.width)
            const { task } = renderPdfPageToCanvas(page, offscreen, scale, 1)
            await task.promise
            if (cancelled) break
            const url = offscreen.toDataURL('image/jpeg', 0.72)
            thumbRenderedRef.current.add(target)
            const order = thumbCacheOrderRef.current
            order.push(target)
            const evicted: number[] = []
            while (order.length > THUMB_CACHE_LIMIT) {
              const old = order.shift()
              if (old !== undefined && !visiblePagesRef.current.has(old)) {
                thumbRenderedRef.current.delete(old)
                evicted.push(old)
              } else if (old !== undefined) {
                order.push(old)
                break
              }
            }
            const renderedPage = target
            setThumbs((prev) => {
              const next = { ...prev, [renderedPage]: url }
              for (const e of evicted) delete next[e]
              return next
            })
          } catch (err) {
            if (!isPdfRenderCancelled(err)) {
              // 单页缩略图失败不阻断其余页
            }
          } finally {
            thumbInFlightRef.current.delete(target)
          }
        }
      } finally {
        pumping = false
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const p = Number((entry.target as HTMLElement).dataset.page)
          if (!Number.isInteger(p) || p < 1) continue
          if (entry.isIntersecting) visiblePagesRef.current.add(p)
          else visiblePagesRef.current.delete(p)
        }
        void pump()
      },
      { root, rootMargin: '240px 0px' }
    )

    for (const btn of thumbBtnRefs.current.values()) observer.observe(btn)

    return () => {
      cancelled = true
      observer.disconnect()
      offscreen.width = 0
      offscreen.height = 0
    }
  }, [doc, pageCount])

  // 切页时同步输入框并把对应缩略图滚入视野
  useEffect(() => {
    setPageInput(String(currentPage))
    const btn = thumbBtnRefs.current.get(currentPage)
    btn?.scrollIntoView({ block: 'nearest' })
  }, [currentPage])

  // 渲染当前页大图（适应宽度 × zoomFactor，切页或缩放取消旧任务）
  useEffect(() => {
    const canvas = pageCanvasRef.current
    if (!doc || !canvas || currentPage < 1 || currentPage > pageCount) return
    let cancelled = false
    let activeTask: { cancel: () => void } | null = null
    setPageBusy(true)

    void doc
      .getPage(currentPage)
      .then(async (page) => {
        if (cancelled) return
        const base = page.getViewport({ scale: 1 })
        const fitScale = stageWidth / Math.max(1, base.width)
        const scale = Math.max(0.2, fitScale * zoomFactor)
        const dpr = Math.min(2, window.devicePixelRatio || 1)
        const { task, cssWidth, cssHeight } = renderPdfPageToCanvas(page, canvas, scale, dpr)
        activeTask = task
        setPageSize({ w: cssWidth, h: cssHeight })
        await task.promise
        if (!cancelled) {
          setPageBusy(false)
          setPageRenderSeq((n) => n + 1)
        }
      })
      .catch((err) => {
        if (cancelled || isPdfRenderCancelled(err)) return
        setPageBusy(false)
        setLoadError(`渲染第 ${currentPage} 页失败：${err instanceof Error ? err.message : String(err)}`)
      })

    return () => {
      cancelled = true
      activeTask?.cancel()
    }
  }, [doc, pageCount, currentPage, stageWidth, zoomFactor])

  const pageCounts = useMemo(() => {
    const map = new Map<number, number>()
    for (const s of selections) map.set(s.page, (map.get(s.page) ?? 0) + 1)
    return map
  }, [selections])

  const pageSelections = useMemo(
    () =>
      selections
        .map((sel, idx) => ({ sel, index: idx + 1, tag: selectionDisplayTag(selections, idx) }))
        .filter((item) => item.sel.page === currentPage),
    [selections, currentPage]
  )

  const problemCount = useMemo(() => countProblemGroups(selections), [selections])

  const previewTarget = useMemo(() => {
    const active = pageSelections.find((item) => item.sel.id === activeId)
    return active ?? pageSelections[pageSelections.length - 1] ?? null
  }, [pageSelections, activeId])

  // 更新底栏「去白底」小预览
  useEffect(() => {
    const src = pageCanvasRef.current
    const dst = previewCanvasRef.current
    if (!src || !dst || pageRenderSeq === 0 || !(src.width > 0 && src.height > 0)) return
    const rect = previewTarget ? previewTarget.sel.rect : DEFAULT_SAMPLE_RECT
    renderWhiteRemovalPreview(src, dst, rect, {
      removeWhite,
      threshold,
      maxWidth: 248,
      maxHeight: 92
    })
  }, [pageRenderSeq, previewTarget, removeWhite, threshold])

  const jumpToPage = useCallback(
    (target: number) => {
      if (pageCount <= 0) return
      const clamped = Math.max(1, Math.min(pageCount, Math.floor(target)))
      setCurrentPage(clamped)
      setDraftRect(null)
      dragRef.current = null
      stageRef.current?.scrollTo({ top: 0 })
    },
    [pageCount]
  )

  const adjustZoom = useCallback((next: number) => {
    const rounded = Math.round(next * 100) / 100
    setZoomFactor(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, rounded)))
  }, [])

  const deleteSelection = useCallback((id: string) => {
    setSelections((prev) => prev.filter((s) => s.id !== id))
    setActiveId((prev) => (prev === id ? null : prev))
  }, [])

  const overlayPoint = (e: React.PointerEvent): { x: number; y: number } => {
    const rect = overlayRef.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    return {
      x: Math.max(0, Math.min(pageSize.w, e.clientX - rect.left)),
      y: Math.max(0, Math.min(pageSize.h, e.clientY - rect.top))
    }
  }

  const capturePointer = (pointerId: number) => {
    try {
      overlayRef.current?.setPointerCapture(pointerId)
    } catch {
      // 忽略合成事件等不支持 pointer capture 的情况
    }
  }

  const startCreate = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || exporting || !(pageSize.w > 0 && pageSize.h > 0)) return
    if (e.target !== overlayRef.current) return
    e.preventDefault()
    const pt = overlayPoint(e)
    const rect: Rect = { x: pt.x, y: pt.y, w: 0, h: 0 }
    dragRef.current = { kind: 'create', pointerId: e.pointerId, originX: pt.x, originY: pt.y, rect }
    setActiveId(null)
    setDraftRect(rect)
    capturePointer(e.pointerId)
  }

  const startMove = (e: React.PointerEvent, sel: PdfCropSelection) => {
    if (e.button !== 0 || exporting) return
    e.preventDefault()
    e.stopPropagation()
    const pt = overlayPoint(e)
    const start = normalizedToViewRect(sel.rect, pageSize.w, pageSize.h)
    dragRef.current = { kind: 'move', pointerId: e.pointerId, id: sel.id, originX: pt.x, originY: pt.y, start }
    setActiveId(sel.id)
    capturePointer(e.pointerId)
  }

  const startResize = (e: React.PointerEvent, sel: PdfCropSelection, handle: ResizeHandle) => {
    if (e.button !== 0 || exporting) return
    e.preventDefault()
    e.stopPropagation()
    const pt = overlayPoint(e)
    const start = normalizedToViewRect(sel.rect, pageSize.w, pageSize.h)
    dragRef.current = { kind: 'resize', pointerId: e.pointerId, id: sel.id, handle, originX: pt.x, originY: pt.y, start }
    setActiveId(sel.id)
    capturePointer(e.pointerId)
  }

  const onOverlayPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    const pt = overlayPoint(e)
    if (drag.kind === 'create') {
      const next = normalizeRect({ x: drag.originX, y: drag.originY, w: pt.x - drag.originX, h: pt.y - drag.originY })
      drag.rect = next
      setDraftRect(next)
      return
    }
    const dx = pt.x - drag.originX
    const dy = pt.y - drag.originY
    const nextView =
      drag.kind === 'move'
        ? moveRect(drag.start, dx, dy, pageSize.w, pageSize.h)
        : resizeRectByHandle(drag.start, drag.handle, dx, dy, pageSize.w, pageSize.h, PDF_MIN_CROP_PX)
    const nextNorm = viewRectToNormalized(nextView, pageSize.w, pageSize.h)
    // 用户手动微调位置或大小后清除 autoDetected，保留精确选区范围与题目标题
    setSelections((prev) =>
      prev.map((item) => (item.id === drag.id ? { ...item, rect: nextNorm, autoDetected: false } : item))
    )
  }

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    dragRef.current = null
    if (overlayRef.current?.hasPointerCapture(e.pointerId)) {
      overlayRef.current.releasePointerCapture(e.pointerId)
    }
    if (drag.kind === 'create') {
      const finalRect = drag.rect
      setDraftRect(null)
      if (finalRect.w >= PDF_MIN_CROP_PX && finalRect.h >= PDF_MIN_CROP_PX) {
        const id = `crop_${nextIdRef.current++}`
        const norm = viewRectToNormalized(finalRect, pageSize.w, pageSize.h)
        setSelections((prev) => [...prev, { id, page: currentPage, rect: norm }])
        setActiveId(id)
      }
    }
  }

  const requestClose = useCallback(() => {
    if (exporting) return
    if (passwordPrompt) passwordPrompt.cancel()
    scanCancelRef.current = true
    onClose()
  }, [exporting, passwordPrompt, onClose])

  const submitPassword = () => {
    if (!passwordPrompt || passwordSubmitting) return
    if (!passwordValue) {
      setPasswordError('请输入密码。')
      passwordInputRef.current?.focus()
      return
    }
    setPasswordError(null)
    setPasswordSubmitting(true)
    passwordPrompt.submit(passwordValue)
  }

  const handleAutoDetect = async () => {
    if (!doc || scanning || exporting) return
    scanCancelRef.current = false
    setDetectNotice(null)
    setExportError(null)
    setScanning({ done: 0, total: pageCount })
    try {
      const result = await scanPdfProblems(doc, {
        onProgress: (done, total) => setScanning({ done, total }),
        shouldCancel: () => scanCancelRef.current
      })
      if (!result || scanCancelRef.current) return
      if (result.selections.length === 0) {
        setDetectNotice({
          tone: 'warn',
          text: result.hasText
            ? '没找到【例 N】这样的题号，请手动框选。'
            : '没找到【例 N】这样的题号，请手动框选（未检测到文本层，可能是扫描版 PDF）。'
        })
        return
      }
      setSelections(result.selections)
      setActiveId(result.selections[0].id)
      setAsFrames(true)
      jumpToPage(result.selections[0].page)
      const boxPart = result.selections.length !== result.problemCount ? `（共 ${result.selections.length} 个选框，含跨页）` : ''
      setDetectNotice({
        tone: 'ok',
        text: `已识别 ${result.problemCount} 道例题${boxPart}，可拖动、调大小或删除不需要的框。`
      })
    } catch (err) {
      setDetectNotice({
        tone: 'warn',
        text: `自动识别失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      setScanning(null)
    }
  }

  const handleConfirm = async () => {
    if (!doc || !selections.length || exporting || scanning) return
    exportCancelRef.current = false
    setExportError(null)
    setExporting({ done: 0, total: selections.length })
    try {
      const images = await exportPdfCrops(doc, file.name, selections, {
        removeWhite,
        threshold,
        onProgress: (done, total) => setExporting({ done, total }),
        shouldCancel: () => exportCancelRef.current
      })
      onImport(images, { asFrames })
    } catch (err) {
      if (isPdfLoadCancelled(err)) {
        setExporting(null)
        return
      }
      setExportError(`裁剪失败：${err instanceof Error ? err.message : String(err)}`)
      setExporting(null)
    }
  }

  const onDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    e.stopPropagation()
    const inInput = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement
    if (e.key === 'Escape') {
      if (dragRef.current) {
        dragRef.current = null
        setDraftRect(null)
      } else if (!exporting) {
        requestClose()
      }
      return
    }
    if (inInput || exporting || scanning) return
    if ((e.key === 'Delete' || e.key === 'Backspace') && activeId) {
      e.preventDefault()
      deleteSelection(activeId)
    } else if (e.key === 'PageDown' || e.key === 'ArrowRight') {
      if (currentPage < pageCount) {
        e.preventDefault()
        jumpToPage(currentPage + 1)
      }
    } else if (e.key === 'PageUp' || e.key === 'ArrowLeft') {
      if (currentPage > 1) {
        e.preventDefault()
        jumpToPage(currentPage - 1)
      }
    }
  }

  const pageNumbers = useMemo(() => Array.from({ length: pageCount }, (_, i) => i + 1), [pageCount])

  return (
    <div className="fd-modal-backdrop fd-pdf-backdrop" onClick={requestClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="fd-modal fd-pdf-modal"
        role="dialog"
        aria-modal="true"
        aria-label="导入 PDF 题目"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={onDialogKeyDown}
      >
        <div className="fd-pdf-header">
          <div className="fd-pdf-heading">
            <span className="fd-modal-title">导入 PDF 题目</span>
            <span className="fd-pdf-filename" title={file.name}>
              {file.name}
            </span>
          </div>
          <div className="fd-pdf-controls">
            <button
              type="button"
              className="fd-pdf-btn fd-pdf-auto-btn"
              title="扫描全文文本层，按【例 N】自动框出每道题（默认勾选「每题一张卡片」）"
              disabled={!doc || Boolean(scanning) || Boolean(exporting)}
              onClick={() => void handleAutoDetect()}
            >
              {scanning ? `识别中 ${scanning.done}/${scanning.total}…` : '自动识别例题'}
            </button>
            <div className="fd-pdf-sep" aria-hidden="true" />
            <div className="fd-pdf-group" aria-label="页码切换">
              <button
                type="button"
                className="fd-pdf-btn fd-pdf-btn-icon"
                title="上一页（← / PageUp）"
                aria-label="上一页"
                disabled={!doc || currentPage <= 1 || Boolean(exporting)}
                onClick={() => jumpToPage(currentPage - 1)}
              >
                ‹
              </button>
              <input
                type="number"
                className="fd-pdf-page-input"
                aria-label="当前页码"
                min={1}
                max={Math.max(1, pageCount)}
                disabled={!doc || Boolean(exporting)}
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value)}
                onBlur={() => {
                  const n = Number(pageInput)
                  if (Number.isFinite(n) && n >= 1) jumpToPage(n)
                  else setPageInput(String(currentPage))
                }}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') {
                    const n = Number(pageInput)
                    if (Number.isFinite(n) && n >= 1) jumpToPage(n)
                    else setPageInput(String(currentPage))
                  }
                }}
              />
              <span className="fd-pdf-page-total">/ {pageCount || '—'} 页</span>
              <button
                type="button"
                className="fd-pdf-btn fd-pdf-btn-icon"
                title="下一页（→ / PageDown）"
                aria-label="下一页"
                disabled={!doc || currentPage >= pageCount || Boolean(exporting)}
                onClick={() => jumpToPage(currentPage + 1)}
              >
                ›
              </button>
            </div>
            <div className="fd-pdf-sep" aria-hidden="true" />
            <div className="fd-pdf-group" aria-label="页面缩放">
              <button
                type="button"
                className="fd-pdf-btn fd-pdf-btn-icon"
                title="缩小"
                aria-label="缩小"
                disabled={!doc || zoomFactor <= MIN_ZOOM}
                onClick={() => adjustZoom(zoomFactor - ZOOM_STEP)}
              >
                −
              </button>
              <button
                type="button"
                className="fd-pdf-btn"
                title="重置为适应宽度"
                disabled={!doc}
                onClick={() => setZoomFactor(1)}
              >
                {zoomFactor === 1 ? '适应宽度' : `${Math.round(zoomFactor * 100)}%`}
              </button>
              <button
                type="button"
                className="fd-pdf-btn fd-pdf-btn-icon"
                title="放大"
                aria-label="放大"
                disabled={!doc || zoomFactor >= MAX_ZOOM}
                onClick={() => adjustZoom(zoomFactor + ZOOM_STEP)}
              >
                +
              </button>
            </div>
            <div className="fd-pdf-sep" aria-hidden="true" />
            <button
              type="button"
              className="fd-pdf-btn fd-pdf-btn-icon"
              title="关闭（Esc）"
              aria-label="关闭"
              disabled={Boolean(exporting)}
              onClick={requestClose}
            >
              ×
            </button>
          </div>
        </div>

        <div className="fd-pdf-body">
          <div className="fd-pdf-thumbs" ref={thumbsRootRef} aria-label="页面缩略图列表">
            {pageNumbers.map((pageNum) => {
              const count = pageCounts.get(pageNum) ?? 0
              const thumbUrl = thumbs[pageNum]
              return (
                <button
                  key={pageNum}
                  type="button"
                  data-page={pageNum}
                  ref={(node) => {
                    if (node) thumbBtnRefs.current.set(pageNum, node)
                    else thumbBtnRefs.current.delete(pageNum)
                  }}
                  className={`fd-pdf-thumb${pageNum === currentPage ? ' fd-pdf-thumb-active' : ''}`}
                  aria-current={pageNum === currentPage ? 'page' : undefined}
                  disabled={Boolean(exporting)}
                  onClick={() => jumpToPage(pageNum)}
                >
                  <div className="fd-pdf-thumb-box" style={{ aspectRatio: String(defaultAspect) }}>
                    {thumbUrl ? <img src={thumbUrl} alt={`第 ${pageNum} 页`} draggable={false} /> : <span>{pageNum}</span>}
                  </div>
                  <span className="fd-pdf-thumb-num">第 {pageNum} 页</span>
                  {count > 0 ? <span className="fd-pdf-thumb-badge" title={`本页已框 ${count} 处`}>{count}</span> : null}
                </button>
              )
            })}
          </div>

          <div className="fd-pdf-stage" ref={stageRef}>
            {passwordPrompt ? (
              <div className="fd-pdf-center">
                <form
                  className="fd-pdf-card"
                  onSubmit={(e) => {
                    e.preventDefault()
                    submitPassword()
                  }}
                >
                  <div className="fd-pdf-card-title">此 PDF 已加密</div>
                  <p className="fd-pdf-card-desc">请输入密码以打开「{file.name}」。</p>
                  <input
                    ref={passwordInputRef}
                    type="password"
                    aria-label="PDF 密码"
                    placeholder="输入打开密码"
                    autoComplete="off"
                    disabled={passwordSubmitting}
                    value={passwordValue}
                    onChange={(e) => {
                      setPasswordValue(e.target.value)
                      if (passwordError) setPasswordError(null)
                    }}
                  />
                  {passwordError ? <div className="fd-error" role="alert">{passwordError}</div> : null}
                  <div className="fd-pdf-card-actions">
                    <button type="button" onClick={requestClose}>
                      取消
                    </button>
                    <button type="submit" className="fd-primary" disabled={passwordSubmitting}>
                      {passwordSubmitting ? '验证中…' : '解锁'}
                    </button>
                  </div>
                </form>
              </div>
            ) : loadError ? (
              <div className="fd-pdf-center">
                <div className="fd-pdf-card fd-pdf-error-box" role="alert">
                  <div className="fd-pdf-card-title">无法打开 PDF</div>
                  <div className="fd-error">{loadError}</div>
                  <div className="fd-pdf-card-actions">
                    <button type="button" className="fd-primary" onClick={requestClose}>
                      关闭
                    </button>
                  </div>
                </div>
              </div>
            ) : !doc ? (
              <div className="fd-pdf-center">正在读取 PDF…</div>
            ) : (
              <>
                <div className="fd-pdf-hint">
                  在页面上拖动鼠标框出题目，或点右上角「自动识别例题」；拖动框体移动，拖边缘手柄调大小，Ctrl+滚轮缩放
                  {pageBusy ? '（渲染中…）' : ''}
                </div>
                {detectNotice ? (
                  <div
                    className={`fd-pdf-notice ${detectNotice.tone === 'warn' ? 'fd-pdf-notice-warn' : 'fd-pdf-notice-ok'}`}
                    role={detectNotice.tone === 'warn' ? 'alert' : 'status'}
                  >
                    <span>{detectNotice.text}</span>
                    <button
                      type="button"
                      className="fd-pdf-notice-close"
                      aria-label="收起提示"
                      onClick={() => setDetectNotice(null)}
                    >
                      ×
                    </button>
                  </div>
                ) : null}
                <div
                  className="fd-pdf-page-wrap"
                  style={pageSize.w > 0 ? { width: pageSize.w, height: pageSize.h } : undefined}
                >
                  <canvas ref={pageCanvasRef} className="fd-pdf-page-canvas" />
                  <div
                    ref={overlayRef}
                    className="fd-pdf-overlay"
                    aria-label="题目框选区域"
                    onPointerDown={startCreate}
                    onPointerMove={onOverlayPointerMove}
                    onPointerUp={finishDrag}
                    onPointerCancel={finishDrag}
                  >
                    {pageSelections.map(({ sel, index, tag }) => {
                      const box = normalizedToViewRect(sel.rect, pageSize.w, pageSize.h)
                      const isActive = sel.id === activeId
                      return (
                        <div
                          key={sel.id}
                          data-crop-id={sel.id}
                          data-crop-label={sel.label ?? ''}
                          className={`fd-pdf-crop${isActive ? ' fd-pdf-crop-active' : ''}`}
                          style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
                          onPointerDown={(e) => startMove(e, sel)}
                        >
                          <span className="fd-pdf-crop-tag">{tag}</span>
                          <button
                            type="button"
                            className="fd-pdf-crop-del"
                            aria-label={`删除 ${tag} 选框（第 ${index} 个）`}
                            title="删除选框"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation()
                              deleteSelection(sel.id)
                            }}
                          >
                            ×
                          </button>
                          {RESIZE_HANDLES.map((handle) => (
                            <span
                              key={handle}
                              className={`fd-pdf-handle fd-pdf-handle-${handle}`}
                              onPointerDown={(e) => startResize(e, sel, handle)}
                            />
                          ))}
                        </div>
                      )
                    })}
                    {draftRect ? (
                      <div
                        className="fd-pdf-crop-draft"
                        style={{ left: draftRect.x, top: draftRect.y, width: draftRect.w, height: draftRect.h }}
                      />
                    ) : null}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        <div className="fd-pdf-footer">
          <div className="fd-pdf-white-bar">
            <label className="fd-pdf-toggle">
              <input
                type="checkbox"
                checked={removeWhite}
                disabled={Boolean(exporting)}
                onChange={(e) => setRemoveWhite(e.target.checked)}
              />
              <span>去白底</span>
            </label>
            <label className="fd-pdf-slider-wrap">
              <span>阈值</span>
              <input
                type="range"
                className="fd-pdf-slider"
                aria-label="去白底阈值"
                min={PDF_MIN_WHITE_THRESHOLD}
                max={PDF_MAX_WHITE_THRESHOLD}
                step={1}
                disabled={!removeWhite || Boolean(exporting)}
                value={threshold}
                onChange={(e) => setThreshold(Number(e.target.value))}
              />
              <span className="fd-pdf-slider-val">{threshold}</span>
            </label>
            <div className="fd-pdf-preview-wrap" title="棋盘格表示透明区域">
              <div className="fd-pdf-preview-box">
                <canvas ref={previewCanvasRef} aria-label="去白底效果预览" />
              </div>
              <span className="fd-pdf-preview-label">
                {previewTarget ? `预览 ${previewTarget.tag}` : '预览示例'}
              </span>
            </div>
            <label className="fd-pdf-toggle" title="每道题建一个 Excalidraw 卡片（frame），跨页同题合并进同一张，每行最多 4 张">
              <input
                type="checkbox"
                checked={asFrames}
                disabled={Boolean(exporting)}
                onChange={(e) => setAsFrames(e.target.checked)}
              />
              <span>每题一张卡片</span>
            </label>
            {selections.length > pageSelections.length && pageSelections.length > 0 ? (
              <button
                type="button"
                className="fd-pdf-link-btn fd-pdf-btn-subtle"
                title="只保留当前页的选框，移除其他页的选框"
                disabled={Boolean(exporting) || Boolean(scanning)}
                onClick={() => {
                  const kept = selections.filter((s) => s.page === currentPage)
                  setSelections(kept)
                  setActiveId(kept[0]?.id ?? null)
                  setDetectNotice(null)
                }}
              >
                仅留本页（{pageSelections.length}）
              </button>
            ) : null}
            {selections.length > 0 ? (
              <button
                type="button"
                className="fd-pdf-link-btn"
                disabled={Boolean(exporting) || Boolean(scanning)}
                onClick={() => {
                  setSelections([])
                  setActiveId(null)
                  setDetectNotice(null)
                }}
              >
                清空选框
              </button>
            ) : null}
          </div>

          <div className="fd-pdf-actions">
            {exportError ? <span className="fd-error">{exportError}</span> : null}
            {exporting ? (
              <span className="fd-pdf-status">
                正在裁剪 {exporting.done}/{exporting.total}…
              </span>
            ) : null}
            <button
              type="button"
              onClick={() => {
                if (exporting) {
                  exportCancelRef.current = true
                } else {
                  requestClose()
                }
              }}
            >
              {exporting ? '停止' : '取消'}
            </button>
            <button
              type="button"
              className="fd-primary"
              disabled={!doc || selections.length === 0 || Boolean(exporting) || Boolean(scanning)}
              onClick={() => void handleConfirm()}
            >
              {asFrames ? `放到画布（${problemCount} 题）` : `放到画布（${selections.length}）`}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
