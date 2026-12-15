// 编程模式往画布上放东西：拍下来的页面（每个页面占一行，重拍的排在它右边），以及重画项目地图时换掉旧的那张。
import { useSyncExternalStore } from 'react'
import { CaptureUpdateAction, convertToExcalidrawElements } from '@excalidraw/excalidraw'
import type { ImageSourceMeta } from '../../../shared/agent'
import type { PageMark, PageShot, PageTarget } from '../../../shared/codeMode'
import type { Bbox } from '../../../shared/geometry'
import { followUp, type Opinion } from '../../../shared/pageReview'
import { agentText } from './agentFont'
import { elementBox, placementArea } from './scene'
import { patch, type Api, type Loose, type SceneEl, type SkeletonList } from './types'

const SHOT_WIDTH = 960
const CAPTION_GAP = 40
const ROW_GAP = 120
const MARK = { author: 'agent', layer: 'final' }

type Marked = { map?: boolean; page?: PageMark; imageMeta?: ImageSourceMeta; author?: string }
const markOf = (el: SceneEl): Marked => (el.customData?.flyingdraws ?? {}) as Marked

export const shotMeta = (shot: PageShot): ImageSourceMeta => ({
  naturalWidth: shot.width, naturalHeight: shot.height, url: shot.url, viewport: shot.viewport, tool: 'page_shot',
  capturedAt: new Date().toISOString(), page: { hash: shot.hash, ...(shot.full ? { full: true as const } : {}) }
})

/** 改截图上记着的页面资料（意见、打勾），别的不动 */
export function patchPage(el: SceneEl, change: (page: PageMark) => PageMark): SceneEl {
  const mark = markOf(el)
  return mark.page ? patch(el, { customData: { ...el.customData, flyingdraws: { ...mark, page: change(mark.page) } } }) : el
}

/** 新拍的一张要记在图上的页面资料：重拍的接着上一张的意见；这块画板上说过不用再提的不再冒出来 */
export function pageFor({ title, elements: table, opinions = [] }: PageMark, elements: readonly SceneEl[], before?: PageMark): PageMark {
  const quiet = new Set(elements.flatMap((el) => (el.isDeleted ? [] : markOf(el).page?.opinions ?? []).flatMap((o) => (o.quiet ? [o.id] : []))))
  const page = before ? followUp(before, { title, elements: table, opinions }) : { title, elements: table, opinions }
  return { ...page, opinions: page.opinions?.map((o) => (quiet.has(o.id) ? { ...o, quiet: true, picked: false } : o)) }
}

export interface ReviewedShot { id: string; page: PageMark; meta: ImageSourceMeta }

/** 现在看哪张截图的意见：选中的那张，没选就最近拍的。后面已经有重拍的不算 */
export function reviewedShot(elements: readonly SceneEl[], selected: string | null): ReviewedShot | null {
  const all = elements.flatMap((el) => {
    const { page, imageMeta } = markOf(el)
    return page && imageMeta && pageTargetOf(el) ? [{ id: el.id, page, meta: imageMeta }] : []
  })
  const reshot = new Set(all.map((shot) => shot.meta.sourceImageRef))
  const shots = all.filter((shot) => !reshot.has(shot.id))
  return shots.find((shot) => shot.id === selected) ?? shots.sort((a, b) => (a.meta.capturedAt ?? '').localeCompare(b.meta.capturedAt ?? '')).at(-1) ?? null
}

/** 列出来的意见；编号就是在这里排第几，列表和截图上的钉子一致 */
export const shownOpinions = (page: PageMark): Opinion[] => page.opinions?.filter((o) => !o.quiet) ?? []

/** 把截图上的这一块挪到眼前；本来就看得见就不动 */
export function lookAt(api: Api, image: string, box: Bbox): void {
  const el = api.getSceneElements().find((item) => item.id === image)
  const mark = el && markOf(el).imageMeta
  if (!el || !mark) return
  const scale = el.width / mark.naturalWidth
  const at = { x: el.x + box.x * scale, y: el.y + box.y * scale, w: box.w * scale, h: box.h * scale }
  const s = api.getAppState()
  const area = placementArea(s)
  const zoom = Math.max(s.zoom.value, 0.6)
  if (zoom === s.zoom.value && area && at.x >= area.x && at.y >= area.y && at.x + at.w <= area.x + area.w && at.y + at.h <= area.y + area.h) return
  api.updateScene({
    appState: {
      zoom: { value: zoom as typeof s.zoom.value },
      scrollX: s.width / 2 / zoom - (at.x + at.w / 2), scrollY: s.height / 2 / zoom - (at.y + Math.min(at.h, s.height / zoom) / 2)
    },
    captureUpdate: CaptureUpdateAction.NEVER
  })
}

// 鼠标停在哪条意见上：列表和截图上的钉子互相照亮。不放进应用的状态，免得鼠标一划整个应用重画
let pointed: string | null = null
const watchers = new Set<() => void>()
const watch = (fn: () => void): (() => void) => {
  watchers.add(fn)
  return () => void watchers.delete(fn)
}
export function pointAt(id: string | null): void {
  pointed = id
  for (const fn of watchers) fn()
}
export const usePointed = (): string | null => useSyncExternalStore(watch, () => pointed)

/** 改一条意见（打勾、不用再提）。不进撤销记录：撤销是留给画画的 */
export function setOpinion(api: Api, image: string, id: string, change: Pick<Opinion, 'picked' | 'quiet'>): void {
  api.updateScene({
    elements: api.getSceneElementsIncludingDeleted().map((el) => (el.id === image
      ? patchPage(el, (page) => ({ ...page, opinions: page.opinions?.map((o) => (o.id === id ? { ...o, ...change } : o)) })) : el)),
    captureUpdate: CaptureUpdateAction.NEVER
  })
}

