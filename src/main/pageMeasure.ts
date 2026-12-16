// 在本机量页面：对比度（看截图上真实的底色）、字号、点击区域、被切掉的字、撑宽页面的东西。
// 宁可少说，不说错：底色太花、字被盖住、按设计省略的，都不判断。
import { describeElement, elementName, type PageElement } from '../shared/codeMode.ts'
import type { Bbox } from '../shared/geometry.ts'
import { MAX_MEASURED, type Opinion, type OpinionKind } from '../shared/pageReview.ts'
import type { Look, RawPage } from './pageElements.ts'

export interface Pixels {
  width: number
  height: number
  /** 每像素四字节，蓝绿红透明 */
  data: Uint8Array
}

type Rgb = [number, number, number]

const channel = (v: number): number => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
const luminance = ([r, g, b]: Rgb): number => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
/** WCAG 的对比度，1 到 21 */
export function contrastOf(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
const mix = (from: Rgb, to: Rgb, t: number): Rgb => from.map((v, i) => Math.round(v + (to[i] - v) * t)) as Rgb
const hex = (color: Rgb): string => `#${color.map((v) => v.toString(16).padStart(2, '0')).join('')}`

/** 这一小块里占得最多的颜色，也就是底色。占不到四成半（渐变、图片）返回 null */
export function groundOf({ width, height, data }: Pixels, box: Bbox): Rgb | null {
  const x0 = Math.max(0, Math.floor(box.x))
  const y0 = Math.max(0, Math.floor(box.y))
  const x1 = Math.min(width, Math.ceil(box.x + box.w))
  const y1 = Math.min(height, Math.ceil(box.y + box.h))
  if (x1 <= x0 || y1 <= y0) return null
  const stepX = Math.max(1, Math.floor((x1 - x0) / 64))
  const stepY = Math.max(1, Math.floor((y1 - y0) / 28))
  const buckets = new Map<number, { n: number; sum: Rgb }>()
  let total = 0
  for (let y = y0; y < y1; y += stepY) for (let x = x0; x < x1; x += stepX) {
    const i = (y * width + x) * 4
    const [b, g, r] = [data[i], data[i + 1], data[i + 2]]
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)
    const bucket = buckets.get(key) ?? { n: 0, sum: [0, 0, 0] }
    bucket.n += 1
    bucket.sum = [bucket.sum[0] + r, bucket.sum[1] + g, bucket.sum[2] + b]
    buckets.set(key, bucket)
    total += 1
  }
  const mean = ({ n, sum }: { n: number; sum: Rgb }): Rgb => sum.map((v) => v / n) as Rgb
  const top = [...buckets.values()].sort((a, b) => b.n - a.n)[0]
  const main = mean(top)
  // 同一个底色可能落在相邻的两格里，挨着的一起算
  const near = [...buckets.values()].filter((bucket) => mean(bucket).every((v, i) => Math.abs(v - main[i]) <= 10))
  const n = near.reduce((sum, bucket) => sum + bucket.n, 0)
  if (n < total * 0.45) return null
  return mean({ n, sum: near.reduce((sum, bucket) => sum.map((v, i) => v + bucket.sum[i]) as Rgb, [0, 0, 0] as Rgb) }).map(Math.round) as Rgb
}

