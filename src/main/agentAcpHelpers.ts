// ACP 后端配置规范化、信任指纹、权限选项解析、内容提取与模型/规则映射（纯函数）。
import { createHash } from 'node:crypto'
import type { AcpSessionResult } from './acpClient.ts'
import {
  acpPresetSpec,
  type AcpBackendConfig,
  type AcpConfigOption,
  type AcpPresetId,
  type AcpSelectOption,
  type AgentEngine,
  type ApprovalMode,
  type ProviderChoice
} from '../shared/agent.ts'

export const APPROVAL_MODES: readonly ApprovalMode[] = ['auto-safe', 'full-access']
export const isApprovalMode = (value: unknown): value is ApprovalMode => APPROVAL_MODES.includes(value as ApprovalMode)
export const isAgentEngine = (value: unknown): value is AgentEngine => value === 'fuxi' || value === 'acp'
export const ACP_PRESET_IDS: readonly AcpPresetId[] = ['antigravity', 'claude', 'codex', 'opencode', 'custom']
export const isAcpPresetId = (value: unknown): value is AcpPresetId => ACP_PRESET_IDS.includes(value as AcpPresetId)

/** 最多记住多少条确认过的 ACP 启动命令 */
export const ACP_TRUST_LIMIT = 50

export type AcpOutcome = { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
export type AcpOption = { id: string; name: string; kind?: string }

/** 预设的出厂配置：自动探测命令、默认参数、默认席位和名称。 */
export function acpPresetDefaults(preset: AcpPresetId): AcpBackendConfig {
  const spec = acpPresetSpec(preset)
  return {
    preset,
    command: '',
    args: spec ? [...spec.defaultArgs] : [],
    seat: spec?.defaultSeat ?? 'ACP',
    label: spec?.label ?? '自定义 ACP'
  }
}

/** 内置预设、自动探测命令、默认参数：这种启动由应用自己决定，不用另外确认。 */
export function isBuiltinAcpLaunch(cfg: AcpBackendConfig): boolean {
  const spec = acpPresetSpec(cfg.preset)
  if (!spec || cfg.command.trim()) return false
  return cfg.args.length === spec.defaultArgs.length && cfg.args.every((arg, i) => arg === spec.defaultArgs[i])
}

export function acpLaunchFingerprint(command: string, args: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([command, ...args])).digest('hex')
}

export function sameAcpConfig(a: AcpBackendConfig, b: AcpBackendConfig): boolean {
  return a.preset === b.preset && a.command === b.command && a.seat === b.seat && a.label === b.label &&
    a.args.length === b.args.length && a.args.every((arg, i) => arg === b.args[i])
}

export function normalizeAcpConfig(raw?: Partial<AcpBackendConfig> | null): AcpBackendConfig {
  const preset: AcpPresetId = isAcpPresetId(raw?.preset) ? raw.preset : 'antigravity'
  const spec = acpPresetSpec(preset)
  const command = typeof raw?.command === 'string' ? raw.command.trim().slice(0, 1024) : ''
  const defaults = acpPresetDefaults(preset)
  // 每个参数原样一项：含空格的路径不拆开，只去掉首尾空白和空行
  const args = Array.isArray(raw?.args)
    ? raw.args.map(a => String(a).trim()).filter(Boolean).slice(0, 32)
    : defaults.args
  const seat = typeof raw?.seat === 'string' && raw.seat.trim()
    ? raw.seat.trim().slice(0, 40)
    : (spec?.defaultSeat ?? defaults.seat)
  const label = typeof raw?.label === 'string' && raw.label.trim()
    ? raw.label.trim().slice(0, 48)
    : defaults.label
  return { preset, command, args, seat, label }
}

