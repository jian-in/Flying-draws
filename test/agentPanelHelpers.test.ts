import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyAgentDelta,
  BoundedImageCache,
  formatAcpPath,
  formatRunUsage,
  formatTokens,
  fuxiDraftFromState,
  parseTokenLimits,
  readableIpcError,
  shouldAutoConnect,
  urlOrigin,
  clampReplyFont,
  REPLY_FONT_DEFAULT,
  REPLY_FONT_MAX,
  REPLY_FONT_MIN
} from '../src/renderer/src/agentPanelHelpers.ts'
import type { AgentRun, AgentState, AgentTelemetry } from '../src/shared/agent.ts'
import { DEFAULT_ACP_CONFIG, type AgentDeltaEvent } from '../src/shared/agent.ts'
import { DEFAULT_PRESET, PROVIDER_PRESETS } from '../src/shared/providerPresets.ts'

function makeRun(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: 'run-1',
    mode: 'direct',
    status: 'running',
    goal: '画一个流程图',
    startedAt: '2026-11-28T00:00:00.000Z',
    reply: '',
    draft: '初始草稿',
    thinkingDraft: '思考中',
    tools: [],
    approvals: [],
    ...overrides
  }
}

function makeState(overrides: Partial<AgentState> = {}): AgentState {
  return {
    connection: 'ready',
    error: null,
    busy: true,
    setupNeeded: false,
    vision: true,
    provider: 'openai',
    model: 'gpt-4o',
    choices: [],
    engine: 'fuxi',
    seat: 'Fuxi',
    acpConfig: DEFAULT_ACP_CONFIG,
    workspace: '/tmp/ws',
    approvalMode: 'auto-safe',
    activeItemId: 'item-1',
    items: [
      {
        id: 'item-1',
        board: 'default',
        cwd: '/tmp/ws',
        sessionId: 'sess-1',
        title: '任务 1',
        runs: [makeRun()]
      }
    ],
    ...overrides
  }
}

test('applyAgentDelta: 合并当前画板活跃运行轮次的 draft / thinkingDraft / telemetry 且不改原对象', () => {
  const telemetry: AgentTelemetry = {
    contextTokens: 1200,
    contextLimit: 128000,
    cacheHitRate: 0.5,
    cacheObservations: 2,
    spentTokens: 300,
    requestsUsed: 1
  }
  const prev = makeState()
  const delta: AgentDeltaEvent = {
    board: 'default',
    itemId: 'item-1',
    runId: 'run-1',
    draft: '完整累计草稿',
    thinkingDraft: '完整累计思考',
    telemetry
  }

  const next = applyAgentDelta(prev, delta, 'default')
  assert.notEqual(next, prev)
  assert.equal(next.items[0].runs[0].draft, '完整累计草稿')
  assert.equal(next.items[0].runs[0].thinkingDraft, '完整累计思考')
  assert.deepEqual(next.telemetry, telemetry)
  // 原对象未突变
  assert.equal(prev.items[0].runs[0].draft, '初始草稿')
  assert.equal(prev.items[0].runs[0].thinkingDraft, '思考中')
  assert.equal(prev.telemetry, undefined)
})

test('applyAgentDelta: 跨画板、非活跃任务或已归档任务时返回原引用', () => {
  const prev = makeState()
  const wrongBoard = applyAgentDelta(prev, { board: 'board-2', itemId: 'item-1', runId: 'run-1', draft: 'x' }, 'default')
  assert.equal(wrongBoard, prev)

  const wrongActiveItem = applyAgentDelta(
    makeState({ activeItemId: 'item-other' }),
    { board: 'default', itemId: 'item-1', runId: 'run-1', draft: 'x' },
    'default'
  )
  assert.equal(wrongActiveItem.items[0].runs[0].draft, '初始草稿')

  const archived = makeState({
    items: [{ ...makeState().items[0], archived: true }]
  })
  assert.equal(
    applyAgentDelta(archived, { board: 'default', itemId: 'item-1', runId: 'run-1', draft: 'x' }, 'default'),
    archived
  )
})

test('applyAgentDelta: 非 running 状态轮次不被迟到的 delta 覆盖', () => {
  for (const status of ['completed', 'cancelled', 'failed', 'planned', 'interrupted', 'needs_review'] as const) {
    const prev = makeState({
      busy: false,
      items: [
        {
          id: 'item-1',
          board: 'default',
          cwd: '/tmp/ws',
          sessionId: 'sess-1',
          title: '任务 1',
          runs: [makeRun({ status, draft: '', thinkingDraft: '' })]
        }
      ]
    })
    const next = applyAgentDelta(
      prev,
      { board: 'default', itemId: 'item-1', runId: 'run-1', draft: '迟到内容', thinkingDraft: '迟到思考' },
      'default'
    )
    assert.equal(next, prev)
    assert.equal(next.items[0].runs[0].draft, '')
  }
})

