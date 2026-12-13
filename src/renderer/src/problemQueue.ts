// 连着讲队列状态机（零 React / DOM 依赖，供 node --test 直接单测）：开始校验、状态转移、停止原因、文案与快照。
import type { AgentRun, AgentState, RunStatus } from '../../shared/agent.ts'
import { buildProblemQueue, type ProblemCardItem, type ProblemQueueTarget } from './problemCards.ts'

export type ProblemQueuePhase = 'idle' | 'submitting' | 'awaiting_run' | 'running'

export type ProblemQueueStopReason =
  | 'completed'
  | 'run_failed'
  | 'rate_limited'
  | 'user_stopped'
  | 'queue_stopped'
  | 'user_task'
  | 'board_switched'
  | 'card_deleted'
  | 'no_explanation'
  | 'no_vision'
  | 'disconnected'
  | 'task_locked'
  | 'unexpected_status'
  | 'empty'
  | 'busy'

export interface ProblemQueueNotice {
  kind: 'done' | 'stopped'
  reason: ProblemQueueStopReason
  text: string
}

export interface ProblemQueueState {
  phase: ProblemQueuePhase
  board: string | null
  targets: readonly ProblemQueueTarget[]
  index: number
  completedCount: number
  activeItemId: string | null
  activeRunId: string | null
  knownRunIds: readonly string[]
  notice: ProblemQueueNotice | null
}

export interface ProblemQueueSnapshot {
  active: boolean
  phase: ProblemQueuePhase
  currentFrameId: string | null
  currentRef: string | null
  currentTitle: string | null
  /** 1-based 当前第几题；空闲时为 0 */
  currentIndex: number
  total: number
  completedCount: number
  waitingApproval: boolean
  progressText: string | null
  notice: ProblemQueueNotice | null
  vision: boolean
  connection: AgentState['connection']
  setupNeeded: boolean
  agentBusy: boolean
  taskLocked: boolean
}

export const IDLE_PROBLEM_QUEUE_SNAPSHOT: ProblemQueueSnapshot = {
  active: false,
  phase: 'idle',
  currentFrameId: null,
  currentRef: null,
  currentTitle: null,
  currentIndex: 0,
  total: 0,
  completedCount: 0,
  waitingApproval: false,
  progressText: null,
  notice: null,
  vision: false,
  connection: 'offline',
  setupNeeded: true,
  agentBusy: false,
  taskLocked: false
}

export type MinimalAgentItem = {
  id: string
  board: string
  archived?: boolean
  runs: readonly Pick<AgentRun, 'id' | 'status' | 'error' | 'approvals'>[]
}

export interface QueueTransitionEnv {
  board: string
  connection: AgentState['connection']
  vision: boolean
  busy: boolean
  taskLocked: boolean
  activeItemId: string | null
  stateError?: string | null
  items: readonly MinimalAgentItem[]
  liveCardIds: ReadonlySet<string>
  explainedCardIds: ReadonlySet<string>
  antigravity: boolean
  /** 当前这一题的 api.submit 是否已经发出（区分 prepareProblem 截图期间的外部插队任务） */
  submitDispatched: boolean
}

export type QueueTransitionResult =
  | { kind: 'noop'; state: ProblemQueueState; waitingApproval: boolean }
  | { kind: 'launch_next'; state: ProblemQueueState; target: ProblemQueueTarget }
  | { kind: 'done'; state: ProblemQueueState }
  | { kind: 'stop'; state: ProblemQueueState; reason: ProblemQueueStopReason }

type RunEntry = { itemId: string; board: string; run: MinimalAgentItem['runs'][number] }

const UNEXPECTED_STATUS_LABEL: Partial<Record<RunStatus, string>> = {
  planned: '等待确认计划',
  needs_review: '等待核对结果',
  unverified: '结果待核验',
  rejected: '已标记没改对'
}

const RATE_LIMIT_RE = /\b429\b|rate[\s_-]?limit|too many requests|resource_exhausted|quota|限流/i

export function isRateLimitError(text: string | null | undefined): boolean {
  return Boolean(text && RATE_LIMIT_RE.test(text))
}

const targetLabel = (target: ProblemQueueTarget): string => `${target.ref} ${target.title}`