/** 兼容 ACP 标准里扁平与分组两种 configOptions.options 格式 */
export function normalizeAcpConfigOptions(raw: unknown): AcpConfigOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: AcpConfigOption[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = typeof obj.id === 'string' ? obj.id : ''
    if (!id) continue
    const options: AcpSelectOption[] = []
    const visitOptions = (list: unknown) => {
      if (!Array.isArray(list)) return
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue
        const e = entry as Record<string, unknown>
        if (Array.isArray(e.options)) {
          visitOptions(e.options)
          continue
        }
        if (typeof e.value === 'string') {
          options.push({
            value: e.value,
            name: typeof e.name === 'string' && e.name ? e.name : e.value,
            ...(typeof e.description === 'string' ? { description: e.description } : {})
          })
        }
      }
    }
    visitOptions(obj.options)
    const defaultValue = id === 'mode' || obj.category === 'mode' ? '' : (options[0]?.value ?? '')
    out.push({
      id,
      name: typeof obj.name === 'string' && obj.name ? obj.name : id,
      ...(typeof obj.category === 'string' ? { category: obj.category } : {}),
      currentValue: typeof obj.currentValue === 'string' ? obj.currentValue : defaultValue,
      options
    })
  }
  return out.length ? out : undefined
}

export function previewAcpInput(rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) return ''
  if (typeof rawInput === 'string') return rawInput.slice(0, 8_000)
  try { return JSON.stringify(rawInput, null, 2).slice(0, 8_000) } catch { return String(rawInput).slice(0, 8_000) }
}

export function extractAcpText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return ''
  if (Array.isArray(value)) {
    return value.map(item => extractAcpText(item)).filter(Boolean).join('\n')
  }
  const obj = value as Record<string, unknown>
  if (obj.type === 'text' && typeof obj.text === 'string') return obj.text
  if (obj.type === 'content' && obj.content) return extractAcpText(obj.content)
  if (typeof obj.text === 'string') return obj.text
  if (typeof obj.output === 'string') return obj.output
  if (typeof obj.message === 'string') return obj.message
  if (Array.isArray(obj.content)) return extractAcpText(obj.content)
  return ''
}

export function extractAcpImages(value: unknown): { media_type: string; data: string }[] {
  const out: { media_type: string; data: string }[] = []
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const item of node) visit(item); return }
    const obj = node as Record<string, unknown>
    if (obj.type === 'image' && typeof obj.data === 'string' && typeof obj.mimeType === 'string') {
      out.push({ media_type: obj.mimeType, data: obj.data })
      return
    }
    if (obj.type === 'content' && obj.content) { visit(obj.content); return }
    if (Array.isArray(obj.content)) visit(obj.content)
  }
  visit(value)
  return out
}

/** ACP 本轮非正常结束的原因，原样告诉用户结果可能不完整。 */
export function acpStopReasonText(reason: string): string {
  switch (reason) {
    case 'refusal': return '代理拒绝继续这次请求（refusal）。已经收到的回复和工具结果保留在上面。'
    case 'max_tokens': return '回复达到代理的最大输出长度，被截断了（max_tokens）。已经收到的部分保留在上面。'
    case 'max_turn_requests': return '代理用完了这一轮允许的模型请求次数（max_turn_requests），任务没有做完。'
    default: return `代理以「${reason}」结束了这一轮，结果可能不完整。`
  }
}

/**
 * 用户点「拒绝」：只选「拒绝这一次」。代理只给了永久拒绝时回 cancelled，不替用户在代理那边留下长期规则。
 * 「本次允许」「本任务内都允许」只选 allow_once（见 acpAllowOnceOption），永久授权只能由用户明确点选。
 */
export function acpRejectOutcome(options: readonly AcpOption[]): AcpOutcome {
  const once = options.find(o => o.kind === 'reject_once')
  return once ? { outcome: 'selected', optionId: once.id } : { outcome: 'cancelled' }
}

/**
 * 代理在交计划：切换模式（`switch_mode`）的审批请求、参数里带计划正文，例如 Claude Code 的 ExitPlanMode
 * （「Approve Plan」，允许即退出规划模式、当场开始改文件）。返回计划正文，不是就返回 undefined。
 */
export function acpPresentedPlan(kind: string | undefined, rawInput: unknown): string | undefined {
  if (kind?.trim() !== 'switch_mode' || !rawInput || typeof rawInput !== 'object') return undefined
  const plan = (rawInput as { plan?: unknown }).plan
  return typeof plan === 'string' && plan.trim() ? plan.trim() : undefined
}

