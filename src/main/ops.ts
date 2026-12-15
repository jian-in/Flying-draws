// agent 的绘图指令（ops）→ 一份"绘图计划"：每个新元素的 id、位置、大小都在这里定好。
// 纯函数，不依赖 Electron。页面拿到计划后只负责把它变成 Excalidraw 元素。
//
// 新增：add_node、add_edge、add_text、add_image（add_math 先由 imageOps.ts 排版成图片）；trace_image 把一张图里的内容照原样转成可编辑元素。
// 改动：move、update_node、delete_node、delete_image、update_edge、delete_edge、update_text、delete_text、delete_strokes、set_style。
// 改动可以用在任何人画的东西上（用户的、别的 agent 的都行）；还在等用户确认的提议除外。
// 排版：这一批里没指定坐标的新节点交给 dagre 排成一块，整块放在已有内容下方；
// 题目卡片连同成员移动，内容超出卡片时扩框并避开相邻卡片。
import dagre from '@dagrejs/dagre'
// 带 .ts 后缀：单元测试是用 node 直接跑这些文件的，node 不会自己补后缀
import { AGENT_FONT_SIZE } from '../shared/agentText.ts'
import { AUTO_TEXT_MAX_W, containerHeightFor, containerWidthFor, exitPoint, type Bbox, type ShapeBox } from '../shared/geometry.ts'
import { FRAME_GAP, FRAME_PAD, frameLayoutStamp, frameMemberIds, isFrameKind, layoutFrameBoxes, placeFrameBox } from '../shared/canvasPlan.ts'
import type {
  AddFrameOp,
  AddImageOp,
  AddMathOp,
  Direction,
  DrawOp,
  DrawPlan,
  ImagePlacement,
  ImageSource,
  MoveSide,
  NodeShape,
  PendingChanges,
  PlannedEdge,
  PlannedFrame,
  PlannedImage,
  PlannedLine,
  PlannedMarker,
  PlannedMove,
  PlannedMoveGhost,
  PlannedNode,
  PlannedReroute,
  PlannedStyle,
  PlannedText,
  ReviewPageOp,
  StyleProps,
  TraceElement,
  TraceImageOp
} from '../shared/canvasPlan.ts'
import { elementAt, tasteOpinion } from '../shared/pageReview.ts'
import { bboxOf, frameMatches, isMarker, type SceneElement, type SemanticGraph } from './semantic.ts'
import {
  SHORT_ID_RE,
  abortError,
  collectShortIdRefs,
  createWriteSerializer,
  describeSceneData,
  elementFingerprints,
  rebaseOps,
  throwIfAborted,
  unrecordedShortIdConflictMessage,
  type FingerprintElement,
  type SceneDescribeInput
} from './opsRebase.ts'
import { toProposalPlan } from './opsProposal.ts'

export type {
  AddImageOp,
  AddMathOp,
  Direction,
  DrawOp,
  DrawPlan,
  FingerprintElement,
  ImagePlacement,
  ImageSource,
  MoveSide,
  NodeShape,
  PendingChanges,
  PlannedEdge,
  PlannedImage,
  PlannedLine,
  PlannedMarker,
  PlannedMove,
  PlannedMoveGhost,
  PlannedNode,
  PlannedReroute,
  PlannedStyle,
  PlannedText,
  SceneDescribeInput,
  StyleProps,
  TraceElement,
  TraceImageOp
}

export {
  abortError,
  collectShortIdRefs,
  createWriteSerializer,
  describeSceneData,
  elementFingerprints,
  rebaseOps,
  throwIfAborted,
  toProposalPlan,
  unrecordedShortIdConflictMessage
}

export const MODIFY_OPS = ['move', 'update_node', 'update_frame', 'delete_node', 'delete_image', 'update_edge', 'delete_edge', 'update_text', 'delete_text', 'delete_strokes', 'set_style']

export class OpsError extends Error {}

const NODE_MIN_W = 120
const NODE_H = 60
const NODE_SEP = 50 // 同一层里相邻节点的间距
const RANK_SEP = 70 // 相邻两层的间距（连线上有文字时 dagre 会再加宽）
const BLOCK_GAP = 100 // 新画的一块离已有内容多远
const EDGE_GAP = 8 // 箭头端点离节点轮廓多远
const TEXT_GAP = 14
const FRAME_FLOW_GAP = 60 // 卡片里连着线的两个节点之间的距离：箭头两端离边框各留约 8px，实际箭身约 44px，看得清
const LINE_HEIGHT = 1.25
const BOUND_TEXT_INSET = 10 // Excalidraw 0.18.1 的绑定文字四边各留 5px
const START: [number, number] = [100, 100] // 空画板上新内容的左上角

// 估算一段文字的宽度：中日韩文字按一个字号宽，其他按 0.6 个字号。
// 只用来定节点大小和给排版留空，页面里真正的文字尺寸由 Excalidraw 量。
export function estimateTextWidth(text: string, fontSize = AGENT_FONT_SIZE): number {
  let longest = 0
  for (const line of text.split('\n')) {
    let w = 0
    for (const ch of line) w += /[⺀-鿿가-힯＀-￯]/.test(ch) ? fontSize : fontSize * 0.6
    if (w > longest) longest = w
  }
  return Math.ceil(longest)
}

function textSize(text: string, fontSize = AGENT_FONT_SIZE): { w: number; h: number } {
  return { w: estimateTextWidth(text, fontSize), h: Math.ceil(text.split('\n').length * fontSize * LINE_HEIGHT) }
}

function nodeSize(shape: NodeShape, label: string | null): { w: number; h: number } {
  const t = textSize(label ?? '')
  return {
    w: containerWidthFor(shape, t.w, NODE_MIN_W),
    h: containerHeightFor(shape, t.h, NODE_H)
  }
}

type Box = ShapeBox
export { exitPoint }

// ---------- 给新画的一块找落笔的位置 ----------

const PLACE_MARGIN = 30 // 新的一块和已有内容之间至少留这么宽
const PLACE_STEP = 40

const rotatedBbox = (box: Bbox, angle: unknown): Bbox => {
  if (typeof angle !== 'number' || !angle) return box
  const cos = Math.abs(Math.cos(angle))
  const sin = Math.abs(Math.sin(angle))
  const w = box.w * cos + box.h * sin
  const h = box.w * sin + box.h * cos
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h }
}

const overlaps = (a: Bbox, b: Bbox, margin = 0): boolean =>
  a.x < b.x + b.w + margin && a.x + a.w + margin > b.x && a.y < b.y + b.h + margin && a.y + a.h + margin > b.y

const inside = ([x, y]: [number, number], box: Bbox): boolean =>
  x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h

// align：center（默认）和锚点居中对齐；start 放在上下时左对齐、放在左右时顶对齐（公式一步步往下排时用）
export function placeBeside(
  size: { w: number; h: number },
  anchor: Bbox,
  side: MoveSide,
  gap: number,
  obstacles: readonly Bbox[],
  align: 'center' | 'start' = 'center'
): { x: number; y: number; adjusted: boolean } {
  const center = centerOf(anchor)
  const others = obstacles.filter((box) => !inside(center, box))
  const horizontal = side === 'right' || side === 'left'
  const sign = side === 'right' || side === 'below' ? 1 : -1
  const start = align === 'start'
  const x = side === 'right' ? anchor.x + anchor.w + gap : side === 'left' ? anchor.x - size.w - gap : start ? anchor.x : center[0] - size.w / 2
  const y = side === 'below' ? anchor.y + anchor.h + gap : side === 'above' ? anchor.y - size.h - gap : start ? anchor.y : center[1] - size.h / 2
  const free = (x: number, y: number) => !others.some((box) => overlaps({ x, y, ...size }, box, DETOUR_PAD))
  if (free(x, y)) return { x, y, adjusted: false }
  for (let k = 1; k <= 10; k++) {
    for (const offset of [PLACE_STEP * k, -PLACE_STEP * k]) {
      const nx = x + (horizontal ? 0 : offset)
      const ny = y + (horizontal ? offset : 0)
      if (free(nx, ny)) return { x: nx, y: ny, adjusted: true }
    }
  }
  for (let k = 1; k <= 8; k++) {
    const offset = PLACE_STEP * k * sign
    const nx = x + (horizontal ? offset : 0)
    const ny = y + (horizontal ? 0 : offset)
    if (free(nx, ny)) return { x: nx, y: ny, adjusted: true }
  }
  const bottom = others.reduce((max, box) => Math.max(max, box.y + box.h), anchor.y + anchor.h)
  const [nx, ny] = placeBlock(size, others, {
    anchors: [anchor],
    direction: horizontal ? 'right' : 'down',
    fallback: [center[0] - size.w / 2, bottom + BLOCK_GAP]
  })
  return { x: nx, y: ny, adjusted: true }
}

// 新的一块放哪儿，返回它的左上角。
// - 连着已有节点：紧挨着那些节点放。先试顺着排版方向的那一侧（横排试右边，竖排试下面），被占了试另一侧，
//   两侧都被占就从正下方一路往下找到第一处空位，不再一律甩到整张画布的最底下。
// - 不连已有节点：知道用户当前的视野时，放进视野里第一处放得下的空位；
//   视野里放不下，就放在视野这一竖条里已有内容的下面。不知道视野时退回老办法：所有内容的最下方。
export function placeBlock(
  size: { w: number; h: number },
  obstacles: readonly Bbox[],
  opts: { anchors?: readonly Bbox[]; direction?: Direction; view?: Bbox | null; fallback: [number, number] }
): [number, number] {
  const free = (r: Bbox): boolean => !obstacles.some((o) => overlaps(r, o, PLACE_MARGIN))
  const anchors = opts.anchors ?? []
  if (anchors.length) {
    const x0 = Math.min(...anchors.map((a) => a.x))
    const y0 = Math.min(...anchors.map((a) => a.y))
    const x1 = Math.max(...anchors.map((a) => a.x + a.w))
    const y1 = Math.max(...anchors.map((a) => a.y + a.h))
    // 中线按各个节点中心的平均算，和原来「对齐到这些节点正下方」的算法一致
    const cx = anchors.reduce((sum, a) => sum + a.x + a.w / 2, 0) / anchors.length
    const cy = anchors.reduce((sum, a) => sum + a.y + a.h / 2, 0) / anchors.length
    const reach = BLOCK_GAP - PLACE_MARGIN - 1 // 检查空位时把到节点之间的那段过道也算上，免得连线从别的东西上压过去
    const below = { x: cx - size.w / 2, y: y1 + BLOCK_GAP, w: size.w, h: size.h }
    const right = { x: x1 + BLOCK_GAP, y: cy - size.h / 2, w: size.w, h: size.h }
    const belowFree = free({ ...below, y: below.y - reach, h: below.h + reach })
    const rightFree = free({ ...right, x: right.x - reach, w: right.w + reach })
    const order = opts.direction === 'down' ? (['below', 'right'] as const) : (['right', 'below'] as const)
    for (const side of order) {
      if (side === 'below' && belowFree) return [below.x, below.y]
      if (side === 'right' && rightFree) return [right.x, right.y]
    }
    for (let i = 1; i <= 400; i++) {
      const y = below.y + i * PLACE_STEP
      if (free({ ...below, y })) return [below.x, y]
    }
    return opts.fallback
  }

  const view = opts.view
  if (view && view.w > 0 && view.h > 0) {
    if (size.w <= view.w && size.h <= view.h) {
      for (let y = view.y; y + size.h <= view.y + view.h; y += PLACE_STEP) {
        for (let x = view.x; x + size.w <= view.x + view.w; x += PLACE_STEP) {
          if (free({ x, y, w: size.w, h: size.h })) return [x, y]
        }
      }
    }
    const column = obstacles.filter((o) => o.x < view.x + view.w && o.x + o.w > view.x)
    return [view.x, column.length ? Math.max(...column.map((o) => o.y + o.h)) + BLOCK_GAP : view.y]
  }
  return opts.fallback
}

