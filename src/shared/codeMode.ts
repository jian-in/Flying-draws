// 编程模式：画板分学习和编程两种，以及页面截图上「每个元素在哪、来自哪段源码」的记录和对照。
// 主进程和页面共用，纯函数。坐标都是截图的原图像素。
import type { Bbox } from './geometry.ts'
import type { Opinion, OpinionCheck } from './pageReview.ts'

/** 模式记在画板文件的 flyingdraws.mode 里；没写过的画板都是学习模式 */
export type BoardMode = 'study' | 'code'
export const boardModeOf = (value: unknown): BoardMode => (value === 'code' ? 'code' : 'study')

export interface PageElement extends Bbox {
  /** 标签名，带 id 或头两个类名，如 button.add */
  tag: string
  text?: string
  /** 写出这个元素的组件 */
  component?: string
  /** 相对项目目录的路径和行号，如 src/App.jsx:18；有的框架只给得出文件 */
  source?: string
  /** 组件最外层的元素，画组件轮廓时用 */
  root?: true
  /** 字号（像素）和字与底色的对比度，拍的时候量的 */
  size?: number
  contrast?: number
}

/** 拍页面时记在图片元素 customData.flyingdraws.page 里，跟着画板走 */
export interface PageMark {
  title: string
  elements: PageElement[]
  /** 对这一屏的意见，用户在上面打勾 */
  opinions?: Opinion[]
  /** 改完重拍的：上一张打了勾的几条各怎么样了 */
  checks?: OpinionCheck[]
}

/** 一处圈画对着页面截图上的哪些元素；box 是画布坐标 */
export interface PageHit {
  image: string
  by: string
  box: Bbox
  elements: PageElement[]
}

/** 拍下来的一屏。hash 是图片内容的 sha256，也当图片的文件 id */
export interface PageShot extends PageMark {
  hash: string
  mimeType: 'image/png' | 'image/jpeg'
  dataURL: string
  url: string
  width: number
  height: number
  viewport: { w: number; h: number }
  full: boolean
}

/** 照着哪一张重拍 */
export interface PageTarget {
  url: string
  viewport: { w: number; h: number }
  full: boolean
  hash: string
}

export interface PageState {
  open: boolean
  url: string
  title: string
  loading: boolean
  error: string | null
  /** 页面宽度：null 是跟着窗口走 */
  width: number | null
  canGoBack: boolean
  canGoForward: boolean
}

export interface ProjectScript {
  name: string
  /** 实际会跑的命令，如 npm run dev */
  command: string
  /** package.json 里这条写的是什么 */
  detail?: string
}

export interface ProjectInfo {
  dir: string
  name: string
  files: string[]
  /** 文件太多，只列了前面一部分 */
  truncated: boolean
  scripts: ProjectScript[]
  /** 能直接打开的静态首页，没有开发命令时用 */
  staticPage: string | null
  url: string
  server: DevServerState
}

export interface DevServerState {
  status: 'stopped' | 'starting' | 'running' | 'failed'
  /** 正在跑的命令，如 npm run dev */
  command: string
  url: string
  message: string | null
}

const area = (b: Bbox): number => Math.max(0, b.w) * Math.max(0, b.h)
const overlapArea = (a: Bbox, b: Bbox): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
const covers = (outer: Bbox, inner: Bbox): boolean =>
  outer.x <= inner.x + 1 && outer.y <= inner.y + 1 && outer.x + outer.w >= inner.x + inner.w - 1 && outer.y + outer.h >= inner.y + inner.h - 1

/**
 * 圈住或指着的是哪几个元素。圈里有完整的元素就取最外层的那些（圈住一张卡片就说卡片，不逐个列里面的字）；
 * 圈得比元素小、或只是箭头点了一下，就取中心点所在的最里层元素。
 */
export function elementsIn(elements: readonly PageElement[], region: Bbox, limit = 3): PageElement[] {
  const inside = elements.filter((el) => area(el) > 0 && overlapArea(el, region) >= 0.6 * area(el))
  // 里外两层一样大时留里层：它带着文字，说得更具体。elements 按页面顺序排，外层在前
  const outer = inside.filter((el, i) => !inside.some((other, j) => {
    if (i === j || !covers(other, el)) return false
    return covers(el, other) ? j > i : true
  }))
  if (outer.length) return outer.sort((a, b) => area(b) - area(a)).slice(0, limit)
  const cx = region.x + region.w / 2
  const cy = region.y + region.h / 2
  let best: PageElement | null = null
  for (const el of elements) {
    if (cx < el.x || cx > el.x + el.w || cy < el.y || cy > el.y + el.h) continue
    if (!best || area(el) <= area(best)) best = el
  }
  return best ? [best] : []
}

const KIND_NAMES: Record<string, string> = {
  button: '按钮', a: '链接', input: '输入框', textarea: '输入框', select: '下拉框', img: '图片', svg: '图标', video: '视频', canvas: '画布',
  h1: '标题', h2: '标题', h3: '标题', h4: '标题', h5: '标题', h6: '标题', p: '文字', span: '文字', label: '标签', li: '列表项', ul: '列表', ol: '列表',
  nav: '导航', header: '页头', footer: '页脚', form: '表单', table: '表格', tr: '表格行', td: '单元格', th: '表头', main: '页面主体'
}

/** 给用户看的短名字：「新建任务」按钮 */
export function elementName(el: PageElement): string {
  const kind = KIND_NAMES[el.tag.split(/[.#]/)[0]] ?? (el.text ? '文字' : '区块')
  return el.text ? `「${el.text}」${kind}` : el.component ? `${el.component} 的${kind}` : kind
}

/** 源码位置只留文件名，给用户看 */
export const shortSource = (source: string): string => source.slice(source.lastIndexOf('/') + 1)

/** 给代理看的：<button.add>「新建任务」（组件 App，src/App.jsx:18） */
export function describeElement(el: PageElement): string {
  const from = [
    el.component ? `组件 ${el.component}` : '', el.source ?? '', el.size ? `字 ${el.size}px` : '', el.contrast ? `对比度 ${el.contrast}` : ''
  ].filter(Boolean).join('，')
  return `<${el.tag}>${el.text ? `「${el.text}」` : ''}${from ? `（${from}）` : ''}`
}
