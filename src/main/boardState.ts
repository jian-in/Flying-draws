// 多画板会话状态、画板读写、切换/重命名/删除，以及待确认请求的存盘恢复。
import { shell } from 'electron'
import { existsSync } from 'node:fs'
import { readdir, readFile, rename, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import type { SceneElement, SceneFile } from './semantic'
import { RequestHub, type HubState } from './requests'
import { PendingStore } from './pending'
import { nextSeatColor, SeatRegistry } from './seats'
import { atomicWriteJson, atomicWriteParts } from './atomicWrite'
import { BoardFiles } from './boardFiles'
import { BoardMetaCache } from './boardMetaCache'
import { BOARD_EXT, DEFAULT_BOARD_ID, boardFilePath, boardSceneMeta, caseOnlyRenameFile, emptyBoardScene, isValidBoardId, matchExistingBoardId, normalizeBoardId, normalizeBoardTitle, pickFallbackBoard, resolveBoardRenameTitle, retryOnBusy, sameBoardOnDisk, switchBoardWithRollback, updateBoardSceneTitle, validateBoardId, type BoardMeta } from './boards'
import { BOARDS_DIR, legacyM0Path, pendingPath, projectsPath, statePath, TEST_INSTANCE } from './paths'
import { ProjectStore } from './projectStore'
import { patchAppStateFile } from './appStateFile'
import { scenePrefsKey } from '../shared/scenePrefs'
import { hasExactBackground } from '../shared/paper'
import { boardModeOf, type BoardMode } from '../shared/codeMode'
import type { ScenePack } from '../shared/scenePack'
import { win, agent, currentBoardId, setCurrentBoardId, windowReady } from './context'
import { rpc, takeSnapshot, type Snapshot, type SnapshotOptions } from './rpc'

export interface VersionRecord {
  nodes: { id: string; ref: string; refs?: string[]; label: string | null }[]
  fingerprints: Map<string, string> // 元素 id → 指纹
}
export const HISTORY_LIMIT = 60

export interface BoardSession {
  id: string
  title: string | null
  mode: BoardMode
  version: number
  lastElementsKey: string | null
  lastPrefsKey: string | null
  /** 磁盘上的画板文件带没带 exactBackground 标记；没带的老画板下一次存盘要补上（见 shared/paper.ts） */
  backgroundMarked: boolean
  /** 画板上的图片。只给眼前和正在读写的画板留着，别的放掉，要用时从文件读回来 */
  files: BoardFiles | null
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
/** 编程模式的画板各自对着哪个项目文件夹 */
export const projects = new ProjectStore(projectsPath)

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
      mode: 'study',
      version: 0,
      lastElementsKey: null,
      lastPrefsKey: null,
      backgroundMarked: false,
      files: null,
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

export async function loadBoard(id = currentBoardId): Promise<{ board: string; title: string | null; mode: BoardMode; version: number; json: string | null; path: string }> {
  const { scene: _parsed, ...loaded } = await openBoard(id)
  return loaded
}

/** 从文件读一块画板，会话里的版本号、指纹和图片都以文件为准。scene 是解析好的内容，文件不存在时为 null */
export async function openBoard(id: string): Promise<{ board: string; title: string | null; mode: BoardMode; version: number; json: string | null; path: string; scene: ScenePayload | null }> {
  const path = boardFilePath(BOARDS_DIR, id)
  const session = getSession(id)
  for (const other of sessions.values()) if (other !== session && other.id !== currentBoardId) other.files = null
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
    session.mode = boardModeOf(scene?.flyingdraws?.mode)
    session.lastElementsKey = elementsKey(scene.elements ?? [])
    session.lastPrefsKey = scenePrefsKey(scene.appState)
    session.backgroundMarked = hasExactBackground(scene?.flyingdraws)
    session.files = new BoardFiles(scene.files)
    syncBoardSeats(id, (scene.elements ?? []) as SceneElement[])
    return { board: id, title: session.title, mode: session.mode, version: session.version, json, path, scene }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      session.version = 0
      session.lastElementsKey = null
      session.lastPrefsKey = null
      session.backgroundMarked = false
      session.files = new BoardFiles()
      session.drawnAgents = new Set()
      return { board: id, title: session.title, mode: session.mode, version: session.version, json: null, path, scene: null }
    }
    throw err
  }
}

