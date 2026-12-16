// 拍页面时记下每个看得见的元素在哪、是哪个组件写的、在源码第几行。
// 出处来自各框架开发模式留在页面上的记录；正式构建的页面没有这些，只有标签和文字。
import { SourceMap, type SourceMapPayload } from 'node:module'
import type { PageElement } from '../shared/codeMode.ts'
import { projectPath } from './projectMap.ts'

/** 量页面要用的：都是页面当时的实际样子，尺寸是页面像素 */
export interface Look {
  size?: number
  bold?: boolean
  /** 文字颜色（红绿蓝 0–255，透明度 0–1，算上外层的透明度）和第一行字的位置 */
  ink?: [number, number, number, number]
  line?: { x: number; y: number; w: number; h: number }
  /** 能点的东西有多大 */
  tap?: { w: number; h: number }
  /** 停用的控件，淡一点是应该的 */
  off?: boolean
  /** 文字被框切掉了：横着还是竖着 */
  cut?: 'x' | 'y'
  broken?: boolean
  /** 输入框没有任何说明 */
  bare?: boolean
}

export interface RawElement {
  x: number
  y: number
  w: number
  h: number
  tag: string
  text?: string
  look?: Look
  /** 可能的出处，从近到远：元素写在第三方组件里时，后面几个是用到那个组件的地方 */
  places?: RawPlace[]
}

export interface RawPlace {
  component?: string
  root?: boolean
  /** 框架直接给出的文件和行号 */
  path?: string
  line?: number
  /** React 19 只给调用栈：开发服务器上转换过的代码的位置，要用 source map 换回去 */
  frame?: { url: string; line: number; col: number }
}

export interface RawPage {
  title: string
  url: string
  viewport: { w: number; h: number }
  elements: RawElement[]
  /** 页面比窗口宽多少，撑宽它的是第几个元素 */
  wide?: { by: number; index: number | null }
}

