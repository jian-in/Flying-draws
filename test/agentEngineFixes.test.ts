import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentService } from '../src/main/agent.ts'
import { replyParts } from '../src/renderer/src/agentPanelHelpers.ts'
import type { AgentDeltaEvent, AgentState, AgentWorkItem } from '../src/shared/agent.ts'

async function makeTempHome(t: test.TestContext, prefix: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  return home
}

function makeFakeFuxiService(
  t: test.TestContext,
  home: string,
  requestImpl: (method: string, params: Record<string, unknown>) => Promise<unknown>
) {
  const service = new AgentService({ home, executable: () => { throw new Error('不应启动真实内核') }, mcpServers: {} })
  // 关的时候还会落一次盘：关完再删一遍，不在临时目录里留文件夹
  t.after(async () => {
    await service.close().catch(() => undefined)
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const live = service as unknown as {
    client: unknown
    acpClient: unknown
    sessionId: string
    board: string
    state: AgentState
    deferredEvents: Promise<void> | null
    onEvent(e: unknown): void
    onAcpUpdate(u: unknown): void
    onFuxiDisconnected(c: unknown, e: Error): void
    persist(): Promise<void>
  }
  live.client = {
    alive: true,
    stop: async () => undefined,
    request: requestImpl
  }
  return { service, live }
}

test('E1-10: 流式 delta 节流合并通过 delta 事件发送且不触发 snapshot()，结构化事件清除待发 delta', async t => {
  const home = await makeTempHome(t, 'fd-e1-10-stream-')
  const { service, live } = makeFakeFuxiService(t, home, async (method, params) => {
    if (method === 'workspace.open') {
      return { session_id: 's1', provider: 'p', model: 'm', setup_needed: false, vision: false, choices: [] }
    }
    if (method === 'run.start') return {}
    return { method, params }
  })

  await service.submit({
    board: 'default',
    goal: '写个总结',
    mode: 'direct',
    capture: { sceneJson: '{"elements":[]}', selectedIds: [], pngBase64: null }
  })

  const runId = service.snapshot().items[0].runs[0].id
  const itemId = service.snapshot().items[0].id

  let snapshotCalls = 0
  const origSnapshot = service.snapshot.bind(service)
  service.snapshot = () => {
    snapshotCalls++
    return origSnapshot()
  }

  const states: AgentState[] = []
  const deltas: AgentDeltaEvent[] = []
  service.on('state', (s: AgentState) => states.push(s))
  service.on('delta', (d: AgentDeltaEvent) => deltas.push(d))

  // 20ms 内连续发 20 次流式事件：不应触发 state 或 snapshot()
  for (let i = 0; i < 10; i++) {
    live.onEvent({ type: 'event', seq: i * 2 + 1, run_id: runId, req: 1, event: 'text_delta', data: { text: `字${i}` } })
    live.onEvent({ type: 'event', seq: i * 2 + 2, run_id: runId, req: 1, event: 'thinking_delta', data: { text: `思${i}` } })
  }
  live.onEvent({
    type: 'event',
    seq: 99,
    run_id: runId,
    req: 1,
    event: 'policy',
    data: { requests_used: 1, spent_tokens: 456, estimated_cost: 0.01 }
  })

  assert.equal(states.length, 0)
  assert.equal(snapshotCalls, 0)
  assert.equal(deltas.length, 0)

  await new Promise(resolve => setTimeout(resolve, 65))
  assert.equal(states.length, 0)
  assert.equal(snapshotCalls, 0)
  assert.equal(deltas.length, 1)
  assert.deepEqual(deltas[0], {
    board: 'default',
    itemId,
    runId,
    draft: '字0字1字2字3字4字5字6字7字8字9',
    thinkingDraft: '思0思1思2思3思4思5思6思7思8思9',
    telemetry: {
      contextTokens: 0,
      contextLimit: 0,
      cacheHitRate: null,
      cacheObservations: 0,
      requestsUsed: 1,
      spentTokens: 456,
      estimatedCost: 0.01
    }
  })

  // 发 text_delta 后立刻发结构化事件 assistant_message（未满 40ms），deltaTimer 应被清除不发出过期 delta
  live.onEvent({ type: 'event', seq: 100, run_id: runId, req: 1, event: 'text_delta', data: { text: '尾段' } })
  live.onEvent({ type: 'event', seq: 101, run_id: runId, req: 1, event: 'assistant_message', data: { message: { content: [{ type: 'text', text: '完整回复' }] } } })
  await new Promise(resolve => setTimeout(resolve, 65))

  assert.equal(deltas.length, 1, '结构化事件后不应补发过期 delta')
  assert.ok(states.length >= 1)

  live.onEvent({ type: 'event', seq: 102, run_id: runId, req: 1, event: 'run_finished', data: { outcome: { status: 'completed' } } })
  live.onEvent({ type: 'event', seq: 103, run_id: runId, req: 1, event: 'done', data: {} })
  while (service.snapshot().busy) await new Promise(resolve => setTimeout(resolve, 10))

  // 无活动 run 的空闲 context 事件走节流 state 兜底
  const beforeIdleStates = states.length
  live.onEvent({
    type: 'event',
    seq: 103,
    run_id: null,
    req: null,
    event: 'context',
    data: { max_tokens: 64_000, total_tokens: 1_234, cache_hit_rate: 0.5, cache_observations: 1 }
  })
  await new Promise(resolve => setTimeout(resolve, 65))
  assert.equal(states.length, beforeIdleStates + 1)
  assert.equal(states.at(-1)?.telemetry?.contextTokens, 1_234)
})

test('E2-01: Fuxi submit / execute 发送前失败回滚临时 run 与空 item，保留 planned 供重试', async t => {
  const home = await makeTempHome(t, 'fd-e2-01-fuxi-')
  let failStart = true
  let failExec = true
  const { service, live } = makeFakeFuxiService(t, home, async method => {
    if (method === 'workspace.open') {
      return { session_id: 's1', provider: 'p', model: 'm', setup_needed: false, vision: false, choices: [] }
    }
    if (method === 'run.start') {
      if (failStart) throw new Error('start boom')
      return {}
    }
    if (method === 'run.execute_plan') {
      if (failExec) throw new Error('exec boom')
      return {}
    }
    return {}
  })

  // 1) 新建任务时 run.start 在发送前报错：不留失败 run，也不留空 item
  await assert.rejects(
    service.submit({
      board: 'default',
      goal: '拟计划',
      mode: 'plan',
      capture: { sceneJson: '{"elements":[]}', selectedIds: [], pngBase64: null }
    }),
    /start boom/
  )
  assert.equal(service.snapshot().items.length, 0)
  assert.equal(service.snapshot().activeItemId, null)
  assert.equal(service.snapshot().busy, false)

  // 2) 重试成功生成 planned
  failStart = false
  await service.submit({
    board: 'default',
    goal: '拟计划',
    mode: 'plan',
    capture: { sceneJson: '{"elements":[]}', selectedIds: [], pngBase64: null }
  })
  const planRunId = service.snapshot().items[0].runs[0].id
  live.onEvent({ type: 'event', seq: 1, run_id: planRunId, req: 1, event: 'plan_prepared', data: { text: '1. 做A' } })
  live.onEvent({ type: 'event', seq: 2, run_id: planRunId, req: 1, event: 'run_finished', data: { outcome: { status: 'completed' } } })
  live.onEvent({ type: 'event', seq: 3, run_id: planRunId, req: 1, event: 'done', data: {} })
  if (live.deferredEvents) await live.deferredEvents
  assert.equal(service.snapshot().items[0].runs.at(-1)?.status, 'planned')

  // 3) execute() 时 run.execute_plan 报错：回滚临时 execute run，planned 保留且可立即重试
  await assert.rejects(service.execute('补充说明'), /exec boom/)
  assert.equal(service.snapshot().items[0].runs.length, 1)
  assert.equal(service.snapshot().items[0].runs[0].status, 'planned')
  assert.equal(service.snapshot().busy, false)

  failExec = false
  await service.execute('补充说明')
  assert.equal(service.snapshot().items[0].runs.length, 2)
  assert.equal(service.snapshot().items[0].runs[1].mode, 'execute')
  assert.equal(service.snapshot().items[0].runs[1].status, 'running')
  assert.equal(service.snapshot().items[0].runs[0].status, 'completed', '已经开始执行的计划不再等确认')
})

test('Fuxi 准备期间点停止：不发 run.start，也不给内核发一条停不住的 run.cancel；发出去以后的停止照常转给内核', async t => {
  const home = await makeTempHome(t, 'fd-fuxi-stop-early-')
  const sent: string[] = []
  const { service, live } = makeFakeFuxiService(t, home, async method => {
    sent.push(method)
    if (method === 'workspace.open') return { session_id: 's1', provider: 'p', model: 'm', setup_needed: false, vision: false, choices: [] }
    return {}
  })
  const submit = () => service.submit({ board: 'default', goal: '改文件', mode: 'direct', capture: { sceneJson: '{"elements":[]}', selectedIds: [], pngBase64: null } })
  const inner = live as unknown as { beginBaseline(run: unknown, cwd: string): Promise<void> }
  const original = inner.beginBaseline.bind(service)
  inner.beginBaseline = async (run, cwd) => {
    await service.cancel()
    await original(run, cwd)
  }
  await submit()
  assert.equal(service.snapshot().items[0].runs[0].status, 'cancelled')
  assert.equal(service.snapshot().busy, false)
  assert.equal(sent.some(method => method.startsWith('run.')), false)

  inner.beginBaseline = original
  await submit()
  await service.cancel()
  assert.deepEqual(sent.filter(method => method.startsWith('run.')), ['run.start', 'run.cancel'])
})

test('E2-02: Fuxi run_finished（cancelled / failed）保留已流式输出的 draft 到 reply', async t => {
  const home = await makeTempHome(t, 'fd-e2-02-flush-')
  await mkdir(join(home, 'agent'), { recursive: true })
  const item: AgentWorkItem = {
    id: 'w1',
    board: 'default',
    cwd: home,
    sessionId: 's1',
    title: '草稿测试',
    runs: [
      { id: 'r-cancel', mode: 'direct', status: 'running', goal: 'g1', startedAt: '2026-11-27', reply: '', draft: '', tools: [], approvals: [] },
      { id: 'r-fail', mode: 'direct', status: 'running', goal: 'g2', startedAt: '2026-11-27', reply: '已有前文', draft: '', tools: [], approvals: [] }
    ]
  }
  await writeFile(join(home, 'agent', 'work-items.json'), JSON.stringify({ version: 1, items: [item] }))
  const { service, live } = makeFakeFuxiService(t, home, async () => ({}))
  for (const r of live.state.items[0].runs) r.status = 'running'

  live.onEvent({ type: 'event', seq: 1, run_id: 'r-cancel', req: 1, event: 'text_delta', data: { text: '部分回复A' } })
  live.onEvent({ type: 'event', seq: 2, run_id: 'r-cancel', req: 1, event: 'thinking_delta', data: { text: '部分思考A' } })
  live.onEvent({ type: 'event', seq: 3, run_id: 'r-cancel', req: 1, event: 'run_finished', data: { outcome: { status: 'cancelled' } } })

  const rCancel = service.snapshot().items[0].runs[0]
  assert.equal(rCancel.status, 'cancelled')
  assert.equal(rCancel.reply, '部分回复A')
  assert.equal(rCancel.draft, '')
  assert.equal(rCancel.thinking, '部分思考A')
  assert.equal(rCancel.thinkingDraft, '')

  live.onEvent({ type: 'event', seq: 4, run_id: 'r-fail', req: 2, event: 'text_delta', data: { text: '半截追加' } })
  live.onEvent({ type: 'event', seq: 5, run_id: 'r-fail', req: 2, event: 'run_finished', data: { error: '模型出错', outcome: { status: 'failed' } } })

  const rFail = service.snapshot().items[0].runs[1]
  assert.equal(rFail.status, 'failed')
  assert.equal(rFail.reply, '已有前文\n\n半截追加')
  assert.equal(rFail.draft, '')
})

test('E2-07: workspaceWarning 不串联到健康画板/任务；sessionId 校验先于 closeSession 和 planned 中断', async t => {
  const home = await makeTempHome(t, 'fd-e2-07-ws-')
  const wsGood = join(home, 'ws-good')
  const wsMissing = join(home, 'ws-missing')
  await mkdir(wsGood, { recursive: true })
  await mkdir(join(home, 'agent'), { recursive: true })

  const plannedItem: AgentWorkItem = {
    id: 'w-good',
    board: 'b2',
    cwd: wsGood,
    sessionId: 's-good',
    title: '健康任务',
    runs: [{ id: 'r-plan', mode: 'plan', status: 'planned', goal: '计划', startedAt: '2026-11-27', reply: '', draft: '', plan: '1. x', tools: [], approvals: [] }]
  }
  await writeFile(join(home, 'agent', 'work-items.json'), JSON.stringify({ version: 1, items: [plannedItem] }))

  let returnMissingSessionId = false
  const { service, live } = makeFakeFuxiService(t, home, async method => {
    if (method === 'workspace.open') {
      if (returnMissingSessionId) return { provider: 'p', model: 'm', setup_needed: false, vision: false, choices: [] }
      return { session_id: 's-ok', provider: 'p', model: 'm', setup_needed: false, vision: false, choices: [] }
    }
    return {}
  })

  // 先在 b1 触发目录不存在警告
  await service.connect('b1', { cwd: wsMissing })
  assert.match(service.snapshot().workspaceWarning ?? '', /原工作目录已不存在/)

  // 切到健康画板 b2 / 打开健康任务：警告必须清零
  await service.openTask('w-good')
  assert.equal(service.snapshot().workspaceWarning, undefined)

  // Fuxi workspace.open 缺失 / 空 session_id 时在 try 外校验失败，不把 planned 标成 interrupted
  live.state.items[0].runs[0].status = 'planned'
  live.state.items[0].runs[0].error = undefined
  returnMissingSessionId = true
  await assert.rejects(service.newTask('b2'), /内核未返回会话 ID/)
  assert.equal(service.snapshot().connection, 'error')
  assert.equal(service.snapshot().items[0].runs[0].status, 'planned')
  assert.equal(service.snapshot().items[0].runs[0].error, undefined)

  // ACP newSession 返回空 sessionId 时，不得调用 closeSession(prevSession) 也不得中断 planned
  const closedSessions: string[] = []
  live.state.engine = 'acp'
  live.client = null
  live.sessionId = 's-prev'
  live.state.items[0].runs[0].status = 'planned'
  live.state.items[0].runs[0].error = undefined
  live.acpClient = {
    alive: true,
    initialized: { protocolVersion: 1 },
    stop: async () => true,
    closeSession: async (sid: string) => { closedSessions.push(sid) },
    newSession: async () => ({ sessionId: '' })
  }
  await assert.rejects(service.newTask('b2'), /ACP 服务未返回会话 ID/)
  assert.deepEqual(closedSessions, [], '无效 sessionId 不应先关闭旧会话')
  assert.equal(service.snapshot().connection, 'error')
  assert.equal(service.snapshot().items[0].runs[0].status, 'planned')
  assert.equal(service.snapshot().items[0].runs[0].error, undefined)

  // deleteTask 触发 openWorkspace 返回空 session_id 时，同样置 connection='error' 且保留剩余任务的 planned
  live.state.engine = 'fuxi'
  live.acpClient = null
  live.client = {
    alive: true,
    stop: async () => undefined,
    request: async (method: string) => {
      if (method === 'workspace.open') return { session_id: '', provider: 'p', model: 'm', setup_needed: false, vision: false, choices: [] }
      return {}
    }
  }
  live.state.items.push({
    id: 'w-del',
    board: 'b2',
    cwd: wsGood,
    sessionId: 's-del',
    title: '待删除任务',
    runs: [{ id: 'r-del', mode: 'direct', status: 'completed', goal: 'done', startedAt: '2026-11-27', reply: 'ok', draft: '', tools: [], approvals: [] }]
  })
  live.state.activeItemId = 'w-del'
  live.state.connection = 'ready'
  await assert.rejects(service.deleteTask('w-del'), /内核未返回会话 ID/)
  assert.equal(service.snapshot().connection, 'error')
  assert.match(service.snapshot().error ?? '', /内核未返回会话 ID/)
  assert.equal(service.snapshot().items[0].runs[0].status, 'planned')
  assert.equal(service.snapshot().items[0].runs[0].error, undefined)
})

test('E2-09: Fuxi done 等待 run_finished 落盘完再放开 busy；断线不覆盖正在收尾的 run', async t => {
  const home = await makeTempHome(t, 'fd-e2-09-persist-')
  await mkdir(join(home, 'agent'), { recursive: true })
  const item: AgentWorkItem = {
    id: 'w1',
    board: 'default',
    cwd: home,
    sessionId: 's1',
    title: '收尾顺序',
    runs: [
      { id: 'r1', mode: 'direct', status: 'running', goal: 'g1', startedAt: '2026-11-27', reply: '', draft: '', tools: [], approvals: [] },
      { id: 'r2', mode: 'direct', status: 'running', goal: 'g2', startedAt: '2026-11-27', reply: '', draft: '', tools: [], approvals: [] }
    ]
  }
  await writeFile(join(home, 'agent', 'work-items.json'), JSON.stringify({ version: 1, items: [item] }))

  const { service, live } = makeFakeFuxiService(t, home, async () => ({}))
  for (const r of live.state.items[0].runs) r.status = 'running'
  const livePrivate = service as unknown as { persist(): Promise<void> }
  const origPersist = livePrivate.persist.bind(service)
  let releasePersist: (() => void) | null = null
  let persistHold = false
  livePrivate.persist = async () => {
    if (persistHold) {
      await new Promise<void>(resolve => { releasePersist = resolve })
    }
    return origPersist()
  }

  // 1) run_finished 落盘未完时收到 done：busy 必须保持 true 直到磁盘已写入 completed
  live.state.busy = true
  persistHold = true
  live.onEvent({ type: 'event', seq: 1, run_id: 'r1', req: 1, event: 'run_finished', data: { outcome: { status: 'completed' } } })
  live.onEvent({ type: 'event', seq: 2, run_id: 'r1', req: 1, event: 'done', data: {} })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(service.snapshot().busy, true, 'persist 完成前 busy 不能放开')

  const recordsPath = join(home, 'agent', 'work-items.json')
  let diskStatusAtRelease: string | undefined
  service.on('state', (s: AgentState) => {
    if (!s.busy && !diskStatusAtRelease) {
      void readFile(recordsPath, 'utf8').then(raw => {
        diskStatusAtRelease = (JSON.parse(raw).items[0].runs[0] as { status: string }).status
      })
    }
  })

  persistHold = false
  releasePersist!()
  while (service.snapshot().busy) await new Promise(resolve => setTimeout(resolve, 10))
  const saved = JSON.parse(await readFile(recordsPath, 'utf8')).items[0].runs[0]
  assert.equal(saved.status, 'completed')

  // 2) run_finished 正在持久化（fuxiFinishingPersists）时内核断线：r2 应保持 completed 而非被标成 interrupted
  live.state.busy = true
  persistHold = true
  live.onEvent({ type: 'event', seq: 3, run_id: 'r2', req: 2, event: 'run_finished', data: { outcome: { status: 'completed' } } })
  await new Promise(resolve => setTimeout(resolve, 10))
  live.onFuxiDisconnected(live.client, new Error('突然断线'))
  assert.equal(service.snapshot().items[0].runs[1].status, 'completed', '正在收尾的 run 不应被断线改写为 interrupted')
  assert.equal(service.snapshot().busy, true, 'fuxiFinishingPersists 结束前 busy 仍保持')

  persistHold = false
  releasePersist!()
  while (service.snapshot().busy) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(service.snapshot().items[0].runs[1].status, 'completed')

  // 3) run_finished 还在 deferredEvents 里等 imageWrites 时内核断线：同样不能被 interruptRuns 改写
  const liveWrites = live as unknown as { imageWrites: Set<Promise<void>> }
  live.state.items[0].runs.push({
    id: 'r3', mode: 'direct', status: 'running', goal: 'g3', startedAt: '2026-11-27', reply: '', draft: '', tools: [], approvals: []
  })
  let releaseWrite!: () => void
  const writePromise = new Promise<void>(resolve => { releaseWrite = resolve })
  liveWrites.imageWrites.add(writePromise)
  live.state.busy = true
  live.client = { alive: true, stop: async () => undefined, request: async () => ({}) }
  live.onEvent({ type: 'event', seq: 4, run_id: 'r3', req: 3, event: 'run_finished', data: { outcome: { status: 'completed' } } })
  live.onFuxiDisconnected(live.client, new Error('写图期间断线'))
  assert.equal(service.snapshot().items[0].runs[2].status, 'running', 'deferredEvents 中的 run 不应被标成 interrupted')
  assert.equal(service.snapshot().busy, true)

  liveWrites.imageWrites.delete(writePromise)
  releaseWrite()
  while (service.snapshot().busy) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(service.snapshot().items[0].runs[2].status, 'completed')
})

test('E2-14: approve() 并发锁拒绝重入并在失败后可重试；ACP 无 toolCallId 的工具调用可正确更新同一条记录', async t => {
  const home = await makeTempHome(t, 'fd-e2-14-engine-')
  await mkdir(join(home, 'agent'), { recursive: true })
  const item: AgentWorkItem = {
    id: 'w1',
    board: 'default',
    cwd: home,
    sessionId: 's1',
    title: '审批与工具',
    runs: [{
      id: 'r1',
      mode: 'direct',
      status: 'running',
      goal: 'g',
      startedAt: '2026-11-27',
      reply: '',
      draft: '',
      tools: [],
      approvals: [{ requestId: 'req1', name: 'pwsh', description: '操作预览：pwsh: ls', preview: 'ls', answered: false }]
    }]
  }
  await writeFile(join(home, 'agent', 'work-items.json'), JSON.stringify({ version: 1, items: [item] }))

  let releaseApproval: (() => void) | null = null
  let shouldFailApproval = true
  let rpcCount = 0
  const { service, live } = makeFakeFuxiService(t, home, async method => {
    if (method === 'approval.respond') {
      rpcCount++
      await new Promise<void>(resolve => { releaseApproval = resolve })
      if (shouldFailApproval) throw new Error('rpc temporary fail')
      return {}
    }
    return {}
  })

  live.state.activeItemId = 'w1'
  live.state.busy = true
  live.state.items[0].runs[0].status = 'running'
  live.state.items[0].runs[0].approvals[0].answered = false

  const first = service.approve('req1', true, true)
  await new Promise(resolve => setTimeout(resolve, 10))
  await assert.rejects(service.approve('req1', true, true), /正在处理/)
  assert.equal(rpcCount, 1)

  releaseApproval!()
  await assert.rejects(first, /rpc temporary fail/)
  assert.equal(service.snapshot().items[0].runs[0].approvals[0].answered, false)

  // 失败后锁释放，可重试成功并记住规则
  shouldFailApproval = false
  const second = service.approve('req1', true, true)
  await new Promise(resolve => setTimeout(resolve, 10))
  releaseApproval!()
  await second
  assert.equal(service.snapshot().items[0].runs[0].approvals[0].answered, true)
  assert.equal(service.snapshot().items[0].allowedCommands?.length, 1)

  // ACP 无 toolCallId 的连续 tool_call + tool_call_update
  live.state.engine = 'acp'
  live.state.items[0].runs.push({
    id: 'r-acp',
    mode: 'direct',
    status: 'running',
    goal: 'acp',
    startedAt: '2026-11-27',
    reply: '',
    draft: '',
    tools: [],
    approvals: []
  })
  const liveAcp = live as unknown as { activeAcpRunId: string | null }
  liveAcp.activeAcpRunId = 'r-acp'
  live.sessionId = 's-acp'

  live.onAcpUpdate({ sessionId: 's-acp', update: { sessionUpdate: 'tool_call', title: 'read_file', rawInput: { path: 'a.ts' } } })
  live.onAcpUpdate({ sessionId: 's-acp', update: { sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: 'ok-1' } })
  live.onAcpUpdate({ sessionId: 's-acp', update: { sessionUpdate: 'tool_call', title: 'edit_file', rawInput: { path: 'b.ts' } } })
  live.onAcpUpdate({ sessionId: 's-acp', update: { sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: 'ok-2' } })

  const tools = service.snapshot().items[0].runs[1].tools
  assert.equal(tools.length, 2)
  assert.deepEqual(tools.map(x => [x.name, x.status, x.result]), [
    ['read_file', 'completed', 'ok-1'],
    ['edit_file', 'completed', 'ok-2']
  ])
})

test('工作目录按画板记忆，同板新任务沿用，跨板可以主动选择同一目录', async t => {
  const home = await makeTempHome(t, 'fd-board-cwd-')
  const { service } = makeFakeFuxiService(t, home, async () => ({ session_id: 's', setup_needed: false }))
  const project = join(home, 'shared')
  await mkdir(project)
  await service.setWorkspace('A', project)
  const selected = service.snapshot().workspace
  await service.connect('B')
  assert.notEqual(service.snapshot().workspace, selected)
  await service.connect('A')
  assert.equal(service.snapshot().workspace, selected)
  await service.newTask('A')
  assert.equal(service.snapshot().workspace, selected)
  await service.setWorkspace('B', project)
  assert.equal(service.snapshot().workspace, selected)
})

test('快照没有差异时仍保留工具明确报告的写入文件', async t => {
  const home = await makeTempHome(t, 'fd-ignored-')
  const { service, live } = makeFakeFuxiService(t, home, async () => ({ session_id: 's', setup_needed: false }))
  await service.submit({ board: 'default', goal: '修改', mode: 'direct', capture: { sceneJson: '{"elements":[]}', selectedIds: [], pngBase64: null } })
  const run = live.state.items[0].runs[0]
  run.tools.push({ id: 't', name: 'edit_file', input: '{"path":"dist/a.txt"}', status: 'completed' })
  await mkdir(join(live.state.workspace, 'dist'))
  await writeFile(join(live.state.workspace, 'dist', 'a.txt'), 'changed')
  live.onEvent({ type: 'event', seq: 1, run_id: run.id, req: 1, event: 'run_finished', data: { outcome: { status: 'completed' } } })
  live.onEvent({ type: 'event', seq: 2, run_id: run.id, req: 1, event: 'done', data: {} })
  await live.deferredEvents
  assert.equal(run.roundChanges?.total, 0)
  assert.equal(run.changedFiles, undefined)
  assert.deepEqual(run.reportedWrites, ['a.txt'])
})

test('E2-09 (roundDiffs): run.baseline 活跃时 run_finished + done 连续到达，仍等待 persist() 落盘后才放开 busy', async t => {
  const home = await makeTempHome(t, 'fd-e2-09-baseline-')
  const repo = join(home, 'repo')
  await mkdir(repo, { recursive: true })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'init', '-q'], { cwd: repo })
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repo })
  await writeFile(join(repo, 'a.txt'), 'v1\n')
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init'], { cwd: repo })

  const { service, live } = makeFakeFuxiService(t, home, async method => {
    if (method === 'workspace.open') {
      return { session_id: 's1', provider: 'p', model: 'm', setup_needed: false, vision: false, choices: [] }
    }
    if (method === 'run.start') return {}
    return {}
  })

  await service.setWorkspace('default', repo)
  await service.submit({
    board: 'default',
    goal: '修改文件',
    mode: 'direct',
    capture: { sceneJson: '{"elements":[]}', selectedIds: [], pngBase64: null }
  })
  const run = service.snapshot().items[0].runs[0]
  assert.ok(run.baseline, 'direct 模式应记录本轮基线快照')

  await writeFile(join(repo, 'a.txt'), 'v2\n')

  const livePrivate = service as unknown as { persist(): Promise<void> }
  const origPersist = livePrivate.persist.bind(service)
  let releasePersist: (() => void) | null = null
  let persistEntered = false
  let persistHold = true
  livePrivate.persist = async () => {
    persistEntered = true
    if (persistHold) {
      await new Promise<void>(resolve => { releasePersist = resolve })
    }
    return origPersist()
  }

  live.onEvent({ type: 'event', seq: 1, run_id: run.id, req: 1, event: 'run_finished', data: { outcome: { status: 'completed' } } })
  live.onEvent({ type: 'event', seq: 2, run_id: run.id, req: 1, event: 'done', data: {} })

  const deadline = Date.now() + 5_000
  while (!persistEntered && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(persistEntered, true, 'roundDiffs 结算后应进入 persist()')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(service.snapshot().busy, true, 'persist() 完成前 done 不得提前把 busy 置为 false')

  persistHold = false
  releasePersist!()
  while (service.snapshot().busy) await new Promise(resolve => setTimeout(resolve, 10))

  const recordsPath = join(home, 'agent', 'work-items.json')
  const savedRun = JSON.parse(await readFile(recordsPath, 'utf8')).items[0].runs[0]
  assert.equal(savedRun.status, 'completed')
  assert.equal(savedRun.roundChanges?.files?.[0]?.path, 'a.txt')
})

