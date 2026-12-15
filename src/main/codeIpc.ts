// 编程模式的接口：换模式、选项目文件夹、画项目地图、起开发服务、开页面和拍页面。导入本模块即注册全部 handler。
import { dialog } from 'electron'
import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { boardModeOf, type PageHit, type PageTarget, type ProjectInfo } from '../shared/codeMode'
import { getSession, listBoards, projects, setBoardMode } from './boardState'
import { agent, currentBoardId, ipc, win } from './context'
import { DevServer } from './devServer'
import { drawOps, drawOwnPlan, newElementId, serialized } from './draw'
import { closePageWindow, navigatePage, onPageState, openPage, pageMarkOf, pageState, reshootPage, setPageWidth, shootPage } from './pageWindow'
import { HOME, TEST_INSTANCE } from './paths'
import { buildGraph, type SceneElement } from './semantic'
import { listProjectFiles, packageManager, projectMapPlan, projectName, projectScripts, readProjectMap, staticPageOf } from './projectMap'

const send = (channel: string, payload: unknown): void => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

// 同一个项目只起一份开发服务，几块画板共用
const servers = new Map<string, DevServer>()
function serverOf(dir: string): DevServer {
  let server = servers.get(dir)
  if (!server) {
    server = new DevServer((state) => { if (projects.get(currentBoardId)?.dir === dir) send('project:server', state) })
    servers.set(dir, server)
  }
  return server
}

export async function closeCodeMode(): Promise<void> {
  closePageWindow()
  await Promise.allSettled([...servers.values()].map((server) => server.stop()))
}

/** 页面是从哪块画板打开的：拍下来的图只放回那块 */
let pageBoard = ''
onPageState((state) => send('page:state', state))

for (const [board, { dir }] of projects.all()) void agent.useProject(board, dir).catch(() => undefined)
agent.pages = { mode: (board) => getSession(board).mode, reshoot: reshootPage }
// 在代理面板里给编程画板换了工作目录：左边的项目跟着换
agent.on('state', (state: { connection: string; workspace: string }) => {
  if (state.connection !== 'ready' || !state.workspace || getSession(currentBoardId).mode !== 'code') return
  if (state.workspace === projects.get(currentBoardId)?.dir || state.workspace.startsWith(HOME + sep) || !agent.hasOpenBoard(currentBoardId)) return
  projects.set(currentBoardId, { dir: state.workspace })
  send('project:changed', null)
})

const chosen = (): { dir: string; url?: string } => {
  const entry = projects.get(currentBoardId)
  if (!entry) throw new Error('先选项目文件夹')
  return entry
}

async function projectInfo(): Promise<ProjectInfo | null> {
  const entry = projects.get(currentBoardId)
  if (!entry) return null
  if (!(await stat(entry.dir).then((info) => info.isDirectory(), () => false))) throw new Error(`项目文件夹打不开了：${entry.dir}。重新选一个吧`)
  const { files, truncated } = await listProjectFiles(entry.dir)
  return {
    dir: entry.dir, name: projectName(entry.dir), files, truncated,
    scripts: (await projectScripts(entry.dir)).map(({ name, command }) => ({ name, command: `${packageManager(files)} run ${name}`, detail: command })),
    staticPage: staticPageOf(files), url: entry.url ?? '', server: serverOf(entry.dir).state
  }
}

