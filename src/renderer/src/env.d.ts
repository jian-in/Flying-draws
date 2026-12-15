import type { AgentApi } from '../../shared/agent'
import type { ScenePack } from '../../shared/scenePack'
import type { BoardMode, DevServerState, PageHit, PageMark, PageShot, PageState, PageTarget, ProjectInfo } from '../../shared/codeMode'
export {}

declare global {
  interface OnlineSeat {
    name: string
    color: string
    explicit: boolean
    waiting: boolean
    drawn: boolean
  }

  interface HubState {
    pending: { id: string; kind: 'draw' | 'proposal'; proposalId: string | null; pending?: unknown; prompt: string; createdAt: string }[]
    agentWaiting: boolean
    waitingAgents?: string[]
    inbox: number
    inboxTargets?: string[]
    handoff?: { from: string; to: string | null; note: string } | null
    onlineSeats?: OnlineSeat[]
    elsewhere?: { board: string; title: string | null }[]
  }

  interface DockState {
    docked: boolean
    side: 'left' | 'right' | null
    title: string | null
  }

  interface BoardSummary {
    board: string
    title: string | null
    mode: BoardMode
    version: number
    elements: number
    updatedAt: string
    active: boolean
  }

  interface BoardLoadResult {
    recoveryFrom?: string
    board: string
    title: string | null
    mode?: BoardMode
    version: number
    json: string | null
    path: string
    boards: BoardSummary[]
    hubState?: HubState
    oldBoard?: string
    deleted?: string
    theme?: 'light' | 'dark'
  }

  interface Window {
    flyingdraws: {
      agent: AgentApi
      captureWindow?: () => Promise<string>
      loadBoard: () => Promise<BoardLoadResult>
      listBoards: () => Promise<{ current: string; boards: BoardSummary[] }>
      saveBoard: (
        pack: ScenePack,
        board?: string,
        replacing?: boolean
      ) => Promise<{ board: string; path: string; saveCount: number; version: number; savedAt: string; skipped?: boolean; incomplete?: boolean }>
      createBoard: (payload: { name: string; title?: string }) => Promise<BoardLoadResult>
      switchBoard: (payload: { board: string }) => Promise<BoardLoadResult>
      renameBoard: (payload: {
        board?: string
        name: string
        title?: string | null
      }) => Promise<BoardLoadResult>
      deleteBoard: (payload: { board: string }) => Promise<BoardLoadResult>
      revealBoard: () => Promise<void>
      setBoardMode: (mode: BoardMode) => Promise<BoardSummary[]>
      project: {
        info: () => Promise<ProjectInfo | null>
        /** testDir 只有隔离的测试实例认 */
        choose: (testDir?: string) => Promise<ProjectInfo | null>
        drawMap: (at: { x: number; y: number }) => Promise<void>
        addFile: (file: string) => Promise<void>
        start: (script: string) => Promise<void>
        stop: () => Promise<void>
        onServer: (fn: (state: DevServerState) => void) => () => void
        onChanged: (fn: () => void) => () => void
      }
      page: {
        state: () => Promise<PageState>
        /** 给空字符串时打开项目里的静态首页 */
        open: (url: string) => Promise<string>
        nav: (action: 'back' | 'forward' | 'reload') => Promise<void>
        width: (width: number | null) => Promise<void>
        shoot: (full: boolean) => Promise<void>
        reshoot: (target: PageTarget) => Promise<PageShot | null>
        elements: (hash: string) => Promise<PageMark | null>
        /** 这些元素里，圈在页面截图上的各对着哪个元素 */
        hits: (elements: readonly unknown[]) => Promise<PageHit[]>
        onState: (fn: (state: PageState) => void) => () => void
        onShot: (fn: (payload: { board: string; shot: PageShot }) => void) => () => void
      }
      loadLibrary: () => Promise<{ libraryItems: unknown[] } | null>
      saveLibrary: (data: { libraryItems: readonly unknown[] }) => Promise<void>
      onLibraryInstall: (fn: (payload: { json?: string; itemCount?: number; error?: string }) => void) => () => void
      setTheme: (theme: 'light' | 'dark') => void
      reloadWindow: () => void
      toggleDevTools: () => void
      getHubState: () => Promise<HubState>
      onHubState: (fn: (state: HubState) => void) => () => void
      submit: (payload: {
        board?: string
        requestId: string | null
        note: string
        scene: ScenePack
        sceneJson: string
        pngBase64: string | null
        decision?: 'accepted' | 'rejected' | null
        skipped?: string[]
        to?: string | null
      }) => Promise<{ version: number; delivered: boolean; hint: string | null }>
      cancel: (requestId: string) => Promise<boolean>
      getDockState: () => Promise<DockState>
      onDockState: (fn: (state: DockState) => void) => () => void
      releaseDock: () => void
      copyHint: () => Promise<string | null>
      onRpc: (fn: (msg: { id: number; method: string; params: unknown }) => void) => () => void
      rpcReply: (id: number, result: unknown, error?: string) => void
      ready: () => void
      testMode: boolean
    }
    EXCALIDRAW_ASSET_PATH?: string
  }
}