test('applyAgentDelta: 空增量或内容完全相同时返回原引用以跳过重渲染', () => {
  const telemetry: AgentTelemetry = { contextTokens: 100, contextLimit: 1000, cacheHitRate: null, cacheObservations: 0 }
  const prev = makeState({ telemetry })
  assert.equal(applyAgentDelta(prev, { board: 'default', itemId: 'item-1', runId: 'run-1' }, 'default'), prev)
  assert.equal(
    applyAgentDelta(
      prev,
      {
        board: 'default',
        itemId: 'item-1',
        runId: 'run-1',
        draft: '初始草稿',
        thinkingDraft: '思考中',
        telemetry: { ...telemetry }
      },
      'default'
    ),
    prev
  )
})

test('shouldAutoConnect: 仅在 open 且空闲无错且处于 offline 或 ready 时连接', () => {
  assert.equal(shouldAutoConnect({ connection: 'offline', error: null, busy: false }, true), true)
  assert.equal(shouldAutoConnect({ connection: 'ready', error: null, busy: false }, true), true)
  assert.equal(shouldAutoConnect({ connection: 'offline', error: null, busy: false }, false), false)
  assert.equal(shouldAutoConnect({ connection: 'ready', error: null, busy: true }, true), false)
  assert.equal(shouldAutoConnect({ connection: 'starting', error: null, busy: false }, true), false)
  assert.equal(shouldAutoConnect({ connection: 'error', error: null, busy: false }, true), false)
  assert.equal(shouldAutoConnect({ connection: 'error', error: '卡住', busy: false }, true), false)
  assert.equal(shouldAutoConnect({ connection: 'offline', error: '进程异常退出', busy: false }, true), false)
})

test('fuxiDraftFromState: 未配置保持 deepseek-flash 默认，已配置回显非密信息且不回显密钥', () => {
  const unconfigured = fuxiDraftFromState({ setupNeeded: true, provider: 'openai', model: 'gpt-4o', vision: false })
  assert.equal(unconfigured.preset, DEFAULT_PRESET)
  assert.deepEqual(unconfigured.draft, PROVIDER_PRESETS[DEFAULT_PRESET].draft)

  const builtin = fuxiDraftFromState({ setupNeeded: false, provider: 'openai', model: 'gpt-4.1', vision: true })
  assert.equal(builtin.preset, 'openai')
  assert.equal(builtin.draft.name, 'openai')
  assert.equal(builtin.draft.model, 'gpt-4.1')
  assert.equal(builtin.draft.vision, true)
  assert.equal(builtin.draft.credential, '')

  const ollama = fuxiDraftFromState({ setupNeeded: false, provider: 'ollama', model: 'qwen2.5', vision: false })
  assert.equal(ollama.preset, 'ollama')
  assert.equal(ollama.draft.credential, 'ollama')
  assert.equal(ollama.draft.model, 'qwen2.5')

  const custom = fuxiDraftFromState({ setupNeeded: false, provider: 'fd-test', model: 'fd-mock', vision: false })
  assert.equal(custom.preset, 'custom')
  assert.equal(custom.draft.name, 'fd-test')
  assert.equal(custom.draft.model, 'fd-mock')
  assert.equal(custom.draft.vision, false)
  assert.equal(custom.draft.credential, '')

  // E2-15: 从 state.fuxiProviders 回显 custom 配置的 base_url / protocol / 上下文上限，且 credential 为空
  const customHydrated = fuxiDraftFromState({
    setupNeeded: false,
    provider: 'fd-suite-fuxi',
    model: 'fd-mock-active',
    vision: true,
    fuxiProviders: {
      'fd-suite-fuxi': {
        protocol: 'anthropic-messages',
        name: 'fd-suite-fuxi',
        base_url: 'http://127.0.0.1:43210/v1',
        model: 'fd-mock-old',
        context_window: 65536,
        max_tokens: 4096,
        vision: false
      }
    }
  })
  assert.equal(customHydrated.preset, 'custom')
  assert.deepEqual(customHydrated.draft, {
    protocol: 'anthropic-messages',
    name: 'fd-suite-fuxi',
    base_url: 'http://127.0.0.1:43210/v1',
    credential: '',
    model: 'fd-mock-active',
    context_window: 65536,
    max_tokens: 4096,
    vision: true
  })

  // 同名内置预设若协议或域名被改写，回显为 custom 并保留原 base_url；未改写时保持内置预设
  const overriddenPreset = fuxiDraftFromState({
    setupNeeded: false,
    provider: 'openai',
    model: 'gpt-4o-mini',
    vision: true,
    fuxiProviders: {
      openai: {
        protocol: 'openai-compatible',
        name: 'openai',
        base_url: 'https://proxy.example.com/v1',
        model: 'gpt-4o-mini',
        context_window: 128000,
        max_tokens: 8192,
        vision: true
      }
    }
  })
  assert.equal(overriddenPreset.preset, 'custom')
  assert.equal(overriddenPreset.draft.base_url, 'https://proxy.example.com/v1')
  assert.equal(overriddenPreset.draft.credential, '')

  const matchingOllama = fuxiDraftFromState({
    setupNeeded: false,
    provider: 'ollama',
    model: 'qwen3-vl:8b-instruct',
    vision: true,
    fuxiProviders: {
      ollama: {
        protocol: 'openai-compatible',
        name: 'ollama',
        base_url: 'http://127.0.0.1:11434/v1',
        model: 'qwen3-vl:8b-instruct',
        context_window: 32768,
        max_tokens: 4096,
        vision: true
      }
    }
  })
  assert.equal(matchingOllama.preset, 'ollama')
  assert.equal(matchingOllama.draft.credential, 'ollama')
  assert.equal(matchingOllama.draft.context_window, 32768)
})

