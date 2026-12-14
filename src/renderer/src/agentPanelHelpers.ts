import type {
  AgentDeltaEvent,
  AgentRun,
  AgentRunUsage,
  AgentState,
  AgentTelemetry,
  ProviderDraft
} from '../../shared/agent.ts'
import { DEFAULT_PRESET, PROVIDER_PRESETS, type PresetId } from '../../shared/providerPresets.ts'

export const RESULT_IMAGE_CACHE_MAX_ENTRIES = 6
export const RESULT_IMAGE_CACHE_MAX_BYTES = 12 * 1024 * 1024

export function formatAcpPath(path?: string | null): string {
  if (!path) return ''
  const norm = path.replace(/\\/g, '/')
  const parts = norm.split('/').filter(Boolean)
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : norm
}

/** 地址的协议 + 主机 + 端口；还没写成合法地址时返回 null */
export function urlOrigin(value: string): string | null {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

/** Electron 的 invoke 失败会把「Error invoking remote method …」前缀带进来，面板只显示正文 */
export function readableIpcError(error: unknown, fallback = '操作失败'): string {
  const text = error instanceof Error ? error.message : String(error)
  const tail = text.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '').trim()
  return tail || fallback
}

export function formatTokens(n: number): string {
  const value = Math.max(0, Math.round(n))
  if (value < 1_000) return String(value)
  if (value < 999_500) {
    const k = value / 1_000
    if (k >= 100) return `${Math.round(k)}k`
    const fixed = k.toFixed(1)
    return `${fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed}k`
  }
  const m = value / 1_000_000
  return `${m >= 100 ? Math.round(m) : m.toFixed(1)}M`
}

export function formatRunUsage(usage?: AgentRunUsage): string {
  if (!usage) return ''
  const parts: string[] = []
  if (usage.spentTokens > 0) parts.push(`消耗 ${formatTokens(usage.spentTokens)} tokens`)
  if (usage.requestsUsed > 0) parts.push(`${usage.requestsUsed} 次请求`)
  if (typeof usage.cacheHitRate === 'number' && (usage.cacheObservations ?? 0) > 0) {
    parts.push(`缓存命中 ${Math.round(usage.cacheHitRate * 100)}%`)
  }
  return parts.join(' · ')
}

function telemetryEqual(a: AgentTelemetry | undefined, b: AgentTelemetry): boolean {
  if (!a) return false
  return (
    a.contextTokens === b.contextTokens &&
    a.contextLimit === b.contextLimit &&
    a.cacheHitRate === b.cacheHitRate &&
    a.cacheObservations === b.cacheObservations &&
    a.requestsUsed === b.requestsUsed &&
    a.spentTokens === b.spentTokens &&
    a.estimatedCost === b.estimatedCost
  )
}

/** 合并主进程发来的流式增量（仅当画板、活跃任务和运行中轮次全部匹配时更新）。 */
export function applyAgentDelta(state: AgentState, delta: AgentDeltaEvent, activeBoard: string): AgentState {
  if (delta.draft === undefined && delta.thinkingDraft === undefined && delta.telemetry === undefined) {
    return state
  }
  if (delta.board !== activeBoard) return state
  if (state.activeItemId !== delta.itemId) return state

  const itemIdx = state.items.findIndex(
    item => item.id === delta.itemId && !item.archived && item.board === delta.board
  )
  if (itemIdx < 0) return state

  const item = state.items[itemIdx]
  const runIdx = item.runs.findIndex(run => run.id === delta.runId && run.status === 'running')
  if (runIdx < 0) return state

  const run = item.runs[runIdx]
  const draftChanged = delta.draft !== undefined && delta.draft !== run.draft
  const thinkingChanged = delta.thinkingDraft !== undefined && delta.thinkingDraft !== run.thinkingDraft
  const telemetryChanged = delta.telemetry !== undefined && !telemetryEqual(state.telemetry, delta.telemetry)

  if (!draftChanged && !thinkingChanged && !telemetryChanged) {
    return state
  }

  let nextItems = state.items
  if (draftChanged || thinkingChanged) {
    const nextRun = {
      ...run,
      ...(draftChanged ? { draft: delta.draft! } : {}),
      ...(thinkingChanged ? { thinkingDraft: delta.thinkingDraft! } : {})
    }
    const nextRuns = item.runs.slice()
    nextRuns[runIdx] = nextRun
    nextItems = state.items.slice()
    nextItems[itemIdx] = { ...item, runs: nextRuns }
  }

  return {
    ...state,
    ...(nextItems !== state.items ? { items: nextItems } : {}),
    ...(telemetryChanged ? { telemetry: { ...delta.telemetry! } } : {})
  }
}

