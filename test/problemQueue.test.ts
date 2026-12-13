import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ProblemCardItem } from '../src/renderer/src/problemCards.ts'
import {
  buildQueueSnapshot,
  collectRunIds,
  evaluateQueueStart,
  evaluateQueueTransition,
  queueProgressText,
  type MinimalAgentItem,
  type ProblemQueueState
} from '../src/renderer/src/problemQueue.ts'

function mkCard(id: string, ref: string, title: string, explained = false): ProblemCardItem {
  return { id, ref, title, name: title, topics: [], wrongMarks: 0, review: null, explained, imageCount: 1, formulaCount: explained ? 1 : 0, x: 0, y: 0, width: 400, height: 150 }
}

function startSampleQueue(count = 3): ProblemQueueState {
  const cards = [
    mkCard('f1', 'F1', '例 1', false),
    mkCard('f2', 'F2', '例 2', false),
    mkCard('f3', 'F3', '例 3', false)
  ]
  const res = evaluateQueueStart({
    board: 'default',
    cards,
    selectedFrameId: null,
    count,
    connection: 'ready',
    setupNeeded: false,
    vision: true,
    busy: false,
    taskLocked: false,
    knownRunIds: ['r_old']
  })
  assert.equal(res.ok, true)
  return res.state
}

function mkItems(runs: MinimalAgentItem['runs'], id = 'item_1', board = 'default'): MinimalAgentItem[] {
  return [{ id, board, runs }]
}

test('evaluateQueueStart：拦截未配置、未连接、不支持看图、只读任务、忙与无未讲题', () => {
  const cards = [mkCard('f1', 'F1', '例 1', false), mkCard('f2', 'F2', '例 2', false)]
  const base = {
    board: 'default',
    cards,
    selectedFrameId: null,
    count: 3,
    connection: 'ready' as const,
    setupNeeded: false,
    vision: true,
    busy: false,
    taskLocked: false,
    knownRunIds: [] as string[]
  }

  const rSetup = evaluateQueueStart({ ...base, setupNeeded: true })
  assert.equal(rSetup.ok, false)
  assert.equal(rSetup.notice.reason, 'disconnected')

  const rOffline = evaluateQueueStart({ ...base, connection: 'offline' })
  assert.equal(rOffline.ok, false)
  assert.equal(rOffline.notice.reason, 'disconnected')

  const rVision = evaluateQueueStart({ ...base, vision: false })
  assert.equal(rVision.ok, false)
  assert.equal(rVision.notice.reason, 'no_vision')
  assert.match(rVision.notice.text, /不支持看图/)

  const rLocked = evaluateQueueStart({ ...base, taskLocked: true })
  assert.equal(rLocked.ok, false)
  assert.equal(rLocked.notice.reason, 'task_locked')

  const rBusy = evaluateQueueStart({ ...base, busy: true })
  assert.equal(rBusy.ok, false)
  assert.equal(rBusy.notice.reason, 'busy')

  const rDone = evaluateQueueStart({ ...base, cards: [mkCard('f1', 'F1', '例 1', true)] })
  assert.equal(rDone.ok, false)
  assert.equal(rDone.notice.reason, 'empty')

  const rOk = evaluateQueueStart(base)
  assert.equal(rOk.ok, true)
  assert.equal(rOk.firstTarget.frameId, 'f1')
  assert.equal(rOk.state.targets.length, 2)
  assert.equal(rOk.state.phase, 'submitting')
})

