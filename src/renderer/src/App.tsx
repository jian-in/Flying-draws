import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { CaptureUpdateAction, convertToExcalidrawElements, Excalidraw, loadFromBlob, MainMenu, newElementWith, useHandleLibrary } from '@excalidraw/excalidraw'
import { displaySizeForImage, planImageLineage, type LineageCanvasElement } from '../../shared/lineage'
import type { DrawPlan, MathRenderRequest, PendingChanges } from '../../shared/canvasPlan'
import { StrokeWidthSlider } from './StrokeWidthSlider'
import { AgentPanel } from './AgentPanel'
import { CanvasMinimap, type CanvasMinimapHandle } from './CanvasMinimap'
import { ProblemIndex, type ProblemIndexHandle } from './components/ProblemIndex'
import { SelfTestBar, SelfTestOverlay, type SelfTestOverlayHandle } from './components/SelfTest'
import { useSelfTest, type SelfTestControl } from './useSelfTest'
import { useMockExam, type MockExamCard, type MockExamControl } from './useMockExam'
import { MockExamBar, MockExamReport } from './components/MockExam'
import { PageOverlay, type PageOverlayHandle } from './components/PageOverlay'
import { ProjectPanel, type ProjectPanelHandle } from './components/ProjectPanel'
import { dueLabel, MAX_HINT_LEVEL, RATING_LABELS, readReview, scheduleReview, selfTestHintDisplay, selfTestHintGoal, titleWithoutTopics, type Rating, type ReviewState } from '../../shared/study'
import { selectedFrameIdOf, type ProblemSceneElement } from './problemCards'
import { IDLE_PROBLEM_QUEUE_SNAPSHOT, type ProblemQueueSnapshot } from './problemQueue'
import type { ProblemQueueControl, ProblemQueueHost } from './useProblemQueue'
import { Banner, BoardNameModal, ConfirmModal, MoreMenu, StatusText, type MenuItem, type SaveStatus as Status } from './components/CanvasChrome'
import { AGENT_SEAT, type AgentResultImage, type ImageRegionAnnotation } from '../../shared/agent'
import { boardModeOf, type BoardMode, type PageMark, type PageShot } from '../../shared/codeMode'
import { isFormulaElement, isProblemImage, problemTarget } from '../../shared/mathFollowUp'
import { handwritingTarget, inkSelection } from '../../shared/handwriting'
import { frameMemberIds } from '../../shared/canvasPlan'
import { annotationsOn, uniqueFrameTitle, wrapInFrame } from './canvas/frameInsert'
import { LIBRARY_CALLBACK_URL } from '../../shared/library'
import { hasUnsafeCustomData, sanitizeElement, sanitizeScene } from '../../shared/sanitizeScene'
import { scenePrefsKey } from '../../shared/scenePrefs'
import type { OnChange, SceneArgs, Api, HiddenMap, AuthorFilter, SeatEntry, SkeletonList, SceneEl, Loose } from './canvas/types'
import { SAVE_DELAY_MS, elementsVersion, extractPlacedResults, unmaskElements, placementArea, snapshot, exportScenePng, packScene, PAPER_COLOR, boardBackground, USER_BUSY_WAIT_MS, DEFERRED_NOTICE_MS, sleep, originalImage, userIsBusy, showElements, AGENT_COLOR } from './canvas/scene'
import { extractSeats, isDynamicSeats, seatsKeyOf, applyAuthorFilter, reconcileHiddenState, masking } from './canvas/filters'
import { agentText, loadAgentFont } from './canvas/agentFont'
import { fitInView, pageFor, pageTargetOf, patchPage, planPageShot, reviewedShot, shotMeta, shownOpinions } from './canvas/pageShots'
import { pickedGoal, reviewGoal } from '../../shared/pageReview'
import { applyPlan } from './canvas/applyPlan'
import { backgroundApi } from './canvas/backgroundScene'
import { renderMathImages } from './canvas/mathImage'
import { prepareFormulaFiles } from './canvas/mathImageFiles'
import { resolveProposal } from './canvas/proposal'
import { ProposalDecisionCache, shouldBlockOpenShortcut } from './canvas/appHelpers'
import { isPdfFile, type PdfCroppedImage } from './canvas/pdfImportCore'
import '@excalidraw/excalidraw/index.css'

const PdfImportDialog = lazy(() => import('./components/PdfImportDialog').then((m) => ({ default: m.PdfImportDialog })))

// 打开文件由 importSceneFile 接管（CVE-2026-97224）；重置画布由 clearCanvas 接管（背景回到纸色，而不是 Excalidraw 默认的纯白）
const EXCALIDRAW_UI_OPTIONS = { canvasActions: { loadScene: false, clearCanvas: false } }
// 读 .excalidraw 文件顶层的 flyingdraws 字段（背景色标记在这里）；读不出来就当没有
const readBoardMeta = async (file: Blob): Promise<unknown> => {
  try {
    return (JSON.parse(await file.text()) as { flyingdraws?: unknown } | null)?.flyingdraws
  } catch {
    return undefined
  }
}
// Excalidraw 的 isWritableElement：正在输入文字时快捷键不管
const isTypingTarget = (target: EventTarget | null): boolean =>
  (target instanceof HTMLElement && target.dataset.type === 'wysiwyg') ||
  target instanceof HTMLTextAreaElement ||
  (target instanceof HTMLInputElement && ['text', 'number', 'password', 'search'].includes(target.type)) ||
  (target instanceof HTMLElement && target.isContentEditable)
// 摘掉 public/theme-boot.js 标上的 data-fd-loading，放出载入前藏起的画布
const revealCanvas = (): void => {
  delete document.documentElement.dataset.fdLoading
}

