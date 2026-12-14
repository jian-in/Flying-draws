// 多画板会话状态、画板读写、切换/重命名/删除，以及待确认请求的存盘恢复。
import { shell } from 'electron'
import { existsSync } from 'node:fs'
import { readdir, readFile, rename, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import type { SceneElement } from './semantic'
import { RequestHub, type HubState } from './requests'
import { PendingStore } from './pending'
import { nextSeatColor, SeatRegistry } from './seats'
import { atomicWriteJson } from './atomicWrite'
import { BoardMetaCache } from './boardMetaCache'
import { BOARD_EXT, DEFAULT_BOARD_ID, boardFilePath, boardSceneMeta, caseOnlyRenameFile, emptyBoardScene, isValidBoardId, matchExistingBoardId, normalizeBoardId, normalizeBoardTitle, pickFallbackBoard, resolveBoardRenameTitle, retryOnBusy, sameBoardOnDisk, switchBoardWithRollback, updateBoardSceneTitle, validateBoardId, type BoardMeta } from './boards'
import { BOARDS_DIR, legacyM0Path, pendingPath, statePath, TEST_INSTANCE } from './paths'
import { patchAppStateFile } from './appStateFile'
import { scenePrefsKey } from '../shared/scenePrefs'
import { hasExactBackground } from '../shared/paper'
import { win, agent, currentBoardId, setCurrentBoardId, windowReady } from './context'
import { rpc, takeSnapshot } from './rpc'

export interface VersionRecord {
  nodes: { id: string; ref: string; refs?: string[]; label: string | null }[]
  fingerprints: Map<string, string> // 元素 id → 指纹
}
export const HISTORY_LIMIT = 60

export interface BoardSession {
  id: string
  title: string | null
  version: number
  lastElementsKey: string | null
  lastPrefsKey: string | null
  /** 磁盘上的画板文件带没带 exactBackground 标记；没带的老画板下一次存盘要补上（见 shared/paper.ts） */
  backgroundMarked: boolean
  hub: RequestHub
  history: Map<number, VersionRecord>
  seats: Map<string, string>
  drawnAgents: Set<string>
}

export interface BoardInfo extends BoardMeta {
  active: boolean
}

export const sessions = new Map<string, BoardSession>()
export const seatRegistry = new SeatRegistry()
export const requestBoard = new Map<string, string>() // request_id → boardId
export let saveCount = 0
/** 主进程让页面换过几次画板。换之前已经确认旧画面全部落盘，所以换之前就在排队的自动保存都是旧的 */
export let pageSwaps = 0
const boardMetaCache = new BoardMetaCache()

export function persistCurrentBoard(): void {
  try {
    patchAppStateFile(statePath, { currentBoard: currentBoardId })
  } catch (err) {
    console.error('[flyingdraws] could not save active board:', err)
  }
}

export function getSession(id: string): BoardSession {
  let s = sessions.get(id)
  if (!s) {
    const hub = new RequestHub()
    const session: BoardSession = {
      id,
      title: null,
      version: 0,
      lastElementsKey: null,
      lastPrefsKey: null,
      backgroundMarked: false,
      hub,
      history: new Map(),
      seats: new Map(),
      drawnAgents: new Set()
    }
    hub.onChange(() => {
      pushHubState()
      persistPending()
    })
    hub.onEvict((requestId) => requestBoard.delete(requestId))
    sessions.set(id, session)
    s = session
  }
  return s
}

export function syncBoardSeats(boardId: string, elements: readonly SceneElement[]): void {
  const session = getSession(boardId)
  const drawn = new Set<string>()
  for (const el of elements) {
    if (el.isDeleted) continue
    const mark = el.customData?.flyingdraws
    if (mark?.role === 'marker' || mark?.role === 'move-ghost' || mark?.author !== 'agent') continue
    if (typeof mark.agent === 'string' && mark.agent) {
      drawn.add(mark.agent)
      if (!session.seats.has(mark.agent)) {
        const existingColor =
          typeof mark.color === 'string' && mark.color ? mark.color : nextSeatColor(session.seats.values(), session.seats.size)
        session.seats.set(mark.agent, existingColor)
      }
    }
  }
  session.drawnAgents = drawn
}

export const allWaitingAgents = (): string[] => [...sessions.values()].flatMap((s) => s.hub.state().waitingAgents)

export function buildHubState(boardId = currentBoardId): HubState {
  const session = getSession(boardId)
  const base = session.hub.state()
  return {
    ...base,
    // 别的画板上等用户表态的请求：眼前这块画板上没有横幅，页面靠它提示去哪里看
    elsewhere: [...sessions.values()]
      .filter((s) => s !== session && s.hub.waiting().length)
      .map((s) => ({ board: s.id, title: s.title })),
    onlineSeats: seatRegistry.list({
      boardSeats: session.seats,
      drawnNames: session.drawnAgents,
      waitingAgents: base.waitingAgents
    })
  }
}

seatRegistry.onChange(() => pushHubState())
setInterval(() => {
  if (seatRegistry.hasEntries()) seatRegistry.prune(allWaitingAgents())
}, 30_000).unref()

export function updateWindowTitle(): void {
  if (!win || win.isDestroyed()) return
  const s = getSession(currentBoardId)
  win.setTitle(s.title ? `Flying draws — ${s.title} (${s.id})` : `Flying draws — ${s.id}`)
}

// ---------- 画板读写与版本号 ----------

// 对元素序列的 (id, version, versionNonce, isDeleted) 做有序摘要，防止等和换元素撞键漏升版本号
export function elementsKey(elements: { id?: string; version?: number; versionNonce?: number; isDeleted?: boolean }[]): string {
  const hash = createHash('sha1')
  hash.update(`${elements.length}:`)
  for (const el of elements) {
    hash.update(`${el.id ?? ''}\0${el.version ?? 0}\0${el.versionNonce ?? ''}\0${el.isDeleted ? 1 : 0}\n`)
  }
  return hash.digest('hex')
}

export async function loadBoard(id = currentBoardId): Promise<{ board: string; title: string | null; version: number; json: string | null; path: string }> {
  const path = boardFilePath(BOARDS_DIR, id)
  const session = getSession(id)
  // M0 时画板叫 m0，第一次运行 M1 时改名成 default
  if (id === DEFAULT_BOARD_ID && !existsSync(path) && existsSync(legacyM0Path)) {
    await rename(legacyM0Path, path)
  }
  try {
    const json = await readFile(path, 'utf8')
    const scene = JSON.parse(json)
    if (!Array.isArray(scene?.elements)) throw new Error('画板缺少元素列表')
    session.version = Number(scene?.flyingdraws?.version) || 1
    session.title = typeof scene?.flyingdraws?.title === 'string' && scene.flyingdraws.title.trim() ? scene.flyingdraws.title.trim() : null
    session.lastElementsKey = elementsKey(scene.elements ?? [])
    session.lastPrefsKey = scenePrefsKey(scene.appState)
    session.backgroundMarked = hasExactBackground(scene?.flyingdraws)
    syncBoardSeats(id, (scene.elements ?? []) as SceneElement[])
    return { board: id, title: session.title, version: session.version, json, path }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      session.version = 0
      session.lastElementsKey = null
      session.lastPrefsKey = null
      session.backgroundMarked = false
      session.drawnAgents = new Set()
      return { board: id, title: session.title, version: session.version, json: null, path }
    }
    throw err
  }
}

