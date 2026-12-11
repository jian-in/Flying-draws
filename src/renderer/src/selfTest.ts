// 自测模式的纯逻辑（零 React / DOM 依赖，供 node --test 直接单测）：
// 一张题目卡片里代理写的讲解（思路、推导每一步、结论）先遮住，按阅读顺序一步步揭开。
import { frameMemberIds, isFrameKind } from '../../shared/canvasPlan.ts'
import type { Bbox } from '../../shared/geometry.ts'
import { isFormulaElement } from '../../shared/mathFollowUp.ts'
import { isCanvasMarker, readingOrder } from '../../shared/readingOrder.ts'

export interface SelfTestElement {
  id: string
  type: string
  x: number
  y: number
  width: number
  height: number
  isDeleted?: boolean
  frameId?: string | null
  containerId?: string | null
  name?: string | null
  points?: readonly (readonly [number, number])[] | null
  customData?: Record<string, unknown> | null
}

/** 揭开一次露出的内容：一个元素，连同绑在它上面的文字。 */
export interface SelfTestStep {
  ids: string[]
  box: Bbox
}

function bboxOf(el: SelfTestElement): Bbox {
  if (Array.isArray(el.points) && el.points.length >= 2) {
    const xs = el.points.map(([px]) => px)
    const ys = el.points.map(([, py]) => py)
    const minX = Math.min(...xs)
    const minY = Math.min(...ys)
    return { x: el.x + minX, y: el.y + minY, w: Math.max(...xs) - minX, h: Math.max(...ys) - minY }
  }
  const x = el.width < 0 ? el.x + el.width : el.x
  const y = el.height < 0 ? el.y + el.height : el.y
  return { x, y, w: Math.abs(el.width), h: Math.abs(el.height) }
}

function unionBox(boxes: readonly Bbox[]): Bbox {
  const left = Math.min(...boxes.map((b) => b.x))
  const top = Math.min(...boxes.map((b) => b.y))
  const right = Math.max(...boxes.map((b) => b.x + b.w))
  const bottom = Math.max(...boxes.map((b) => b.y + b.h))
  return { x: left, y: top, w: right - left, h: bottom - top }
}

/** 代理落到画布上的讲解（不含还没确认的提议、提议示意框）。普通图片不算：题图也可能是代理放进卡片的。 */
function isAgentContent(el: SelfTestElement): boolean {
  if (isCanvasMarker(el)) return false
  if (el.type === 'image' && !isFormulaElement(el)) return false
  const fd = el.customData?.flyingdraws
  if (!fd || typeof fd !== 'object') return false
  const mark = fd as { author?: unknown; layer?: unknown }
  return mark.author === 'agent' && mark.layer !== 'proposal'
}

/**
 * 卡片里要遮住的讲解，按揭开的先后排好：代理画的元素各算一步，绑在上面的文字跟着它一起；
 * 题图（包括代理放进来的普通图片）、用户自己写的、提议和卡片本身都不遮。顺序和 canvas_read 的阅读顺序一致（先上后下、同一行先左后右）。
 */
export function selfTestSteps(elements: readonly SelfTestElement[], frameId: string): SelfTestStep[] {
  const live = elements.filter((el) => !el.isDeleted)
  const byId = new Map(live.map((el) => [el.id, el]))
  const frame = byId.get(frameId)
  if (!frame || !isFrameKind(frame.type)) return []
  const members = frameMemberIds(live, frameId).map((id) => byId.get(id)!).filter(Boolean)

  const hosts: SelfTestElement[] = []
  const bound = new Map<string, SelfTestElement[]>()
  for (const el of members) {
    if (isFrameKind(el.type)) continue
    const host = el.containerId ? byId.get(el.containerId) : undefined
    if (host && host.frameId === frameId) {
      // 绑定文字跟着容器走：容器是代理画的才遮
      bound.set(host.id, [...(bound.get(host.id) ?? []), el])
      continue
    }
    if (isAgentContent(el)) hosts.push(el)
  }

  return hosts
    .map((host) => {
      const all = [host, ...(bound.get(host.id) ?? [])]
      return { ids: all.map((el) => el.id), box: unionBox(all.map(bboxOf)), at: bboxOf(host) }
    })
    .sort((a, b) => readingOrder(a.at, b.at))
    .map(({ ids, box }) => ({ ids, box }))
}

/** 卡片标题（与题册一致，缺省为「未命名卡片」）。 */
export function selfTestTitle(elements: readonly SelfTestElement[], frameId: string): string {
  const frame = elements.find((el) => el.id === frameId && !el.isDeleted)
  const name = typeof frame?.name === 'string' ? frame.name.trim() : ''
  return name || '未命名卡片'
}

/**
 * 画布变了以后同步自测进度：删掉的元素从步骤里拿掉，整步都没了的步骤去掉；
 * 已揭开的步数按剩下的步骤重算，框的位置按现在的元素重算。卡片没了返回 null。
 */
export function syncSelfTest(
  elements: readonly SelfTestElement[],
  frameId: string,
  steps: readonly SelfTestStep[],
  revealed: number
): { steps: SelfTestStep[]; revealed: number } | null {
  const byId = new Map(elements.filter((el) => !el.isDeleted).map((el) => [el.id, el]))
  if (!byId.has(frameId)) return null
  const next: SelfTestStep[] = []
  let shown = 0
  steps.forEach((step, index) => {
    const alive = step.ids.map((id) => byId.get(id)).filter((el): el is SelfTestElement => Boolean(el))
    if (!alive.length) return
    if (index < revealed) shown += 1
    next.push({ ids: alive.map((el) => el.id), box: unionBox(alive.map(bboxOf)) })
  })
  return { steps: next, revealed: shown }
}
