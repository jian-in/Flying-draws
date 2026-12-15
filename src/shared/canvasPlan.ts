// 主进程与渲染进程共用的画布绘图计划、提议变更与公式渲染协议类型。
import type { Bbox } from './geometry.ts'
import type { GivenOpinion, Opinion } from './pageReview.ts'

export type NodeShape = 'rectangle' | 'ellipse' | 'diamond'
export type Direction = 'right' | 'down'
export type MoveSide = 'right' | 'left' | 'below' | 'above'
export const FRAME_GAP = 80
export const FRAME_PAD = 24
/** 「id:<元素 id>」只按元素 id 指认卡片，不和 F 编号、标题混淆 */
export const FRAME_REF_PREFIX = 'id:'

export const isFrameKind = (kind: string): boolean => kind === 'frame' || kind === 'magicframe'

export interface AddFrameOp {
  op: 'add_frame'
  id?: string
  title: string
  after?: string
  side?: 'right' | 'below'
  x?: number
  y?: number
  width?: number
  height?: number
}

export interface StyleProps {
  color?: string // 线条和文字的颜色
  fill?: string // 填充色，只对节点有用；"transparent" 表示不填充
  shape?: NodeShape // 只对节点有用
  width?: number // 只对节点有用；中心不动
  height?: number
}

// 图片和公式放哪：x + y 给左上角；或者 near 贴着一个元素放（side 默认 below，gap 默认 24，
// 放在下面时和它左对齐、放在旁边时和它顶对齐）；都不给就跟在这批新文字后面往下排。
export interface ImagePlacement {
  frame?: string
  x?: number
  y?: number
  near?: string
  side?: MoveSide
  gap?: number
}

// 解析好的图片数据（由 imageOps.ts 的 resolveImageOps 产出）。w / h 是没指定宽高时画布上的默认尺寸
export interface ImageSource {
  dataURL: string
  mimeType: string
  fileId: string
  w: number
  h: number
  math?: string // 由 add_math 排出来的公式图片：记下 LaTeX 原文，读画布时照原样给 agent
  grade?: true
  plot?: true // 由 add_plot 画出的函数图像：属于讲解，不是题图
}

// svg / data 是 agent 给的原始内容，resolveImageOps 换成 source 之后 planOps 才用
export interface AddImageOp extends ImagePlacement {
  op: 'add_image'
  id?: string // 给这张图起的名字，同一批后面的 add_image / add_math 可以用 near 贴着它放
  svg?: string
  data?: string
  mime_type?: string
  plot?: boolean // 桥接把 add_plot 换成 add_image 时带上
  width?: number
  height?: number
  source?: ImageSource
}

export interface AddMathOp extends ImagePlacement {
  op: 'add_math'
  grade?: true // grade_steps 展开的批注，不计进解答
  id?: string
  latex: string
  display?: boolean
  font_size?: number
  color?: string
}

// 照着画布上的一张图（I1 这类编号），把图里的方框、文字、线条转成可编辑元素。
// 坐标都在 space 这个坐标系里（通常就是原图的像素尺寸），由这里按比例换算到画布上，agent 不用算画布坐标。
export interface TraceImageOp {
  op: 'trace_image'
  image: string // I1 这类编号，或图片元素的稳定 id
  space: { w: number; h: number }
  place?: 'beside' | 'over' // beside（默认）：画在原图旁边的空位，大小和原图一样；over：直接叠在原图上
  elements: TraceElement[]
}

// 给画布拍的页面截图提几条设计意见。只写到那张截图上让用户打勾，不动画布上别的东西。
export interface ReviewPageOp {
  op: 'review_page'
  image: string // I1 这类编号，或图片元素的稳定 id
  opinions: GivenOpinion[]
}

export type TraceElement =
  | { kind: 'box'; id?: string; x: number; y: number; w: number; h: number; shape?: NodeShape; label?: string; color?: string; fill?: string; font_size?: number }
  | { kind: 'text'; x: number; y: number; text: string; color?: string; font_size?: number }
  | { kind: 'line'; points: [number, number][]; arrow?: 'none' | 'end' | 'start' | 'both'; color?: string; dashed?: boolean; from?: string; to?: string }