export async function loadInitialBoard() {
  const source = currentBoardId
  try {
    return await loadBoard(source)
  } catch {
    // 只在启动时分流到新草稿，普通切板失败仍留在原板。
    if (source !== currentBoardId) return loadBoard(currentBoardId)
    let draft: string
    do {
      draft = '恢复草稿-' + randomUUID().slice(0, 8)
    } while (existsSync(boardFilePath(BOARDS_DIR, draft)))
    setCurrentBoardId(draft)
    persistCurrentBoard()
    updateWindowTitle()
    pushHubState()
    return { ...(await loadBoard(draft)), recoveryFrom: source }
  }
}

export interface ScenePayload {
  elements?: unknown[]
  appState?: unknown
  flyingdraws?: unknown
  files?: Record<string, unknown> | null
  [key: string]: unknown
}

// 接收一份最新的场景：内容变了就升版本号并落盘，返回当前版本号与解析后的场景
export async function acceptSceneResult(
  jsonOrScene: string | ScenePayload,
  id = currentBoardId,
  replacing = false
): Promise<{ version: number; scene: ScenePayload }> {
  const session = getSession(id)
  const path = boardFilePath(BOARDS_DIR, id)
  if (session.version === 0 && session.lastElementsKey === null && existsSync(path)) {
    await loadBoard(id)
  }
  const scene = (typeof jsonOrScene === 'string' ? JSON.parse(jsonOrScene) : jsonOrScene) as ScenePayload
  syncBoardSeats(id, (scene.elements ?? []) as SceneElement[])
  const key = elementsKey((scene.elements ?? []) as { id?: string; version?: number; versionNonce?: number; isDeleted?: boolean }[])
  const prefs = scenePrefsKey(scene.appState)
  // 外部文件可能保留原来的 ID、版本和 nonce，但实际内容已被改过。
  if (!replacing && key === session.lastElementsKey) {
    // 老画板（没有 exactBackground 标记）就算设置看着没变也要写一次：磁盘上是未标记的纯白时，
    // 页面显示的是纸色，用户这时再选纯白，设置指纹和磁盘一样，不写的话下次打开又变回纸色
    if (prefs === session.lastPrefsKey && session.backgroundMarked) return { version: session.version, scene }
    // 只改了背景色、网格这类画布设置：照样落盘，但不升版本号，免得 agent 手里的 base_version 白白失效
    scene.flyingdraws = boardSceneMeta(session.version, session.title)
    await atomicWriteJson(path, scene)
    // 写成功才记下；写失败时下一次同样的设置还会再存，不会被当成已存过跳掉
    session.lastPrefsKey = prefs
    session.backgroundMarked = true
    saveCount += 1
    return { version: session.version, scene }
  }
  // 版本号和两个指纹都等写盘成功再提交：写失败时内存和磁盘保持一致，下一次同样的内容照样落盘。
  // 各个写入口都在 serialized() 里排队，这里不会有两次 acceptScene 交错。
  const nextVersion = session.version + 1
  // 存的是页面当时显示的背景色，带上 exactBackground，下次载入原样恢复（用户选的纯白也留得住）
  scene.flyingdraws = boardSceneMeta(nextVersion, session.title)
  await atomicWriteJson(path, scene)
  session.version = nextVersion
  session.lastElementsKey = key
  session.lastPrefsKey = prefs
  session.backgroundMarked = true
  saveCount += 1
  if (id === currentBoardId) pushHubState()
  return { version: session.version, scene }
}

