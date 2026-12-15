// 内置 Fuxi 宿主事件分发器，从 AgentService 剥离以降低单类复杂度。
import type { HostEvent } from './agentClient.ts'
import { extractChangedFiles } from '../shared/lineage.ts'
import {
  resolveVisualStatus,
  type AgentApproval,
  type AgentRun,
  type AgentState,
  type AgentTelemetry,
  type AgentWorkItem
} from '../shared/agent.ts'
import { isApprovalMode } from './agentAcpHelpers.ts'
import { appendThinking, approvalPreview, messageText, messageThinking } from './agentPrompt.ts'

export interface FuxiEventHost {
  readonly state: AgentState
  readonly autoApproved: Map<string, string>
  readonly fuxiFinishingRunIds: Set<string>
  readonly fuxiFinishingPersists: Set<Promise<void>>
  getHasRequestContext(): boolean
  setHasRequestContext(next: boolean): void
  setSessionId(next: string): void
  activeItem(): AgentWorkItem | undefined
  currentRun(): AgentRun | undefined
  ensureTelemetry(): AgentTelemetry
  syncRunUsage(run: AgentRun, telemetry: AgentTelemetry): void
  syncFinishedUsage(run: AgentRun, spentTokens?: number): void
  streamDelta(run: AgentRun | undefined, fields: { draft?: boolean; thinkingDraft?: boolean; telemetry?: boolean }): void
  flushDrafts(run: AgentRun): void
  changed(): void
  persist(): Promise<void>
  report(error: unknown): void
  enqueueImageSave(run: AgentRun, image: Record<string, unknown>, toolName: string, rawContent?: unknown): void
  autoApproveRemembered(run: AgentRun, approval: AgentApproval, toolId: string): boolean
  rejectApproval(approval: AgentApproval): void
}