test('evaluateQueueTransition：正常连讲 3 道（含审批等待与 busy 落回保护）', () => {
  const live = new Set(['f1', 'f2', 'f3'])
  let q = startSampleQueue(3)

  // 1. 发出第 1 题 submit，run r1 出现且等待审批 -> noop + waitingApproval=true
  const t1 = evaluateQueueTransition(q, {
    board: 'default',
    connection: 'ready',
    vision: true,
    busy: true,
    taskLocked: false,
    activeItemId: 'item_1',
    items: mkItems([
      { id: 'r_old', status: 'completed', approvals: [] },
      { id: 'r1', status: 'running', approvals: [{ requestId: 'a1', name: 'canvas_draw', description: '', answered: false }] }
    ]),
    liveCardIds: live, explainedCardIds: live,
    antigravity: false,
    submitDispatched: true
  })
  assert.equal(t1.kind, 'noop')
  assert.equal(t1.waitingApproval, true)
  assert.equal(t1.state.phase, 'running')
  assert.equal(t1.state.activeRunId, 'r1')
  assert.equal(queueProgressText(t1.state, true), '连讲 1/3：例 1 · 等待审批')
  q = t1.state

  // 2. r1 变成 completed 但 busy 尚未落回 false -> 等一拍不抢跑
  const t2 = evaluateQueueTransition(q, {
    board: 'default',
    connection: 'ready',
    vision: true,
    busy: true,
    taskLocked: false,
    activeItemId: 'item_1',
    items: mkItems([
      { id: 'r_old', status: 'completed', approvals: [] },
      { id: 'r1', status: 'completed', approvals: [] }
    ]),
    liveCardIds: live, explainedCardIds: live,
    antigravity: false,
    submitDispatched: true
  })
  assert.equal(t2.kind, 'noop')

  // 3. busy 落回 false -> launch_next 第 2 题
  const t3 = evaluateQueueTransition(q, {
    board: 'default',
    connection: 'ready',
    vision: true,
    busy: false,
    taskLocked: false,
    activeItemId: 'item_1',
    items: mkItems([
      { id: 'r_old', status: 'completed', approvals: [] },
      { id: 'r1', status: 'completed', approvals: [] }
    ]),
    liveCardIds: live, explainedCardIds: live,
    antigravity: false,
    submitDispatched: true
  })
  assert.equal(t3.kind, 'launch_next')
  assert.equal(t3.target.frameId, 'f2')
  assert.equal(t3.state.index, 1)
  assert.equal(t3.state.completedCount, 1)
  assert.equal(collectRunIds(mkItems([{ id: 'r_old', status: 'completed', approvals: [] }, { id: 'r1', status: 'completed', approvals: [] }])).length, 2)
  q = t3.state

  // 4. 第 2 题完成 -> launch_next 第 3 题
  const t4 = evaluateQueueTransition(
    { ...q, phase: 'running', activeRunId: 'r2', knownRunIds: ['r_old', 'r1', 'r2'] },
    {
      board: 'default',
      connection: 'ready',
      vision: true,
      busy: false,
      taskLocked: false,
      activeItemId: 'item_1',
      items: mkItems([
        { id: 'r_old', status: 'completed', approvals: [] },
        { id: 'r1', status: 'completed', approvals: [] },
        { id: 'r2', status: 'completed', approvals: [] }
      ]),
      liveCardIds: live, explainedCardIds: live,
      antigravity: false,
      submitDispatched: true
    }
  )
  assert.equal(t4.kind, 'launch_next')
  assert.equal(t4.target.frameId, 'f3')
  assert.equal(t4.state.completedCount, 2)

  // 5. 第 3 题完成 -> done
  const t5 = evaluateQueueTransition(
    { ...t4.state, phase: 'running', activeRunId: 'r3', knownRunIds: ['r_old', 'r1', 'r2', 'r3'] },
    {
      board: 'default',
      connection: 'ready',
      vision: true,
      busy: false,
      taskLocked: false,
      activeItemId: 'item_1',
      items: mkItems([
        { id: 'r_old', status: 'completed', approvals: [] },
        { id: 'r1', status: 'completed', approvals: [] },
        { id: 'r2', status: 'completed', approvals: [] },
        { id: 'r3', status: 'completed', approvals: [] }
      ]),
      liveCardIds: live, explainedCardIds: live,
      antigravity: false,
      submitDispatched: true
    }
  )
  assert.equal(t5.kind, 'done')
  assert.equal(t5.state.phase, 'idle')
  assert.equal(t5.state.notice?.kind, 'done')
  assert.match(t5.state.notice?.text ?? '', /共讲完 3 道题/)
})