test('E1-10 (ACP): finishAcpRun 在 flushDrafts 时清除 deltaTimer，异步 persist 期间不发出空 draft delta', async t => {
  const home = await makeTempHome(t, 'fd-e1-10-acp-')
  const ws = join(home, 'ws')
  await mkdir(ws, { recursive: true })
  const { service, live } = makeFakeFuxiService(t, home, async () => ({}))
  live.client = null
  live.state.engine = 'acp'
  live.state.workspace = ws
  live.state.connection = 'ready'
  live.state.setupNeeded = false
  live.state.provider = 'acp'
  live.state.model = 'm'
  live.board = 'default'
  live.sessionId = 's-acp'

  let resolvePrompt!: (v: { stopReason: string }) => void
  live.acpClient = {
    alive: true,
    initialized: { protocolVersion: 1 },
    stop: async () => true,
    closeSession: async () => undefined,
    prompt: async () => await new Promise<{ stopReason: string }>(resolve => { resolvePrompt = resolve })
  }

  const deltas: AgentDeltaEvent[] = []
  service.on('delta', (d: AgentDeltaEvent) => deltas.push(d))

  const livePrivate = service as unknown as { persist(): Promise<void> }
  const origPersist = livePrivate.persist.bind(service)
  let delayPersist = false
  livePrivate.persist = async () => {
    if (delayPersist) await new Promise(resolve => setTimeout(resolve, 80))
    return origPersist()
  }

  await service.submit({
    board: 'default',
    goal: 'ACP 流式测试',
    mode: 'direct',
    capture: { sceneJson: '{"elements":[]}', selectedIds: [], pngBase64: null }
  })

  // 发送流式片段后立即结束 prompt，同时让 finishAcpRun 的 persist 耗时 >60ms（超过 40ms deltaTimer）
  delayPersist = true
  live.onAcpUpdate({
    sessionId: 's-acp',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP 流式回复' } }
  })
  resolvePrompt({ stopReason: 'end_turn' })

  while (service.snapshot().busy) await new Promise(resolve => setTimeout(resolve, 10))

  const staleEmptyDeltas = deltas.filter(d => d.draft === '')
  assert.deepEqual(staleEmptyDeltas, [], 'finishAcpRun 期间不得发出过期空 draft delta')
  const finishedRun = service.snapshot().items[0].runs[0]
  assert.equal(finishedRun.status, 'completed')
  assert.equal(finishedRun.reply, 'ACP 流式回复')
  assert.equal(finishedRun.draft, '')
})