export type DrawOp =
  | { op: 'add_node'; id: string; label?: string; shape?: NodeShape; x?: number; y?: number; frame?: string; file?: string }
  | { op: 'add_edge'; from: string; to: string; label?: string }
  | { op: 'add_text'; text: string; near?: string; x?: number; y?: number; frame?: string }
  | AddFrameOp
  // 下面这些会改动已有元素
  | { op: 'move'; id: string; x?: number; y?: number; dx?: number; dy?: number; near?: string; side?: MoveSide; gap?: number }
  | { op: 'update_node'; id: string; label: string }
  | { op: 'update_frame'; frame: string; title: string }
  | { op: 'delete_node'; id: string }
  | { op: 'delete_image'; id: string }
  | { op: 'update_edge'; from: string; to: string; label: string }
  | { op: 'delete_edge'; from: string; to: string }
  | { op: 'update_text'; id: string; text: string } // 独立文字（T1 这类编号）
  | { op: 'delete_text'; id: string }
  | { op: 'delete_strokes'; id: string } // 一组手写或一笔手绘（S1 这类编号）
  | ({ op: 'set_style'; id?: string; from?: string; to?: string } & StyleProps) // id 是节点、文字或手绘；from + to 指一条连线
  | TraceImageOp
  | ReviewPageOp
  | AddImageOp
  | AddMathOp

export interface PlannedNode {
  key: string // agent 在 ops 里起的名字
  elementId: string
  frameId?: string
  shape: NodeShape
  label: string | null
  x: number
  y: number
  w: number
  h: number
  // 下面几项只有照图还原（trace_image）的元素才有：保留原图的颜色和字号，不换成席位颜色
  traced?: true
  color?: string
  fill?: string
  fontSize?: number
  file?: string // 项目地图上的节点代表哪个文件
}

export interface PlannedEdge {
  elementId: string
  frameId?: string
  fromElementId: string
  toElementId: string
  label: string | null
  x: number // 起点
  y: number
  points: [number, number][] // 相对起点的折线，第一个点是 [0, 0]；超过两个点说明绕开了别的节点
  sharp?: true // 折线照直画，不磨成曲线
}

export interface PlannedText {
  elementId: string
  frameId?: string
  text: string
  x: number
  y: number
  traced?: true
  color?: string
  fontSize?: number
}

// 照图还原出来的线条或箭头：不一定连着节点。from/to 给了就绑到对应的方框上，拖方框时线会跟着走。
export interface PlannedLine {
  elementId: string
  x: number // 起点
  y: number
  points: [number, number][] // 相对起点，第一个点是 [0, 0]
  startArrow: boolean
  endArrow: boolean
  color?: string
  dashed: boolean
  fromElementId?: string
  toElementId?: string
}

export interface PlannedImage {
  key: string | null // agent 在 ops 里给这张图起的名字
  elementId: string
  frameId?: string
  fileId: string
  dataURL: string
  mimeType: string
  x: number
  y: number
  w: number
  h: number
  math?: string
  grade?: true
  plot?: true
}

export interface PlannedFrame extends Bbox {
  key: string | null
  elementId: string
  title: string
  map?: true // 编程模式的项目地图
}

export interface PlannedFrameLayout {
  roots: string[] // 内容变动、需要按实际子元素大小扩框的卡片
  origins: Record<string, { x: number; y: number }> // 提议中的子元素以卡片计划落点为参照
  affectedRefs: string[] // 规划时预计被扩框或随布局平移的已有元素
  protectedRefs?: string[] // 相较 base_version 已变动，或另有待决提议的元素
}