/** 去掉首尾空白后非空的字符串；其他类型和空串都当没给。 */
export function nonEmptyText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** 键排好序的 JSON，参数对象里字段顺序不同也算同一份参数。 */
function stableJson(value: unknown): string {
  const seen = new WeakSet<object>()
  const walk = (node: unknown): unknown => {
    if (!node || typeof node !== 'object') return node
    if (seen.has(node)) throw new Error('参数里有循环引用')
    seen.add(node)
    if (Array.isArray(node)) return node.map(walk)
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(node as Record<string, unknown>).sort()) out[key] = walk((node as Record<string, unknown>)[key])
    return out
  }
  return JSON.stringify(walk(value)) ?? 'null'
}

/**
 * 「本任务内都允许」的匹配键：工具身份（kind + 标题）加完整参数的哈希。8000 字符的预览只给人看，
 * 不能拿来判断是不是同一条调用：两次写文件前 8000 字符相同、末尾不同，必须重新询问。
 */
export function acpRuleKey(toolCall: { kind?: string; title?: string }, rawInput: unknown): string | undefined {
  if (rawInput === undefined) return undefined
  const kind = String(toolCall.kind ?? '').trim()
  const title = String(toolCall.title ?? '').trim()
  // 不知道是哪个工具时不给匹配键，只能单次允许：kind 只是工具类别（读、改、执行……），
  // 同一类别下参数相同的两个不同工具不能共用一条许可，必须有工具标题
  if (!title) return undefined
  let body: string
  try { body = stableJson(rawInput) } catch { return undefined }
  const identity = JSON.stringify([kind, title])
  return `acp:${createHash('sha256').update(identity).update('\n').update(body).digest('hex')}`
}

export function acpTierName(meta: Record<string, unknown> | undefined): string | undefined {
  const agy = meta?.antigravity
  if (!agy || typeof agy !== 'object') return undefined
  const tier = (agy as { tier?: unknown }).tier
  if (tier && typeof tier === 'object' && typeof (tier as { name?: unknown }).name === 'string') {
    return (tier as { name: string }).name
  }
  return undefined
}

export function mapAcpChoices(
  session: AcpSessionResult,
  configOptions?: readonly AcpConfigOption[]
): { choices: ProviderChoice[]; model: string; modelViaConfigId: string | null } {
  const available = session.models?.availableModels ?? []
  if (available.length) {
    const choices: ProviderChoice[] = available
      .filter(m => Boolean(m?.modelId))
      .map(m => ({ provider: 'acp', model: m.modelId, ready: true, label: m.name || m.modelId }))
    const model = session.models?.currentModelId || choices[0]?.model || ''
    return { choices, model, modelViaConfigId: null }
  }
  const modelOpt = configOptions?.find(o => o.category === 'model' || o.id === 'model')
  if (modelOpt?.options.length) {
    const choices: ProviderChoice[] = modelOpt.options.map(opt => ({
      provider: 'acp',
      model: opt.value,
      ready: true,
      label: opt.name || opt.value
    }))
    const model = modelOpt.currentValue || choices[0]?.model || ''
    return { choices, model, modelViaConfigId: modelOpt.id }
  }
  return { choices: [], model: session.models?.currentModelId || '', modelViaConfigId: null }
}

export function syncModelFromConfigOptions(
  configOptions: readonly AcpConfigOption[] | undefined,
  choices: readonly ProviderChoice[],
  fallbackModel: string
): string {
  if (!configOptions?.length) return fallbackModel
  const modelOpt = configOptions.find(o => o.id === 'model' || o.category === 'model')
  const thoughtOpt = configOptions.find(o => o.id === 'thought_level' || o.category === 'thought_level')
  if (!modelOpt?.currentValue) return fallbackModel
  const combined = thoughtOpt?.currentValue ? `${modelOpt.currentValue}-${thoughtOpt.currentValue}` : modelOpt.currentValue
  const exact = choices.find(c => c.model === combined)
  if (exact) return exact.model
  const direct = choices.find(c => c.model === modelOpt.currentValue)
  if (direct) return direct.model
  return fallbackModel
}
