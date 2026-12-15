// 把 add_math 的 LaTeX 用 KaTeX 排成 PNG：先在页面里排好、量出大小，再连同用到的 KaTeX 字体一起放进
// SVG 的 foreignObject，画到 canvas 上。字体内嵌后才有稳定的 PNG 像素，最终用一层 SVG 包装，让公式跟随深色笔迹。
import katex from 'katex'
import 'katex/dist/katex.min.css'
import katexCssRaw from 'katex/dist/katex.min.css?raw'
import { KAI_FONTS } from '../../../shared/agentText'
import type { MathRenderRequest, MathRenderResult } from '../../../shared/canvasPlan'
import { mathPngAsSvg } from './mathImageFiles'

// 只在用到时才加载对应的字体文件
const FONT_FILES: Record<string, () => Promise<{ default: string }>> = {
  'KaTeX_AMS-Regular': () => import('katex/dist/fonts/KaTeX_AMS-Regular.woff2?inline'),
  'KaTeX_Caligraphic-Bold': () => import('katex/dist/fonts/KaTeX_Caligraphic-Bold.woff2?inline'),
  'KaTeX_Caligraphic-Regular': () => import('katex/dist/fonts/KaTeX_Caligraphic-Regular.woff2?inline'),
  'KaTeX_Fraktur-Bold': () => import('katex/dist/fonts/KaTeX_Fraktur-Bold.woff2?inline'),
  'KaTeX_Fraktur-Regular': () => import('katex/dist/fonts/KaTeX_Fraktur-Regular.woff2?inline'),
  'KaTeX_Main-Bold': () => import('katex/dist/fonts/KaTeX_Main-Bold.woff2?inline'),
  'KaTeX_Main-BoldItalic': () => import('katex/dist/fonts/KaTeX_Main-BoldItalic.woff2?inline'),
  'KaTeX_Main-Italic': () => import('katex/dist/fonts/KaTeX_Main-Italic.woff2?inline'),
  'KaTeX_Main-Regular': () => import('katex/dist/fonts/KaTeX_Main-Regular.woff2?inline'),
  'KaTeX_Math-BoldItalic': () => import('katex/dist/fonts/KaTeX_Math-BoldItalic.woff2?inline'),
  'KaTeX_Math-Italic': () => import('katex/dist/fonts/KaTeX_Math-Italic.woff2?inline'),
  'KaTeX_SansSerif-Bold': () => import('katex/dist/fonts/KaTeX_SansSerif-Bold.woff2?inline'),
  'KaTeX_SansSerif-Italic': () => import('katex/dist/fonts/KaTeX_SansSerif-Italic.woff2?inline'),
  'KaTeX_SansSerif-Regular': () => import('katex/dist/fonts/KaTeX_SansSerif-Regular.woff2?inline'),
  'KaTeX_Script-Regular': () => import('katex/dist/fonts/KaTeX_Script-Regular.woff2?inline'),
  'KaTeX_Size1-Regular': () => import('katex/dist/fonts/KaTeX_Size1-Regular.woff2?inline'),
  'KaTeX_Size2-Regular': () => import('katex/dist/fonts/KaTeX_Size2-Regular.woff2?inline'),
  'KaTeX_Size3-Regular': () => import('katex/dist/fonts/KaTeX_Size3-Regular.woff2?inline'),
  'KaTeX_Size4-Regular': () => import('katex/dist/fonts/KaTeX_Size4-Regular.woff2?inline'),
  'KaTeX_Typewriter-Regular': () => import('katex/dist/fonts/KaTeX_Typewriter-Regular.woff2?inline')
}

interface FontFaceRule {
  family: string
  weight: '400' | '700'
  style: 'normal' | 'italic'
  file: string
  css: string // 去掉 src 之后的其余声明
}

const FONT_FACE_RE = /@font-face\s*\{([^}]*)\}/g