test('evaluateQueueTransition：各种停止条件（失败、Antigravity 429、停止、发新任务、切任务、切画板、删当前/下一张卡、失看图、断连、非 completed 状态）', () => {
  const live = new Set(['f1', 'f2', 'f3'])
  const runningQ: ProblemQueueState = {
    ...startSampleQueue(3),
    phase: 'running',
    index: 1,
    completedCount: 1,
    activeItemId: 'item_1',
    activeRunId: 'r2',
    knownRunIds: ['r_old', 'r1', 'r2']
  }
  const baseEnv = {
    board: 'default',
    connection: 'ready' as const,
    vision: true,
    busy: true,
    taskLocked: false,
    activeItemId: 'item_1',
    items: mkItems([
      { id: 'r_old', status: 'completed', approvals: [] },
      { id: 'r1', status: 'completed', approvals: [] },
      { id: 'r2', status: 'running', approvals: [] }
    ]),
    liveCardIds: live, explainedCardIds: live,
    antigravity: false,
    submitDispatched: true
  }

  const replyOnly = evaluateQueueTransition(runningQ, {
    ...baseEnv, busy: false, explainedCardIds: new Set(['f1']),
    items: mkItems([{ id: 'r2', status: 'completed', approvals: [] }])
  })
  assert.equal(replyOnly.kind, 'stop')
  assert.match(replyOnly.state.notice?.text ?? '', /未写入讲解/)

  // 普通 run 失败
  const sFail = evaluateQueueTransition(runningQ, {
    ...baseEnv,
    busy: false,
    items: mkItems([{ id: 'r2', status: 'failed', error: 'upstream 500', approvals: [] }])
  })
  assert.equal(sFail.kind, 'stop')
  assert.equal(sFail.reason, 'run_failed')
  assert.match(sFail.state.notice?.text ?? '', /upstream 500/)
  assert.match(sFail.state.notice?.text ?? '', /已完成 1\/3 道/)

  // Antigravity 预设 429 限流
  const s429 = evaluateQueueTransition(runningQ, {
    ...baseEnv,
    busy: false,
    antigravity: true,
    items: mkItems([{ id: 'r2', status: 'failed', error: 'HTTP 429 RESOURCE_EXHAUSTED', approvals: [] }])
  })
  assert.equal(s429.kind, 'stop')
  assert.equal(s429.reason, 'rate_limited')
  assert.match(s429.state.notice?.text ?? '', /429/)
  assert.match(s429.state.notice?.text ?? '', /Antigravity/)
  assert.match(s429.state.notice?.text ?? '', /模型下拉/)

  // 用户取消
  const sCancel = evaluateQueueTransition(runningQ, {
    ...baseEnv,
    busy: false,
    items: mkItems([{ id: 'r2', status: 'cancelled', approvals: [] }])
  })
  assert.equal(sCancel.kind, 'stop')
  assert.equal(sCancel.reason, 'user_stopped')

  // 用户在 running 期间发了别的任务（出现未知 run ID）
  const sForeign = evaluateQueueTransition(runningQ, {
    ...baseEnv,
    items: mkItems([
      { id: 'r2', status: 'completed', approvals: [] },
      { id: 'r_user_other', status: 'running', approvals: [] }
    ])
  })
  assert.equal(sForeign.kind, 'stop')
  assert.equal(sForeign.reason, 'user_task')

  // 用户在 prepareProblem 期间插队发了任务（submitDispatched=false）
  const sGapForeign = evaluateQueueTransition(startSampleQueue(3), {
    ...baseEnv,
    busy: true,
    submitDispatched: false,
    items: mkItems([
      { id: 'r_old', status: 'completed', approvals: [] },
      { id: 'r_gap', status: 'running', approvals: [] }
    ])
  })
  assert.equal(sGapForeign.kind, 'stop')
  assert.equal(sGapForeign.reason, 'user_task')

  // 用户切换任务（activeItemId 变化）
  const sSwitchTask = evaluateQueueTransition(runningQ, {
    ...baseEnv,
    activeItemId: 'item_2'
  })
  assert.equal(sSwitchTask.kind, 'stop')
  assert.equal(sSwitchTask.reason, 'user_task')

  // 切换画板
  const sBoard = evaluateQueueTransition(runningQ, { ...baseEnv, board: 'board-2' })
  assert.equal(sBoard.kind, 'stop')
  assert.equal(sBoard.reason, 'board_switched')

  // 当前卡片被删
  const sDelCur = evaluateQueueTransition(runningQ, { ...baseEnv, liveCardIds: new Set(['f1', 'f3']) })
  assert.equal(sDelCur.kind, 'stop')
  assert.equal(sDelCur.reason, 'card_deleted')
  assert.match(sDelCur.state.notice?.text ?? '', /例 2/)

  // 下一张卡片在推进前被删
  const sDelNext = evaluateQueueTransition(runningQ, {
    ...baseEnv,
    busy: false,
    liveCardIds: new Set(['f1', 'f2']),
    items: mkItems([{ id: 'r2', status: 'completed', approvals: [] }])
  })
  assert.equal(sDelNext.kind, 'stop')
  assert.equal(sDelNext.reason, 'card_deleted')
  assert.match(sDelNext.state.notice?.text ?? '', /例 3/)
  assert.match(sDelNext.state.notice?.text ?? '', /已完成 2\/3 道/)

  // 模型切为不支持看图
  const sNoVision = evaluateQueueTransition(runningQ, { ...baseEnv, vision: false })
  assert.equal(sNoVision.kind, 'stop')
  assert.equal(sNoVision.reason, 'no_vision')

  // 连接断开
  const sDisc = evaluateQueueTransition(runningQ, { ...baseEnv, connection: 'error' })
  assert.equal(sDisc.kind, 'stop')
  assert.equal(sDisc.reason, 'disconnected')

  // 非 completed 结束态（例如 needs_review / planned）
  const sReview = evaluateQueueTransition(runningQ, {
    ...baseEnv,
    busy: false,
    items: mkItems([{ id: 'r2', status: 'needs_review', approvals: [] }])
  })
  assert.equal(sReview.kind, 'stop')
  assert.equal(sReview.reason, 'unexpected_status')

  // buildQueueSnapshot 进度文案
  const snap = buildQueueSnapshot(runningQ, {
    waitingApproval: false,
    vision: true,
    connection: 'ready',
    setupNeeded: false,
    agentBusy: true,
    taskLocked: false
  })
  assert.equal(snap.active, true)
  assert.equal(snap.currentFrameId, 'f2')
  assert.equal(snap.currentIndex, 2)
  assert.equal(snap.total, 3)
  assert.equal(snap.progressText, '连讲 2/3：例 2')
})
