// 挂在 AgentPanel 里的连讲队列 React hook：
// 逐张调用 prepareProblem(frameId) + api.submit(resume: false)，上一张 completed 且 busy 落回 false 后才讲下一张。
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import type { AgentCapture, AgentState } from '../../shared/agent'
import { explainProblemDisplay, explainProblemGoal } from '../../shared/mathFollowUp'
import { readableIpcError } from './agentPanelHelpers'
import { listProblemCards, type ProblemQueueTarget, type ProblemSceneElement } from './problemCards'
import {
  buildQueueSnapshot,
  collectRunIds,
  createIdleQueueState,
  evaluateQueueStart,
  evaluateQueueTransition,
  formatQueueFailureMessage,
  type ProblemQueueNotice,
  type ProblemQueueSnapshot,
  type ProblemQueueState
} from './problemQueue'

const ACTIVE_CARD_POLL_MS = 600

export interface PreparedProblem {
  frameRef: string
  title: string
  focus: { id: string; x: number; y: number } | null
  capture: AgentCapture
}

export interface ProblemQueueControl {
  start(count: number): void
  stop(): void
  clearNotice(): void
}

export interface ProblemQueueHost {
  controlRef: MutableRefObject<ProblemQueueControl | null>
  onSnapshot(snapshot: ProblemQueueSnapshot): void
  getElements(): readonly ProblemSceneElement[]
  getSelectedFrameId(): string | null
  focusFrame(frameId: string): void
  onOpenAgent(): void
}

function snapshotEqual(a: ProblemQueueSnapshot | null, b: ProblemQueueSnapshot): boolean {
  if (!a) return false
  return (
    a.active === b.active &&
    a.phase === b.phase &&
    a.currentFrameId === b.currentFrameId &&
    a.currentRef === b.currentRef &&
    a.currentTitle === b.currentTitle &&
    a.currentIndex === b.currentIndex &&
    a.total === b.total &&
    a.completedCount === b.completedCount &&
    a.waitingApproval === b.waitingApproval &&
    a.progressText === b.progressText &&
    a.notice?.kind === b.notice?.kind &&
    a.notice?.reason === b.notice?.reason &&
    a.notice?.text === b.notice?.text &&
    a.vision === b.vision &&
    a.connection === b.connection &&
    a.setupNeeded === b.setupNeeded &&
    a.agentBusy === b.agentBusy &&
    a.taskLocked === b.taskLocked
  )
}

