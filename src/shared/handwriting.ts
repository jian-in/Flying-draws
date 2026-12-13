// 「批改这几步」：选中自己手写的解答，让代理逐步标对错，第一处错误给出正确写法。
// 这里只做纯计算：认出要批改的笔迹、按行分组、找批注和改正写法的空位、拼出交给代理的目标。
import { FRAME_REF_PREFIX, frameMemberIds } from './canvasPlan.ts'
import { isFormulaElement } from './mathFollowUp.ts'

export type InkBox = { x: number; y: number; w: number; h: number }
export type InkRow = InkBox & { count: number }

export type InkCandidate = {
  id: string
  type: string
  isDeleted?: boolean
  frameId?: string | null
  name?: string | null
  customData?: Record<string, unknown> | null
  x: number
  y: number
  width: number
  height: number
  angle?: number
  points?: readonly (readonly number[])[]
  containerId?: string | null
}

export type HandwritingTarget = {
  ids: string[]
  strokes: number
  texts: number
  frameId: string | null
  title: string | null
  /** 拍截图时卡片左上角；代理读到的卡片位置变了，就按同样的位移换算坐标 */
  frameAt: { x: number; y: number } | null
  rows: InkRow[]
  box: InkBox
  /** 批注那一列的左边：笔迹右边再往右，避开这一段高度里已有的东西 */
  markX: number
  /** 改正写法的起点：笔迹下方避开已有的东西 */
  fixAt: { x: number; y: number }
  /** 截图和画布上下文只带这些元素：卡片和卡片里除没选中的手写以外的内容，或者笔迹和压在底下的图片 */
  contextIds: string[]
}

/** 批注一列预留的宽度：「× 」加 12 个字左右的理由 */
export const MARK_COLUMN_WIDTH = 280
/** 改正写法预留的大小：三四步推导 */
const FIX_AREA = { w: 420, h: 200 }
const GAP = 24

// 文字和 freedraw 的外框。freedraw 以起点为 (x, y)，往左或往上画时 points 带负坐标，所以按点算；
// 旋转过的元素绕外框中心转（和 Excalidraw 一致），再取转完以后的外框。
export function inkBox(el: InkCandidate): InkBox {
  const corners = (x: number, y: number, w: number, h: number): [number, number][] => [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]
  let pts: [number, number][] =
    el.type === 'freedraw' && el.points && el.points.length > 0
      ? el.points.map(([px, py]) => [el.x + px, el.y + py])
      : corners(el.x, el.y, Math.abs(el.width), Math.abs(el.height))
  const angle = el.angle ?? 0
  if (angle) {
    const b = boundsOf(pts)
    const cx = b.x + b.w / 2
    const cy = b.y + b.h / 2
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    pts = pts.map(([px, py]) => [cx + (px - cx) * cos - (py - cy) * sin, cy + (px - cx) * sin + (py - cy) * cos])
  }
  return boundsOf(pts)
}