export function handleFuxiEvent(host: FuxiEventHost, event: HostEvent): void {
  const data = event.data ?? {}
  if (event.event === 'provider_setup' && Array.isArray(data.choices)) host.state.choices = data.choices as AgentState['choices']
  if (event.event === 'provider_switched') {
    host.state.provider = String(data.provider ?? '')
    host.state.model = String(data.model ?? '')
    host.state.setupNeeded = false
  }
  if (event.event === 'provider_profile') {
    const profile = data.profile as { capabilities?: { vision?: boolean } } | undefined
    host.state.vision = profile?.capabilities?.vision === true
  }
  if (event.event === 'session_reset') {
    host.setHasRequestContext(false)
    host.state.telemetry = undefined
    if (typeof data.session_id === 'string') {
      host.setSessionId(data.session_id)
      const active = host.activeItem()
      // 只读查看的任务不接内核当前的会话，保留它原来的会话 ID
      if (active && host.state.readOnlyTask?.itemId !== active.id) active.sessionId = data.session_id
    }
  }
  if (event.event === 'approval_mode_changed' && isApprovalMode(data.mode)) host.state.approvalMode = data.mode
  const run = event.run_id ? host.state.items.flatMap(item => item.runs).find(run => run.id === event.run_id) : undefined
  if (event.event === 'context' || event.event === 'request_context' || event.event === 'policy') {
    const t = host.ensureTelemetry()
    if (event.event === 'context') {
      if (typeof data.max_tokens === 'number' && data.max_tokens > 0) t.contextLimit = data.max_tokens
      if (typeof data.total_tokens === 'number') {
        if (data.total_tokens === 0) {
          host.setHasRequestContext(false)
          t.contextTokens = 0
        } else if (!host.getHasRequestContext()) {
          t.contextTokens = data.total_tokens
        }
      }
      if (typeof data.cache_hit_rate === 'number' || data.cache_hit_rate === null) t.cacheHitRate = data.cache_hit_rate
      if (typeof data.cache_observations === 'number') t.cacheObservations = data.cache_observations
    } else if (event.event === 'request_context') {
      if (typeof data.context_limit === 'number' && data.context_limit > 0) t.contextLimit = data.context_limit
      if (typeof data.estimated_input_tokens === 'number' && data.estimated_input_tokens >= 0) {
        t.contextTokens = data.estimated_input_tokens
        host.setHasRequestContext(true)
      }
    } else if (event.event === 'policy') {
      if (typeof data.requests_used === 'number') t.requestsUsed = data.requests_used
      if (typeof data.spent_tokens === 'number') t.spentTokens = data.spent_tokens
      if (typeof data.estimated_cost === 'number' || data.estimated_cost === null) t.estimatedCost = data.estimated_cost
    }
    const targetRun = run ?? (host.state.busy ? host.currentRun() : undefined)
    if (targetRun) host.syncRunUsage(targetRun, t)
    host.streamDelta(targetRun, { telemetry: true })
    return
  }
  if (!run) {
    if (event.event === 'done' && event.run_id) host.fuxiFinishingRunIds.delete(event.run_id)
    host.changed()
    return
  }
  switch (event.event) {
    case 'task_started': run.taskId = String(data.task_id); break
    case 'text_delta': run.draft += String(data.text ?? ''); host.streamDelta(run, { draft: true }); return
    case 'thinking_delta': run.thinkingDraft = (run.thinkingDraft ?? '') + String(data.text ?? ''); host.streamDelta(run, { thinkingDraft: true }); return
    case 'assistant_message': {
      const text = messageText(data.message)
      if (text) run.reply += `${run.reply ? '\n\n' : ''}${text}`
      // The final message carries the complete reasoning; the streamed copy is only a preview.
      appendThinking(run, messageThinking(data.message) || run.thinkingDraft || '')
      run.draft = ''
      run.thinkingDraft = ''
      break
    }
    case 'steer_accepted': {
      // 内核已经掐断上一段输出：还没并进正文的草稿和思考先收好，插话排在它们后面
      host.flushDrafts(run)
      const said = run.interjections?.find(note => note.at === undefined && !note.undelivered)
      if (said) said.at = run.reply.length
      break
    }
    case 'steer_rejected': {
      const said = run.interjections?.find(note => note.at === undefined && !note.undelivered)
      if (said) said.undelivered = true
      break
    }
    case 'plan_prepared': run.plan = String(data.text ?? ''); break
    case 'tool_start': {
      const autoApproved = host.autoApproved.get(String(data.id))
      host.autoApproved.delete(String(data.id))
      run.tools.push({ id: String(data.id), name: String(data.name), input: String(data.params_preview ?? '').slice(0, 8_000), status: 'running', ...(autoApproved ? { autoApproved } : {}) })
      break
    }
    case 'tool_auto_approved': {
      // 可能先于 tool_start 到达：先记下，开始时再挂到工具记录上
      const kind = String(data.auto_approved ?? 'readonly_shell')
      const tool = [...run.tools].reverse().find(tool => tool.id === data.id)
      if (tool) tool.autoApproved = kind
      else host.autoApproved.set(String(data.id), kind)
      break
    }
    case 'tool_done': {
      const tool = [...run.tools].reverse().find(tool => tool.id === data.id && tool.status === 'running')
      if (tool) { tool.status = data.is_error ? 'failed' : 'completed'; tool.result = String(data.content ?? '').slice(0, 16_000) }
      if (!data.is_error) {
        const changed = extractChangedFiles(run.tools, host.state.toolLabels)
        if (changed.length) run.changedFiles = changed
      }
      if (!data.is_error && data.image && typeof data.image === 'object') {
        host.enqueueImageSave(run, data.image as Record<string, unknown>, String(data.name ?? '工具'), data.content)
      }
      break
    }
    case 'approval_request': {
      const name = String(data.name)
      const description = String(data.description ?? '')
      const preview = approvalPreview(name, description)
      const approval: AgentApproval = { requestId: String(data.request_id), name, description, answered: false, ...(preview ? { preview } : {}) }
      run.approvals.push(approval)
      // 插话和审批请求在路上错开了：内核会跳过这一步，直接收起卡片，不再问
      if (run.interjections?.some(note => note.at === undefined && !note.undelivered)) host.rejectApproval(approval)
      else host.autoApproveRemembered(run, approval, typeof data.id === 'string' ? data.id : '')
      break
    }
    case 'error': run.error = String(data.error ?? '任务执行失败'); break
    case 'task_finished': {
      run.outcome = data
      const spent = typeof data.spent_tokens === 'number' ? data.spent_tokens : undefined
      if (spent !== undefined) host.syncFinishedUsage(run, spent)
      break
    }
    case 'run_finished': {
      if (data.task_id) run.taskId = String(data.task_id)
      if (data.outcome && typeof data.outcome === 'object') run.outcome = data.outcome as Record<string, unknown>
      const spent = typeof data.spent_tokens === 'number'
        ? data.spent_tokens
        : typeof run.outcome?.spent_tokens === 'number'
          ? run.outcome.spent_tokens
          : undefined
      if (spent !== undefined || host.state.telemetry) host.syncFinishedUsage(run, spent)
      if (data.error) run.error = String(data.error)
      const status = run.outcome?.status
      if ((status === 'completed' || status === 'cancelled') && !data.error) run.error = undefined
      const missingPlan = run.mode === 'plan' && status === 'completed' && !run.plan
      if (missingPlan) run.error = String(data.error || '未生成可执行的完整计划，请重新拟定')
      run.status = data.error || missingPlan || status === 'failed' ? 'failed'
        : status === 'cancelled' ? 'cancelled'
        : status === 'completed' ? (run.plan ? 'planned' : Array.isArray(run.outcome?.unverified) && run.outcome.unverified.length ? 'unverified' : 'completed')
        : run.plan ? 'planned' : 'interrupted'
      const visual = resolveVisualStatus(run, run.status, host.state.toolLabels)
      run.status = visual.status
      if (visual.compareImageId) run.compareImageId = visual.compareImageId
      if (visual.warning) run.verificationWarning ??= visual.warning
      host.flushDrafts(run)
      run.endedAt = new Date().toISOString()
      for (const approval of run.approvals) approval.answered = true
      host.autoApproved.clear()
      host.changed()
      const save = host.persist().catch(error => host.report(error))
      host.fuxiFinishingPersists.add(save)
      void save.finally(() => host.fuxiFinishingPersists.delete(save))
      return
    }
    case 'done':
      if (event.run_id) host.fuxiFinishingRunIds.delete(event.run_id)
      host.autoApproved.clear()
      host.state.busy = false
      break
  }
  host.changed()
  if (event.event === 'task_started') void host.persist().catch(error => host.report(error))
}
