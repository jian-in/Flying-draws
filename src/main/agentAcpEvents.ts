// ACP 会话更新通知与权限审批处理器，从 AgentService 剥离以降低单类复杂度。
import type { AcpPermissionRequest, AcpSessionUpdate } from './acpClient.ts'
import { extractChangedFiles } from '../shared/lineage.ts'
import {
  acpAllowOnceOption,
  type AgentRun,
  type AgentState,
  type AgentTelemetry
} from '../shared/agent.ts'
import {
  acpPresentedPlan,
  acpRejectOutcome,
  acpRuleKey,
  extractAcpImages,
  extractAcpText,
  nonEmptyText,
  normalizeAcpConfigOptions,
  previewAcpInput,
  syncModelFromConfigOptions,
  type AcpOption
} from './agentAcpHelpers.ts'

export interface AcpEventHost {
  readonly state: AgentState
  readonly sessionId: string
  readonly acpModelViaConfigId: string | null
  readonly acpCancelRequested: boolean
  readonly acpPlanPresented: boolean
  readonly acpPresentedTools: Set<string>
  readonly acpFallbackTools: Set<string>
  readonly acpToolInputs: Map<string, { kind?: string; title?: string; rawInput: unknown }>
  readonly autoApproved: Map<string, string>
  readonly pendingAcpPermissions: Map<string, {
    options: AcpOption[]
    respond: AcpPermissionRequest['respond']
    toolCallId?: string
  }>
  incrementModeUpdates(): void
  markPlanSeen(): void
  markPlanPresented(): void
  activeAcpRun(): AgentRun | undefined
  currentRun(): AgentRun | undefined
  ensureTelemetry(): AgentTelemetry
  syncRunUsage(run: AgentRun, telemetry: AgentTelemetry): void
  streamDelta(run: AgentRun | undefined, fields: { draft?: boolean; thinkingDraft?: boolean; telemetry?: boolean }): void
  changed(): void
  enqueueImageSave(run: AgentRun, image: Record<string, unknown>, toolName: string, rawContent?: unknown): void
}

// 代理在工具调用前后说的话是两段，协议里没有分段标记。记下上次写正文时已有几个工具，多了就另起一段，
// 不然后一段的标题、列表会接在前一段末尾，Markdown 认不出来
const toolsAtLastText = new WeakMap<AgentRun, number>()

function appendDraft(run: AgentRun, text: string): void {
  const before = toolsAtLastText.get(run)
  const split = before !== undefined && run.tools.length > before && run.draft.trim() && text.trim()
  run.draft = split ? `${run.draft.trimEnd()}\n\n${text.replace(/^[\r\n]+/, '')}` : run.draft + text
  if (text.trim()) toolsAtLastText.set(run, run.tools.length)
}

