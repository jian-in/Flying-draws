import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { attachAgentIpc, validateProviderDraft, type AgentIpcTarget, type AgentIpcWindow } from '../src/main/agentIpcHandlers.ts'
import { PROVIDER_PRESETS } from '../src/shared/providerPresets.ts'
import type { AgentState, ProviderDraft } from '../src/shared/agent.ts'

function createHarness() {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const sent: { channel: string; payload: unknown }[] = []
  const emitter = new EventEmitter()
  let snapshotCalls = 0
  let currentBoard = 'b1'
  let destroyed = false
  let hasWin = true
  let dialogArgs: unknown[] = []
  const calls: { method: string; args: unknown[] }[] = []

  const service: AgentIpcTarget = {
    on(event: 'state' | 'delta', listener: (...args: any[]) => void) {
      emitter.on(event, listener)
      return emitter
    },
    snapshot() {
      snapshotCalls++
      return {
        connection: 'ready',
        error: null,
        busy: false,
        setupNeeded: false,
        vision: false,
        provider: 'p',
        model: 'm',
        choices: [],
        workspace: '',
        approvalMode: 'auto-safe',
        activeItemId: 'item-1',
        items: []
      } satisfies AgentState
    },
    hasBoardItem(id, board) {
      calls.push({ method: 'hasBoardItem', args: [id, board] })
      return id === 'item-1' && board === 'b1'
    },
    activeItemBoard() {
      calls.push({ method: 'activeItemBoard', args: [] })
      return 'b1'
    },
    async connect(b) { calls.push({ method: 'connect', args: [b] }) },
    async configure(d) { calls.push({ method: 'configure', args: [d] }) },
    async selectModel(p, m) { calls.push({ method: 'selectModel', args: [p, m] }) },
    async setEngine(e, b, c) { calls.push({ method: 'setEngine', args: [e, b, c] }) },
    async setAcpConfig(c, b) { calls.push({ method: 'setAcpConfig', args: [c, b] }) },
    async setAcpConfigOption(id, v) { calls.push({ method: 'setAcpConfigOption', args: [id, v] }) },
    async setApprovalMode(m) { calls.push({ method: 'setApprovalMode', args: [m] }) },
    async setWorkspace(b, p) { calls.push({ method: 'setWorkspace', args: [b, p] }) },
    async newTask(b) { calls.push({ method: 'newTask', args: [b] }) },
    async openTask(id) { calls.push({ method: 'openTask', args: [id] }) },
    async deleteTask(id) { calls.push({ method: 'deleteTask', args: [id] }) },
    async submit(input) { calls.push({ method: 'submit', args: [input] }) },
    async execute(text) { calls.push({ method: 'execute', args: [text] }) },
    async interject(input) { calls.push({ method: 'interject', args: [input] }) },
    async cancel() { calls.push({ method: 'cancel', args: [] }) },
    async approve(req, ok, rem, alw) { calls.push({ method: 'approve', args: [req, ok, rem, alw] }) },
    async clearAllowedCommands() { calls.push({ method: 'clearAllowedCommands', args: [] }) },
    async review(runId, verdict, note) { calls.push({ method: 'review', args: [runId, verdict, note] }) },
    async image(id) { calls.push({ method: 'image', args: [id] }); return 'data:image/png;base64,' },
    async roundDiff(runId, path) { calls.push({ method: 'roundDiff', args: [runId, path] }); return '' }
  }

  const win: AgentIpcWindow = {
    isDestroyed: () => destroyed,
    webContents: {
      send(channel, payload) {
        sent.push({ channel, payload })
      }
    }
  }

  attachAgentIpc({
    service,
    window: () => (hasWin ? win : null),
    board: () => currentBoard,
    ipc: {
      handle(channel, listener) {
        handlers.set(channel, listener as (event: unknown, ...args: unknown[]) => unknown)
      }
    },
    showOpenDialog: async (target, options) => {
      dialogArgs.push({ target, options })
      return { canceled: true, filePaths: [] }
    },
    fetchModels: async () => ['m1']
  })

  return {
    handlers,
    sent,
    emitter,
    calls,
    get snapshotCalls() { return snapshotCalls },
    setBoard(b: string) { currentBoard = b },
    setDestroyed(v: boolean) { destroyed = v },
    setHasWin(v: boolean) { hasWin = v },
    dialogArgs
  }
}

test('E1-10: agent:delta 转发及 isDestroyed 守卫；agent:open/delete/execute 不调用 snapshot()', async () => {
  const h = createHarness()

  h.emitter.emit('delta', { board: 'b1', itemId: 'item-1', runId: 'r1', draft: 'hi' })
  assert.deepEqual(h.sent, [{ channel: 'agent:delta', payload: { board: 'b1', itemId: 'item-1', runId: 'r1', draft: 'hi' } }])

  h.setDestroyed(true)
  h.emitter.emit('delta', { board: 'b1', itemId: 'item-1', runId: 'r1', draft: 'ignored' })
  h.emitter.emit('state', { connection: 'ready' })
  assert.equal(h.sent.length, 1, '窗口销毁后不应再向 webContents.send 发送 delta/state')

  await h.handlers.get('agent:open')!({}, 'item-1')
  await h.handlers.get('agent:delete')!({}, 'item-1')
  await h.handlers.get('agent:execute')!({}, 'go')
  assert.equal(h.snapshotCalls, 0)

  await assert.rejects(async () => h.handlers.get('agent:open')!({}, 'other-item'), /不属于当前画板/)
  h.setBoard('b2')
  await assert.rejects(async () => h.handlers.get('agent:execute')!({}, 'go'), /画板已切换/)
})