export default function App() {
  const [agentOpen, setAgentOpen] = useState(false)
  const [problemIndexOpen, setProblemIndexOpen] = useState(false)
  const problemIndexRef = useRef<ProblemIndexHandle>(null)
  const problemQueueControlRef = useRef<ProblemQueueControl | null>(null)
  const [problemQueueView, setProblemQueueView] = useState<ProblemQueueSnapshot>(IDLE_PROBLEM_QUEUE_SNAPSHOT)
  const minimapRef = useRef<CanvasMinimapHandle>(null)
  const [projectOpen, setProjectOpen] = useState(true)
  const projectPanelRef = useRef<ProjectPanelHandle>(null)
  const pageOverlayRef = useRef<PageOverlayHandle>(null)
  const [selectedImage, setSelectedImage] = useState<string | null>(null)
  const selectedImageRef = useRef<string | null>(null)
  const [selectedCount, setSelectedCount] = useState(0)
  const selectedCountRef = useRef(0)
  const [selectedFormulas, setSelectedFormulas] = useState(0)
  const selectedFormulasRef = useRef(0)
  const [selectedProblem, setSelectedProblem] = useState<ReturnType<typeof problemTarget>>(null)
  const selectedProblemKeyRef = useRef('')
  const [selectedInk, setSelectedInk] = useState<{ strokes: number; title: string | null } | null>(null)
  const selectedInkKeyRef = useRef('')
  const [deferredDraw, setDeferredDraw] = useState<{ agent: string | null; editingText: boolean } | null>(null)
  const prevElementsRef = useRef<unknown>(null)
  const prevSelectedIdsRef = useRef<unknown>(null)
  const [api, setApi] = useState<Api | null>(null)
  const [status, setStatus] = useState<Status>({ kind: 'loading' })
  const [boardInfo, showBoard] = useState({ board: 'default', title: null as string | null, mode: 'study' as BoardMode, draftKey: '' })
  const coding = boardInfo.mode === 'code'
  const [boards, setBoards] = useState<BoardSummary[]>([])
  // 尚未提交的任务没有 ID。让草稿跟着画板改名，删除后新建的同名板使用新的键。
  const draftKeys = useRef(new Map<string, string>())
  // 没给 mode 的（改名、换标题）沿用现在的
  const setBoardInfo = useCallback((info: { board: string; title: string | null; mode?: BoardMode }, renamedFrom?: string) => {
    const keys = draftKeys.current
    const draftKey = keys.get(renamedFrom ?? info.board) ?? crypto.randomUUID()
    if (renamedFrom) keys.delete(renamedFrom)
    keys.set(info.board, draftKey)
    showBoard((prev) => ({ board: info.board, title: info.title, mode: info.mode ?? prev.mode, draftKey }))
    if (renamedFrom && renamedFrom !== info.board) {
      // 还没放回画布的 PDF 题图认的是画板名，跟着一起改，不然改名后再也放不回来
      const follow = <T extends { board: string }>(batch: T): T => (batch.board === renamedFrom ? { ...batch, board: info.board } : batch)
      setPendingPdfs((prev) => prev.map(follow))
      setPdfImport((prev) => prev && follow(prev))
    }
  }, [])
  useEffect(() => {
    const live = new Set(boards.map(b => b.board))
    for (const board of draftKeys.current.keys()) {
      if (!live.has(board) && board !== boardInfo.board) draftKeys.current.delete(board)
    }
  }, [boards, boardInfo.board])
  useEffect(loadAgentFont, [])
  // 从别的窗口回来时重新列一遍：画板文件可能刚从回收站还原，或在资源管理器里拷了进来
  useEffect(() => {
    const refresh = () => void window.flyingdraws.listBoards().then((list) => setBoards(list.boards)).catch(() => undefined)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])
  const [creating, setCreating] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [pdfImport, setPdfImport] = useState<{ file: File; board: string; epoch: number } | null>(null)
  type PdfBatch = { images: PdfCroppedImage[]; asFrames: boolean; board: string }
  const [pendingPdfs, setPendingPdfs] = useState<PdfBatch[]>([])
  const pendingPdf = pendingPdfs[0]
  const pdfInputRef = useRef<HTMLInputElement | null>(null)
  const [switchingBoard, setSwitchingBoard] = useState(false)
  const modalOpenRef = useRef(false)
  modalOpenRef.current = creating || renaming || confirmDelete || Boolean(pdfImport)
  const boardOpLockRef = useRef(false)
  // Excalidraw 的查看模式（右键菜单可开关）：自己的「重置画布」菜单项和自带的一样，查看模式下不显示
  const [viewMode, setViewMode] = useState(false)
  const viewModeRef = useRef(false)
  const [hub, setHub] = useState<HubState>({ pending: [], agentWaiting: false, waitingAgents: [], inbox: 0, inboxTargets: [], handoff: null })
  const [toast, setToast] = useState<string | null>(null)
  const [filter, setFilter] = useState<AuthorFilter>('all')
  const [seatInfo, setSeatInfo] = useState<{ seats: SeatEntry[]; hasAnonAgent: boolean }>({ seats: [], hasAnonAgent: false })
  const [placedResultIds, setPlacedResultIds] = useState<ReadonlySet<string>>(() => new Set())
  const filterRef = useRef<AuthorFilter>('all')
  const hiddenStateRef = useRef<HiddenMap>(Object.assign(new Map(), { pinned: new Set<string>() }))
  const selfTestRef = useRef<SelfTestControl | null>(null)
  const mockExamRef = useRef<MockExamControl | null>(null)
  // 今日复习还没做的卡片（按到期先后），做完一道自评后接着下一道
  const reviewQueueRef = useRef<string[]>([])
  const selfTestOverlayRef = useRef<SelfTestOverlayHandle>(null)
  const primaryAgentRef = useRef<string | null>(null)
  const lastSeatsKeyRef = useRef<string>('')
  const lastPlacedKeyRef = useRef<string>('')
  const insertQueueRef = useRef<Promise<void>>(Promise.resolve())
  const seatInfoRef = useRef(seatInfo)
  seatInfoRef.current = seatInfo
  const hubRef = useRef(hub)
  hubRef.current = hub

  // 几秒后自动消失的提示
  useEffect(() => {
    if (!toast) return
    // 字多的提示（比如告诉用户去哪里粘贴）多留一会儿，够读完
    const t = setTimeout(() => setToast(null), Math.min(8000, Math.max(3000, 1500 + toast.length * 150)))
    return () => clearTimeout(t)
  }, [toast])

  // 收件箱里的画被 agent 取走、或者画笔被接手：告诉用户一声
  const lastInbox = useRef(0)
  useEffect(() => {
    if (hub.inbox < lastInbox.current) setToast('agent 已经取走你的画')
    lastInbox.current = hub.inbox
  }, [hub.inbox])
  const hadHandoff = useRef(false)
  useEffect(() => {
    if (hadHandoff.current && !hub.handoff && !hub.inbox) setToast('画笔已被接手')
    hadHandoff.current = Boolean(hub.handoff)
  }, [hub.handoff, hub.inbox])
  useEffect(() => {
    if (!filter.startsWith('seat:')) return
    const seatName = filter.slice(5)
    if (!seatInfo.seats.some((s) => s.name === seatName) && apiRef.current) {
      filterRef.current = 'all'
      setFilter('all')
      applyAuthorFilter(apiRef.current, 'all', hiddenStateRef.current, primaryAgentRef.current, isDynamicSeats(seatInfo))
    }
  }, [seatInfo, filter])
  const [composing, setComposing] = useState(false)
  const [dock, setDock] = useState<DockState>({ docked: false, side: null, title: null }) // 画布窗口贴在哪个窗口旁边
  useEffect(() => {
    void window.flyingdraws.getDockState().then(setDock).catch(() => undefined)
    return window.flyingdraws.onDockState(setDock)
  }, [])
  const [sendTo, setSendTo] = useState<string | null>(null) // 「发给 agent」时点选的席位，null 是所有 agent
  // 主进程手上已经有的图片，打包画面时不用再带。换画板时重置成那块画板文件里的
  const handedFiles = useRef(new Set<string>())
  const pack = useCallback((elements: SceneArgs[0], appState: SceneArgs[1], files: SceneArgs[2], complete = false) => {
    const packed = packScene(elements, appState, files, complete ? new Set() : handedFiles.current)
    for (const id of Object.keys(packed.files)) handedFiles.current.add(id)
    return { ...packed, complete }
  }, [])
  // 眼前的画面，筛选和自测遮住的先还原
  const packLive = useCallback(
    (current: Api, complete?: boolean) => pack(unmaskElements(current.getSceneElements(), hiddenStateRef.current), current.getAppState(), current.getFiles(), complete),
    [pack]
  )
  const [initialData] = useState(() =>
    window.flyingdraws
      .loadBoard()
      .then((res) => {
        boardIdRef.current = res.board
        setBoardInfo({ board: res.board, title: res.title, mode: boardModeOf(res.mode) })
        setBoards(res.boards)
        if (res.recoveryFrom) setToast(`「${res.recoveryFrom}」无法载入，原件已保留。新笔迹将保存到「${res.board}」`)
        setStatus(res.json ? { kind: 'saved', path: res.path, version: res.version, savedAt: new Date().toISOString() } : { kind: 'idle' })
        const scene = res.json
          ? sanitizeScene(JSON.parse(res.json) as { elements?: SceneEl[]; appState?: Record<string, unknown>; files?: ReturnType<Api['getFiles']>; flyingdraws?: unknown }).scene
          : {}
        // .excalidraw 里不存 theme，以主进程记下的为准
        const initTheme = res.theme ?? (scene.appState?.theme === 'dark' ? 'dark' : 'light')
        document.documentElement.dataset.fdTheme = initTheme
        window.flyingdraws.setTheme(initTheme)
        const info = extractSeats(scene.elements ?? [])
        lastSeatsKeyRef.current = seatsKeyOf(info)
        setSeatInfo(info)
        const initPlaced = extractPlacedResults(scene.elements ?? [])
        lastPlacedKeyRef.current = initPlaced.join('|')
        setPlacedResultIds(new Set(initPlaced))
        const viewBackgroundColor = boardBackground(scene.appState?.viewBackgroundColor, 'flyingdraws' in scene ? scene.flyingdraws : undefined)
        handedFiles.current = new Set(Object.keys(scene.files ?? {}))
        const files = scene.files && prepareFormulaFiles(scene.elements ?? [], scene.files)
        return { ...scene, files, appState: { ...scene.appState, theme: initTheme, viewBackgroundColor } }
      })
      .catch((err) => {
        setStatus({ kind: 'error', message: err instanceof Error ? err.message : String(err) })
        // 载入失败也沿用 index.html 按地址设好的深浅色，别让默认的浅色经 onChange 写回 state.json
        const theme: 'dark' | 'light' = document.documentElement.dataset.fdTheme === 'dark' ? 'dark' : 'light'
        return { elements: [], appState: { theme, viewBackgroundColor: PAPER_COLOR } }
      })
      // 兜底：万一载入后迟迟没有 onChange，也别让画布一直藏着
      .finally(() => setTimeout(revealCanvas, 1000))
  )

  const latest = useRef<SceneArgs | null>(null)
  const lastSavedVersion = useRef<number | null>(null)
  const lastSavedPrefs = useRef<string | null>(null) // 背景色、网格这类不改元素版本的设置
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const suppressAutoSaveRef = useRef(false)
  const pendingFilterSyncRef = useRef(false)
  const pendingElementScanRef = useRef(false)
  const elementScanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const proposalDecisionCacheRef = useRef(new ProposalDecisionCache())
  const apiRef = useRef<Api | null>(null)
  apiRef.current = api
  const problemQueueHost = useMemo<ProblemQueueHost>(
    () => ({
      controlRef: problemQueueControlRef,
      onSnapshot: setProblemQueueView,
      getElements: () => (apiRef.current?.getSceneElements() ?? []) as unknown as readonly ProblemSceneElement[],
      getSelectedFrameId: () => {
        const current = apiRef.current
        if (!current) return null
        const chosen = current.getAppState().selectedElementIds
        return selectedFrameIdOf(
          current.getSceneElements() as unknown as readonly ProblemSceneElement[],
          Object.keys(chosen).filter((id) => chosen[id])
        )
      },
      focusFrame: (frameId: string) => {
        const current = apiRef.current
        if (!current) return
        const frame = current.getSceneElements().find((el) => !el.isDeleted && el.id === frameId)
        if (frame) current.scrollToContent([frame], { fitToViewport: true, viewportZoomFactor: 0.82, animate: true })
      },
      onOpenAgent: () => setAgentOpen(true)
    }),
    []
  )
  useEffect(() => {
    proposalDecisionCacheRef.current.prune(hub.pending.map((p) => p.id))
  }, [hub.pending])
  useEffect(() => {
    return () => {
      if (elementScanTimerRef.current) {
        clearTimeout(elementScanTimerRef.current)
        elementScanTimerRef.current = null
      }
    }
  }, [])
  const [libraryAdapter] = useState(
    () =>
      ({
        load: () =>
          window.flyingdraws.loadLibrary() as Promise<{
            libraryItems: Parameters<NonNullable<Api['updateLibrary']>>[0]['libraryItems'] extends infer T
              ? Extract<Awaited<T>, readonly unknown[]>
              : never
          } | null>,
        save: (data: { libraryItems: readonly unknown[] }) => window.flyingdraws.saveLibrary(data)
      }) as NonNullable<Extract<Parameters<typeof useHandleLibrary>[0], { adapter: unknown }>['adapter']>
  )
  useHandleLibrary({ excalidrawAPI: api, adapter: libraryAdapter })

  useEffect(() => {
    return window.flyingdraws.onLibraryInstall((payload) => {
      if (payload.error) {
        setToast(`素材库导入失败：${payload.error}`)
        return
      }
      const current = apiRef.current
      if (!current || !payload.json) return
      const blob = new Blob([payload.json], { type: 'application/json' })
      void current
        .updateLibrary({
          libraryItems: blob,
          merge: true,
          defaultStatus: 'published',
          openLibraryMenu: true
        })
        .then(() => {
          setToast(payload.itemCount ? `已装入 ${payload.itemCount} 个素材到素材库` : '素材已装入素材库')
        })
        .catch((err) => {
          setToast(`素材库解析失败：${err instanceof Error ? err.message : String(err)}`)
        })
    })
  }, [])
  // 画布上现在这份内容属于哪块画板（存盘时带给主进程），以及载入过几次画板（用来认出「存到一半画板换了」）
  const boardIdRef = useRef<string | null>(null)
  const sceneEpoch = useRef(0)
  // 最近一次交给主进程的画面版本。主进程要换画板时对一下，还有没交出去的笔迹就先不拆画面
  const handedOver = useRef(-1)
  // agent 在后台画过、用户还没去看的画板：每块只提示一次
  const unseenBoards = useRef(new Set<string>())

  const applyLoadedScene = useCallback(
    (
      currentApi: Api,
      res: {
        board: string
        title: string | null
        mode?: BoardMode
        version: number
        json: string | null
        path?: string
        created?: boolean
        boards?: BoardSummary[]
        hubState?: HubState
      }
    ) => {
      if (timer.current) {
        clearTimeout(timer.current)
        timer.current = null
      }
      if (elementScanTimerRef.current) {
        clearTimeout(elementScanTimerRef.current)
        elementScanTimerRef.current = null
      }
      pendingElementScanRef.current = false
      pendingFilterSyncRef.current = false
      proposalDecisionCacheRef.current.clear()
      const parsed = res.json
        ? sanitizeScene(
            JSON.parse(res.json) as { elements?: SceneEl[]; appState?: Record<string, unknown>; files?: ReturnType<Api['getFiles']>; flyingdraws?: unknown }
          ).scene
        : null
      const nextElements = parsed?.elements ?? []
      boardIdRef.current = res.board
      handedFiles.current = new Set(Object.keys(parsed?.files ?? {}))
      unseenBoards.current.delete(res.board)
      sceneEpoch.current += 1
      selfTestRef.current?.reset()
      mockExamRef.current?.reset()
      reviewQueueRef.current = []
      hiddenStateRef.current.clear()
      filterRef.current = 'all'
      setFilter('all')
      const nextSeatInfo = extractSeats(nextElements)
      lastSeatsKeyRef.current = seatsKeyOf(nextSeatInfo)
      setSeatInfo(nextSeatInfo)
      const nextPlaced = extractPlacedResults(nextElements)
      lastPlacedKeyRef.current = nextPlaced.join('|')
      setPlacedResultIds(new Set(nextPlaced))
      const nextAppState: Record<string, unknown> = { ...parsed?.appState }
      delete nextAppState.collaborators
      nextAppState.viewBackgroundColor = boardBackground(nextAppState.viewBackgroundColor, parsed?.flyingdraws)
      suppressAutoSaveRef.current = true
      try {
        flushSync(() => {
          currentApi.resetScene()
          if (parsed?.files && Object.keys(parsed.files).length > 0) {
            currentApi.addFiles(Object.values(prepareFormulaFiles(nextElements, parsed.files)))
          }
          currentApi.updateScene({
            elements: nextElements,
            appState: nextAppState as unknown as Parameters<Api['updateScene']>[0]['appState'],
            captureUpdate: CaptureUpdateAction.NEVER
          })
        })
      } finally {
        if (timer.current) {
          clearTimeout(timer.current)
          timer.current = null
        }
        lastSavedVersion.current = elementsVersion(currentApi.getSceneElementsIncludingDeleted())
        lastSavedPrefs.current = scenePrefsKey(currentApi.getAppState())
        latest.current = null
        suppressAutoSaveRef.current = false
      }
      currentApi.history.clear()
      minimapRef.current?.scheduleDraw()
      problemIndexRef.current?.scheduleRefresh()
      setBoardInfo({ board: res.board, title: res.title, mode: boardModeOf(res.mode) })
      if (res.boards) setBoards(res.boards)
      else void window.flyingdraws.listBoards().then((list) => setBoards(list.boards)).catch(() => undefined)
      if (res.hubState) {
        lastInbox.current = res.hubState.inbox
        hadHandoff.current = Boolean(res.hubState.handoff)
        setHub(res.hubState)
      }
      setComposing(false)
      setStatus(
        res.json && res.path && !res.created
          ? { kind: 'saved', path: res.path, version: res.version, savedAt: new Date().toISOString() }
          : { kind: 'idle' }
      )
    },
    []
  )

  const saveAttempt = useRef(0)
  const saveFailures = useRef(0)
  const save = useCallback(async (force = false, replacing = false): Promise<boolean> => {
    if (timer.current) {
      clearTimeout(timer.current)
      timer.current = null
    }
    const current = apiRef.current
    if (!force && current && userIsBusy(current)) {
      timer.current = setTimeout(() => void save(false), SAVE_DELAY_MS)
      return false
    }
    const scene: SceneArgs | null =
      latest.current ??
      (force && current
        ? [current.getSceneElementsIncludingDeleted(), current.getAppState(), current.getFiles()]
        : null)
    if (!scene) return true
    if (!boardIdRef.current) return false
    const attempt = ++saveAttempt.current
    setStatus({ kind: 'saving' })
    const [elements, appState, files] = scene
    const epoch = sceneEpoch.current
    try {
      const board = boardIdRef.current
      const shown = unmaskElements(elements, hiddenStateRef.current)
      let res = await window.flyingdraws.saveBoard(pack(shown, appState, files), board, replacing)
      // 主进程手上缺图片（比如撤销删除后改过画板名）：连图片整份再交一次
      if (res.incomplete) res = await window.flyingdraws.saveBoard(pack(shown, appState, files, true), board, replacing)
      // 存的过程中画布已经换成另一块画板：这次的结果和现在的画面无关，不动它的保存状态
      if (epoch !== sceneEpoch.current || attempt !== saveAttempt.current) return false
      if (res.skipped) {
        // 画板在存盘途中被改了名（内容没换）：等页面拿到新名字后再存一次
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => void save(false), SAVE_DELAY_MS)
        return false
      }
      saveFailures.current = 0
      lastSavedVersion.current = elementsVersion(elements)
      lastSavedPrefs.current = scenePrefsKey(appState)
      if (timer.current) return false
      setStatus({ kind: 'saved', path: res.path, version: res.version, savedAt: res.savedAt })
      return true
    } catch (err) {
      if (epoch !== sceneEpoch.current || attempt !== saveAttempt.current) return false
      // 文件被占用、磁盘满：隔 2、4、8…最多 30 秒自己再存。定时器挂着，关窗口时也会补存一次
      const wait = Math.min(30_000, 2_000 * 2 ** saveFailures.current)
      saveFailures.current += 1
      if (!timer.current) timer.current = setTimeout(() => void save(force, replacing), wait)
      setStatus({ kind: 'error', label: '没存上，正在重试', message: String(err) })
      return false
    }
  }, [])

  // 换画板、改名前先停掉待存盘的定时器。没办成就用返回的函数重新排上：不然那几笔会一直停在「保存中」，关窗口时也不会补存
  const pausePendingSave = useCallback(() => {
    const pending = timer.current !== null
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    return () => {
      if (pending && !timer.current) timer.current = setTimeout(() => void save(false), SAVE_DELAY_MS)
    }
  }, [save])

  // 发给 agent 时主进程已经把那一刻的画面写进画板：按发出去的版本记账。发送途中又画的几笔还没落盘，照常排一次保存
  const markSent = useCallback((sent: { epoch: number; version: number }) => {
    const current = apiRef.current
    if (!current || sent.epoch !== sceneEpoch.current) return
    lastSavedVersion.current = sent.version
    if (elementsVersion(current.getSceneElementsIncludingDeleted()) !== sent.version && !timer.current) {
      timer.current = setTimeout(() => void save(false), SAVE_DELAY_MS)
    }
  }, [save])

  // 自己接管「打开」和拖入 .excalidraw：先过 sanitizeScene 再进画布（CVE-2026-97224），
  // 不让 Excalidraw 自带的导入把 generationData 先渲染一遍。
  const importSceneFile = useCallback(async (file: File) => {
    const current = apiRef.current
    if (!current) return
    const hasContent = current.getSceneElements().length > 0
    if (hasContent && !window.confirm('打开文件会替换当前画布内容，继续吗？')) return
    try {
      const epoch = sceneEpoch.current
      const data = await loadFromBlob(file, null, null)
      const { scene, stripped } = sanitizeScene(data)
      // loadFromBlob 会丢掉顶层的 flyingdraws：自己读一下背景色标记，导入本应用存的画板文件时背景色原样恢复
      const meta = await readBoardMeta(file)
      if (epoch !== sceneEpoch.current || current !== apiRef.current) {
        setToast('画板已切换，未替换内容。请在目标画板重新打开文件')
        return
      }
      sceneEpoch.current += 1
      selfTestRef.current?.reset()
      mockExamRef.current?.reset()
      reviewQueueRef.current = []
      if (hiddenStateRef.current.size > 0) {
        const unmasked = unmaskElements(current.getSceneElementsIncludingDeleted(), hiddenStateRef.current)
        hiddenStateRef.current.clear()
        flushSync(() => {
          current.updateScene({ elements: unmasked, captureUpdate: CaptureUpdateAction.NEVER })
        })
      }
      filterRef.current = 'all'
      setFilter('all')
      if (scene.files && Object.keys(scene.files).length > 0) {
        current.addFiles(Object.values(prepareFormulaFiles(scene.elements, scene.files)))
      }
      // 不带 theme：.excalidraw 里不存深浅色，导入恢复出来的总是 light，带上会把用户的深色冲掉并记进 state.json
      const { viewBackgroundColor, gridModeEnabled, name } = scene.appState
      flushSync(() => current.updateScene({
        elements: scene.elements,
        appState: { viewBackgroundColor: boardBackground(viewBackgroundColor, meta), gridModeEnabled, name },
        captureUpdate: CaptureUpdateAction.IMMEDIATELY
      }))
      current.scrollToContent(undefined, { fitToContent: true })
      // 两份文件可能有完全一样的版本之和。替换后直接保存新场景，不能复用前一份 onChange。
      latest.current = null
      await save(true, true)
      if (stripped > 0) setToast('已移除文件里一段可执行的嵌入内容（CVE-2026-97224）')
    } catch (err) {
      setToast(`打开失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }, [save])
  const isSceneFile = (file: File): boolean =>
    /\.excalidraw(\.(png|svg))?$/i.test(file.name) || file.type === 'application/vnd.excalidraw+json' || /\.json$/i.test(file.name)
  // 自己接管「重置画布」：Excalidraw 自带的会把背景重置成纯白，而存下来的纯白现在会原样恢复，
  // 重置一次就再也回不到默认的纸色。这里删掉所有元素、背景回到纸色，和自带的一样可以撤销。
  const clearCanvas = useCallback(() => {
    const current = apiRef.current
    if (!current) return
    // 和自带的清空一样：查看模式下、正在选元素链接时不能重置
    const state = current.getAppState()
    if (state.viewModeEnabled || state.openDialog?.name === 'elementLinkSelector') return
    if (!window.confirm('重置画布会清空所有内容，背景回到默认的纸色（可以撤销）。继续吗？')) return
    sceneEpoch.current += 1
    selfTestRef.current?.reset()
      mockExamRef.current?.reset()
      reviewQueueRef.current = []
    if (hiddenStateRef.current.size > 0) {
      const unmasked = unmaskElements(current.getSceneElementsIncludingDeleted(), hiddenStateRef.current)
      hiddenStateRef.current.clear()
      flushSync(() => {
        current.updateScene({ elements: unmasked, captureUpdate: CaptureUpdateAction.NEVER })
      })
    }
    filterRef.current = 'all'
    setFilter('all')
    current.updateScene({
      elements: current.getSceneElementsIncludingDeleted().map((el) => (el.isDeleted ? el : newElementWith(el, { isDeleted: true }))),
      appState: { viewBackgroundColor: PAPER_COLOR, selectedElementIds: {} },
      captureUpdate: CaptureUpdateAction.IMMEDIATELY
    })
  }, [])
  useEffect(() => {
    // Excalidraw 把 Ctrl/Cmd+Delete、Ctrl/Cmd+Backspace 写死成打开自带的清空确认框，确认后绕过 UIOptions 的开关
    // 直接执行自带的清空（背景重置成纯白）。在它之前（捕获阶段）截住，改走 clearCanvas。
    // 和它一样只管焦点在画布里的按键，正在输入文字时不管（Ctrl+Backspace 还是删一个词）。
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || (e.key !== 'Delete' && e.key !== 'Backspace')) return
      if (isTypingTarget(e.target) || !(e.target instanceof Element) || !e.target.closest('.excalidraw')) return
      e.preventDefault()
      e.stopPropagation()
      clearCanvas()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [clearCanvas])
  const openSceneFile = useCallback(() => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.excalidraw,.json,application/json,application/vnd.excalidraw+json'
    input.onchange = () => {
      const file = input.files?.[0]
      if (file) void importSceneFile(file)
    }
    input.click()
  }, [importSceneFile])
  useEffect(() => {
    // 自带的 loadScene 动作已在 UIOptions 里关掉，Ctrl/Cmd+O 改走自己的打开
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
        if (
          shouldBlockOpenShortcut({
            reactModalOpen: modalOpenRef.current,
            hasDomModal: Boolean(document.querySelector('.fd-modal-backdrop, .fd-agent-lightbox')),
            excalidrawOpenDialog: apiRef.current?.getAppState().openDialog
          })
        ) {
          return
        }
        e.preventDefault()
        openSceneFile()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openSceneFile])
  const openPdfFile = useCallback(() => {
    if (viewModeRef.current) {
      setToast('查看模式下无法导入 PDF')
      return
    }
    pdfInputRef.current?.click()
  }, [])
  const startPdfImport = useCallback((file: File) => {
    const board = boardIdRef.current
    if (board) setPdfImport({ file, board, epoch: sceneEpoch.current })
  }, [])
  const insertPdf = async (batch: PdfBatch, epoch: number) => {
    const { insertPdfImagesToCanvas } = await import('./canvas/pdfImport')
    const current = apiRef.current
    const { images, asFrames, board } = batch
    if (!current || boardIdRef.current !== board || sceneEpoch.current !== epoch) return false
    const added = insertPdfImagesToCanvas(current, images, {
      hiddenState: hiddenStateRef.current,
      filter: filterRef.current,
      primaryAgent: primaryAgentRef.current,
      asFrames
    })
    if (asFrames) {
      const frameCount = added.filter((el) => el.type === 'frame').length
      setToast(`已导入 ${frameCount} 张题目卡片（${images.length} 张题图）`)
    } else {
      setToast(`已导入 ${added.length} 张 PDF 题图`)
    }
    return true
  }
  const handleImportPdf = async (images: PdfCroppedImage[], opts?: { asFrames?: boolean }) => {
    if (!pdfImport || !images.length) return
    const batch = { images, asFrames: Boolean(opts?.asFrames), board: pdfImport.board }
    try {
      if (!await insertPdf(batch, pdfImport.epoch)) setPendingPdfs((prev) => [...prev, batch])
      setPdfImport(null)
    } catch (err) {
      setToast(`导入 PDF 失败：${String(err)}`)
    }
  }
  const onCanvasDropCapture = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const file = e.dataTransfer?.files?.[0]
      if (!file) return
      if (isPdfFile(file)) {
        e.preventDefault()
        e.stopPropagation()
        if (viewModeRef.current) {
          setToast('查看模式下无法导入 PDF')
          return
        }
        startPdfImport(file)
        return
      }
      if (!isSceneFile(file)) return // 图片、素材库等交回 Excalidraw
      e.preventDefault()
      e.stopPropagation()
      void importSceneFile(file)
    },
    [importSceneFile, startPdfImport]
  )

  const runElementScans = useCallback(
    (targetElements: readonly SceneEl[]) => {
      const nextSeatInfo = extractSeats(targetElements)
      const nextSeatsKey = seatsKeyOf(nextSeatInfo)
      if (nextSeatsKey !== lastSeatsKeyRef.current) {
        lastSeatsKeyRef.current = nextSeatsKey
        setSeatInfo(nextSeatInfo)
      }
      const nextPlaced = extractPlacedResults(targetElements)
      const nextPlacedKey = nextPlaced.join('|')
      if (nextPlacedKey !== lastPlacedKeyRef.current) {
        lastPlacedKeyRef.current = nextPlacedKey
        setPlacedResultIds(new Set(nextPlaced))
      }
      const version = elementsVersion(targetElements)
      if (lastSavedVersion.current === null) {
        // 第一次回调是载入已有画板，记下版本，不重复保存
        lastSavedVersion.current = version
        return
      }
      if (version === lastSavedVersion.current) return
      if (!timer.current) setStatus({ kind: 'saving' })
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => void save(false), SAVE_DELAY_MS)
    },
    [save]
  )

  const onChange = useCallback<OnChange>(
    (elements, appState, files) => {
      // Excalidraw 载入完成后才会调 onChange：这时把载入前藏起的画布放出来
      if ('fdLoading' in document.documentElement.dataset) revealCanvas()
      if (appState.viewModeEnabled !== viewModeRef.current) {
        viewModeRef.current = appState.viewModeEnabled
        setViewMode(appState.viewModeEnabled)
      }
      // 横幅和弹窗画在 Excalidraw 外面，要自己跟着它的深浅色走
      if (document.documentElement.dataset.fdTheme !== appState.theme) {
        document.documentElement.dataset.fdTheme = appState.theme
        window.flyingdraws.setTheme(appState.theme === 'dark' ? 'dark' : 'light')
      }
      const prevElements = prevElementsRef.current as readonly SceneEl[] | null
      const elementsChanged = elements !== prevElementsRef.current
      const selectionChanged = appState.selectedElementIds !== prevSelectedIdsRef.current
      prevElementsRef.current = elements
      prevSelectedIdsRef.current = appState.selectedElementIds

      // 选区或元素引用变了才重算选中数与选中图片（平移、缩放、悬停移动直接跳过）
      if (elementsChanged || selectionChanged) {
        const picked = Object.keys(appState.selectedElementIds).filter((id) => appState.selectedElementIds[id])
        if (picked.length !== selectedCountRef.current) {
          selectedCountRef.current = picked.length
          setSelectedCount(picked.length)
        }
        const pickedImage =
          picked.length === 1 ? (elements.find((el) => el.id === picked[0] && el.type === 'image' && !el.isDeleted)?.id ?? null) : null
        if (pickedImage !== selectedImageRef.current) {
          selectedImageRef.current = pickedImage
          setSelectedImage(pickedImage)
        }
        // 选中了几张公式图片：面板据此显示「追问这一步」
        const pickedSet = new Set(picked)
        const formulas = picked.length ? elements.filter((el) => pickedSet.has(el.id) && isFormulaElement(el)).length : 0
        if (formulas !== selectedFormulasRef.current) {
          selectedFormulasRef.current = formulas
          setSelectedFormulas(formulas)
        }
        // 选中了一张题图或一张带题图的卡片：面板据此显示「讲这道题」
        const problem = picked.length === 1 ? problemTarget(elements, picked) : null
        const problemKey = problem ? `${problem.imageId}|${problem.frameId ?? ''}|${problem.title ?? ''}` : ''
        if (problemKey !== selectedProblemKeyRef.current) {
          selectedProblemKeyRef.current = problemKey
          setSelectedProblem(problem)
        }
        // 选中了自己手写的笔迹：面板据此显示「批改这几步」
        const ink = picked.length ? inkSelection(elements, picked) : null
        const inkKey = ink ? `${ink.strokes}|${ink.title ?? ''}` : ''
        if (inkKey !== selectedInkKeyRef.current) {
          selectedInkKeyRef.current = inkKey
          setSelectedInk(ink)
        }
      }
      if (suppressAutoSaveRef.current) return

      // 兜底：「打开」菜单、拖入文件、粘贴、素材插入都走 Excalidraw 自己的导入，
      // 进来的 iframe 元素可能带 customData.generationData.html（CVE-2026-97224），
      // 在它的 srcdoc 加载之前（微任务里）就把字段剥掉。
      if (elementsChanged && elements.some(hasUnsafeCustomData)) {
        const current = apiRef.current
        if (current) {
          queueMicrotask(() => {
            const live = current.getSceneElementsIncludingDeleted()
            if (!live.some(hasUnsafeCustomData)) return
            current.updateScene({
              elements: live.map((el) =>
                hasUnsafeCustomData(el) ? newElementWith(el, { customData: sanitizeElement(el).customData } as Parameters<typeof newElementWith>[1]) : el
              ),
              captureUpdate: CaptureUpdateAction.NEVER
            })
            setToast('已移除文件里一段可执行的嵌入内容（CVE-2026-97224）')
          })
        }
      }
      latest.current = [elements, appState, files]
      minimapRef.current?.scheduleDraw()
      problemIndexRef.current?.scheduleRefresh()
      selfTestOverlayRef.current?.scheduleDraw()
      pageOverlayRef.current?.scheduleDraw()
      projectPanelRef.current?.scheduleRefresh()
      if (elementsChanged && selfTestRef.current?.view) queueMicrotask(() => selfTestRef.current?.sync())
      // 只换了背景色、开关了网格：元素版本不变，下面那条路径认不出来，单独排一次保存
      const prefs = scenePrefsKey(appState)
      if (lastSavedPrefs.current === null) lastSavedPrefs.current = prefs
      else if (prefs !== lastSavedPrefs.current && !timer.current) timer.current = setTimeout(() => void save(false), SAVE_DELAY_MS)

      const current = apiRef.current
      const busy = Boolean(current && userIsBusy(current))

      if (elementsChanged && (filterRef.current !== 'all' || hiddenStateRef.current.size > 0)) {
        const { needsReapply } = reconcileHiddenState(
          elements,
          prevElements,
          hiddenStateRef.current,
          filterRef.current,
          primaryAgentRef.current
        )
        if (needsReapply) pendingFilterSyncRef.current = true
      }
      if (pendingFilterSyncRef.current && masking(filterRef.current, hiddenStateRef.current) && !busy && current) {
        pendingFilterSyncRef.current = false
        queueMicrotask(() => {
          if (suppressAutoSaveRef.current || !masking(filterRef.current, hiddenStateRef.current)) return
          if (userIsBusy(current)) {
            pendingFilterSyncRef.current = true
            return
          }
          const liveElements = current.getSceneElementsIncludingDeleted()
          applyAuthorFilter(
            current,
            filterRef.current,
            hiddenStateRef.current,
            primaryAgentRef.current,
            isDynamicSeats(extractSeats(liveElements))
          )
        })
      }

      if (elementsChanged) pendingElementScanRef.current = true
      if (!pendingElementScanRef.current) return

      if (!busy) {
        if (elementScanTimerRef.current) {
          clearTimeout(elementScanTimerRef.current)
          elementScanTimerRef.current = null
        }
        pendingElementScanRef.current = false
        runElementScans(elements)
      } else if (!elementScanTimerRef.current) {
        elementScanTimerRef.current = setTimeout(() => {
          elementScanTimerRef.current = null
          if (suppressAutoSaveRef.current || !pendingElementScanRef.current || !latest.current) return
          pendingElementScanRef.current = false
          runElementScans(latest.current[0])
        }, 200)
      }
    },
    [save, runElementScans]
  )

  // 关窗口前把还没落盘的修改补存一次
  useEffect(() => {
    const flush = () => {
      if (timer.current || pendingElementScanRef.current) void save(true)
    }
    window.addEventListener('beforeunload', flush)
    return () => window.removeEventListener('beforeunload', flush)
  }, [save])

  // 订阅 agent 请求的状态
  useEffect(() => {
    const off = window.flyingdraws.onHubState(setHub)
    void window.flyingdraws.getHubState().then(setHub).catch(() => undefined)
    return off
  }, [])

  // 处理主进程发来的调用。画布 API 准备好以后才通知主进程"页面就绪"
  useEffect(() => {
    if (!api) return
    const off = window.flyingdraws.onRpc(async ({ id, method, params }) => {
      const current = apiRef.current
      try {
        if (!current) throw new Error('canvas is not ready')
        if (method === 'snapshot') {
          const options = params as { image?: boolean; imageScope?: Parameters<typeof snapshot>[5]; settle?: boolean; complete?: boolean } | null
          for (const deadline = Date.now() + USER_BUSY_WAIT_MS; options?.settle && userIsBusy(current); await sleep(100)) {
            if (Date.now() > deadline) throw new Error(`the user is busy drawing on board "${boardIdRef.current}"; wait a moment and try again`)
          }
          const board = boardIdRef.current
          handedOver.current = elementsVersion(current.getSceneElementsIncludingDeleted())
          const scene = packLive(current, options?.complete)
          const appState = current.getAppState()
          const pngBase64 = options?.image
            ? await exportScenePng(unmaskElements(current.getSceneElements(), hiddenStateRef.current), appState, current.getFiles(), options.imageScope)
            : null
          window.flyingdraws.rpcReply(id, { board, scene, pngBase64, view: placementArea(appState) })
        } else if (method === 'renderScene') {
          // 给不在眼前的画板截图
          const { sceneJson, imageScope } = params as { sceneJson: string; imageScope?: Parameters<typeof snapshot>[5] }
          const behind = backgroundApi(sceneJson)
          const pngBase64 = await exportScenePng(behind.getSceneElements(), behind.getAppState(), behind.getFiles(), imageScope)
          window.flyingdraws.rpcReply(id, { pngBase64 })
        } else if (method === 'hasFocus') {
          window.flyingdraws.rpcReply(id, document.hasFocus())
        } else if (method === 'applyPlan') {
          const { plan, proposalId, agent, seat, color, background } = params as {
            plan: DrawPlan
            proposalId: string | null
            agent?: string | null
            seat?: boolean
            color?: string | null
            background?: { board: string; title: string | null; sceneJson: string }
          }
          const agentName = typeof agent === 'string' && agent.trim() ? agent.trim() : null
          if (background) {
            const behind = backgroundApi(background.sceneJson)
            await applyPlan(behind, plan, proposalId, agentName, Boolean(seat), color ?? null, new Map(), () => 'all', agentName, () => false)
            // 交过来的画面不带图片，这里有的都是刚画上去的
            window.flyingdraws.rpcReply(id, packScene(behind.getSceneElements(), behind.getAppState(), behind.getFiles(), new Set()))
            // 提议另有「等你回应」的提示
            if (!proposalId && !unseenBoards.current.has(background.board)) {
              unseenBoards.current.add(background.board)
              setToast(`${agentName ?? 'agent'} 在「${background.title ?? background.board}」画了新内容`)
            }
            return
          }
          if (agentName) primaryAgentRef.current = agentName
          const targetBoard = boardIdRef.current
          const targetEpoch = sceneEpoch.current
          await applyPlan(
            current,
            plan,
            proposalId,
            agentName,
            Boolean(seat),
            color ?? null,
            hiddenStateRef.current,
            () => filterRef.current,
            primaryAgentRef.current,
            () => boardIdRef.current !== targetBoard || sceneEpoch.current !== targetEpoch,
            setDeferredDraw
          )
          window.flyingdraws.rpcReply(id, packLive(current))
        } else if (method === 'renderMath') {
          const { items } = params as { items: MathRenderRequest[] }
          window.flyingdraws.rpcReply(id, await renderMathImages(Array.isArray(items) ? items : []))
        } else if (method === 'loadScene') {
          const next = params as { board: string; title: string | null; mode?: BoardMode; version: number; json: string | null; discard?: boolean }
          // 换画板会拆掉眼前的画面。还有没交出去的笔迹就先不换，主进程补存后会再来（discard：眼前这块刚被删掉，不用管）
          if (!next.discard && (userIsBusy(current) || elementsVersion(current.getSceneElementsIncludingDeleted()) !== handedOver.current)) {
            window.flyingdraws.rpcReply(id, { stale: true })
            return
          }
          applyLoadedScene(current, next)
          window.flyingdraws.rpcReply(id, { ok: true })
        } else if (method === 'syncBoards') {
          const next = params as {
            board: string
            title: string | null
            version: number
            path: string
            boards: BoardSummary[]
            hubState: HubState
          }
          const prevBoard = boardIdRef.current
          if (next.board !== prevBoard) {
            sceneEpoch.current += 1
            if (prevBoard !== null) {
              proposalDecisionCacheRef.current.renameBoard(prevBoard, next.board)
            }
            if (timer.current) {
              clearTimeout(timer.current)
              timer.current = null
            }
            // 改名前主进程已经把交出去的画面存好；改名途中又多出来的几笔照常排一次保存
            markSent({ epoch: sceneEpoch.current, version: handedOver.current })
          }
          boardIdRef.current = next.board
          setBoardInfo({ board: next.board, title: next.title }, prevBoard ?? undefined)
          setBoards(next.boards)
          lastInbox.current = next.hubState.inbox
          setHub(next.hubState)
          setStatus((prev) => (timer.current ? prev : { kind: 'saved', path: next.path, version: next.version, savedAt: new Date().toISOString() }))
          window.flyingdraws.rpcReply(id, { ok: true })
        } else {
          throw new Error(`unknown method ${method}`)
        }
      } catch (err) {
        window.flyingdraws.rpcReply(id, null, err instanceof Error ? err.message : String(err))
      }
    })
    void initialData.then(() => window.flyingdraws.ready())
    return off
  }, [api, applyLoadedScene, initialData, packLive, markSent])

  const handleSwitchBoard = useCallback(
    async (targetBoard: string) => {
      const current = apiRef.current
      if (!current || boardOpLockRef.current || targetBoard === (boardIdRef.current ?? boardInfo.board)) return
      boardOpLockRef.current = true
      setSwitchingBoard(true)
      const resumeSave = pausePendingSave()
      try {
        const res = await window.flyingdraws.switchBoard({ board: targetBoard })
        applyLoadedScene(current, res)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        setStatus({ kind: 'error', message })
        setToast(`切换画板失败：${message}`)
        resumeSave()
      } finally {
        boardOpLockRef.current = false
        setSwitchingBoard(false)
      }
    },
    [applyLoadedScene, pausePendingSave, boardInfo.board]
  )

  const handleCreateBoard = useCallback(
    async (rawName: string) => {
      const current = apiRef.current
      if (!current || boardOpLockRef.current) return
      boardOpLockRef.current = true
      setSwitchingBoard(true)
      const resumeSave = pausePendingSave()
      try {
        const trimmed = rawName.trim()
        const res = await window.flyingdraws.createBoard({ name: trimmed, title: /\s/.test(trimmed) ? trimmed : undefined })
        applyLoadedScene(current, res)
        setCreating(false)
        setToast(`已新建画板「${res.board}」`)
      } catch (err) {
        resumeSave()
        throw err
      } finally {
        boardOpLockRef.current = false
        setSwitchingBoard(false)
      }
    },
    [applyLoadedScene, pausePendingSave]
  )

  const handleRenameBoard = useCallback(async (rawName: string) => {
    const current = apiRef.current
    if (!current || boardOpLockRef.current) return
    boardOpLockRef.current = true
    setSwitchingBoard(true)
    const resumeSave = pausePendingSave()
    try {
      const trimmed = rawName.trim()
      const snapVersion = elementsVersion(current.getSceneElementsIncludingDeleted())
      const snapPrefs = scenePrefsKey(current.getAppState())
      const res = await window.flyingdraws.renameBoard({ board: boardInfo.board, name: trimmed, title: /\s/.test(trimmed) ? trimmed : null })
      sceneEpoch.current += 1
      const prevBoard = boardIdRef.current ?? boardInfo.board
      if (prevBoard !== res.board) proposalDecisionCacheRef.current.renameBoard(prevBoard, res.board)
      boardIdRef.current = res.board
      lastSavedVersion.current = snapVersion
      lastSavedPrefs.current = snapPrefs
      setBoardInfo({ board: res.board, title: res.title }, prevBoard)
      setBoards(res.boards)
      if (res.hubState) {
        lastInbox.current = res.hubState.inbox
        setHub(res.hubState)
      }
      const liveScene = latest.current
      const liveVersion = elementsVersion(liveScene ? liveScene[0] : current.getSceneElementsIncludingDeleted())
      const livePrefs = scenePrefsKey(liveScene ? liveScene[1] : current.getAppState())
      const hasInFlightEdits =
        liveVersion !== lastSavedVersion.current ||
        livePrefs !== lastSavedPrefs.current ||
        pendingElementScanRef.current
      if (!hasInFlightEdits) {
        if (timer.current) {
          clearTimeout(timer.current)
          timer.current = null
        }
        setStatus({ kind: 'saved', path: res.path, version: res.version, savedAt: new Date().toISOString() })
      } else if (!timer.current && !pendingElementScanRef.current) {
        timer.current = setTimeout(() => void save(false), SAVE_DELAY_MS)
      }
      setRenaming(false)
      setToast(`已重命名画板为「${res.board}」`)
    } catch (err) {
      resumeSave()
      throw err
    } finally {
      boardOpLockRef.current = false
      setSwitchingBoard(false)
    }
  }, [boardInfo.board, pausePendingSave, save])

  const handleDeleteBoard = useCallback(async () => {
    const current = apiRef.current
    if (!current || boardOpLockRef.current) return
    boardOpLockRef.current = true
    setSwitchingBoard(true)
    // 成功后 applyLoadedScene 会取消旧定时器。删除失败则让待保存的笔迹照常落盘。
    try {
      const target = boardInfo.board
      const res = await window.flyingdraws.deleteBoard({ board: target })
      applyLoadedScene(current, res)
      setConfirmDelete(false)
      setToast(`画板「${res.deleted ?? target}」已移到回收站`)
    } finally {
      boardOpLockRef.current = false
      setSwitchingBoard(false)
    }
  }, [applyLoadedScene, boardInfo.board])

  const submit = useCallback(
    async (requestId: string | null, note: string, to: string | null = null) => {
      const current = apiRef.current
      if (!current) return
      const targetBoard = boardIdRef.current ?? undefined
      const sent = { epoch: sceneEpoch.current, version: elementsVersion(current.getSceneElementsIncludingDeleted()) }
      const scene = packLive(current)
      const snap = await snapshot(current, true, hiddenStateRef.current)
      // 有 agent 正等着（或者这是在回应它的请求）时，画会直接交到它手上；否则先放进收件箱，
      // 主进程同时把一句取画的话放进剪贴板
      const res = await window.flyingdraws.submit({ board: targetBoard, requestId, note, to, scene, ...snap })
      if (res.delivered) setToast(`${to ?? 'agent'} 已经收到你的画`)
      else if (res.hint) setToast(`已复制一句话，去${to ? `「${to}」的` : ''}聊天里粘贴，它就会来取`)
      markSent(sent)
      setComposing(false)
    },
    [markSent, packLive]
  )

  // 回应 agent 的提议：先把提议层上的元素合并或删掉，再把结果发给 agent
  const decide = useCallback(async (requestId: string, proposalId: string, accept: boolean, note: string, pending?: unknown) => {
    const current = apiRef.current
    if (!current) return
    const targetBoard = boardIdRef.current ?? undefined
    const boardKey = targetBoard ?? ''
    const cached = proposalDecisionCacheRef.current.get(requestId)
    let skipped: string[] = []
    if (cached && cached.board === boardKey) {
      if (cached.accept !== accept) {
        throw new Error(
          cached.accept
            ? '提议已按“对，就这样”应用到画布，请点“对，就这样”重新发送'
            : '提议已按“不对，去掉”从画布移除，请点“不对，去掉”重新发送'
        )
      }
      skipped = cached.skipped
    } else {
      if (hiddenStateRef.current.size > 0) {
        const unmasked = unmaskElements(current.getSceneElementsIncludingDeleted(), hiddenStateRef.current)
        hiddenStateRef.current.clear()
        flushSync(() => {
          current.updateScene({ elements: unmasked, captureUpdate: CaptureUpdateAction.NEVER })
        })
      }
      if (masking(filterRef.current, hiddenStateRef.current)) {
        flushSync(() => {
          skipped = resolveProposal(current, proposalId, accept, (pending as PendingChanges | null | undefined) ?? null, hiddenStateRef.current)
        })
        const afterResolve = current.getSceneElementsIncludingDeleted()
        applyAuthorFilter(current, filterRef.current, hiddenStateRef.current, primaryAgentRef.current, isDynamicSeats(extractSeats(afterResolve)))
      } else {
        skipped = resolveProposal(current, proposalId, accept, (pending as PendingChanges | null | undefined) ?? null, hiddenStateRef.current)
      }
      proposalDecisionCacheRef.current.set(requestId, { board: boardKey, accept, skipped })
    }
    const sent = { epoch: sceneEpoch.current, version: elementsVersion(current.getSceneElementsIncludingDeleted()) }
    const scene = packLive(current)
    const snap = await snapshot(current, true, hiddenStateRef.current)
    await window.flyingdraws.submit({ board: targetBoard, requestId, note, decision: accept ? 'accepted' : 'rejected', skipped, scene, ...snap })
    proposalDecisionCacheRef.current.delete(requestId)
    markSent(sent)
  }, [markSent, packLive])

  const selectFilter = useCallback((next: AuthorFilter) => {
    const target: AuthorFilter = next !== 'all' && filterRef.current === next ? 'all' : next
    pendingFilterSyncRef.current = false
    filterRef.current = target
    setFilter(target)
    if (apiRef.current) {
      applyAuthorFilter(apiRef.current, target, hiddenStateRef.current, primaryAgentRef.current, isDynamicSeats(seatInfoRef.current))
    }
  }, [])

  // 自测：遮住一张卡片里的讲解，一步步揭开。遮法和作者筛选共用 hiddenStateRef
  const reapplyMask = useCallback(() => {
    const current = apiRef.current
    if (!current) return
    applyAuthorFilter(current, filterRef.current, hiddenStateRef.current, primaryAgentRef.current, isDynamicSeats(extractSeats(current.getSceneElementsIncludingDeleted())))
  }, [])
  const showAllAuthors = useCallback(() => {
    if (filterRef.current !== 'all') selectFilter('all')
  }, [selectFilter])
  const selfTest = useSelfTest({ api, hiddenRef: hiddenStateRef, reapply: reapplyMask, showAllAuthors, notify: setToast })
  selfTestRef.current = selfTest
  const focusCard = problemQueueHost.focusFrame
  const mockExam = useMockExam({ api, hiddenRef: hiddenStateRef, reapply: reapplyMask, showAllAuthors, focus: focusCard, notify: setToast })
  mockExamRef.current = mockExam
  const [reviewLeft, setReviewLeft] = useState(0)
  const [hint, setHint] = useState<{ key: string; level: number }>({ key: '', level: 0 })
  // 模考报告里改评分时，从模考前的记录重算，不叠加
  const examBaseRef = useRef(new Map<string, ReviewState | null>())

  // 评分写进卡片的 customData.flyingdraws.review，跟着画板存盘
  const rateCard = useCallback((frameId: string, rating: Rating, base?: ReviewState | null): ReviewState | null => {
    const current = apiRef.current
    if (!current) return null
    const frame = current.getSceneElements().find((el) => el.id === frameId && !el.isDeleted)
    if (!frame) return null
    const next = scheduleReview(base === undefined ? readReview(frame.customData) : base, rating, Date.now())
    const custom = (frame.customData ?? {}) as Record<string, unknown>
    const fd = (custom.flyingdraws && typeof custom.flyingdraws === 'object' ? custom.flyingdraws : {}) as Record<string, unknown>
    current.updateScene({
      elements: current.getSceneElementsIncludingDeleted().map((el) =>
        el.id === frameId ? newElementWith(el, { customData: { ...custom, flyingdraws: { ...fd, review: next } } } as Parameters<typeof newElementWith>[1]) : el
      ),
      captureUpdate: CaptureUpdateAction.NEVER
    })
    return next
  }, [])

  const startSelfTestOn = useCallback((frameId: string) => {
    if (mockExamRef.current?.view?.phase === 'running') return
    mockExamRef.current?.close()
    reviewQueueRef.current = []
    setReviewLeft(0)
    selfTest.start(frameId)
  }, [selfTest])
  // 接着复习排在后面的卡片。排好以后被删掉、或讲解被删光的卡片跳过，不让整队停在那里
  const startNextReview = useCallback((): boolean => {
    let started = false
    while (!started && reviewQueueRef.current.length) {
      const frameId = reviewQueueRef.current.shift()!
      started = selfTest.start(frameId, true)
      if (started) focusCard(frameId)
    }
    setReviewLeft(reviewQueueRef.current.length)
    return started
  }, [focusCard, selfTest])
  const startReview = useCallback((frameIds: string[]) => {
    if (!frameIds.length || mockExamRef.current?.view?.phase === 'running') return
    mockExamRef.current?.close()
    reviewQueueRef.current = [...frameIds]
    if (!startNextReview()) setToast('要复习的卡片里都没有讲解可以遮住，先让代理讲一遍')
  }, [startNextReview])
  const stopSelfTest = useCallback(() => {
    reviewQueueRef.current = []
    setReviewLeft(0)
    selfTest.stop()
  }, [selfTest])
  const rateSelfTest = useCallback((rating: Rating) => {
    const view = selfTest.view
    if (!view) return
    const next = rateCard(view.frameId, rating)
    selfTest.stop()
    const following = startNextReview()
    if (next) setToast(`记下「${RATING_LABELS[rating]}」，下次复习：${dueLabel(next, Date.now())}${following ? '。接着下一道' : ''}`)
  }, [selfTest, rateCard, startNextReview])

  // 自测卡住时要提示：一级比一级具体，代理写在卡片右边，不揭答案
  const hintKey = selfTest.view ? `${selfTest.view.frameId}#${selfTest.view.revealed}` : ''
  const hintLevel = hint.key === hintKey ? hint.level : 0
  const requestHint = useCallback(async () => {
    const view = selfTest.view
    const current = apiRef.current
    if (!view || !current) return
    const level = hintLevel + 1
    const step = view.steps[view.revealed]
    const frame = current.getSceneElements().find((el) => el.id === view.frameId && !el.isDeleted)
    if (level > MAX_HINT_LEVEL || !step || !frame) return
    try {
      const members = frameMemberIds(current.getSceneElements(), view.frameId)
      const snap = await snapshot(current, true, hiddenStateRef.current, true, new Set([view.frameId, ...members]))
      await window.flyingdraws.agent.submit({
        board: boardIdRef.current ?? boardInfo.board,
        goal: selfTestHintGoal({
          frameId: view.frameId, title: view.title, step: view.revealed + 1, total: view.steps.length, level, stepIds: step.ids,
          at: { x: frame.x + Math.abs(frame.width) + 24, y: frame.y + 20 + (level - 1) * 90 }
        }),
        display: selfTestHintDisplay(titleWithoutTopics(view.title) || view.title, view.revealed + 1, level),
        // 提示只要讲解的 LaTeX，不带截图：不能看图的模型也能用
        capture: { sceneJson: snap.sceneJson, pngBase64: null, selectedIds: [view.frameId] },
        mode: 'direct',
        resume: false
      })
      setHint({ key: hintKey, level })
      setAgentOpen(true)
    } catch (e) {
      setToast(`提示没发出去：${e instanceof Error ? e.message : String(e)}`)
    }
  }, [selfTest.view, hintLevel, hintKey, boardInfo.board])

  const startExam = useCallback((cards: MockExamCard[]) => {
    reviewQueueRef.current = []
    setReviewLeft(0)
    selfTest.stop()
    examBaseRef.current.clear()
    mockExam.start(cards)
  }, [selfTest, mockExam])
  const rateExam = useCallback((index: number, rating: Rating) => {
    const card = mockExam.view?.cards[index]
    const current = apiRef.current
    if (!card || !current) return
    const bases = examBaseRef.current
    if (!bases.has(card.frameId)) {
      const frame = current.getSceneElements().find((el) => el.id === card.frameId && !el.isDeleted)
      bases.set(card.frameId, frame ? readReview(frame.customData) : null)
    }
    rateCard(card.frameId, rating, bases.get(card.frameId) ?? null)
    mockExam.rate(index, rating)
  }, [mockExam, rateCard])

  // Ctrl+Shift+Enter：打开「发给 agent」；已经打开就直接发出去。
  // agent 的请求或提议正挂着时不替用户表态，只把光标放进那个横幅的附言框。
  const composingRef = useRef(composing)
  composingRef.current = composing
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || !e.shiftKey || !(e.ctrlKey || e.metaKey)) return
      e.preventDefault()
      e.stopPropagation()
      if (hubRef.current.pending.length) {
        document.querySelector<HTMLInputElement>('.fd-banner-note')?.focus()
      } else if (composingRef.current) {
        document.querySelector<HTMLButtonElement>('.fd-banner .fd-banner-actions .fd-primary')?.click()
      } else {
        setComposing(true)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  // 请求按先来后到一个一个处理，横幅上写明后面还排着几个
  const request = hub.pending[0] ?? null
  const queued = Math.max(0, hub.pending.length - 1)

  // 轮到一个提议时，把视野移到它上面：画布上可能同时有好几个提议，要让用户知道现在问的是哪一个
  const requestId = request?.id ?? null
  const proposalId = request?.kind === 'proposal' ? request.proposalId : null
  useEffect(() => {
    if (!api || !proposalId) return
    // 应用刚启动时画板可能还没载入完，等提议的元素出现了再移
    let tries = 0
    const timer = setInterval(() => {
      const mine = api.getSceneElements().filter((el) => el.customData?.flyingdraws?.proposal === proposalId)
      if (!mine.length && ++tries < 20) return
      clearInterval(timer)
      showElements(api, mine, true)
    }, 250)
    return () => clearInterval(timer)
  }, [api, requestId, proposalId])

  // 端到端测试要直接操作画布（模拟用户拖动、改字），只在隔离的测试实例上开放
  useEffect(() => {
    if (api && window.flyingdraws.testMode) (window as unknown as { __flyingdrawsApi?: Api }).__flyingdrawsApi = api
  }, [api])

  const nextBoardName = () => {
    const used = new Set(boards.map((b) => b.board))
    for (let i = 1; ; i++) {
      const candidate = `board-${i}`
      if (!used.has(candidate)) return candidate
    }
  }

  // 把一张结果图放上画布：找得到它改自哪张就排在右边、连上线，并把改前圈的位置投过去对照
  const insertResultImage = (
    image: AgentResultImage,
    dataURL: string,
    opts?: { auto?: boolean; annotations?: readonly ImageRegionAnnotation[]; seat?: string; page?: PageMark }
  ): Promise<void> => {
    const targetBoard = boardIdRef.current
    const epoch = sceneEpoch.current
    const runInsert = async () => {
      const current = apiRef.current
      if (!current) {
        if (opts?.auto) return
        throw new Error('画布还没准备好')
      }
      if (boardIdRef.current !== targetBoard || epoch !== sceneEpoch.current) {
        if (opts?.auto) return
        throw new Error('画板已切换，请回到原画板再放入图片')
      }
      if (opts?.auto) {
        const startedAt = Date.now()
        const deadline = startedAt + USER_BUSY_WAIT_MS
        let notified = false
        try {
          while (userIsBusy(current)) {
            if (apiRef.current !== current || boardIdRef.current !== targetBoard) return
            if (Date.now() > deadline) {
              setToast('结果图片已就绪，可在侧栏点击「放到画布」加入演进链')
              return
            }
            if (!notified && Date.now() - startedAt >= DEFERRED_NOTICE_MS) {
              notified = true
              setDeferredDraw({ agent: opts?.seat || AGENT_SEAT, editingText: Boolean(current.getAppState().editingTextElement) })
            }
            await sleep(100)
          }
        } finally {
          if (notified) setDeferredDraw(null)
        }
      } else if (userIsBusy(current)) {
        throw new Error('请先完成当前绘制或编辑')
      }

      const bitmap = new Image()
      bitmap.src = dataURL
      await bitmap.decode()
      if (apiRef.current !== current || boardIdRef.current !== targetBoard || epoch !== sceneEpoch.current) {
        if (opts?.auto) return
        throw new Error('画板已切换，请回到原画板再放入图片')
      }

      const natW = bitmap.naturalWidth > 0 ? bitmap.naturalWidth : (image.meta?.naturalWidth || 640)
      const natH = bitmap.naturalHeight > 0 ? bitmap.naturalHeight : (image.meta?.naturalHeight || 480)
      const elements = unmaskElements(current.getSceneElementsIncludingDeleted(), hiddenStateRef.current)
      // 画布重拍的页面：带上各元素的出处，接着能在新图上圈；和原来那张画得一样宽，好对照
      const page = opts?.page ?? (image.meta?.page ? await window.flyingdraws.page.elements(image.id).catch(() => null) : null)
      const source = image.meta?.page ? elements.find((el) => el.id === image.meta?.sourceImageRef && !el.isDeleted) : undefined
      const { w, h } = source ? { w: source.width, h: Math.round((source.width * natH) / natW) } : displaySizeForImage(natW, natH)
      const view = placementArea(current.getAppState())
      const plan = planImageLineage({
        elements: elements as unknown as LineageCanvasElement[],
        image,
        size: { w, h },
        naturalSize: { w: natW, h: natH },
        view,
        ...(opts?.annotations?.length ? { annotations: opts.annotations } : {})
      })

      if (plan.alreadyPlaced) {
        if (!opts?.auto && plan.existingElementId) {
          const targetEl = current.getSceneElements().find((el) => el.id === plan.existingElementId && el.opacity > 0)
          if (targetEl) showElements(current, [targetEl], false)
          setToast('该结果图片已在画布演进链中')
        }
        return
      }

      type ImageEl = Extract<SceneEl, { type: 'image' }>
      const fileId = image.id as NonNullable<ImageEl['fileId']>
      current.addFiles([{ id: fileId, dataURL: dataURL as Parameters<Api['addFiles']>[0][number]['dataURL'], mimeType: image.mediaType, created: Date.now() }])

      const skeletons: Record<string, unknown>[] = [
        {
          type: 'image',
          id: plan.imageId,
          fileId,
          x: plan.x,
          y: plan.y,
          width: plan.w,
          height: plan.h
        }
      ]
      if (plan.edge) {
        skeletons.push({
          type: 'arrow',
          id: plan.edge.id,
          x: plan.edge.x,
          y: plan.edge.y,
          width: Math.abs(plan.edge.points[1][0]),
          height: Math.abs(plan.edge.points[1][1]),
          points: plan.edge.points,
          endArrowhead: 'arrow',
          label: { text: plan.edge.label, ...agentText(18) }
        })
      }
      // 改前圈选位置投到改后截图上：红色虚线框 + 编号，只是对照用，不进语义层
      for (const overlay of plan.overlays) {
        skeletons.push({ type: 'rectangle', id: overlay.id, x: overlay.x, y: overlay.y, width: overlay.w, height: overlay.h })
        skeletons.push({ type: 'text', id: `${overlay.id}_lbl`, x: overlay.x, y: Math.max(plan.y, overlay.y - 24), text: overlay.label, ...agentText(18) })
      }
      const overlayIds = new Set(plan.overlays.flatMap((o) => [o.id, `${o.id}_lbl`]))
      if (plan.caption) {
        skeletons.push({
          type: 'text',
          id: plan.caption.id,
          x: plan.caption.x,
          y: plan.caption.y,
          text: plan.caption.text,
          ...agentText(plan.caption.fontSize)
        })
      }

      // 用户自己点的重拍不算哪个席位画的
      const baseMark = opts?.page ? { author: 'agent', layer: 'final' } : {
        author: 'agent',
        agent: opts?.seat || AGENT_SEAT,
        seat: true,
        layer: 'final'
      }
      const created = convertToExcalidrawElements(skeletons as unknown as SkeletonList, { regenerateIds: false })
      const added = created.map((el) => {
        if (el.type === 'image') {
          const bound = plan.edge
            ? [...(el.boundElements ?? []), { id: plan.edge.id, type: 'arrow' as const }]
            : el.boundElements
          return {
            ...el,
            ...(bound ? { boundElements: bound } : {}),
            customData: {
              ...el.customData,
              flyingdraws: {
                ...baseMark,
                result: image.id,
                lineageVersion: plan.versionNumber,
                imageMeta: {
                  ...image.meta,
                  naturalWidth: natW,
                  naturalHeight: natH
                },
                ...(page ? { page: pageFor(page, elements, source?.customData?.flyingdraws?.page as PageMark | undefined) } : {})
              }
            }
          } as SceneEl
        }
        if (overlayIds.has(el.id)) {
          return {
            ...el,
            strokeColor: '#e03131',
            backgroundColor: 'transparent',
            strokeStyle: el.type === 'text' ? el.strokeStyle : 'dashed',
            opacity: 85,
            customData: { ...el.customData, flyingdraws: { ...baseMark, role: 'compare-overlay', lineageRole: 'compare-overlay' } }
          } as SceneEl
        }
        if (el.type === 'arrow' && plan.edge && el.id === plan.edge.id) {
          return {
            ...el,
            strokeColor: AGENT_COLOR,
            startBinding: { elementId: plan.edge.fromId, focus: 0, gap: 8 },
            endBinding: { elementId: plan.edge.toId, focus: 0, gap: 8 },
            customData: {
              ...el.customData,
              flyingdraws: {
                ...baseMark,
                lineageRole: 'edge'
              }
            }
          } as SceneEl
        }
        return {
          ...el,
          strokeColor: AGENT_COLOR,
          customData: {
            ...el.customData,
            flyingdraws: {
              ...baseMark,
              lineageRole: (el as Loose).containerId ? 'edge-label' : 'caption'
            }
          }
        } as SceneEl
      })

      const updatedExisting =
        plan.parentId && plan.edge
          ? elements.map((el) => {
              if (el.id !== plan.parentId) return el
              const prevBound = el.boundElements ?? []
              if (prevBound.some((b) => b.id === plan.edge!.id)) return el
              return newElementWith(el, {
                boundElements: [...prevBound, { id: plan.edge!.id, type: 'arrow' }]
              })
            })
          : elements

      const nextAll = [...updatedExisting, ...added]
      commitAdded(nextAll)
      const nextPlaced = extractPlacedResults(nextAll)
      lastPlacedKeyRef.current = nextPlaced.join('|')
      setPlacedResultIds(new Set(nextPlaced))
      const addedIds = new Set(added.map((a) => a.id))
      // 父图（圈选原图）和新图一起进视野，方便并排对照
      if (plan.parentId) addedIds.add(plan.parentId)
      const visibleAdded = current.getSceneElements().filter((el) => addedIds.has(el.id) && el.opacity > 0)
      if (image.meta?.page) fitInView(current, visibleAdded)
      else showElements(current, visibleAdded, false)
      setToast(
        image.meta?.page ? `重拍好了，排在原来那张右边（v${plan.versionNumber}），可以接着在上面圈` : plan.parentId
          ? `已连入视觉演进链（v${plan.versionNumber}），可继续圈选批注`
          : '结果图片已放到画布，可直接圈选批注'
      )
    }
    const next = insertQueueRef.current.then(runInsert, runInsert)
    insertQueueRef.current = next.catch(() => undefined)
    return next
  }

  // 页面窗口拍下的一屏：第一次放在项目地图右边，之后每个页面另起一行
  const placePageShot = (shot: PageShot) => {
    const current = apiRef.current
    if (!current) return
    const base = unmaskElements(current.getSceneElementsIncludingDeleted(), hiddenStateRef.current)
    const plan = planPageShot(current, base, shot)
    if ('existing' in plan) {
      setToast('这一屏已经在画布上了')
      fitInView(current, [plan.existing])
      return
    }
    current.addFiles([{ id: shot.hash as Parameters<Api['addFiles']>[0][number]['id'], dataURL: shot.dataURL as Parameters<Api['addFiles']>[0][number]['dataURL'], mimeType: shot.mimeType, created: Date.now() }])
    commitAdded([...base, ...plan.added])
    fitInView(current, plan.added)
    setToast('页面放到画布上了。圈出要改的地方，旁边写一句，再发给代理')
  }
  // 换上添了新东西的画面：筛选遮住的先还原，放上去以后再按现在的筛选遮回去
  const commitAdded = (next: SceneEl[]) => {
    const current = apiRef.current
    if (!current) return
    if (hiddenStateRef.current.size > 0) {
      const shown = unmaskElements(current.getSceneElementsIncludingDeleted(), hiddenStateRef.current)
      hiddenStateRef.current.clear()
      flushSync(() => current.updateScene({ elements: shown, captureUpdate: CaptureUpdateAction.NEVER }))
    }
    flushSync(() => current.updateScene({ elements: next, captureUpdate: CaptureUpdateAction.IMMEDIATELY }))
    if (masking(filterRef.current, hiddenStateRef.current)) {
      applyAuthorFilter(current, filterRef.current, hiddenStateRef.current, primaryAgentRef.current, isDynamicSeats(extractSeats(next)))
    }
  }
  const placePageShotRef = useRef(placePageShot)
  placePageShotRef.current = placePageShot
  useEffect(() => window.flyingdraws.page.onShot(({ board, shot }) => {
    if (board === boardIdRef.current) placePageShotRef.current(shot)
  }), [])
  // 选中画布拍的页面再拍一次：照原来的网址和大小，排在它右边
  const selectedShot = coding && selectedImage ? pageTargetOf(api?.getSceneElements().find((el) => el.id === selectedImage)) : null
  const reshoot = async (source = selectedImage) => {
    const current = apiRef.current
    const original = current?.getSceneElements().find((el) => el.id === source)
    const target = pageTargetOf(original)
    if (!current || !target || !source) return
    // 旧版本拍的没量过：样子没变就把量出来的补记在原来那张上
    const unmeasured = !(original?.customData?.flyingdraws?.page as PageMark | undefined)?.opinions
    const shot = await window.flyingdraws.page.reshoot(unmeasured ? { ...target, hash: '' } : target)
    if (shot?.hash === target.hash) {
      const all = current.getSceneElementsIncludingDeleted()
      current.updateScene({ elements: all.map((el) => (el.id === source ? patchPage(el, () => pageFor(shot, all)) : el)), captureUpdate: CaptureUpdateAction.NEVER })
      return
    }
    if (!shot) {
      setToast('重拍的页面和这张一模一样，没有变化')
      return
    }
    await insertResultImage(
      { id: shot.hash, mediaType: shot.mimeType, name: '画布重拍', meta: { ...shotMeta(shot), sourceImageRef: source } }, shot.dataURL, { page: shot }
    )
  }
  // 截图上的意见交给内置代理：照打勾的改，或者让它看图补几条量不出来的
  const reviewWithAgent = async (shotId: string, want: 'fix' | 'ask') => {
    const current = apiRef.current
    const board = boardIdRef.current
    const shot = current && reviewedShot(current.getSceneElements(), shotId)
    if (!current || !board || shot?.id !== shotId) return
    const { agent } = window.flyingdraws
    // 代理面板一打开就会连，这里等它连好
    setAgentOpen(true)
    await agent.connect(board)
    if (want === 'ask' && !(await agent.state()).vision) throw new Error('现在的模型看不了图，换个能看图的再让它补意见')
    const picked = shownOpinions(shot.page).filter((o) => o.picked).length
    const source = await originalImage(current, shotId)
    const snap = await snapshot(current, false, hiddenStateRef.current, true, new Set([shotId]))
    if (apiRef.current !== current || boardIdRef.current !== board) throw new Error('画板已切换，没有发出去')
    // 只是请它看看：打过的勾不带过去，免得它顺手就改了
    const scene = JSON.parse(snap.sceneJson) as { elements: SceneEl[] }
    if (want === 'ask') scene.elements = scene.elements.map((el) => patchPage(el, (page) => ({ ...page, opinions: [] })))
    await agent.submit({
      board,
      goal: want === 'fix' ? pickedGoal(picked) : reviewGoal(shotId, { w: shot.meta.naturalWidth, h: shot.meta.naturalHeight }, shot.page),
      display: want === 'fix' ? `照打勾的改 ${picked} 条` : '给这张页面截图补几条意见',
      capture: { sceneJson: JSON.stringify(scene), pngBase64: source.base64, selectedIds: [shotId] },
      mode: 'direct',
      resume: false
    })
  }
  const switchMode = async (mode: BoardMode) => {
    if (mode === boardInfo.mode || boardOpLockRef.current) return
    boardOpLockRef.current = true
    setSwitchingBoard(true)
    try {
      setBoards(await window.flyingdraws.setBoardMode(mode))
      showBoard((prev) => ({ ...prev, mode }))
      if (mode === 'code') {
        stopSelfTest()
        mockExam.close()
        setProjectOpen(true)
      }
    } catch (err) {
      setToast(`没能切换模式：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      boardOpLockRef.current = false
      setSwitchingBoard(false)
    }
  }

  const onlineSeats = hub.onlineSeats ?? []
  // 点选的席位中途离场了就退回「所有 agent」
  const sendTarget = sendTo && onlineSeats.some((s) => s.name === sendTo) ? sendTo : null
  const sendTargetWaiting = sendTarget ? onlineSeats.some((s) => s.name === sendTarget && s.waiting) : hub.agentWaiting
  const sendTargetName = sendTarget ?? 'agent'

  return (
    <>
      {/* 自己画的标题栏：和画布一个颜色，整条可以拖动窗口 */}
      <div className="fd-titlebar">
        <span className="fd-titlebar-app">Flying draws</span>
        {/* 画板切换、新建、「⋯」菜单和保存状态都在标题栏里，画布右上角只留「发给 agent」 */}
        <div className="fd-status fd-titlebar-tools">
          <select
            className="fd-board-select"
            aria-label="切换画板"
            title="切换当前画板"
            disabled={switchingBoard}
            value={boardInfo.board}
            onChange={(e) => void handleSwitchBoard(e.target.value)}
          >
            {boards.some((b) => b.board === boardInfo.board) ? null : (
              <option value={boardInfo.board}>{boardInfo.title || boardInfo.board}</option>
            )}
            {boards.map((b) => (
              <option key={b.board} value={b.board}>
                {b.title ? `${b.title} (${b.board})` : b.board}
              </option>
            ))}
          </select>
          <button
            className="fd-icon fd-new-board"
            disabled={switchingBoard}
            onClick={() => setCreating(true)}
            aria-label="新建画板"
            title="新建一块空白画板"
          >
            +
          </button>
          <MoreMenu
            items={[
              { label: '重命名', title: '重命名当前画板', disabled: switchingBoard, onSelect: () => setRenaming(true) },
              { label: '立即保存', title: '立即把当前画布写入文件', onSelect: () => void save(true) },
              ...(coding
                ? [{ label: '项目面板', title: projectOpen ? '收起左边的项目面板' : '打开左边的项目面板', disabled: switchingBoard, onSelect: () => setProjectOpen((value) => !value) }]
                : [
                    { label: '导入 PDF…', title: '从 PDF 框选题目并去白底放到画布', disabled: switchingBoard || viewMode, onSelect: openPdfFile },
                    { label: '题册', title: problemIndexOpen ? '收起题册目录与连讲面板' : '打开当前画板的题册目录与连讲面板', disabled: switchingBoard, onSelect: () => setProblemIndexOpen((value) => !value) }
                  ]),
              {
                label: '打开文件位置',
                title: '在资源管理器中显示画板文件',
                onSelect: () =>
                  void window.flyingdraws.revealBoard().catch((err) => setToast(`打开文件位置失败：${err instanceof Error ? err.message : String(err)}`))
              },
              {
                label: '重新加载',
                title: '重新载入页面（没存盘的修改会先保存）',
                sepBefore: true,
                onSelect: () => void save(true).then((ok) => { if (ok) window.flyingdraws.reloadWindow() })
              },
              { label: '开发者工具', title: '打开或关闭开发者工具', onSelect: () => window.flyingdraws.toggleDevTools() },
              {
                sepBefore: true,
                label: '删除',
                title: boards.length <= 1 ? '至少保留一块画板' : '删除当前画板',
                danger: true,
                disabled: switchingBoard || boards.length <= 1,
                onSelect: () => setConfirmDelete(true)
              }
            ]}
          />
          <div className="fd-mode-switch" role="radiogroup" aria-label="画板模式">
            {([['study', '学习', '讲题、批改、题册和复习'], ['code', '编程', '看项目、拍页面、圈画改界面']] as const).map(([mode, label, title]) => (
              <button key={mode} type="button" role="radio" aria-checked={boardInfo.mode === mode} title={`${title}。每块画板各记各的`} disabled={switchingBoard} onClick={() => void switchMode(mode)}>{label}</button>
            ))}
          </div>
          <StatusText status={status} />
          <button className={agentOpen ? 'fd-primary' : undefined} onClick={() => setAgentOpen(value => !value)} aria-expanded={agentOpen}>内置 Agent</button>
          {dock.docked ? (
            <button
              type="button"
              className="fd-dock-pill"
              title={`画布贴在「${dock.title ?? '另一个窗口'}」${dock.side === 'left' ? '左' : '右'}边，会跟着它移动和缩放。点一下解除，或者直接把画布拖开`}
              onClick={() => window.flyingdraws.releaseDock()}
            >
              已吸附 ×
            </button>
          ) : null}
        </div>
        <div className="fd-seats" aria-label="在线 agent 席位">
          {onlineSeats.length ? (
            <>
              <span className="fd-seats-label">在线</span>
              {onlineSeats.map((s) => {
                const canFilter = s.drawn && isDynamicSeats(seatInfo) && seatInfo.seats.some((item) => item.name === s.name)
                const active = canFilter && filter === `seat:${s.name}`
                const title = [
                  `席位：${s.name}`,
                  s.waiting ? '正在等待你的画' : '已接入',
                  canFilter ? '点击筛选该席位元素' : s.drawn ? '当前画板已落笔' : '当前画板尚未落笔'
                ].join(' · ')
                return (
                  <button
                    key={s.name}
                    type="button"
                    className={`fd-seat-pill${s.waiting ? ' fd-seat-pill-waiting' : ''}${active ? ' fd-seat-pill-active' : ''}`}
                    title={title}
                    disabled={!canFilter}
                    onClick={() => canFilter && selectFilter(`seat:${s.name}`)}
                  >
                    <span className="fd-seat-dot" style={{ background: s.color }} />
                    <span className="fd-seat-name">{s.name}</span>
                    {s.waiting ? <span className="fd-seat-badge">等待中</span> : null}
                  </button>
                )
              })}
            </>
          ) : (
            <span className="fd-seats-empty">暂无 agent 接入</span>
          )}
        </div>
      </div>
      <div className="fd-workspace">
      <ProblemIndex
        ref={problemIndexRef}
        open={problemIndexOpen && !coding}
        board={boardInfo.board}
        api={api}
        queue={problemQueueView}
        onStartQueue={(count) => problemQueueControlRef.current?.start(count)}
        onStopQueue={() => problemQueueControlRef.current?.stop()}
        onDismissNotice={() => problemQueueControlRef.current?.clearNotice()}
        onClose={() => setProblemIndexOpen(false)}
        selfTest={selfTest.view}
        onStartSelfTest={startSelfTestOn}
        onStopSelfTest={stopSelfTest}
        onStartReview={startReview}
        exam={mockExam.view}
        onStartExam={startExam}
      />
      <ProjectPanel
        ref={projectPanelRef}
        open={coding && projectOpen}
        board={boardInfo.board}
        api={api}
        selectedShot={selectedShot}
        onReshoot={reshoot}
        selected={selectedImage}
        onReview={reviewWithAgent}
        onFocus={(id) => {
          const el = api?.getSceneElements().find((item) => item.id === id)
          if (!api || !el) return
          api.updateScene({ appState: { selectedElementIds: { [id]: true } }, captureUpdate: CaptureUpdateAction.NEVER })
          api.scrollToContent(el, { animate: true })
        }}
        onClose={() => setProjectOpen(false)}
        notify={setToast}
      />
      <div onDropCapture={onCanvasDropCapture} className={`fd-canvas${request || composing || hub.elsewhere?.length || hub.agentWaiting || hub.handoff || hub.inbox > 0 || deferredDraw ? ' fd-has-notice' : ''}`}>
      <Excalidraw
        excalidrawAPI={setApi}
        initialData={initialData}
        onChange={onChange}
        langCode="zh-CN"
        UIOptions={EXCALIDRAW_UI_OPTIONS}
        libraryReturnUrl={LIBRARY_CALLBACK_URL}
        renderTopRightUI={() => (
          <div className="fd-status">
            <button className="fd-primary" onClick={() => setComposing(true)} title="把当前画布发给 agent（Ctrl+Shift+Enter）">
              发给 agent
            </button>
          </div>
        )}
      >
        <MainMenu>
          <MainMenu.Item onSelect={openSceneFile} shortcut="Ctrl+O">
            打开
          </MainMenu.Item>
          <MainMenu.DefaultItems.SaveToActiveFile />
          <MainMenu.DefaultItems.Export />
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.Help />
          {viewMode ? null : <MainMenu.Item onSelect={clearCanvas}>重置画布</MainMenu.Item>}
          <MainMenu.Separator />
          <MainMenu.DefaultItems.ToggleTheme />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
        </MainMenu>
      </Excalidraw>
      {coding ? <PageOverlay ref={pageOverlayRef} api={api} selected={selectedImage} reviewing={projectOpen} /> : null}
      <SelfTestOverlay ref={selfTestOverlayRef} api={api} view={selfTest.view} onNext={selfTest.next} />
      <SelfTestBar
        view={selfTest.view}
        onNext={selfTest.next}
        onRevealAll={selfTest.revealAll}
        onRemask={selfTest.remask}
        onStop={stopSelfTest}
        onRate={rateSelfTest}
        onHint={() => void requestHint()}
        hintLevel={hintLevel}
        reviewLeft={reviewLeft}
      />
      <MockExamBar view={mockExam.view} onGoto={mockExam.goto} onSubmit={mockExam.submit} onQuit={mockExam.close} />
      <MockExamReport view={mockExam.view} onRate={rateExam} onGoto={focusCard} onClose={mockExam.close} />
      {request && request.kind === 'proposal' && request.proposalId ? (
        <Banner
          key={request.id}
          title="agent 画了它的理解（虚线半透明部分），可以直接在上面改："
          prompt={request.prompt}
          queued={queued}
          onSend={(note) => decide(request.id, request.proposalId!, true, note, request.pending)}
          sendLabel="对，就这样"
          onCancel={(note) => decide(request.id, request.proposalId!, false, note, request.pending)}
          cancelLabel="不对，去掉"
        />
      ) : request ? (
        <Banner
          key={request.id}
          title="agent 请你画："
          prompt={request.prompt}
          queued={queued}
          onSend={(note) => submit(request.id, note)}
          onCancel={() => window.flyingdraws.cancel(request.id)}
          cancelLabel="不画了"
        />
      ) : composing ? (
        <Banner
          title="把当前画布发给 agent"
          prompt={
            sendTargetWaiting
              ? `${sendTargetName} 正在等你的画，发出后它马上就能看到。`
              : `${sendTargetName} 现在没在等。发出后会复制一句话到剪贴板，去它的聊天里粘贴一下，它才会来取。`
          }
          onSend={(note) => submit(null, note, sendTarget)}
          onCancel={() => setComposing(false)}
          cancelLabel="取消"
          keyboard
        >
          {/* 只有一个 agent 时不用选；两个以上才问发给谁 */}
          {onlineSeats.length > 1 ? (
            <div className="fd-send-to" role="radiogroup" aria-label="发给谁">
              <button type="button" role="radio" aria-checked={!sendTarget} className={!sendTarget ? 'fd-send-to-active' : undefined} onClick={() => setSendTo(null)}>
                所有 agent
              </button>
              {onlineSeats.map((s) => (
                <button
                  key={s.name}
                  type="button"
                  role="radio"
                  aria-checked={sendTarget === s.name}
                  className={sendTarget === s.name ? 'fd-send-to-active' : undefined}
                  title={s.waiting ? '正在等你的画' : '没在等，发出后要去它的聊天里说一声'}
                  onClick={() => setSendTo(s.name)}
                >
                  <span className="fd-seat-dot" style={{ background: s.color }} />
                  {`@${s.name}`}
                  {s.waiting ? <span className="fd-seat-badge">等待中</span> : null}
                </button>
              ))}
            </div>
          ) : null}
        </Banner>
      ) : hub.elsewhere?.length ? (
        <div className="fd-waiting">
          「{hub.elsewhere[0].title ?? hub.elsewhere[0].board}」里有 agent 等你回应
          <button type="button" className="fd-waiting-action" disabled={switchingBoard} onClick={() => void handleSwitchBoard(hub.elsewhere![0].board)}>
            过去看看
          </button>
        </div>
      ) : hub.agentWaiting ? (
        <div className="fd-waiting fd-waiting-live">
          agent 正在等你{hub.waitingAgents?.length ? `（${hub.waitingAgents.join('、')}）` : ''}：画好后点右上角「发给 agent」
        </div>
      ) : hub.handoff ? (
        <div className="fd-waiting">
          {hub.handoff.from} 把画笔递给了 {hub.handoff.to ?? '其他席位'}：「{hub.handoff.note}」
        </div>
      ) : hub.inbox > 0 ? (
        <div className="fd-waiting">
          已发出{hub.inbox > 1 ? ` ${hub.inbox} 份` : ''}，{hub.inboxTargets?.length ? hub.inboxTargets.join('、') : 'agent'} 还没来取。在聊天里跟它说一声「画好了」
          <button
            type="button"
            className="fd-waiting-action"
            title="把那句取画的话再复制一次，粘贴到 agent 的聊天里"
            onClick={() => void window.flyingdraws.copyHint().then((hint) => hint && setToast('已复制，去聊天里粘贴')).catch(() => undefined)}
          >
            复制这句话
          </button>
        </div>
      ) : null}
      {deferredDraw ? (
        <div className="fd-waiting fd-waiting-live fd-deferred-draw" role="status" aria-live="polite">
          {deferredDraw.agent ?? 'Agent'} 有内容要画，{deferredDraw.editingText ? '结束文字编辑' : '松笔'}后更新
        </div>
      ) : null}
      {pendingPdf ? (
        <div className="fd-toast fd-pdf-ready">
          <button disabled={switchingBoard} onClick={async () => {
            await handleSwitchBoard(pendingPdf.board)
            try {
              if (await insertPdf(pendingPdf, sceneEpoch.current)) {
                setPendingPdfs((prev) => prev.filter((item) => item !== pendingPdf))
              }
            } catch (err) {
              setToast(`导入 PDF 失败：${String(err)}`)
            }
          }}>已裁好 {pendingPdf.images.length} 张，放回「{pendingPdf.board}」</button>
          <button aria-label="丢弃这批裁图" onClick={() => setPendingPdfs((prev) => prev.slice(1))}>×</button>
        </div>
      ) : null}
      {toast ? (
        <button type="button" className="fd-toast" role="status" title="点一下收起" onClick={() => setToast(null)}>
          {toast}
        </button>
      ) : null}
      <CanvasMinimap ref={minimapRef} api={api} />
      <div className="fd-filter" role="tablist" aria-label="按作者筛选显示">
        {isDynamicSeats(seatInfo) ? (
          <>
            <button role="tab" aria-selected={filter === 'all'} className={filter === 'all' ? 'fd-filter-active' : undefined} onClick={() => selectFilter('all')}>
              全部
            </button>
            <button role="tab" aria-selected={filter === 'user'} className={filter === 'user' ? 'fd-filter-active' : undefined} onClick={() => selectFilter('user')}>
              我画的
            </button>
            {seatInfo.seats.map((s) => {
              const key: AuthorFilter = `seat:${s.name}`
              return (
                <button
                  key={s.name}
                  role="tab"
                  aria-selected={filter === key}
                  className={filter === key ? 'fd-filter-active' : undefined}
                  onClick={() => selectFilter(key)}
                >
                  <span className="fd-seat-dot" style={{ background: s.color }} />
                  {s.name}
                </button>
              )
            })}
            {seatInfo.hasAnonAgent ? (
              <button
                role="tab"
                aria-selected={filter === 'agent'}
                className={filter === 'agent' ? 'fd-filter-active' : undefined}
                onClick={() => selectFilter('agent')}
              >
                agent 画的
              </button>
            ) : null}
          </>
        ) : (
          (
            [
              ['all', '全部'],
              ['user', '我画的'],
              ['agent', 'agent 画的'],
              ['other', '其他 agent']
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={filter === key}
              className={filter === key ? 'fd-filter-active' : undefined}
              onClick={() => selectFilter(key)}
            >
              {label}
            </button>
          ))
        )}
      </div>
      </div>
      <AgentPanel
        newDraftKey={boardInfo.draftKey}
        open={agentOpen}
        board={boardInfo.board}
        onClose={() => setAgentOpen(false)}
        selectedCount={selectedCount}
        mode={boardInfo.mode}
        selectedFormulas={coding ? 0 : selectedFormulas}
        selectedProblem={coding ? null : selectedProblem}
        prepareProblem={async (targetFrameId?: string) => {
          const current = apiRef.current
          const targetBoard = boardIdRef.current
          const targetEpoch = sceneEpoch.current
          if (!current) throw new Error('画布还没准备好')
          const chosen = current.getAppState().selectedElementIds
          const pickedIds = targetFrameId ? [targetFrameId] : Object.keys(chosen).filter((id) => chosen[id])
          const target = problemTarget(current.getSceneElements(), pickedIds)
          if (!target) {
            throw new Error(targetFrameId ? '题目卡片已被删除或已无题图' : '先在画布上选中一张题图，或一张放着题图的卡片')
          }
          // 题图还没在卡片里就原地包一张，压在题图上的圈和批注一起进卡片。代理按卡片的元素 ID 找它，不靠标题
          let { frameId } = target
          let title = target.title?.trim() || '未命名卡片'
          if (!frameId) {
            const all = current.getSceneElementsIncludingDeleted()
            frameId = `fd_problem_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
            title = uniqueFrameTitle(all, '新题')
            const members = [target.imageId, ...annotationsOn(all, target.imageId)]
            current.updateScene({ elements: wrapInFrame(all, members, frameId, title), captureUpdate: CaptureUpdateAction.IMMEDIATELY })
          }
          current.updateScene({ appState: { selectedElementIds: { [frameId]: true } }, captureUpdate: CaptureUpdateAction.NEVER })
          if (apiRef.current !== current || boardIdRef.current !== targetBoard || sceneEpoch.current !== targetEpoch) throw new Error('画板已切换，请重新选择题目')
          const live = current.getSceneElements()
          const members = frameMemberIds(live, frameId)
          // 卡片里有好几张题图、用户点的是其中一张：告诉代理是哪张（canvas_read 按左上角坐标列图片）
          const problemImages = live.filter((el) => el.frameId === frameId && isProblemImage(el))
          const picked = target.pickedImage && problemImages.length > 1 ? live.find((el) => el.id === target.imageId) : undefined
          const snap = await snapshot(current, true, hiddenStateRef.current, true, new Set([frameId, ...members]))
          if (apiRef.current !== current || boardIdRef.current !== targetBoard || sceneEpoch.current !== targetEpoch) throw new Error('画板已切换，请重新选择题目')
          return {
            frameRef: frameId, title, focus: picked ? { id: picked.id, x: picked.x, y: picked.y } : null,
            capture: { sceneJson: snap.sceneJson, pngBase64: snap.pngBase64, selectedIds: picked ? [frameId, picked.id] : [frameId] }
          }
        }}
        problemQueue={problemQueueHost}
        selectedInk={coding ? null : selectedInk}
        prepareGrading={async () => {
          const current = apiRef.current
          const targetBoard = boardIdRef.current
          const targetEpoch = sceneEpoch.current
          if (!current) throw new Error('画布还没准备好')
          const chosen = current.getAppState().selectedElementIds
          const target = handwritingTarget(current.getSceneElements(), Object.keys(chosen).filter((id) => chosen[id]))
          if (!target) throw new Error('先在画布上选中自己手写的解答')
          // 截图和画布上下文只带要批改的笔迹：在卡片里时是整张卡片去掉没选中的手写，不在卡片里时是笔迹和压在底下的图片
          const snap = await snapshot(current, true, hiddenStateRef.current, true, new Set(target.contextIds))
          if (apiRef.current !== current || boardIdRef.current !== targetBoard || sceneEpoch.current !== targetEpoch) {
            throw new Error('画板已切换，请重新选择笔迹')
          }
          return {
            target,
            capture: { sceneJson: snap.sceneJson, pngBase64: snap.pngBase64, selectedIds: target.frameId ? [target.frameId] : target.ids }
          }
        }}
        placedImageIds={placedResultIds}
        onClearSelection={() => {
          const current = apiRef.current
          if (!current) return
          current.updateScene({ appState: { selectedElementIds: {} }, captureUpdate: CaptureUpdateAction.NEVER })
        }}
        insertImage={insertResultImage}
        capture={async () => {
          const current = apiRef.current
          if (!current) throw new Error('画布还没准备好')
          const snap = await snapshot(current, true, hiddenStateRef.current, true)
          return { sceneJson: snap.sceneJson, pngBase64: snap.pngBase64, selectedIds: snap.selectedIds }
        }}
        selectedImage={selectedImage}
        traceCapture={async () => {
          const current = apiRef.current
          const targetBoard = boardIdRef.current
          const imageId = selectedImageRef.current
          if (!current) throw new Error('画布还没准备好')
          if (!imageId) throw new Error('先在画布上选中一张图片')
          // 交给模型的是原图本身，不是缩在画布上的截图；坐标系用实际发出去的那张图的尺寸
          const source = await originalImage(current, imageId)
          if (apiRef.current !== current || boardIdRef.current !== targetBoard) throw new Error('画板已切换，请重新选择图片')
          const snap = await snapshot(current, false, hiddenStateRef.current, true, new Set([imageId]))
          return { imageId, width: source.width, height: source.height, capture: { sceneJson: snap.sceneJson, pngBase64: source.base64, selectedIds: [imageId] } }
        }}
      />
      </div>
      {api ? <StrokeWidthSlider api={api} /> : null}
      {creating ? (
        <BoardNameModal
          modeTitle="新建画板"
          submitLabel="创建"
          busyLabel="创建中…"
          defaultName={nextBoardName()}
          onSubmit={handleCreateBoard}
          onClose={() => setCreating(false)}
        />
      ) : null}
      {renaming ? (
        <BoardNameModal
          modeTitle="重命名画板"
          submitLabel="保存"
          busyLabel="保存中…"
          defaultName={boardInfo.title ?? boardInfo.board}
          onSubmit={handleRenameBoard}
          onClose={() => setRenaming(false)}
        />
      ) : null}
      {confirmDelete ? (
        <ConfirmModal
          title="删除画板"
          message={`确定要删除画板「${boardInfo.title ? `${boardInfo.title} (${boardInfo.board})` : boardInfo.board}」吗？文件会移到回收站，删错了可以从那里还原。`}
          confirmLabel="确认删除"
          busyLabel="删除中…"
          onConfirm={handleDeleteBoard}
          onClose={() => setConfirmDelete(false)}
        />
      ) : null}
      <input
        ref={pdfInputRef}
        type="file"
        accept="application/pdf,.pdf"
        style={{ display: 'none' }}
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) startPdfImport(file)
        }}
      />
      {pdfImport ? (
        <Suspense fallback={<div className="fd-modal-backdrop"><div className="fd-modal">正在载入 PDF 工具…</div></div>}>
          <PdfImportDialog file={pdfImport.file} onImport={handleImportPdf} onClose={() => setPdfImport(null)} />
        </Suspense>
      ) : null}
    </>
  )
}
