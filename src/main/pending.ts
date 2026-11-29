// 等待用户回应的请求、收件箱和递画笔交接的持久化与启动恢复（不依赖 Electron，可独立测试）
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DEFAULT_BOARD_ID, boardFilePath, isValidBoardId } from './boards.ts'
import type { DiffElement } from './diff.ts'
import type { DrawRequest, Handoff, RequestHub, Submission } from './requests.ts'

export interface PendingIo {
  existsSync: typeof existsSync
  mkdirSync: typeof mkdirSync
  readFileSync: typeof readFileSync
  writeFileSync: typeof writeFileSync
  renameSync: typeof renameSync
  readdirSync?: (path: string) => string[]
  rmSync?: typeof rmSync
  mkdir?: (path: string, options?: { recursive?: boolean }) => Promise<unknown>
  readFile?: (path: string, encoding: BufferEncoding) => Promise<string>
  writeFile?: (path: string, data: string, encoding: BufferEncoding) => Promise<void>
  rename?: (from: string, to: string) => Promise<void>
  unlink?: (path: string) => Promise<void>
  readdir?: (path: string) => Promise<string[]>
}

type ResolvedPendingIo = {
  existsSync: typeof existsSync
  mkdirSync: typeof mkdirSync
  readFileSync: typeof readFileSync
  writeFileSync: typeof writeFileSync
  renameSync: typeof renameSync
  readdirSync: (path: string) => string[]
  rmSync: typeof rmSync
  mkdir: (path: string, options?: { recursive?: boolean }) => Promise<unknown>
  readFile: (path: string, encoding: BufferEncoding) => Promise<string>
  writeFile: (path: string, data: string, encoding: BufferEncoding) => Promise<void>
  rename: (from: string, to: string) => Promise<void>
  unlink: (path: string) => Promise<void>
  readdir: (path: string) => Promise<string[]>
}

export interface PendingStoreDeps {
  pendingPath: string
  boardsDir: string
  getCurrentBoardId: () => string
  sessions: ReadonlyMap<string, { hub: RequestHub }>
  getHub: (boardId: string) => RequestHub
  onRequestRestored?: (requestId: string, boardId: string) => void
  io?: Partial<PendingIo>
}

const BLOB_DIR_NAME = 'pending-blobs'
const BLOB_HASH_RE = /^[0-9a-f]{40}$/
const BLOB_FILE_RE = /^([0-9a-f]{40})\.b64$/

type StoredSubmission = Omit<Submission, 'pngBase64'> & { pngBase64: string | null; pngBlob?: string | null }
type StoredHandoff = Omit<Handoff, 'pngBase64'> & { pngBase64: string | null; pngBlob?: string | null }

interface PendingSnapshot {
  key: string
  payload: {
    version: 2
    boards: Record<string, DrawRequest[]>
    inbox?: Record<string, StoredSubmission[]>
    handoffs?: Record<string, StoredHandoff[]>
  }
  blobsToWrite: Map<string, string>
  referencedBlobs: Set<string>
}

function sha1Hex(data: string): string {
  return createHash('sha1').update(data).digest('hex')
}

export function pendingStateKey(
  boards: Record<string, DrawRequest[]>,
  inbox: Record<string, Submission[]>,
  handoffs: Record<string, Handoff[]>
): string {
  const reqKey = Object.entries(boards)
    .filter(([, list]) => list.length > 0)
    .map(([id, list]) => `${id}:${list.map((r) => r.id).join(',')}`)
    .sort()
    .join('|')
  const inboxKey = Object.entries(inbox)
    .filter(([, list]) => list.length > 0)
    .map(([id, list]) => `${id}:${list.map((s) => `${s.at}:${s.version}`).join(',')}`)
    .sort()
    .join('|')
  const handoffKey = Object.entries(handoffs)
    .filter(([, list]) => list.length > 0)
    .map(([id, list]) => `${id}:${list.map((h) => `${h.at}:${h.from}:${h.to ?? ''}`).join(',')}`)
    .sort()
    .join('|')
  return `${reqKey}#${inboxKey}#${handoffKey}`
}

