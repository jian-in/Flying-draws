// 拍页面时记下每个看得见的元素在哪、是哪个组件写的、在源码第几行。
// 出处来自各框架开发模式留在页面上的记录；正式构建的页面没有这些，只有标签和文字。
import { SourceMap, type SourceMapPayload } from 'node:module'
import type { PageElement } from '../shared/codeMode.ts'
import { projectPath } from './projectMap.ts'

export interface RawElement {
  x: number
  y: number
  w: number
  h: number
  tag: string
  text?: string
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
}

/** 在页面里执行的脚本：只读，不改动页面，也不留东西在上面 */
export const COLLECT_SCRIPT = String.raw`(() => {
  const LIMIT = 900, out = []
  const SKIP = /^(SCRIPT|STYLE|META|LINK|NOSCRIPT|TEMPLATE|HEAD|TITLE|BR|WBR|SOURCE|TRACK|PARAM)$/i
  const LEAFY = /^(A|BUTTON|LABEL|SUMMARY|H[1-6]|LI|TD|TH|OPTION|DT|DD|CAPTION|LEGEND)$/i
  const FOREIGN = /node_modules|\/\.vite\/|\/@vite|\/@react-refresh|\/@id\/|react-dom|react-server-dom|next\/dist|webpack\/(bootstrap|runtime)|chrome-extension:/
  const vw = window.innerWidth, vh = window.innerHeight
  const clean = text => (text || '').replace(/\s+/g, ' ').trim().slice(0, 40)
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
    const own = clean([...el.childNodes].filter(n => n.nodeType === 3).map(n => n.data).join(' '))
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
  const walk = (node, parent) => {
    for (const el of node.children) {
      if (out.length >= LIMIT) return
      if (SKIP.test(el.tagName)) continue
      let rec = parent
      const r = el.getBoundingClientRect()
      const x = Math.max(0, r.left), y = Math.max(0, r.top)
      const b = { x, y, w: Math.min(vw, r.right) - x, h: Math.min(vh, r.bottom) - y }
      if (b.w >= 4 && b.h >= 4 && shown(el) && onTop(el, b)) {
        const places = react(el) || vue(el) || marked(el), [near] = places
        if (near && near.root === undefined) near.root = near.component !== (parent && parent.places[0] && parent.places[0].component)
        const text = textOf(el)
        const same = parent && Math.abs(b.x - parent.x) <= 2 && Math.abs(b.y - parent.y) <= 2 && Math.abs(b.w - parent.w) <= 2 && Math.abs(b.h - parent.h) <= 2
        // 只起包裹作用、和外层一样大的不记
        if (!same || text || (near && near.root)) out.push(rec = { ...b, tag: el.tagName.toLowerCase() + selector(el), text, places })
      }
      if (el.tagName.toLowerCase() === 'svg') continue
      walk(el, rec)
      if (el.shadowRoot) walk(el.shadowRoot, rec)
    }
  }
  if (document.body) walk(document.body, null)
  return { title: document.title, url: location.href, viewport: { w: vw, h: vh }, elements: out }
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