function boundsOf(pts: readonly (readonly [number, number])[]): InkBox {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const [px, py] of pts) {
    if (px < minX) minX = px
    if (px > maxX) maxX = px
    if (py < minY) minY = py
    if (py > maxY) maxY = py
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

function clip(b: InkBox, to: InkBox): InkBox {
  const x = Math.max(b.x, to.x)
  const y = Math.max(b.y, to.y)
  const right = Math.min(b.x + b.w, to.x + to.w)
  const bottom = Math.min(b.y + b.h, to.y + to.h)
  return right >= x && bottom >= y ? { x, y, w: right - x, h: bottom - y } : b
}

type Row = { left: number; top: number; right: number; bottom: number; count: number }

/**
 * 把笔迹按行分组。先用普通大小的笔画按纵向重叠分行（容差取字高中位数的 1/5），再处理三类特殊笔画：
 * - 分数线（扁而宽）：上下各有一行和它横向重叠、离得不到一个字高时，把这两行连同它并成一行；
 * - 高笔画（积分号、大括号，超过 2.2 个字高）：只并进纵向中心所在的那行，不撑高这一行，免得把上下两行连起来；
 * - 上下标：自成一行而且矮小（不到 0.6 个字高）、和相邻行上下相距不到 0.6 个字高、横向挨着的，并进那一行。
 * 宁可拆开也不并错：并错了两步的批注会叠在同一个位置。
 */
export function handwritingRows(boxes: readonly InkBox[]): InkRow[] {
  if (boxes.length === 0) return []
  const sized = boxes.map((b) => b.h).filter((h) => h >= 4).sort((a, b) => a - b)
  const m = sized.length ? sized[Math.floor(sized.length / 2)] : 20
  const tol = Math.max(3, m * 0.2)
  const isBar = (b: InkBox) => b.h <= Math.max(4, m * 0.3) && b.w >= m * 0.6
  const isTall = (b: InkBox) => b.h > m * 2.2
  const xOverlap = (r: Row, b: InkBox) => r.left < b.x + b.w && b.x < r.right
  const add = (r: Row, b: InkBox, grow = true) => {
    r.left = Math.min(r.left, b.x)
    r.right = Math.max(r.right, b.x + b.w)
    if (grow) {
      r.top = Math.min(r.top, b.y)
      r.bottom = Math.max(r.bottom, b.y + b.h)
    }
    r.count += 1
  }
  let rows: Row[] = []
  const merge = (a: Row, b: Row) => {
    a.left = Math.min(a.left, b.left)
    a.right = Math.max(a.right, b.right)
    a.top = Math.min(a.top, b.top)
    a.bottom = Math.max(a.bottom, b.bottom)
    a.count += b.count
    rows = rows.filter((r) => r !== b)
  }

  for (const b of boxes.filter((b) => !isBar(b) && !isTall(b)).sort((p, q) => p.y - q.y)) {
    const row = rows[rows.length - 1]
    if (row && b.y <= row.bottom + tol) add(row, b)
    else rows.push({ left: b.x, top: b.y, right: b.x + b.w, bottom: b.y + b.h, count: 1 })
  }

  for (const bar of boxes.filter(isBar).sort((p, q) => p.y - q.y)) {
    const mid = bar.y + bar.h / 2
    const inside = rows.find((r) => mid >= r.top - tol && mid <= r.bottom + tol)
    if (inside) { add(inside, bar); continue }
    const above = rows.filter((r) => r.bottom <= mid && mid - r.bottom <= m && xOverlap(r, bar)).sort((p, q) => q.bottom - p.bottom)[0]
    const below = rows.filter((r) => r.top >= mid && r.top - mid <= m && xOverlap(r, bar)).sort((p, q) => p.top - q.top)[0]
    if (above && below) { merge(above, below); add(above, bar) }
    else if (above ?? below) add((above ?? below)!, bar)
    else rows.push({ left: bar.x, top: bar.y, right: bar.x + bar.w, bottom: bar.y + bar.h, count: 1 })
  }

  for (const t of boxes.filter(isTall)) {
    const mid = t.y + t.h / 2
    const home = rows.find((r) => mid >= r.top && mid <= r.bottom) ??
      [...rows].sort((p, q) => Math.abs((p.top + p.bottom) / 2 - mid) - Math.abs((q.top + q.bottom) / 2 - mid))[0]
    if (home) add(home, t, false)
    else rows.push({ left: t.x, top: t.y, right: t.x + t.w, bottom: t.y + t.h, count: 1 })
  }

  rows.sort((p, q) => p.top - q.top)
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    if (rows.length < 2 || r.bottom - r.top >= m * 0.6) continue
    const near = (o: Row | undefined) => {
      if (!o) return Infinity
      const gap = o.top >= r.bottom ? o.top - r.bottom : r.top - o.bottom
      const xGap = Math.max(0, o.left - r.right, r.left - o.right)
      return gap <= m * 0.6 && xGap <= m ? gap : Infinity
    }
    const prev = rows[i - 1]
    const next = rows[i + 1]
    const target = near(prev) <= near(next) ? prev : next
    if (target && Math.min(near(prev), near(next)) < Infinity) {
      merge(target, r)
      i = -1
    }
  }
  return rows
    .sort((p, q) => p.top - q.top)
    .map((r) => ({ x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top, count: r.count }))
}

const overlaps = (a: InkBox, b: InkBox) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** 从 x 起往右找一段宽 width、覆盖 band 这段高度的空位：碰到东西就挪到它右边 */
function slideRight(x: number, band: InkBox, width: number, obstacles: readonly InkBox[]): number {
  for (let i = 0; i < 100; i++) {
    const hit = obstacles.filter((o) => overlaps(o, { x, y: band.y, w: width, h: band.h }))
    if (!hit.length) break
    x = Math.max(...hit.map((o) => o.x + o.w)) + GAP
  }
  return x
}

/** 从 y 起往下找一块 w×h 的空位：碰到东西就挪到它下面 */
function slideDown(x: number, y: number, size: { w: number; h: number }, obstacles: readonly InkBox[]): number {
  for (let i = 0; i < 100; i++) {
    const hit = obstacles.filter((o) => overlaps(o, { x, y, w: size.w, h: size.h }))
    if (!hit.length) break
    y = Math.max(...hit.map((o) => o.y + o.h)) + GAP
  }
  return y
}