export interface PlannedMove {
  id: string // 指令里的目标编号（rebase 后，如 N1 / T1 / S1 / I1 或稳定 id）
  kind: 'node' | 'text' | 'strokes' | 'image' | 'frame'
  targetKey: string // 主元素 Excalidraw id（节点/文字/图片为自身 id，手绘组为首笔 id）
  elementIds: string[] // 要平移的全部底层元素 id（手绘组含组内全部笔画；节点内绑定文字由渲染端随容器平移）
  dx: number
  dy: number
  fromBbox: Bbox
  toBbox: Bbox
  toTopLeft?: { x: number; y: number } // x,y / near 绝对目标左上角（渲染端按实测扩宽后框体对齐此左上角，消除估算偏差）
  adjusted?: boolean // near 理想贴边位被占而发生避障滑动时为 true
  overlaps?: string[] // x,y / dx,dy 精确落位与已有非自身元素重叠时的提示编号（如 ["N4"]）
}

export interface PlannedReroute {
  arrowId: string
  fromElementId?: string
  toElementId?: string
  x: number
  y: number
  points: [number, number][] // 相对起点的折线，首点 [0, 0]
}

// 提议层里的移动落点虚线框：用户可直接拖拽调整最终落点，或删掉它/原位标记框来否决这次移动
export interface PlannedMoveGhost {
  ghostId: string
  frameId: string // 关联的原位 PlannedMarker.frameId
  targetKey: string
  elementIds: string[]
  x: number
  y: number
  w: number
  h: number
  dx: number // 计划平移量
  dy: number
  label: string // 框内提示文字，如"「登录」移到这里"
  summary: string // 否决/调整时拼给 agent 的主语，如"移动节点「登录」"
}

export interface PlannedStyle {
  elementId: string
  color?: string
  fill?: string
  shape?: NodeShape
  w?: number
  h?: number
}

// 提议里的一处改动：围着目标画一个虚线框，旁边写上打算怎么改。用户把框删掉就表示不同意这一处。
export interface PlannedMarker {
  frameId: string
  noteId: string
  x: number
  y: number
  w: number
  h: number
  tone: 'delete' | 'change' // 删除用红色，其他改动用蓝色
  note: string // 写在框旁边的话，如"删除"、"改成「登录」"
  targets: string[] // 这个标记对应的元素
  summary: string // 给 agent 看的一句话，如"删除节点「登录」"
}

export interface DrawPlan {
  nodes: PlannedNode[]
  edges: PlannedEdge[]
  texts: PlannedText[]
  lines?: PlannedLine[] // 只有 trace_image 会产生
  images?: PlannedImage[] // 只有 add_image（含排好的 add_math）会产生
  frames?: PlannedFrame[]
  frameEdits?: { elementId: string; title: string }[]
  frameLayout?: PlannedFrameLayout
  frameChecks?: Record<string, string> // 排版期间卡片的位置或成员有变化时，要求重新规划
  // 换掉节点里或连线上的文字；textId 是新文字元素的 id。relayout 为 true 表示文字没变，只是节点改了形状或大小，要重新摆一下
  updates: { elementId: string; textId: string; label: string | null; relayout?: boolean }[]
  textEdits: { elementId: string; text: string }[] // 改独立文字的内容
  styles: PlannedStyle[]
  deletes: string[] // 要删的元素（节点、连线、独立文字、手绘笔画）。绑在上面的文字、连着被删节点的 agent 连线由页面一并处理
  moves: PlannedMove[] // 要平移的元素（节点、独立文字、手绘单笔/整组、图片）
  reroutes?: PlannedReroute[] // 节点移动后，主进程为受影响连线重新算出的绕障折线
  markers: PlannedMarker[] // 只有提议里才有：改动先不执行，画一个标记框告诉用户"打算改这里"
  moveGhosts?: PlannedMoveGhost[] // 只有提议里才有：移动目标落点的可拖拽虚线预览框
  targetGroups: string[][] // 每条改动指令对应的元素。一组手写是好几个元素，要合在一起标记
  existingRefs: string[] // 这批指令引用到的已有元素（Excalidraw id），页面执行前要确认它们还在
  // 用稳定 id（元素自己的 id）而不是 N1/I1 这类短编号引用的元素：不会随版本错位，不要求 base_version，但执行前同样要确认还在
  stableRefs?: string[]
  pageReviews?: { elementId: string; opinions: Opinion[] }[] // 只有 review_page 会产生
  modifiedRefs: string[] // 其中要被改动或删除的。这些元素在 agent 读过之后不能被别人动过
}