/** 仅在面板打开、非忙碌、无错误，且处于 offline（首次打开）或 ready（切画板切换工作区）时自动连接。 */
export function shouldAutoConnect(
  state: Pick<AgentState, 'connection' | 'error' | 'busy'>,
  open: boolean
): boolean {
  if (!open || state.busy || state.error) return false
  return state.connection === 'offline' || state.connection === 'ready'
}

/** 根据当前非密状态回显 Fuxi 设置草稿；未配置模型时保留默认 deepseek-flash 预设。 */
export function fuxiDraftFromState(
  state: Pick<AgentState, 'setupNeeded' | 'provider' | 'model' | 'vision' | 'fuxiProviders'>
): { preset: PresetId; draft: ProviderDraft } {
  const providerName = state.provider.trim()
  if (state.setupNeeded || !providerName) {
    return {
      preset: DEFAULT_PRESET,
      draft: { ...PROVIDER_PRESETS[DEFAULT_PRESET].draft }
    }
  }

  const matchedPreset = (Object.keys(PROVIDER_PRESETS) as PresetId[]).find(
    id => id !== 'custom' && PROVIDER_PRESETS[id].draft.name === providerName
  )
  const saved = state.fuxiProviders?.[providerName]
  if (saved) {
    const preset: PresetId =
      matchedPreset &&
      saved.protocol === PROVIDER_PRESETS[matchedPreset].draft.protocol &&
      urlOrigin(saved.base_url) !== null &&
      urlOrigin(saved.base_url) === urlOrigin(PROVIDER_PRESETS[matchedPreset].draft.base_url)
        ? matchedPreset
        : 'custom'
    return {
      preset,
      draft: {
        protocol: saved.protocol,
        name: providerName,
        base_url: saved.base_url,
        credential: preset === 'ollama' ? 'ollama' : '',
        model: state.model || saved.model,
        context_window: saved.context_window,
        max_tokens: saved.max_tokens,
        vision: state.vision
      }
    }
  }

  if (matchedPreset) {
    const base = PROVIDER_PRESETS[matchedPreset].draft
    return {
      preset: matchedPreset,
      draft: {
        ...base,
        name: providerName,
        model: state.model || base.model,
        vision: state.vision
      }
    }
  }

  return {
    preset: 'custom',
    draft: {
      ...PROVIDER_PRESETS.custom.draft,
      name: providerName,
      model: state.model,
      vision: state.vision
    }
  }
}

export function parseTokenLimits(
  contextText: string,
  maxText: string
): { ok: true; context_window: number; max_tokens: number } | { ok: false; error: string } {
  const cwTrim = contextText.trim()
  const mtTrim = maxText.trim()

  if (!/^\d+$/.test(cwTrim)) {
    return { ok: false, error: '上下文 tokens 必须是 4096 到 2000000 之间的整数' }
  }
  const cw = Number(cwTrim)
  if (!Number.isSafeInteger(cw) || cw < 4096 || cw > 2_000_000) {
    return { ok: false, error: '上下文 tokens 必须是 4096 到 2000000 之间的整数' }
  }

  if (!/^\d+$/.test(mtTrim)) {
    return { ok: false, error: '单次输出 tokens 必须是 1 到上下文上限之间的整数' }
  }
  const mt = Number(mtTrim)
  if (!Number.isSafeInteger(mt) || mt < 1 || mt > cw) {
    return { ok: false, error: '单次输出 tokens 必须是 1 到上下文上限之间的整数' }
  }

  return { ok: true, context_window: cw, max_tokens: mt }
}

// 回复正文字号（px）。思考过程按它的约八成显示，始终比正文小一号。
export const REPLY_FONT_DEFAULT = 14
export const REPLY_FONT_MIN = 12
export const REPLY_FONT_MAX = 22

