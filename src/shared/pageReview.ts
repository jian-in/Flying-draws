// 给页面截图提意见：一条意见长什么样、怎么说给代理听、改完怎么逐条对照。量的部分在 main/pageMeasure.ts。
// 纯函数，主进程和页面共用。
import { describeElement, elementsIn, type PageElement, type PageMark } from './codeMode.ts'
import type { Bbox } from './geometry.ts'

/** 前面几种是本机量出来的，taste 是代理提的设计判断 */
export type OpinionKind = 'contrast' | 'small' | 'tap' | 'cut' | 'wide' | 'broken' | 'bare' | 'taste'

export interface Opinion {
  /** 种类加上根子（哪两种颜色、哪个组件的哪个标签），不带行号：重拍后同一个问题还是同一个 id，「不用再提」也按它记 */
  id: string
  kind: OpinionKind
  title: string
  why: string
  fix: string
  /** 在截图上的位置（原图像素），编号钉在第一个上 */
  boxes: Bbox[]
  /** 最要紧的那一处是哪个元素；整页的问题没有 */
  element?: PageElement
  /** 同一个毛病还出在哪些别的元素上 */
  also?: string[]
  /** 用户打了勾，要改 */
  picked?: boolean
  /** 用户说过不用再提 */
  quiet?: boolean
  /** 哪个代理提的；本机量出来的不写 */
  by?: string
}

/** 上一张打了勾的那条，改完重拍后怎么样了。look 是量不出来、要用户自己看的 */
export interface OpinionCheck {
  title: string
  state: 'fixed' | 'still' | 'gone' | 'look'
  note: string
}

/** 代理交上来的一条；at 是哪个元素 */
export interface GivenOpinion {
  at?: string
  title: string
  why: string
  fix: string
}

/** 本机量出来的最多列几条，碍事的在前 */
export const MAX_MEASURED = 10
const MAX_LISTED = 130

/** 给代理看的一条：说清是什么问题、建议怎么改、在哪 */
export const describeOpinion = (o: Opinion): string =>
  `${o.title}：${o.why}。可以这样改：${o.fix}${o.element ? `。位置：${describeElement(o.element)}` : ''}${o.also?.length ? `，还有 ${o.also.join('、')}` : ''}`

const boxOf = ({ x, y, w, h }: PageElement): Bbox => ({ x, y, w, h })
/** 同一个问题：根子没变，或者同一个元素上换了个样子还在（文字是最稳的凭据，没有文字才看标签） */
const sameProblem = (a: Opinion, b: Opinion): boolean => a.kind === b.kind && (a.id === b.id || Boolean(
  a.element && b.element && a.element.component === b.element.component && (a.element.text || b.element.text ? a.element.text === b.element.text : a.element.tag === b.element.tag)
))

