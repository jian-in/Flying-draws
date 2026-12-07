// 在页面上直接建题目卡片（Excalidraw frame）：导入 PDF 时每题一张卡片、「讲这道题」把题图包进卡片。
// 落点规则和代理的 add_frame 共用 placeFrameBox，两边排出来的卡片对得齐。
import { convertToExcalidrawElements } from '@excalidraw/excalidraw'
import { FRAME_GAP, FRAME_PAD, isFrameKind, placeFrameBox } from '../../../shared/canvasPlan'
import type { Bbox } from '../../../shared/geometry'
import { elementBox } from './scene'
import { patch, type Loose, type SceneEl, type SkeletonList } from './types'

export const FRAMES_PER_ROW = 4

const isProposalLayer = (el: Loose): boolean => (el.customData as { flyingdraws?: { layer?: string } } | undefined)?.flyingdraws?.layer === 'proposal'

/** 画布上现有的卡片（按场景顺序，不含提议预览）、最后一张卡片，以及新卡片要避开的所有内容。 */
export function frameContext(elements: readonly SceneEl[]): { cards: Bbox[]; last: Bbox | undefined; obstacles: Bbox[] } {
  const live = (elements as readonly Loose[]).filter((el) => !el.isDeleted)
  const cards = live.filter((el) => isFrameKind(el.type) && !isProposalLayer(el)).map(elementBox)
  return { cards, last: cards.at(-1), obstacles: live.map(rotatedBox) }
}

/**
 * 给一批新卡片排位置：接在最后一张卡片后面往右排，每行最多 perRow 张，满了换到下一行（与本行第一张左对齐）。
 * 画布上还没有卡片时，第一张放在已有内容下方。
 */
export function planNewFrames(elements: readonly SceneEl[], sizes: readonly { w: number; h: number }[], perRow = FRAMES_PER_ROW): Bbox[] {
  const { cards, last, obstacles } = frameContext(elements)
  const placed: Bbox[] = []
  const allCards = [...cards]
  const allObstacles = [...obstacles]
  let anchor = last
  for (const size of sizes) {
    const box: Bbox = { x: 0, y: 0, w: size.w, h: size.h }
    // 每次按上一张实际落在哪一行重新数：放置时可能绕开障碍落进别的行
    const row = anchor ? allCards.filter((card) => Math.abs(card.y - anchor!.y) <= 40) : []
    if (anchor && row.length >= perRow) {
      placeFrameBox(box, row.reduce((a, b) => (b.x < a.x ? b : a)), 'below', allCards, allObstacles)
      // 换行后可能落进一行已经排满的空位，那就继续往下换
      for (let guard = 0; guard < 1000 && allCards.filter((card) => Math.abs(card.y - box.y) <= 40).length >= perRow; guard += 1) {
        placeFrameBox(box, { ...box }, 'below', allCards, allObstacles)
      }
    } else {
      placeFrameBox(box, anchor, 'right', allCards, allObstacles)
    }
    anchor = box
    placed.push(box)
    allCards.push(box)
    allObstacles.push(box)
  }
  return placed
}

/** 新卡片的大小：把一组成员（相对排布好的外框）四周各留 FRAME_PAD。 */
export function frameSizeFor(members: readonly { w: number; h: number }[], gap = 16): { w: number; h: number } {
  if (!members.length) return { w: 640, h: 320 }
  const w = Math.max(...members.map((m) => m.w)) + FRAME_PAD * 2
  const h = members.reduce((sum, m) => sum + m.h, 0) + gap * (members.length - 1) + FRAME_PAD * 2
  return { w: Math.round(w), h: Math.round(h) }
}

/**
 * 生成一个 frame 元素。Excalidraw 转换 frame 骨架时会遍历 children（不给就抛错），
 * 而且用「x || 子元素外框」定位置，坐标正好是 0 时会被当成没给，所以转换后按给定几何写回。
 */
export function makeFrameElement(id: string, title: string, box: Bbox): SceneEl {
  const [frame] = convertToExcalidrawElements(
    [{ type: 'frame', id, name: title, x: box.x, y: box.y, width: box.w, height: box.h, children: [] as string[] }] as unknown as SkeletonList,
    { regenerateIds: false }
  )
  return { ...frame, x: box.x, y: box.y, width: box.w, height: box.h } as SceneEl
}

