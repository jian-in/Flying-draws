// 一块画板用到的图片。页面存盘只交元素和新图片（见 shared/scenePack.ts），其余从这里补齐；
// 写盘时直接拼上备好的字节，不用每停一次笔就把几十 MB 题图重新打包一遍。
import type { SceneFile } from './semantic.ts'

type ImageRef = { type?: string; fileId?: string | null; isDeleted?: boolean }

const PREPARE_BATCH = 16

export class BoardFiles {
  private readonly entries = new Map<string, { file: SceneFile; bytes?: Buffer }>()

  constructor(files?: Record<string, SceneFile> | null) {
    this.add(files)
  }

  /** 已经有的不覆盖：同一个 id 的内容不会变，页面为深色模式换过包装的公式图也还按原样存 */
  add(files?: Record<string, SceneFile> | null): void {
    for (const [id, file] of Object.entries(files ?? {})) if (!this.entries.has(id)) this.entries.set(id, { file })
  }

  /** 画面用到的图片，和其中手上没有的 */
  used(elements: readonly ImageRef[]): { ids: string[]; missing: string[] } {
    const all = [...new Set(elements.flatMap((el) => (el.type === 'image' && !el.isDeleted && el.fileId ? [el.fileId] : [])))]
    return { ids: all.filter((id) => this.entries.has(id)), missing: all.filter((id) => !this.entries.has(id)) }
  }

  pick(ids: readonly string[]): Record<string, SceneFile> {
    return Object.fromEntries(ids.map((id) => [id, this.entries.get(id)!.file]))
  }

  /** 拼出整个画板文件。body 是不含 files 和 flyingdraws 的画面 JSON */
  compose(body: string, ids: readonly string[], meta: unknown): (string | Uint8Array)[] {
    return [
      `${body.slice(0, -1)},"files":{`,
      ...ids.map((id, i) => (i ? this.bytes(id) : this.bytes(id).subarray(1))),
      `},"flyingdraws":${JSON.stringify(meta)}}`
    ]
  }

  /** 画板刚载入时趁空把字节备好，一次一小批，第一次存盘不用等 */
  async prepare(): Promise<void> {
    let done = 0
    for (const id of [...this.entries.keys()]) {
      this.bytes(id)
      if (++done % PREPARE_BATCH === 0) await new Promise((resolve) => setImmediate(resolve))
    }
  }

  /** 一张图片在文件里的那一段，前面带逗号 */
  private bytes(id: string): Buffer {
    const entry = this.entries.get(id)!
    return (entry.bytes ??= Buffer.from(`,${JSON.stringify(id)}:${JSON.stringify(entry.file)}`))
  }
}
