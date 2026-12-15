// ~/.flyingdraws/projects.json：编程模式的画板各自对着哪个项目文件夹、上次打开的是哪个网址。
// 不写进画板文件：那是本机路径，画板可能会发给别人。
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface ProjectEntry {
  dir: string
  url?: string
}

export class ProjectStore {
  private readonly entries = new Map<string, ProjectEntry>()
  private readonly path: string

  constructor(path: string) {
    this.path = path
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
      for (const [board, value] of Object.entries(raw ?? {})) {
        const entry = value as Partial<ProjectEntry> | null
        if (typeof entry?.dir === 'string' && entry.dir) this.entries.set(board, { dir: entry.dir, ...(typeof entry.url === 'string' ? { url: entry.url } : {}) })
      }
    } catch {
      // 还没有，或者写坏了：当作没选过
    }
  }

  get(board: string): ProjectEntry | undefined {
    return this.entries.get(board)
  }

  all(): [string, ProjectEntry][] {
    return [...this.entries]
  }

  set(board: string, entry: ProjectEntry): void {
    this.entries.set(board, entry)
    this.save()
  }

  rename(from: string, to: string): void {
    const entry = this.entries.get(from)
    if (!entry || from === to) return
    this.entries.delete(from)
    this.set(to, entry)
  }

  remove(board: string): void {
    if (this.entries.delete(board)) this.save()
  }

  private save(): void {
    const tmp = `${this.path}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.entries), null, 1), 'utf8')
      renameSync(tmp, this.path)
    } catch (error) {
      rmSync(tmp, { force: true })
      console.error('[flyingdraws] could not save projects:', error)
    }
  }
}
