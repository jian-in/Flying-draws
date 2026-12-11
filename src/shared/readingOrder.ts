// 阅读顺序排序与题目卡片（frame）的 F 编号规则：主进程语义层（semantic.ts）与渲染端题册目录共用，保证编号一致。
import type { Bbox } from './geometry.ts'
import { isFrameKind } from './canvasPlan.ts'

export const ROW_BAND_PX = 40

/** 提议里"要改这里"的标记框、移动落点预览框和对照叠层：只是给用户看的示意，不算画板内容。 */
export function isCanvasMarker(el: { customData?: Record<string, unknown> | null }): boolean {
  const fd = el.customData?.flyingdraws
  if (!fd || typeof fd !== 'object') return false
  const role = (fd as { role?: unknown }).role
  return role === 'marker' || role === 'move-ghost' || role === 'compare-overlay'
}

/**
 * 阅读顺序：按左上角分 40px 行带，再从左到右（同 x 再按 y 打破平局，满足严格弱序）。
 * 用左上角而不用中心，外框才会排在它里面的小框前面。
 */
export function readingOrder(a: Bbox, b: Bbox): number {
  const rowDiff = Math.floor(a.y / ROW_BAND_PX) - Math.floor(b.y / ROW_BAND_PX)
  if (rowDiff !== 0) return rowDiff
  if (a.x !== b.x) return a.x - b.x
  return a.y - b.y
}

export interface FrameNumberCandidate {
  id: string
  type: string
  x: number
  y: number
  width: number
  height: number
  isDeleted?: boolean
  points?: readonly (readonly [number, number])[] | null
  customData?: Record<string, unknown> | null
}

function candidateBbox(el: FrameNumberCandidate): Bbox {
  if (Array.isArray(el.points) && el.points.length >= 2) {
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const [px, py] of el.points) {
      if (px < minX) minX = px
      if (px > maxX) maxX = px
      if (py < minY) minY = py
      if (py > maxY) maxY = py
    }
    return { x: el.x + minX, y: el.y + minY, w: maxX - minX, h: maxY - minY }
  }
  const x = el.width < 0 ? el.x + el.width : el.x
  const y = el.height < 0 ? el.y + el.height : el.y
  return { x, y, w: Math.abs(el.width), h: Math.abs(el.height) }
}

/**
 * 给场景里所有有效框架（frame / magicframe）按阅读顺序编 F1、F2……
 * 过滤规则与 semantic.ts 的 buildGraph 完全一致：排除已删除元素与提议示意标记，保留其余全部框架（含提议层与筛选隐藏元素）。
 * 返回的 Map 按 F1、F2… 插入顺序排列。
 */
export function frameNumbers(rawElements: readonly FrameNumberCandidate[]): Map<string, string> {
  const frames = rawElements.filter((el) => !el.isDeleted && !isCanvasMarker(el) && isFrameKind(el.type))
  frames.sort((a, b) => readingOrder(candidateBbox(a), candidateBbox(b)))
  return new Map(frames.map((el, i) => [el.id, `F${i + 1}`]))
}