export async function loadInitialBoard() {
  const source = currentBoardId
  try {
    const loaded = await loadBoard(source)
    void getSession(source).files?.prepare()
    return loaded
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
  files?: Record<string, SceneFile> | null
  [key: string]: unknown
}

// 接收页面交来的最新画面：内容变了就升版本号并落盘，返回当前版本号与解析后的场景（带全部图片）。
// 图片只带新的，其余用会话里的补齐；补不齐返回 null，什么都不写，由调用方让页面连图片整份再交一次
export async function acceptPack(
  pack: ScenePack,
  id = currentBoardId,
  replacing = false
): Promise<{ version: number; scene: ScenePayload } | null> {
  const session = getSession(id)
  const path = boardFilePath(BOARDS_DIR, id)
  if (!session.files) await loadBoard(id)
  const files = session.files!
  files.add(pack.files)
  const scene = JSON.parse(pack.json) as ScenePayload
  const elements = (scene.elements ?? []) as SceneElement[]
  const { ids, missing } = files.used(elements)
  if (missing.length && !pack.complete) return null
  scene.files = files.pick(ids)
  const write = async (version: number): Promise<void> => {
    // 存的是页面当时显示的背景色，带上 exactBackground，下次载入原样恢复（用户选的纯白也留得住）
    await atomicWriteParts(path, files.compose(pack.json, ids, boardSceneMeta(version, session.title, session.mode)))
    saveCount += 1
    await boardMetaCache.put(path, { board: id, title: session.title, mode: session.mode, version, elements: elements.length }).catch(() => undefined)
  }
  syncBoardSeats(id, elements)
  const key = elementsKey(elements)
  const prefs = scenePrefsKey(scene.appState)
  // 外部文件可能保留原来的 ID、版本和 nonce，但实际内容已被改过。
  if (!replacing && key === session.lastElementsKey) {
    // 老画板（没有 exactBackground 标记）就算设置看着没变也要写一次：磁盘上是未标记的纯白时，
    // 页面显示的是纸色，用户这时再选纯白，设置指纹和磁盘一样，不写的话下次打开又变回纸色
    if (prefs === session.lastPrefsKey && session.backgroundMarked) return { version: session.version, scene }
    // 只改了背景色、网格这类画布设置：照样落盘，但不升版本号，免得 agent 手里的 base_version 白白失效
    await write(session.version)
    // 写成功才记下；写失败时下一次同样的设置还会再存，不会被当成已存过跳掉
    session.lastPrefsKey = prefs
    session.backgroundMarked = true
    return { version: session.version, scene }
  }
  // 版本号和两个指纹都等写盘成功再提交：写失败时内存和磁盘保持一致，下一次同样的内容照样落盘。
  // 各个写入口都在 serialized() 里排队，这里不会有两次 acceptScene 交错。
  const nextVersion = session.version + 1
  await write(nextVersion)
  session.version = nextVersion
  session.lastElementsKey = key
  session.lastPrefsKey = prefs
  session.backgroundMarked = true
  if (id === currentBoardId) pushHubState()
  return { version: session.version, scene }
}

/** 向页面要眼前这块画板现在的样子并落盘 */
export async function syncFromPage(
  boardId: string,
  options: Omit<SnapshotOptions, 'complete'> = {}
): Promise<{ version: number; scene: ScenePayload } & Pick<Snapshot, 'pngBase64' | 'view'>> {
  const { scene, pngBase64, view } = await takeSnapshot(boardId, options)
  const accepted = (await acceptPack(scene, boardId)) ??
    (await acceptPack({ ...(await takeSnapshot(boardId, { complete: true })).scene, complete: true }, boardId))!
  return { ...accepted, pngBase64, view }
}

/** 换眼前这块画板的模式。只有内容没变时不会自己落盘，借「标记没写过」让它写一次 */
export async function setBoardMode(mode: BoardMode): Promise<void> {
  const session = getSession(currentBoardId)
  if (session.mode === mode) return
  const previous = session.mode
  session.mode = mode
  session.backgroundMarked = false
  try {
    await syncFromPage(currentBoardId)
  } catch (err) {
    session.mode = previous
    throw err
  }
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
      mode: s.mode,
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

/** 离开一块画板前把画面落盘。在 serialized() 内现取，不会盖掉刚完成的 agent 绘制结果 */
export async function flushOutgoingScene(boardId: string, settle = false): Promise<void> {
  if (win && !win.isDestroyed()) await syncFromPage(boardId, { settle })
}

export async function switchBoard(
  targetRaw: string,
  opts: {
    title?: string
    createOnly?: boolean
    requireExisting?: boolean
    updateRenderer?: boolean
  } = {}
): Promise<{
  board: string
  title: string | null
  mode: BoardMode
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
  if (switching) await flushOutgoingScene(prevBoardId, opts.updateRenderer)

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
              const { stale } = await rpc<{ stale?: boolean }>('loadScene', { board: targetId, title: l.title, mode: l.mode, version: l.version, json: l.json })
              if (!stale) break
              // 读文件这会儿用户又动了笔：补存好再换，旧画面没落盘就不拆
              if (Date.now() > deadline) throw new Error(`The user is busy drawing on board "${prevBoardId}". Try again in a moment.`)
              await flushOutgoingScene(prevBoardId, true)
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

  void getSession(targetId).files?.prepare()
  const boards = await listBoards()
  const hubState = buildHubState(targetId)
  // 打开的就是当前画板、只换了标题：画面不用重载，但页面上显示的标题和画板列表要跟着换
  if (opts.updateRenderer && !switching && nextTitle !== undefined && win && !win.isDestroyed()) {
    await windowReady
    if (win && !win.isDestroyed()) {
      await rpc('syncBoards', { board: loaded.board, title: loaded.title, version: loaded.version, path: loaded.path, boards, hubState })
    }
  }

  return {
    board: loaded.board,
    title: loaded.title,
    mode: loaded.mode,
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

  if (fromId === currentBoardId) await flushOutgoingScene(fromId)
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
  projects.rename(fromId, toId)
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
        path: boardFilePath(BOARDS_DIR, currentBoardId),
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
  opts: { updateRenderer?: boolean } = {}
): Promise<{
  deleted: string
  board: string
  title: string | null
  mode: BoardMode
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
    await flushOutgoingScene(currentBoardId)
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
  projects.remove(targetId)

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
        await rpc('loadScene', { board: loaded.board, title: loaded.title, mode: loaded.mode, version: loaded.version, json: loaded.json, discard: true })
      } else {
        await rpc('syncBoards', { board: loaded.board, title: loaded.title, version: loaded.version, path: loaded.path, boards, hubState })
      }
    }
  }

  return {
    deleted: targetId,
    board: loaded.board,
    title: loaded.title,
    mode: loaded.mode,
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