// 单锚点扇出时保留 dagre 的兄弟间距，平移整组试位。已有分支不能被新的一组盖住。
function placeFanOut(
  anchor: Bbox, block: Bbox, leaves: readonly Bbox[], notes: readonly Bbox[], obstacles: readonly Bbox[],
  previousRoutes: readonly [number, number][][], direction: Direction, gap: number
): [number, number] | null {
  const start = centerOf(anchor)
  const blockers = obstacles.filter(box => !inside(start, box))
  const cx = start[0] - block.w / 2
  const cy = start[1] - block.h / 2
  const right = anchor.x + anchor.w + gap
  const left = anchor.x - gap - block.w
  const below = anchor.y + anchor.h + gap
  const above = anchor.y - gap - block.h
  for (let step = 0; step <= 12; step++) {
    for (const offset of step ? [-step * PLACE_STEP, step * PLACE_STEP] : [0]) {
      const horizontal: [number, number][] = [[right, cy + offset], [left, cy + offset]]
      const vertical: [number, number][] = [[cx + offset, below], [cx + offset, above]]
      for (const [x, y] of direction === 'right' ? [...horizontal, ...vertical] : [...vertical, ...horizontal]) {
        const candidate = { x, y, w: block.w, h: block.h }
        if (obstacles.some(box => overlaps(candidate, box, PLACE_MARGIN))) continue
        if (previousRoutes.some(points => points.some((p, i) => i > 0 && segmentHits(points[i - 1], p, candidate, DETOUR_PAD)))) continue
        const shift = (box: Bbox) => ({ ...box, x: x + box.x - block.x, y: y + box.y - block.y })
        const slots = leaves.map(shift)
        const noteBoxes = notes.map(shift)
        if (slots.every(slot => {
          const end = centerOf(slot)
          return !blockers.some(box => segmentHits(start, end, box, DETOUR_PAD))
            && !noteBoxes.some(box => segmentHits(start, end, box, DETOUR_PAD))
            && !slots.some(other => other !== slot && segmentHits(start, end, other, DETOUR_PAD))
        })) return [x, y]
      }
    }
  }
  return null
}

// 线段有没有穿过一个框（Liang–Barsky）
function segmentHits(a: [number, number], b: [number, number], box: Bbox, pad = 0): boolean {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  let t0 = 0
  let t1 = 1
  const edges: [number, number][] = [
    [-dx, a[0] - (box.x - pad)],
    [dx, box.x + box.w + pad - a[0]],
    [-dy, a[1] - (box.y - pad)],
    [dy, box.y + box.h + pad - a[1]]
  ]
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return false
      continue
    }
    const t = q / p
    if (p < 0) {
      if (t > t1) return false
      if (t > t0) t0 = t
    } else {
      if (t < t0) return false
      if (t < t1) t1 = t
    }
  }
  return true
}

const DETOUR_PAD = 12
const DETOUR_STEP = 20

// 两个节点之间的直线如果会压到别的东西，给它加一个拐点绕开：在线段中点的垂直方向上，
// 往两边由近到远地试，取第一处让两段线都不压东西的位置。绕不开就返回 null，照旧画直线。
export function detourPoint(a: [number, number], b: [number, number], obstacles: readonly Bbox[]): [number, number] | null {
  // 起点或终点落在里面的框不算障碍：那是这两个节点自己，或者圈着它们的大框
  const others = obstacles.filter((o) => !inside(a, o) && !inside(b, o))
  const blocked = (p: [number, number], q: [number, number]) => others.some((o) => segmentHits(p, q, o, DETOUR_PAD))
  if (!blocked(a, b)) return null
  const len = Math.hypot(b[0] - a[0], b[1] - a[1])
  if (len < 1) return null
  const nx = -(b[1] - a[1]) / len
  const ny = (b[0] - a[0]) / len
  const mx = (a[0] + b[0]) / 2
  const my = (a[1] + b[1]) / 2
  for (let d = DETOUR_STEP * 2; d <= 800; d += DETOUR_STEP) {
    for (const sign of [1, -1]) {
      const p: [number, number] = [mx + nx * d * sign, my + ny * d * sign]
      if (!blocked(a, p) && !blocked(p, b)) return p
    }
  }
  return null
}

/**
 * 小幅绕行保留单拐点。单拐点超过一个块间距时，先找偏移更小的双拐点走廊。
 */
export function detourPath(a: [number, number], b: [number, number], obstacles: readonly Bbox[]): [number, number][] {
  const single = detourPoint(a, b, obstacles)
  const singleOffset = single ? Math.hypot(single[0] - (a[0] + b[0]) / 2, single[1] - (a[1] + b[1]) / 2) : Infinity
  if (single && singleOffset <= BLOCK_GAP) return [single]
  const others = obstacles.filter((o) => !inside(a, o) && !inside(b, o))
  const blocked = (p: [number, number], q: [number, number]) => others.some((o) => segmentHits(p, q, o, DETOUR_PAD))
  if (!blocked(a, b)) return []
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const len = Math.hypot(dx, dy)
  if (len < 1) return []
  const nx = -dy / len
  const ny = dx / len
  for (let d = DETOUR_STEP * 2; d <= 800 && d < singleOffset; d += DETOUR_STEP) {
    for (const [t1, t2] of [[0.2, 0.8], [0.05, 0.95]] as const) {
      for (const sign of [1, -1]) {
        const p1: [number, number] = [a[0] + dx * t1 + nx * d * sign, a[1] + dy * t1 + ny * d * sign]
        const p2: [number, number] = [a[0] + dx * t2 + nx * d * sign, a[1] + dy * t2 + ny * d * sign]
        if (!blocked(a, p1) && !blocked(p1, p2) && !blocked(p2, b)) return [p1, p2]
      }
    }
  }
  return single ? [single] : []
}