const isAgentAuthored = (el: InkCandidate) => {
  const fd = el.customData?.flyingdraws
  return Boolean(fd && typeof fd === 'object' && (fd as { author?: unknown }).author === 'agent')
}
const isFrame = (el: InkCandidate) => el.type === 'frame' || el.type === 'magicframe'
const isUserInk = (el: InkCandidate) => !isAgentAuthored(el) && (el.type === 'freedraw' || (el.type === 'text' && !el.containerId))

/**
 * 「批改这几步」要批改的笔迹：选区里用户自己画的笔画（至少一笔）和用户打的独立文字。
 * 代理画的东西、公式、图片、卡片不算进来，也不挡着。笔迹全在同一张卡片里时才带上这张卡片（里面通常有题图）；
 * 有一笔在卡片外或在别的卡片里，就按不在卡片里处理。
 */
function pickInk(elements: readonly InkCandidate[], pickedIds: readonly string[]) {
  if (pickedIds.length === 0) return null
  const picked = new Set(pickedIds)
  const live = elements.filter((el) => !el.isDeleted)
  const ink = live.filter((el) => picked.has(el.id) && isUserInk(el))
  const strokes = ink.filter((el) => el.type === 'freedraw').length
  if (strokes === 0) return null
  const homes = new Set(ink.map((el) => el.frameId ?? null))
  const only = homes.size === 1 ? [...homes][0] : null
  const frame = only ? live.find((el) => el.id === only && isFrame(el)) : undefined
  return { live, ink, strokes, frame }
}

/** 选区统计用的轻量版：只数笔数、找所在卡片，不算分行和空位（拖动时每帧都会调） */
export function inkSelection(elements: readonly InkCandidate[], pickedIds: readonly string[]): { strokes: number; title: string | null } | null {
  const got = pickInk(elements, pickedIds)
  return got ? { strokes: got.strokes, title: got.frame ? String(got.frame.name ?? '') : null } : null
}

export function handwritingTarget(elements: readonly InkCandidate[], pickedIds: readonly string[]): HandwritingTarget | null {
  const got = pickInk(elements, pickedIds)
  if (!got) return null
  const { live, ink, strokes, frame } = got
  const frameBox = frame ? { x: frame.x, y: frame.y, w: Math.abs(frame.width), h: Math.abs(frame.height) } : null
  // 卡片会把伸出边界的部分裁掉，截图里看不到，按裁剪后的样子算
  const boxes = ink.map((el) => (frameBox ? clip(inkBox(el), frameBox) : inkBox(el)))
  const left = Math.min(...boxes.map((b) => b.x))
  const top = Math.min(...boxes.map((b) => b.y))
  const right = Math.max(...boxes.map((b) => b.x + b.w))
  const bottom = Math.max(...boxes.map((b) => b.y + b.h))
  const box = { x: left, y: top, w: right - left, h: bottom - top }
  const inkIds = new Set(ink.map((el) => el.id))
  // 卡片里：障碍是卡片里的其他东西（卡片外的由扩框避让处理）；不在卡片里：障碍是卡片外的东西和整张卡片
  const others = live.filter((el) => !inkIds.has(el.id) && !(el.type === 'text' && el.containerId))
  const obstacles = (frame ? others.filter((el) => el.frameId === frame.id) : others.filter((el) => !el.frameId)).map(inkBox)
  const markX = slideRight(right + GAP, box, MARK_COLUMN_WIDTH, obstacles)
  const fixY = slideDown(left, bottom + 40, FIX_AREA, obstacles)
  const contextIds = frame
    ? [frame.id, ...frameMemberIds(live, frame.id).filter((id) => {
        const el = live.find((e) => e.id === id)
        return !el || inkIds.has(id) || !(el.type === 'freedraw' && isUserInk(el))
      })]
    : [...inkIds, ...live.filter((el) => el.type === 'image' && !isFormulaElement(el) && overlaps(inkBox(el), box)).map((el) => el.id)]
  return {
    ids: ink.map((el) => el.id),
    strokes,
    texts: ink.length - strokes,
    frameId: frame?.id ?? null,
    title: frame ? String(frame.name ?? '') : null,
    frameAt: frameBox ? { x: frameBox.x, y: frameBox.y } : null,
    rows: handwritingRows(boxes),
    box,
    markX,
    fixAt: { x: left, y: fixY },
    contextIds
  }
}

export function gradeStepsDisplay(note: string): string {
  const q = note.trim()
  return q ? `批改这几步：${q}` : '批改这几步'
}

export const GRADE_COLORS = { ok: '#2f9e44', wrong: '#e03131', unclear: '#868e96', fix: '#1971c2' } as const