/** 在页面里执行的脚本：只读，不改动页面，也不留东西在上面 */
export const COLLECT_SCRIPT = String.raw`(() => {
  const LIMIT = 900, out = []
  const SKIP = /^(SCRIPT|STYLE|META|LINK|NOSCRIPT|TEMPLATE|HEAD|TITLE|BR|WBR|SOURCE|TRACK|PARAM)$/i
  const LEAFY = /^(A|BUTTON|LABEL|SUMMARY|H[1-6]|LI|TD|TH|OPTION|DT|DD|CAPTION|LEGEND)$/i
  const FOREIGN = /node_modules|\/\.vite\/|\/@vite|\/@react-refresh|\/@id\/|react-dom|react-server-dom|next\/dist|webpack\/(bootstrap|runtime)|chrome-extension:/
  const vw = window.innerWidth, vh = window.innerHeight
  // 图标字体用的是私有区的字符，不算文字
  const clean = text => (text || '').replace(/[\ue000-\uf8ff]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40)
  const base = path => String(path || '').split(/[\\/]/).pop().replace(/\.\w+$/, '')
  const typeName = type => !type ? '' : typeof type === 'function' ? type.displayName || type.name || ''
    : typeof type === 'object' ? type.displayName || typeName(type.render || type.type) : ''
  const framesOf = stack => {
    const found = []
    for (const line of String(stack || '').split('\n').slice(1)) {
      const m = /(?:\(|at )((?:https?|file|webpack-internal|webpack|turbopack):.+?):(\d+):(\d+)\)?$/.exec(line.trim())
      if (!m || FOREIGN.test(m[1]) || /\bat (\S+\.)?(jsxs?|jsxDEV|createElement|react_stack_bottom_frame)\b/.test(line)) continue
      found.push({ url: m[1], line: +m[2], col: +m[3] })
      if (found.length === 2) break
    }
    return found
  }
  const react = el => {
    const key = Object.keys(el).find(k => /^__react(Fiber|InternalInstance)\$/.test(k))
    if (!key) return null
    const own = el[key], places = [], between = []
    // 往上到外层元素为止，中间隔着的组件：说明自己是它的最外层
    for (let f = own.return, i = 0; f && i < 40 && typeof f.type !== 'string'; f = f.return, i++) { const name = typeName(f.type); if (name) between.push(name) }
    for (let f = own, i = 0; f && i < 20 && places.length < 5; f = f._debugOwner, i++) {
      const owner = f._debugOwner, component = owner ? owner.name || typeName(owner.type) : ''
      const at = { component, root: between.includes(component) }, src = f._debugSource
      if (src && src.fileName) { if (!FOREIGN.test(src.fileName)) places.push({ ...at, path: src.fileName, line: src.lineNumber }) }
      else if (f._debugStack) for (const frame of framesOf(f._debugStack.stack || f._debugStack)) places.push({ ...at, frame })
    }
    // 正式构建没有这些记录，组件名多半也压缩过，太短的不要
    const name = between.find(item => item.length > 3)
    return places.length ? places : name ? [{ component: name, root: true }] : []
  }
  const vue = el => {
    let at = el.__vueParentComponent
    if (at) {
      while (at && (!at.type.__file || /node_modules/.test(at.type.__file))) at = at.parent
      return at ? [{ component: at.type.name || at.type.__name || base(at.type.__file), path: at.type.__file, root: !!at.subTree && at.subTree.el === el }] : null
    }
    let node = el
    while (node && !node.__vue__) node = node.parentElement
    const vm = node && node.__vue__, file = vm && vm.$options.__file
    return file ? [{ component: vm.$options.name || vm.$options._componentTag || base(file), path: file, root: vm.$el === el }] : null
  }
  const marked = el => {
    const loc = el.__svelte_meta && el.__svelte_meta.loc
    if (loc && loc.file && !/node_modules/.test(loc.file)) return [{ component: base(loc.file), path: loc.file, line: loc.line }]
    const astro = el.getAttribute('data-astro-source-file')
    if (astro) return [{ component: base(astro), path: astro, line: parseInt(el.getAttribute('data-astro-source-loc')) || undefined }]
    const m = /^(.+?):(\d+):\d+$/.exec(el.getAttribute('data-v-inspector') || '')
    return m ? [{ component: base(m[1]), path: m[1], line: +m[2] }] : []
  }
  const textOf = el => {
    // 挨着的两段文字是一句话，中间隔着别的元素才分开
    const own = clean([...el.childNodes].map(n => n.nodeType === 3 ? n.data : ' ').join(''))
    // 输入框里填了什么不记，只记提示文字
    return own || (LEAFY.test(el.tagName) ? clean(el.innerText) : '')
      || clean(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('alt') || el.getAttribute('title'))
  }
  const selector = el => {
    const ok = name => /^[a-z_][\w-]{0,30}$/i.test(name)
    return el.id && ok(el.id) ? '#' + el.id : [...el.classList].filter(ok).slice(0, 2).map(name => '.' + name).join('')
  }
  // 被弹窗之类盖住的不算看得见：在几个点上看最上面的是不是它自己（或它的里外层）
  const onTop = (el, b) => el.getRootNode() !== document || [[.5, .5], [.25, .25], [.75, .75], [.1, .5], [.9, .5]].some(([fx, fy]) => {
    const top = document.elementFromPoint(b.x + b.w * fx, b.y + b.h * fy)
    return !top || el.contains(top) || top.contains(el)
  })
  const shown = el => !el.checkVisibility || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true })
  const pen = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  const inks = new Map()
  // 颜色写法很多（oklch、color()……），让浏览器自己画一个点再读出来
  const rgba = value => {
    if (!inks.has(value)) { pen.clearRect(0, 0, 1, 1); pen.fillStyle = '#000'; pen.fillStyle = value; pen.fillRect(0, 0, 1, 1); inks.set(value, [...pen.getImageData(0, 0, 1, 1).data]) }
    return inks.get(value)
  }
  // 第一行字在哪；字可能装在组件的插槽里，颜色和字号要看插槽那边的
  const firstLine = el => {
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !/[\p{L}\p{N}]/u.test(node.data)) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      const lines = [...range.getClientRects()].filter(b => b.width >= 2 && b.height >= 4)
      if (lines.length) return { lines, slot: node.assignedSlot }
    }
  }
  const hides = value => value === 'hidden' || value === 'clip'
  // 这行字露在外面的那一块。点得到才算：收起来的菜单、被盖住的、只给读屏用的都点不到
  const seen = (el, cs, r, line) => {
    const boxed = cs.overflowX !== 'visible' || cs.overflowY !== 'visible'
    const x = boxed ? Math.max(line.left, r.left) : line.left, y = boxed ? Math.max(line.top, r.top) : line.top
    const w = (boxed ? Math.min(line.right, r.right) : line.right) - x, h = (boxed ? Math.min(line.bottom, r.bottom) : line.bottom) - y
    if (w < 2 || h < 4 || x < 0 || y < 0 || x + w > vw || y + h > vh) return null
    const top = el.getRootNode().elementFromPoint(x + w / 2, y + h / 2)
    return top && (el.contains(top) || (cs.pointerEvents === 'none' && top.contains(el))) ? { x, y, w, h } : null
  }
  // 能点的范围有多大。用看不见的边悄悄放大过的，按真点得到的算
  const grabOf = (el, r) => {
    const x = r.left + r.width / 2, y = r.top + r.height / 2, far = (vw <= 480 ? 40 : 24) / 2 - 1
    const hit = (dx, dy) => el.contains(el.getRootNode().elementFromPoint(x + dx, y + dy))
    if (!hit(0, 0)) return
    return { w: hit(-far, 0) && hit(far, 0) ? Math.max(r.width, far * 2 + 2) : r.width, h: hit(0, -far) && hit(0, far) ? Math.max(r.height, far * 2 + 2) : r.height }
  }
  const disabled = el => {
    for (let at = el; at; at = at.parentElement) if (at.matches(':disabled, [aria-disabled="true"]') || [...at.classList].some(name => /(^|[-_])disabled$/i.test(name))) return true
    return false
  }
  const lookOf = (el, cs, r, opacity) => {
    const look = {}, tag = el.tagName, type = String(el.type || '').toLowerCase(), text = firstLine(el)
    const line = text && seen(el, cs, r, text.lines[0])
    if (line) {
      const ink = text.slot ? getComputedStyle(text.slot) : cs
      look.size = parseFloat(ink.fontSize)
      if (+ink.fontWeight >= 700) look.bold = true
      // 代码块的配色是另一回事，不量
      if (!el.closest('pre')) {
        const [red, green, blue, alpha] = rgba(ink.webkitTextFillColor || ink.color)
        look.ink = [red, green, blue, alpha / 255 * opacity]
        look.line = line
      }
      // 有省略号、尾巴渐隐的是有意收起来的；竖着的只认拦腰切断的那种，正好停在两行之间的也多半是有意的
      const plain = cs.textOverflow !== 'ellipsis' && cs.webkitLineClamp === 'none' && (cs.maskImage || 'none') === 'none'
      if (plain && el.clientWidth && hides(cs.overflowX) && el.scrollWidth - el.clientWidth > 2) look.cut = 'x'
      else if (plain && el.clientHeight && hides(cs.overflowY) && text.lines.some(b => b.top < r.bottom - 3 && b.bottom > r.bottom + 3)) look.cut = 'y'
    }
    // 复选框和单选框本来就小，用按钮仿的也一样，不算
    const role = el.getAttribute('role') || ''
    const whole = r.left >= 0 && r.top >= 0 && r.right <= vw && r.bottom <= vh && !/^(checkbox|radio)$/.test(role)
    if (whole && (tag === 'BUTTON' || tag === 'SUMMARY' || (tag === 'A' && el.hasAttribute('href') && cs.display !== 'inline') || (tag === 'INPUT' && /^(submit|button|reset)$/.test(type))
      || /^(button|tab|switch|menuitem)$/.test(role))) look.tap = grabOf(el, r)
    if (disabled(el)) look.off = true
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(tag) && !/^(hidden|submit|button|reset|image|checkbox|radio|range|color|file)$/.test(type) && !(el.labels && el.labels.length)
      && !['aria-label', 'aria-labelledby', 'placeholder', 'title'].some(name => (el.getAttribute(name) || '').trim())
      // 旁边写着字的也算有说明，哪怕没和它绑在一起；标题、按钮和链接不是在说明它
      && ![el.previousElementSibling, el.nextElementSibling, el.parentElement && el.parentElement.previousElementSibling].some(near => near && !/^(H[1-6]|BUTTON|A|SCRIPT|STYLE)$/.test(near.tagName) && clean(near.innerText))
      && ![...(el.parentElement ? el.parentElement.childNodes : [])].some(node => node.nodeType === 3 && node.data.trim())) look.bare = true
    if (tag === 'IMG' && el.complete && !el.naturalWidth && el.getAttribute('src')) look.broken = true
    return look
  }
  const pageWidth = document.documentElement.clientWidth
  let widest = null
  const walk = (node, parent, opacity, outside) => {
    for (const el of node.children) {
      if (out.length >= LIMIT) return
      if (SKIP.test(el.tagName)) continue
      let rec = parent
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el), alpha = opacity * cs.opacity, over = r.right + scrollX > pageWidth + 4
      const x = Math.max(0, r.left), y = Math.max(0, r.top)
      const b = { x, y, w: Math.min(vw, r.right) - x, h: Math.min(vh, r.bottom) - y }
      if (b.w >= 4 && b.h >= 4 && shown(el) && onTop(el, b)) {
        const places = react(el) || vue(el) || marked(el), [near] = places
        if (near && near.root === undefined) near.root = near.component !== (parent && parent.places[0] && parent.places[0].component)
        const text = textOf(el)
        const same = parent && Math.abs(b.x - parent.x) <= 2 && Math.abs(b.y - parent.y) <= 2 && Math.abs(b.w - parent.w) <= 2 && Math.abs(b.h - parent.h) <= 2
        // 只起包裹作用、和外层一样大的不记；外层只是给输入框、按钮这些套了个壳的，记里面的，不记壳
        const control = /^(INPUT|SELECT|TEXTAREA|BUTTON|A|IMG)$/.test(el.tagName)
        if (!same || text || control || (near && near.root)) {
          rec = { ...b, tag: el.tagName.toLowerCase() + selector(el), text, places, look: lookOf(el, cs, r, alpha) }
          const shell = same && control && !parent.text && !(parent.places[0] && parent.places[0].root) ? out.indexOf(parent) : -1
          if (shell < 0) out.push(rec)
          else out[shell] = rec
        }
        // 外层没超、自己先超出去的，就是它撑宽了页面
        if (over && !outside && (!widest || r.right > widest.right)) widest = { right: r.right, index: out.indexOf(rec) }
      }
      if (el.tagName.toLowerCase() === 'svg') continue
      // 自己能滚、会裁掉的框，里面再宽也撑不开页面
      const past = outside || over || cs.overflowX !== 'visible'
      walk(el, rec, alpha, past)
      if (el.shadowRoot) walk(el.shadowRoot, rec, alpha, past)
    }
  }
  if (document.body) walk(document.body, null, 1, false)
  const by = Math.round((document.scrollingElement || document.documentElement).scrollWidth - pageWidth)
  const scrolls = by > 4 && ![document.documentElement, document.body].some(el => el && hides(getComputedStyle(el).overflowX))
  return { title: document.title, url: location.href, viewport: { w: vw, h: vh }, elements: out, ...(scrolls ? { wide: { by, index: widest ? widest.index : null } } : {}) }
})()`