// 提议被接受时才执行的改动。存在请求上，跟着 pending.json 落盘。
export interface PendingChanges {
  updates: DrawPlan['updates']
  textEdits: DrawPlan['textEdits']
  styles: PlannedStyle[]
  deletes: string[]
  frameEdits?: DrawPlan['frameEdits']
  frameLayout?: PlannedFrameLayout
  moves?: PlannedMove[]
  reroutes?: PlannedReroute[]
  moveGhosts?: {
    ghostId: string
    frameId: string
    targetKey: string
    elementIds: string[]
    x: number
    y: number
    dx: number
    dy: number
    summary: string
  }[]
  markers: { frameId: string; targets: string[]; summary: string }[]
}

export interface MathRenderRequest {
  latex: string
  display: boolean
  fontSize: number
  color: string
}

// width / height 是画布上的显示尺寸；dataURL 是按更高倍率栅格化的 PNG
export type MathRenderResult = { ok: true; dataURL: string; width: number; height: number } | { ok: false; error: string }
export type MathRenderer = (items: MathRenderRequest[]) => Promise<MathRenderResult[]>

/**
 * 新题目卡片的落点：代理的 add_frame 和页面上导入 PDF 建卡片共用，保证两边排出来一致。
 * 没有锚点时放在已有内容下方；有锚点时放在它右边或同一行下方，并沿放置方向越过挡路的元素。
 * 直接改写 frame 的 x / y。
 */
export function placeFrameBox(
  frame: Bbox,
  anchor: Bbox | undefined,
  side: 'right' | 'below',
  cards: readonly Bbox[],
  obstacles: readonly Bbox[],
  start: readonly [number, number] = [100, 100]
): void {
  const hit = (box: Bbox) => frame.x < box.x + box.w && frame.x + frame.w > box.x && frame.y < box.y + box.h && frame.y + frame.h > box.y
  if (!anchor) {
    frame.x = obstacles.length ? Math.min(...obstacles.map((box) => box.x)) : start[0]
    frame.y = obstacles.length ? Math.max(...obstacles.map((box) => box.y + box.h)) + FRAME_GAP : start[1]
    return
  }
  if (side === 'right') {
    frame.x = anchor.x + anchor.w + FRAME_GAP
    frame.y = anchor.y
  } else {
    const row = cards.filter((box) => Math.abs(box.y - anchor.y) <= 40)
    frame.x = anchor.x
    frame.y = Math.max(anchor.y + anchor.h, ...row.map((box) => box.y + box.h)) + FRAME_GAP
  }
  // 保持对齐，沿放置方向越过挡路元素。
  for (;;) {
    const hits = obstacles.filter(hit)
    if (!hits.length) return
    if (side === 'right') frame.x = Math.max(...hits.map((box) => box.x + box.w)) + FRAME_GAP
    else frame.y = Math.max(...hits.map((box) => box.y + box.h)) + FRAME_GAP
  }
}

// 节点的绑定文字即使在旧场景里缺少 frameId，也要和它的容器一起走。
interface FrameMember {
  id: string
  frameId?: string | null
  containerId?: string | null
  isDeleted?: boolean
}

export function frameMemberIds(elements: Iterable<FrameMember>, frameId: string): string[] {
  const live = [...elements].filter((el) => !el.isDeleted)
  const ids = new Set(live.filter((el) => el.frameId === frameId).map((el) => el.id))
  for (const el of live) if (el.containerId && ids.has(el.containerId)) ids.add(el.id)
  return [...ids]
}