const doneSuffix = (completedCount: number, total: number): string =>
  completedCount > 0 ? `（已完成 ${completedCount}/${total} 道）` : ''

/** 构造 run 失败时的停止提示；Antigravity 遇到 429 时沿用 quietNotice 的限流说明。 */
export function formatQueueFailureMessage(
  target: ProblemQueueTarget,
  pos: number,
  total: number,
  completedCount: number,
  errorText: string | null | undefined,
  opts: { antigravity: boolean }
): { reason: 'rate_limited' | 'run_failed'; text: string } {
  const clean = (errorText ?? '').trim()
  const label = targetLabel(target)
  const suffix = doneSuffix(completedCount, total)
  if (isRateLimitError(clean)) {
    const text = opts.antigravity
      ? `第 ${pos} 题（${label}）遇到 429 限流，连讲已停止${suffix}。Antigravity 在公式较多的画布上下文里常见 429，可稍后再试、减少单次连讲数量，或在模型下拉里换一个模型。`
      : `第 ${pos} 题（${label}）遇到 429 限流，连讲已停止${suffix}。请稍后再试或在设置里切换模型。`
    return { reason: 'rate_limited', text }
  }
  const detail = clean ? `：${clean.slice(0, 140)}` : ''
  return { reason: 'run_failed', text: `第 ${pos} 题（${label}）讲解失败${detail}，连讲已停止${suffix}。` }
}

export function createIdleQueueState(notice: ProblemQueueNotice | null = null): ProblemQueueState {
  return {
    phase: 'idle',
    board: null,
    targets: [],
    index: 0,
    completedCount: 0,
    activeItemId: null,
    activeRunId: null,
    knownRunIds: [],
    notice
  }
}

export function collectRunIds(items: readonly MinimalAgentItem[]): string[] {
  const ids: string[] = []
  for (const item of items) {
    for (const run of item.runs) ids.push(run.id)
  }
  return ids
}

const rejectStart = (reason: ProblemQueueStopReason, text: string) =>
  ({ ok: false, notice: { kind: 'stopped', reason, text } }) as const

export function evaluateQueueStart(input: {
  board: string
  cards: readonly ProblemCardItem[]
  selectedFrameId: string | null
  count: number
  connection: AgentState['connection']
  setupNeeded: boolean
  vision: boolean
  busy: boolean
  taskLocked: boolean
  knownRunIds: readonly string[]
}): { ok: true; state: ProblemQueueState; firstTarget: ProblemQueueTarget } | { ok: false; notice: ProblemQueueNotice } {
  if (input.setupNeeded) return rejectStart('disconnected', '请先在内置 Agent 中配置模型，再开始连讲。')
  if (input.connection !== 'ready') {
    return rejectStart(
      'disconnected',
      input.connection === 'starting' ? '内置 Agent 正在连接，请就绪后再点连讲。' : '内置 Agent 尚未连接，已打开侧栏，请就绪后再点连讲。'
    )
  }
  if (!input.vision) {
    return rejectStart('no_vision', '当前模型不支持看图，无法连讲。请在内置 Agent 模型设置中开启「支持看图」或更换支持视觉的模型。')
  }
  if (input.taskLocked) return rejectStart('task_locked', '当前任务处于只读或未恢复状态，请先在内置 Agent 中点「开始新任务」。')
  if (input.busy) return rejectStart('busy', '当前已有任务在运行，请等它结束或停止后再开始连讲。')

  const targets = buildProblemQueue(input.cards, { selectedFrameId: input.selectedFrameId, count: input.count })
  if (!targets.length) {
    const hasAnyUnexplained = input.cards.some((c) => !c.explained)
    return rejectStart(
      'empty',
      hasAnyUnexplained
        ? '从当前选中卡片往后没有未讲的题了；取消选中或点前面未讲的卡片可重新排。'
        : '当前画板上的题目卡片都已讲过。'
    )
  }
  return {
    ok: true,
    firstTarget: targets[0],
    state: {
      phase: 'submitting',
      board: input.board,
      targets,
      index: 0,
      completedCount: 0,
      activeItemId: null,
      activeRunId: null,
      knownRunIds: [...input.knownRunIds],
      notice: null
    }
  }
}