export function handleAcpUpdate(host: AcpEventHost, payload: AcpSessionUpdate): void {
  if (host.sessionId && payload.sessionId && payload.sessionId !== host.sessionId) return
  const update = payload.update
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
  if (kind === 'usage_update') {
    const t = host.ensureTelemetry()
    if (typeof update.used === 'number' && update.used >= 0) t.contextTokens = update.used
    if (typeof update.size === 'number' && update.size > 0) t.contextLimit = update.size
    const targetRun = host.activeAcpRun() ?? (host.state.busy ? host.currentRun() : undefined)
    if (targetRun) host.syncRunUsage(targetRun, t)
    host.streamDelta(targetRun, { telemetry: true })
    return
  }
  if (kind === 'current_mode_update' && typeof update.currentModeId === 'string') {
    host.incrementModeUpdates()
    if (host.state.acp) {
      host.state.acp.currentModeId = update.currentModeId
      if (host.state.acp.configOptions) {
        host.state.acp.configOptions = host.state.acp.configOptions.map(opt =>
          opt.id === 'mode' || opt.category === 'mode' ? { ...opt, currentValue: update.currentModeId as string } : opt
        )
      }
    }
    host.changed()
    return
  }
  if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
    const nextOptions = normalizeAcpConfigOptions(update.configOptions)
    if (!nextOptions) return
    const modeOpt = nextOptions.find(o => o.id === 'mode' || o.category === 'mode')
    if (host.state.acp) {
      host.state.acp.configOptions = nextOptions
      if (modeOpt?.currentValue) {
        host.incrementModeUpdates()
        host.state.acp.currentModeId = modeOpt.currentValue
      }
    }
    if (host.acpModelViaConfigId) {
      const modelOpt = nextOptions.find(o => o.id === host.acpModelViaConfigId)
      if (modelOpt?.options.length) {
        host.state.choices = modelOpt.options.map(opt => ({ provider: 'acp', model: opt.value, ready: true, label: opt.name || opt.value }))
        if (modelOpt.currentValue) host.state.model = modelOpt.currentValue
      }
    } else {
      host.state.model = syncModelFromConfigOptions(nextOptions, host.state.choices, host.state.model)
    }
    host.changed()
    return
  }
  const run = host.activeAcpRun()
  if (!run) return
  switch (kind) {
    case 'agent_message_chunk': {
      const text = extractAcpText(update.content)
      if (text) {
        appendDraft(run, text)
        host.streamDelta(run, { draft: true })
      }
      break
    }
    case 'agent_thought_chunk': {
      const text = extractAcpText(update.content)
      if (text) {
        run.thinkingDraft = (run.thinkingDraft ?? '') + text
        host.streamDelta(run, { thinkingDraft: true })
      }
      break
    }
    case 'plan': {
      if (Array.isArray(update.entries) && run.mode === 'plan' && !host.acpPlanPresented) {
        // 协议要求每次都发完整列表、客户端整体替换：空列表就是代理撤回了全部步骤
        const lines = update.entries
          .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
          .map(e => String(e.content ?? '').trim() ? `- [${e.status === 'completed' ? 'x' : ' '}] ${String(e.content).trim()}` : '')
          .filter(Boolean)
        // 发过非空步骤才算「有结构化计划」：一开始就发空列表只是清空，不算撤回
        if (lines.length) host.markPlanSeen()
        if (lines.length) run.plan = lines.join('\n')
        else delete run.plan
        host.changed()
      }
      break
    }
    case 'tool_call':
    case 'tool_call_update': {
      const explicitId = (typeof update.toolCallId === 'string' ? nonEmptyText(update.toolCallId) : typeof update.toolCallId === 'number' ? String(update.toolCallId) : undefined)
        ?? (typeof update.id === 'string' ? nonEmptyText(update.id) : typeof update.id === 'number' ? String(update.id) : undefined)
      const rawStatus = String(update.status ?? (kind === 'tool_call' ? 'in_progress' : ''))
      let toolId = explicitId
      if (!toolId) {
        if (kind === 'tool_call_update') {
          const existingFallback = [...run.tools].reverse().find(t => host.acpFallbackTools.has(t.id) && t.status === 'running')
            ?? (!rawStatus ? [...run.tools].reverse().find(t => host.acpFallbackTools.has(t.id)) : undefined)
          toolId = existingFallback?.id
        }
        if (!toolId) {
          let seq = run.tools.length + 1
          while (run.tools.some(t => t.id === `acp-${seq}`) || host.acpFallbackTools.has(`acp-${seq}`)) seq++
          toolId = `acp-${seq}`
          host.acpFallbackTools.add(toolId)
        }
      }
      const mappedStatus: 'running' | 'completed' | 'failed' =
        rawStatus === 'completed' ? 'completed' : rawStatus === 'failed' ? 'failed' : 'running'
      const name = typeof update.title === 'string' && update.title.trim()
        ? update.title.trim()
        : typeof update.kind === 'string' && update.kind.trim()
          ? update.kind.trim()
          : '工具调用'
      const inputText = previewAcpInput(update.rawInput)
      {
        // 工具身份和完整参数（不截断）分别记下、逐条合并：代理可能先发标题、后补参数，
        // 审批请求缺哪一项就用这里的补上，判断是不是同一个工具的同一条调用
        const prev = host.acpToolInputs.get(toolId)
        const seenKind = nonEmptyText(update.kind) ?? prev?.kind
        const seenTitle = nonEmptyText(update.title) ?? prev?.title
        const seenInput = update.rawInput !== undefined ? update.rawInput : prev?.rawInput
        if (seenKind !== undefined || seenTitle !== undefined || seenInput !== undefined) {
          host.acpToolInputs.set(toolId, { kind: seenKind, title: seenTitle, rawInput: seenInput })
        }
      }
      const resultText = (extractAcpText(update.rawOutput) || extractAcpText(update.content)).slice(0, 16_000)
      let tool = [...run.tools].reverse().find(t => t.id === toolId)
      const handedIn = host.acpPresentedTools.has(toolId)
      if (!tool) {
        const autoApproved = host.autoApproved.get(toolId)
        host.autoApproved.delete(toolId)
        tool = { id: toolId, name, input: inputText, status: mappedStatus, ...(autoApproved ? { autoApproved } : {}) }
        run.tools.push(tool)
      } else {
        if (typeof update.title === 'string' && update.title.trim()) tool.name = update.title.trim()
        if (inputText && !tool.input) tool.input = inputText
        if (rawStatus) tool.status = handedIn ? 'completed' : mappedStatus
      }
      if (resultText && !handedIn) tool.result = resultText
      if (mappedStatus === 'completed') {
        const changed = extractChangedFiles(run.tools, host.state.toolLabels)
        if (changed.length) run.changedFiles = changed
        const images = [...extractAcpImages(update.content), ...extractAcpImages(update.rawOutput)]
        for (const img of images) host.enqueueImageSave(run, img, tool.name, resultText)
      }
      host.changed()
      break
    }
  }
}