export function frameLayoutStamp(
  elements: ReadonlyMap<string, FrameMember & { x: number; y: number; width: number; height: number; version?: number }>,
  frameId: string
): string {
  const frame = elements.get(frameId)
  if (!frame || frame.isDeleted) return ''
  return JSON.stringify([frameId, ...frameMemberIds(elements.values(), frameId).sort()].map((id) => {
    const { x, y, width, height, version } = elements.get(id)!
    return [id, x, y, width, height, version]
  }))
}

// 规划用估算尺寸检查冲突，页面用相同规则按实际元素包围盒扩框和平移。
export function layoutFrameBoxes(input: readonly { id: string; box: Bbox; children?: Bbox[]; reflow?: boolean }[]) {
  const overlapsY = (a: Bbox, b: Bbox) => a.y < b.y + b.h && a.y + a.h > b.y
  const overlapsX = (a: Bbox, b: Bbox) => a.x < b.x + b.w && a.x + a.w > b.x
  const cards = input.map(({ id, box: before, children, reflow }) => {
    const box = { ...before }
    for (const child of children ?? []) {
      const right = Math.max(box.x + box.w, child.x + child.w + FRAME_PAD)
      const bottom = Math.max(box.y + box.h, child.y + child.h + FRAME_PAD)
      box.x = Math.min(box.x, child.x - FRAME_PAD)
      box.y = Math.min(box.y, child.y - FRAME_PAD)
      box.w = right - box.x
      box.h = bottom - box.y
    }
    const grew = box.w !== before.w || box.h !== before.h
    return { id, before, box, grew, writing: children !== undefined, reflow: reflow || grew, dx: 0, dy: 0 }
  })
  const ordered = cards.sort((a, b) => a.before.y - b.before.y || a.before.x - b.before.x)
  const rows: (typeof cards)[] = []
  const fixed: typeof cards = []
  for (const card of ordered) {
    const row = rows.at(-1)
    if (row && card.before.y - row[0].before.y <= 40) row.push(card)
    else rows.push([card])
    // 先给正在写入的卡片保留扩框位置。同批两张写入卡扩框后互相撞上时，按原位置顺序让后一张避开。
    if (card.writing && !fixed.some(other => overlapsX(card.box, other.box) && overlapsY(card.box, other.box) &&
      !(overlapsX(card.before, other.before) && overlapsY(card.before, other.before)))) {
      fixed.push(card)
    }
  }
  const fixedSet = new Set(fixed)
  const earlier = [...fixed]
  for (const row of rows) {
    const movable = row.filter(card => !fixedSet.has(card)).sort((a, b) => a.before.x - b.before.x)
    const left: typeof cards = []
    for (const card of movable) {
      const { box } = card
      // 即使上沿错开，原本在写入卡右侧的相邻卡仍优先向右让位。
      const obstacles = [...left, ...fixed.filter(other => other.before.x <= card.before.x &&
        (row.includes(other) || overlapsY(card.before, other.before)))].sort((a, b) => a.box.x - b.box.x)
      for (const other of obstacles) {
        const prev = other.box
        if (!(card.reflow || card.dx || other.reflow || other.dx)) continue
        if (overlapsX(box, prev) && overlapsY(box, prev)) {
          const shift = prev.x + prev.w + FRAME_GAP - box.x
          box.x += shift
          card.dx += shift
        }
      }
      left.push(card)
    }
    let dy = 0
    // 一起移动本行需要让位的卡片。移动后可能碰到另一张已放好的卡片，继续往下找空位。
    for (;;) {
      let next = dy
      for (const other of earlier) {
        const prev = other.box
        for (const { box, reflow, dx } of movable) {
          if (!(reflow || dx || dy || other.reflow || other.dx || other.dy)) continue
          if (overlapsX(box, prev) && overlapsY({ ...box, y: box.y + dy }, prev)) {
            next = Math.max(next, prev.y + prev.h + FRAME_GAP - box.y)
          }
        }
      }
      if (next === dy) break
      dy = next
    }
    for (const card of movable) {
      card.dy = dy
      card.box.y += dy
    }
    earlier.push(...movable)
  }
  return cards.filter(({ grew, dx, dy }) => grew || dx || dy)
}
