// 题册读画布纯逻辑（零 React / DOM 依赖，供 node --test 直接单测）：
// 卡片列表、F 编号（复用 shared/readingOrder.ts）、已讲判断、选中卡片解析、挑下一张与组队列。
import { isFrameKind } from '../../shared/canvasPlan.ts'
import { isFormulaElement, isGradeMark, isProblemImage } from '../../shared/mathFollowUp.ts'
import { frameNumbers, isCanvasMarker, type FrameNumberCandidate } from '../../shared/readingOrder.ts'
import { cardTopics, readReview, titleWithoutTopics, type ReviewState } from '../../shared/study.ts'

export { frameNumbers }

export const PROBLEM_QUEUE_DEFAULT_COUNT = 3
export const PROBLEM_QUEUE_MIN_COUNT = 1
export const PROBLEM_QUEUE_MAX_COUNT = 10

export interface ProblemSceneElement extends FrameNumberCandidate {
  frameId?: string | null
  name?: string | null
}

export interface ProblemCardItem {
  /** Excalidraw frame 元素 ID */
  id: string
  /** 与 canvas_read / summarize 一致的短编号（F1、F2…） */
  ref: string
  /** 卡片标题（缺省为「未命名卡片」） */
  title: string
  /** 去掉 #考点 标签后的标题，目录里显示它 */
  name: string
  /** 标题里的 #考点 标签 */
  topics: string[]
  /** 卡片里批改判错的批注数（代理画的、以 \times 开头的公式） */
  wrongMarks: number
  /** 间隔复习记录 */
  review: ReviewState | null
  /** 卡片里已有代理画出的公式（author === 'agent' 且带 math，非未确认提议） */
  explained: boolean
  /** 卡片内题图数量（不含公式和函数图像） */
  imageCount: number
  /** 卡片内代理公式数量 */
  formulaCount: number
  x: number
  y: number
  width: number
  height: number
}

export interface ProblemQueueTarget {
  frameId: string
  ref: string
  title: string
}

export function clampQueueCount(value: unknown): number {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n)) return PROBLEM_QUEUE_DEFAULT_COUNT
  return Math.min(PROBLEM_QUEUE_MAX_COUNT, Math.max(PROBLEM_QUEUE_MIN_COUNT, Math.round(n)))
}

function flyingdrawsData(el: ProblemSceneElement): Record<string, unknown> | null {
  const fd = el.customData?.flyingdraws
  return fd && typeof fd === 'object' ? (fd as Record<string, unknown>) : null
}

/** 代理落到画布上的公式图片：author === 'agent' 且带非空 math（未确认提议层不算已讲）。 */
export function isAgentFormula(el: ProblemSceneElement): boolean {
  if (el.isDeleted || isCanvasMarker(el) || !isFormulaElement(el)) return false
  const fd = flyingdrawsData(el)
  if (!fd || fd.author !== 'agent' || fd.layer === 'proposal') return false
  return typeof fd.math === 'string' && fd.math.trim().length > 0
}

/**
 * 列出当前画板上的题目卡片，按 F 编号顺序排列。
 * - F 编号来自共享 frameNumbers(elements)，与 canvas_read / summarize 完全一致（空框架照样占号，不重排）。
 * - 题目卡片判定与 problemTarget 一致：卡片内至少有一张题图（公式和函数图像不算）。
 * - 「已讲」完全从画布推导：卡片内存在代理画出的公式（author === 'agent' 且带 math，批注除外）。
 */
