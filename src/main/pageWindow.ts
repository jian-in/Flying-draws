// 编程模式的页面窗口：打开项目的真页面，看到哪拍到哪。上面一条是自己的工具栏（renderer/page.html），下面是页面本身。
// 页面用单独的会话、不带任何本应用的接口，它的代码碰不到画布。
import { app, BrowserWindow, nativeImage, screen, WebContentsView, type NativeImage, type WebContents } from 'electron'
import { createHash } from 'node:crypto'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PageMark, PageShot, PageState, PageTarget } from '../shared/codeMode'
import { savedTheme } from './context'
import { parseImageBytesSize } from './imageSize'
import { COLLECT_SCRIPT, locateElements, type RawPage } from './pageElements'
import { measurePage } from './pageMeasure'
import { PAGE_BAR_FILE, TEST_INSTANCE } from './paths'
import { listProjectFiles } from './projectMap'
import { TITLEBAR_COLORS } from './window'

const BAR_HEIGHT = 46
const PARTITION = 'persist:fd-page'
const MAX_FULL_HEIGHT = 8000
const MAX_BYTES = 4.5 * 1024 * 1024
const LOAD_TIMEOUT_MS = 25_000

const CLOSED: PageState = { open: false, url: '', title: '', loading: false, error: null, width: null, canGoBack: false, canGoForward: false }

let bar: BrowserWindow | null = null
let view: WebContentsView | null = null
let state: PageState = CLOSED
let projectDir = ''
const listeners = new Set<(state: PageState) => void>()
/** 拍过的屏各元素的出处，按图片哈希找；代理改完自动重拍的那张放上画布时要用 */
const marks = new Map<string, PageMark>()

export const pageState = (): PageState => state
export const onPageState = (fn: (state: PageState) => void): void => void listeners.add(fn)
export const pageMarkOf = (hash: string): PageMark | null => marks.get(hash) ?? null

function update(next: Partial<PageState>): void {
  state = { ...state, ...next }
  for (const fn of listeners) fn(state)
  // 打不开时让出位置，由工具栏那一页说明原因
  view?.setVisible(!state.error)
  if (bar && !bar.isDestroyed()) bar.webContents.send('page:state', state)
}

const inProject = (url: string, dir: string): boolean => {
  try {
    return Boolean(dir) && resolve(fileURLToPath(url)).startsWith(resolve(dir) + sep)
  } catch {
    return false
  }
}

/** 用户填的网址补全成能打开的样子：5173、localhost:5173 都行；文件只许开项目里的 */
export function pageUrl(raw: string, dir: string): string {
  const text = raw.trim()
  if (!text) throw new Error('先填页面网址')
  const full = /^\d{2,5}(\/|$)/.test(text) ? `http://localhost:${text}` : /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `http://${text}`
  let url: URL
  try {
    url = new URL(full)
  } catch {
    throw new Error(`网址不对：${text}`)
  }
  if (url.protocol === 'http:' || url.protocol === 'https:' || (url.protocol === 'file:' && inProject(url.href, dir))) return url.href
  throw new Error('只能打开 http、https 网址，或项目文件夹里的网页')
}

function layout(): void {
  if (!bar || bar.isDestroyed() || !view) return
  const [w, h] = bar.getContentSize()
  const width = state.width ? Math.min(state.width, w) : w
  view.setBounds({ x: Math.round((w - width) / 2), y: BAR_HEIGHT, width, height: Math.max(1, h - BAR_HEIGHT) })
}

/** 页面窗口和后台重拍的窗口都按这一套来：不给系统权限，不弹新窗口，不跳到项目外的本地文件 */
function guard(contents: WebContents, openHere: (url: string) => void): void {
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  const allowed = (url: string) => /^https?:/i.test(url) || inProject(url, projectDir)
  contents.on('will-navigate', (event, url) => { if (!allowed(url)) event.preventDefault() })
  contents.setWindowOpenHandler(({ url }) => {
    if (allowed(url)) openHere(url)
    return { action: 'deny' }
  })
}