/**
 * 管理 pending.json 的原子落盘与启动恢复。
 * 正常变更走单飞合并异步写盘（不阻塞主进程/UI）；应用退出走 flushSync() 同步兜底，
 * 并通过 syncEpoch 防止在途异步写入覆盖更新的同步落盘；大体积 PNG 截图外置到 pending-blobs/*.b64。
 */
export class PendingStore {
  private readonly deps: PendingStoreDeps
  private readonly fs: ResolvedPendingIo
  private lastPendingKey = '#'
  private restoring = false
  private syncEpoch = 0
  private tmpSeq = 0
  private writingPromise: Promise<void> | null = null
  private dirty = false

  constructor(deps: PendingStoreDeps) {
    this.deps = deps
    const customIo = deps.io
    this.fs = {
      existsSync: customIo?.existsSync ?? existsSync,
      mkdirSync: customIo?.mkdirSync ?? mkdirSync,
      readFileSync: customIo?.readFileSync ?? readFileSync,
      writeFileSync: customIo?.writeFileSync ?? writeFileSync,
      renameSync: customIo?.renameSync ?? renameSync,
      readdirSync: customIo?.readdirSync ?? ((p: string) => readdirSync(p)),
      rmSync: customIo?.rmSync ?? rmSync,
      mkdir:
        customIo?.mkdir ??
        (customIo?.mkdirSync
          ? async (path, options) => customIo.mkdirSync!(path, options)
          : (path, options) => mkdir(path, options)),
      readFile:
        customIo?.readFile ??
        (customIo?.readFileSync
          ? async (path, encoding) => String(customIo.readFileSync!(path, encoding))
          : (path, encoding) => readFile(path, encoding)),
      writeFile:
        customIo?.writeFile ??
        (customIo?.writeFileSync
          ? async (path, data, encoding) => {
              customIo.writeFileSync!(path, data, encoding)
            }
          : (path, data, encoding) => writeFile(path, data, encoding)),
      rename:
        customIo?.rename ??
        (customIo?.renameSync
          ? async (from, to) => {
              customIo.renameSync!(from, to)
            }
          : (from, to) => rename(from, to)),
      unlink:
        customIo?.unlink ??
        (customIo?.rmSync
          ? async (path) => {
              customIo.rmSync!(path, { force: true })
            }
          : (path) => unlink(path)),
      readdir:
        customIo?.readdir ??
        (customIo?.readdirSync
          ? async (path) => customIo.readdirSync!(path)
          : (path) => readdir(path))
    }
  }

  private blobsDir(): string {
    return join(dirname(this.deps.pendingPath), BLOB_DIR_NAME)
  }

  private nextTmpPath(basePath: string): string {
    this.tmpSeq += 1
    return `${basePath}.${process.pid}.${this.tmpSeq}.tmp`
  }