test('E2-07: openTask(missingItem) 后切到 board-b（ACP 与 Fuxi）不串联 readOnlyTask 的丢失目录 warning', async t => {
  const expectedWorkspace = (home: string, board: string) =>
    join(home, 'agent', 'workspaces', createHash('sha256').update(board).digest('hex').slice(0, 16))

  // 1) ACP 模式：openTask(missing-acp) -> connect('board-b')
  {
    const home = await makeTempHome(t, 'fd-e2-07-ro-acp-')
    const wsMissing = join(home, 'does-not-exist-acp')
    await mkdir(join(home, 'agent'), { recursive: true })
    const item: AgentWorkItem = {
      id: 'missing-acp',
      board: 'default',
      cwd: wsMissing,
      sessionId: 'old-acp-sess',
      engine: 'acp',
      acpPreset: 'antigravity',
      title: '丢失目录 ACP 任务',
      runs: []
    }
    await writeFile(join(home, 'agent', 'work-items.json'), JSON.stringify({ version: 1, items: [item] }))
    await writeFile(join(home, 'agent', 'host-settings.json'), JSON.stringify({ engine: 'acp', acpPreset: 'antigravity' }))

    const { service, live } = makeFakeFuxiService(t, home, async () => ({}))
    live.client = null
    live.acpClient = {
      alive: true,
      initialized: { protocolVersion: 1 },
      stop: async () => true,
      closeSession: async () => undefined,
      newSession: async () => ({ sessionId: 'new-acp-b' })
    }

    await service.openTask('missing-acp')
    assert.equal(service.snapshot().readOnlyTask?.itemId, 'missing-acp')
    assert.equal(service.snapshot().workspace, wsMissing)

    await service.connect('board-b')
    const snap = service.snapshot()
    assert.equal(snap.connection, 'ready')
    assert.equal(snap.readOnlyTask, undefined)
    assert.equal(snap.workspaceWarning, undefined)
    assert.equal(snap.workspace, expectedWorkspace(home, 'board-b'))
  }

  // 2) Fuxi 模式：openTask(missing-fuxi) -> connect('board-b')
  {
    const home = await makeTempHome(t, 'fd-e2-07-ro-fuxi-')
    const wsMissing = join(home, 'does-not-exist-fuxi')
    await mkdir(join(home, 'agent'), { recursive: true })
    const item: AgentWorkItem = {
      id: 'missing-fuxi',
      board: 'default',
      cwd: wsMissing,
      sessionId: 'old-fuxi-sess',
      engine: 'fuxi',
      title: '丢失目录 Fuxi 任务',
      runs: []
    }
    await writeFile(join(home, 'agent', 'work-items.json'), JSON.stringify({ version: 1, items: [item] }))

    const { service } = makeFakeFuxiService(t, home, async method => {
      if (method === 'workspace.open') {
        return { session_id: 'new-fuxi-b', provider: 'p', model: 'm', setup_needed: false, vision: false, choices: [] }
      }
      return {}
    })

    await service.openTask('missing-fuxi')
    assert.equal(service.snapshot().readOnlyTask?.itemId, 'missing-fuxi')
    assert.equal(service.snapshot().workspace, wsMissing)

    await service.connect('board-b')
    const snap = service.snapshot()
    assert.equal(snap.connection, 'ready')
    assert.equal(snap.readOnlyTask, undefined)
    assert.equal(snap.workspaceWarning, undefined)
    assert.equal(snap.workspace, expectedWorkspace(home, 'board-b'))
  }
})