/** 这张图是画布自己拍的页面时，照着它重拍要用的那几样 */
export function pageTargetOf(el: SceneEl | undefined): PageTarget | null {
  const meta = el?.type === 'image' && !el.isDeleted ? markOf(el).imageMeta : undefined
  return meta?.page && meta.url && meta.viewport ? { url: meta.url, viewport: meta.viewport, full: Boolean(meta.page.full), hash: meta.page.hash } : null
}

function captionOf(shot: PageShot): string {
  let path = shot.url
  try {
    const url = new URL(shot.url)
    path = url.protocol === 'file:' ? decodeURIComponent(url.pathname.split('/').pop() ?? '') : decodeURIComponent(url.pathname + url.search)
  } catch {
    // 认不出就用整条网址
  }
  const text = shot.title ? `${shot.title}（${path}）` : path
  return `${text.length > 60 ? `${text.slice(0, 60)}…` : text}${shot.full ? ' 整页' : ''}`
}

/** 算好新拍的一屏放哪，返回要加的元素。同一屏已经在画布上就返回那一张 */
export function planPageShot(api: Api, elements: readonly SceneEl[], shot: PageShot): { existing: SceneEl } | { added: SceneEl[] } {
  const live = elements.filter((el) => !el.isDeleted)
  const existing = live.find((el) => el.type === 'image' && el.fileId === shot.hash)
  if (existing) return { existing }
  const boxes = live.map((el) => elementBox(el as Loose))
  const pages = live.filter((el) => markOf(el).page).map((el) => elementBox(el as Loose))
  const map = projectMapOn(live)
  const w = Math.min(SHOT_WIDTH, shot.viewport.w)
  const h = Math.round((w * shot.height) / shot.width)
  let x: number
  let y: number
  if (pages.length) {
    x = Math.min(...pages.map((b) => b.x))
    y = Math.max(...boxes.filter((b) => b.x + b.w > x).map((b) => b.y + b.h)) + ROW_GAP
  } else if (map) {
    x = map.x + map.width + 100
    y = map.y + CAPTION_GAP
  } else if (boxes.length) {
    x = Math.max(...boxes.map((b) => b.x + b.w)) + 100
    y = Math.min(...boxes.map((b) => b.y)) + CAPTION_GAP
  } else {
    const view = placementArea(api.getAppState())
    x = view?.x ?? 0
    y = (view?.y ?? 0) + CAPTION_GAP
  }
  const id = `fd_page_${shot.hash.slice(0, 12)}`
  const created = convertToExcalidrawElements([
    { type: 'text', id: `${id}_cap`, x, y: y - CAPTION_GAP, text: captionOf(shot), ...agentText() },
    { type: 'image', id, fileId: shot.hash, x, y, width: w, height: h }
  ] as unknown as SkeletonList, { regenerateIds: false })
  const added = created.map((el) => ({
    ...el,
    strokeColor: el.type === 'text' ? '#1971c2' : el.strokeColor,
    customData: { flyingdraws: el.type === 'image' ? { ...MARK, imageMeta: shotMeta(shot), page: pageFor(shot, elements) } : MARK }
  }) as unknown as SceneEl)
  return { added }
}

/** 整个装进看得见的那块里，让开工具栏和小地图；小的不放大 */
export function fitInView(api: Api, elements: readonly SceneEl[]): void {
  if (!elements.length) return
  const s = api.getAppState()
  const zoom = s.zoom.value
  const area = placementArea(s)
  const canvasOffsets = area ? {
    left: (area.x + s.scrollX) * zoom, top: (area.y + s.scrollY) * zoom,
    right: s.width - (area.x + area.w + s.scrollX) * zoom, bottom: s.height - (area.y + area.h + s.scrollY) * zoom
  } : undefined
  api.scrollToContent(elements, { fitToViewport: true, viewportZoomFactor: 0.94, maxZoom: 1, animate: true, canvasOffsets })
}

export const projectMapOn = (elements: readonly SceneEl[]): SceneEl | undefined => elements.find((el) => !el.isDeleted && markOf(el).map)
export const hasProjectMap = (elements: readonly SceneEl[]): boolean => Boolean(projectMapOn(elements))

/** 新地图画在哪。画布上已有地图就放回原处，画好以后用 clearOld 拿掉旧的（用户在上面画的留着） */
export function spotForMap(api: Api): { at: { x: number; y: number }; clearOld(): void } {
  const live = api.getSceneElements()
  const old = projectMapOn(live)
  if (!old) {
    const view = placementArea(api.getAppState())
    const boxes = live.map((el) => elementBox(el as Loose))
    const at = boxes.length
      ? { x: Math.min(...boxes.map((b) => b.x)), y: Math.max(...boxes.map((b) => b.y + b.h)) + ROW_GAP }
      : { x: Math.round(view?.x ?? 0), y: Math.round(view?.y ?? 0) }
    return { at, clearOld: () => undefined }
  }
  const gone = new Set([old.id, ...live.filter((el) => el.frameId === old.id && markOf(el).author === 'agent').map((el) => el.id)])
  return {
    at: { x: old.x, y: old.y },
    clearOld: () => api.updateScene({
      elements: api.getSceneElementsIncludingDeleted().map((el) => gone.has(el.id) ? patch(el, { isDeleted: true }) : el.frameId === old.id ? patch(el, { frameId: null }) : el),
      captureUpdate: CaptureUpdateAction.IMMEDIATELY
    })
  }
}
