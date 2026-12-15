// 乐观并发控制与画布场景辅助：元素指纹、短编号重映射（rebaseOps）、写串行队列与场景描述。
import { isFrameKind, type DrawOp } from '../shared/canvasPlan.ts'
import { buildGraph, describeGraph, frameMatches, type CanvasReadOptions, type SceneElement, type SceneFile, type SemanticGraph } from './semantic.ts'

export interface FingerprintElement extends SceneElement {
  boundElements?: readonly { id: string; type: string }[] | null
  strokeColor?: string
  backgroundColor?: string
  fillStyle?: string
  strokeStyle?: string
  strokeWidth?: number
  opacity?: number
  roughness?: number
  roundness?: { type: number; value?: number } | null
  locked?: boolean
  link?: string | null
  fontSize?: number
  fontFamily?: number
  lineHeight?: number
  textAlign?: string
  verticalAlign?: string
  autoResize?: boolean
  originalText?: string
  pressures?: readonly number[]
  simulatePressure?: boolean
}

const textFingerprint = (text: FingerprintElement | undefined) => text ? [
  text.text, text.originalText, text.strokeColor, text.opacity, text.fontSize, text.fontFamily,
  text.lineHeight, text.textAlign, text.verticalAlign, text.autoResize
] : null

/**
 * 计算每个元素的冲突检测指纹。
 * - 普通元素使用实际内容、几何和样式，提议连线增删反向绑定时不会造成冲突；
 * - 已绑定到节点的箭头（startBinding / endBinding）：拖动或缩放端点节点时 Excalidraw 会连带递增箭头及其文字坐标的 version，
 *   但箭头的连接关系、折点数、文字内容与样式并未被改动，不应误判冲突；真改了连线文字、样式、方向、折点或自由端坐标时指纹仍会变化。
 */
export function elementFingerprints(elements: readonly FingerprintElement[]): Map<string, string> {
  const boundTextByContainer = new Map<string, FingerprintElement>()
  const childrenByFrame = new Map<string, string[]>()
  for (const el of elements) {
    if (!el.isDeleted && el.type === 'text' && el.containerId) {
      boundTextByContainer.set(el.containerId, el)
    }
    if (!el.isDeleted && el.frameId) {
      const children = childrenByFrame.get(el.frameId) ?? []
      children.push(el.id)
      childrenByFrame.set(el.frameId, children)
    }
  }
  const out = new Map<string, string>()
  for (const el of elements) {
    if (el.isDeleted) continue
    const bt = boundTextByContainer.get(el.id)
    if (el.type === 'arrow' && (el.startBinding || el.endBinding)) {
      const pts = el.points && el.points.length >= 2 ? el.points : ([[0, 0], [el.width, el.height]] as const)
      const first = pts[0]
      const last = pts[pts.length - 1]
      const freeStart = el.startBinding ? '' : `${Math.round(el.x + first[0])},${Math.round(el.y + first[1])}`
      const freeEnd = el.endBinding ? '' : `${Math.round(el.x + last[0])},${Math.round(el.y + last[1])}`
      const labelSig = bt ? `${bt.text ?? ''}\0${bt.strokeColor ?? ''}\0${bt.fontSize ?? ''}` : ''
      out.set(
        el.id,
        [
          'bound-arrow',
          el.startBinding?.elementId ?? '',
          el.endBinding?.elementId ?? '',
          el.startArrowhead ?? '',
          el.endArrowhead ?? '',
          pts.length,
          freeStart,
          freeEnd,
          el.strokeColor ?? '',
          el.strokeStyle ?? '',
          el.strokeWidth ?? '',
          el.opacity ?? '',
          el.frameId ?? '',
          el.customData?.flyingdraws?.layer ?? '',
          labelSig
        ].join('|')
      )
    } else {
      const crop = el.crop
      out.set(el.id, JSON.stringify([
        el.type, el.x, el.y, el.width, el.height, el.angle ?? 0,
        el.strokeColor, el.backgroundColor, el.fillStyle, el.strokeStyle, el.strokeWidth, el.opacity,
        el.roughness, el.roundness?.type, el.roundness?.value, el.locked, el.link,
        el.name, el.groupIds, el.frameId, el.containerId, el.fileId, el.scale,
        crop && [crop.x, crop.y, crop.width, crop.height, crop.naturalWidth, crop.naturalHeight],
        el.startArrowhead, el.endArrowhead, el.points, el.pressures, el.simulatePressure,
        el.customData?.flyingdraws?.layer, textFingerprint(el.type === 'text' ? el : undefined), textFingerprint(bt),
        isFrameKind(el.type) ? childrenByFrame.get(el.id)?.sort() : undefined
      ]))
    }
  }
  return out
}

