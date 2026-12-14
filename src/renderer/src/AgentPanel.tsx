import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { AgentMarkdown } from './AgentMarkdown'
import { AcpAgentMark, EmptySketch, FuxiMark, PanelIcon, ResultImage, ReviewBox, RoundChangesView, TelemetryBar, Thinking } from './components/AgentPanelParts'
import { ProblemQueueBanner } from './components/ProblemQueueBanner'
import { useProblemQueue, type ProblemQueueHost } from './useProblemQueue'
import { planDisplay } from './planView'
import {
  applyAgentDelta,
  BoundedImageCache,
  clampReplyFont,
  formatAcpPath,
  formatRunUsage,
  fuxiDraftFromState,
  parseTokenLimits,
  quietNotice,
  readableIpcError,
  replyParts,
  REPLY_FONT_DEFAULT,
  REPLY_FONT_MAX,
  REPLY_FONT_MIN,
  runActivitySignature,
  shouldAutoConnect,
  urlOrigin
} from './agentPanelHelpers'
import { explainProblemDisplay, explainProblemGoal, explainStepDisplay, explainStepGoal } from '../../shared/mathFollowUp'
import { gradeStepsDisplay, gradeStepsGoal, type HandwritingTarget } from '../../shared/handwriting'
import { AGENT_WIDTH_DEFAULT, AGENT_WIDTH_MAX, AGENT_WIDTH_MIN, clampAgentWidth } from './canvas/minimapGeometry'
import { shouldAutoPlaceResultImage } from '../../shared/lineage'
import {
  ACP_PRESETS,
  acpAllowOnceOption,
  acpPlanTarget,
  acpPresetSpec,
  activeAgentSeat,
  DEFAULT_ACP_CONFIG,
  pickCompareImage,
  toolDisplayName,
  traceImageGoal,
  type AcpBackendConfig,
  type AcpConfigOption,
  type AcpPresetId,
  type AgentCapture,
  type AgentEngine,
  type AgentResultImage,
  type AgentRun,
  type AgentRunUsage,
  type AgentState,
  type AgentTelemetry,
  type ImageRegionAnnotation,
  type ProviderDraft
} from '../../shared/agent'
import { BASE_URL_PLACEHOLDER, DEFAULT_PRESET, PROVIDER_PRESETS, type PresetId } from '../../shared/providerPresets'

const LABEL: Record<AgentRun['status'], string> = {
  running: '进行中', planned: '等你确认计划', completed: '已完成', unverified: '结果待核验',
  cancelled: '已停止', failed: '未完成', interrupted: '已中断',
  needs_review: '等你看一眼', rejected: '没改对'
}
/** 内核或 ACP 按规则自动放行（没有弹窗确认）的种类 */
const AUTO_APPROVED: Record<string, string> = {
  readonly_shell: '只读命令',
  task_preview: '本轮服务预览',
  task_job_cancel: '关闭本轮服务',
  task_rule: '本任务内已允许',
  yolo: 'YOLO'
}
const ACP_OPTION_LABELS: Record<string, string> = {
  thought_level: '思考深度',
  effort: '思考深度',
  reasoning_effort: '推理深度',
  mode: '协作模式',
  fast: '极速模式',
  'fast-mode': '极速模式',
  collaboration_mode: '协同方式',
  agent: '子代理'
}
const ACP_VALUE_LABELS: Record<string, string> = {
  none: '无',
  minimal: '极简',
  low: '轻度',
  medium: '均衡',
  high: '深度',
  xhigh: '极深',
  max: '最大',
  ultra: '极限',
  default: '默认',
  auto: '自动判断',
  'accept-edits': '自动改文件',
  acceptEdits: '自动改文件',
  bypassPermissions: '免确认',
  'read-only': '只读',
  'workspace-write': '可写工作区',
  agent: '代理',
  'agent-full-access': '完全权限',
  build: '构建',
  plan: '先规划',
  on: '开启',
  off: '关闭'
}
const STARTERS = [
  '读一下当前画板内容，帮我梳理一下重点',
  '把画布上选中的区域整理成更清晰的图示',
  '接着当前画板上的笔记往下讲，并在画布上补充图解'
]
const EMPTY: AgentState = {
  connection: 'offline', error: null, busy: false, setupNeeded: true, vision: false,
  provider: '', model: '', choices: [], engine: 'fuxi', seat: 'Fuxi',
  acpConfig: DEFAULT_ACP_CONFIG,
  workspace: '', activeItemId: null, items: [], approvalMode: 'auto-safe'
}