/** 本机记住的字号可能缺失、被改坏或超出范围：缺失和无效时用默认值，其余取整后夹到范围内 */
export function clampReplyFont(value: unknown): number {
  const size = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return REPLY_FONT_DEFAULT
  return Math.min(REPLY_FONT_MAX, Math.max(REPLY_FONT_MIN, Math.round(size)))
}

export class BoundedImageCache {
  private entries = new Map<string, string>()
  private totalBytes = 0
  private readonly maxEntries: number
  private readonly maxBytes: number

  constructor(
    maxEntries = RESULT_IMAGE_CACHE_MAX_ENTRIES,
    maxBytes = RESULT_IMAGE_CACHE_MAX_BYTES
  ) {
    this.maxEntries = maxEntries
    this.maxBytes = maxBytes
  }

  get size(): number {
    return this.entries.size
  }

  get bytes(): number {
    return this.totalBytes
  }

  get(id: string): string | undefined {
    const val = this.entries.get(id)
    if (val === undefined) return undefined
    this.entries.delete(id)
    this.entries.set(id, val)
    return val
  }

  set(id: string, dataUrl: string): void {
    const existing = this.entries.get(id)
    if (existing !== undefined) {
      this.entries.delete(id)
      this.totalBytes -= existing.length
    }
    if (this.maxEntries <= 0 || dataUrl.length > this.maxBytes) {
      this.clear()
      return
    }
    this.entries.set(id, dataUrl)
    this.totalBytes += dataUrl.length
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldestVal = this.entries.get(oldestKey)!
      this.entries.delete(oldestKey)
      this.totalBytes -= oldestVal.length
    }
  }

  delete(id: string): boolean {
    const existing = this.entries.get(id)
    if (existing === undefined) return false
    this.entries.delete(id)
    this.totalBytes -= existing.length
    return true
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }
}

export type ReplyPart = { kind: 'reply' | 'said'; text: string }

/** 把途中插的话放回回复里它被听到的位置；还没听到的、没送到的另外单独显示 */
export function replyParts(run: Pick<AgentRun, 'reply' | 'interjections'>): ReplyPart[] {
  const parts: ReplyPart[] = []
  let from = 0
  const pushReply = (to: number) => {
    const text = run.reply.slice(from, to).trim()
    if (text) parts.push({ kind: 'reply', text })
    from = Math.max(from, to)
  }
  for (const note of run.interjections ?? []) {
    if (note.at === undefined) continue
    pushReply(note.at)
    parts.push({ kind: 'said', text: note.text })
  }
  pushReply(run.reply.length)
  return parts
}

/** 一轮里任何看得见的进展（流式文字、思考、工具、审批、状态）都会改变这个签名 */
export function runActivitySignature(run: Pick<AgentRun, 'id' | 'status' | 'reply' | 'draft' | 'thinking' | 'thinkingDraft' | 'tools' | 'approvals'> | undefined): string {
  if (!run) return ''
  return [
    run.id,
    run.status,
    run.reply.length,
    run.draft.length,
    run.thinking?.length ?? 0,
    run.thinkingDraft?.length ?? 0,
    run.tools.map((t) => t.status[0]).join(''),
    run.approvals.map((a) => (a.answered ? 1 : 0)).join('')
  ].join('|')
}

export const QUIET_NOTICE_AFTER_SECONDS = 45

/**
 * 代理正在跑、却很久没有任何输出时给用户的说明；还不到时间、正等着用户审批、或者有工具正在执行时返回 null
 * （前者是在等人，后者跑命令、装依赖之类本来就可能很久）。
 * Antigravity 遇到后端 429 会静默重试两分钟以上，期间面板上什么都不出现。
 */
export function quietNotice(seconds: number, opts: { waitingForUser: boolean; toolRunning?: boolean; antigravity: boolean; brand: string }): string | null {
  if (opts.waitingForUser || opts.toolRunning || seconds < QUIET_NOTICE_AFTER_SECONDS) return null
  const span = seconds >= 120 ? `${Math.floor(seconds / 60)} 分钟` : `${seconds} 秒`
  const base = `${opts.brand} 已经 ${span}没有输出，可能在等模型回复或在后台重试。`
  return opts.antigravity
    ? `${base}Antigravity 遇到 429（公式很多的画布上下文常见）会静默重试两分钟以上：可以继续等，或停止后少选几条公式再发，或在模型下拉里换一个模型。`
    : `${base}可以继续等，或停止后重发。`
}