// KaTeX 自带的 @font-face 用相对路径引字体，单独拆出来，换成内嵌字体再拼回去
const FONT_RULES: FontFaceRule[] = [...katexCssRaw.matchAll(FONT_FACE_RE)].flatMap((m) => {
  const body = m[1]
  const file = /url\(\s*['"]?(?:\.\/)?fonts\/(KaTeX_[\w-]+)\.woff2/.exec(body)?.[1]
  const family = /font-family\s*:\s*([^;]+)/.exec(body)?.[1]?.trim().replace(/^['"]|['"]$/g, '')
  if (!file || !family) return []
  const weight = /font-weight\s*:\s*(\d+|bold)/.exec(body)?.[1]
  const style = /font-style\s*:\s*(\w+)/.exec(body)?.[1]
  return [{
    family,
    weight: weight === 'bold' || Number(weight) >= 600 ? '700' : '400',
    style: style === 'italic' ? 'italic' : 'normal',
    file,
    css: body.replace(/src\s*:[^;}]*;?/g, '').trim().replace(/;$/, '')
  }]
})
const BASE_CSS = katexCssRaw.replace(FONT_FACE_RE, '')
// 显示模式去掉上下外边距、改成左对齐，量出来的就是公式本身的大小。
// KaTeX 没有中文字体，给中文单独标了 cjk_fallback：不指定的话会掉到又细又淡的宋体
const HOST_CLASS = 'fd-math-host'
const HOST_CSS = `.${HOST_CLASS} .katex-display{margin:0}.${HOST_CLASS} .katex-display>.katex{text-align:left}.${HOST_CLASS} .cjk_fallback{font-family:${KAI_FONTS},serif}`

const SCALE = 3 // 按 3 倍栅格化，放大画布时公式不糊
const MAX_CANVAS_SIDE = 8192
const MAX_DISPLAY_SIDE = 4000
const PAD_EM = 0.2

const fontData = new Map<string, Promise<string>>()
const loadFont = (file: string): Promise<string> => {
  let p = fontData.get(file)
  if (!p) {
    const loader = FONT_FILES[file]
    p = loader ? loader().then((m) => m.default) : Promise.resolve('')
    fontData.set(file, p)
  }
  return p
}

let hostStyleInjected = false
function injectHostStyle(): void {
  if (hostStyleInjected) return
  const style = document.createElement('style')
  style.textContent = HOST_CSS
  document.head.appendChild(style)
  hostStyleInjected = true
}

const ruleKey = (family: string, weight: string, style: string) => `${family}|${weight}|${style}`

// 页面上实际用到了哪些 KaTeX 字体
function usedFontKeys(root: HTMLElement): Set<string> {
  const keys = new Set<string>()
  for (const el of [root, ...root.querySelectorAll<HTMLElement>('*')]) {
    const cs = getComputedStyle(el)
    const family = cs.fontFamily.split(',')[0]?.trim().replace(/^['"]|['"]$/g, '')
    if (!family?.startsWith('KaTeX_')) continue
    keys.add(ruleKey(family, Number(cs.fontWeight) >= 600 ? '700' : '400', cs.fontStyle === 'italic' ? 'italic' : 'normal'))
  }
  return keys
}

async function embeddedCss(keys: ReadonlySet<string>): Promise<string> {
  const rules = FONT_RULES.filter((r) => keys.has(ruleKey(r.family, r.weight, r.style)))
  const faces = await Promise.all(rules.map(async (r) => {
    const data = await loadFont(r.file)
    return data ? `@font-face{${r.css};src:url(${data}) format("woff2")}` : ''
  }))
  return faces.join('') + BASE_CSS + HOST_CSS
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('the formula image could not be drawn'))
    img.src = src
  })
}

// 不用 requestAnimationFrame：窗口在后台或最小化时它会停下来，排版请求就一直等到超时
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30))

async function renderOne(item: MathRenderRequest): Promise<MathRenderResult> {
  let html: string
  try {
    html = katex.renderToString(item.latex, { displayMode: item.display, throwOnError: true, output: 'html', strict: 'ignore', trust: false })
  } catch (err) {
    const message = err instanceof Error ? err.message.replace(/^KaTeX parse error:\s*/, '') : String(err)
    return { ok: false, error: `KaTeX could not parse the formula: ${message}` }
  }
  injectHostStyle()
  // .katex 自己是 1.21em，宿主字号按它倒推，让公式里的正文字高约等于 font_size
  const hostFont = item.fontSize / 1.21
  const pad = Math.ceil(item.fontSize * PAD_EM)
  const inlineStyle = `display:inline-block;white-space:nowrap;font-size:${hostFont}px;line-height:normal;color:${item.color};padding:${pad}px`
  const host = document.createElement('div')
  host.className = HOST_CLASS
  host.setAttribute('style', `${inlineStyle};position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none`)
  host.innerHTML = html
  document.body.appendChild(host)
  try {
    host.getBoundingClientRect() // 先排一次版，让页面开始加载要用的字体
    await document.fonts.ready
    const rect = host.getBoundingClientRect()
    const w = Math.ceil(rect.width)
    const h = Math.ceil(rect.height)
    if (!(w > 0 && h > 0)) return { ok: false, error: 'the formula rendered as an empty image' }
    if (w > MAX_DISPLAY_SIDE || h > MAX_DISPLAY_SIDE) {
      return { ok: false, error: `the formula is ${w}×${h} px, larger than ${MAX_DISPLAY_SIDE} px; split it into several add_math or lower font_size` }
    }

    const css = await embeddedCss(usedFontKeys(host))
    const clone = host.cloneNode(true) as HTMLElement
    clone.setAttribute('style', inlineStyle)
    const style = document.createElement('style')
    style.textContent = css
    clone.insertBefore(style, clone.firstChild)
    const xhtml = new XMLSerializer().serializeToString(clone)
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
      `<foreignObject x="0" y="0" width="${w}" height="${h}">${xhtml}</foreignObject></svg>`
    const img = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)
    // 内嵌字体在图片里是异步解码的，稍等再画，避免第一次画出回退字体
    await settle()
    const scale = Math.min(SCALE, MAX_CANVAS_SIDE / w, MAX_CANVAS_SIDE / h)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(w * scale))
    canvas.height = Math.max(1, Math.round(h * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) return { ok: false, error: 'the canvas could not create a drawing context' }
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    const dataURL = mathPngAsSvg(canvas.toDataURL('image/png'))
    if (!dataURL) return { ok: false, error: '公式图片生成失败' }
    return { ok: true, dataURL, width: w, height: h }
  } finally {
    host.remove()
  }
}

export async function renderMathImages(items: readonly MathRenderRequest[]): Promise<MathRenderResult[]> {
  const out: MathRenderResult[] = []
  for (const item of items) {
    try {
      out.push(await renderOne(item))
    } catch (err) {
      out.push({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return out
}