  private captureSnapshot(): PendingSnapshot {
    const boards: Record<string, DrawRequest[]> = {}
    const inbox: Record<string, Submission[]> = {}
    const handoffs: Record<string, Handoff[]> = {}
    for (const [id, session] of this.deps.sessions) {
      const waiting = session.hub.waiting()
      if (waiting.length) boards[id] = waiting
      const queued = session.hub.queuedInbox()
      if (queued.length) inbox[id] = queued
      const queuedPasses = session.hub.queuedHandoffs()
      if (queuedPasses.length) handoffs[id] = queuedPasses
    }
    const key = pendingStateKey(boards, inbox, handoffs)
    const blobsToWrite = new Map<string, string>()
    const referencedBlobs = new Set<string>()
    const externalize = <T extends { pngBase64: string | null }>(item: T): Omit<T, 'pngBase64'> & { pngBase64: null; pngBlob?: string } => {
      if (typeof item.pngBase64 === 'string' && item.pngBase64.length > 0) {
        const hash = sha1Hex(item.pngBase64)
        referencedBlobs.add(hash)
        if (!blobsToWrite.has(hash)) blobsToWrite.set(hash, item.pngBase64)
        return { ...item, pngBase64: null, pngBlob: hash }
      }
      return { ...item, pngBase64: null }
    }

    const storedInbox: Record<string, StoredSubmission[]> = {}
    for (const [id, list] of Object.entries(inbox)) {
      storedInbox[id] = list.map((item) => externalize(item))
    }
    const storedHandoffs: Record<string, StoredHandoff[]> = {}
    for (const [id, list] of Object.entries(handoffs)) {
      storedHandoffs[id] = list.map((item) => externalize(item))
    }

    return {
      key,
      payload: {
        version: 2,
        boards,
        ...(Object.keys(storedInbox).length ? { inbox: storedInbox } : {}),
        ...(Object.keys(storedHandoffs).length ? { handoffs: storedHandoffs } : {})
      },
      blobsToWrite,
      referencedBlobs
    }
  }

  private async writeSnapshotAsync(snap: PendingSnapshot, epoch: number): Promise<void> {
    if (epoch !== this.syncEpoch) return
    const blobsDir = this.blobsDir()
    if (snap.blobsToWrite.size > 0) {
      await this.fs.mkdir(blobsDir, { recursive: true })
      for (const [hash, data] of snap.blobsToWrite) {
        if (epoch !== this.syncEpoch) return
        const blobPath = join(blobsDir, `${hash}.b64`)
        if (this.fs.existsSync(blobPath)) continue
        const blobTmp = this.nextTmpPath(blobPath)
        try {
          await this.fs.writeFile(blobTmp, data, 'utf8')
          if (epoch !== this.syncEpoch) {
            await this.fs.unlink(blobTmp).catch(() => undefined)
            return
          }
          await this.fs.rename(blobTmp, blobPath)
        } catch (err) {
          await this.fs.unlink(blobTmp).catch(() => undefined)
          throw err
        }
      }
    }

    if (epoch !== this.syncEpoch) return
    await this.fs.mkdir(dirname(this.deps.pendingPath), { recursive: true })
    if (epoch !== this.syncEpoch) return
    const tmp = this.nextTmpPath(this.deps.pendingPath)
    try {
      await this.fs.writeFile(tmp, JSON.stringify(snap.payload), 'utf8')
      if (epoch !== this.syncEpoch) {
        await this.fs.unlink(tmp).catch(() => undefined)
        return
      }
      await this.fs.rename(tmp, this.deps.pendingPath)
    } catch (err) {
      await this.fs.unlink(tmp).catch(() => undefined)
      throw err
    }

    if (epoch !== this.syncEpoch) return
    this.lastPendingKey = snap.key
    await this.gcBlobsAsync(snap.referencedBlobs, epoch)
  }

  private writeSnapshotSync(snap: PendingSnapshot): void {
    const blobsDir = this.blobsDir()
    if (snap.blobsToWrite.size > 0) {
      this.fs.mkdirSync(blobsDir, { recursive: true })
      for (const [hash, data] of snap.blobsToWrite) {
        const blobPath = join(blobsDir, `${hash}.b64`)
        if (this.fs.existsSync(blobPath)) continue
        const blobTmp = this.nextTmpPath(blobPath)
        try {
          this.fs.writeFileSync(blobTmp, data, 'utf8')
          this.fs.renameSync(blobTmp, blobPath)
        } catch (err) {
          try {
            this.fs.rmSync(blobTmp, { force: true })
          } catch {}
          throw err
        }
      }
    }

    this.fs.mkdirSync(dirname(this.deps.pendingPath), { recursive: true })
    const tmp = this.nextTmpPath(this.deps.pendingPath)
    try {
      this.fs.writeFileSync(tmp, JSON.stringify(snap.payload), 'utf8')
      this.fs.renameSync(tmp, this.deps.pendingPath)
    } catch (err) {
      try {
        this.fs.rmSync(tmp, { force: true })
      } catch {}
      throw err
    }
    this.lastPendingKey = snap.key
    this.gcBlobsSync(snap.referencedBlobs)
  }