/** 批改目标的开头一句。主进程据此认出这是批改，不把笔迹压在图片上当成网页改稿的圈画 */
export const GRADE_GOAL_LEAD = '用户在画布上手写了一段解答'

/**
 * 「批改这几步」交给代理的目标：逐步判断用户手写的解答，在笔迹右侧一列标 ✓ / ✗，第一处错误给出正确写法。
 * 笔迹的行坐标、批注列和改正写法的位置都在页面上算好交给代理，不靠代理从截图里估。
 */
export function gradeStepsGoal(t: Pick<HandwritingTarget, 'frameId' | 'title' | 'frameAt' | 'strokes' | 'texts' | 'rows' | 'box' | 'markX' | 'fixAt'>, note: string): string {
  const q = note.trim()
  const r = Math.round
  const key = t.frameId ? `${FRAME_REF_PREFIX}${t.frameId}` : null
  const region = `{"x": ${r(t.box.x) - 20}, "y": ${r(t.box.y) - 20}, "w": ${r(t.box.w) + 40}, "h": ${r(t.box.h) + 40}}`
  const what = t.texts > 0 ? `${t.strokes} 笔手写和 ${t.texts} 段文字` : `${t.strokes} 笔手写`
  const where = key ? `，写在题目卡片「${t.title || '未命名卡片'}」（元素 ID ${t.frameId}）里` : ''
  const withFrame = key ? `，每个都带 frame "${key}"` : ''
  return [
    `${GRADE_GOAL_LEAD}，选中了其中 ${what}${where}（截图见附图，只含要批改的笔迹${key ? '和这张卡片里的其他内容' : '和压在底下的图片'}），请批改。`,
    q ? `用户补充：${q}` : '',
    `笔迹从上到下大致分成 ${t.rows.length} 行（画布坐标）：`,
    ...t.rows.map((row, i) => `  第 ${i + 1} 行：左 ${r(row.x)}、上 ${r(row.y)}、右 ${r(row.x + row.w)}、下 ${r(row.y + row.h)}`),
    `1. 先用 canvas_read（${key ? `frame 填 "${key}"` : `region 填 ${region}`}，image 填 "never"）取当前 base_version 和结构，截图已经附在上面，不用再要。` +
      (t.frameAt ? `截图时卡片左上角在 (${r(t.frameAt.x)}, ${r(t.frameAt.y)})，读到的位置变了的话，下面所有坐标按同样的位移平移。` : '') +
      '上面的分行只是参考：一行里写了两步、或一步跨了两行时，按实际的步骤来。',
    '2. 逐步判断：这一步能不能由上一步（或题目条件）推出来，计算、公式、定理的使用条件都要看。' +
      '只在第一处出错的地方判 wrong；后面因为它跟着错的步骤判 follows（承上步），和它无关的新错误照常判 wrong。看不清的字不要猜，判 unclear。',
    `3. 用 canvas_draw 的 grade_steps 一次交上所有步骤（x 填 ${r(t.markX)}${key ? `，frame 填 "${key}"` : ''}）：` +
      '每一步给 latex（把用户写的原样认成 LaTeX，写错的地方也照抄，接着上一行写的以「=」开头）、y（那一步所在行的上边）、verdict 和 reason（判错时 12 字以内说清错在哪，例如「漏了系数 2」「ln(a+b) 不能拆开」）；' +
      '只在代入数值、换元、省略极限号这类有前提的行写 why（如「代入 x=2」）。画布会先拿本地验算把每一步比一遍：两边不等的一律判错，抽样一致的标「抽样相符」，提示「需看取值条件」时核对题设，' +
      `然后在笔迹右侧画 ✓（${GRADE_COLORS.ok}）、✗（${GRADE_COLORS.wrong}）、承上步和看不清（${GRADE_COLORS.unclear}）。不要再自己逐个画 ✓ / ✗。` +
      '返回结果会说明哪一步被验算改判；你判对、验算判错时，先回看笔迹：是认错了字就删掉那几个批注重新交，确实写错了就照验算的结论讲。',
    `4. 有错时，从 (${r(t.fixAt.x)}, ${r(t.fixAt.y)}) 起用 add_derivation 从出错的上一步写起，给出正确做法：` +
      `一步只做一次变形，第二步起每步写 why，color "${GRADE_COLORS.fix}"，分式写成 \\frac 上下分式${withFrame ? '，带上同一个 frame' : ''}。全对就不用写。`,
    '不要移动、修改或删除用户的笔迹、题图和画布上已有的其他内容。最后用两三句话总结：哪几步对、第一处错在哪、该怎么改；全对就说全对，并点出最关键的一步。'
  ].filter(Boolean).join('\n')
}