export async function acceptScene(json: string, id = currentBoardId): Promise<number> {
  return (await acceptSceneResult(json, id)).version
}

export async function listDiskBoardIds(): Promise<string[]> {
  let entries: string[] = []
  try {
    entries = await readdir(BOARDS_DIR)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  const out: string[] = []
  for (const name of entries) {
    if (!name.endsWith(BOARD_EXT)) continue
    const id = name.slice(0, -BOARD_EXT.length)
    if (isValidBoardId(id)) out.push(id)
  }
  return out
}

export async function resolveExistingBoardId(id: string): Promise<string | null> {
  const diskIds = await listDiskBoardIds()
  const candidates = diskIds.some((x) => sameBoardOnDisk(x, currentBoardId)) ? diskIds : [...diskIds, currentBoardId]
  return matchExistingBoardId(id, candidates)
}

export async function listBoards(): Promise<BoardInfo[]> {
  const items: BoardInfo[] = []
  const diskIds = await listDiskBoardIds()
  const seen = new Set<string>()
  for (const id of diskIds) {
    seen.add(id)
    const active = sameBoardOnDisk(id, currentBoardId)
    if (active && id !== currentBoardId) {
      const prevId = currentBoardId
      const oldSession = sessions.get(prevId)
      if (oldSession) {
        sessions.delete(prevId)
        oldSession.id = id
        sessions.set(id, oldSession)
      }
      for (const [reqId, bId] of requestBoard) {
        if (bId === prevId) requestBoard.set(reqId, id)
      }
      setCurrentBoardId(id)
    }
  }
  // 限并发地读，没改过的画板直接用缓存，不再整份读出来解析
  const metas = await boardMetaCache.readAll(diskIds.map((id) => ({ id, file: boardFilePath(BOARDS_DIR, id) })))
  metas.forEach((meta, i) => {
    if (meta) items.push({ ...meta, active: diskIds[i] === currentBoardId })
  })
  if (![...seen].some((id) => sameBoardOnDisk(id, currentBoardId))) {
    const s = getSession(currentBoardId)
    items.push({
      board: currentBoardId,
      title: s.title,
      version: s.version,
      elements: 0,
      updatedAt: new Date().toISOString(),
      active: true
    })
  }
  items.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1
    return b.updatedAt.localeCompare(a.updatedAt)
  })
  return items
}