const say = (goal: string) => ({ board: 'default', goal, capture: { sceneJson: '{"elements":[]}', selectedIds: [] as string[], pngBase64: null } })
const opened = { session_id: 's1', provider: 'p', model: 'm', setup_needed: false, vision: false, choices: [] }

test('Fuxi 插话：内核支持时留在同一轮，原要求一起带上，等着点头的操作按拒绝处理，插话排在已有回复后面', async t => {
  const home = await makeTempHome(t, 'fd-fuxi-steer-')
  const sent: { method: string; params: Record<string, unknown> }[] = []
  const { service, live } = makeFakeFuxiService(t, home, async (method, params) => {
    sent.push({ method, params })
    return method === 'workspace.open' ? opened : {}
  })
  ;(live.client as { canSteer: boolean }).canSteer = true
  await service.submit({ ...say('画一个圆'), mode: 'direct' })
  const run = () => service.snapshot().items[0].runs.at(-1)!
  const runId = run().id
  const emit = (event: string, data: Record<string, unknown>) => live.onEvent({ type: 'event', seq: 1, run_id: runId, req: 1, event, data })
  emit('text_delta', { text: '先画一个' })
  emit('approval_request', { request_id: 'a1', id: 't1', name: 'canvas_draw', description: '画圆' })

  await service.interject(say('改成方的'))
  const steer = sent.find(item => item.method === 'run.steer')!
  assert.equal(steer.params.run_id, runId)
  assert.match(String(steer.params.text), /^改成方的\n/)
  assert.match(String(steer.params.text), /原来的要求：「画一个圆」/)
  assert.deepEqual(sent.find(item => item.method === 'approval.respond')?.params, { request_id: 'a1', decision: 'reject' })
  assert.equal(sent.some(item => item.method === 'run.cancel'), false)
  // 同一批里排在后面的操作也不再弹出来问
  emit('approval_request', { request_id: 'a2', id: 't2', name: 'canvas_draw', description: '再画一个圆' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent.at(-1), { method: 'approval.respond', params: { request_id: 'a2', decision: 'reject' } })
  assert.equal(run().approvals.every(approval => approval.answered), true)
  assert.deepEqual(run().interjections, [{ text: '改成方的' }])
  assert.equal(service.snapshot().busy, true)

  emit('assistant_message', { message: { role: 'assistant', content: [{ type: 'text', text: '先画一个' }] } })
  emit('steer_accepted', { text: '…' })
  emit('assistant_message', { message: { role: 'assistant', content: [{ type: 'text', text: '好，改成方的。' }] } })
  assert.equal(service.snapshot().items[0].runs.length, 1)
  assert.deepEqual(replyParts(run()), [
    { kind: 'reply', text: '先画一个' }, { kind: 'said', text: '改成方的' }, { kind: 'reply', text: '好，改成方的。' }
  ])

  // 听到之后恢复正常询问
  emit('approval_request', { request_id: 'a3', id: 't3', name: 'canvas_draw', description: '画方块' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(run().approvals.at(-1)?.answered, false)

  // 没来得及听到就结束：记成没送到
  await service.interject(say('再大一点'))
  emit('steer_rejected', { text: '…', message: '任务已结束' })
  assert.deepEqual(run().interjections?.at(-1), { text: '再大一点', undelivered: true })
})

test('Fuxi 插话：旧内核停下这一轮，收尾后续接原任务；任务恰好自己结束就当下一条发；等收尾时点停止就不发', async t => {
  const home = await makeTempHome(t, 'fd-fuxi-steer-old-')
  const sent: { method: string; params: Record<string, unknown> }[] = []
  let onCancel: (runId: string) => void = () => undefined
  let onSteer: () => void = () => undefined
  const { service, live } = makeFakeFuxiService(t, home, async (method, params) => {
    sent.push({ method, params })
    if (method === 'run.cancel') onCancel(String(params.run_id))
    if (method === 'run.steer') { onSteer(); throw new Error('这个 run 没有在运行') }
    return method === 'workspace.open' ? opened : {}
  })
  const run = () => service.snapshot().items[0].runs.at(-1)!
  const finish = (runId: string, status: string) => {
    live.onEvent({ type: 'event', seq: 1, run_id: runId, req: 1, event: 'run_finished', data: { task_id: 'task-1', outcome: { status } } })
    live.onEvent({ type: 'event', seq: 2, run_id: runId, req: 1, event: 'done', data: {} })
  }
  const last = () => sent.filter(item => item.method.startsWith('run.')).at(-1)!

  await service.submit({ ...say('画一个圆'), mode: 'direct' })
  onCancel = runId => { setTimeout(() => finish(runId, 'cancelled'), 20) }
  await service.interject(say('改成方的'))
  assert.equal(service.snapshot().items[0].runs[0].status, 'cancelled')
  assert.equal(last().method, 'run.resume')
  assert.equal(last().params.task_id, 'task-1')
  assert.match(String(last().params.text), /^改成方的\n[\s\S]*原来的要求：「画一个圆」/)
  assert.equal(run().status, 'running')

  // 支持插话的内核：话还没递到，任务正好做完了
  ;(live.client as { canSteer: boolean }).canSteer = true
  onSteer = () => finish(run().id, 'completed')
  await service.interject(say('再画一个三角形'))
  assert.equal(last().method, 'run.start')
  assert.doesNotMatch(String(last().params.text), /原来的要求/)
  assert.equal(service.snapshot().items[0].runs.length, 3)
  assert.equal(service.snapshot().items[0].runs[1].interjections?.length, 0)

  // 等上一轮收尾时用户点了停止：整件事到此为止
  ;(live.client as { canSteer: boolean }).canSteer = false
  onCancel = () => undefined
  const waiting = assert.rejects(service.interject(say('算了换一个')), /已停止，这句话没有发出/)
  await new Promise(resolve => setTimeout(resolve, 60))
  await service.cancel()
  finish(run().id, 'cancelled')
  await waiting
  assert.equal(service.snapshot().items[0].runs.length, 3)
  assert.equal(service.snapshot().busy, false)
})
