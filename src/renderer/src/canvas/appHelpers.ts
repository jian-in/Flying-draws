// App.tsx 纯逻辑辅助函数（零 JSX / DOM / Electron 依赖，便于单元测试）。

export interface CachedProposalDecision<TSnap = unknown> {
  board: string
  accept: boolean
  skipped: string[]
  snap: TSnap
}

export class ProposalDecisionCache<TSnap = unknown> {
  private entries = new Map<string, CachedProposalDecision<TSnap>>()

  get size(): number {
    return this.entries.size
  }

  get(requestId: string): CachedProposalDecision<TSnap> | undefined {
    return this.entries.get(requestId)
  }

  set(requestId: string, entry: CachedProposalDecision<TSnap>): void {
    this.entries.set(requestId, entry)
  }

  delete(requestId: string): boolean {
    return this.entries.delete(requestId)
  }

  renameBoard(fromBoard: string, toBoard: string): void {
    if (fromBoard === toBoard) return
    for (const [id, entry] of this.entries) {
      if (entry.board === fromBoard) {
        this.entries.set(id, { ...entry, board: toBoard })
      }
    }
  }

  prune(activeRequestIds: Iterable<string>): number {
    const active = new Set(activeRequestIds)
    let removed = 0
    for (const id of this.entries.keys()) {
      if (!active.has(id)) {
        this.entries.delete(id)
        removed += 1
      }
    }
    return removed
  }

  clear(): void {
    this.entries.clear()
  }
}

export function shouldBlockOpenShortcut(opts: {
  reactModalOpen: boolean
  hasDomModal: boolean
  excalidrawOpenDialog: unknown
}): boolean {
  return Boolean(opts.reactModalOpen || opts.hasDomModal || opts.excalidrawOpenDialog)
}