export async function flushOutgoingScene(
  boardId: string,
  opts: { outgoingSceneJson?: string; updateRenderer?: boolean },
  settle = false
): Promise<void> {
  // 在 serialized() 内向活着的页面现取快照，避免页面入队前拍的 outgoingSceneJson 盖掉刚完成的 agent 绘制结果
  if (win && !win.isDestroyed()) {
    const snap = await takeSnapshot(boardId, false, undefined, settle)
    await acceptScene(snap.sceneJson, boardId)
    return
  }
  if (typeof opts.outgoingSceneJson === 'string') {
    await acceptScene(opts.outgoingSceneJson, boardId)
  }
}

export async function switchBoard(
  targetRaw: string,
  opts: {
    title?: string
    createOnly?: boolean
    requireExisting?: boolean
    outgoingSceneJson?: string
    updateRenderer?: boolean
  } = {}
): Promise<{
  board: string
  title: string | null
  version: number
  path: string
  json: string | null
  created: boolean
  boards: BoardInfo[]
  hubState: HubState
}> {
  const parsedId = opts.requireExisting ? validateBoardId(targetRaw) : normalizeBoardId(targetRaw)
  const matchedExisting = await resolveExistingBoardId(parsedId)
  const targetId = matchedExisting ?? parsedId
  const targetPath = boardFilePath(BOARDS_DIR, targetId)
  const exists = existsSync(targetPath)
  if (opts.createOnly && (exists || matchedExisting)) throw new Error(`画板「${targetId}」已存在`)
  if (opts.requireExisting && !exists && targetId !== currentBoardId) {
    throw new Error(`Board "${parsedId}" does not exist. Call canvas_open with board "${parsedId}" to create it first.`)
  }

  const prevBoardId = currentBoardId
  const switching = targetId !== prevBoardId
  // agent 要换画板时先等用户写完手上这一笔；用户自己切的不用等
  if (switching) await flushOutgoingScene(prevBoardId, opts, opts.updateRenderer)

  const hadSession = sessions.has(targetId)
  let prevTargetJson: string | null = null
  const nextTitle = normalizeBoardTitle(opts.title) ?? undefined
  if (!exists) {
    await atomicWriteJson(targetPath, emptyBoardScene({ title: nextTitle }))
  } else if (nextTitle !== undefined) {
    try {
      const raw = await readFile(targetPath, 'utf8')
      const updated = updateBoardSceneTitle(raw, nextTitle)
      prevTargetJson = raw
      await atomicWriteJson(targetPath, JSON.parse(updated))
    } catch {}
  }

  const loaded = await switchBoardWithRollback({
    loadTarget: () => loadBoard(targetId),
    commitState: () => {
      setCurrentBoardId(targetId)
      persistCurrentBoard()
      updateWindowTitle()
      pushHubState()
    },
    syncRenderer:
      opts.updateRenderer && switching && win && !win.isDestroyed()
        ? async (l) => {
            await windowReady
            const deadline = Date.now() + 12_000
            while (win && !win.isDestroyed()) {
              const { stale } = await rpc<{ stale?: boolean }>('loadScene', { board: targetId, title: l.title, version: l.version, json: l.json })
              if (!stale) break
              // 读文件这会儿用户又动了笔：补存好再换，旧画面没落盘就不拆
              if (Date.now() > deadline) throw new Error(`The user is busy drawing on board "${prevBoardId}". Try again in a moment.`)
              await flushOutgoingScene(prevBoardId, opts, true)
            }
            pageSwaps += 1
          }
        : undefined,
    rollbackState: () => {
      setCurrentBoardId(prevBoardId)
      persistCurrentBoard()
    },
    rollbackTarget: async () => {
      if (!exists) {
        await unlink(targetPath).catch(() => undefined)
        if (!hadSession) sessions.delete(targetId)
      } else if (prevTargetJson !== null) {
        await atomicWriteJson(targetPath, JSON.parse(prevTargetJson))
        if (hadSession) await loadBoard(targetId).catch(() => undefined)
        else sessions.delete(targetId)
      } else if (!hadSession) {
        sessions.delete(targetId)
      }
    },
    refreshUi: () => {
      updateWindowTitle()
      pushHubState()
    }
  })

  const boards = await listBoards()
  const hubState = buildHubState(targetId)
  // 打开的就是当前画板、只换了标题：画面不用重载，但页面上显示的标题和画板列表要跟着换
  if (opts.updateRenderer && !switching && nextTitle !== undefined && win && !win.isDestroyed()) {
    await windowReady
    if (win && !win.isDestroyed()) {
      await rpc('syncBoards', { board: loaded.board, title: loaded.title, version: loaded.version, boards, hubState })
    }
  }

  return {
    board: loaded.board,
    title: loaded.title,
    version: loaded.version,
    path: loaded.path,
    json: loaded.json,
    created: !exists,
    boards,
    hubState
  }
}