// agent 上一次读到的编号 → 现在的编号。
// N1 这类编号按阅读顺序排，画板一变就可能指向别的节点；这里用 agent 读的那个版本的对照表，
// 把指令里的旧编号换成同一个元素现在的编号。元素已经不在了的，记进 gone。
export function rebaseOps(
  ops: readonly DrawOp[],
  base: readonly { id: string; ref: string; label?: string | null; refs?: readonly string[] }[],
  graph: SemanticGraph
): { ops: DrawOp[]; gone: string[] } {
  const fresh = new Set(ops.flatMap((op) => (
    op.op === 'add_node' || ((op.op === 'add_image' || op.op === 'add_math') && typeof op.id === 'string') ? [String(op.id).trim()] : []
  )))
  const priorById = new Map(base.map((item) => [item.id, item]))
  const priorFrames = base.filter((item) => /^F\d+$/.test(item.id))
  const frameKeys = new Set(ops.flatMap((op) => op?.op === 'add_frame' && typeof op.id === 'string' ? [op.id.trim()] : []))
  const newFrameKeys = new Set<string>()
  const strokeGroups = new Map(graph.strokeGroups.map((group) => [group.id, group.refs]))
  // 元素 → 现在的编号。手绘分组只有在全部成员仍组成同一组时才重映射。
  const nowOf = new Map<string, string>()
  for (const n of graph.nodes) nowOf.set(n.ref, n.id)
  for (const n of graph.notes) nowOf.set(n.ref, n.id)
  for (const s of graph.strokes) nowOf.set(s.ref, s.id)
  for (const g of graph.strokeGroups) for (const ref of g.refs) nowOf.set(ref, g.id)
  for (const img of graph.images) nowOf.set(img.ref, img.id)
  const gone = new Set<string>()
  const fixFrame = (id: string | undefined, aliases?: ReadonlySet<string>): string | undefined => {
    if (typeof id !== 'string') return id
    const key = id.trim()
    if (aliases?.has(key)) return key
    const matches = frameMatches(priorFrames, key)
    const now = matches.length === 1 ? nowOf.get(matches[0].ref) : undefined
    if (now && /^F\d+$/.test(now)) return now
    // 标题也按 base_version 解析，避免改名后误命中新建的同名卡片。
    gone.add(key)
    return key
  }
  const fixTarget = (id: string | undefined): string | undefined => {
    const key = typeof id === 'string' ? id.trim() : ''
    if (/^F\d+$/.test(key)) return fixFrame(id)
    const title = !fresh.has(key) && !priorById.has(key) && !nowOf.has(key) && frameMatches(priorFrames, key).length
    return title ? fixFrame(id) : fix(id)
  }
  const fix = <T>(id: T): T => {
    if (typeof id !== 'string') return id
    const key = id.trim()
    const prior = fresh.has(key) ? undefined : priorById.get(key)
    if (!prior) return key as T
    const now = nowOf.get(prior.ref)
    const refs = prior.refs
    if (!now || (refs && refs.length > 1 && (
      strokeGroups.get(now)?.length !== refs.length || refs.some((ref) => nowOf.get(ref) !== now)
    ))) {
      gone.add(prior.id)
      return key as T
    }
    return now as T
  }
  const out = ops.map((op): DrawOp => {
    if (!op || typeof op !== 'object') return op
    switch (op.op) {
      case 'add_frame': {
        const after = fixFrame(op.after, newFrameKeys)
        if (typeof op.id === 'string' && op.id.trim()) newFrameKeys.add(op.id.trim())
        return after === undefined ? op : { ...op, after }
      }
      case 'add_node':
        return op.frame === undefined ? op : { ...op, frame: fixFrame(op.frame, frameKeys) }
      case 'add_edge':
      case 'update_edge':
      case 'delete_edge':
        return { ...op, from: fix(op.from), to: fix(op.to) }
      case 'add_text':
      case 'add_image':
      case 'add_math':
        return {
          ...op, ...(op.near !== undefined ? { near: fixTarget(op.near) } : {}),
          ...(op.frame !== undefined ? { frame: fixFrame(op.frame, frameKeys) } : {})
        }
      case 'move':
        return { ...op, id: fixTarget(op.id)!, ...(op.near !== undefined ? { near: fixTarget(op.near) } : {}) }
      case 'delete_node':
      case 'delete_image':
        return { ...op, id: fixTarget(op.id)! }
      case 'update_frame':
        return { ...op, frame: fixFrame(op.frame)! }
      case 'update_node':
      case 'update_text':
      case 'delete_text':
      case 'delete_strokes':
        return { ...op, id: fix(op.id) }
      case 'set_style':
        return { ...op, id: fix(op.id), from: fix(op.from), to: fix(op.to) }
      case 'trace_image':
      case 'review_page':
        return { ...op, image: fix(op.image) }
      default:
        return op
    }
  })
  return { ops: out, gone: [...gone] }
}