/** 色相（度）、饱和度、亮度 */
function hslOf(color: Rgb): { hue: number; sat: number; light: number; spread: number } {
  const [r, g, b] = color.map((v) => v / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const light = (max + min) / 2
  const spread = max - min
  const hue = !spread ? 0 : ((max === r ? ((g - b) / spread) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4) * 60 + 360) % 360
  return { hue, sat: spread ? spread / (1 - Math.abs(2 * light - 1)) : 0, light, spread }
}
function rgbOf(hue: number, sat: number, light: number): Rgb {
  const reach = sat * Math.min(light, 1 - light)
  return [0, 8, 4].map((n) => {
    const k = (n + hue / 30) % 12
    return Math.round(255 * (light - reach * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
  }) as Rgb
}

/** 同一个颜色调深或调浅到刚好够，色相不变，不会调成灰扑扑的；调不到返回 null */
function adjusted(color: Rgb, against: Rgb, need: number): Rgb | null {
  const { hue, sat, light } = hslOf(color)
  // 很浅的颜色算出来饱和度虚高，照搬到深色会刺眼
  const kept = Math.min(sat, 0.8)
  for (let step = 0.01; step <= 1; step += 0.01) for (const next of [light - step, light + step]) {
    if (next < 0 || next > 1) continue
    const tried = rgbOf(hue, kept, next)
    if (contrastOf(tried, against) >= need + 0.08) return tried
  }
  return null
}

export function colorName(color: Rgb): string {
  const { hue, sat, light, spread } = hslOf(color)
  if (spread < 0.09 || (light > 0.93 && spread < 0.12)) return light > 0.95 ? '白' : light > 0.72 ? '浅灰' : light > 0.4 ? '灰' : light > 0.12 ? '深灰' : '黑'
  const name = hue < 15 || hue >= 345 ? '红' : hue < 42 ? '橙' : hue < 68 ? '黄' : hue < 170 ? '绿' : hue < 200 ? '青' : hue < 255 ? '蓝' : hue < 292 ? '紫' : '粉'
  return `${light > 0.72 ? '浅' : light < 0.28 ? '深' : ''}${name}${spread < 0.2 && sat < 0.3 ? '灰' : ''}`
}

const oneDigit = (value: number): number => Math.floor(value * 10 + 1e-6) / 10
const MAX_BOXES = 12
const MAX_ALSO = 5
/** 先说最碍事的 */
const WEIGHT: Record<Exclude<OpinionKind, 'taste'>, number> = { broken: 100, wide: 90, cut: 60, contrast: 50, tap: 40, small: 35, bare: 30 }

/** 差一点点的不念叨：4.5 的标准，4 以上就算过得去 */
const CLOSE_ENOUGH = 0.89

interface Found {
  kind: Exclude<OpinionKind, 'taste'>
  el: PageElement
  /** 说的是字、元素又比字宽得多时，只框那行字 */
  spot?: Bbox
  /** 根子一样的合成一条：对比度按颜色合（改一个颜色就全好），被切掉的按元素，别的按组件 */
  cause: string
  /** 越大越碍事 */
  score: number
  title(who: string, count: number): string
  why: string
  fix: string
}

function contrastProblem(look: Look, el: PageElement, ground: Rgb): Found | null {
  const [r, g, b, alpha] = look.ink!
  const ink = mix(ground, [r, g, b], alpha)
  const ratio = contrastOf(ink, ground)
  el.contrast = oneDigit(ratio)
  const size = look.size ?? 16
  const need = size >= 24 || (look.bold && size >= 18.66) ? 3 : 4.5
  if (look.off || ratio >= need * CLOSE_ENOUGH) return null
  // 白字只能靠加深底色；别的先调字
  const pale = luminance(ink) > 0.75
  const inkFix = pale ? null : adjusted(ink, ground, need)
  const groundFix = inkFix ? null : adjusted(ground, ink, need)
  // 12、13 的辅助小字颜色够了就看得清，不劝人放大，免得和正文分不出主次
  const tiny = size < 12
  return {
    kind: 'contrast', el, cause: `${hex(ink)}|${hex(ground)}`, score: WEIGHT.contrast + (need / ratio) * 12 + (look.tap ? 12 : 0),
    title: (who) => `${who}${ratio < 3 ? '看不清' : '偏淡，看着费劲'}`,
    why: `${colorName(ink)}字配${colorName(ground)}底，对比度 ${oneDigit(ratio)}，至少要 ${need}${tiny ? `，字也只有 ${oneDigit(size)}px` : ''}`,
    fix: `${inkFix ? `把字色调到 ${hex(inkFix)}` : groundFix ? `把底色调到 ${hex(groundFix)}` : '字和底换成差别大的两种颜色'}${tiny ? '，字放大到 12px 以上' : ''}`
  }
}

/** 量一遍，合并同类，挑最碍事的几条；顺手把字号和对比度记到元素上 */
export function measurePage(raw: RawPage, elements: PageElement[], pixels: Pixels): Opinion[] {
  const scale = pixels.width / raw.viewport.w
  const phone = raw.viewport.w <= 480
  const found: Found[] = []
  raw.elements.forEach(({ look }, i) => {
    const el = elements[i]
    if (!look || !el) return
    const cause = el.component ?? ''
    if (look.size) el.size = Math.round(look.size * 10) / 10
    const { line } = look
    const ground = look.ink && look.ink[3] > 0.02 && line
      ? groundOf(pixels, { x: (line.x - 2) * scale, y: (line.y - 2) * scale, w: (line.w + 4) * scale, h: (line.h + 4) * scale }) : null
    const spot = line && el.w > line.w * scale * 2 ? { x: Math.round(line.x * scale), y: Math.round(line.y * scale), w: Math.round(line.w * scale), h: Math.round(line.h * scale) } : undefined
    const faint = ground ? contrastProblem(look, el, ground) : null
    if (faint) found.push({ ...faint, spot })
    else if (look.size && (el.text?.length ?? 0) > 2) {
      const han = /\p{Script=Han}/u.test(el.text!)
      const floor = han ? 12 : 11
      if (look.size < floor) {
        found.push({ kind: 'small', el, spot, cause, score: WEIGHT.small + (12 - look.size) * 3, title: (who) => `${who.replace(/文字$/, '')}的字太小`, why: `只有 ${el.size}px，${han ? '中文' : ''}小于 ${floor}px 很费眼`, fix: '放大到 12px 以上，正文用 14px' })
      }
    }
    const least = phone ? 40 : 24
    // 细长的文字链接不难点，看的是面积；窄得不像话的才另算
    if (look.tap && !look.off && (look.tap.w * look.tap.h < least * least * 0.8 || Math.min(look.tap.w, look.tap.h) < least / 2)) {
      const [w, h] = [Math.round(look.tap.w), Math.round(look.tap.h)]
      found.push({ kind: 'tap', el, cause, score: WEIGHT.tap + least - Math.min(w, h), title: (who) => `${who}太小，不好点`, why: `能点的地方只有 ${w}×${h}，${phone ? '手指点至少要 40×40' : '至少要 24×24'}`, fix: `加内边距，让能点的地方到 ${least}×${least} 以上，图标本身不用变大` })
    }
    if (look.cut) {
      found.push({ kind: 'cut', el, cause: `${cause}|${el.tag}`, score: WEIGHT.cut, title: (who) => `${who}被切掉了一截`, why: look.cut === 'x' ? '文字比框宽，后半截看不到' : '文字比框高，下面的看不到', fix: look.cut === 'x' ? '让框跟着文字变宽，或允许换行' : '别写死高度，让框跟着内容长高' })
    }
    if (look.broken) found.push({ kind: 'broken', el, cause, score: WEIGHT.broken, title: (_who, n) => `有${n > 1 ? ` ${n} 张` : ''}图片没载出来`, why: '地址不对或者文件不在', fix: '检查图片地址，顺便给个载入失败时的样子' })
    if (look.bare) found.push({ kind: 'bare', el, cause, score: WEIGHT.bare, title: (_who, n) => `${n > 1 ? `${n} 个` : ''}输入框没写要填什么`, why: '没有标签也没有提示文字，只能靠猜', fix: '加一个看得见的标签' })
  })

  const groups = new Map<string, Found[]>()
  for (const item of found) {
    const id = `${item.kind}|${item.cause}`
    groups.set(id, [...(groups.get(id) ?? []), item])
  }
  // 一样严重时拿页面上先出现的当代表，但别拿「1.」「K」这种说不清的
  const nameable = ({ el }: Found) => Number((el.text?.length ?? 0) > 2)
  const opinions = [...groups].map(([id, items]) => {
    items.sort((a, b) => b.score - a.score || nameable(b) - nameable(a))
    const [worst] = items
    const also = [...new Set(items.filter(({ el }) => el.component !== worst.el.component || el.tag !== worst.el.tag).map(({ el: { size: _size, contrast: _contrast, text: _text, ...el } }) => describeElement(el)))].slice(0, MAX_ALSO)
    const who = `${elementName(worst.el)}${items.length > 1 ? `等 ${items.length} 处` : ''}`
    return {
      score: worst.score + Math.min(items.length, 10) * 0.5,
      opinion: { id, kind: worst.kind, title: worst.title(who, items.length), why: worst.why, fix: worst.fix, boxes: items.slice(0, MAX_BOXES).map(({ el, spot }) => spot ?? { x: el.x, y: el.y, w: el.w, h: el.h }), element: { ...worst.el }, ...(also.length ? { also } : {}) } as Opinion
    }
  })
  if (raw.wide) {
    const el = raw.wide.index === null ? undefined : elements[raw.wide.index]
    opinions.push({ score: WEIGHT.wide, opinion: {
      id: 'wide||', kind: 'wide', title: '页面比屏幕宽，会横着滚', why: `宽出去 ${raw.wide.by}px${el ? `，撑宽它的是 ${elementName(el)} <${el.tag}>` : ''}`,
      fix: '给撑宽的那块设最大宽度 100%，长内容允许换行或自己滚动', boxes: el ? [{ x: el.x, y: el.y, w: el.w, h: el.h }] : [], ...(el ? { element: { ...el } } : {})
    } })
  }
  return opinions.sort((a, b) => b.score - a.score).slice(0, MAX_MEASURED).map(({ opinion }) => opinion)
}