export async function renameBoard(
  rawFrom: string | undefined,
  rawTo: string,
  opts: {
    title?: string | null
    outgoingSceneJson?: string
    updateRenderer?: boolean
  } = {}
): Promise<{
  oldBoard: string
  board: string
  title: string | null
  version: number
  path: string
  json: string | null
  boards: BoardInfo[]
  hubState: HubState
}> {
  const rawFromId = rawFrom?.trim() ? validateBoardId(rawFrom) : currentBoardId
  const fromId = (await resolveExistingBoardId(rawFromId)) ?? rawFromId
  const toId = normalizeBoardId(rawTo)
  const existingCollision = !sameBoardOnDisk(fromId, toId) ? await resolveExistingBoardId(toId) : null
  return agent.withBoardChange(fromId, async () => {
  const fromPath = boardFilePath(BOARDS_DIR, fromId)
  const toPath = boardFilePath(BOARDS_DIR, toId)

  if (fromId === currentBoardId) await flushOutgoingScene(fromId, opts)
  const fromExists = existsSync(fromPath)
  if (!fromExists && fromId !== currentBoardId) {
    throw new Error(`画板「${rawFromId}」不存在`)
  }
  if (!sameBoardOnDisk(fromId, toId) && (existingCollision || existsSync(toPath))) {
    throw new Error(`画板「${existingCollision ?? toId}」已存在`)
  }

  const rawJson = fromExists ? await readFile(fromPath, 'utf8') : JSON.stringify(emptyBoardScene())
  const nextTitle =
    opts.title !== undefined
      ? normalizeBoardTitle(opts.title)
      : (resolveBoardRenameTitle(rawJson, undefined) ?? (fromExists ? null : getSession(fromId).title))
  const updatedScene = JSON.parse(updateBoardSceneTitle(rawJson, nextTitle)) as Record<string, unknown>
  if (fromId !== toId && sameBoardOnDisk(fromId, toId) && fromExists) {
    await caseOnlyRenameFile(fromPath, toPath, (caseTmp) => atomicWriteJson(caseTmp, updatedScene))
  } else {
    await atomicWriteJson(toPath, updatedScene)
    if (toId !== fromId && fromExists) await retryOnBusy(() => unlink(fromPath))
  }

  const oldSession = sessions.get(fromId)
  if (toId !== fromId && oldSession) {
    sessions.delete(fromId)
    oldSession.id = toId
    sessions.set(toId, oldSession)
    for (const [reqId, bId] of requestBoard) {
      if (bId === fromId) requestBoard.set(reqId, toId)
    }
  }
  const targetSession = getSession(toId)
  targetSession.title = nextTitle

  if (currentBoardId === fromId && toId !== fromId) {
    setCurrentBoardId(toId)
    persistCurrentBoard()
  }
  persistPending()

  await agent.renameBoard(fromId, toId)
  const loaded = await loadBoard(toId)
  updateWindowTitle()
  if (toId === currentBoardId) pushHubState()

  const boards = await listBoards()
  const hubState = buildHubState(currentBoardId)
  if (opts.updateRenderer && win && !win.isDestroyed()) {
    await windowReady
    if (win && !win.isDestroyed()) {
      await rpc('syncBoards', {
        board: currentBoardId,
        title: getSession(currentBoardId).title,
        version: getSession(currentBoardId).version,
        boards,
        hubState
      })
    }
  }

  return {
    oldBoard: fromId,
    board: loaded.board,
    title: loaded.title,
    version: loaded.version,
    path: loaded.path,
    json: loaded.json,
    boards,
    hubState
  }
  })
}