export function useProblemQueue(opts: {
  board: string
  state: AgentState
  taskLocked: boolean
  antigravity: boolean
  prepareProblem?: (targetFrameId?: string) => Promise<PreparedProblem>
  host?: ProblemQueueHost
  onSubmitted?: () => void
}): {
  snapshot: ProblemQueueSnapshot
  stop: () => void
  clearNotice: () => void
  notifyUserCancel: () => void
} {
  const { board, state, taskLocked, antigravity, prepareProblem, host, onSubmitted } = opts
  const api = window.flyingdraws.agent

  const [queueState, setQueueState] = useState<ProblemQueueState>(() => createIdleQueueState())
  const [waitingApproval, setWaitingApproval] = useState(false)

  const queueRef = useRef(queueState)
  queueRef.current = queueState
  const waitingRef = useRef(waitingApproval)
  waitingRef.current = waitingApproval
  const stateRef = useRef(state)
  stateRef.current = state
  const boardRef = useRef(board)
  boardRef.current = board
  const taskLockedRef = useRef(taskLocked)
  taskLockedRef.current = taskLocked
  const antigravityRef = useRef(antigravity)
  antigravityRef.current = antigravity
  const prepareRef = useRef(prepareProblem)
  prepareRef.current = prepareProblem
  const hostRef = useRef(host)
  hostRef.current = host
  const onSubmittedRef = useRef(onSubmitted)
  onSubmittedRef.current = onSubmitted

  const tokenRef = useRef(0)
  const submitDispatchedRef = useRef(false)
  const cancelPendingSubmitRef = useRef(false)
  const lastPublishedRef = useRef<ProblemQueueSnapshot | null>(null)

  const commitQueue = useCallback((next: ProblemQueueState, nextWaiting = false) => {
    queueRef.current = next
    waitingRef.current = nextWaiting
    setQueueState(next)
    setWaitingApproval(nextWaiting)
  }, [])

  const currentLiveCardIds = useCallback((): Set<string> => {
    const elements = hostRef.current?.getElements() ?? []
    return new Set(listProblemCards(elements).map((c) => c.id))
  }, [])

  const launchTarget = useCallback(
    async (target: ProblemQueueTarget, token: number, targetBoard: string, pos: number, total: number, completedCount: number) => {
      const prepare = prepareRef.current
      if (!prepare) {
        if (token !== tokenRef.current) return
        tokenRef.current += 1
        commitQueue(createIdleQueueState({ kind: 'stopped', reason: 'run_failed', text: '画布未提供讲题准备接口，连讲已停止。' }))
        return
      }
      submitDispatchedRef.current = false
      hostRef.current?.focusFrame(target.frameId)
      const suffix = completedCount > 0 ? `（已完成 ${completedCount}/${total} 道）` : ''
      try {
        const prepared = await prepare(target.frameId)
        if (token !== tokenRef.current) return
        const latestState = stateRef.current
        if (boardRef.current !== targetBoard) {
          tokenRef.current += 1
          commitQueue(createIdleQueueState({ kind: 'stopped', reason: 'board_switched', text: `已切换画板，连讲已停止${suffix}。` }))
          return
        }
        if (!latestState.vision) {
          tokenRef.current += 1
          commitQueue(createIdleQueueState({ kind: 'stopped', reason: 'no_vision', text: `当前模型不支持看图，连讲已停止${suffix}。请开启「支持看图」或更换支持视觉的模型。` }))
          return
        }
        if (latestState.connection !== 'ready') {
          tokenRef.current += 1
          commitQueue(createIdleQueueState({ kind: 'stopped', reason: 'disconnected', text: `内置 Agent 连接已断开，连讲已停止${suffix}。` }))
          return
        }
        if (latestState.busy) {
          tokenRef.current += 1
          commitQueue(createIdleQueueState({ kind: 'stopped', reason: 'user_task', text: `你发起了别的任务，连讲已停止${suffix}。` }))
          return
        }

        const freshKnown = collectRunIds(latestState.items)
        if (queueRef.current.phase === 'submitting') {
          queueRef.current = { ...queueRef.current, knownRunIds: freshKnown }
        }
        submitDispatchedRef.current = true
        cancelPendingSubmitRef.current = false
        await api.submit({
          board: targetBoard,
          goal: explainProblemGoal({ frameRef: prepared.frameRef, title: prepared.title, note: '', focus: prepared.focus }),
          display: explainProblemDisplay(prepared.title),
          capture: prepared.capture,
          mode: 'direct',
          resume: false
        })
        submitDispatchedRef.current = false
        if (token !== tokenRef.current) {
          if (cancelPendingSubmitRef.current) {
            cancelPendingSubmitRef.current = false
            void api.cancel().catch(() => undefined)
          }
          return
        }
        onSubmittedRef.current?.()
        if (queueRef.current.phase === 'submitting') {
          commitQueue({ ...queueRef.current, phase: 'awaiting_run' }, false)
        }
      } catch (err) {
        submitDispatchedRef.current = false
        cancelPendingSubmitRef.current = false
        if (token !== tokenRef.current) return
        tokenRef.current += 1
        const msg = readableIpcError(err)
        let notice: ProblemQueueNotice
        if (/已切换/.test(msg)) {
          notice = { kind: 'stopped', reason: 'board_switched', text: `已切换画板，连讲已停止${suffix}。` }
        } else if (/已删除|已被删除|无题图|找不到/.test(msg)) {
          notice = { kind: 'stopped', reason: 'card_deleted', text: `卡片「${target.ref} ${target.title}」已被删除或已无题图，连讲已停止${suffix}。` }
        } else {
          const failure = formatQueueFailureMessage(target, pos, total, completedCount, msg, {
            antigravity: antigravityRef.current
          })
          notice = { kind: 'stopped', reason: failure.reason, text: failure.text }
        }
        commitQueue(createIdleQueueState(notice), false)
      }
    },
    [api, commitQueue]
  )

  const evaluateNow = useCallback(() => {
    const current = queueRef.current
    if (current.phase === 'idle') return
    const latestState = stateRef.current
    const result = evaluateQueueTransition(current, {
      board: boardRef.current,
      connection: latestState.connection,
      vision: latestState.vision,
      busy: latestState.busy,
      taskLocked: taskLockedRef.current,
      activeItemId: latestState.activeItemId,
      stateError: latestState.error,
      items: latestState.items,
      liveCardIds: currentLiveCardIds(),
      antigravity: antigravityRef.current,
      submitDispatched: submitDispatchedRef.current
    })

    if (result.kind === 'noop') {
      if (result.state !== current || result.waitingApproval !== waitingRef.current) {
        commitQueue(result.state, result.waitingApproval)
      }
      return
    }
    if (result.kind === 'done' || result.kind === 'stop') {
      tokenRef.current += 1
      submitDispatchedRef.current = false
      commitQueue(result.state, false)
      return
    }
    const nextToken = tokenRef.current + 1
    tokenRef.current = nextToken
    submitDispatchedRef.current = false
    commitQueue(result.state, false)
    void launchTarget(
      result.target,
      nextToken,
      result.state.board ?? boardRef.current,
      result.state.index + 1,
      result.state.targets.length,
      result.state.completedCount
    )
  }, [commitQueue, currentLiveCardIds, launchTarget])

  useEffect(() => {
    evaluateNow()
  }, [state, board, taskLocked, antigravity, queueState.phase, evaluateNow])

  // 连讲进行中时低频检查当前/后续卡片是否被删，避免模型静默思考期间漏掉删除事件
  useEffect(() => {
    if (queueState.phase === 'idle') return
    const timer = window.setInterval(() => evaluateNow(), ACTIVE_CARD_POLL_MS)
    return () => window.clearInterval(timer)
  }, [queueState.phase, evaluateNow])

  const start = useCallback(
    (count: number) => {
      if (queueRef.current.phase !== 'idle') return
      const currentHost = hostRef.current
      if (!currentHost) return
      const latestState = stateRef.current
      if (latestState.connection !== 'ready' || latestState.setupNeeded) {
        currentHost.onOpenAgent()
      }
      const cards = listProblemCards(currentHost.getElements())
      const selectedFrameId = currentHost.getSelectedFrameId()
      const check = evaluateQueueStart({
        board: boardRef.current,
        cards,
        selectedFrameId,
        count,
        connection: latestState.connection,
        setupNeeded: latestState.setupNeeded,
        vision: latestState.vision,
        busy: latestState.busy,
        taskLocked: taskLockedRef.current,
        knownRunIds: collectRunIds(latestState.items)
      })
      if (!check.ok) {
        commitQueue(createIdleQueueState(check.notice), false)
        return
      }
      currentHost.onOpenAgent()
      const nextToken = tokenRef.current + 1
      tokenRef.current = nextToken
      submitDispatchedRef.current = false
      commitQueue(check.state, false)
      void launchTarget(check.firstTarget, nextToken, boardRef.current, 1, check.state.targets.length, 0)
    },
    [commitQueue, launchTarget]
  )

  const stop = useCallback(() => {
    const current = queueRef.current
    if (current.phase === 'idle') return
    const inFlightSubmit = submitDispatchedRef.current
    const shouldCancelNow =
      stateRef.current.busy &&
      (current.phase === 'running' || current.phase === 'awaiting_run' || inFlightSubmit)
    tokenRef.current += 1
    // api.submit 正在主进程异步准备（state.busy 尚未推回 true）时先记账，等 submit 返回后补调 cancel()
    cancelPendingSubmitRef.current = inFlightSubmit && !shouldCancelNow
    const suffix = current.completedCount > 0 ? `（已完成 ${current.completedCount}/${current.targets.length} 道）` : ''
    commitQueue(createIdleQueueState({ kind: 'stopped', reason: 'queue_stopped', text: `已停止连讲${suffix}。` }), false)
    if (shouldCancelNow) void api.cancel().catch(() => undefined)
  }, [api, commitQueue])

  const notifyUserCancel = useCallback(() => {
    const current = queueRef.current
    if (current.phase === 'idle') return
    const target = current.targets[current.index]
    tokenRef.current += 1
    submitDispatchedRef.current = false
    const suffix = current.completedCount > 0 ? `（已完成 ${current.completedCount}/${current.targets.length} 道）` : ''
    const who = target ? `第 ${current.index + 1} 题（${target.ref} ${target.title}）` : '当前题目'
    commitQueue(
      createIdleQueueState({ kind: 'stopped', reason: 'user_stopped', text: `已手动停止${who}，连讲已停止${suffix}。` }),
      false
    )
  }, [commitQueue])

  const clearNotice = useCallback(() => {
    const current = queueRef.current
    if (current.phase !== 'idle' || !current.notice) return
    commitQueue(createIdleQueueState(null), false)
  }, [commitQueue])

  useEffect(() => {
    if (!host) return
    const ref = host.controlRef
    ref.current = { start, stop, clearNotice }
    return () => {
      if (ref.current?.start === start) ref.current = null
    }
  }, [host, start, stop, clearNotice])

  const snapshot = buildQueueSnapshot(queueState, {
    waitingApproval,
    vision: state.vision,
    connection: state.connection,
    setupNeeded: state.setupNeeded,
    agentBusy: state.busy,
    taskLocked
  })

  useEffect(() => {
    if (!host) return
    if (snapshotEqual(lastPublishedRef.current, snapshot)) return
    lastPublishedRef.current = snapshot
    host.onSnapshot(snapshot)
  })

  return { snapshot, stop, clearNotice, notifyUserCancel }
}