function centerOf(b: Bbox): [number, number] {
  return [b.x + b.w / 2, b.y + b.h / 2]
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function cleanLabel(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

const COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i
const SIZE_MIN = 20
const SIZE_MAX = 4000

// 校验 set_style 里的样式，只留下真正给了的那几项
function styleProps(op: StyleProps, where: string): Omit<PlannedStyle, 'elementId'> {
  const out: Omit<PlannedStyle, 'elementId'> = {}
  if (op.color !== undefined) {
    if (typeof op.color !== 'string' || !COLOR_RE.test(op.color)) throw new OpsError(`${where}: "color" must be a hex color like "#e03131"`)
    out.color = op.color.toLowerCase()
  }
  if (op.fill !== undefined) {
    if (typeof op.fill !== 'string' || (op.fill !== 'transparent' && !COLOR_RE.test(op.fill))) {
      throw new OpsError(`${where}: "fill" must be a hex color like "#ffec99", or "transparent"`)
    }
    out.fill = op.fill.toLowerCase()
  }
  if (op.shape !== undefined) {
    if (!['rectangle', 'ellipse', 'diamond'].includes(op.shape)) throw new OpsError(`${where}: unknown shape "${String(op.shape)}"`)
    out.shape = op.shape
  }
  const size = (v: unknown, name: string): number | undefined => {
    if (v === undefined) return undefined
    if (!isFiniteNumber(v) || v < SIZE_MIN || v > SIZE_MAX) throw new OpsError(`${where}: "${name}" must be a number between ${SIZE_MIN} and ${SIZE_MAX}`)
    return Math.round(v)
  }
  const w = size(op.width, 'width')
  const h = size(op.height, 'height')
  if (w !== undefined) out.w = w
  if (h !== undefined) out.h = h
  if (!Object.keys(out).length) throw new OpsError(`${where}: set_style needs at least one of color, fill, shape, width, height`)
  return out
}

function optionalCoords(x: unknown, y: unknown, where: string): { x: number; y: number } | null {
  const hasX = x !== undefined && x !== null
  const hasY = y !== undefined && y !== null
  if (hasX !== hasY) throw new OpsError(`${where}: x and y must be provided together`)
  if (!hasX) return null
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) throw new OpsError(`${where}: x and y must be finite numbers`)
  return { x, y }
}

const MOVE_LIMIT = 1e6
const MOVE_SIDES: readonly MoveSide[] = ['right', 'left', 'below', 'above']
type MovePosition =
  | { mode: 'absolute'; x: number; y: number }
  | { mode: 'relative'; dx: number; dy: number }
  | { mode: 'near'; near: string; side: MoveSide; gap: number }

function moveNumber(value: unknown, field: string, where: string): number {
  if (!isFiniteNumber(value) || Math.abs(value) > MOVE_LIMIT) {
    throw new OpsError(`${where}: ${field} must be a finite number between -${MOVE_LIMIT} and ${MOVE_LIMIT}`)
  }
  return value
}

function movePosition(op: Extract<DrawOp, { op: 'move' }>, where: string): MovePosition {
  const absolute = op.x !== undefined || op.y !== undefined
  const relative = op.dx !== undefined || op.dy !== undefined
  const near = op.near !== undefined
  if (Number(absolute) + Number(relative) + Number(near) !== 1) {
    throw new OpsError(`${where}: move needs exactly one of x/y, dx/dy, or near`)
  }
  if (near) {
    if (typeof op.near !== 'string' || !op.near.trim()) throw new OpsError(`${where}: near must be a non-empty id`)
    const side = op.side === undefined ? 'right' : op.side
    if (!MOVE_SIDES.includes(side)) throw new OpsError(`${where}: side must be right, left, below, or above`)
    const gap = op.gap === undefined ? 40 : op.gap
    if (!isFiniteNumber(gap) || gap < 0 || gap > 400) throw new OpsError(`${where}: gap must be a finite number between 0 and 400`)
    return { mode: 'near', near: op.near.trim(), side, gap }
  }
  if (op.side !== undefined || op.gap !== undefined) throw new OpsError(`${where}: side and gap require near`)
  if (absolute) {
    if (op.x === undefined || op.y === undefined) throw new OpsError(`${where}: x and y must be provided together`)
    return { mode: 'absolute', x: moveNumber(op.x, 'x', where), y: moveNumber(op.y, 'y', where) }
  }
  return {
    mode: 'relative',
    dx: op.dx === undefined ? 0 : moveNumber(op.dx, 'dx', where),
    dy: op.dy === undefined ? 0 : moveNumber(op.dy, 'dy', where)
  }
}

const IMAGE_SIZE_MIN = 4
const IMAGE_SIZE_MAX = 8000
const IMAGE_GAP = 24

type ImagePosition =
  | { mode: 'absolute'; x: number; y: number }
  | { mode: 'near'; near: string; side: MoveSide; gap: number }
  | { mode: 'loose' }

function imagePosition(op: ImagePlacement, where: string): ImagePosition {
  const coords = optionalCoords(op.x, op.y, where)
  const near = typeof op.near === 'string' ? op.near.trim() : ''
  if (op.near !== undefined && !near) throw new OpsError(`${where}: near must be a non-empty id`)
  if (coords && near) throw new OpsError(`${where}: give either x and y, or near, not both`)
  if (!near && (op.side !== undefined || op.gap !== undefined)) throw new OpsError(`${where}: side and gap require near`)
  if (coords) return { mode: 'absolute', x: moveNumber(coords.x, 'x', where), y: moveNumber(coords.y, 'y', where) }
  if (!near) return { mode: 'loose' }
  const side = op.side === undefined ? 'below' : op.side
  if (!MOVE_SIDES.includes(side)) throw new OpsError(`${where}: side must be right, left, below, or above`)
  const gap = op.gap === undefined ? IMAGE_GAP : op.gap
  if (!isFiniteNumber(gap) || gap < 0 || gap > 400) throw new OpsError(`${where}: gap must be a finite number between 0 and 400`)
  return { mode: 'near', near, side, gap }
}

// 画布上的显示尺寸：只给宽或高时按原图比例算另一边，都不给就用 source 的默认尺寸
function imageDisplaySize(op: AddImageOp, source: ImageSource, where: string): { w: number; h: number } {
  const dim = (v: unknown, name: string): number | undefined => {
    if (v === undefined || v === null) return undefined
    if (!isFiniteNumber(v) || v < IMAGE_SIZE_MIN || v > IMAGE_SIZE_MAX) {
      throw new OpsError(`${where}: "${name}" must be a number between ${IMAGE_SIZE_MIN} and ${IMAGE_SIZE_MAX}`)
    }
    return v
  }
  const width = dim(op.width, 'width')
  const height = dim(op.height, 'height')
  const ratio = source.w / source.h
  const round = (v: number) => Math.max(1, Math.round(v * 10) / 10)
  if (width !== undefined && height !== undefined) return { w: round(width), h: round(height) }
  if (width !== undefined) return { w: round(width), h: round(width / ratio) }
  if (height !== undefined) return { w: round(height * ratio), h: round(height) }
  return { w: round(source.w), h: round(source.h) }
}

function frameDraft(op: AddFrameOp, elementId: string, where: string): PlannedFrame {
  const key = cleanLabel(op.id)
  const title = cleanLabel(op.title)
  if (!title) throw new OpsError(`${where}: add_frame needs a title`)
  if (op.id !== undefined && (!key || SHORT_ID_RE.test(key))) throw new OpsError(`${where}: give add_frame a name that is different from a canvas short id`)
  const coords = optionalCoords(op.x, op.y, where)
  if (coords && (op.after !== undefined || op.side !== undefined)) throw new OpsError(`${where}: give either x/y or after/side`)
  if (op.side !== undefined && op.side !== 'right' && op.side !== 'below') throw new OpsError(`${where}: side must be right or below`)
  const w = op.width ?? 640
  const h = op.height ?? 320
  if (!isFiniteNumber(w) || !isFiniteNumber(h) || w < 1 || h < 1 || w > 8000 || h > 8000) {
    throw new OpsError(`${where}: frame width and height must be between 1 and 8000`)
  }
  return { key, elementId, title, x: coords ? moveNumber(coords.x, 'x', where) : 0, y: coords ? moveNumber(coords.y, 'y', where) : 0, w, h }
}

interface MoveTarget {
  id: string
  kind: PlannedMove['kind']
  elementIds: string[]
  bbox: Bbox
  proposed: boolean
}

function moveTargets(graph: SemanticGraph): MoveTarget[] {
  const single = (item: { id: string; ref: string; bbox: Bbox; proposed?: boolean }, kind: PlannedMove['kind']): MoveTarget =>
    ({ id: item.id, kind, elementIds: [item.ref], bbox: item.bbox, proposed: item.proposed ?? false })
  return [
    ...graph.nodes.filter((node) => node.kind !== 'line').map((node) => single(node, isFrameKind(node.kind) ? 'frame' : 'node')),
    ...graph.notes.map((note) => single(note, 'text')),
    ...graph.strokes.map((stroke) => single(stroke, 'strokes')),
    ...graph.strokeGroups.map((group): MoveTarget => ({ ...group, elementIds: group.refs, kind: 'strokes', proposed: false })),
    ...graph.images.map((image) => single(image, 'image'))
  ]
}

// fontSize：改字时保留节点原来的字号，没写过字的才用默认的
function resizedNodeBox(old: Box, style: PlannedStyle | undefined, update: DrawPlan['updates'][number] | undefined, fontSize = AGENT_FONT_SIZE): Box {
  const shape = style?.shape ?? old.shape
  const label = update?.label
  const autoWidth = label && (!update.relayout || shape !== old.shape)
    ? containerWidthFor(shape, Math.min(estimateTextWidth(label, fontSize), AUTO_TEXT_MAX_W), NODE_MIN_W)
    : old.w
  const w = style?.w ?? Math.max(old.w, autoWidth)
  // 估算文字按 Excalidraw 的有效内宽折行后所需的高度。
  const innerScale = shape === 'diamond' ? 0.5 : shape === 'ellipse' ? Math.SQRT1_2 : 1
  const innerWidth = Math.max(1, Math.round(w * innerScale) - BOUND_TEXT_INSET)
  const lineCount = label ? label.split('\n').reduce((sum, line) => {
    const lines = Math.min(Array.from(line).length, Math.ceil(estimateTextWidth(line, fontSize) / innerWidth))
    return sum + Math.max(1, lines)
  }, 0) : 0
  const minHeight = Math.round((lineCount * fontSize * LINE_HEIGHT + BOUND_TEXT_INSET) / innerScale)
  const h = style?.h ?? (label ? Math.max(old.h, NODE_H, minHeight) : old.h)
  return { x: old.x + (old.w - w) / 2, y: old.y + (old.h - h) / 2, w, h, shape }
}

function routeBetween(from: Box, to: Box, obstacles: readonly Bbox[], bends: [number, number][] = []): Omit<PlannedReroute, 'arrowId'> {
  const start = centerOf(from)
  const end = centerOf(to)
  const route = [start, ...bends, end]
  const nextPoints = route.slice(1)
  const clear = bends.length > 0 && !obstacles.some((box) => !inside(start, box) && !inside(end, box)
    && nextPoints.some((point, i) => segmentHits(route[i], point, box, DETOUR_PAD)))
  const mid = clear ? bends : detourPath(start, end, obstacles)
  const [x, y] = exitPoint(from, ...(mid[0] ?? end), EDGE_GAP)
  const exit = exitPoint(to, ...(mid[mid.length - 1] ?? start), EDGE_GAP)
  return { x, y, points: [[0, 0], ...[...mid, exit].map(([px, py]): [number, number] => [px - x, py - y])] }
}

export function planOps(
  ops: readonly DrawOp[],
  graph: SemanticGraph,
  newId: () => string,
  opts: { direction?: Direction; view?: Bbox | null; elements?: readonly SceneElement[] } = {} // elements 提供手绘成员与箭头的底层信息
): DrawPlan {
  if (!Array.isArray(ops) || ops.length === 0) throw new OpsError('ops must be a non-empty array')
  const direction: Direction = opts.direction === 'down' ? 'down' : 'right'
  const frameFlow = opts.direction // 只有代理明确给了方向，卡片里的新节点才横排或竖排成流程；没给时从上往下堆

  // 已有节点：agent 用上一次读到的短编号（N1、N2……）引用
  const existing = new Map(graph.nodes.map((n) => [n.id, n]))
  const rawById = new Map(opts.elements?.filter((el) => !el.isDeleted).map((el) => [el.id, el]))
  const existingFrames = graph.nodes.filter((node) => isFrameKind(node.kind))
  const frameRefs = new Set(existingFrames.map((frame) => frame.ref))
  const frameDrafts = new Map<number, PlannedFrame>()
  const framesByKey = new Map<string, PlannedFrame>()
  const existingFrame = (key: string, where: string) => {
    const matches = frameMatches(existingFrames, key)
    if (matches.length > 1) throw new OpsError(`${where}: more than one frame is titled "${key}"; use its F id`)
    return matches[0]
  }
  const membersByFrame = new Map(existingFrames.map((frame) => [frame.ref, opts.elements
    ? frameMemberIds(rawById.values(), frame.ref)
    : [
        ...graph.nodes, ...graph.edges, ...graph.notes, ...graph.strokes, ...graph.images, ...graph.lines
      ].filter((el) => el.frameId === frame.id).map((el) => el.ref).concat(
        graph.strokeGroups.filter((group) => group.frameId === frame.id).flatMap((group) => group.refs)
      )]))
  const membership = new Map([...membersByFrame].flatMap(([frame, refs]) => refs.map((ref) => [ref, frame] as const)))
  const existingRefs = new Set<string>()
  const resolveFrame = (value: string | undefined, where: string): string | undefined => {
    if (value === undefined) return undefined
    const key = cleanLabel(value)
    if (!key) throw new OpsError(`${where}: frame must be a non-empty id or title`)
    const fresh = framesByKey.get(key)
    if (fresh) return fresh.elementId
    const old = existingFrame(key, where)
    if (!old) throw new OpsError(`${where}: unknown frame "${key}"`)
    if (old.proposed) throw new OpsError(`${where}: frame ${old.id} is part of an unanswered proposal`)
    existingRefs.add(old.ref)
    return old.ref
  }
  ops.forEach((op, i) => {
    const where = `ops[${i}]`
    if (!op || typeof op !== 'object') throw new OpsError(`${where}: expected a draw operation`)
    if (op.op !== 'add_frame') return
    const draft = frameDraft(op, newId(), where)
    if (draft.key) {
      if (framesByKey.has(draft.key)) throw new OpsError(`${where}: duplicate id "${draft.key}"`)
      framesByKey.set(draft.key, draft)
    }
    frameDrafts.set(i, draft)
  })

  // ---------- 第一遍：新节点（先定大小，位置等排版） ----------
  const nodes: PlannedNode[] = []
  const byKey = new Map<string, PlannedNode>()
  const framedNodes = new Map<number, PlannedNode>()
  const unplacedFrameNodes = new Set<string>()
  const auto = new Set<string>() // 没指定坐标、要自动排版的节点
  ops.forEach((op, i) => {
    if (op.op !== 'add_node') return
    const key = String(op.id ?? '').trim()
    if (!key) throw new OpsError(`ops[${i}]: add_node needs an "id"`)
    if (existing.has(key)) throw new OpsError(`ops[${i}]: id "${key}" is already a node on the canvas; pick another id for the new node`)
    if (byKey.has(key)) throw new OpsError(`ops[${i}]: duplicate node id "${key}"`)
    if (framesByKey.has(key)) throw new OpsError(`ops[${i}]: duplicate id "${key}"`)
    const shape: NodeShape = op.shape ?? 'rectangle'
    if (!['rectangle', 'ellipse', 'diamond'].includes(shape)) throw new OpsError(`ops[${i}]: unknown shape "${String(op.shape)}"`)
    const label = cleanLabel(op.label)
    const coords = optionalCoords(op.x, op.y, `ops[${i}]`)
    const placed = coords !== null
    const frameId = resolveFrame(op.frame, `ops[${i}].frame`)
    const node: PlannedNode = { key, elementId: newId(), shape, label, x: coords ? coords.x : 0, y: coords ? coords.y : 0, ...nodeSize(shape, label), ...(frameId ? { frameId } : {}), ...(typeof op.file === 'string' ? { file: op.file } : {}) }
    if (frameId) {
      framedNodes.set(i, node)
      if (!placed) unplacedFrameNodes.add(key)
    }
    else if (!placed) auto.add(key)
    nodes.push(node)
    byKey.set(key, node)
  })

  // ---------- 第二遍：连线和文字，这里只校验引用，不算位置 ----------
  const stableRefs = new Set<string>()
  const edgeOps: { from: string; to: string; label: string | null }[] = []
  const traceOps: { op: TraceImageOp; where: string }[] = []
  const pageReviews: NonNullable<DrawPlan['pageReviews']> = []
  type TextPlacement = { text: string; near: string | null; x: number | null; y: number | null; frameId?: string }
  type ImagePlan = {
    key: string | null
    source: ImageSource
    size: { w: number; h: number }
    position: ImagePosition
    anchor?: MoveTarget
    frameId?: string
    where: string
  }
  const textOps = new Map<number, TextPlacement>()
  const imagePlans = new Map<number, ImagePlan>()
  const imageKeys = new Set<string>()
  const moveOps:{ id: string; target: MoveTarget; anchor?: MoveTarget; position: MovePosition; where: string }[] = []
  const movingRefs = new Set<string>()

  // 改动和删除：谁画的都能动（用户的、别的 agent 的），只有还在等用户确认的提议不行
  const updates: DrawPlan['updates'] = []
  const frameEdits = new Map<string, string>()
  // 同一个框或同一条连线在一批里改了几次文字：只留最后一次，不然会各生成一段绑定文字
  const updateIndexes = new Map<string, number>()
  const setLabel = (ref: string, label: string | null) => {
    const index = updateIndexes.get(ref) ?? updates.length
    updateIndexes.set(ref, index)
    updates[index] = { elementId: ref, textId: newId(), label }
  }
  const textEdits: DrawPlan['textEdits'] = []
  const styles = new Map<string, PlannedStyle>()
  const relayout = new Map<string, string>() // 改了形状或大小的节点 → 它里面的文字（要重新摆）
  const targetGroups: string[][] = []
  const deletes = new Set<string>()
  const modifiedRefs = new Set<string>()
  const deletedKeys = new Set<string>()
  const targets = moveTargets(graph)
  const targetsById = new Map(targets.map((target) => [target.id, target]))
  const targetsByRef = new Map(targets.filter((target) => target.elementIds.length === 1).map((target) => [target.elementIds[0], target]))
  const groupedMemberRefs = new Set(graph.strokeGroups.flatMap((group) => group.refs))
  for (const group of graph.strokeGroups) {
    for (const ref of group.refs) {
      const el = rawById.get(ref)
      if (!el) continue
      targetsByRef.set(ref, { id: group.id, kind: 'strokes', elementIds: [ref], bbox: bboxOf(el), proposed: false })
    }
  }
  const lineRefs = new Set([...graph.edges.map((edge) => edge.ref), ...graph.lines.map((line) => line.ref)])
  const proposedEdges = new Set(graph.edges.filter((edge) => edge.proposed).map((edge) => edge.ref))
  const requireSettledRef = (id: string, where: string, target = targetsById.get(id) ?? targetsByRef.get(id)): void => {
    const proposed = target?.proposed || existing.get(id)?.proposed || proposedEdges.has(id) || (target?.elementIds ?? [id]).some(
      (ref) => rawById.get(ref)?.customData?.flyingdraws?.layer === 'proposal'
    )
    if (proposed) throw new OpsError(`${where}: element ${id} is part of a proposal the user has not answered yet. Wait for their answer (canvas_wait) first.`)
  }
  const check = (key: string, where: string): string => {
    if (byKey.has(key)) return key
    requireSettledRef(key, where)
    const old = existing.get(key)
    if (old) {
      existingRefs.add(old.ref)
      return key
    }
    throw new OpsError(`${where}: unknown node "${key}". Use an id from an add_node in this call, or a node id (like N1) from your latest canvas_read`)
  }
  const moveTarget = (id: string, where: string, anchor = false): MoveTarget => {
    const target = targetsById.get(id) ?? targetsByRef.get(id) ?? targetsById.get(existingFrame(id, where)?.id ?? '')
    requireSettledRef(id, where, target)
    if (!target) {
      if (lineRefs.has(id) || existing.get(id)?.kind === 'line') {
        throw new OpsError(`${where}: move cannot ${anchor ? 'use a line or arrow as an anchor' : 'move a line or arrow'}`)
      }
      throw new OpsError(`${where}: unknown element "${id}". Use an existing N, T, S, I or F id, or its stable element id`)
    }
    const refs = targetsByRef.get(id) === target && !targetsById.has(id) ? stableRefs : existingRefs
    for (const ref of target.elementIds) refs.add(ref)
    return target
  }
  const oldNode = (key: string, where: string) => {
    requireSettledRef(key, where)
    const node = existing.get(key)
    if (!node) {
      throw new OpsError(
        byKey.has(key)
          ? `${where}: "${key}" is being added in this same call; just add it the way you want it`
          : `${where}: unknown node "${key}". Use a node id (like N1) from your latest canvas_read`
      )
    }
    return node
  }
  const oldEdge = (from: string, to: string, where: string) => {
    for (const key of [from, to]) {
      requireSettledRef(key, where)
      if (!existing.has(key)) throw new OpsError(`${where}: unknown node "${key}". Use node ids (like N1) from your latest canvas_read`)
    }
    const edge =
      graph.edges.find((e) => e.from === from && e.to === to) ??
      graph.edges.find((e) => e.directed !== 'forward' && e.from === to && e.to === from) // 没有方向或双向的线，两头反着说也认
    if (!edge) throw new OpsError(`${where}: there is no arrow from ${from} to ${to} on the canvas`)
    requireSettledRef(edge.ref, where)
    return edge
  }
  const notesById = new Map(graph.notes.map((n) => [n.id, n]))
  const oldText = (key: string, where: string) => {
    requireSettledRef(key, where)
    const note = notesById.get(key)
    if (!note) throw new OpsError(`${where}: unknown text "${key}". Use a text id (like T1) from your latest canvas_read`)
    return note
  }
  const strokeRefs = new Map<string, string[]>([
    ...graph.strokeGroups.map((g): [string, string[]] => [g.id, g.refs]),
    ...graph.strokes.map((s): [string, string[]] => [s.id, [s.ref]])
  ])
  const oldStrokes = (key: string, where: string): string[] => {
    requireSettledRef(key, where)
    const refs = strokeRefs.get(key)
    if (!refs) throw new OpsError(`${where}: unknown hand-drawn strokes "${key}". Use a stroke id (like S1) from your latest canvas_read`)
    return refs
  }
  const touch = (refs: string[]): void => {
    for (const ref of refs) {
      existingRefs.add(ref)
      modifiedRefs.add(ref)
    }
    targetGroups.push(refs)
  }

  ops.forEach((op, i) => {
    if (op.op === 'update_frame') {
      const where = `ops[${i}]`
      const frame = existingFrame(String(op.frame ?? '').trim(), where)
      const title = cleanLabel(op.title)
      if (!frame || !title) throw new OpsError(`${where}: update_frame needs an existing frame and a title`)
      requireSettledRef(frame.id, where)
      touch([frame.ref])
      frameEdits.set(frame.ref, title)
    } else if (op.op === 'update_node' || op.op === 'delete_node') {
      const where = `ops[${i}].id`
      const key = String(op.id ?? '').trim()
      const node = (op.op === 'delete_node' && !existing.has(key) ? existingFrame(key, where) : undefined) ?? oldNode(key, where)
      requireSettledRef(node.id, where)
      if (op.op === 'delete_node') {
        const refs = [node.ref, ...(membersByFrame.get(node.ref) ?? [])]
        for (const ref of refs) {
          requireSettledRef(ref, where)
          deletes.add(ref)
        }
        touch(refs)
        deletedKeys.add(node.id)
      } else {
        if (isFrameKind(node.kind)) throw new OpsError(`${where}: use update_frame to change a problem frame title`)
        touch([node.ref])
        setLabel(node.ref, cleanLabel(op.label))
      }
    } else if (op.op === 'delete_image') {
      const where = `ops[${i}].id`
      const id = String(op.id ?? '').trim()
      const target = targetsById.get(id) ?? targetsByRef.get(id)
      if (target?.kind !== 'image') throw new OpsError(`${where}: unknown image "${id}". Use an I id from your latest canvas_read or its stable element id`)
      requireSettledRef(id, where, target)
      touch(target.elementIds)
      for (const ref of target.elementIds) deletes.add(ref)
    } else if (op.op === 'update_edge' || op.op === 'delete_edge') {
      const edge = oldEdge(String(op.from ?? '').trim(), String(op.to ?? '').trim(), `ops[${i}]`)
      touch([edge.ref])
      if (op.op === 'delete_edge') deletes.add(edge.ref)
      else setLabel(edge.ref, cleanLabel(op.label))
    } else if (op.op === 'update_text' || op.op === 'delete_text') {
      const note = oldText(String(op.id ?? '').trim(), `ops[${i}].id`)
      touch([note.ref])
      if (op.op === 'delete_text') {
        deletes.add(note.ref)
      } else {
        const text = String(op.text ?? '').trim()
        if (!text) throw new OpsError(`ops[${i}]: update_text needs "text". To remove the text, use delete_text`)
        textEdits.push({ elementId: note.ref, text })
      }
    } else if (op.op === 'delete_strokes') {
      const refs = oldStrokes(String(op.id ?? '').trim(), `ops[${i}].id`)
      touch(refs)
      for (const ref of refs) deletes.add(ref)
    } else if (op.op === 'set_style') {
      const where = `ops[${i}]`
      const props = styleProps(op, where)
      let refs: string[]
      let what: string
      let shaped = false // 只有矩形、椭圆、菱形能改填充、形状和大小
      const key = typeof op.id === 'string' ? op.id.trim() : ''
      if (key) {
        requireSettledRef(key, `${where}.id`)
        if (existing.has(key) || byKey.has(key)) {
          const node = oldNode(key, `${where}.id`)
          refs = [node.ref]
          what = `node ${key}`
          shaped = ['rectangle', 'ellipse', 'diamond'].includes(node.kind)
          if (shaped && node.label && (props.shape || props.w || props.h)) relayout.set(node.ref, node.label)
        } else if (notesById.has(key)) {
          refs = [oldText(key, `${where}.id`).ref]
          what = `text ${key}`
        } else if (strokeRefs.has(key)) {
          refs = oldStrokes(key, `${where}.id`)
          what = `hand-drawn strokes ${key}`
        } else {
          throw new OpsError(`${where}.id: unknown id "${key}". Use a node (N1), text (T1) or stroke (S1) id from your latest canvas_read`)
        }
      } else if (op.from && op.to) {
        refs = [oldEdge(String(op.from).trim(), String(op.to).trim(), where).ref]
        what = `the arrow from ${op.from} to ${op.to}`
      } else {
        throw new OpsError(`${where}: set_style needs "id" (a node, text or stroke id), or "from" and "to" for an arrow`)
      }
      if (!shaped && (props.fill || props.shape || props.w || props.h)) {
        throw new OpsError(`${where}: only "color" can be changed on ${what}; fill, shape, width and height work on rectangle, ellipse and diamond nodes`)
      }
      touch(refs)
      for (const ref of refs) styles.set(ref, { ...styles.get(ref), ...props, elementId: ref })
    } else if (op.op === 'move') {
      const where = `ops[${i}]`
      const id = typeof op.id === 'string' ? op.id.trim() : ''
      const found = moveTarget(id, `${where}.id`)
      const members = membersByFrame.get(found.elementIds[0])
      const target = members?.length ? { ...found, elementIds: [...found.elementIds, ...members] } : found
      const position = movePosition(op, where)
      if (position.mode === 'near' && unplacedFrameNodes.has(position.near)) {
        throw new OpsError(`${where}: a new node inside a frame needs explicit coordinates to anchor move`)
      }
      const anchor = position.mode === 'near' && !byKey.has(position.near) ? moveTarget(position.near, `${where}.near`, true) : undefined
      if (anchor?.elementIds.some((ref) => target.elementIds.includes(ref))) throw new OpsError(`${where}: move cannot use its own target as near`)
      for (const ref of target.elementIds) {
        requireSettledRef(ref, where)
        if (movingRefs.has(ref)) throw new OpsError(`${where}: element "${id}" is already moved in this call`)
        movingRefs.add(ref)
        modifiedRefs.add(ref)
      }
      targetGroups.push(target.elementIds)
      moveOps.push({ id, target, anchor, position, where })
    } else if (op.op === 'add_edge') {
      const from = check(String(op.from ?? '').trim(), `ops[${i}].from`)
      const to = check(String(op.to ?? '').trim(), `ops[${i}].to`)
      if (from === to) throw new OpsError(`ops[${i}]: an edge cannot connect a node to itself`)
      edgeOps.push({ from, to, label: cleanLabel(op.label) })
    } else if (op.op === 'add_text') {
      const text = String(op.text ?? '').trim()
      if (!text) throw new OpsError(`ops[${i}]: add_text needs "text"`)
      const coords = optionalCoords(op.x, op.y, `ops[${i}]`)
      const placed = coords !== null
      const near = String(op.near ?? '').trim()
      if (placed && near && !byKey.has(near)) requireSettledRef(near, `ops[${i}].near`)
      textOps.set(i, {
        text,
        near: !placed && near ? check(near, `ops[${i}].near`) : null,
        x: coords ? coords.x : null,
        y: coords ? coords.y : null,
        frameId: resolveFrame(op.frame, `ops[${i}].frame`)
      })
    } else if (op.op === 'trace_image') {
      requireSettledRef(String(op.image ?? '').trim(), `ops[${i}].image`)
      traceOps.push({ op, where: `ops[${i}]` })
    } else if (op.op === 'review_page') {
      const where = `ops[${i}]`
      const id = String(op.image ?? '').trim()
      const target = targetsById.get(id) ?? targetsByRef.get(id)
      const [ref] = target?.kind === 'image' ? target.elementIds : []
      const page = ref ? rawById.get(ref)?.customData?.flyingdraws?.page : undefined
      if (!ref || !page) throw new OpsError(`${where}.image: "${id}" is not a page screenshot taken by the canvas. Opinions can only be pinned on those`)
      requireSettledRef(id, where, target)
      ;(targetsById.has(id) ? existingRefs : stableRefs).add(ref)
      pageReviews.push({
        elementId: ref,
        opinions: (op as ReviewPageOp).opinions.map((given, j) => {
          const element = given.at?.trim() ? elementAt(given.at, page.elements ?? []) : undefined
          if (element === null) throw new OpsError(`${where}.opinions[${j}].at: no element matches "${given.at}". Use its visible text, its component name, an E number from the task, or "x,y" in image pixels`)
          return tasteOpinion(given, element)
        })
      })
    } else if (op.op === 'add_image') {
      const where = `ops[${i}]`
      const source = op.source
      if (!source) throw new OpsError(`${where}: add_image needs "svg", "data" or "path"`)
      const key = typeof op.id === 'string' && op.id.trim() ? op.id.trim() : null
      if (key && SHORT_ID_RE.test(key)) throw new OpsError(`${where}: id "${key}" looks like a canvas id; pick a name like "step1"`)
      if (key && (byKey.has(key) || imageKeys.has(key) || framesByKey.has(key))) throw new OpsError(`${where}: duplicate id "${key}"`)
      const position = imagePosition(op, where)
      let anchor: MoveTarget | undefined
      if (position.mode === 'near') {
        if (position.near === key) throw new OpsError(`${where}: an image cannot be placed near itself`)
        // 贴着这一批新画的节点或前面的图片放，不用查画布；否则是画布上已有的元素
        if (!byKey.has(position.near) && !imageKeys.has(position.near)) anchor = moveTarget(position.near, `${where}.near`, true)
      }
      if (key) imageKeys.add(key)
      imagePlans.set(i, { key, source, size: imageDisplaySize(op, source, where), position, anchor, where, frameId: resolveFrame(op.frame, `${where}.frame`) })
    } else if (op.op === 'add_math') {
      throw new OpsError(`ops[${i}]: add_math has to be typeset before planning`)
    } else if (op.op !== 'add_node' && op.op !== 'add_frame') {
      throw new OpsError(
        `ops[${i}]: unknown op "${String((op as { op?: unknown }).op)}". Supported: add_frame, add_node, add_edge, add_text, add_image, add_math, trace_image, review_page, ` +
          'move, update_frame, update_node, delete_node, delete_image, update_edge, delete_edge, update_text, delete_text, delete_strokes, set_style'
      )
    }
  })
  // 节点改了形状或大小，里面的文字要重新摆；这一批里已经在改它的字、或者要删它的就不用了
  for (const [ref, label] of relayout) {
    if (deletes.has(ref) || updates.some((u) => u.elementId === ref)) continue
    updates.push({ elementId: ref, textId: newId(), label, relayout: true })
  }
  // 同一批里又删又用同一个节点，说明指令自相矛盾
  for (const node of graph.nodes) if (deletes.has(node.ref)) deletedKeys.add(node.id)
  for (const { frameId } of [...nodes, ...textOps.values(), ...imagePlans.values()]) {
    if (frameId && deletes.has(frameId)) throw new OpsError('this call deletes a frame and also adds content to it')
  }
  for (const e of edgeOps) {
    for (const key of [e.from, e.to]) if (deletedKeys.has(key)) throw new OpsError(`this call deletes node ${key} and also adds an arrow to it`)
  }
  for (const t of textOps.values()) if (t.near && deletedKeys.has(t.near)) throw new OpsError(`this call deletes node ${t.near} and also puts text next to it`)
  for (const p of imagePlans.values()) {
    if (p.anchor?.elementIds.some((ref) => deletes.has(ref))) throw new OpsError(`${p.where}: the near anchor "${p.anchor.id}" is deleted in this call`)
  }
  for (const { id, target, anchor, where } of moveOps) {
    if (target.elementIds.some((ref) => deletes.has(ref))) throw new OpsError(`${where}: this call deletes element "${id}" and also moves it`)
    if (anchor?.elementIds.some((ref) => deletes.has(ref))) throw new OpsError(`${where}: the near anchor "${anchor.id}" is deleted in this call`)
  }

  const nodeByRef = new Map(graph.nodes.map((node) => [node.ref, node]))
  const nodeShapes = new Map(graph.nodes.map((node) => [node.ref, node.kind]))
  const virtualBoxes = new Map<string, Bbox>()
  const reshapedRefs = new Set<string>()
  const nodeUpdates = new Map(updates.map((update) => [update.elementId, update]))
  const labelSizes = new Map([...rawById.values()].map((el) => [el.type === 'text' ? el.containerId : null, el.fontSize]))
  for (const node of graph.nodes) {
    if (!['rectangle', 'ellipse', 'diamond'].includes(node.kind) || deletes.has(node.ref)) continue
    const style = styles.get(node.ref)
    const update = nodeUpdates.get(node.ref)
    if (!style && !update) continue
    const next = resizedNodeBox({ ...node.bbox, shape: node.kind }, style, update, labelSizes.get(node.ref))
    nodeShapes.set(node.ref, next.shape)
    virtualBoxes.set(node.ref, { x: next.x, y: next.y, w: next.w, h: next.h })
    if (next.shape !== node.kind || next.w !== node.bbox.w || next.h !== node.bbox.h) reshapedRefs.add(node.ref)
  }

  // 合并 N/I 等对同一元素的别名，手绘以整组外接框为常规障碍。
  const groupBoxes = new Map<string, Bbox>()
  const splitStrokeGroups = new Set<string>()
  const currentBox = (target: MoveTarget): Bbox => {
    if (target.kind === 'frame' || target.elementIds.length === 1) return virtualBoxes.get(target.elementIds[0]) ?? target.bbox
    if (!splitStrokeGroups.has(target.id)) return groupBoxes.get(target.id) ?? target.bbox
    const members = target.elementIds.map((ref) => {
      const member = targetsByRef.get(ref)
      return member ? currentBox(member) : target.bbox
    })
    const x = Math.min(...members.map((box) => box.x))
    const y = Math.min(...members.map((box) => box.y))
    return { x, y, w: Math.max(...members.map((box) => box.x + box.w)) - x, h: Math.max(...members.map((box) => box.y + box.h)) - y }
  }
  const obstacleTargets = targets.filter((target) => target.elementIds.length > 1 || targetsByRef.get(target.elementIds[0]) === target)
  const sceneBoxes = (omitted: ReadonlySet<string>) => obstacleTargets.flatMap((target): { id: string; box: Bbox }[] => {
    const refs = target.elementIds.filter((ref) => !omitted.has(ref))
    if (!refs.length) return []
    if (refs.length === target.elementIds.length && (refs.length === 1 || !splitStrokeGroups.has(target.id))) {
      return [{ id: target.id, box: currentBox(target) }]
    }
    return refs.flatMap((ref) => {
      const member = targetsByRef.get(ref)
      return member ? [{ id: target.id, box: currentBox(member) }] : []
    })
  })
  const lineBoxes = graph.lines.filter((line) => !deletes.has(line.ref)).map((line) => line.bbox)
  const layoutBoxes = [...sceneBoxes(new Set([...deletes, ...movingRefs])).map(({ box }) => box), ...lineBoxes]

  // 挂在新节点旁边的文字：排版时给它留出位置（横排时在节点下方，竖排时在节点右侧）
  const reserved = new Map<string, { w: number; h: number }>()
  for (const t of textOps.values()) {
    if (t.frameId || !t.near || !auto.has(t.near)) continue
    const size = textSize(t.text)
    const r = reserved.get(t.near) ?? { w: 0, h: 0 }
    if (direction === 'right') reserved.set(t.near, { w: Math.max(r.w, size.w), h: r.h + size.h + TEXT_GAP })
    else reserved.set(t.near, { w: Math.max(r.w, size.w + TEXT_GAP), h: r.h + size.h })
  }

  // ---------- 排版：dagre 排自动节点，整块放到已有内容下方 ----------
  const bends = new Map<number, [number, number][]>() // 第几条连线 → dagre 给的中间拐点
  let flipFanNotes = false
  let blockBottom: number | null = null
  let blockLeft = layoutBoxes.length ? Math.min(...layoutBoxes.map((b) => b.x)) : START[0]
  if (auto.size) {
    const g = new dagre.graphlib.Graph({ multigraph: true })
    g.setGraph({ rankdir: direction === 'right' ? 'LR' : 'TB', nodesep: NODE_SEP, ranksep: RANK_SEP })
    g.setDefaultEdgeLabel(() => ({}))
    // dagre 看到的节点是"节点加上给文字留的位置"。两边对称着留，真正的节点放在正中间，
    // 这样同一层的节点中线对齐，连线是平的。
    const slot = (n: PlannedNode) => {
      const r = reserved.get(n.key) ?? { w: 0, h: 0 }
      return direction === 'right'
        ? { width: Math.max(n.w, r.w), height: n.h + r.h * 2 }
        : { width: n.w + r.w * 2, height: Math.max(n.h, r.h) }
    }
    for (const key of auto) g.setNode(key, slot(byKey.get(key)!))
    edgeOps.forEach((e, i) => {
      if (!auto.has(e.from) || !auto.has(e.to)) return
      const size = e.label ? textSize(e.label) : null
      g.setEdge(e.from, e.to, size ? { width: size.w + 16, height: size.h, labelpos: 'c' } : {}, String(i))
    })
    dagre.layout(g)

    // dagre 的坐标是它自己的，先求出整块的范围，再平移到目标位置
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    const grow = (x: number, y: number) => {
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
    for (const key of auto) {
      const n = g.node(key)
      grow(n.x - n.width / 2, n.y - n.height / 2)
      grow(n.x + n.width / 2, n.y + n.height / 2)
    }
    for (const e of g.edges()) for (const p of g.edge(e).points ?? []) grow(p.x, p.y)

    // 这一块连着已有节点时紧挨着那些节点放，否则在用户的视野里找空位；规则见 placeBlock
    const anchors = [
      ...new Set(
        edgeOps
          .flatMap((e) => (auto.has(e.from) !== auto.has(e.to) ? [existing.get(auto.has(e.from) ? e.to : e.from)] : []))
          .filter((n) => n !== undefined)
      )
    ].map((node) => virtualBoxes.get(node.ref) ?? node.bbox)
    const bottomOfAll = layoutBoxes.length ? Math.max(...layoutBoxes.map((b) => b.y + b.h)) + BLOCK_GAP : START[1]
    // 给手工指定了坐标的新节点也留出位置
    const pinned = nodes.filter((n) => !auto.has(n.key) && !n.frameId)
    const obstacles = [...layoutBoxes, ...pinned]
    const root = edgeOps.length ? existing.get(edgeOps[0].from) : undefined
    let fanOrigin: [number, number] | null = null
    if (root && edgeOps.every(e => e.from === edgeOps[0].from && auto.has(e.to))
      && new Set(edgeOps.map(e => e.to)).size === auto.size) {
      const routes = graph.edges.filter(e => e.from === root.id || e.to === root.id)
      if (auto.size > 1 || routes.length) {
        const previousRoutes = routes.flatMap(edge => {
          const raw = rawById.get(edge.ref)
          if (raw?.points?.length) return [raw.points.map(([x, y]): [number, number] => [raw.x + x, raw.y + y])]
          const other = existing.get((edge.from === root.id ? edge.to : edge.from) ?? '')
          return other ? [[centerOf(root.bbox), centerOf(other.bbox)]] : []
        })
        const notes: Bbox[] = []
        const opposite: Bbox[] = []
        const leaves = [...auto].map(key => {
          const { x, y } = g.node(key)
          const { w, h } = byKey.get(key)!
          const r = reserved.get(key)
          if (r) {
            const note = direction === 'right'
              ? { x: x - r.w / 2, y: y + h / 2 + TEXT_GAP, w: r.w, h: r.h - TEXT_GAP }
              : { x: x + w / 2 + TEXT_GAP, y: y - h / 2, w: r.w - TEXT_GAP, h: r.h }
            notes.push(note)
            opposite.push(direction === 'right' ? { ...note, y: y - h / 2 - TEXT_GAP - note.h }
              : { ...note, x: x - w / 2 - TEXT_GAP - note.w })
          }
          return { x: x - w / 2, y: y - h / 2, w, h }
        })
        const gap = Math.max(BLOCK_GAP, ...edgeOps.map(e => e.label ? estimateTextWidth(e.label) + PLACE_MARGIN : 0))
        const block = { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
        fanOrigin = placeFanOut(anchors[0], block, leaves, notes, obstacles, previousRoutes, direction, gap)
        // 只能从旁注一侧入射时，把这批旁注放到节点另一侧。dagre 已经两侧对称留空。
        if (!fanOrigin && notes.length) {
          fanOrigin = placeFanOut(anchors[0], block, leaves, opposite, obstacles, previousRoutes, direction, gap)
          flipFanNotes = fanOrigin !== null
        }
      }
    }
    const [originX, originY] = fanOrigin ?? placeBlock({ w: maxX - minX, h: maxY - minY }, obstacles, {
      anchors,
      direction,
      view: opts.view ?? null,
      fallback: [
        anchors.length ? anchors.reduce((sum, box) => sum + box.x + box.w / 2, 0) / anchors.length - (maxX - minX) / 2 : blockLeft,
        bottomOfAll
      ]
    })
    const shiftX = originX - minX
    const shiftY = originY - minY
    blockLeft = originX
    blockBottom = originY + (maxY - minY)

    for (const key of auto) {
      const n = byKey.get(key)!
      const d = g.node(key)
      n.x = d.x - n.w / 2 + shiftX
      n.y = d.y - n.h / 2 + shiftY
    }
    for (const e of g.edges()) {
      const from = g.node(e.v)
      const to = g.node(e.w)
      const pts = g.edge(e).points ?? []
      // 相邻两层之间的连线画直线；跨层的连线保留 dagre 算的拐点，绕开中间的节点
      if (Math.abs((to.rank ?? 0) - (from.rank ?? 0)) <= 2 || pts.length <= 3) continue
      bends.set(
        Number(e.name),
        pts.slice(1, -1).map((p: { x: number; y: number }): [number, number] => [p.x + shiftX, p.y + shiftY])
      )
    }
  }

  // ---------- 移动：按指令顺序解析，后续 near 与连线能看到已经更新的位置 ----------
  const moves: PlannedMove[] = []
  const moveByRef = new Map<string, PlannedMove>()
  for (const { id, target, anchor, position, where } of moveOps) {
    const fromBbox = currentBox(target)
    let x: number
    let y: number
    let adjusted = false
    if (position.mode === 'near') {
      const anchorBox = anchor ? currentBox(anchor) : byKey.get(position.near)!
      const omitted = new Set([...deletes, ...target.elementIds])
      const parent = membership.get(target.elementIds[0])
      if (parent && anchor?.elementIds.some((ref) => membership.get(ref) === parent)) omitted.add(parent)
      const obstacles = [...sceneBoxes(omitted).map(({ box }) => box), ...lineBoxes, ...nodes.filter((node) => !node.frameId)]
      const placed = placeBeside({ w: fromBbox.w, h: fromBbox.h }, anchorBox, position.side, position.gap, obstacles)
      x = placed.x
      y = placed.y
      adjusted = placed.adjusted
    } else if (position.mode === 'absolute') {
      x = position.x
      y = position.y
    } else {
      x = fromBbox.x + position.dx
      y = fromBbox.y + position.dy
    }
    const toBbox = { x, y, w: fromBbox.w, h: fromBbox.h }
    const dx = moveNumber(position.mode === 'relative' ? position.dx : x - fromBbox.x, 'resulting dx', where)
    const dy = moveNumber(position.mode === 'relative' ? position.dy : y - fromBbox.y, 'resulting dy', where)
    moveNumber(x, 'destination x', where)
    moveNumber(y, 'destination y', where)
    const { kind, elementIds } = target
    const targetKey = elementIds[0]
    const move: PlannedMove = {
      id, kind, targetKey, elementIds, dx, dy, fromBbox, toBbox,
      ...(position.mode === 'relative' ? {} : { toTopLeft: { x, y } }),
      ...(adjusted ? { adjusted } : {})
    }
    if (elementIds.length === 1) {
      virtualBoxes.set(targetKey, toBbox)
      if (groupedMemberRefs.has(targetKey)) splitStrokeGroups.add(target.id)
    } else if (kind === 'frame') {
      virtualBoxes.set(targetKey, toBbox)
      for (const ref of elementIds.slice(1)) {
        const member = targetsByRef.get(ref)
        const raw = rawById.get(ref)
        const box = member ? currentBox(member) : raw && bboxOf(raw)
        if (box) virtualBoxes.set(ref, { ...box, x: box.x + dx, y: box.y + dy })
        if (member && groupedMemberRefs.has(ref)) splitStrokeGroups.add(member.id)
      }
    } else {
      groupBoxes.set(target.id, toBbox)
      for (const ref of elementIds) {
        const member = targetsByRef.get(ref)
        if (!member) continue
        const box = currentBox(member)
        virtualBoxes.set(ref, { ...box, x: box.x + dx, y: box.y + dy })
      }
    }
    moves.push(move)
    for (const ref of elementIds) moveByRef.set(ref, move)
  }
  for (const [i, move] of moves.entries()) {
    const { position, target } = moveOps[i]
    if (position.mode === 'near') continue
    const from = target.bbox
    const atOrigin = (box: Bbox) => box.x <= from.x && box.y <= from.y && box.x + box.w >= from.x + from.w && box.y + box.h >= from.y + from.h
      && (box.w > from.w || box.h > from.h)
    const containers = new Set(obstacleTargets.filter((candidate) => atOrigin(candidate.bbox)).map((candidate) => candidate.id))
    const others = sceneBoxes(new Set([...deletes, ...move.elementIds]))
    const collisions = [...new Set(others.filter(({ id, box }) => !containers.has(id) && overlaps(move.toBbox, box)).map(({ id }) => id))]
    if (collisions.length) move.overlaps = collisions
  }
  const allBoxes = [
    ...sceneBoxes(deletes).map(({ box }) => box),
    ...graph.lines.filter((line) => !deletes.has(line.ref)).map((line) => virtualBoxes.get(line.ref) ?? line.bbox)
  ]
  if (!auto.size && allBoxes.length) blockLeft = Math.min(...allBoxes.map((box) => box.x))

  // 新卡片跟在已移动的画布内容之后。after 只允许引用前面已定位的新卡片。
  const frames = [...frameDrafts.values()]
  const frameBoxes = new Map(existingFrames.filter((f) => !deletes.has(f.ref)).map((f) => [f.ref, virtualBoxes.get(f.ref) ?? f.bbox]))
  const frameObstacles = frames.length ? [
    ...allBoxes, ...nodes.filter((n) => !n.frameId),
    ...[...rawById.values()].filter((el) => !deletes.has(el.id) && !isMarker(el)).map((el) => virtualBoxes.get(el.id) ?? bboxOf(el)),
    ...[...textOps.values()].flatMap(({ frameId, x, y, text }) => !frameId && x !== null && y !== null ? [{ x, y, ...textSize(text) }] : []),
    ...[...imagePlans.values()].flatMap(({ frameId, position, size }) => !frameId && position.mode === 'absolute' ? [{ x: position.x, y: position.y, ...size }] : [])
  ] : []
  const earlierFrames = new Map<string, PlannedFrame>()
  const layoutAnchors = new Set<string>()
  let lastFrame = existingFrames.filter((f) => !f.proposed && !deletes.has(f.ref)).at(-1)?.ref
  for (const [i, frame] of frameDrafts) {
    const op = ops[i] as AddFrameOp
    if (op.x === undefined || op.x === null) {
      let anchor = lastFrame ? frameBoxes.get(lastFrame) : undefined
      if (op.after !== undefined) {
        const where = `ops[${i}].after`
        const key = cleanLabel(op.after)
        if (!key) throw new OpsError(`${where}: after must be a non-empty frame id or title`)
        const local = earlierFrames.get(key)
        if (local) anchor = local
        else {
          const old = existingFrame(key, where)
          if (!old || deletes.has(old.ref)) throw new OpsError(`${where}: unknown frame "${key}"; refer to an existing frame or earlier add_frame`)
          requireSettledRef(old.id, where)
          existingRefs.add(old.ref)
          anchor = frameBoxes.get(old.ref)
        }
      }
      if (lastFrame && op.after === undefined && frameRefs.has(lastFrame)) layoutAnchors.add(lastFrame)
      placeFrameBox(frame, anchor, op.side ?? 'right', [...frameBoxes.values()], frameObstacles, START)
    }
    if (frame.key) earlierFrames.set(frame.key, frame)
    lastFrame = frame.elementId
    frameBoxes.set(frame.elementId, frame)
    frameObstacles.push(frame)
    allBoxes.push(frame)
  }

  const semanticBoxes = new Map([
    ...graph.nodes, ...graph.edges, ...graph.notes, ...graph.strokes, ...graph.images, ...graph.lines
  ].map((el) => [el.ref, el.bbox]))
  const frameChildren = new Map<string, Bbox[]>()
  for (const [frame, refs] of membersByFrame) {
    frameChildren.set(frame, refs.flatMap((ref) => {
      if (deletes.has(ref)) return []
      const raw = rawById.get(ref)
      // 旋转过的成员按实际占地算，免得新内容叠到它露出来的部分上（与页面扩框的 childBox 一致）
      const box = virtualBoxes.get(ref) ?? (raw ? rotatedBbox(bboxOf(raw), raw.angle) : semanticBoxes.get(ref))
      const edit = textEdits.find((text) => text.elementId === ref)
      return box ? [edit ? { ...box, ...textSize(edit.text, raw?.fontSize) } : box] : []
    }))
  }
  const editedTextRefs = new Set(textEdits.map(({ elementId }) => elementId))
  const layoutRoots = new Set([...modifiedRefs].flatMap((ref) => {
    const parent = membership.get(ref)
    const onlyMovedWithFrame = moveByRef.get(ref)?.kind === 'frame' && !nodeUpdates.has(ref) && !styles.has(ref) && !editedTextRefs.has(ref)
    return parent && !deletes.has(parent) && !deletes.has(ref) && !onlyMovedWithFrame ? [parent] : []
  }))
  const rememberChild = (frameId: string, box: Bbox) => {
    const list = frameChildren.get(frameId) ?? []
    list.push(box)
    frameChildren.set(frameId, list)
    layoutRoots.add(frameId)
  }
  const stackInFrame = (frameId: string, gap = TEXT_GAP): { x: number; y: number } => {
    const frame = frameBoxes.get(frameId)!
    const children = frameChildren.get(frameId) ?? []
    return { x: frame.x + FRAME_PAD, y: Math.max(frame.y + FRAME_PAD, ...children.map((box) => box.y + box.h + gap)) }
  }
  // 卡片里的小流程图：连线两端的节点隔开 FRAME_FLOW_GAP，箭头才看得见；代理明确给了 direction 时按它横排或竖排，
  // 没给时照旧从上往下堆。同一张卡片里中间堆进了文字或图片（不是 near 某个节点的），下一个节点重新从所有内容下方开始。
  const edgeEndRef = (key: string) => byKey.get(key)?.elementId ?? existing.get(key)?.ref
  const links = new Set(edgeOps.flatMap((e) => {
    const a = edgeEndRef(e.from)
    const b = edgeEndRef(e.to)
    return a && b ? [`${a}|${b}`, `${b}|${a}`] : []
  }))
  const flowTail = new Map<string, { node: PlannedNode; top: number }>()
  const placeFramedNode = (node: PlannedNode & { frameId: string }): { x: number; y: number } => {
    const frame = frameBoxes.get(node.frameId)!
    const tail = flowTail.get(node.frameId)
    const prev = tail?.node
    const linkedPrev = Boolean(prev && links.has(`${prev.elementId}|${node.elementId}`))
    if (tail && prev && frameFlow === 'right') {
      // 和上一个节点中线对齐；这一行里已经有东西（比如上一个节点下方较宽的说明）就继续往右让
      const box = { x: prev.x + prev.w + (linkedPrev ? FRAME_FLOW_GAP : TEXT_GAP), y: Math.max(tail.top, prev.y + (prev.h - node.h) / 2), w: node.w, h: node.h }
      for (let moved = true; moved;) {
        moved = false
        for (const child of frameChildren.get(node.frameId) ?? []) {
          if (overlaps(box, child)) {
            box.x = child.x + child.w + TEXT_GAP
            moved = true
          }
        }
      }
      return { x: box.x, y: box.y }
    }
    // 竖排或没给方向：放在卡片所有内容下方。和卡片里已有或刚放下的节点连着线时多留出箭头的长度，
    // 和上一个节点连线时再与它中线对齐，箭头是直的
    const inFrame = [...(membersByFrame.get(node.frameId) ?? []), ...nodes.filter((n) => n.frameId === node.frameId && placedNodeIds.has(n.elementId)).map((n) => n.elementId)]
    const linked = inFrame.some((ref) => links.has(`${ref}|${node.elementId}`))
    const { x, y } = stackInFrame(node.frameId, linked ? FRAME_FLOW_GAP : TEXT_GAP)
    return { x: prev && linkedPrev ? Math.max(frame.x + FRAME_PAD, prev.x + (prev.w - node.w) / 2) : x, y }
  }

  // ---------- 连线的起止点 ----------
  const nodeBox = (node: SemanticGraph['nodes'][number]): Box => ({
    ...(virtualBoxes.get(node.ref) ?? node.bbox),
    shape: nodeShapes.get(node.ref) ?? node.kind
  })
  const boxOf = (key: string): { elementId: string; box: Box } => {
    const fresh = byKey.get(key)
    if (fresh) return { elementId: fresh.elementId, box: { x: fresh.x, y: fresh.y, w: fresh.w, h: fresh.h, shape: fresh.shape } }
    const old = existing.get(key)!
    return { elementId: old.ref, box: nodeBox(old) }
  }
  // ---------- 文字 ----------
  const stacked = new Map<string, number>() // 同一个节点旁边已经放了多高（或多宽）的文字
  const looseBottom = blockBottom ?? (allBoxes.length ? Math.max(...allBoxes.map((b) => b.y + b.h)) : START[1] - TEXT_GAP * 2)
  let looseY = Math.max(looseBottom, ...frames.map((frame) => frame.y + frame.h)) + TEXT_GAP * 2
  const placeText = (t: TextPlacement): PlannedText => {
    const size = textSize(t.text)
    let x: number
    let y: number
    if (t.x !== null && t.y !== null) {
      x = t.x
      y = t.y
    } else if (t.frameId && t.near) {
      const { box } = boxOf(t.near)
      const placed = placeBeside(size, box, 'below', TEXT_GAP, frameChildren.get(t.frameId) ?? [], 'start')
      x = placed.x
      y = placed.y
    } else if (t.frameId) {
      ({ x, y } = stackInFrame(t.frameId))
    } else if (t.near) {
      const { box } = boxOf(t.near)
      const used = stacked.get(t.near) ?? 0
      if (direction === 'down' && auto.has(t.near)) {
        x = flipFanNotes ? box.x - TEXT_GAP - size.w : box.x + box.w + TEXT_GAP
        y = box.y + used
      } else {
        x = box.x + (box.w - size.w) / 2
        y = flipFanNotes && auto.has(t.near) ? box.y - TEXT_GAP - used - size.h : box.y + box.h + TEXT_GAP + used
      }
      stacked.set(t.near, used + size.h + (direction === 'down' && auto.has(t.near) ? 0 : TEXT_GAP))
    } else {
      x = blockLeft
      y = looseY
      looseY += size.h + TEXT_GAP
    }
    if (t.frameId) rememberChild(t.frameId, { x, y, ...size })
    return { elementId: newId(), text: t.text, x, y, ...(t.frameId ? { frameId: t.frameId } : {}) }
  }
  const deferredTexts: TextPlacement[] = []
  const texts: PlannedText[] = []
  const placedNodeIds = new Set(nodes.filter((n) => !unplacedFrameNodes.has(n.key)).map((n) => n.elementId))
  for (const t of textOps.values()) {
    if (t.frameId) continue
    const anchor = t.near ? byKey.get(t.near) : undefined
    if (anchor && !placedNodeIds.has(anchor.elementId)) deferredTexts.push(t)
    else texts.push(placeText(t))
  }

  // ---------- 照图还原：每张图画成一块，放在原图旁边的空位（或叠在原图上） ----------
  const lines: PlannedLine[] = []
  const placedSoFar: Bbox[] = [
    ...nodes.filter((n) => !n.frameId),
    ...texts.map((t) => ({ x: t.x, y: t.y, ...textSize(t.text) }))
  ]
  const traceGraph = traceOps.length && moves.length
    ? { ...graph, images: graph.images.map((image) => ({ ...image, bbox: virtualBoxes.get(image.ref) ?? image.bbox })) }
    : graph
  for (const { op, where } of traceOps) {
    const traced = planTrace(op, traceGraph, newId, [...allBoxes, ...placedSoFar], where)
    if (traced.byStableId) stableRefs.add(traced.imageRef)
    else existingRefs.add(traced.imageRef)
    nodes.push(...traced.nodes)
    texts.push(...traced.texts)
    lines.push(...traced.lines)
    placedSoFar.push(traced.block)
  }

  // ---------- 卡片内的节点、文字、图片和公式按同一批指令顺序排 ----------
  const images: PlannedImage[] = []
  const imageBoxes = new Map<string, Bbox>()
  for (let i = 0; i < ops.length; i++) {
    const node = framedNodes.get(i)
    if (node?.frameId) {
      const frameId = node.frameId
      if (!placedNodeIds.has(node.elementId)) {
        const top = flowTail.get(frameId)?.top
        Object.assign(node, placeFramedNode({ ...node, frameId }))
        flowTail.set(frameId, { node, top: top ?? node.y })
      } else flowTail.delete(frameId)
      placedNodeIds.add(node.elementId)
      rememberChild(frameId, node)
      placedSoFar.push(node)
    }
    const text = textOps.get(i)
    if (text?.frameId) {
      if (!text.near && (text.x === null || text.y === null)) flowTail.delete(text.frameId)
      const near = text.near ? byKey.get(text.near) : undefined
      if (near && !placedNodeIds.has(near.elementId)) throw new OpsError(`ops[${i}]: place the near node inside the frame before adding text near it`)
      const placed = placeText(text)
      texts.push(placed)
      placedSoFar.push({ ...placed, ...textSize(placed.text) })
    }
    const p = imagePlans.get(i)
    if (!p) continue
    const { w, h } = p.size
    let x: number
    let y: number
    if (p.position.mode === 'absolute') {
      x = p.position.x
      y = p.position.y
    } else if (p.position.mode === 'near') {
      const fresh = byKey.get(p.position.near)
      if (fresh && !placedNodeIds.has(fresh.elementId)) throw new OpsError(`${p.where}: place the near node inside the frame before adding an image near it`)
      const anchorBox = imageBoxes.get(p.position.near)
        ?? (fresh ? { x: fresh.x, y: fresh.y, w: fresh.w, h: fresh.h } : currentBox(p.anchor!))
      const obstacles = p.frameId ? frameChildren.get(p.frameId) ?? [] : [...allBoxes, ...placedSoFar]
      const placed = placeBeside({ w, h }, anchorBox, p.position.side, p.position.gap, obstacles, 'start')
      x = placed.x
      y = placed.y
    } else if (p.frameId) {
      ({ x, y } = stackInFrame(p.frameId))
      flowTail.delete(p.frameId)
    } else {
      x = blockLeft
      y = looseY
      looseY += h + TEXT_GAP
    }
    const box = { x, y, w, h }
    if (p.frameId) rememberChild(p.frameId, box)
    if (p.key) imageBoxes.set(p.key, box)
    placedSoFar.push(box)
    images.push({
      key: p.key,
      elementId: newId(),
      fileId: p.source.fileId,
      dataURL: p.source.dataURL,
      mimeType: p.source.mimeType,
      ...box,
      ...(p.frameId ? { frameId: p.frameId } : {}),
      ...(p.source.math ? { math: p.source.math } : {}),
      ...(p.source.grade ? { grade: p.source.grade } : {}),
      ...(p.source.plot ? { plot: p.source.plot } : {})
    })
  }
  for (const text of deferredTexts) texts.push(placeText(text))

  // 同一张卡片里的两个节点连线时，连线和标签也归这张卡片。
  const edgeObstacles: Bbox[] = [...allBoxes, ...nodes.filter((n) => !n.traced), ...texts.filter((t) => !t.traced).map((t) => ({ x: t.x, y: t.y, ...textSize(t.text) }))]
  const edges: PlannedEdge[] = edgeOps.map((e, i) => {
    const from = boxOf(e.from)
    const to = boxOf(e.to)
    const parentOf = (key: string, ref: string) => byKey.get(key)?.frameId ?? membership.get(ref)
    const parent = parentOf(e.from, from.elementId)
    const frameId = parent && parent === parentOf(e.to, to.elementId) ? parent : undefined
    const route = routeBetween(from.box, to.box, edgeObstacles, bends.get(i))
    const elementId = newId()
    if (frameId) {
      rememberChild(frameId, bboxOf({ id: elementId, type: 'arrow', ...route, width: 0, height: 0 }))
    }
    return { elementId, fromElementId: from.elementId, toElementId: to.elementId, label: e.label, ...route, ...(frameId ? { frameId } : {}) }
  })

  const affectedRefs = new Set<string>()
  if (layoutRoots.size) {
    for (const effect of layoutFrameBoxes([...frameBoxes].map(([id, box]) => ({
      id, box, children: layoutRoots.has(id) ? frameChildren.get(id) ?? [] : undefined
    })))) {
      if (!frameRefs.has(effect.id)) continue
      const refs = [effect.id, ...(effect.dx || effect.dy ? membersByFrame.get(effect.id) ?? [] : [])]
      for (const ref of refs) {
        requireSettledRef(ref, 'frame layout')
        affectedRefs.add(ref)
        existingRefs.add(ref)
        modifiedRefs.add(ref)
      }
    }
  }
  const frameChecks = Object.fromEntries(existingFrames.flatMap(({ ref }) => (
    rawById.has(ref) && (existingRefs.has(ref) || modifiedRefs.has(ref) || layoutAnchors.has(ref))
      ? [[ref, frameLayoutStamp(rawById, ref)]] : []
  )))

  const reroutes: PlannedReroute[] = []
  if (moveByRef.size) {
    const obstacles = [...allBoxes, ...placedSoFar]
    for (const edge of graph.edges) {
      if (deletes.has(edge.ref)) continue
      const raw = rawById.get(edge.ref)
      if (raw && ((raw as SceneElement & { elbowed?: boolean }).elbowed || (
        raw.customData?.flyingdraws?.author !== 'agent' && (raw.points?.length ?? 0) > 2
      ))) continue
      const from = raw ? nodeByRef.get(raw.startBinding?.elementId ?? '') : edge.from && !edge.inferred ? existing.get(edge.from) : undefined
      const to = raw ? nodeByRef.get(raw.endBinding?.elementId ?? '') : edge.to && !edge.inferred ? existing.get(edge.to) : undefined
      if (!from || !to || deletes.has(from.ref) || deletes.has(to.ref)) continue
      const a = moveByRef.get(from.ref)
      const b = moveByRef.get(to.ref)
      if (!a && !b) continue
      if (a && b && a.dx === b.dx && a.dy === b.dy && !reshapedRefs.has(from.ref) && !reshapedRefs.has(to.ref)) continue
      reroutes.push({ arrowId: edge.ref, fromElementId: from.ref, toElementId: to.ref, ...routeBetween(nodeBox(from), nodeBox(to), obstacles) })
    }
  }

  return {
    nodes,
    edges,
    texts,
    ...(lines.length ? { lines } : {}),
    ...(images.length ? { images } : {}),
    ...(frames.length ? { frames } : {}),
    ...(frameEdits.size ? { frameEdits: [...frameEdits].map(([elementId, title]) => ({ elementId, title })) } : {}),
    ...(Object.keys(frameChecks).length ? { frameChecks } : {}),
    ...(layoutRoots.size ? {
      frameLayout: {
        roots: [...layoutRoots], affectedRefs: [...affectedRefs],
        origins: Object.fromEntries([...layoutRoots].map((id) => [id, { x: frameBoxes.get(id)!.x, y: frameBoxes.get(id)!.y }]))
      }
    } : {}),
    ...(stableRefs.size ? { stableRefs: [...stableRefs] } : {}),
    ...(pageReviews.length ? { pageReviews } : {}),
    updates,
    textEdits,
    styles: [...styles.values()],
    deletes: [...deletes],
    moves,
    ...(reroutes.length ? { reroutes } : {}),
    markers: [],
    targetGroups,
    existingRefs: [...existingRefs],
    modifiedRefs: [...modifiedRefs]
  }
}

// ---------- 照图还原（trace_image） ----------

const TRACE_MAX_ELEMENTS = 500
const TRACE_MAX_POINTS = 200
const TRACE_SPACE_MAX = 20000
const TRACE_GAP = 60 // 还原出来的一块和原图之间留多宽
const TRACE_FONT_MIN = 8
const TRACE_FONT_MAX = 120
const TRACE_FONT_DEFAULT = 20 // 没说字号时用的：框是照着原图定的，比别处小一点，免得把框撑开

function planTrace(
  op: TraceImageOp,
  graph: SemanticGraph,
  newId: () => string,
  obstacles: readonly Bbox[],
  where: string
): { imageRef: string; byStableId: boolean; nodes: PlannedNode[]; texts: PlannedText[]; lines: PlannedLine[]; block: Bbox } {
  const key = String(op.image ?? '').trim()
  const image = graph.images.find((img) => img.id === key || img.ref === key)
  if (!image) throw new OpsError(`${where}.image: unknown image "${key}". Use an image id (like I1) from your latest canvas_read`)
  const space = op.space
  const dim = (v: unknown): boolean => isFiniteNumber(v) && v > 0 && v <= TRACE_SPACE_MAX
  if (!space || !dim(space.w) || !dim(space.h)) {
    throw new OpsError(`${where}.space: give the coordinate space you used, e.g. the image's pixel size {"w": 1200, "h": 800}`)
  }
  const elements: TraceElement[] = Array.isArray(op.elements) ? op.elements : []
  if (!elements.length || elements.length > TRACE_MAX_ELEMENTS) {
    throw new OpsError(`${where}.elements: give 1 to ${TRACE_MAX_ELEMENTS} elements (boxes, texts, lines)`)
  }
  const box = image.bbox
  const [ox, oy] =
    op.place === 'over'
      ? [box.x, box.y]
      : placeBlock({ w: box.w, h: box.h }, obstacles, {
          anchors: [box],
          direction: 'right',
          fallback: [box.x + box.w + TRACE_GAP, box.y]
        })
  const sx = box.w / space.w
  const sy = box.h / space.h
  const X = (v: number): number => ox + v * sx
  const Y = (v: number): number => oy + v * sy

  const num = (v: unknown, name: string, at: string): number => {
    if (!isFiniteNumber(v)) throw new OpsError(`${at}: "${name}" must be a number`)
    return v
  }
  const color = (v: unknown, at: string, allowTransparent = false): string | undefined => {
    if (v === undefined || v === null || v === '') return undefined
    if (typeof v !== 'string' || !(COLOR_RE.test(v) || (allowTransparent && v === 'transparent'))) {
      throw new OpsError(`${at}: colors are hex like "#1971c2"${allowTransparent ? ' (fill may also be "transparent")' : ''}`)
    }
    return v.toLowerCase()
  }
  // 字号也在 space 坐标系里，跟着图一起缩放
  const fontSize = (v: unknown, at: string): number | undefined => {
    if (v === undefined || v === null) return undefined
    const size = num(v, 'font_size', at)
    return Math.round(Math.min(TRACE_FONT_MAX, Math.max(TRACE_FONT_MIN, size * sy)))
  }

  const nodes: PlannedNode[] = []
  const texts: PlannedText[] = []
  const lines: PlannedLine[] = []
  const boxIds = new Map<string, string>()
  elements.forEach((el, j) => {
    const at = `${where}.elements[${j}]`
    if (!el || typeof el !== 'object') throw new OpsError(`${at}: expected an object`)
    if (el.kind === 'box') {
      const x = num(el.x, 'x', at)
      const y = num(el.y, 'y', at)
      const w = num(el.w, 'w', at)
      const h = num(el.h, 'h', at)
      if (w <= 0 || h <= 0) throw new OpsError(`${at}: "w" and "h" must be positive`)
      const shape: NodeShape = el.shape ?? 'rectangle'
      if (!['rectangle', 'ellipse', 'diamond'].includes(shape)) throw new OpsError(`${at}: unknown shape "${String(el.shape)}"`)
      const node: PlannedNode = {
        key: `trace:${j}`,
        elementId: newId(),
        shape,
        label: cleanLabel(el.label),
        x: X(x),
        y: Y(y),
        w: Math.max(2, w * sx),
        h: Math.max(2, h * sy),
        traced: true
      }
      const c = color(el.color, at)
      const f = color(el.fill, at, true)
      const fs = fontSize(el.font_size, at) ?? (node.label ? Math.round(Math.min(TRACE_FONT_DEFAULT, Math.max(TRACE_FONT_MIN, node.h * 0.55))) : undefined)
      if (c) node.color = c
      if (f) node.fill = f
      if (fs) node.fontSize = fs
      if (el.id !== undefined && el.id !== null) {
        const id = String(el.id).trim()
        if (!id) throw new OpsError(`${at}: "id" must not be empty`)
        if (boxIds.has(id)) throw new OpsError(`${at}: duplicate box id "${id}"`)
        boxIds.set(id, node.elementId)
      }
      nodes.push(node)
    } else if (el.kind === 'text') {
      const text = String(el.text ?? '').trim()
      if (!text) throw new OpsError(`${at}: a text needs "text"`)
      const t: PlannedText = { elementId: newId(), text, x: X(num(el.x, 'x', at)), y: Y(num(el.y, 'y', at)), traced: true }
      const c = color(el.color, at)
      const fs = fontSize(el.font_size, at) ?? TRACE_FONT_DEFAULT
      if (c) t.color = c
      t.fontSize = fs
      texts.push(t)
    } else if ((el as { kind?: unknown }).kind !== 'line') {
      throw new OpsError(`${at}: "kind" must be "box", "text" or "line"`)
    }
  })
  // 线条最后处理：from/to 可以指向排在它后面的方框
  elements.forEach((el, j) => {
    if (el.kind !== 'line') return
    const at = `${where}.elements[${j}]`
    const raw = Array.isArray(el.points) ? el.points : []
    if (raw.length < 2 || raw.length > TRACE_MAX_POINTS) throw new OpsError(`${at}: a line needs 2 to ${TRACE_MAX_POINTS} points`)
    const pts = raw.map((p, k): [number, number] => {
      if (!Array.isArray(p) || p.length !== 2) throw new OpsError(`${at}.points[${k}]: expected [x, y]`)
      return [X(num(p[0], 'x', at)), Y(num(p[1], 'y', at))]
    })
    const arrow = el.arrow ?? 'none'
    if (!['none', 'end', 'start', 'both'].includes(arrow)) throw new OpsError(`${at}: "arrow" must be none, end, start or both`)
    const bind = (v: unknown, name: string): string | undefined => {
      if (v === undefined || v === null || v === '') return undefined
      const id = boxIds.get(String(v).trim())
      if (!id) throw new OpsError(`${at}.${name}: no box with id "${String(v)}" in this trace_image`)
      return id
    }
    const [x0, y0] = pts[0]
    const line: PlannedLine = {
      elementId: newId(),
      x: x0,
      y: y0,
      points: pts.map(([px, py]): [number, number] => [px - x0, py - y0]),
      startArrow: arrow === 'start' || arrow === 'both',
      endArrow: arrow === 'end' || arrow === 'both',
      dashed: el.dashed === true
    }
    const c = color(el.color, at)
    const from = bind(el.from, 'from')
    const to = bind(el.to, 'to')
    if (c) line.color = c
    if (from) line.fromElementId = from
    if (to) line.toElementId = to
    lines.push(line)
  })
  return { imageRef: image.ref, byStableId: image.id !== key, nodes, texts, lines, block: { x: ox, y: oy, w: box.w, h: box.h } }
}