function stopWith(reason: ProblemQueueStopReason, text: string): QueueTransitionResult {
  return { kind: 'stop', reason, state: createIdleQueueState({ kind: 'stopped', reason, text }) }
}

function bindSubmittedRun(
  queue: ProblemQueueState,
  unseenRuns: readonly RunEntry[],
  suffix: string
): { bound: ProblemQueueState } | { early: QueueTransitionResult } {
  const boardNew = unseenRuns.filter((u) => u.board === queue.board)
  if (unseenRuns.length > 1 || (unseenRuns.length === 1 && boardNew.length === 0)) {
    return { early: stopWith('user_task', `检测到其他任务，连讲已停止${suffix}。`) }
  }
  if (boardNew.length === 0) {
    return { early: { kind: 'noop', state: queue, waitingApproval: false } }
  }
  const hit = boardNew[0]
  return {
    bound: {
      ...queue,
      phase: 'running',
      activeItemId: hit.itemId,
      activeRunId: hit.run.id,
      knownRunIds: [...queue.knownRunIds, hit.run.id]
    }
  }
}

/**
 * 纯状态转移：根据最新的 AgentState 与画布有效卡片集合，判断连讲队列应该继续等待、启动下一张、完成，还是因异常/中断停止。
 * 等待工具审批时 run.status 仍为 'running'，队列只保持等待并标记 waitingApproval = true。
 */