function createPageWindow(): WebContents {
  const area = screen.getPrimaryDisplay().workAreaSize
  const child = new BrowserWindow({
    icon: join(app.getAppPath(), 'resources', 'icon', 'icon-256.png'),
    width: Math.min(1280, area.width),
    height: Math.min(800 + BAR_HEIGHT, area.height),
    useContentSize: true,
    minWidth: 620,
    minHeight: 320,
    show: !(TEST_INSTANCE && process.env['FLYINGDRAWS_TEST_HIDDEN'] === '1'),
    title: '页面',
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...TITLEBAR_COLORS[savedTheme], height: BAR_HEIGHT - 2 },
    backgroundColor: TITLEBAR_COLORS[savedTheme].color,
    autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, sandbox: true }
  })
  const page = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: PARTITION, backgroundThrottling: false } })
  bar = child
  view = page
  child.contentView.addChildView(page)
  child.on('resize', layout)
  child.on('closed', () => {
    if (bar !== child) return
    if (!page.webContents.isDestroyed()) page.webContents.close()
    bar = null
    view = null
    update(CLOSED)
  })
  child.webContents.on('will-navigate', (event) => event.preventDefault())
  child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  const contents = page.webContents
  const sync = (more: Partial<PageState> = {}) => {
    if (view !== page || contents.isDestroyed()) return
    update({
      open: true, url: contents.getURL() || state.url, title: contents.getTitle(), loading: contents.isLoading(),
      canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward(), ...more
    })
  }
  contents.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) sync({ url: details.url, loading: true, error: null }) })
  contents.on('did-navigate', () => sync({ error: null }))
  contents.on('did-navigate-in-page', () => sync())
  contents.on('page-title-updated', () => sync())
  contents.on('did-stop-loading', () => sync({ loading: false }))
  contents.on('did-fail-load', (_event, code, reason, url, mainFrame) => {
    // -3 是被新的跳转打断，不算失败
    if (mainFrame && code !== -3) sync({ url, loading: false, error: loadError(url, reason) })
  })
  guard(contents, (url) => void contents.loadURL(url).catch(() => undefined))
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const query = { theme: savedTheme }
  void (devUrl ? child.loadURL(new URL(`page.html?theme=${savedTheme}`, devUrl).href) : child.loadFile(PAGE_BAR_FILE, { query }))
  layout()
  return contents
}

const loadError = (url: string, reason: string): string =>
  /CONNECTION_REFUSED|CONNECTION_RESET|EMPTY_RESPONSE/.test(reason) ? `连不上 ${url}，开发服务是不是还没起来？` : `打不开 ${url}（${reason}）`

const timeout = <T>(work: Promise<T>, ms: number, message: string): Promise<T> => {
  let timer: NodeJS.Timeout
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })]).finally(() => clearTimeout(timer))
}

async function load(contents: WebContents, url: string): Promise<void> {
  try {
    await timeout(contents.loadURL(url), LOAD_TIMEOUT_MS, `等了 ${LOAD_TIMEOUT_MS / 1000} 秒，${url} 还没载入完`)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // 页面自己马上跳走了：跟着它就好
    if (/ERR_ABORTED/.test(reason)) return
    throw new Error(/ERR_/.test(reason) ? loadError(url, reason.match(/ERR_\w+/)?.[0] ?? reason) : reason)
  }
}

/** 打开页面窗口（已经开着就换到这个网址） */
export async function openPage(raw: string, dir: string): Promise<string> {
  const url = pageUrl(raw, dir)
  projectDir = dir
  const contents = view && bar && !bar.isDestroyed() ? view.webContents : createPageWindow()
  update({ open: true, url, loading: true, error: null })
  if (bar && bar.isMinimized()) bar.restore()
  if (!(TEST_INSTANCE && process.env['FLYINGDRAWS_TEST_HIDDEN'] === '1')) bar?.show()
  await load(contents, url)
  return url
}

export function navigatePage(action: 'back' | 'forward' | 'reload'): void {
  const contents = view?.webContents
  if (!contents) return
  if (action === 'back') contents.navigationHistory.goBack()
  else if (action === 'forward') contents.navigationHistory.goForward()
  else contents.reload()
}

export function setPageWidth(width: number | null): void {
  update({ width })
  layout()
}

export function closePageWindow(): void {
  if (bar && !bar.isDestroyed()) bar.destroy()
}

// 等字体、重绘和有头有尾的动画落定再拍（淡入到一半时字是发灰的）；页面一直在动也最多等两秒
const SETTLE = `Promise.race([
  (document.fonts ? document.fonts.ready : Promise.resolve())
    .then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    .then(() => Promise.allSettled(document.getAnimations().filter(a => a.playState === 'running' && a.timeline === document.timeline && a.effect && a.effect.getComputedTiming().endTime < 5000).map(a => a.finished))),
  new Promise(done => setTimeout(done, 2000))
]).then(() => true)`

/** 页面装在哪里：setHeight 临时拉高来拍整页，null 是恢复原样 */
interface Stage {
  contents: WebContents
  setHeight(height: number | null): void
}

async function picture({ contents, setHeight }: Stage, height: number): Promise<NativeImage> {
  for (let tries = 0; tries < 10; tries++) {
    const image = await contents.capturePage(undefined, { stayHidden: true, stayAwake: true }).catch(() => null)
    if (image && !image.isEmpty()) return image
    // 还没显示过的窗口手上没有画面，尺寸动一下它才会画出来
    setHeight(height + 1)
    setHeight(height)
    await new Promise((done) => setTimeout(done, 80))
  }
  throw new Error('页面窗口没有画面，点开它再试')
}