export function listProblemCards(rawElements: readonly ProblemSceneElement[]): ProblemCardItem[] {
  const numbers = frameNumbers(rawElements)
  if (numbers.size === 0) return []

  const frameById = new Map<string, ProblemSceneElement>()
  const imageCounts = new Map<string, number>()
  const formulaCounts = new Map<string, number>()
  const wrongCounts = new Map<string, number>()

  for (const el of rawElements) {
    if (el.isDeleted || isCanvasMarker(el)) continue
    if (isFrameKind(el.type) && numbers.has(el.id)) {
      frameById.set(el.id, el)
      continue
    }
    if (el.type !== 'image' || !el.frameId || !numbers.has(el.frameId)) continue
    if (isFormulaElement(el)) {
      if (isAgentFormula(el)) {
        if (isGradeMark(el)) {
          if (/^\s*\\times\b/.test(String(flyingdrawsData(el)?.math))) wrongCounts.set(el.frameId, (wrongCounts.get(el.frameId) ?? 0) + 1)
        } else formulaCounts.set(el.frameId, (formulaCounts.get(el.frameId) ?? 0) + 1)
      }
    } else if (isProblemImage(el)) {
      imageCounts.set(el.frameId, (imageCounts.get(el.frameId) ?? 0) + 1)
    }
  }

  const out: ProblemCardItem[] = []
  for (const [id, ref] of numbers.entries()) {
    const imageCount = imageCounts.get(id) ?? 0
    if (imageCount < 1) continue
    const frame = frameById.get(id)
    if (!frame) continue
    const formulaCount = formulaCounts.get(id) ?? 0
    const title = (typeof frame.name === 'string' ? frame.name.trim() : '') || '未命名卡片'
    const x = frame.width < 0 ? frame.x + frame.width : frame.x
    const y = frame.height < 0 ? frame.y + frame.height : frame.y
    out.push({
      id,
      ref,
      title,
      name: titleWithoutTopics(title) || title,
      topics: cardTopics(title),
      wrongMarks: wrongCounts.get(id) ?? 0,
      review: readReview(frame.customData),
      explained: formulaCount > 0,
      imageCount,
      formulaCount,
      x,
      y,
      width: Math.abs(frame.width),
      height: Math.abs(frame.height)
    })
  }
  return out
}

/** 从当前选区解析唯一对应的卡片 ID（直接选中卡片，或选中的元素都在同一张卡片里）。 */
export function selectedFrameIdOf(
  rawElements: readonly ProblemSceneElement[],
  selectedIds: readonly string[]
): string | null {
  if (!selectedIds.length) return null
  const picked = new Set(selectedIds)
  let found: string | null = null
  for (const el of rawElements) {
    if (el.isDeleted || !picked.has(el.id)) continue
    const fid = isFrameKind(el.type) ? el.id : el.frameId ?? null
    if (!fid) return null
    if (found && found !== fid) return null
    found = fid
  }
  return found
}

/**
 * 挑下一张未讲的题目卡片：
 * - 给 afterFrameId 时，从它之后严格往后找；
 * - 否则给 selectedFrameId 且在目录里时，从它开始（含它自己）往后找；
 * - 否则从第一张开始找；
 * - 跳过已讲卡片与 excludeIds，到末尾返回 null（不回绕）。
 */
export function pickNextProblemCard(
  cards: readonly ProblemCardItem[],
  opts?: {
    selectedFrameId?: string | null
    afterFrameId?: string | null
    excludeIds?: ReadonlySet<string>
  }
): ProblemCardItem | null {
  if (!cards.length) return null
  let start = 0
  if (opts?.afterFrameId) {
    const idx = cards.findIndex((c) => c.id === opts.afterFrameId)
    if (idx < 0 || idx + 1 >= cards.length) return null
    start = idx + 1
  } else if (opts?.selectedFrameId) {
    const idx = cards.findIndex((c) => c.id === opts.selectedFrameId)
    if (idx >= 0) start = idx
  }
  const exclude = opts?.excludeIds
  for (let i = start; i < cards.length; i += 1) {
    const card = cards[i]
    if (card.explained) continue
    if (exclude?.has(card.id)) continue
    return card
  }
  return null
}

/** 生成连讲队列：从当前选中卡片（未选则从第一张）起按顺序取最多 N 张未讲卡片，到末尾停止。 */
export function buildProblemQueue(
  cards: readonly ProblemCardItem[],
  opts?: { selectedFrameId?: string | null; count?: number }
): ProblemQueueTarget[] {
  const limit = clampQueueCount(opts?.count)
  const targets: ProblemQueueTarget[] = []
  let afterFrameId: string | null = null
  for (let i = 0; i < limit; i += 1) {
    const next = pickNextProblemCard(cards, afterFrameId ? { afterFrameId } : { selectedFrameId: opts?.selectedFrameId })
    if (!next) break
    targets.push({ frameId: next.id, ref: next.ref, title: next.title })
    afterFrameId = next.id
  }
  return targets
}

/** 统计从当前选中卡片（或开头）往后还有多少张未讲卡片。 */
export function remainingUnexplainedCount(
  cards: readonly ProblemCardItem[],
  selectedFrameId: string | null
): number {
  if (!cards.length) return 0
  let start = 0
  if (selectedFrameId) {
    const idx = cards.findIndex((c) => c.id === selectedFrameId)
    if (idx >= 0) start = idx
  }
  let n = 0
  for (let i = start; i < cards.length; i += 1) {
    if (!cards[i].explained) n += 1
  }
  return n
}