export function abortError(): Error {
  return Object.assign(new Error('request aborted'), { name: 'AbortError' })
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

export function createWriteSerializer() {
  let chain: Promise<unknown> = Promise.resolve()
  const run = <T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) return Promise.reject(abortError())
    const step = () => {
      throwIfAborted(signal)
      return fn()
    }
    const pending = chain.then(step, step)
    chain = pending.catch(() => undefined)
    if (!signal) return pending
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(abortError())
      signal.addEventListener('abort', onAbort, { once: true })
      pending.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        }
      )
    })
  }
  return {
    run,
    get chain() {
      return chain
    }
  }
}

export const SHORT_ID_RE = /^[NTSIF]\d+$/

export function collectShortIdRefs(ops: readonly DrawOp[]): string[] {
  const newNodeIds = new Set<string>()
  for (const op of ops) {
    if (op && typeof op === 'object' && (op.op === 'add_node' || op.op === 'add_image' || op.op === 'add_math')) {
      const key = String(op.id ?? '').trim()
      if (key) newNodeIds.add(key)
    }
  }
  const refs = new Set<string>()
  const addIfShort = (raw: unknown) => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (SHORT_ID_RE.test(trimmed) && !newNodeIds.has(trimmed)) refs.add(trimmed)
  }
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue
    switch (op.op) {
      case 'add_frame':
        addIfShort(op.after)
        break
      case 'add_node':
      case 'update_frame':
        addIfShort(op.frame)
        break
      case 'add_edge':
      case 'update_edge':
      case 'delete_edge':
        addIfShort(op.from)
        addIfShort(op.to)
        break
      case 'add_text':
      case 'add_image':
      case 'add_math':
        addIfShort(op.near)
        addIfShort(op.frame)
        break
      case 'move':
        addIfShort(op.id)
        addIfShort(op.near)
        break
      case 'update_node':
      case 'delete_node':
      case 'delete_image':
      case 'update_text':
      case 'delete_text':
      case 'delete_strokes':
        addIfShort(op.id)
        break
      case 'set_style':
        addIfShort(op.id)
        addIfShort(op.from)
        addIfShort(op.to)
        break
      case 'trace_image':
      case 'review_page':
        addIfShort(op.image)
        break
    }
  }
  return [...refs]
}

export function unrecordedShortIdConflictMessage(
  ops: readonly DrawOp[],
  base: number,
  ver: number,
  hasRecord: boolean
): string | null {
  if (base === ver || hasRecord || !ops.length) return null
  if (!collectShortIdRefs(ops).length) return null
  return Number.isFinite(base)
    ? `The canvas has no record of version ${base} (the app may have restarted, or that read is too old), so node ids like N1 cannot be trusted.`
    : 'These ops refer to or modify elements already on the canvas, so base_version is required.'
}

export type SceneDescribeInput = string | { elements?: unknown[]; files?: Record<string, unknown> | null }

export function describeSceneData(
  sceneInput: SceneDescribeInput,
  ver: number,
  opts: { format: string; image: 'auto' | 'always' | 'never' } & CanvasReadOptions,
  png: string | null,
  boardId: string,
  viewer: string | null = null,
  precomputedGraph?: SemanticGraph
) {
  const scene = (typeof sceneInput === 'string' ? JSON.parse(sceneInput) : sceneInput) as {
    elements?: FingerprintElement[]
    files?: Record<string, SceneFile> | null
  }
  const elements = (scene.elements ?? []) as FingerprintElement[]
  const graph = precomputedGraph ?? buildGraph(elements as SceneElement[], scene.files ?? null)
  const { summary: text, graph: view } = describeGraph(graph, { board: boardId, version: ver, viewer }, opts)
  let summary = text
  const wantImage = opts.image === 'always' || (opts.image === 'auto' && view.needsImage)
  const attached = wantImage && Boolean(png)
  if (view.needsImage) {
    summary += attached
      ? '\n提示：有文字描述不了的内容（手写、涂鸦、图片或线条），已附画布截图。'
      : '\n提示：有文字描述不了的内容（手写、涂鸦、图片或线条），需要的话用 image: "always" 再读一次拿截图。'
  }
  return {
    elements,
    graph,
    result: {
      board: boardId,
      version: ver,
      summary,
      graph: opts.format === 'graph' ? view : undefined,
      needs_image: view.needsImage,
      image_png_base64: attached ? png : null
    }
  }
}