export function evaluateQueueTransition(queue: ProblemQueueState, env: QueueTransitionEnv): QueueTransitionResult {
  if (queue.phase === 'idle') return { kind: 'noop', state: queue, waitingApproval: false }

  const total = queue.targets.length
  const current = queue.targets[queue.index]
  if (!current) {
    return {
      kind: 'done',
      state: createIdleQueueState({ kind: 'done', reason: 'completed', text: `连讲完成：共讲完 ${queue.completedCount} 道题。` })
    }
  }
  const suffix = doneSuffix(queue.completedCount, total)

  if (queue.board !== null && env.board !== queue.board) return stopWith('board_switched', `已切换画板，连讲已停止${suffix}。`)
  if (!env.vision) return stopWith('no_vision', `当前模型不支持看图，连讲已停止${suffix}。请开启「支持看图」或更换支持视觉的模型。`)
  if (env.connection !== 'ready') return stopWith('disconnected', `内置 Agent 连接已断开，连讲已停止${suffix}。`)
  if (env.taskLocked) return stopWith('task_locked', `当前任务处于只读或未恢复状态，连讲已停止${suffix}。`)
  if (!env.liveCardIds.has(current.frameId)) {
    return stopWith('card_deleted', `卡片「${targetLabel(current)}」已被删除或已无题图，连讲已停止${suffix}。`)
  }

  const known = new Set(queue.knownRunIds)
  const runById = new Map<string, RunEntry>()
  const unseenRuns: RunEntry[] = []
  for (const item of env.items) {
    for (const run of item.runs) {
      const entry: RunEntry = { itemId: item.id, board: item.board, run }
      runById.set(run.id, entry)
      if (!known.has(run.id) && run.id !== queue.activeRunId) unseenRuns.push(entry)
    }
  }

  let workingState = queue
  if (queue.phase === 'submitting') {
    if (!env.submitDispatched) {
      if (unseenRuns.length > 0 || env.busy) return stopWith('user_task', `你发起了别的任务，连讲已停止${suffix}。`)
      return { kind: 'noop', state: queue, waitingApproval: false }
    }
    const res = bindSubmittedRun(queue, unseenRuns, suffix)
    if ('early' in res) return res.early
    workingState = res.bound
  } else if (queue.phase === 'awaiting_run') {
    const res = bindSubmittedRun(queue, unseenRuns, suffix)
    if ('early' in res) return res.early
    workingState = res.bound
  } else {
    if (unseenRuns.length > 0) return stopWith('user_task', `你发起了别的任务，连讲已停止${suffix}。`)
    if (workingState.activeItemId && env.activeItemId && env.activeItemId !== workingState.activeItemId) {
      return stopWith('user_task', `已切换任务，连讲已停止${suffix}。`)
    }
  }

  const activeEntry = workingState.activeRunId ? runById.get(workingState.activeRunId) : undefined
  if (!activeEntry) return stopWith('user_task', `当前任务记录已被删除，连讲已停止${suffix}。`)
  const activeRun = activeEntry.run

  if (activeRun.status === 'running') {
    return { kind: 'noop', state: workingState, waitingApproval: activeRun.approvals.some((a) => !a.answered) }
  }

  if (activeRun.status === 'completed') {
    if (env.busy) return { kind: 'noop', state: workingState, waitingApproval: false }
    if (!env.explainedCardIds.has(current.frameId)) {
      return stopWith('no_explanation', `代理已回复，但「${targetLabel(current)}」未写入讲解，连讲已停止${suffix}。`)
    }
    const nextCompleted = workingState.completedCount + 1
    const nextIndex = workingState.index + 1
    if (nextIndex >= total) {
      return {
        kind: 'done',
        state: createIdleQueueState({ kind: 'done', reason: 'completed', text: `连讲完成：共讲完 ${nextCompleted} 道题。` })
      }
    }
    const nextTarget = workingState.targets[nextIndex]
    if (!env.liveCardIds.has(nextTarget.frameId)) {
      return stopWith(
        'card_deleted',
        `下一张卡片「${targetLabel(nextTarget)}」已被删除或已无题图，连讲已停止${doneSuffix(nextCompleted, total)}。`
      )
    }
    return {
      kind: 'launch_next',
      target: nextTarget,
      state: {
        ...workingState,
        phase: 'submitting',
        index: nextIndex,
        completedCount: nextCompleted,
        activeRunId: null,
        knownRunIds: collectRunIds(env.items)
      }
    }
  }

  if (activeRun.status === 'failed') {
    const failure = formatQueueFailureMessage(
      current,
      workingState.index + 1,
      total,
      workingState.completedCount,
      activeRun.error || env.stateError,
      { antigravity: env.antigravity }
    )
    return stopWith(failure.reason, failure.text)
  }
  if (activeRun.status === 'cancelled') {
    return stopWith('user_stopped', `已手动停止第 ${workingState.index + 1} 题（${targetLabel(current)}），连讲已停止${suffix}。`)
  }
  if (activeRun.status === 'interrupted') {
    return stopWith('run_failed', `第 ${workingState.index + 1} 题（${targetLabel(current)}）执行中断，连讲已停止${suffix}。`)
  }
  const label = UNEXPECTED_STATUS_LABEL[activeRun.status] ?? activeRun.status
  return stopWith('unexpected_status', `第 ${workingState.index + 1} 题（${targetLabel(current)}）未直接完成（${label}），连讲已停止${suffix}。`)
}

export function queueProgressText(state: ProblemQueueState, waitingApproval: boolean): string | null {
  if (state.phase === 'idle') return null
  const current = state.targets[state.index]
  if (!current) return null
  const head = `连讲 ${state.index + 1}/${state.targets.length}：${current.title}`
  return waitingApproval ? `${head} · 等待审批` : head
}

export function buildQueueSnapshot(
  state: ProblemQueueState,
  meta: {
    waitingApproval: boolean
    vision: boolean
    connection: AgentState['connection']
    setupNeeded: boolean
    agentBusy: boolean
    taskLocked: boolean
  }
): ProblemQueueSnapshot {
  const active = state.phase !== 'idle'
  const current = active ? state.targets[state.index] ?? null : null
  return {
    active,
    phase: state.phase,
    currentFrameId: current?.frameId ?? null,
    currentRef: current?.ref ?? null,
    currentTitle: current?.title ?? null,
    currentIndex: active && current ? state.index + 1 : 0,
    total: active ? state.targets.length : 0,
    completedCount: state.completedCount,
    waitingApproval: active && meta.waitingApproval,
    progressText: queueProgressText(state, meta.waitingApproval),
    notice: state.notice,
    vision: meta.vision,
    connection: meta.connection,
    setupNeeded: meta.setupNeeded,
    agentBusy: meta.agentBusy,
    taskLocked: meta.taskLocked
  }
}