ipc.handle('board:mode', (_e, mode: unknown) => serialized(async () => {
  await setBoardMode(boardModeOf(mode))
  return listBoards()
}))
ipc.handle('project:info', () => projectInfo())
// 测试实例弹不了系统对话框，直接给路径
ipc.handle('project:choose', async (_e, testDir?: unknown) => {
  const board = currentBoardId
  let dir = TEST_INSTANCE && typeof testDir === 'string' ? testDir : ''
  if (!dir) {
    const options = { title: '选择项目文件夹', properties: ['openDirectory' as const], ...(projects.get(board) ? { defaultPath: projects.get(board)!.dir } : {}) }
    const result = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return null
    dir = result.filePaths[0]
  }
  if (board !== currentBoardId) throw new Error('画板已切换，请重新选择')
  dir = await realpath(dir)
  if (!(await stat(dir)).isDirectory()) throw new Error('请选择文件夹')
  await agent.useProject(board, dir)
  const before = projects.get(board)?.dir
  if (before !== dir) {
    projects.set(board, { dir })
    // 换走的那个项目没有别的画板在用，它的开发服务就停掉
    if (before && !projects.all().some(([, entry]) => entry.dir === before)) void servers.get(before)?.stop()
  }
  return projectInfo()
})
ipc.handle('project:map', async (_e, at: { x?: unknown; y?: unknown }) => {
  const board = currentBoardId
  const { dir } = chosen()
  const { files } = await listProjectFiles(dir)
  const map = await readProjectMap(dir, files)
  if (!map.nodes.length) throw new Error('这个文件夹里没找到文件')
  const corner = { x: Number(at?.x) || 0, y: Number(at?.y) || 0 }
  await serialized(async () => {
    if (board !== currentBoardId) throw new Error('画板已切换，地图没有画')
    await drawOwnPlan(board, projectMapPlan(map, projectName(dir), corner, newElementId))
  })
})
ipc.handle('project:add', async (_e, file: unknown) => {
  const { dir } = chosen()
  if (typeof file !== 'string' || !(await listProjectFiles(dir)).files.includes(file)) throw new Error('项目里没有这个文件')
  const drawn = await serialized(() => drawOps({ ops: [{ op: 'add_node', id: 'file', label: basename(file), file }] }, null))
  if (!drawn.ok) throw new Error(String(drawn.result.error))
})
ipc.handle('project:start', async (_e, name: unknown) => {
  const { dir } = chosen()
  // 只跑 package.json 里写着的命令，页面传来的只是名字
  if (!(await projectScripts(dir)).some((script) => script.name === name)) throw new Error('package.json 里没有这个命令')
  const { files } = await listProjectFiles(dir)
  const pm = packageManager(files)
  if (!existsSync(join(dir, 'node_modules')) && !existsSync(join(dir, '.pnp.cjs'))) throw new Error(`依赖还没装：先在项目文件夹里跑一次 ${pm} install`)
  serverOf(dir).start(dir, `${pm} run ${name as string}`)
})
ipc.handle('project:stop', () => serverOf(chosen().dir).stop())

ipc.handle('page:state', () => pageState())
ipc.handle('page:open', async (_e, raw: unknown) => {
  const board = currentBoardId
  const { dir } = chosen()
  let target = typeof raw === 'string' ? raw.trim() : ''
  if (!target) {
    const page = staticPageOf((await listProjectFiles(dir)).files)
    if (!page) throw new Error('先填页面网址，或者先启动开发服务')
    target = pathToFileURL(join(dir, page)).href
  }
  pageBoard = board
  const url = await openPage(target, dir)
  if (projects.get(board)?.dir === dir) projects.set(board, { dir, url })
  return url
})
ipc.handle('page:nav', (_e, action: unknown) => {
  if (action === 'back' || action === 'forward' || action === 'reload') navigatePage(action)
})
ipc.handle('page:width', (_e, width: unknown) => setPageWidth(typeof width === 'number' && width >= 240 && width <= 4000 ? Math.round(width) : null))
ipc.handle('page:shoot', async (_e, full: unknown) => {
  if (pageBoard !== currentBoardId) throw new Error(`页面是从画板「${getSession(pageBoard).title ?? pageBoard}」打开的，切回那块画板再拍`)
  send('page:shot', { board: pageBoard, shot: await shootPage(full === true) })
})
ipc.handle('page:reshoot', (_e, target: PageTarget) => {
  const { w, h } = target?.viewport ?? {}
  if (typeof target?.url !== 'string' || typeof target.hash !== 'string' || !(w > 0 && w <= 4000 && h > 0 && h <= 4000)) throw new Error('参数无效')
  return reshootPage({ url: target.url, hash: target.hash, full: target.full === true, viewport: { w, h } }, chosen().dir)
})
ipc.handle('page:elements', (_e, hash: unknown) => (typeof hash === 'string' ? pageMarkOf(hash) : null))
// 画布上标出「圈到了什么」：和发给代理的用同一套识别，看到的就是代理收到的
ipc.handle('page:hits', (_e, elements: unknown): PageHit[] => {
  if (!Array.isArray(elements)) return []
  return buildGraph(elements as SceneElement[]).images.flatMap((img) => img.annotations.flatMap((ann) =>
    ann.elements?.length ? [{ image: img.ref, by: ann.by, box: ann.canvasBbox, elements: ann.elements }] : []
  ))
})