/** 卡片标题去重：已有同名卡片时在后面加「（2）」「（3）」……，免得代理按标题找卡片时撞名。 */
export function uniqueFrameTitle(elements: readonly SceneEl[], title: string): string {
  const taken = new Set((elements as readonly Loose[]).filter((el) => !el.isDeleted && isFrameKind(el.type)).map((el) => String((el as { name?: unknown }).name ?? '')))
  if (!taken.has(title)) return title
  for (let n = 2; ; n += 1) if (!taken.has(`${title}（${n}）`)) return `${title}（${n}）`
}

/** 元素旋转后在画布上实际占的外框（不旋转时就是 elementBox）。 */
export function rotatedBox(el: Loose): Bbox {
  const box = elementBox(el)
  if (!el.angle) return box
  const cos = Math.abs(Math.cos(el.angle))
  const sin = Math.abs(Math.sin(el.angle))
  const w = box.w * cos + box.h * sin
  const h = box.w * sin + box.h * cos
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h }
}

/**
 * 压在题图上的游离批注（圈、框、批注文字等）：层级在题图之上，且实际占地完整落在题图（旋转后的矩形）里。
 * 包卡片时跟题图一起进卡片。被题图盖住的底层元素、旋转题图外框空角里的元素都不算。
 */
export function annotationsOn(elements: readonly SceneEl[], imageId: string): string[] {
  const order = elements.findIndex((el) => el.id === imageId)
  const image = elements[order] as Loose | undefined
  if (!image || image.isDeleted) return []
  const box = elementBox(image)
  const cx = box.x + box.w / 2
  const cy = box.y + box.h / 2
  const cos = Math.cos(-(image.angle ?? 0))
  const sin = Math.sin(-(image.angle ?? 0))
  // 画布点转到题图自身坐标系（以中心为原点、去掉旋转）后看是否落在题图矩形里
  const insideImage = (x: number, y: number) => {
    const dx = (x - cx) * cos - (y - cy) * sin
    const dy = (x - cx) * sin + (y - cy) * cos
    return Math.abs(dx) <= box.w / 2 + 0.5 && Math.abs(dy) <= box.h / 2 + 0.5
  }
  return (elements.slice(order + 1) as readonly Loose[]).filter((el) => {
    if (el.isDeleted || isFrameKind(el.type) || el.frameId || el.containerId) return false
    const b = rotatedBox(el)
    return [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]].every(([x, y]) => insideImage(x, y))
  }).map((el) => el.id)
}

/**
 * 把已有元素原地包进一张新卡片：卡片框住它们并四周留 FRAME_PAD，成员设 frameId（绑定文字跟着容器走）。
 * 卡片插在第一个成员前面，层级在成员下方。返回新的元素数组；成员里已有卡片归属的会被移进新卡片。
 */
export function wrapInFrame(elements: readonly SceneEl[], memberIds: readonly string[], frameId: string, title: string): SceneEl[] {
  const ids = new Set(memberIds)
  for (const el of elements as readonly Loose[]) if (!el.isDeleted && el.containerId && ids.has(el.containerId)) ids.add(el.id)
  const members = (elements as readonly Loose[]).filter((el) => ids.has(el.id) && !el.isDeleted && !isFrameKind(el.type))
  if (!members.length) return [...elements]
  const boxes = members.map(rotatedBox)
  const left = Math.min(...boxes.map((b) => b.x))
  const top = Math.min(...boxes.map((b) => b.y))
  const right = Math.max(...boxes.map((b) => b.x + b.w))
  const bottom = Math.max(...boxes.map((b) => b.y + b.h))
  const frame = makeFrameElement(frameId, title, { x: left - FRAME_PAD, y: top - FRAME_PAD, w: right - left + FRAME_PAD * 2, h: bottom - top + FRAME_PAD * 2 })
  const memberSet = new Set(members.map((el) => el.id))
  const firstIndex = elements.findIndex((el) => memberSet.has(el.id))
  const out: SceneEl[] = []
  elements.forEach((el, i) => {
    if (i === firstIndex) out.push(frame)
    out.push(memberSet.has(el.id) ? patch(el, { frameId }) : el)
  })
  return out
}

export { FRAME_GAP, FRAME_PAD }