export function handleAcpPermission(host: AcpEventHost, req: AcpPermissionRequest): void {
  const run = host.activeAcpRun()
  // 已点停止（代理还没回应取消）、或不是当前会话的请求：一律答 cancelled，不按 YOLO 或任务规则放行，也不再弹卡
  // 协议要求审批请求带 sessionId；没带或对不上都不知道是哪个会话的，不放行
  const otherSession = !req.sessionId || req.sessionId !== host.sessionId
  if (!run || !host.state.busy || host.acpCancelRequested || otherSession) {
    req.respond({ outcome: 'cancelled' })
    return
  }
  const toolId = req.toolCall.toolCallId || ''
  const seen = toolId ? host.acpToolInputs.get(toolId) : undefined
  const kind = nonEmptyText(req.toolCall.kind) ?? seen?.kind
  const title = nonEmptyText(req.toolCall.title) ?? seen?.title
  const name = title?.trim() || kind?.trim() || '操作确认'
  const rawInput = req.toolCall.rawInput !== undefined ? req.toolCall.rawInput : seen?.rawInput
  const preview = rawInput !== undefined ? previewAcpInput(rawInput) : undefined
  // 匹配键用完整参数算；预览只给人看
  const ruleKey = acpRuleKey({ kind, title }, rawInput)
  const description = preview ? `${name}\n操作预览：${name}: ${preview}` : name
  const requestId = `acp:${String(req.rpcId)}`
  const options: AcpOption[] = req.options.map(o => ({ id: o.optionId, name: o.name, ...(o.kind ? { kind: o.kind } : {}) }))
  // 规划轮里代理交计划：记下计划正文，替用户选「继续规划」，不在规划轮里退出规划模式动手；
  // YOLO 和任务规则都不放行它。用户在面板上确认后，确认执行这一轮照常切回原模式、先拍快照再执行
  const presented = run.mode === 'plan' ? acpPresentedPlan(kind, rawInput) : undefined
  if (presented !== undefined) {
    req.respond(acpRejectOutcome(options))
    run.plan = presented
    host.markPlanPresented()
    if (toolId) {
      host.acpPresentedTools.add(toolId)
      let tool = run.tools.find(t => t.id === toolId)
      if (!tool) {
        tool = { id: toolId, name, input: preview ?? '', status: 'completed' }
        run.tools.push(tool)
      }
      tool.status = 'completed'
      tool.result = '计划已收下，等你在面板上确认执行；规划这一轮不会动手改文件。'
    }
    host.changed()
    return
  }
  const once = acpAllowOnceOption(options)
  const markTool = (reason: string) => {
    if (!toolId) return
    const tool = [...run.tools].reverse().find(t => t.id === toolId)
    if (tool) tool.autoApproved = reason
    else host.autoApproved.set(toolId, reason)
  }
  if (once && host.state.approvalMode === 'full-access') {
    req.respond({ outcome: 'selected', optionId: once.id })
    markTool('yolo')
    host.changed()
    return
  }
  const item = host.state.items.find(i => i.runs.includes(run))
  if (once && ruleKey && item?.allowedCommands?.some(rule => rule.key === ruleKey)) {
    req.respond({ outcome: 'selected', optionId: once.id })
    run.approvals.push({ requestId, name, description, ...(preview ? { preview } : {}), ruleKey, answered: true, autoApproved: true })
    markTool('task_rule')
    host.changed()
    return
  }
  host.pendingAcpPermissions.set(requestId, { options, respond: req.respond, toolCallId: toolId || undefined })
  run.approvals.push({
    requestId,
    name,
    description,
    answered: false,
    ...(preview ? { preview } : {}),
    ...(ruleKey ? { ruleKey } : {}),
    options
  })
  host.changed()
}