export function AgentPanel({
  open,
  board,
  newDraftKey,
  onClose,
  capture,
  insertImage,
  placedImageIds,
  selectedImage,
  selectedCount = 0,
  selectedFormulas = 0,
  selectedProblem = null,
  prepareProblem,
  problemQueue,
  selectedInk = null,
  prepareGrading,
  onClearSelection,
  traceCapture
}: {
  open: boolean
  board: string
  newDraftKey: string
  onClose(): void
  capture(): Promise<AgentCapture>
  insertImage(image: AgentResultImage, dataURL: string, opts?: { auto?: boolean; annotations?: readonly ImageRegionAnnotation[]; seat?: string }): Promise<void>
  /** 当前画布上已放置的结果图 ID 集合（用于自动上墙去重与按钮状态同步） */
  placedImageIds?: ReadonlySet<string>
  /** 画布上正好选中一张图片时是它的 id */
  selectedImage: string | null
  /** 当前选中的画布元素数量（用于提示本次发送范围是选区还是整张画板） */
  selectedCount?: number
  /** 选区里有几张公式图片（add_math / add_derivation 画的），用于「追问这一步」 */
  selectedFormulas?: number
  /** 选中的是一张题图或放着题图的卡片时给出它（title 是卡片标题，题图还没进卡片时为 null），用于「讲这道题」 */
  selectedProblem?: { title: string | null } | null
  /** 「讲这道题」：给 targetFrameId 时直接用该卡片（忽略当前选区）；否则按选区，必要时把题图包进卡片并选中卡片 */
  prepareProblem?(targetFrameId?: string): Promise<{ frameRef: string; title: string; focus: { id: string; x: number; y: number } | null; capture: AgentCapture }>
  /** 题册目录连讲队列的宿主桥接（读写场景、跳转卡片、同步进度） */
  problemQueue?: ProblemQueueHost
  /** 选区里有用户自己手写的笔迹时给出笔数和所在卡片标题，用于「批改这几步」 */
  selectedInk?: { strokes: number; title: string | null } | null
  /** 「批改这几步」：取出笔迹的分行坐标、所在卡片和画布上下文（在卡片里时截整张卡片） */
  prepareGrading?(): Promise<{ target: HandwritingTarget; capture: AgentCapture }>
  onClearSelection?: () => void
  /** 取出选中图片的原图（必要时缩小），连同它的像素尺寸 */
  traceCapture(): Promise<{ imageId: string; width: number; height: number; capture: AgentCapture }>
}) {
  const [state, setState] = useState<AgentState>(EMPTY)
  const [drafts, setDrafts] = useState<Map<string, string>>(() => new Map())
  // 默认直接执行；需要先看计划时再勾上「先拟计划」
  const [planFirst, setPlanFirst] = useState(false)
  const [autoLineage, setAutoLineage] = useState<boolean>(() => {
    try { return window.localStorage.getItem('fd:auto-lineage') !== '0' } catch { return true }
  })
  const [continuation, setContinuation] = useState<'resume' | 'new'>('resume')
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [settings, setSettings] = useState(false)
  const [preset, setPreset] = useState<PresetId>(DEFAULT_PRESET)
  const [provider, setProvider] = useState<ProviderDraft>(PROVIDER_PRESETS[DEFAULT_PRESET].draft)
  const [limitsText, setLimitsText] = useState<{ contextWindow: string; maxTokens: string }>(() => ({
    contextWindow: String(PROVIDER_PRESETS[DEFAULT_PRESET].draft.context_window),
    maxTokens: String(PROVIDER_PRESETS[DEFAULT_PRESET].draft.max_tokens)
  }))
  const [acpDraft, setAcpDraft] = useState<{ preset: AcpPresetId; command: string; argsText: string; seat: string; label: string }>({
    preset: DEFAULT_ACP_CONFIG.preset ?? 'antigravity',
    command: DEFAULT_ACP_CONFIG.command,
    argsText: DEFAULT_ACP_CONFIG.args.join('\n'),
    seat: DEFAULT_ACP_CONFIG.seat,
    label: DEFAULT_ACP_CONFIG.label ?? 'Antigravity'
  })
  // 设置面板里「拉取模型列表」的结果：只用于把服务商返回的 ID 填进模型输入框
  const [modelList, setModelList] = useState<string[]>([])
  const [modelsBusy, setModelsBusy] = useState(false)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [previewSrc, setPreviewSrc] = useState<{ src: string; alt: string } | null>(null)
  const lightboxRef = useRef<HTMLDivElement>(null)
  const lightboxPrevFocusRef = useRef<HTMLElement | null>(null)
  const resultImageCacheRef = useRef(new BoundedImageCache())
  const [confirmYolo, setConfirmYolo] = useState(false)
  const [storageNoteOpen, setStorageNoteOpen] = useState(false)
  const yolo = state.approvalMode === 'full-access'
  const engine: AgentEngine = state.engine === 'acp' ? 'acp' : 'fuxi'
  const isAcp = engine === 'acp'
  const acpPreset: AcpPresetId = state.acpConfig?.preset ?? state.acp?.preset ?? 'antigravity'
  const acpPresetInfo = acpPresetSpec(acpPreset)
  const seatName = activeAgentSeat(state)
  const acpBrand = state.acpConfig?.label?.trim() || acpPresetInfo?.label || 'Antigravity'
  const rawQuickOptions: AcpConfigOption[] = (state.acp?.configOptions ?? []).filter(
    opt => opt.id !== 'model' && opt.category !== 'model' && opt.options.length > 0
  )
  const hasModeOption = rawQuickOptions.some(opt => opt.id === 'mode' || opt.category === 'mode')
  const acpQuickOptions: AcpConfigOption[] = !hasModeOption && state.acp?.modes?.length
    ? [
        ...rawQuickOptions,
        {
          id: 'mode',
          name: '协作模式',
          category: 'mode',
          currentValue: state.acp.currentModeId || state.acp.modes[0].id,
          options: state.acp.modes.map(m => ({ value: m.id, name: m.name, ...(m.description ? { description: m.description } : {}) }))
        }
      ]
    : rawQuickOptions
  // ACP 代理声明了规划模式（session modes 或 configOptions 里的 mode=plan）才能先拟计划
  const planSupported = !isAcp || Boolean(acpPlanTarget(state.acp))
  const resumeFailure = isAcp ? state.acpResume : undefined
  // 只读查看的历史任务（两种引擎通用）和没恢复的 ACP 会话一样：记录照常显示，不能接着发
  const readOnlyTask = state.readOnlyTask
  const taskLocked = Boolean(resumeFailure || readOnlyTask)
  const currentChoice = state.choices.find(c => c.provider === state.provider && c.model === state.model)
  const currentModelLabel = currentChoice?.label || state.model || (
    readOnlyTask ? '只读查看'
      : resumeFailure ? '会话未恢复'
      : isAcp ? (state.connection === 'ready' ? '代理默认模型' : '等待连接')
        : '尚未配置模型'
  )
  // 上面那块设置（模型、工作目录、任务）可以收起成一行，给对话留出空间；收起状态记在本机
  const [contextCollapsed, setContextCollapsed] = useState<boolean>(() => {
    try { return window.localStorage.getItem('fd:agent-context-collapsed') === '1' } catch { return false }
  })
  function toggleContext(collapse: boolean) {
    setContextCollapsed(collapse)
    try { window.localStorage.setItem('fd:agent-context-collapsed', collapse ? '1' : '0') } catch {}
  }
  const workspacePath = state.workspace.replace(/\\/g, '/')
  const workspaceLabel = !state.workspace || workspacePath.includes('/agent/workspaces/') ? '应用专用目录' : workspacePath.split('/').slice(-2).join('/')
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [following, setFollowing] = useState(true)
  const lastScrollTopRef = useRef(0)
  const programmaticScrollTopRef = useRef<number | null>(null)
  const pointerDownRef = useRef(false)
  const initialSeeded = useRef(false)

  function updateFollow(next: boolean) {
    follow.current = next
    setFollowing(prev => (prev === next ? prev : next))
  }

  function scrollToBottom() {
    const el = scroll.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    const targetTop = el.scrollTop
    programmaticScrollTopRef.current = targetTop
    lastScrollTopRef.current = targetTop
  }
  const trackedItemRef = useRef<string | null>(null)
  const autoHandledIds = useRef<Set<string>>(new Set())
  const insertImageRef = useRef(insertImage)
  insertImageRef.current = insertImage
  const boardRef = useRef(board)
  boardRef.current = board
  const stateRef = useRef(state)
  stateRef.current = state
  const api = window.flyingdraws.agent
  const active = state.items.find(item => item.id === state.activeItemId && !item.archived && (item.board === board || state.busy))
  const draftKey = active?.board === board ? active.id : `new:${newDraftKey}`
  const goal = drafts.get(draftKey) ?? ''
  const setGoal = (text: string) => setDrafts(previous => {
    const next = new Map(previous)
    if (text) next.set(draftKey, text)
    else next.delete(draftKey)
    return next
  })
  const last = active?.runs.at(-1)
  const items = state.items.filter(item =>
    item.board === board && !item.archived && (item.engine ?? 'fuxi') === engine && (!isAcp || (item.acpPreset ?? 'antigravity') === acpPreset)
  )
  const disabled = working || state.busy || state.connection !== 'ready'
  // 正在跑的是这块画板的任务：输入框照常能打字，发出去就打断它
  const canInterject = state.busy && state.connection === 'ready' && active?.board === board
  const approvals = last?.approvals.filter(a => !a.answered) ?? []
  const currentApproval = approvals[0] ?? null
  // 代理在跑却很久没有任何输出时提醒一句（Antigravity 遇到 429 会静默重试很久）
  const activitySig = runActivitySignature(last)
  const [quietSince, setQuietSince] = useState(() => Date.now())
  const [clock, setClock] = useState(() => Date.now())
  useEffect(() => { setQuietSince(Date.now()); setClock(Date.now()) }, [activitySig, state.busy])
  useEffect(() => {
    if (!state.busy) return
    const timer = window.setInterval(() => setClock(Date.now()), 5000)
    return () => window.clearInterval(timer)
  }, [state.busy])
  const quietText = state.busy && last?.status === 'running'
    ? quietNotice(Math.floor((clock - quietSince) / 1000), {
        waitingForUser: approvals.length > 0,
        toolRunning: Boolean(last?.tools.some(tool => tool.status === 'running')),
        antigravity: isAcp && acpPreset === 'antigravity',
        brand: isAcp ? acpBrand : seatName
      })
    : null
  const canResume = !isAcp && Boolean(last?.taskId && last.mode !== 'plan' && ['interrupted', 'cancelled', 'failed'].includes(last.status))
  const queue = useProblemQueue({
    board,
    state,
    taskLocked,
    antigravity: isAcp && acpPreset === 'antigravity',
    prepareProblem,
    host: problemQueue,
    onSubmitted: () => { updateFollow(true); scrollToBottom() }
  })
  const resumePrevious = canResume && continuation === 'resume'
  const alertError = error || (state.error && state.error !== last?.error ? state.error : null)
  const telemetry: AgentTelemetry | null = state.telemetry
    ? state.telemetry
    : last?.usage
      ? {
          contextTokens: last.usage.contextTokens ?? 0,
          contextLimit: last.usage.contextLimit ?? 0,
          cacheHitRate: last.usage.cacheHitRate ?? null,
          cacheObservations: last.usage.cacheObservations ?? 0,
          requestsUsed: last.usage.requestsUsed,
          spentTokens: last.usage.spentTokens,
          estimatedCost: last.usage.estimatedCost
        }
      : null

  useEffect(() => {
    let live = true
    let receivedPush = false
    const seedAndApply = (value: AgentState) => {
      if (!initialSeeded.current) {
        initialSeeded.current = true
        trackedItemRef.current = value.activeItemId
        if (!value.busy) {
          for (const item of value.items) {
            for (const r of item.runs) {
              for (const img of r.images ?? []) autoHandledIds.current.add(img.id)
            }
          }
        }
      }
      setState(value)
    }
    void api
      .state()
      .then(value => {
        if (!live || receivedPush) return
        seedAndApply(value)
      })
      .catch(err => {
        if (live) setError(readableIpcError(err))
      })
    const off = api.onState(value => {
      if (!live) return
      receivedPush = true
      seedAndApply(value)
    })
    const offDelta = api.onDelta(delta => {
      if (!live) return
      setState(prev => applyAgentDelta(prev, delta, boardRef.current))
    })
    return () => { live = false; off(); offDelta() }
  }, [])
  useEffect(() => {
    if (!initialSeeded.current) return
    const currentBoardItem = state.items.find(
      item => item.id === state.activeItemId && !item.archived && item.board === board
    )
    if (!currentBoardItem) return
    if (trackedItemRef.current !== currentBoardItem.id) {
      trackedItemRef.current = currentBoardItem.id
      const lastRun = currentBoardItem.runs.at(-1)
      const isHistorical =
        !state.busy &&
        currentBoardItem.runs.every(r => r.status !== 'running') &&
        Boolean(lastRun?.endedAt && Date.now() - Date.parse(lastRun.endedAt) > 5_000)
      if (isHistorical) {
        for (const r of currentBoardItem.runs) {
          for (const img of r.images ?? []) autoHandledIds.current.add(img.id)
        }
        return
      }
    }
    // 每轮只自动上墙一张：本轮结束后挑出的「改后」对照图（没有就取最后一张页面截图）。
    // 其余截图留在侧栏，需要时手动「放到画布」，免得源图上扇出一堆箭头。
    for (const r of currentBoardItem.runs) {
      if (r.status === 'running') continue
      const pending = (r.images ?? []).filter(img => !autoHandledIds.current.has(img.id))
      if (!pending.length) continue
      for (const img of pending) autoHandledIds.current.add(img.id)
      if (!autoLineage) continue
      const target = (r.compareImageId && r.images?.find(img => img.id === r.compareImageId)) || pickCompareImage(r, state.toolLabels)
      if (!target || !pending.includes(target) || !shouldAutoPlaceResultImage(target, state.toolLabels)) continue
      if (placedImageIds?.has(target.id)) continue
      void api
        .image(target.id)
        .then(dataURL => {
          if (boardRef.current === board) return insertImageRef.current(target, dataURL, { auto: true, annotations: r.annotations, seat: seatName })
        })
        .catch(() => undefined)
    }
  }, [state, board, autoLineage, placedImageIds])
  useEffect(() => {
    setError(null)
    updateFollow(true)
  }, [open, board, active?.id])
  useEffect(() => {
    if (!open) resultImageCacheRef.current.clear()
  }, [open])
  useEffect(() => {
    if (!shouldAutoConnect(stateRef.current, open)) return
    void api.connect(board).catch(err => setError(readableIpcError(err)))
  }, [open, board])
  const lightboxOpen = Boolean(previewSrc)
  useEffect(() => {
    if (!lightboxOpen) return
    lightboxPrevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    lightboxRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setPreviewSrc(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      const prev = lightboxPrevFocusRef.current
      lightboxPrevFocusRef.current = null
      if (prev && prev.isConnected) prev.focus()
    }
  }, [lightboxOpen])
  useEffect(() => { setContinuation(last?.status === 'failed' ? 'new' : 'resume') }, [last?.id, last?.status])
  useEffect(() => {
    const clearPointer = () => { pointerDownRef.current = false }
    window.addEventListener('pointerup', clearPointer)
    window.addEventListener('pointercancel', clearPointer)
    window.addEventListener('blur', clearPointer)
    return () => {
      window.removeEventListener('pointerup', clearPointer)
      window.removeEventListener('pointercancel', clearPointer)
      window.removeEventListener('blur', clearPointer)
    }
  }, [])
  useEffect(() => {
    const cfg = state.acpConfig
    if (!cfg) return
    setAcpDraft({
      preset: cfg.preset ?? 'antigravity',
      command: cfg.command ?? '',
      argsText: (cfg.args ?? []).join('\n'),
      seat: cfg.seat || DEFAULT_ACP_CONFIG.seat,
      label: cfg.label || acpPresetSpec(cfg.preset)?.label || 'Antigravity'
    })
  }, [state.acpConfig?.preset, state.acpConfig?.command, state.acpConfig?.seat, state.acpConfig?.label, state.acpConfig?.args?.join('\n')])
  useEffect(() => {
    // 空白页不跟随到底，否则面板矮时一打开就看不到开头
    if (open && active?.runs.length && follow.current && !pointerDownRef.current) scrollToBottom()
  }, [state, open])

  function draftForAcpPreset(presetId: AcpPresetId) {
    const saved = presetId === state.acpConfig?.preset
      ? state.acpConfig
      : state.acpProfiles?.[presetId]
    const spec = acpPresetSpec(presetId)
    if (saved) {
      return {
        preset: presetId,
        command: saved.command ?? '',
        argsText: (saved.args ?? []).join('\n'),
        seat: saved.seat || spec?.defaultSeat || 'ACP',
        label: saved.label || spec?.label || '自定义 ACP'
      }
    }
    return {
      preset: presetId,
      command: '',
      argsText: spec ? spec.defaultArgs.join('\n') : '',
      seat: spec?.defaultSeat ?? 'ACP',
      label: spec?.label ?? '自定义 ACP'
    }
  }
  function openSettingsPanel(next: boolean) {
    if (next) {
      setError(null)
      if (isAcp) {
        setAcpDraft(draftForAcpPreset(acpPreset))
      } else {
        const prefilled = fuxiDraftFromState(state)
        setPreset(prefilled.preset)
        setProvider(prefilled.draft)
        setLimitsText({
          contextWindow: String(prefilled.draft.context_window),
          maxTokens: String(prefilled.draft.max_tokens)
        })
        setModelList([])
        setModelsError(null)
      }
    }
    setSettings(next)
  }

  async function act(action: () => Promise<unknown>): Promise<boolean> {
    setWorking(true)
    setError(null)
    try { await action(); return true }
    catch (error) { setError(readableIpcError(error)); return false }
    finally { setWorking(false) }
  }
  /** 发送输入框里的话：先清空，没发成再放回来。等待期间用户接着打的字不受影响。 */
  async function sendDraft(action: () => Promise<unknown>): Promise<void> {
    const key = draftKey
    const text = goal
    setGoal('')
    if (await act(action)) { updateFollow(true); scrollToBottom(); return }
    if (text) setDrafts(previous => previous.get(key) ? previous : new Map(previous).set(key, text))
  }
  async function fetchModels() {
    if (!provider.base_url.trim() || !provider.credential.trim()) {
      setModelsError('先填服务地址和 API Key，再拉取模型列表')
      return
    }
    setModelsBusy(true)
    setModelsError(null)
    try {
      const list = await api.models({
        protocol: provider.protocol,
        base_url: provider.base_url.trim(),
        credential: provider.credential.trim()
      })
      setModelList(list)
      setModelsError(list.length ? null : '服务商没有返回任何模型，模型 ID 需要手填')
    } catch (error) {
      setModelList([])
      setModelsError(readableIpcError(error, '拉取失败'))
    } finally {
      setModelsBusy(false)
    }
  }

  async function newTask() {
    if (await act(() => api.newTask(board)) && !active) setGoal('')
  }
  async function send() {
    if (!goal.trim() || disabled || taskLocked) return
    const text = goal
    await sendDraft(async () => {
      const context = await capture()
      await api.submit({ board, goal: text, capture: context, mode: planFirst && planSupported ? 'plan' : 'direct', resume: resumePrevious })
    })
  }
  // 任务进行中插一句话：打断正在做的事，按新要求继续
  async function interject() {
    if (!goal.trim() || working || !canInterject) return
    const text = goal
    await sendDraft(async () => api.interject({ board, goal: text, capture: await capture() }))
  }
  // 把选中的图片照原样转成可编辑的方框、文字和线条：结果以提议的形式画在原图旁边，确认后才落到画布上
  async function traceSelected() {
    if (!selectedImage || disabled || !state.vision || taskLocked) return
    const success = await act(async () => {
      const { imageId, width, height, capture: context } = await traceCapture()
      await api.submit({
        board, goal: traceImageGoal(imageId, width, height), display: '把选中的图片转成可编辑图',
        capture: context, mode: 'direct', resume: false
      })
    })
    if (success) { updateFollow(true); scrollToBottom() }
  }
  // 讲题时选中一张题图或题目卡片：代理在卡片里、题图下方一步步写解答。输入框里有字就当成补充要求
  async function explainSelectedProblem() {
    if (!selectedProblem || !prepareProblem || disabled || !state.vision || taskLocked) return
    const note = goal
    await sendDraft(async () => {
      const { frameRef, title, focus, capture: context } = await prepareProblem()
      await api.submit({
        board, goal: explainProblemGoal({ frameRef, title, note, focus }), display: explainProblemDisplay(note),
        capture: context, mode: 'direct', resume: false
      })
    })
  }
  // 讲题时选中一条或几条公式追问：代理在旁边用提议补出中间过程。输入框里有字就当成追问的问题
  async function explainSelectedSteps() {
    if (selectedFormulas < 1 || disabled || taskLocked) return
    const question = goal
    await sendDraft(async () => {
      const context = await capture()
      await api.submit({
        board, goal: explainStepGoal(question, selectedFormulas), display: explainStepDisplay(question, selectedFormulas),
        capture: context, mode: 'direct', resume: false
      })
    })
  }
  // 选中自己手写的解答：代理逐步判断对错，在右侧一列标 ✓ / ✗，第一处错误在下方给出正确写法。输入框里有字就当成补充说明
  async function gradeSelectedInk() {
    if (!selectedInk || !prepareGrading || disabled || !state.vision || taskLocked) return
    const note = goal
    await sendDraft(async () => {
      const { target, capture: context } = await prepareGrading()
      await api.submit({
        board,
        goal: gradeStepsGoal(target, note),
        display: gradeStepsDisplay(note),
        capture: context, mode: 'direct', resume: false
      })
    })
  }
  async function execute() {
    if (disabled || taskLocked) return
    const text = goal.trim()
    await sendDraft(() => api.execute(text))
  }
  async function saveModel() {
    const parsed = parseTokenLimits(limitsText.contextWindow, limitsText.maxTokens)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    const nextDraft: ProviderDraft = {
      ...provider,
      context_window: parsed.context_window,
      max_tokens: parsed.max_tokens
    }
    if (await act(() => api.configure(nextDraft))) {
      setProvider(value => ({
        ...value,
        context_window: parsed.context_window,
        max_tokens: parsed.max_tokens,
        credential: ''
      }))
      setSettings(false)
    }
  }
  async function switchEngine(next: AgentEngine) {
    if (next === engine || state.busy || working) return
    setSettings(false)
    await act(() => api.setEngine(next, board))
  }
  async function switchAcpPreset(nextPreset: AcpPresetId) {
    if (state.busy || working) return
    if (isAcp && nextPreset === acpPreset && state.connection === 'ready') return
    setSettings(false)
    if (!isAcp) {
      await act(() => api.setEngine('acp', board, { preset: nextPreset }))
    } else {
      await act(() => api.setAcpConfig({ preset: nextPreset }, board))
    }
  }
  async function saveAcpSettings() {
    // 每行一个参数：含空格的路径占一行，保存成数组里的一项
    const args = acpDraft.argsText.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const spec = acpPresetSpec(acpDraft.preset)
    const payload: Partial<AcpBackendConfig> = {
      preset: acpDraft.preset,
      command: acpDraft.command.trim(),
      args,
      seat: acpDraft.seat.trim() || spec?.defaultSeat || DEFAULT_ACP_CONFIG.seat,
      label: acpDraft.label.trim() || spec?.label || '自定义 ACP'
    }
    if (await act(() => api.setAcpConfig(payload, board))) {
      setSettings(false)
    }
  }

  const [panelWidth, setPanelWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('fd:agent-width'))
      return saved > 0 ? clampAgentWidth(saved, window.innerWidth) : AGENT_WIDTH_DEFAULT
    } catch { return AGENT_WIDTH_DEFAULT }
  })
  const [resizing, setResizing] = useState(false)
  const resizeDragRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const panelWidthRef = useRef(panelWidth)
  panelWidthRef.current = panelWidth

  useEffect(() => {
    const onWinResize = () => setPanelWidth(w => clampAgentWidth(w, window.innerWidth))
    window.addEventListener('resize', onWinResize)
    return () => window.removeEventListener('resize', onWinResize)
  }, [])
  useEffect(() => {
    document.body.classList.toggle('fd-resizing', resizing)
    return () => document.body.classList.remove('fd-resizing')
  }, [resizing])

  const persistPanelWidth = (next: number | ((prev: number) => number)) => {
    setPanelWidth(prev => {
      const target = typeof next === 'function' ? next(prev) : next
      const clamped = clampAgentWidth(target, window.innerWidth)
      try { window.localStorage.setItem('fd:agent-width', String(clamped)) } catch {}
      return clamped
    })
  }

  const [replyFont, setReplyFont] = useState<number>(() => {
    try { return clampReplyFont(window.localStorage.getItem('fd:agent-font-size')) } catch { return REPLY_FONT_DEFAULT }
  })
  const persistReplyFont = (next: number) => {
    const size = clampReplyFont(next)
    setReplyFont(size)
    try { window.localStorage.setItem('fd:agent-font-size', String(size)) } catch {}
  }

  const composerRef = useRef<HTMLTextAreaElement>(null)

  return (
    <aside
      className={`fd-agent${isAcp ? ' fd-agent-acp' : ''}${resizing ? ' fd-agent-resizing' : ''}`}
      data-engine={engine}
      data-acp-preset={isAcp ? acpPreset : undefined}
      style={{ width: `${panelWidth}px`, flexBasis: `${panelWidth}px`, '--fd-reply-size': `${replyFont}px` } as CSSProperties}
      hidden={!open}
      aria-label="内置 Agent"
    >
      <div
        className="fd-agent-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整 Agent 侧栏宽度"
        aria-valuemin={AGENT_WIDTH_MIN}
        aria-valuemax={AGENT_WIDTH_MAX}
        aria-valuenow={panelWidth}
        tabIndex={0}
        title="左右拖动调整宽度 · 双击恢复默认"
        onDoubleClick={() => persistPanelWidth(AGENT_WIDTH_DEFAULT)}
        onKeyDown={e => {
          if (e.key === 'ArrowLeft') { e.preventDefault(); persistPanelWidth(w => w + 24) }
          else if (e.key === 'ArrowRight') { e.preventDefault(); persistPanelWidth(w => w - 24) }
          else if (e.key === 'Home' || e.key === 'Enter') { e.preventDefault(); persistPanelWidth(AGENT_WIDTH_DEFAULT) }
        }}
        onPointerDown={e => {
          if (e.button !== 0) return
          e.preventDefault()
          e.currentTarget.setPointerCapture(e.pointerId)
          resizeDragRef.current = { startX: e.clientX, startWidth: panelWidthRef.current }
          setResizing(true)
        }}
        onPointerMove={e => {
          const drag = resizeDragRef.current
          if (!drag) return
          e.preventDefault()
          const next = clampAgentWidth(drag.startWidth + (drag.startX - e.clientX), window.innerWidth)
          setPanelWidth(next)
        }}
        onPointerUp={e => {
          if (!resizeDragRef.current) return
          resizeDragRef.current = null
          setResizing(false)
          try { e.currentTarget.releasePointerCapture(e.pointerId) } catch {}
          persistPanelWidth(panelWidthRef.current)
        }}
        onPointerCancel={() => {
          if (!resizeDragRef.current) return
          resizeDragRef.current = null
          setResizing(false)
        }}
      />
      <header className="fd-agent-heading">
        <span className="fd-agent-avatar" aria-hidden="true">{isAcp ? <AcpAgentMark preset={acpPreset} /> : <FuxiMark />}</span>
        <div className="fd-agent-title-group">
          <div className="fd-agent-title-row">
            <h2 title={isAcp && state.acp?.version ? `${acpBrand} v${state.acp.version}` : undefined}>{isAcp ? acpBrand : 'Fuxi 内置 Agent'}</h2>
            {isAcp && state.acp?.tier ? <span className="fd-acp-badge">{state.acp.tier}</span> : null}
          </div>
          <div className="fd-agent-status">
            <span className={`fd-agent-dot fd-agent-dot-${state.busy ? 'working' : state.connection}`} />
            <span role="status">
              {state.busy
                ? (approvals.length ? '等你确认操作' : isAcp ? '正在思考与执行' : '正在工作')
                : state.connection === 'starting'
                  ? (isAcp ? '正在连接 ACP…' : '连接内核中…')
                  : state.connection === 'ready'
                    ? (state.setupNeeded ? '请设置模型' : '准备好了')
                    : (isAcp ? 'ACP 未连接' : '内核未连接')}
            </span>
            <span className="fd-agent-seat" title="在画布上落笔和提议时使用的席位名">@{seatName}</span>
          </div>
        </div>
        <div className="fd-engine-switch" role="tablist" aria-label="切换 Agent 引擎">
          <button
            type="button"
            role="tab"
            aria-selected={!isAcp}
            className={!isAcp ? 'fd-engine-tab fd-engine-tab-active' : 'fd-engine-tab'}
            disabled={state.busy || working}
            onClick={() => void switchEngine('fuxi')}
            title="使用内置 Fuxi 内核与自定义 API 模型"
          >
            <FuxiMark />
            <span>Fuxi</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isAcp}
            className={isAcp ? 'fd-engine-tab fd-engine-tab-active fd-engine-tab-acp' : 'fd-engine-tab'}
            disabled={state.busy || working}
            onClick={() => void switchEngine('acp')}
            title="通过标准 ACP 协议连接本地 Antigravity / Claude / Codex / OpenCode"
          >
            <AcpAgentMark preset={acpPreset} />
            <span>ACP</span>
          </button>
        </div>
        <button className="fd-agent-icon" onClick={onClose} title="收起 Agent" aria-label="收起 Agent"><PanelIcon name="close" /></button>
      </header>
      {isAcp ? (
        <div className="fd-acp-roster" role="tablist" aria-label="切换 ACP Agent">
          {ACP_PRESETS.map(spec => {
            const activePreset = acpPreset === spec.id
            const detected = Boolean(state.acp?.detectedPresets?.[spec.id])
            return (
              <button
                key={spec.id}
                type="button"
                role="tab"
                aria-selected={activePreset}
                className={`fd-acp-roster-btn${activePreset ? ' fd-acp-roster-btn-active' : ''}`}
                data-preset={spec.id}
                disabled={state.busy || working}
                title={detected ? `${spec.label}（已检测到本机 CLI，点击切换）` : `${spec.label}（未检测到：${spec.installHint}）`}
                onClick={() => void switchAcpPreset(spec.id)}
              >
                <span className={`fd-acp-roster-dot${detected ? ' fd-acp-roster-dot-ok' : ''}`} aria-hidden="true" />
                <span>{spec.shortLabel}</span>
              </button>
            )
          })}
        </div>
      ) : null}
      <div className="fd-agent-toolbar">
        <button className="fd-agent-new" onClick={() => { setSettings(false); void newTask() }} disabled={disabled} title="在当前画板开始一项新任务"><PanelIcon name="plus" />新任务</button>
        <span className="fd-agent-toolbar-gap" />
        <button
          className={yolo ? 'fd-agent-yolo fd-agent-yolo-on' : 'fd-agent-yolo'}
          aria-pressed={yolo}
          disabled={working}
          title={yolo ? 'YOLO 已开启：所有工具调用都不再确认，直接执行。点击关闭' : '开启 YOLO：所有工具调用都不再逐次确认'}
          onClick={() => { if (yolo) void act(() => api.setApprovalMode('auto-safe')); else setConfirmYolo(true) }}
        >YOLO{yolo ? ' · 开' : ''}</button>
        <button onClick={() => openSettingsPanel(!settings)} disabled={state.busy}>
          <PanelIcon name={settings ? 'back' : 'sliders'} />{settings ? '返回任务' : isAcp ? 'ACP 设置' : '模型设置'}
        </button>
        <div className="fd-agent-fontsize" role="group" aria-label="回复字号">
          <button type="button" className="fd-agent-fontsize-down" disabled={replyFont <= REPLY_FONT_MIN}
            onClick={() => persistReplyFont(replyFont - 1)} title="缩小回复字号" aria-label="缩小回复字号">A</button>
          <button type="button" className="fd-agent-fontsize-value" onClick={() => persistReplyFont(REPLY_FONT_DEFAULT)}
            title={`回复字号 ${replyFont}px · 点击恢复默认 ${REPLY_FONT_DEFAULT}px`} aria-label={`回复字号 ${replyFont}，点击恢复默认`}>{replyFont}</button>
          <button type="button" className="fd-agent-fontsize-up" disabled={replyFont >= REPLY_FONT_MAX}
            onClick={() => persistReplyFont(replyFont + 1)} title="放大回复字号" aria-label="放大回复字号">A</button>
        </div>
      </div>
      {confirmYolo ? <div className="fd-agent-approval fd-agent-yolo-confirm" role="alertdialog" aria-label="开启 YOLO">
        <strong><span>开启 YOLO 模式？</span></strong>
        <p className="fd-agent-small">开启后，Agent 的所有操作（运行命令、改文件、git push、删除、起服务、访问网页）都不再问你，直接在这台电脑上执行，不是沙箱。只在这次打开期间有效，退出应用后自动关闭。</p>
        <p className="fd-agent-small">建议先提交或备份未提交的改动。</p>
        <div><button disabled={working} onClick={() => setConfirmYolo(false)}>取消</button><button className="fd-agent-stop" disabled={working} onClick={() => void act(() => api.setApprovalMode('full-access')).then(ok => { if (ok) setConfirmYolo(false) })}>开启 YOLO</button></div>
      </div> : null}
      {state.recordsWarning ? <div className="fd-agent-alert fd-agent-small" role="status">{state.recordsWarning}</div> : null}
      <ProblemQueueBanner snapshot={queue.snapshot} onStop={queue.stop} onDismiss={queue.clearNotice} />
      {settings && isAcp ? (() => {
        const draftSpec = acpPresetSpec(acpDraft.preset)
        const draftDetected = acpDraft.preset === 'custom' ? null : (state.acp?.detectedPresets?.[acpDraft.preset] ?? null)
        return (
        <form className="fd-agent-settings fd-acp-settings" onSubmit={event => { event.preventDefault(); void saveAcpSettings() }}>
          <h3>连接本地 ACP Agent</h3>
          <p>通过标准 Agent Client Protocol 接入本地 CLI，自动挂载当前画布 MCP 工具。</p>
          <div className="fd-acp-preset-grid" role="group" aria-label="选择 ACP 预设">
            {ACP_PRESETS.map(spec => {
              const found = state.acp?.detectedPresets?.[spec.id]
              const selected = acpDraft.preset === spec.id
              return (
                <button
                  key={spec.id}
                  type="button"
                  className={`fd-acp-preset-card${selected ? ' fd-acp-preset-card-active' : ''}`}
                  data-preset={spec.id}
                  onClick={() => {
                    if (acpDraft.preset === spec.id) return
                    setAcpDraft(draftForAcpPreset(spec.id))
                  }}
                >
                  <span className="fd-acp-preset-head">
                    <AcpAgentMark preset={spec.id} />
                    <strong>{spec.label}</strong>
                  </span>
                  <span className={`fd-acp-preset-state${found ? ' fd-acp-preset-state-ok' : ''}`}>
                    {found ? '✓ 已检测' : '未安装'}
                  </span>
                </button>
              )
            })}
            <button
              type="button"
              className={`fd-acp-preset-card${acpDraft.preset === 'custom' ? ' fd-acp-preset-card-active' : ''}`}
              data-preset="custom"
              onClick={() => {
                if (acpDraft.preset === 'custom') return
                setAcpDraft(draftForAcpPreset('custom'))
              }}
            >
              <span className="fd-acp-preset-head">
                <AcpAgentMark preset="custom" />
                <strong>自定义 ACP</strong>
              </span>
              <span className="fd-acp-preset-state">手动命令</span>
            </button>
          </div>
          {acpDraft.preset !== 'custom' ? (
            <div className={`fd-acp-detect ${draftDetected ? 'fd-acp-detect-ok' : 'fd-acp-detect-miss'}`}>
              <span className="fd-acp-detect-dot" aria-hidden="true" />
              <div>
                <strong>{draftDetected ? `已检测到本地 ${draftSpec?.label}` : `未检测到本地 ${draftSpec?.label}`}</strong>
                <p className="fd-agent-small">
                  {draftDetected
                    ? formatAcpPath(draftDetected)
                    : `安装方式：${draftSpec?.installHint ?? '请先安装对应 ACP CLI'}`}
                </p>
              </div>
            </div>
          ) : null}
          <label>画布席位名
            <input
              required
              maxLength={40}
              placeholder={`例如 ${draftSpec?.defaultSeat ?? 'ACP'}`}
              value={acpDraft.seat}
              onChange={e => setAcpDraft({ ...acpDraft, seat: e.target.value })}
            />
          </label>
          <label>面板显示名称
            <input
              maxLength={48}
              placeholder={draftSpec?.label ?? '自定义 ACP'}
              value={acpDraft.label}
              onChange={e => setAcpDraft({ ...acpDraft, label: e.target.value })}
            />
          </label>
          <label>ACP 可执行命令（{acpDraft.preset === 'custom' ? '必填' : '留空自动检测'}）
            <input
              required={acpDraft.preset === 'custom'}
              spellCheck={false}
              placeholder={draftDetected ? `自动：${formatAcpPath(draftDetected)}` : '留空自动检测，或填完整路径'}
              value={acpDraft.command}
              onChange={e => setAcpDraft({ ...acpDraft, command: e.target.value })}
            />
          </label>
          <label>启动参数（每行一个，含空格的路径也只占一行；无参数可留空）
            <textarea
              className="fd-acp-args"
              spellCheck={false}
              rows={Math.min(6, Math.max(2, acpDraft.argsText.split('\n').length + 1))}
              placeholder={draftSpec?.defaultArgs.join('\n') || '（无默认参数）'}
              value={acpDraft.argsText}
              onChange={e => setAcpDraft({ ...acpDraft, argsText: e.target.value })}
            />
          </label>
          <p className="fd-agent-small">改了程序或参数后，第一次启动前会弹窗列出实际要运行的程序和每个参数，确认后才连接。</p>
          {draftSpec ? (
            <p className="fd-agent-small">直接复用本机 {draftSpec.label} 登录态与配置；若提示未登录，可在终端运行 <code>{draftSpec.loginHint}</code>。</p>
          ) : (
            <p className="fd-agent-small">支持任意实现标准 Agent Client Protocol（stdio JSON-RPC 2.0）的本地命令行代理。</p>
          )}
          <button className="fd-agent-primary" type="submit" disabled={working || state.busy}>
            {working ? '连接中…' : '保存并重新连接'}
          </button>
          {error || state.error ? <p className="fd-agent-error" role="alert">{error || state.error}</p> : null}
        </form>
        )
      })() : settings ? (
        <form className="fd-agent-settings" onSubmit={event => { event.preventDefault(); void saveModel() }}>
          <h3>连接你的模型</h3>
          <p>使用自己的服务地址和密钥，推理由内置 Fuxi 执行。</p>
          {!state.setupNeeded && state.provider ? (
            <p className="fd-agent-small">
              当前已连接「{state.provider}{state.model ? ` / ${state.model}` : ''}」；出于安全原因密钥不回显，如需修改或重新保存请填写 API Key。
            </p>
          ) : null}
          {state.connection !== 'ready' ? (
            <div style={{ marginBottom: 12 }}>
              <button type="button" disabled={state.connection === 'starting' || working} onClick={() => void act(() => api.connect(board))}>
                {state.connection === 'starting' ? '正在连接内核…' : '先重新连接内核'}
              </button>
            </div>
          ) : null}
          <label>服务商<select value={preset} onChange={e => {
            const id = e.target.value as PresetId
            setPreset(id)
            // 换服务商时清掉已填的密钥，免得把一家的密钥发给另一家的地址
            const nextDraft = { ...PROVIDER_PRESETS[id].draft }
            setProvider(nextDraft)
            setLimitsText({
              contextWindow: String(nextDraft.context_window),
              maxTokens: String(nextDraft.max_tokens)
            })
            setModelList([])
            setModelsError(null)
          }}>
            {(Object.keys(PROVIDER_PRESETS) as PresetId[]).map(id => <option key={id} value={id}>{PROVIDER_PRESETS[id].label}</option>)}
          </select></label>
          {PROVIDER_PRESETS[preset].hint ? <p className="fd-agent-small fd-agent-preset-hint">{PROVIDER_PRESETS[preset].hint}</p> : null}
          <label>接口协议<select value={provider.protocol} onChange={e => setProvider({ ...provider, protocol: e.target.value as ProviderDraft['protocol'] })}>
            <option value="openai-compatible">OpenAI 兼容</option><option value="anthropic-messages">Anthropic Messages</option><option value="gemini">Gemini</option>
          </select></label>
          <label>配置名称（英文）<input required value={provider.name} pattern="[A-Za-z0-9_-]+" maxLength={64} onChange={e => setProvider({ ...provider, name: e.target.value })} /></label>
          <label>服务地址<input required type="url" placeholder={BASE_URL_PLACEHOLDER[provider.protocol]} value={provider.base_url} onChange={e => {
            const base_url = e.target.value
            // 服务地址换了主机就清掉已填的密钥（并不再显示为预设），免得把一家的密钥发到另一家的地址
            if (urlOrigin(base_url) === urlOrigin(provider.base_url)) { setProvider({ ...provider, base_url }); return }
            setProvider({ ...provider, base_url, credential: '' })
            setPreset('custom')
            setModelList([])
            setModelsError(null)
          }} /></label>
          <label>API Key<input required type="password" autoComplete="off" spellCheck={false} placeholder={PROVIDER_PRESETS[preset].credentialPlaceholder ?? '密钥，或 env:变量名'} value={provider.credential} onChange={e => setProvider({ ...provider, credential: e.target.value })} /></label>
          <label>模型 ID<input required placeholder="服务商提供的模型 ID（可点下方拉取）" value={provider.model} onChange={e => setProvider({ ...provider, model: e.target.value })} /></label>
          <div className="fd-agent-models">
            <button type="button" disabled={modelsBusy} onClick={() => void fetchModels()}>{modelsBusy ? '拉取中…' : '拉取模型列表'}</button>
            {modelList.length ? <select aria-label="服务商返回的模型" value={modelList.includes(provider.model) ? provider.model : ''} onChange={e => {
              const id = e.target.value
              if (id) setProvider({ ...provider, model: id })
            }}>
              <option value="">选一个填进模型 ID（共 {modelList.length} 个）</option>
              {modelList.map(id => <option key={id} value={id}>{id}</option>)}
            </select> : null}
            {modelsError ? <p className="fd-agent-error" role="alert">{modelsError}</p> : null}
          </div>
          <label className="fd-agent-check"><input type="checkbox" checked={provider.vision} onChange={e => setProvider({ ...provider, vision: e.target.checked })} />该模型支持图片输入</label>
          <details><summary>上下文与输出上限</summary><div className="fd-agent-limits">
            <label>上下文 tokens<input type="number" min={4096} max={2000000} value={limitsText.contextWindow} onChange={e => setLimitsText(v => ({ ...v, contextWindow: e.target.value }))} /></label>
            <label>单次输出 tokens<input type="number" min={1} max={/^\d+$/.test(limitsText.contextWindow.trim()) && Number(limitsText.contextWindow.trim()) >= 1 ? Number(limitsText.contextWindow.trim()) : 2000000} value={limitsText.maxTokens} onChange={e => setLimitsText(v => ({ ...v, maxTokens: e.target.value }))} /></label>
          </div></details>
          <p className="fd-agent-small">密钥保存在本机的应用配置里。保存配置不会发送任务。</p>
          <button className="fd-agent-primary" type="submit" disabled={disabled}>{working ? '保存中…' : '保存并使用'}</button>
          {error || state.error ? <p className="fd-agent-error" role="alert">{error || state.error}</p> : null}
        </form>
      ) : (
        <>
          {contextCollapsed && !state.setupNeeded ? <div className="fd-agent-context fd-agent-context-collapsed">
            <button className="fd-agent-context-summary" title="展开模型、工作目录和任务设置" aria-expanded={false} onClick={() => toggleContext(false)}>
              <span>{currentModelLabel} · {workspaceLabel} · {active?.title || '新任务'}</span><span>展开<PanelIcon name="chevron" /></span>
            </button>
            {state.workspaceWarning ? <p className="fd-agent-small" role="status">{state.workspaceWarning}</p> : null}
          </div> : <div className="fd-agent-context">
            <div className="fd-agent-model-row">
              <span className="fd-agent-row-label">模型</span>
              <select aria-label="当前模型" disabled={disabled || taskLocked} value={JSON.stringify([state.provider, state.model])} onChange={e => {
                const [provider, model] = JSON.parse(e.target.value) as string[]
                void act(() => api.selectModel(provider, model))
              }}>
                {!state.choices.some(c => c.provider === state.provider && c.model === state.model) ? <option value={JSON.stringify([state.provider, state.model])}>{state.setupNeeded ? '尚未配置模型' : currentModelLabel}</option> : null}
                {state.choices.map(choice => (
                  <option key={`${choice.provider}/${choice.model}`} value={JSON.stringify([choice.provider, choice.model])}>
                    {isAcp ? (choice.label || choice.model) : `${choice.model} · ${choice.provider}`}
                  </option>
                ))}
              </select>
              {!state.setupNeeded ? <button className="fd-agent-context-toggle" aria-expanded={true} title="收起这块设置，给对话留出更多空间" onClick={() => toggleContext(true)}>收起<PanelIcon name="chevron" /></button> : null}
            </div>
            {isAcp && acpQuickOptions.length ? (
              <div className="fd-acp-controls" aria-label={`${acpBrand} 会话选项`}>
                {acpQuickOptions.map(opt => (
                  <div className="fd-acp-control-row" key={opt.id}>
                    <span className="fd-acp-control-label">{ACP_OPTION_LABELS[opt.id] ?? opt.name}</span>
                    {opt.options.length > 6 ? (
                      <select
                        className="fd-acp-select"
                        aria-label={ACP_OPTION_LABELS[opt.id] ?? opt.name}
                        disabled={disabled}
                        value={opt.currentValue}
                        onChange={e => {
                          const next = e.target.value
                          if (next && next !== opt.currentValue) void act(() => api.setAcpConfigOption(opt.id, next))
                        }}
                      >
                        {opt.options.map(choice => (
                          <option key={choice.value} value={choice.value} title={choice.description || choice.name}>
                            {ACP_VALUE_LABELS[choice.value] ?? choice.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <div className="fd-acp-pills" role="group" aria-label={ACP_OPTION_LABELS[opt.id] ?? opt.name}>
                        {opt.options.map(choice => {
                          const activeOpt = opt.currentValue === choice.value
                          return (
                            <button
                              key={choice.value}
                              type="button"
                              className={activeOpt ? 'fd-acp-pill fd-acp-pill-active' : 'fd-acp-pill'}
                              aria-pressed={activeOpt}
                              disabled={disabled}
                              title={choice.description || choice.name}
                              onClick={() => { if (!activeOpt) void act(() => api.setAcpConfigOption(opt.id, choice.value)) }}
                            >
                              {ACP_VALUE_LABELS[choice.value] ?? choice.name}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : null}
            <div className="fd-agent-workspace-row">
              <button className="fd-agent-workspace" disabled={disabled} onClick={() => void act(() => api.chooseWorkspace(board))} title={state.workspace || '选择项目文件夹'}>
                <span className="fd-agent-row-label">工作目录</span><span>{workspaceLabel}</span><PanelIcon name="folder" />
              </button>
              {state.toolStorage?.mode === 'host' ? <button type="button" className="fd-agent-note-toggle" aria-expanded={storageNoteOpen} aria-label="文件存放和免确认规则" title="文件存放和免确认规则" onClick={() => setStorageNoteOpen(v => !v)}><PanelIcon name="info" /></button> : null}
            </div>
            {state.workspaceWarning ? <p className="fd-agent-small" role="status">{state.workspaceWarning}</p> : null}
            {state.toolStorage?.mode === 'host' && storageNoteOpen ? <p className="fd-agent-small fd-agent-note" title={state.toolStorage.artifactsDir}>截图和运行日志存在应用数据目录，不写进项目。只读命令、本轮自己起的服务的预览和关闭不再逐次确认。</p> : null}
            {items.length ? <div className="fd-agent-history-row">
              <span className="fd-agent-row-label">任务</span>
              {/* 历史记录在本机：代理或内核没连上时也能选中查看，发送和执行仍受连接状态约束 */}
              <select className="fd-agent-history" aria-label="任务历史" value={active?.id ?? ''} disabled={working || state.busy} onChange={e => {
                if (e.target.value) void act(() => api.openTask(e.target.value))
                else void newTask()
              }}>
                <option value="">新任务</option>{[...items].reverse().map(item => <option key={item.id} value={item.id}>{item.title || '未命名任务'}</option>)}
              </select>
              <button
                type="button"
                className="fd-agent-history-delete"
                disabled={disabled || !active}
                title="删除当前任务的聊天记录（画布内容不受影响）"
                aria-label="删除当前任务的聊天记录"
                onClick={() => {
                  if (!active) return
                  if (!window.confirm(`确定删除任务「${active.title || '未命名任务'}」的聊天记录吗？画布内容不受影响。`)) return
                  void act(() => api.deleteTask(active.id))
                }}
              >删除</button>
            </div> : null}
            {!isAcp ? (
              <label
                className="fd-agent-check fd-agent-lineage-toggle"
                title="Agent 产出 render_page / browser_page 等页面结果图时自动连入演进墙（严格排除 canvas_read 画布自读图）"
              >
                <input
                  type="checkbox"
                  checked={autoLineage}
                  onChange={e => {
                    const next = e.target.checked
                    setAutoLineage(next)
                    try { window.localStorage.setItem('fd:auto-lineage', next ? '1' : '0') } catch {}
                  }}
                />
                自动把页面结果图连入画布演进链
              </label>
            ) : null}
          </div>}
          <div className="fd-agent-transcript-wrap">
          <div
            className="fd-agent-transcript"
            ref={scroll}
            onWheel={event => {
              if (event.deltaY < 0) {
                programmaticScrollTopRef.current = null
                updateFollow(false)
              }
            }}
            onPointerDown={event => {
              pointerDownRef.current = true
              const el = event.currentTarget
              // 点在原生滚动条轨道/滑块上时立即解除自动贴底，避免拖滑块时被流式刷新抢回去
              if (event.target === el && event.clientX >= el.getBoundingClientRect().left + el.clientWidth) {
                programmaticScrollTopRef.current = null
                updateFollow(false)
              }
            }}
            onKeyDown={event => {
              if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
                programmaticScrollTopRef.current = null
                updateFollow(false)
              } else if (event.key === 'End') {
                updateFollow(true)
                scrollToBottom()
              }
            }}
            onScroll={event => {
              const el = event.currentTarget
              const currentTop = el.scrollTop
              if (programmaticScrollTopRef.current !== null && Math.abs(currentTop - programmaticScrollTopRef.current) <= 1) {
                programmaticScrollTopRef.current = null
                lastScrollTopRef.current = currentTop
                return
              }
              programmaticScrollTopRef.current = null
              const prevTop = lastScrollTopRef.current
              lastScrollTopRef.current = currentTop

              const distanceFromBottom = el.scrollHeight - currentTop - el.clientHeight
              if (currentTop < prevTop - 1) {
                updateFollow(false)
              } else if (distanceFromBottom <= 12) {
                updateFollow(true)
              }
            }}
          >
            {state.busy && active && active.board !== board ? <p className="fd-agent-alert fd-agent-small">正在处理画板「{active.board}」的任务；本轮结束后可在当前画板发起任务。</p> : null}
            {!active?.runs.length ? (
              <div className="fd-agent-empty">
                <EmptySketch />
                <h3>{isAcp ? '直接在这里聊与画' : '从这一笔开始'}</h3>
                <p>{isAcp
                  ? `${acpBrand} 能看到当前画板的图文和选区，也能直接在画布上动笔，落笔署名「@${seatName}」。`
                  : '画草图、圈出问题，或直接写下目标。Agent 会带着画布上下文开始工作。'}</p>
                {state.setupNeeded ? <button className="fd-agent-primary" onClick={() => openSettingsPanel(true)}>先连接模型</button> : (
                  <div className="fd-agent-starters" role="group" aria-label="快捷开场示例">
                    {STARTERS.map(sample => (
                      <button
                        key={sample}
                        type="button"
                        className="fd-agent-starter"
                        disabled={disabled}
                        onClick={() => {
                          setGoal(sample)
                          composerRef.current?.focus()
                        }}
                      >{sample}</button>
                    ))}
                  </div>
                )}
                <p className="fd-agent-small">选中元素时只发送选区，没选时发送整块画板。{isAcp ? '' : '要改文件的话，先选好工作目录。'}</p>
              </div>
            ) : active.runs.map((run, index) => {
              const usageText = run.status !== 'running' ? formatRunUsage(run.usage) : ''
              const plan = planDisplay(run, active.engine === 'acp')
              const unheard = run.interjections?.filter(note => note.at === undefined) ?? []
              const runningTool = run.status === 'running' ? run.tools.filter(tool => tool.status === 'running').at(-1) : undefined
              return <article className="fd-agent-run" key={run.id}>
              <div className="fd-agent-run-meta"><span>第 {index + 1} 轮</span>{run.mode === 'direct' ? null : <span>{run.mode === 'plan' ? '规划' : run.mode === 'execute' ? '执行' : '续接'}</span>}{run.status === 'running' ? <span className="fd-agent-run-status fd-agent-run-running">{LABEL.running}</span> : null}</div>
              <p className="fd-agent-goal">{run.goal}</p>
              <Thinking run={run} />
              {run.tools.length ? <details className="fd-agent-tools"><summary>工具记录<span className="fd-agent-step-note">{runningTool ? `正在执行 · ${toolDisplayName(runningTool.name, state.toolLabels)}` : [...new Set(run.tools.map(tool => toolDisplayName(tool.name, state.toolLabels)))].join('、')}</span><span className="fd-agent-step-count">{run.tools.length} 项</span></summary>
                {run.tools.map((tool, toolIndex) => <details key={`${tool.id}/${toolIndex}`}><summary><span className={`fd-agent-tool-mark fd-agent-tool-${tool.status}`}>{tool.status === 'completed' ? '✓' : tool.status === 'failed' ? '×' : '·'}</span>{toolDisplayName(tool.name, state.toolLabels)}{tool.autoApproved ? <span className="fd-agent-small" title="按规则自动放行，没有弹窗确认">自动放行（{AUTO_APPROVED[tool.autoApproved] ?? tool.autoApproved}）</span> : null}</summary><pre>{tool.input}{tool.result ? `\n\n${tool.result}` : ''}</pre></details>)}
              </details> : null}
              <RoundChangesView run={run} />
              {run.images?.map(image => <ResultImage key={image.id} image={image} panelOpen={open} scrollRootRef={scroll} imageCache={resultImageCacheRef.current} placed={Boolean(placedImageIds?.has(image.id))} disabled={working || state.busy || active?.board !== board} onPreview={(src, alt) => setPreviewSrc({ src, alt })} onInsert={dataURL => act(() => insertImage(image, dataURL, { annotations: run.annotations, seat: seatName }))} onLoaded={() => { if (follow.current && !pointerDownRef.current) scrollToBottom() }} />)}
              {plan ? <div className="fd-agent-plan"><strong>{run.status === 'planned' ? '待确认的计划' : '本轮计划'}</strong><AgentMarkdown text={plan.body} />
                {plan.note ? <div className="fd-agent-plan-note"><strong>补充说明</strong><AgentMarkdown text={plan.note} /></div> : null}
              </div> : null}
              {/* A plan's text is the model's reply; show it once, inside the plan box. */}
              {replyParts(run).map((part, partIndex) => part.kind === 'said'
                ? <p key={partIndex} className="fd-agent-goal fd-agent-said">{part.text}</p>
                : run.plan ? null : <div key={partIndex} className="fd-agent-reply"><AgentMarkdown text={part.text} /></div>)}
              {run.draft ? <div className="fd-agent-reply fd-agent-draft"><AgentMarkdown text={run.draft} draft /></div> : null}
              {unheard.map((note, noteIndex) => <div key={noteIndex} className="fd-agent-unheard">
                <p className="fd-agent-goal fd-agent-said">{note.text}</p>
                <p className="fd-agent-small">{note.undelivered || run.status !== 'running' ? '没来得及告诉它，任务已经结束' : runningTool ? '等手头这一步做完就听' : '正在打断…'}</p>
              </div>)}
              {run.verificationWarning ? <p className="fd-agent-small fd-agent-warning">{run.verificationWarning}</p> : null}
              {run.status === 'unverified' && !run.verificationWarning ? <p className="fd-agent-small">本轮已结束，仍有结果未经独立检查，请结合产物确认。</p> : null}
              {run.status === 'needs_review' || (run.status === 'unverified' && run.compareImageId) ? <ReviewBox
                run={run}
                disabled={working || state.busy}
                onShow={() => {
                  const image = run.images?.find(img => img.id === run.compareImageId)
                  if (!image) return
                  void act(async () => insertImage(image, await api.image(image.id), { annotations: run.annotations, seat: seatName }))
                }}
                onDecide={(verdict, note) => act(() => api.review(run.id, verdict, note))}
              /> : null}
              {run.review ? <p className="fd-agent-small">{run.review.verdict === 'approved' ? '你已确认改对了。' : `你标记了没改对${run.review.note ? `：${run.review.note}` : ''}；下一轮会带上这条说明。`}</p> : null}
              {run.error ? <p className="fd-agent-error">{run.error}</p> : null}
              {run.status !== 'running' ? <div className="fd-agent-run-foot">
                <span className={`fd-agent-run-status fd-agent-run-${run.status}`}>{LABEL[run.status]}</span>
                {usageText ? <span className="fd-agent-run-usage">{usageText}</span> : null}
              </div> : null}
            </article>})}
          </div>
          {!following && state.busy ? (
            <button
              type="button"
              className="fd-agent-jump-bottom"
              onClick={() => {
                updateFollow(true)
                scrollToBottom()
              }}
            >
              ↓ 回到最新输出
            </button>
          ) : null}
          </div>
          {currentApproval ? (() => {
            // ACP 审批：两个允许按钮都只向代理选「允许一次」，本任务内的记忆由宿主自己做；
            // 代理只给了永久授权时如实说明，单独给一个「始终允许」，不让「本次允许」偷偷变成永久授权
            const acpOptions = currentApproval.options
            const onlyPermanent = Boolean(acpOptions && !acpAllowOnceOption(acpOptions))
            const permanent = acpOptions?.find(o => o.kind === 'allow_always')
            const canRemember = acpOptions ? Boolean(currentApproval.ruleKey) && !onlyPermanent : Boolean(currentApproval.preview)
            return <div className="fd-agent-approval" key={currentApproval.requestId} role="group" aria-label="工具审批">
              <strong><span>允许这项操作？</span>{approvals.length > 1 ? <span className="fd-agent-small">1 / {approvals.length}</span> : null}</strong>
              <span>{toolDisplayName(currentApproval.name, state.toolLabels)}</span><pre>{currentApproval.description}</pre>
              {onlyPermanent ? <p className="fd-agent-small fd-agent-approval-warn" role="note">
                {acpBrand} 这次只提供永久授权，没有「只允许这一次」。选「始终允许」后，{acpBrand} 会在它自己的设置里长期放行这类操作，Flying draws 无法替你撤销；不确定就拒绝。
              </p> : null}
              <div>
                <button disabled={working} onClick={() => void act(() => api.approve(currentApproval.requestId, false))}>拒绝</button>
                {onlyPermanent
                  ? (permanent ? <button className="fd-agent-stop" disabled={working} title={`选「${permanent.name}」：由 ${acpBrand} 永久记住`} onClick={() => void act(() => api.approve(currentApproval.requestId, true, false, true))}>始终允许（{acpBrand} 永久记住）</button> : null)
                  : <>
                      {canRemember ? <button disabled={working} title="之后这个任务里参数完全相同的同一调用直接执行，不再询问；可在任务里清空" onClick={() => void act(() => api.approve(currentApproval.requestId, true, true))}>本任务内都允许</button> : null}
                      <button className="fd-agent-primary" disabled={working} onClick={() => void act(() => api.approve(currentApproval.requestId, true))}>本次允许</button>
                    </>}
              </div>
            </div>
          })() : null}
          {active?.allowedCommands?.length && !currentApproval ? <p className="fd-agent-small fd-agent-allowed">
            本任务内已允许 {active.allowedCommands.length} 条调用不再询问
            <button className="fd-agent-link" disabled={working} title={active.allowedCommands.map(rule => `${toolDisplayName(rule.name, state.toolLabels)}：${rule.input}`).join('\n')} onClick={() => void act(() => api.clearAllowedCommands())}>清空</button>
          </p> : null}
          {resumeFailure || readOnlyTask ? <div className="fd-agent-alert fd-agent-resume" role="alert">
            <p>{readOnlyTask?.message ?? resumeFailure?.message}</p>
            <div>
              {readOnlyTask ? <button type="button" disabled={working || state.busy} title="项目目录放回原处后，重新打开这项任务接着做" onClick={() => void act(() => api.openTask(readOnlyTask.itemId))}>重新检查</button> : null}
              {!readOnlyTask && resumeFailure?.reason === 'error' ? <button type="button" disabled={working || state.busy} title="再次向代理提交原会话 ID" onClick={() => void act(() => api.openTask(resumeFailure.itemId))}>重试恢复</button> : null}
              <button type="button" className="fd-agent-primary" disabled={working || state.busy} title="原任务记录保留，新消息会进入一项独立的新任务" onClick={() => void newTask()}>开始新任务</button>
            </div>
          </div> : null}
          {alertError ? <div className="fd-agent-error fd-agent-alert" role="alert">{alertError}</div> : null}
          <div className="fd-agent-composer">
            {state.connection !== 'ready' ? (
              <div className="fd-agent-offline-actions">
                <button className="fd-agent-primary" disabled={state.connection === 'starting' || working} onClick={() => void act(() => api.connect(board))}>
                  {state.connection === 'starting' ? '连接中…' : isAcp ? '重新连接 ACP' : '重新连接内核'}
                </button>
                {isAcp ? (
                  <button type="button" disabled={working} onClick={() => openSettingsPanel(true)}>配置 ACP 路径</button>
                ) : null}
              </div>
            ) : <>
              {canResume ? <select className="fd-agent-continuation" aria-label="后续任务方式" disabled={working || state.busy} value={continuation} onChange={e => setContinuation(e.target.value as 'resume' | 'new')}>
                <option value="resume">继续原任务 · 沿用目标与预算</option><option value="new">同会话新目标 · 重新计预算</option>
              </select> : null}
              {!state.vision && !state.setupNeeded ? <div className="fd-agent-small">当前模型未启用图片，本轮只发送画布结构。</div> : null}
              {quietText ? <p className="fd-agent-alert fd-agent-small fd-agent-quiet" role="status">{quietText}</p> : null}
              {(selectedImage || selectedProblem) && selectedFormulas === 0 && !state.setupNeeded ? <div className="fd-agent-trace">
                <span>{selectedProblem?.title ? `已选中题目卡片「${selectedProblem.title}」` : selectedProblem ? '已选中一张题图' : '已选中一张图片'}{state.vision ? (selectedProblem && goal.trim() ? '，输入框里的话会作为补充要求' : '') : '（当前模型不支持看图）'}</span>
                {selectedProblem && prepareProblem ? <button disabled={disabled || !state.vision || taskLocked} title={`让 ${seatName} 在卡片里、题图下方一步步写解答（题图不在卡片里时先包一张卡片）`} onClick={() => void explainSelectedProblem()}>讲这道题 ↗</button> : null}
                {selectedImage ? <button disabled={disabled || !state.vision || taskLocked} title={`让 ${seatName} 照着这张图画出可编辑的方框、文字和线条，确认后才落到画布上`} onClick={() => void traceSelected()}>转成可编辑图 ↗</button> : null}
              </div> : null}
              {selectedFormulas > 0 && !state.setupNeeded ? <div className="fd-agent-trace">
                <span>已选中 {selectedFormulas} 步公式{goal.trim() ? '，输入框里的话会作为追问' : ''}</span>
                <button disabled={disabled || taskLocked} title={`让 ${seatName} 在旁边把中间过程一步步补出来（每步写依据），确认后才落到画布上`} onClick={() => void explainSelectedSteps()}>{selectedFormulas > 1 ? '追问这几步' : '追问这一步'} ↗</button>
              </div> : null}
              {selectedInk && !state.setupNeeded ? <div className="fd-agent-trace fd-agent-grade">
                <span>已选中 {selectedInk.strokes} 笔手写{selectedInk.title ? `（卡片「${selectedInk.title}」）` : ''}{state.vision ? (goal.trim() ? '，输入框里的话会作为补充说明' : '') : '（当前模型不支持看图）'}</span>
                {prepareGrading ? <button disabled={disabled || !state.vision || taskLocked} title={`让 ${seatName} 逐步判断对错，在右侧标 ✓ / ✗，第一处错误在下方写出正确做法；不改动你的笔迹`} onClick={() => void gradeSelectedInk()}>批改这几步 ↗</button> : null}
              </div> : null}
              <div className="fd-agent-inputbox">
              {!state.setupNeeded ? <div className="fd-agent-scope">
                <span className={selectedCount > 0 ? 'fd-agent-scope-chip fd-agent-scope-picked' : 'fd-agent-scope-chip'} title={selectedCount > 0 ? '只发送选中的内容，自动带上重叠的底图' : '没选元素时发送整块画板'}>
                  <PanelIcon name={selectedCount > 0 ? 'lasso' : 'board'} />{selectedCount > 0 ? `发送选中的 ${selectedCount} 项` : '发送整块画板'}
                </span>
                {state.workspace ? <button className="fd-agent-scope-dir" type="button" title={state.workspace} disabled={disabled} onClick={() => void act(() => api.chooseWorkspace(board))}>{workspaceLabel}</button> : null}
                {selectedCount > 0 && onClearSelection ? <button type="button" disabled={state.busy} onClick={onClearSelection}>取消选区</button> : null}
              </div> : null}
              <textarea ref={composerRef} aria-label="任务目标" placeholder={readOnlyTask ? '原工作目录已不存在，记录只能查看：请先点上方「开始新任务」' : resumeFailure ? (resumeFailure.reason === 'error' ? '原会话未恢复：请先点上方「重试恢复」或「开始新任务」' : '原会话只能查看：请先点上方「开始新任务」') : canInterject ? '想改主意就直接说，Enter 打断它并按新要求继续\nShift+Enter 换行' : last?.status === 'planned' ? '可补充调整，Enter 确认执行，Shift+Enter 换行' : isAcp ? `对 ${acpBrand} 说点什么，或圈出画布再发\nEnter 发送，Shift+Enter 换行` : '想让 Agent 做什么？\nEnter 发送，Shift+Enter 换行'} value={goal} disabled={(state.busy && !canInterject) || state.setupNeeded || taskLocked} onChange={e => setGoal(e.target.value)} onKeyDown={e => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Enter' && !e.shiftKey && !e.altKey) { e.preventDefault(); if (taskLocked) return; if (state.busy) void interject(); else if (last?.status === 'planned') void execute(); else void send() }
              }} rows={3} />
              <div className="fd-agent-actions">
                {resumePrevious ? <span className="fd-agent-small">沿用原任务的目标与预算</span> : <label className="fd-agent-check" title={planSupported ? undefined : `${acpBrand} 没有提供规划模式，只能直接执行`}><input type="checkbox" checked={planFirst && planSupported} disabled={disabled || !planSupported} onChange={e => setPlanFirst(e.target.checked)} />先拟计划</label>}
                {state.busy ? <>
                    <button key="stop" className="fd-agent-stop" onClick={() => { queue.notifyUserCancel(); void act(() => api.cancel()) }}>停止</button>
                    {canInterject && goal.trim() ? <button key="interject" className="fd-agent-primary" disabled={working} title="打断正在做的事，按这句话继续" onClick={() => void interject()}>插话 ↗</button> : null}
                  </>
                  : last?.status === 'planned' ? <button key="execute" className="fd-agent-primary" disabled={disabled || taskLocked} onClick={() => void execute()}>确认并执行 ↗</button>
                    : <button key="send" className="fd-agent-primary" disabled={disabled || state.setupNeeded || !goal.trim() || taskLocked} onClick={() => void send()}>{resumePrevious ? '继续原任务' : planFirst && planSupported ? '拟定计划' : '开始执行'} ↗</button>}
              </div>
              </div>
              {telemetry ? <TelemetryBar telemetry={telemetry} busy={state.busy} /> : null}
            </>}
          </div>
        </>
      )}
      {previewSrc ? (
        <div
          ref={lightboxRef}
          className="fd-agent-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="结果图片大图预览"
          onClick={() => setPreviewSrc(null)}
          onKeyDown={e => { if (e.key === 'Escape') setPreviewSrc(null) }}
          tabIndex={-1}
        >
          <img src={previewSrc.src} alt={previewSrc.alt} />
        </div>
      ) : null}
    </aside>
  )
}