test('E1-15a: agent:workspace 在窗口已销毁时传 null 给 showOpenDialog', async () => {
  const h = createHarness()
  await h.handlers.get('agent:workspace')!({}, 'b1')
  assert.ok((h.dialogArgs[0] as { target: unknown }).target !== null)

  h.setDestroyed(true)
  await h.handlers.get('agent:workspace')!({}, 'b1')
  assert.equal((h.dialogArgs[1] as { target: unknown }).target, null)
})

test('E2-14: validateProviderDraft 接受全部合法预设并拒绝非法配置与多余字段', async () => {
  for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
    const valid: ProviderDraft = {
      ...preset.draft,
      base_url: preset.draft.base_url || 'https://example.com/v1',
      credential: preset.draft.credential || 'sk-test',
      model: preset.draft.model || 'test-model'
    }
    const clean = validateProviderDraft({ ...valid, extraInjected: 'drop-me' })
    assert.deepEqual(clean, valid, `预设 ${id} 应校验通过并剥离多余字段`)
    assert.equal('extraInjected' in clean, false)
  }

  const base: ProviderDraft = {
    protocol: 'openai-compatible',
    name: 'my_provider-1',
    base_url: 'https://api.example.com/v1',
    credential: 'sk-123',
    model: 'gpt-5',
    context_window: 128000,
    max_tokens: 8192,
    vision: true
  }

  assert.throws(() => validateProviderDraft(null), /参数无效/)
  assert.throws(() => validateProviderDraft([]), /参数无效/)
  assert.throws(() => validateProviderDraft({ ...base, protocol: 'evil' }), /接口协议/)
  assert.throws(() => validateProviderDraft({ ...base, name: 'bad name!' }), /配置名称/)
  assert.throws(() => validateProviderDraft({ ...base, base_url: 'file:///etc/passwd' }), /http/)
  assert.throws(() => validateProviderDraft({ ...base, base_url: 'https://user:pass@api.example.com/v1' }), /用户名或密码/)
  assert.throws(() => validateProviderDraft({ ...base, credential: '   ' }), /API Key/)
  assert.throws(() => validateProviderDraft({ ...base, model: '' }), /模型 ID/)
  assert.throws(() => validateProviderDraft({ ...base, context_window: 0 }), /上下文/)
  assert.throws(() => validateProviderDraft({ ...base, max_tokens: base.context_window + 1 }), /单次输出/)
  assert.throws(() => validateProviderDraft({ ...base, vision: 'yes' }), /看图/)

  const h = createHarness()
  await assert.rejects(async () => h.handlers.get('agent:configure')!({}, { ...base, base_url: 'ftp://x' }), /http/)
  await h.handlers.get('agent:configure')!({}, { ...base, extra: 123 })
  assert.deepEqual(h.calls.at(-1), { method: 'configure', args: [base] })
})

test('E2-14: agent:model / submit / approve / review / open 参数严格校验', async () => {
  const h = createHarness()
  await assert.rejects(async () => h.handlers.get('agent:model')!({}, '', 'm'), /参数无效/)
  await assert.rejects(async () => h.handlers.get('agent:model')!({}, 'p', 123), /参数无效/)
  await assert.rejects(async () => h.handlers.get('agent:open')!({}, ''), /参数无效/)
  await assert.rejects(async () => h.handlers.get('agent:approve')!({}, '', true), /参数无效/)
  await assert.rejects(async () => h.handlers.get('agent:review')!({}, '', 'approved'), /参数无效/)
  await assert.rejects(async () => h.handlers.get('agent:review')!({}, 'r1', 'approved', 42), /参数无效/)
  await assert.rejects(async () => h.handlers.get('agent:submit')!({}, []), /参数无效/)
  await assert.rejects(
    async () => h.handlers.get('agent:submit')!({}, { board: 'b1', mode: 'direct', goal: 123, capture: { sceneJson: '{}', pngBase64: null, selectedIds: [] } }),
    /参数无效/
  )
  await assert.rejects(
    async () => h.handlers.get('agent:submit')!({}, { board: 'b1', mode: 'direct', goal: 'hi', capture: [] }),
    /参数无效/
  )

  // 插话和发送查同样的画板、文字和画面
  const said = { board: 'b1', goal: '换个做法', capture: { sceneJson: '{}', pngBase64: null, selectedIds: [] } }
  await assert.rejects(async () => h.handlers.get('agent:interject')!({}, { ...said, board: 'other' }), /画板已切换/)
  await assert.rejects(async () => h.handlers.get('agent:interject')!({}, { ...said, capture: [] }), /参数无效/)
  await h.handlers.get('agent:interject')!({}, said)
  assert.deepEqual(h.calls.filter(call => call.method === 'interject'), [{ method: 'interject', args: [said] }])
})