  private async gcBlobsAsync(referencedBlobs: ReadonlySet<string>, epoch: number): Promise<void> {
    const blobsDir = this.blobsDir()
    if (!this.fs.existsSync(blobsDir)) return
    try {
      const entries = await this.fs.readdir(blobsDir)
      for (const name of entries) {
        if (epoch !== this.syncEpoch) return
        if (typeof name !== 'string') continue
        const match = BLOB_FILE_RE.exec(name)
        if (!match || referencedBlobs.has(match[1])) continue
        await this.fs.unlink(join(blobsDir, name)).catch(() => undefined)
      }
    } catch {
      // 忽略清理期间的瞬时读写错误
    }
  }

  private gcBlobsSync(referencedBlobs: ReadonlySet<string>): void {
    const blobsDir = this.blobsDir()
    if (!this.fs.existsSync(blobsDir)) return
    try {
      const entries = this.fs.readdirSync(blobsDir)
      for (const name of entries) {
        if (typeof name !== 'string') continue
        const match = BLOB_FILE_RE.exec(name)
        if (!match || referencedBlobs.has(match[1])) continue
        try {
          this.fs.rmSync(join(blobsDir, name), { force: true })
        } catch {}
      }
    } catch {}
  }

  private async runPersistLoop(): Promise<void> {
    await Promise.resolve()
    while (this.dirty) {
      this.dirty = false
      const epoch = this.syncEpoch
      const snap = this.captureSnapshot()
      if (snap.key === this.lastPendingKey) continue
      try {
        await this.writeSnapshotAsync(snap, epoch)
      } catch (err) {
        console.error('[flyingdraws] could not save pending requests:', err)
      }
    }
  }

  persist(): Promise<void> {
    if (this.restoring) return Promise.resolve()
    this.dirty = true
    if (!this.writingPromise) {
      this.writingPromise = this.runPersistLoop().finally(() => {
        this.writingPromise = null
      })
    }
    return this.writingPromise
  }

  flush(): Promise<void> {
    return this.persist()
  }

  flushSync(): void {
    if (this.restoring) return
    this.syncEpoch += 1
    this.dirty = false
    const snap = this.captureSnapshot()
    if (snap.key === this.lastPendingKey) return
    try {
      this.writeSnapshotSync(snap)
    } catch (err) {
      console.error('[flyingdraws] could not save pending requests:', err)
    }
  }

  private rehydratePng(item: { pngBase64?: unknown; pngBlob?: unknown }): string | null {
    if (typeof item.pngBase64 === 'string' && item.pngBase64.length > 0) return item.pngBase64
    if (typeof item.pngBlob === 'string' && BLOB_HASH_RE.test(item.pngBlob)) {
      try {
        const data = this.fs.readFileSync(join(this.blobsDir(), `${item.pngBlob}.b64`), 'utf8')
        return data.length > 0 ? data : null
      } catch {
        return null
      }
    }
    return null
  }

