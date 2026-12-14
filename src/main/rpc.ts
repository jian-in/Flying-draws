// 主进程向页面发起调用，等页面回复。
import { sameBoardOnDisk } from './boards'
import type { CanvasReadScope } from '../shared/canvasReadScope'
import type { ScenePack } from '../shared/scenePack'
import { win, ipc, windowReady } from './context'

export let rpcSeq = 0
export const rpcPending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()

export function rpc<T>(method: string, params: unknown = {}, timeoutMs = 8000): Promise<T> {
  if (!win || win.isDestroyed()) return Promise.reject(new Error('canvas window is not open'))
  const id = ++rpcSeq
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      rpcPending.delete(id)
      reject(new Error(`renderer did not answer ${method} in ${timeoutMs}ms`))
    }, timeoutMs)
    rpcPending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
    win!.webContents.send('rpc', { id, method, params })
  })
}

ipc.on('rpc:reply', (_e, msg: { id: number; result?: unknown; error?: string }) => {
  const p = rpcPending.get(msg.id)
  if (!p) return
  clearTimeout(p.timer)
  rpcPending.delete(msg.id)
  if (msg.error) p.reject(new Error(msg.error))
  else p.resolve(msg.result)
})

export function rejectPendingRpcs(reason: string): void {
  const err = new Error(reason)
  for (const [, p] of rpcPending) {
    clearTimeout(p.timer)
    p.reject(err)
  }
  rpcPending.clear()
}

export interface Snapshot {
  board?: string
  scene: ScenePack
  pngBase64: string | null
  view?: { x: number; y: number; w: number; h: number } | null // 用户当前看得见的那块画布
}

export interface SnapshotOptions {
  image?: boolean
  imageScope?: CanvasReadScope
  /** 等用户写完手上这一笔再拍。页面最多等 10 秒，还没写完就报错 */
  settle?: boolean
  /** 连主进程该有的图片也一起带上 */
  complete?: boolean
}

export async function takeSnapshot(boardId: string, options: SnapshotOptions = {}): Promise<Snapshot> {
  await windowReady
  const snap = await rpc<Snapshot>('snapshot', options, options.settle ? 14_000 : undefined)
  if (!snap.board || !sameBoardOnDisk(snap.board, boardId)) throw new Error('画板已切换，快照与目标画板不符')
  return snap
}