export async function deleteBoard(
  rawBoard: string | undefined,
  opts: { outgoingSceneJson?: string; updateRenderer?: boolean } = {}
): Promise<{
  deleted: string
  board: string
  title: string | null
  version: number
  path: string
  json: string | null
  boards: BoardInfo[]
  hubState: HubState
}> {
  const rawTargetId = rawBoard?.trim() ? validateBoardId(rawBoard) : currentBoardId
  const targetId = (await resolveExistingBoardId(rawTargetId)) ?? rawTargetId
  return agent.withBoardChange(targetId, async () => {
  const all = await listBoards()
  if (!all.some((b) => b.board === targetId)) {
    throw new Error(`画板「${rawTargetId}」不存在`)
  }
  const remaining = all.filter((b) => b.board !== targetId)
  if (!remaining.length) {
    throw new Error('至少保留一块画板，不能删除最后一块画板')
  }

  const deletedActive = targetId === currentBoardId
  let loaded: Awaited<ReturnType<typeof loadBoard>> | undefined
  if (deletedActive) {
    // 先试读再删除，默认板坏了就继续试最近使用的画板。
    const preferred = pickFallbackBoard(remaining)
    const candidates = new Set([preferred, ...remaining.map((b) => b.board)])
    for (const id of candidates) {
      if (!id) continue
      const candidate = await loadBoard(id).catch(() => null)
      if (candidate?.json) {
        loaded = candidate
        break
      }
    }
    if (!loaded) throw new Error('其他画板都无法载入，已保留当前画板')
  } else {
    await flushOutgoingScene(currentBoardId, opts)
    loaded = await loadBoard(currentBoardId)
  }

  const targetPath = boardFilePath(BOARDS_DIR, targetId)
  // 放进系统回收站，删错了还能还原；隔离的测试实例不往用户的回收站里扔东西，直接删
  if (existsSync(targetPath)) {
    await (TEST_INSTANCE ? unlink(targetPath) : shell.trashItem(targetPath)).catch((err) => {
      throw new Error(`没能移到回收站，画板「${targetId}」没有删除：${err instanceof Error ? err.message : String(err)}`)
    })
  }
  await agent.deleteBoard(targetId)

  const oldSession = sessions.get(targetId)
  if (oldSession) {
    oldSession.hub.cancelAll()
    sessions.delete(targetId)
  }
  for (const [reqId, bId] of [...requestBoard]) {
    if (bId === targetId) requestBoard.delete(reqId)
  }
  persistPending()

  if (deletedActive) {
    setCurrentBoardId(loaded.board)
    persistCurrentBoard()
  }

  updateWindowTitle()
  pushHubState()
  const boards = await listBoards()
  const hubState = buildHubState(currentBoardId)

  if (opts.updateRenderer && win && !win.isDestroyed()) {
    await windowReady
    if (win && !win.isDestroyed()) {
      if (deletedActive) {
        await rpc('loadScene', { board: loaded.board, title: loaded.title, version: loaded.version, json: loaded.json, discard: true })
      } else {
        await rpc('syncBoards', { board: loaded.board, title: loaded.title, version: loaded.version, boards, hubState })
      }
    }
  }

  return {
    deleted: targetId,
    board: loaded.board,
    title: loaded.title,
    version: loaded.version,
    path: loaded.path,
    json: loaded.json,
    boards,
    hubState
  }
  })
}

export function pushHubState(): void {
  if (win && !win.isDestroyed()) win.webContents.send('hub:state', buildHubState(currentBoardId))
}

// ---------- 还在等用户回应的请求与未取走的收件箱：存盘，重启后恢复 ----------
// 不存的话，应用重启后横幅没了，提议层上的元素却还留在画布上，没有按钮可以确认；
// 用户主动"发给 agent"的画如果还在收件箱里，重启也会丢失。

export const pendingStore = new PendingStore({
  pendingPath,
  boardsDir: BOARDS_DIR,
  getCurrentBoardId: () => currentBoardId,
  sessions,
  getHub: (boardId) => getSession(boardId).hub,
  onRequestRestored: (requestId, boardId) => requestBoard.set(requestId, boardId)
})

export const persistPending = (): void => {
  void pendingStore.persist()
}
export const flushPending = (): Promise<void> => pendingStore.flush()
export const flushPendingSync = (): void => pendingStore.flushSync()
export const restorePending = (): void => pendingStore.restore()