  restore(): void {
    let perBoard: Record<string, DrawRequest[]> = {}
    let perInbox: Record<string, StoredSubmission[]> = {}
    let perHandoffs: Record<string, StoredHandoff[]> = {}
    try {
      const raw = JSON.parse(this.fs.readFileSync(this.deps.pendingPath, 'utf8')) as {
        version?: number
        board?: string
        requests?: DrawRequest[]
        boards?: Record<string, DrawRequest[]>
        inbox?: Record<string, StoredSubmission[]>
        handoffs?: Record<string, StoredHandoff[]>
      }
      if (raw.version === 2) {
        if (raw.boards && typeof raw.boards === 'object') perBoard = raw.boards
        if (raw.inbox && typeof raw.inbox === 'object') perInbox = raw.inbox
        if (raw.handoffs && typeof raw.handoffs === 'object') perHandoffs = raw.handoffs
      } else if (Array.isArray(raw.requests)) {
        perBoard = { [raw.board && isValidBoardId(raw.board) ? raw.board : DEFAULT_BOARD_ID]: raw.requests }
      }
    } catch {
      return // 没有存过，或者文件坏了：当作没有待处理的请求
    }

    const currentBoardId = this.deps.getCurrentBoardId()
    const restoredBoards: Record<string, DrawRequest[]> = {}
    const restoredInbox: Record<string, Submission[]> = {}
    const restoredHandoffs: Record<string, Handoff[]> = {}
    const allBoardIds = new Set([...Object.keys(perBoard), ...Object.keys(perInbox), ...Object.keys(perHandoffs)])

    this.restoring = true
    try {
      for (const boardId of allBoardIds) {
        if (!isValidBoardId(boardId)) continue
        const boardPath = boardFilePath(this.deps.boardsDir, boardId)
        const boardExists = this.fs.existsSync(boardPath)
        if (!boardExists && boardId !== currentBoardId) continue
        const saved = Array.isArray(perBoard[boardId]) ? perBoard[boardId] : []
        const savedInbox = Array.isArray(perInbox[boardId]) ? perInbox[boardId] : []
        const savedHandoffs = Array.isArray(perHandoffs[boardId]) ? perHandoffs[boardId] : []
        // 提议对应的元素要是已经不在画板上了（比如用户手动删光了），这个提议就不用再问；
        // 画板文件存在但读/解析失败时保持 null，避免把还能恢复的 proposal 请求误删。
        let proposalsOnBoard: Set<string> | null = boardExists ? null : new Set()
        if (boardExists) {
          try {
            const parsed = JSON.parse(this.fs.readFileSync(boardPath, 'utf8')) as { elements?: unknown }
            if (parsed && typeof parsed === 'object' && Array.isArray(parsed.elements)) {
              const elements = parsed.elements as DiffElement[]
              proposalsOnBoard = new Set(
                elements
                  .filter((el) => !el.isDeleted && el.customData?.flyingdraws?.layer === 'proposal')
                  .map((el) => String(el.customData?.flyingdraws?.proposal))
              )
            }
          } catch {}
        }
        const usable = saved.filter(
          (r) =>
            r &&
            typeof r.id === 'string' &&
            (r.kind !== 'proposal' ||
              (typeof r.proposalId === 'string' && r.proposalId && (proposalsOnBoard === null || proposalsOnBoard.has(r.proposalId))))
        )
        const usableInbox: Submission[] = savedInbox
          .filter((s) => s && typeof s.sceneJson === 'string' && typeof s.at === 'string')
          .map((s) => {
            const { pngBlob: _blob, ...rest } = s
            return { ...rest, pngBase64: this.rehydratePng(s) }
          })
        const usableHandoffs: Handoff[] = savedHandoffs
          .filter((h) => h && typeof h.from === 'string' && typeof h.sceneJson === 'string' && typeof h.at === 'string')
          .map((h) => {
            const { pngBlob: _blob, ...rest } = h
            return { ...rest, pngBase64: this.rehydratePng(h) }
          })
        if (!usable.length && !usableInbox.length && !usableHandoffs.length) continue
        if (usable.length) restoredBoards[boardId] = usable
        if (usableInbox.length) restoredInbox[boardId] = usableInbox
        if (usableHandoffs.length) restoredHandoffs[boardId] = usableHandoffs
        for (const r of usable) this.deps.onRequestRestored?.(r.id, boardId)
        this.deps.getHub(boardId).restore(usable, usableInbox, usableHandoffs)
      }
      this.lastPendingKey = pendingStateKey(restoredBoards, restoredInbox, restoredHandoffs)
    } finally {
      this.restoring = false
    }
  }
}