async function shoot(stage: Stage, full: boolean, dir: string): Promise<PageShot> {
  const { contents } = stage
  const ask = <T>(code: string) => timeout(contents.executeJavaScript(code, true) as Promise<T>, 10_000, '页面一直在忙，没能读出上面的内容')
  const normal = await ask<{ w: number; h: number; x: number; y: number; all: number }>('({ w: innerWidth, h: innerHeight, x: scrollX, y: scrollY, all: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0) })')
  const height = full ? Math.min(Math.max(normal.all, normal.h), MAX_FULL_HEIGHT) : normal.h
  let raw: RawPage
  let image: NativeImage
  try {
    // 拍整页：把页面拉到和内容一样高，一屏就能装下
    if (full) stage.setHeight(height)
    await ask(SETTLE)
    raw = await ask<RawPage>(COLLECT_SCRIPT)
    image = await picture(stage, height)
  } finally {
    if (full) {
      stage.setHeight(null)
      await ask(`scrollTo(${normal.x}, ${normal.y})`).catch(() => undefined)
    }
  }
  let bytes = image.toPNG()
  // 从 PNG 再读一遍：屏幕缩放不是 100% 时，这样拿到的才是实际像素
  const exact = nativeImage.createFromBuffer(bytes)
  let mimeType: PageShot['mimeType'] = 'image/png'
  if (bytes.byteLength > MAX_BYTES) {
    bytes = image.toJPEG(85)
    mimeType = 'image/jpeg'
  }
  // 屏幕缩放不是 100% 时，图片像素比页面的尺寸大，以图片里写的为准
  const size = parseImageBytesSize(bytes)
  if (!size) throw new Error('截图没有成功，再试一次')
  const files = new Set(dir ? (await listProjectFiles(dir)).files : [])
  const elements = await locateElements(raw.elements, {
    dir, files, scale: size.w / raw.viewport.w,
    fetchText: async (url) => {
      const reply = await contents.session.fetch(url, { signal: AbortSignal.timeout(5_000) })
      if (!reply.ok) throw new Error(String(reply.status))
      return reply.text()
    }
  })
  const opinions = measurePage(raw, elements, { ...exact.getSize(), data: exact.toBitmap() })
  const hash = createHash('sha256').update(bytes).digest('hex')
  const title = raw.title.trim()
  marks.delete(hash)
  marks.set(hash, { title, elements, opinions })
  while (marks.size > 40) marks.delete(marks.keys().next().value!)
  return { hash, mimeType, dataURL: `data:${mimeType};base64,${bytes.toString('base64')}`, url: raw.url, title, width: size.w, height: size.h, viewport: { w: normal.w, h: normal.h }, full, elements, opinions }
}

/** 页面窗口里正看着的那一页。最小化时拉不高，拍整页要先还原 */
function liveStage(live: WebContentsView, full: boolean): Stage {
  if (full && bar?.isMinimized()) bar.restore()
  const { x, y, width } = live.getBounds()
  return { contents: live.webContents, setHeight: (height) => (height === null ? layout() : live.setBounds({ x, y, width, height })) }
}

/** 拍页面窗口现在这一屏，或整页 */
export async function shootPage(full: boolean): Promise<PageShot> {
  if (!view) throw new Error('先打开页面')
  if (state.error) throw new Error(state.error)
  return shoot(liveStage(view, full), full, projectDir)
}

/**
 * 照原来那张的网址和大小重拍。页面窗口正停在那一页就直接拍（热更新后弹窗、滚动位置都还在），
 * 看着没变化就刷新一次再拍；不在那一页就在后台悄悄开一个来拍。和原来一模一样时返回 null。
 */
export async function reshootPage(target: PageTarget, dir: string): Promise<PageShot | null> {
  const changed = (shot: PageShot) => (shot.hash === target.hash ? null : shot)
  const bounds = view?.getBounds()
  if (view && view.webContents.getURL() === target.url && bounds?.width === target.viewport.w && bounds.height === target.viewport.h && !state.error) {
    const stage = liveStage(view, target.full)
    const shot = changed(await shoot(stage, target.full, dir))
    if (shot) return shot
    await load(stage.contents, target.url)
    return changed(await shoot(stage, target.full, dir))
  }
  const temp = new BrowserWindow({
    show: false, width: target.viewport.w, height: target.viewport.h, useContentSize: true,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, partition: PARTITION }
  })
  guard(temp.webContents, () => undefined)
  try {
    await load(temp.webContents, target.url)
    // 载入完成后数据多半还要请求一轮
    await new Promise((done) => setTimeout(done, 700))
    const { w, h } = target.viewport
    return changed(await shoot({ contents: temp.webContents, setHeight: (height) => temp.setContentSize(w, height ?? h) }, target.full, dir))
  } finally {
    temp.destroy()
  }
}