const MAX_SCRIPTS = 80

/**
 * 换成记在画布上的样子：坐标按截图的缩放换成原图像素，出处换成项目里的相对路径。
 * fetchText 用来取开发服务器上的脚本和 source map。
 */
export async function locateElements(
  raw: readonly RawElement[],
  opts: { dir: string; files: ReadonlySet<string>; scale: number; fetchText: (url: string) => Promise<string> }
): Promise<PageElement[]> {
  const maps = new Map<string, SourceMap | null>()
  const scripts = [...new Set(raw.flatMap((el) => (el.places ?? []).flatMap(({ frame }) => (frame && /^https?:/.test(frame.url) ? [frame.url] : []))))].slice(0, MAX_SCRIPTS)
  await Promise.all(scripts.map(async (url) => maps.set(url, await sourceMapOf(url, opts.fetchText).catch(() => null))))
  const paths = new Map<string, string | null>()
  const pathOf = (value: string): string | null => {
    if (!paths.has(value)) paths.set(value, projectPath(value, opts.dir, opts.files))
    return paths.get(value)!
  }
  const sourceOf = (at: RawPlace): string | undefined => {
    if (at.path) {
      const file = pathOf(at.path)
      return file ? file + (at.line ? `:${at.line}` : '') : undefined
    }
    if (!at.frame) return undefined
    const { url, line, col } = at.frame
    const entry = maps.get(url)?.findEntry(line - 1, col - 1)
    const original = entry && 'originalLine' in entry ? entry : null
    // 开发服务器按文件给脚本时网址就是文件；打包成一块的要看 source map 里写的原文件
    const file = pathOf(url) ?? (original ? pathOf(original.originalSource) : null)
    return file ? file + (original ? `:${original.originalLine + 1}` : '') : undefined
  }
  const px = (value: number) => Math.round(value * opts.scale)
  return raw.map((el) => {
    // 第一个真在项目里的才算；都不在（别人的页面、正式构建）就只留组件名
    let place = el.places?.[0]
    let source: string | undefined
    for (const at of el.places ?? []) {
      source = sourceOf(at)
      if (source) { place = at; break }
    }
    return {
      x: px(el.x), y: px(el.y), w: px(el.w), h: px(el.h), tag: el.tag,
      ...(el.text ? { text: el.text } : {}),
      ...(place?.component ? { component: place.component } : {}),
      ...(source ? { source } : {}),
      ...(place?.root ? { root: true as const } : {})
    }
  })
}

async function sourceMapOf(url: string, fetchText: (url: string) => Promise<string>): Promise<SourceMap | null> {
  const code = await fetchText(url)
  const refs = [...code.matchAll(/\/[/*][#@]\s*sourceMappingURL=([^\s*]+)/g)]
  const ref = refs.at(-1)?.[1]
  if (!ref) return null
  const inline = /^data:application\/json[^,]*?(;base64)?,(.*)$/s.exec(ref)
  const json = inline ? (inline[1] ? Buffer.from(inline[2], 'base64').toString('utf8') : decodeURIComponent(inline[2])) : await fetchText(new URL(ref, url).href)
  return new SourceMap(JSON.parse(json) as SourceMapPayload)
}