/** 新图上的同一个元素，离原来位置近的在前。光一个 span、没有类名也不知道组件的，文字变了就不敢认 */
function findAgain({ element, boxes }: Opinion, elements: readonly PageElement[]): PageElement[] {
  const { component, tag, text, x, y } = element!
  const named = Boolean(component) || /[.#]/.test(tag)
  const alike = elements.filter((el) => el.component === component && (text && el.text === text || named && el.tag === tag))
  const exact = boxes.length > 1 ? [] : alike.filter((el) => el.text === text)
  const far = (el: PageElement) => Math.abs(el.x - x) + Math.abs(el.y - y)
  return (exact.length ? exact : alike).sort((a, b) => far(a) - far(b))
}

const FIXED: Record<Exclude<OpinionKind, 'contrast' | 'small' | 'taste'>, string> = {
  tap: '现在够大了', cut: '字都露出来了', wide: '不再横着滚', broken: '图片出来了', bare: '有说明了'
}

/** 改完重拍后，上一张打了勾的几条逐条对照 */
export function checkPicked(before: PageMark, after: PageMark): OpinionCheck[] {
  return (before.opinions ?? []).filter((o) => o.picked).map((o): OpinionCheck => {
    const { title, kind, element } = o
    if (kind === 'taste') return { title, state: 'look', note: '量不出来，你看一眼' }
    const still = after.opinions?.find((next) => sameProblem(next, o))
    if (still) return { title, state: 'still', note: `${still.boxes.length < o.boxes.length ? `少了几处，还剩 ${still.boxes.length} 处。` : ''}${still.why}` }
    if (kind === 'wide' || !element) return { title, state: 'fixed', note: FIXED.wide }
    const found = findAgain(o, after.elements)
    // 类名和文字都换了，或者整个拿掉了：不能说改好了
    if (!found.length) return { title, state: 'gone', note: '新图上找不到它了，你看一眼' }
    if (kind !== 'contrast' && kind !== 'small') return { title, state: 'fixed', note: FIXED[kind] }
    const key = kind === 'contrast' ? 'contrast' : 'size'
    const now = found.flatMap((el) => el[key] ?? [])
    // 底色换成渐变、图片之类，这回量不出来：也不能说改好了
    if (!now.length) return { title, state: 'look', note: '这回量不出来，你看一眼' }
    const least = Math.min(...now)
    if (kind === 'small') return { title, state: 'fixed', note: `字号 ${element.size} → ${least}px` }
    return { title, state: 'fixed', note: `对比度 ${element.contrast} → ${least}${least < 4.5 && (element.size ?? 16) < 18 ? '，离 4.5 还差一点' : ''}` }
  })
}

/**
 * 重拍的那张接着用上一张的意见：打了勾的逐条对照，没改好的还勾着；
 * 没打勾的设计意见跟着元素挪到新位置，元素没了就不再提。
 */
export function followUp(before: PageMark, after: PageMark): PageMark {
  const old = before.opinions ?? []
  const measured = (after.opinions ?? []).map((o) => (old.some((was) => was.picked && sameProblem(was, o)) ? { ...o, picked: true } : o))
  const taste = old.filter((o) => o.kind === 'taste' && !o.picked).flatMap((o) => {
    if (!o.element) return [o]
    const [element] = findAgain(o, after.elements)
    return element ? [{ ...o, element: { ...element }, boxes: [boxOf(element)] }] : []
  })
  const checks = checkPicked(before, after)
  return { ...after, opinions: [...measured, ...taste], ...(checks.length ? { checks } : {}) }
}

/** 代理交上来的一条变成意见 */
export const tasteOpinion = ({ title, why, fix }: GivenOpinion, element?: PageElement): Opinion => ({
  id: `taste|${title}`, kind: 'taste', title, why, fix, boxes: element ? [boxOf(element)] : [], ...(element ? { element: { ...element } } : {})
})

/** 代理补的几条放进截图：说过的同一条换成新的，打过的勾留着 */
export function addOpinions(mark: PageMark, added: readonly Opinion[], by: string): PageMark {
  const old = mark.opinions ?? []
  const was = new Map(old.map((o) => [o.id, o]))
  const ids = new Set(added.map((o) => o.id))
  return { ...mark, opinions: [...old.filter((o) => !ids.has(o.id)), ...added.map((o) => ({ ...o, by, ...(was.get(o.id)?.picked ? { picked: true } : {}) }))] }
}

/** 代理说的「哪个元素」：E 编号、看得见的文字、组件名，或者原图像素坐标 "x,y" */
export function elementAt(at: string, elements: readonly PageElement[]): PageElement | null {
  const key = at.trim().replace(/^[「『"'“]+|[」』"'”]+$/g, '').trim()
  if (!key) return null
  const number = /^E(\d+)$/i.exec(key)
  if (number) return elements[Number(number[1]) - 1] ?? null
  const smallest = (list: readonly PageElement[]) => [...list].sort((a, b) => a.w * a.h - b.w * b.h)[0] ?? null
  const point = /^(\d+)\s*[,，]\s*(\d+)$/.exec(key)
  if (point) {
    const [x, y] = [Number(point[1]), Number(point[2])]
    const hit = elementsIn(elements, { x, y, w: 0, h: 0 })[0] ?? null
    // 看图估的坐标常差几个像素：只点中了大片的底时，认旁边最近的那个小的
    const whole = Math.max(0, ...elements.map((el) => el.w * el.h))
    if (hit && hit.w * hit.h < whole * 0.08) return hit
    const near = elements.filter((el) => Math.hypot(Math.max(el.x - x, 0, x - el.x - el.w), Math.max(el.y - y, 0, y - el.y - el.h)) <= 24)
    return smallest(near) ?? hit
  }
  return smallest(elements.filter((el) => el.text === key)) ?? smallest(elements.filter((el) => el.text?.includes(key)))
    ?? elements.find((el) => el.root && el.component === key) ?? null
}

/** 「照打勾的改」交给代理的目标。是哪几条由画布描述列在截图下面，这里不重复 */
export function pickedGoal(count: number): string {
  return [
    `照用户打了勾的 ${count} 条意见改这个页面。是哪几条、为什么、怎么改、写在源码哪一行，下面的截图那里都列着，开头是「用户打了勾要改」。只改这 ${count} 条，别的先不动。`,
    '同一个组件出现在好几处的，改组件本身，不用逐处改。给的颜色和尺寸是刚好够用的值，项目里有自己的颜色变量就挑接近的用。',
    '改完画布会重拍一张，把这几条再量一遍。结果里逐条说怎么改的、动了哪个文件；哪条你觉得不该这样改，说理由，别硬改。'
  ].join('\n')
}

/** 意见列在窄窄的侧栏里，长了没人看 */
export const BRIEF = 'title 不超过 18 个字，why 和 fix 各一句话、不超过 45 个字。'

/** 列给代理挑的元素：带 E 编号。太多时先留组件外层、能点的和有字的 */
function listed(elements: readonly PageElement[]): string[] {
  const worth = (el: PageElement) => (el.root ? 2 : 0) + (/^(button|a|input|select|textarea|h[1-6])\b/.test(el.tag) ? 2 : 0) + (el.text ? 1 : 0)
  return elements.map((el, i) => ({ el, i })).filter(({ el }) => worth(el) > 0)
    .sort((a, b) => worth(b.el) - worth(a.el) || a.i - b.i).slice(0, MAX_LISTED).sort((a, b) => a.i - b.i)
    .map(({ el, i }) => `E${i + 1} <${el.tag}>${el.text ? `「${el.text}」` : ''}${el.component ? ` ${el.component}` : ''} (${el.x},${el.y}) ${el.w}×${el.h}${el.size ? ` 字${el.size}` : ''}`)
}

/** 「让代理补几条」交给代理的目标：只说量不出来的 */
export function reviewGoal(imageId: string, size: { w: number; h: number }, mark: PageMark): string {
  const measured = (mark.opinions ?? []).filter((o) => o.kind !== 'taste')
  const said = (mark.opinions ?? []).filter((o) => o.kind === 'taste')
  return [
    `给画布上这张页面截图提几条设计意见。附图就是它，像素 ${size.w}×${size.h}，标题「${mark.title || '未命名'}」。`,
    measured.length ? `这些本机已经量出来了，不用再说：\n${measured.map((o) => `- ${o.title}`).join('\n')}` : '对比度、字号、点击区域本机已经量过，没有问题，不用再说。',
    ...(said.length ? [`这些已经有人提过了，别重复：\n${said.map((o) => `- ${o.title}`).join('\n')}`] : []),
    '你只说量不出来的：主次分不分得清、一眼先看到什么、对齐和间距、该放一起的有没有放一起、用词清不清楚、同类东西样子一不一致、有没有少了该有的状态。',
    `挑最影响使用的，最多 3 条；没那么多就少说，别凑数。每条落到一个具体元素，说清楚为什么碍事、具体怎么改。${BRIEF}不写「更现代」「更美观」这种空话。`,
    '只看不改：不改代码，不动画布上别的东西。',
    `用 canvas_draw 的 review_page 一次交上，image 填 ${JSON.stringify(imageId)}（稳定 ID，不用先读画布），每条的 at 填下面的 E 编号，title、why、fix 都用中文。交完用一句话收尾，不用重复内容。`,
    '页面上的元素（编号、标签、文字、组件、位置、大小、字号）：',
    ...listed(mark.elements)
  ].join('\n').slice(0, 15_000)
}