test('parseTokenLimits: 支持合法整数并拒绝空值、小数、越界和 max > context', () => {
  assert.deepEqual(parseTokenLimits('128000', '8192'), { ok: true, context_window: 128000, max_tokens: 8192 })
  assert.deepEqual(parseTokenLimits('4096', '1'), { ok: true, context_window: 4096, max_tokens: 1 })
  assert.deepEqual(parseTokenLimits('2000000', '2000000'), { ok: true, context_window: 2000000, max_tokens: 2000000 })

  for (const [cw, mt] of [
    ['', '8192'],
    ['128000', ''],
    ['0', '1'],
    ['4095', '1'],
    ['2000001', '8192'],
    ['128000.5', '8192'],
    ['abc', '8192'],
    ['128000', '0'],
    ['128000', '128001'],
    ['128000', '-5']
  ]) {
    const parsed = parseTokenLimits(cw, mt)
    assert.equal(parsed.ok, false, `expected failure for ${cw} / ${mt}`)
  }
})

test('BoundedImageCache: 执行条数与字节预算 LRU 淘汰并安全处理超大单图', () => {
  const cache = new BoundedImageCache(2, 10)
  cache.set('a', '1234')
  cache.set('b', '5678')
  assert.equal(cache.size, 2)
  assert.equal(cache.bytes, 8)

  // 读取 a 刷新 LRU，再插入 c 应淘汰 b
  assert.equal(cache.get('a'), '1234')
  cache.set('c', '9012')
  assert.equal(cache.get('b'), undefined)
  assert.equal(cache.get('a'), '1234')
  assert.equal(cache.get('c'), '9012')

  // 插入单条超过 maxBytes 的图：清空缓存但不报错也不进入负数
  cache.set('huge', 'x'.repeat(20))
  assert.equal(cache.size, 0)
  assert.equal(cache.bytes, 0)

  cache.set('d', '12345')
  assert.equal(cache.delete('d'), true)
  assert.equal(cache.bytes, 0)
  cache.set('e', '12')
  cache.clear()
  assert.equal(cache.size, 0)
  assert.equal(cache.bytes, 0)
})

test('格式化工具函数: readableIpcError / formatTokens / formatRunUsage / urlOrigin / formatAcpPath', () => {
  assert.equal(
    readableIpcError(new Error("Error invoking remote method 'agent:connect': Error: 连接超时")),
    '连接超时'
  )
  assert.equal(readableIpcError('', '兜底'), '兜底')
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(1500), '1.5k')
  assert.equal(formatTokens(2000), '2k')
  assert.equal(formatTokens(1_500_000), '1.5M')
  assert.equal(
    formatRunUsage({ spentTokens: 2500, requestsUsed: 3, cacheHitRate: 0.75, cacheObservations: 2 }),
    '消耗 2.5k tokens · 3 次请求 · 缓存命中 75%'
  )
  assert.equal(urlOrigin('https://api.deepseek.com/v1/chat'), 'https://api.deepseek.com')
  assert.equal(urlOrigin('not-a-url'), null)
  assert.equal(formatAcpPath('C:\\a\\b\\c\\d.exe'), '…/b/c/d.exe')
  assert.equal(formatAcpPath('/a/b'), '/a/b')
})

test('clampReplyFont：本机没记过或记坏了用默认字号，其余取整夹到范围内', () => {
  for (const missing of [null, undefined, '', '  ', 'abc', '0', 0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(clampReplyFont(missing), REPLY_FONT_DEFAULT, String(missing))
  }
  assert.equal(clampReplyFont('16'), 16)
  assert.equal(clampReplyFont(15.6), 16)
  assert.equal(clampReplyFont(5), REPLY_FONT_MIN)
  assert.equal(clampReplyFont('99'), REPLY_FONT_MAX)
  assert.ok(REPLY_FONT_MIN < REPLY_FONT_DEFAULT && REPLY_FONT_DEFAULT < REPLY_FONT_MAX)
})
