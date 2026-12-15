import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { AgentClient, type HostEvent } from './agentClient.ts'
import {
  AcpClient,
  acpCacheHitRate,
  detectAllAcpPresets,
  resolveAcpCommand,
  toAcpMcpServers,
  type AcpContentBlock,
  type AcpPermissionRequest,
  type AcpPromptResult,
  type AcpSessionResult,
  type AcpSessionUpdate
} from './acpClient.ts'
import { atomicWriteBytes, atomicWriteJson } from './atomicWrite.ts'
import { parseImageBytesSize } from './imageSize.ts'
import { extractChangedFiles, shouldAutoPlaceResultImage } from '../shared/lineage.ts'
import type { BoardMode, PageShot, PageTarget } from '../shared/codeMode.ts'
import { captureRoundBaseline, collectRoundChanges, pruneRoundSnapshots, roundPatch } from './roundBaseline.ts'
import {
  AGENT_SEAT,
  DEFAULT_ACP_CONFIG,
  DEFAULT_ACP_SEAT,
  ACP_PLAN_MODE,
  acpAllowOnceOption,
  acpFallbackMode,
  acpPlanTarget,
  acpPresetSpec,
  resolveVisualStatus,
  type AcpBackendConfig,
  type AcpPlanTarget,
  type AcpPresetId,
  type AcpResumeFailure,
  type AgentApproval,
  type AgentDeltaEvent,
  type AgentEngine,
  type AgentResultImage,
  type AgentRun,
  type AgentRunReview,
  type AgentState,
  type AgentInterjection,
  type AgentInterjectInput,
  type AgentSubmission,
  type AgentTelemetry,
  type AgentWorkItem,
  type ApprovalMode,
  type FuxiProviderMeta,
  type ImageSourceMeta,
  type ProviderDraft,
  type ReadOnlyTask
} from '../shared/agent.ts'
import {
  ACP_TRUST_LIMIT,
  acpLaunchFingerprint,
  acpPresentedPlan,
  acpPresetDefaults,
  acpRejectOutcome,
  acpRuleKey,
  acpStopReasonText,
  acpTierName,
  isAcpPresetId,
  isAgentEngine,
  isApprovalMode,
  isBuiltinAcpLaunch,
  mapAcpChoices,
  normalizeAcpConfig,
  normalizeAcpConfigOptions,
  sameAcpConfig,
  syncModelFromConfigOptions,
  type AcpOption,
  type AcpOutcome
} from './agentAcpHelpers.ts'
import {
  ACP_CANVAS_ONLY_RULE,
  ALLOWED_LIMIT,
  CANVAS_MATH_RULE,
  appendThinking,
  approvalPreview,
  canvasPrompt,
  extractImageAnnotations,
  parseCaptureGraph,
  resolveSourceImageRef,
  reviewContext,
  toolLabels
} from './agentPrompt.ts'
import {
  KEEP_ARCHIVED_ITEMS,
  KEEP_ITEMS_PER_BOARD,
  KEEP_ROUND_DIFFS,
  buildHostSettingsPayload,
  compactItems,
  loadHostSettings,
  loadWorkItems,
  planSnapshotRetention,
  pruneOrphanImages
} from './agentStorage.ts'
import { handleAcpPermission, handleAcpUpdate, type AcpEventHost } from './agentAcpEvents.ts'
import { handleFuxiEvent, type FuxiEventHost } from './agentFuxiEvents.ts'

/** 回收快照库的最短间隔（启动后会先回收一次） */
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000

export {
  KEEP_ROUND_DIFFS,
  KEEP_ITEMS_PER_BOARD,
  KEEP_ARCHIVED_ITEMS,
  planSnapshotRetention,
  compactItems,
  extractChangedFiles,
  shouldAutoPlaceResultImage,
  acpPresentedPlan,
  acpRuleKey,
  extractImageAnnotations,
  resolveSourceImageRef,
  reviewContext,
  ACP_CANVAS_ONLY_RULE,
  CANVAS_MATH_RULE,
  canvasPrompt,
  approvalPreview
}

interface Options {
  home: string
  executable(): string
  mcpServers: Record<string, unknown>
  /** 可选：测试或自定义场景下覆盖 ACP 命令解析 */
  acpExecutable?(configuredCommand?: string): string
  /**
   * 首次启动用户指定的 ACP 程序或改过的参数前，由主进程弹原生对话框给用户看实际程序和参数。
   * 返回 true 才启动并记住这项决定；没提供时一律不启动未确认的命令。
   */
  confirmAcpLaunch?(launch: AcpLaunchReview): Promise<boolean>
  /** 停止 ACP 任务后等代理结束本轮的宽限时间；超时就结束连接（默认 8 秒） */
  acpCancelGraceMs?: number
}
/** 编程模式要主进程帮忙的两件事：这块画板是哪种模式、照原样重拍页面（没变化返回 null） */
export interface PageHooks {
  mode(board: string): BoardMode
  reshoot(target: PageTarget, dir: string): Promise<PageShot | null>
}
const sameDir = (a: string, b: string): boolean =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b)

/** 待用户确认的 ACP 启动命令 */
export interface AcpLaunchReview {
  preset: AcpPresetId
  label: string
  command: string
  args: string[]
}
interface Ready {
  session_id: string; provider: string; model: string; setup_needed: boolean; vision: boolean
  choices: AgentState['choices']
  tools?: { name: string; label?: string | null }[]
  tool_storage?: { mode?: string; artifacts_dir?: string; jobs_dir?: string }
  approval_mode?: string
}

export class AgentService extends EventEmitter {
  private readonly options: Options
  private client: AgentClient | null = null
  private acpClient: AcpClient | null = null
  private acpConfig: AcpBackendConfig = { ...DEFAULT_ACP_CONFIG, args: [...DEFAULT_ACP_CONFIG.args] }
  /** 每个预设各自的命令、参数、席位和显示名；切换预设时取回各自那份 */
  private acpProfiles: Partial<Record<AcpPresetId, AcpBackendConfig>> = {}
  /** 已配置过的 Fuxi 非密模型元数据（只存非密字段，绝不存 credential） */
  private fuxiProviders: Record<string, FuxiProviderMeta> = {}
  /** 用户确认过的启动命令（实际程序 + 参数的指纹）；同一组合不再重复询问 */
  private acpTrusted: string[] = []
  private acpCommandPath = ''
  private acpModelViaConfigId: string | null = null
  private activeAcpRunId: string | null = null
  private acpCancelRequested = false
  /** 轮次已经建好、还在拍快照或落盘、没发给代理：这期间点停止先记在这里，发送前再看 */
  private preparingRun: { id: string; stopped: boolean } | null = null
  /** 用户点停止的次数：插话等上一轮收尾时又点了停止，这句话就不发了 */
  private stopRequests = 0
  /** 正在收尾的 ACP 轮次：代理已经结束这一轮（或请求报错），宿主还在等图片、结算快照、落盘 */
  private acpFinishingRunId: string | null = null
  /** 当前轮次的宿主收尾（不含等待代理回复），退出应用时等它结算、落盘。 */
  private runSettlement: Promise<void> | null = null
  /** 本轮规划里代理发过结构化计划（哪怕后来撤回成空列表）：收尾时只认结构化步骤，不拿回复顶替 */
  private acpPlanSeen = false
  /** 本轮规划里代理已经交了计划（替用户答了「继续规划」）：代理随后以 cancelled 结束这一轮，也按交了计划收尾 */
  private acpPlanPresented = false
  /** 本轮交计划用的工具调用：宿主替用户答了「继续规划」，代理随后报的失败不是出错，显示为已处理 */
  private acpPresentedTools = new Set<string>()
  /** 停止时强停失败、可能还活着的旧代理进程：它退出之前不启动新代理，免得两个进程同时改同一个项目 */
  private acpStuck: AcpClient[] = []
  private acpCancelTimer: ReturnType<typeof setTimeout> | null = null
  /** 宿主为拟计划切进规划模式前的模式；不是宿主切的就是 null */
  private acpPrePlanMode: string | null = null
  private acpModeUpdates = 0
  /** 工具调用里见过的完整参数，审批请求没带参数时用它算匹配键 */
  private acpToolInputs = new Map<string, { kind?: string; title?: string; rawInput: unknown }>()
  private pendingAcpPermissions = new Map<string, {
    options: AcpOption[]
    respond: AcpPermissionRequest['respond']
    toolCallId?: string
  }>()
  private state: AgentState = {
    connection: 'offline', error: null, busy: false, setupNeeded: true, vision: false,
    provider: '', model: '', choices: [], engine: 'fuxi', seat: AGENT_SEAT,
    acpConfig: { ...DEFAULT_ACP_CONFIG, args: [...DEFAULT_ACP_CONFIG.args] },
    workspace: '', activeItemId: null, items: [], approvalMode: 'auto-safe'
  }
  private readonly settingsPath: string
  private sessionId = ''
  private board = 'default'
  // 尚未发送首条消息时没有工作项，切回画板也应保留它自己选过的目录。
  private readonly boardWorkspaces = new Map<string, string>()
  /** 编程模式的画板选定的项目文件夹：自动连接时不接别的目录里的旧任务 */
  private readonly projectDirs = new Map<string, string>()
  /** 由主进程接上；没接时都按学习模式、也不重拍页面 */
  pages: PageHooks | null = null
  private connecting: Promise<void> | null = null
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private emitTimer: ReturnType<typeof setTimeout> | null = null
  private deltaTimer: ReturnType<typeof setTimeout> | null = null
  private pendingDelta: { itemId: string; runId: string; draft: boolean; thinkingDraft: boolean; telemetry: boolean } | null = null
  private fuxiFinishingRunIds = new Set<string>()
  private fuxiFinishingPersists = new Set<Promise<void>>()
  private approvingIds = new Set<string>()
  private acpFallbackTools = new Set<string>()
  private readonly root: string
  private readonly records: string
  private recordsWritable = true
  private imageWrites = new Set<Promise<void>>()
  /** 正在算本轮差异的任务；收尾事件等它算完再处理 */
  private roundDiffs = new Set<Promise<void>>()
  private readonly baselines: string
  private lastPrune = 0
  private pruning: Promise<void> | null = null
  private autoApproved = new Map<string, string>()
  private transitioning = false
  private preparingBoard: string | null = null
  private changingBoards = new Set<string>()
  private closing = false
  private hasRequestContext = false

  constructor(options: Options) {
    super()
    this.options = options
    this.root = join(options.home, 'agent')
    this.records = join(this.root, 'work-items.json')
    this.baselines = join(this.root, 'baselines')
    // 审批模式是用户在 Flying draws 里的选择，存在宿主自己的设置里；内核配置文件不能开启 YOLO。
    // YOLO 只在本次运行内有效：每次启动都回到按风险询问，设置文件里留下的 full-access 不采纳，
    // 免得用户忘了开过、或者别的程序改了这个文件，就让 Agent 无审批执行。
    this.settingsPath = join(this.root, 'host-settings.json')
    const settings = loadHostSettings(this.settingsPath)
    this.state.approvalMode = settings.approvalMode
    this.state.engine = settings.engine
    this.acpConfig = settings.acpConfig
    this.acpProfiles = settings.acpProfiles
    this.acpTrusted = settings.acpTrusted
    this.fuxiProviders = settings.fuxiProviders
    this.state.acpConfig = { ...this.acpConfig, args: [...this.acpConfig.args] }
    this.state.seat = this.activeSeat()
    if (Object.keys(this.fuxiProviders).length) {
      const providers: Record<string, FuxiProviderMeta> = {}
      for (const [k, v] of Object.entries(this.fuxiProviders)) providers[k] = { ...v }
      this.state.fuxiProviders = providers
    }
    const detectedPresets = detectAllAcpPresets()
    const presetId = this.currentAcpPreset()
    this.state.acp = {
      preset: presetId,
      name: this.acpConfig.label || 'Antigravity',
      detectedCommand: presetId === 'custom' ? null : detectedPresets[presetId],
      detectedPresets
    }
    const loadedItems = loadWorkItems(this.records, this.root)
    this.state.items = loadedItems.items
    this.recordsWritable = loadedItems.recordsWritable
    if (loadedItems.recordsWarning) this.state.recordsWarning = loadedItems.recordsWarning
    // 启动后稍等一会儿在后台回收一次快照库，不挡启动
    setTimeout(() => this.maybePruneSnapshots(true), 30_000).unref?.()
  }
  /** 按保留策略回收快照库。任务记录读不了时不回收：不知道哪些轮次还要差异。 */
  maybePruneSnapshots(force = false): Promise<void> {
    if (this.pruning) return this.pruning
    if (this.closing || !this.recordsWritable || this.preparingBoard) return Promise.resolve()
    if (!force && Date.now() - this.lastPrune < PRUNE_INTERVAL_MS) return Promise.resolve()
    this.lastPrune = Date.now()
    this.pruning = this.pruneSnapshots()
      .catch(() => { /* 回收失败不影响任务，下次再试 */ })
      .finally(() => { this.pruning = null })
    return this.pruning
  }
  private async pruneSnapshots(): Promise<void> {
    const runs = this.state.items.flatMap(item => item.runs)
    const { live, expired } = planSnapshotRetention(runs)
    for (const run of expired) run.roundChanges!.pruned = true
    if (expired.length) await this.persist() // 先落盘「已清理」，再删对象，免得记录指向已删的快照
    const result = await pruneRoundSnapshots(this.baselines, live)
    if (result.broken.length) {
      const broken = new Set(result.broken)
      for (const run of runs) {
        if (run.roundChanges && !run.roundChanges.pruned && (broken.has(run.roundChanges.before) || broken.has(run.roundChanges.after))) run.roundChanges.pruned = true
      }
    }
    if (this.imageWrites.size === 0) {
      await pruneOrphanImages(this.root, this.state.items)
    }
    if (expired.length || result.broken.length) this.changed()
  }
  snapshot(): AgentState {
    const snap = structuredClone(this.state)
    const profiles: Partial<Record<AcpPresetId, AcpBackendConfig>> = {}
    for (const [id, cfg] of Object.entries(this.acpProfiles) as [AcpPresetId, AcpBackendConfig][]) {
      profiles[id] = { ...cfg, args: [...cfg.args] }
    }
    if (Object.keys(profiles).length) snap.acpProfiles = profiles
    if (Object.keys(this.fuxiProviders).length) {
      const providers: Record<string, FuxiProviderMeta> = {}
      for (const [k, v] of Object.entries(this.fuxiProviders)) providers[k] = { ...v }
      snap.fuxiProviders = providers
    }
    return snap
  }
  hasBoardItem(id: string, board: string): boolean {
    return this.state.items.some(item => item.id === id && item.board === board)
  }
  activeItemBoard(): string | null {
    return this.item()?.board ?? null
  }
  private item(): AgentWorkItem | undefined { return this.state.items.find(item => item.id === this.state.activeItemId && !item.archived) }
  private currentRun(): AgentRun | undefined { return this.item()?.runs.at(-1) }
  private ensureTelemetry(): AgentTelemetry {
    if (!this.state.telemetry) {
      this.state.telemetry = {
        contextTokens: 0,
        contextLimit: 0,
        cacheHitRate: null,
        cacheObservations: 0
      }
    }
    return this.state.telemetry
  }
  private syncRunUsage(run: AgentRun, telemetry: AgentTelemetry): void {
    const prev = run.usage
    run.usage = {
      spentTokens: telemetry.spentTokens ?? prev?.spentTokens ?? 0,
      requestsUsed: telemetry.requestsUsed ?? prev?.requestsUsed ?? 0,
      cacheHitRate: telemetry.cacheHitRate,
      cacheObservations: telemetry.cacheObservations,
      contextTokens: telemetry.contextTokens,
      contextLimit: telemetry.contextLimit,
      ...(telemetry.estimatedCost !== undefined
        ? { estimatedCost: telemetry.estimatedCost }
        : prev?.estimatedCost !== undefined
          ? { estimatedCost: prev.estimatedCost }
          : {})
    }
  }
  private syncFinishedUsage(run: AgentRun, spentTokens?: number): void {
    if (this.state.telemetry) {
      if (spentTokens !== undefined) this.state.telemetry.spentTokens = spentTokens
      this.syncRunUsage(run, this.state.telemetry)
    } else if (spentTokens !== undefined) {
      run.usage = {
        ...(run.usage ?? { requestsUsed: 0 }),
        spentTokens
      }
    }
  }
  private clearDeltaTimer(): void {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer)
      this.deltaTimer = null
    }
    this.pendingDelta = null
  }
  private changed(): void {
    if (this.closing) return
    this.clearDeltaTimer()
    if (this.emitTimer) clearTimeout(this.emitTimer)
    this.emitTimer = null
    this.emit('state', this.snapshot())
    if (this.persistTimer) clearTimeout(this.persistTimer)
    this.persistTimer = setTimeout(() => { this.persistTimer = null; void this.persist().catch(error => this.report(error)) }, 250)
  }
  private flushPendingDelta(): void {
    const pending = this.pendingDelta
    this.pendingDelta = null
    if (!pending || this.closing) return
    const targetItem = this.state.items.find(i => i.id === pending.itemId && !i.archived)
    const targetRun = targetItem?.runs.find(r => r.id === pending.runId)
    if (!targetItem || !targetRun) return
    const event: AgentDeltaEvent = {
      board: targetItem.board,
      itemId: targetItem.id,
      runId: targetRun.id,
      ...(pending.draft ? { draft: targetRun.draft } : {}),
      ...(pending.thinkingDraft ? { thinkingDraft: targetRun.thinkingDraft ?? '' } : {}),
      ...(pending.telemetry && this.state.telemetry ? { telemetry: { ...this.state.telemetry } } : {})
    }
    this.emit('delta', event)
  }
  private streamDelta(run: AgentRun | undefined, fields: { draft?: boolean; thinkingDraft?: boolean; telemetry?: boolean }): void {
    if (this.closing) return
    const active = this.item()
    const owner = run ? (active?.runs.includes(run) ? active : this.state.items.find(i => !i.archived && i.runs.includes(run))) : undefined
    if (!run || !owner) {
      // Idle telemetry update (e.g. session/new usage_update or idle context): keep throttled state emit
      if (!this.emitTimer) this.emitTimer = setTimeout(() => { this.emitTimer = null; this.emit('state', this.snapshot()) }, 40)
      return
    }
    if (this.pendingDelta && this.pendingDelta.runId !== run.id) {
      if (this.deltaTimer) { clearTimeout(this.deltaTimer); this.deltaTimer = null }
      this.flushPendingDelta()
    }
    if (!this.pendingDelta) {
      this.pendingDelta = { itemId: owner.id, runId: run.id, draft: false, thinkingDraft: false, telemetry: false }
    }
    if (fields.draft) this.pendingDelta.draft = true
    if (fields.thinkingDraft) this.pendingDelta.thinkingDraft = true
    if (fields.telemetry) this.pendingDelta.telemetry = true
    if (!this.deltaTimer) {
      this.deltaTimer = setTimeout(() => {
        this.deltaTimer = null
        this.flushPendingDelta()
      }, 40)
    }
  }
  private async persist(): Promise<void> {
    if (this.persistTimer) { clearTimeout(this.persistTimer); this.persistTimer = null }
    if (!this.recordsWritable) return
    const items = compactItems(this.state.items, this.state.activeItemId)
    if (items.length < this.state.items.length) {
      const keptIds = new Set(items.map(item => item.id))
      this.state.items = this.state.items.filter(item => keptIds.has(item.id))
    }
    await atomicWriteJson(this.records, { version: 1, items })
  }
  private report(error: unknown): void {
    this.state.error = error instanceof Error ? error.message : 'Agent 操作失败'
    this.emit('state', this.snapshot())
  }
  private requireIdle(): void { if (this.state.busy) throw new Error('请先等待当前任务结束或停止任务') }
  private requireRecording(): void { if (!this.recordsWritable) throw new Error(this.state.recordsWarning || '任务记录不可写') }
  /**
   * 当前任务只能查看时不发消息：只读的历史任务、没恢复的 ACP 原会话，都不能塞进新会话冒充旧任务，
   * 也不能悄悄另起任务。
   */
  private requireWritableTask(): void {
    if (this.state.readOnlyTask) throw new Error('这项任务的工作目录已不存在，只能查看记录；请重新选择项目后开始新任务。')
    if (this.currentEngine() !== 'acp' || !this.state.acpResume) return
    throw new Error(this.state.acpResume.reason === 'error'
      ? '原会话还没恢复：请先重试恢复，或开始新任务。'
      : '这项任务的会话无法恢复，只能查看记录；请开始新任务。')
  }
  /** 只读查看时给用户看的说明：工作目录已不存在。 */
  private missingWorkspaceTask(item: AgentWorkItem, cwd: string): ReadOnlyTask {
    return { itemId: item.id, message: `这项任务的工作目录已不存在或无法访问（${cwd}），记录只能查看；要接着做请重新选择项目后开始新任务。` }
  }
  private currentEngine(): AgentEngine { return this.state.engine === 'acp' ? 'acp' : 'fuxi' }
  private currentAcpPreset(): AcpPresetId { return isAcpPresetId(this.acpConfig.preset) ? this.acpConfig.preset : 'antigravity' }
  private activeSeat(): string { return this.currentEngine() === 'acp' ? (this.acpConfig.seat || DEFAULT_ACP_SEAT) : AGENT_SEAT }
  // 内置 ACP 会话的桥接沿用这个席位，即使用户改过名字也按真实预设选读取策略。
  canvasReadPreset(viewer: string | null): AcpPresetId | undefined {
    return this.currentEngine() === 'acp' && viewer === this.activeSeat() ? this.currentAcpPreset() : undefined
  }
  private isBackendAlive(): boolean { return this.currentEngine() === 'acp' ? Boolean(this.acpClient?.alive) : Boolean(this.client?.alive) }
  /** 算出打补丁后的配置，不改任何状态：切到别的预设时以那个预设自己保存的配置为底。 */
  private mergeAcpConfig(patch?: Partial<AcpBackendConfig>): AcpBackendConfig {
    if (!patch) return this.acpConfig
    const nextPreset: AcpPresetId = isAcpPresetId(patch.preset) ? patch.preset : this.currentAcpPreset()
    const base = nextPreset === this.currentAcpPreset()
      ? this.acpConfig
      : (this.acpProfiles[nextPreset] ?? normalizeAcpConfig(acpPresetDefaults(nextPreset)))
    return normalizeAcpConfig({
      preset: nextPreset,
      command: patch.command !== undefined ? patch.command : base.command,
      args: patch.args !== undefined ? patch.args : base.args,
      seat: patch.seat !== undefined && patch.seat.trim() ? patch.seat : base.seat,
      label: patch.label !== undefined && patch.label.trim() ? patch.label : base.label
    })
  }
  /** 采用一份配置：成为当前配置，并记作该预设自己的那份。 */
  private commitAcpConfig(cfg: AcpBackendConfig): void {
    this.acpConfig = cfg
    this.acpProfiles[cfg.preset ?? 'antigravity'] = cfg
  }
  private async persistHostSettings(): Promise<void> {
    await mkdir(this.root, { recursive: true })
    const payload = buildHostSettingsPayload({
      approvalMode: this.state.approvalMode,
      engine: this.currentEngine(),
      preset: this.currentAcpPreset(),
      acpProfiles: this.acpProfiles,
      acpTrusted: this.acpTrusted,
      fuxiProviders: this.fuxiProviders
    })
    await atomicWriteJson(this.settingsPath, payload)
  }
  private resolveAcpBinary(cfg: AcpBackendConfig = this.acpConfig): string {
    return this.options.acpExecutable
      ? this.options.acpExecutable(cfg.command)
      : resolveAcpCommand(cfg.command, process.env, undefined, process.platform, cfg.preset ?? 'antigravity')
  }
  /**
   * 启动前核对命令：内置预设用自动探测的程序和默认参数，直接放行；用户指定了程序或改过参数的，
   * 首次由主进程对话框给用户看实际程序和参数，确认后记住指纹，之后同一组合（只改席位名、重连、切回来）不再问。
   * 返回解析出的程序路径；用户取消时抛错，调用方什么都不改。
   */
  private async reviewAcpLaunch(cfg: AcpBackendConfig): Promise<string> {
    const command = this.resolveAcpBinary(cfg)
    if (isBuiltinAcpLaunch(cfg)) return command
    const fingerprint = acpLaunchFingerprint(command, cfg.args)
    if (this.acpTrusted.includes(fingerprint)) return command
    const confirmed = this.options.confirmAcpLaunch
      ? await this.options.confirmAcpLaunch({
          preset: cfg.preset ?? 'antigravity',
          label: cfg.label || acpPresetSpec(cfg.preset)?.label || '自定义 ACP',
          command,
          args: [...cfg.args]
        })
      : false
    if (!confirmed) throw new Error('没有确认启动这个 ACP 程序，原来的连接和配置保持不变。')
    this.acpTrusted = [...this.acpTrusted.filter(v => v !== fingerprint), fingerprint].slice(-ACP_TRUST_LIMIT)
    return command
  }
  /** 切换前预先核对；程序找不到时不拦，留给连接时报出具体原因。 */
  private async preflightAcpLaunch(cfg: AcpBackendConfig): Promise<void> {
    try { this.resolveAcpBinary(cfg) } catch { return }
    await this.reviewAcpLaunch(cfg)
  }
  private acpHost(): AcpClient {
    if (!this.acpClient?.alive) throw new Error('ACP 服务未连接，请点击重新连接')
    return this.acpClient
  }
  private clearAcpPermissions(cancel = false): void {
    if (cancel) {
      for (const entry of this.pendingAcpPermissions.values()) {
        try { entry.respond({ outcome: 'cancelled' }) } catch {}
      }
    }
    this.pendingAcpPermissions.clear()
  }
  private async stopBackends(): Promise<void> {
    this.clearAcpPermissions(true)
    const fuxi = this.client
    const acp = this.acpClient
    const sid = this.sessionId
    this.client = null
    this.acpClient = null
    this.sessionId = ''
    this.activeAcpRunId = null
    this.acpCancelRequested = false
    this.acpPrePlanMode = null
    this.acpToolInputs.clear()
    this.acpFallbackTools.clear()
    this.clearAcpCancelTimer()
    // 当前代理和之前没能结束的代理都再结束一次；仍没确认退出的继续记着，它们退出之前不启动新代理
    const pending = [...this.acpStuck]
    const [, acpExited, ...stuckExited] = await Promise.all([
      fuxi ? fuxi.stop().catch(() => undefined) : Promise.resolve(),
      acp ? acp.stop(sid).catch(() => false) : Promise.resolve(true),
      ...pending.map(client => client.stop().catch(() => false))
    ])
    this.acpStuck = [
      ...pending.filter((_, i) => !stuckExited[i]),
      ...(acp && !acpExited ? [acp] : [])
    ]
  }
  private host(): AgentClient {
    if (!this.client?.alive) throw new Error('内核未连接，请点击重新连接')
    return this.client
  }
  private async withTransition<T>(fn: () => Promise<T>): Promise<T> {
    if (this.transitioning) throw new Error('另一项操作正在进行，请稍候')
    this.transitioning = true
    try { return await fn() }
    finally { this.transitioning = false }
  }
  /** 未连接时面板上显示的 ACP 基本信息：当前预设、名称和本机探测结果。 */
  private acpBaseInfo(): NonNullable<AgentState['acp']> {
    const detectedPresets = detectAllAcpPresets()
    const presetId = this.currentAcpPreset()
    return {
      preset: presetId,
      name: this.acpConfig.label || acpPresetSpec(presetId)?.label || '自定义 ACP',
      detectedCommand: presetId === 'custom' ? null : detectedPresets[presetId],
      detectedPresets
    }
  }
  async setEngine(engine: AgentEngine, board: string, acpConfig?: Partial<AcpBackendConfig>): Promise<void> {
    if (!isAgentEngine(engine)) throw new Error('未知的 Agent 后端')
    return this.withTransition(async () => {
      this.requireIdle()
      if (this.connecting) await this.connecting.catch(() => undefined)
      const nextAcp = acpConfig ? this.mergeAcpConfig(acpConfig) : this.acpConfig
      const configChanged = !sameAcpConfig(nextAcp, this.acpConfig)
      const engineChanged = engine !== this.currentEngine()
      if (!engineChanged && !configChanged && this.isBackendAlive() && this.state.connection === 'ready') return
      // 先核对要启动的程序；用户取消时直接返回，原连接和配置都不动
      if (engine === 'acp') await this.preflightAcpLaunch(nextAcp)
      this.commitAcpConfig(nextAcp)
      this.state = {
        ...this.state,
        engine,
        seat: engine === 'acp' ? (this.acpConfig.seat || DEFAULT_ACP_SEAT) : AGENT_SEAT,
        acpConfig: { ...this.acpConfig, args: [...this.acpConfig.args] },
        acp: this.acpBaseInfo(),
        acpResume: undefined,
        readOnlyTask: undefined,
        workspace: this.state.readOnlyTask ? '' : this.state.workspace,
        connection: 'starting',
        error: null,
        telemetry: undefined,
        toolLabels: undefined,
        toolStorage: undefined,
        activeItemId: null,
        provider: '',
        model: '',
        choices: [],
        setupNeeded: engine === 'fuxi'
      }
      this.changed()
      await this.stopBackends()
      try {
        await this.persistHostSettings()
      } catch (error) {
        this.state.connection = 'error'
        this.report(error)
        throw error
      }
      await this.connect(board, { forceOpen: true })
    })
  }
  async setAcpConfig(config: Partial<AcpBackendConfig>, board: string): Promise<void> {
    return this.withTransition(async () => {
      this.requireIdle()
      if (this.connecting) await this.connecting.catch(() => undefined)
      const next = this.mergeAcpConfig(config)
      // 确认后才保存并启动；取消时原连接和配置都不动
      await this.preflightAcpLaunch(next)
      this.commitAcpConfig(next)
      const activeAcp = this.currentEngine() === 'acp'
      this.state = {
        ...this.state,
        acpConfig: { ...this.acpConfig, args: [...this.acpConfig.args] },
        seat: this.activeSeat(),
        acp: this.acpBaseInfo(),
        ...(activeAcp
          ? {
              acpResume: undefined,
              readOnlyTask: undefined,
              workspace: this.state.readOnlyTask ? '' : this.state.workspace,
              connection: 'starting' as const,
              error: null,
              telemetry: undefined,
              toolLabels: undefined,
              toolStorage: undefined,
              activeItemId: null,
              provider: '',
              model: '',
              choices: []
            }
          : {})
      }
      this.changed()
      if (activeAcp) {
        await this.stopBackends()
        try {
          await this.persistHostSettings()
        } catch (error) {
          this.state.connection = 'error'
          this.report(error)
          throw error
        }
        await this.connect(board, { forceOpen: true })
      } else {
        await this.persistHostSettings()
      }
    })
  }
  async setAcpConfigOption(configId: string, value: string): Promise<void> {
    return this.withTransition(async () => {
      this.requireIdle()
      if (this.currentEngine() !== 'acp') throw new Error('当前不是 ACP 模式')
      if (!this.sessionId) throw new Error('ACP 会话尚未就绪')
      const hasConfigOpt = Boolean(this.state.acp?.configOptions?.some(o => o.id === configId))
      const isModeOption = configId === 'mode'
        || this.state.acp?.configOptions?.some(o => o.id === configId && o.category === 'mode')
      if (isModeOption) {
        await this.switchAcpMode(hasConfigOpt ? { via: 'config', configId } : { via: 'mode' }, value)
        this.acpPrePlanMode = null
        return
      }
      const res = await this.acpHost().setConfigOption(this.sessionId, configId, value)
      const nextOptions = normalizeAcpConfigOptions(res?.configOptions) ?? this.state.acp?.configOptions
      const modeOpt = nextOptions?.find(o => o.id === 'mode' || o.category === 'mode')
      this.state.acp = {
        ...(this.state.acp ?? { name: this.acpConfig.label || 'Antigravity' }),
        ...(nextOptions ? { configOptions: nextOptions } : {}),
        ...(modeOpt?.currentValue ? { currentModeId: modeOpt.currentValue } : {})
      }
      if (this.acpModelViaConfigId && configId === this.acpModelViaConfigId) {
        this.state.model = value
      } else {
        this.state.model = syncModelFromConfigOptions(nextOptions, this.state.choices, this.state.model)
      }
      this.changed()
    })
  }
  async connect(board: string, target?: { item?: AgentWorkItem; cwd?: string; forceOpen?: boolean }): Promise<void> {
    if (this.connecting) {
      await this.connecting
      if (target?.forceOpen || this.board !== board) await this.connect(board, target)
      return
    }
    if (this.state.busy) return
    if (!target?.forceOpen && this.isBackendAlive() && this.state.connection === 'ready' && this.board === board) return
    this.connecting = this.connectInner(board, target).finally(() => { this.connecting = null })
    return this.connecting
  }
  private async connectInner(board: string, target?: { item?: AgentWorkItem; cwd?: string; forceOpen?: boolean }): Promise<void> {
    this.requireIdle()
    this.state.connection = 'starting'
    this.state.error = null
    this.state.seat = this.activeSeat()
    this.changed()
    try {
      const engine = this.currentEngine()
      const project = this.projectDirs.get(board)
      // 两种后端可能共用工作目录。旧 ACP 仍在运行时，切到 Fuxi 也要等它退出。
      this.acpStuck = this.acpStuck.filter(client => !client.hasExited)
      if (this.acpStuck.length) {
        const pids = this.acpStuck.map(client => client.pid).filter(Boolean).join('、')
        throw new Error(`上一次没能结束的代理进程${pids ? `（PID ${pids}）` : ''}还在运行；请先在任务管理器里结束它，再重新连接。`)
      }
      if (engine === 'acp') {
        if (!this.acpClient?.alive) {
          // 旧版留下的自定义命令、手改过的设置文件：第一次启动前同样要用户确认
          const wasTrusted = this.acpTrusted.length
          const command = await this.reviewAcpLaunch(this.acpConfig)
          if (this.acpTrusted.length !== wasTrusted) await this.persistHostSettings().catch(error => this.report(error))
          this.acpCommandPath = command
          const loginHint = acpPresetSpec(this.acpConfig.preset)?.loginHint
          // 不继承应用自己的工作目录：那是安装目录，代理拉起的 MCP 子进程没退干净时会占住它，旧包没法改名
          await mkdir(this.root, { recursive: true })
          const client = new AcpClient({ command, args: [...this.acpConfig.args], cwd: this.root, ...(loginHint ? { loginHint } : {}) })
          this.acpClient = client
          // 被宿主放弃的旧连接在退出前可能还有输出：只处理当前连接的事件
          client.on('update', (update: AcpSessionUpdate) => { if (this.acpClient === client) this.onAcpUpdate(update) })
          client.on('permission', (req: AcpPermissionRequest) => {
            if (this.acpClient === client) this.onAcpPermission(req)
            else req.respond({ outcome: 'cancelled' })
          })
          client.on('disconnected', (error: Error) => {
            if (this.acpClient !== client) return
            const finishing = this.acpFinishingRunId
            this.acpClient = null
            this.clearAcpPermissions(false)
            this.autoApproved.clear()
            this.activeAcpRunId = null
            this.acpCancelRequested = false
            this.acpPrePlanMode = null
            this.clearAcpCancelTimer()
            if (this.closing) {
              this.state.connection = 'offline'
              this.state.busy = false
              return
            }
            this.state.connection = 'offline'
            this.state.error = error.message
            this.state.acpResume = undefined
            // 已经收到的回复和思考并入正文，断线后照样留在记录里；正在收尾的那一轮由收尾自己落盘、放开任务
            const interrupted = this.interruptRuns('ACP 连接已中断，尚未确认的工具结果保持未知；计划需要重新确认。', finishing)
            this.changed()
            if (!finishing) this.runSettlement = this.settleInterruptedRuns(interrupted).catch(error => this.report(error))
          })
          await client.start()
        }
        const presetId = this.currentAcpPreset()
        // 重连时接着用户当前选中的任务（它是用户自己打开的）；没有才取这块画板最近的一项
        const preferred = this.preferredItem(board)
        const item = target
          ? target.item
          : preferred ?? [...this.state.items].reverse().find(item =>
              item.board === board && !item.archived && (item.engine ?? 'fuxi') === 'acp' && (item.acpPreset ?? 'antigravity') === presetId && (!project || sameDir(item.cwd, project))
            )
        await this.openAcpWorkspace(board, item, target?.cwd, { explicit: Boolean(target?.item), keepSelected: Boolean(!target && preferred) })
        return
      }
      if (!this.client?.alive) {
        const executable = this.options.executable()
        const client = new AgentClient({ command: executable, args: ['--host', '--host-data', this.root, '--config', join(this.root, 'config.toml')] })
        this.client = client
        client.on('event', (event: HostEvent) => this.onEvent(event))
        client.on('disconnected', (error: Error) => this.onFuxiDisconnected(client, error))
        await client.start()
      }
      const preferred = this.preferredItem(board)
      const item = target
        ? target.item
        : preferred ?? [...this.state.items].reverse().find(item => item.board === board && !item.archived && (item.engine ?? 'fuxi') === 'fuxi' && (!project || sameDir(item.cwd, project)))
      await this.openWorkspace(board, item, target?.cwd, { explicit: Boolean(target?.item), keepSelected: Boolean(!target && preferred) })
    } catch (error) {
      this.state.connection = 'error'
      this.report(error)
      throw error
    }
  }
  /**
   * ACP 原会话没能恢复、或任务只能只读查看：不换成新会话、不改原任务的会话 ID。任务记录照常显示，
   * 发消息前要用户重试恢复（再次提交原 ID）或明确开始新任务。
   */
  private markAcpDetached(board: string, item: AgentWorkItem, cwd: string, workspaceWarning: string | undefined, lock: { acpResume: AcpResumeFailure } | { readOnlyTask: ReadOnlyTask }): void {
    for (const work of this.state.items) for (const run of work.runs) {
      if (run.status === 'planned') { run.status = 'interrupted'; run.error = '会话已切换，请重新拟定计划后执行。' }
    }
    this.board = board
    this.sessionId = ''
    this.acpModelViaConfigId = null
    this.acpPrePlanMode = null
    this.hasRequestContext = false
    const init = this.acpClient?.initialized
    this.state = {
      ...this.state,
      engine: 'acp',
      seat: this.activeSeat(),
      activeItemId: item.id,
      workspace: cwd,
      workspaceWarning,
      connection: 'ready',
      error: null,
      provider: 'acp',
      model: '',
      choices: [],
      setupNeeded: false,
      vision: init?.agentCapabilities?.promptCapabilities?.image === true,
      toolLabels: undefined,
      toolStorage: undefined,
      telemetry: undefined,
      acpConfig: { ...this.acpConfig, args: [...this.acpConfig.args] },
      acp: {
        ...this.acpBaseInfo(),
        name: init?.agentInfo?.title || init?.agentInfo?.name || this.acpConfig.label || 'ACP',
        ...(init?.agentInfo?.version ? { version: init.agentInfo.version } : {}),
        command: this.acpCommandPath
      },
      acpResume: 'acpResume' in lock ? lock.acpResume : undefined,
      readOnlyTask: 'readOnlyTask' in lock ? lock.readOnlyTask : undefined
    }
    this.changed()
  }
  /** 当前选中、且属于这块画板和当前引擎（ACP 还要同一预设）的任务。 */
  private preferredItem(board: string): AgentWorkItem | undefined {
    const active = this.item()
    if (!active || active.board !== board) return undefined
    const engine = this.currentEngine()
    if ((active.engine ?? 'fuxi') !== engine) return undefined
    if (engine === 'acp' && (active.acpPreset ?? 'antigravity') !== this.currentAcpPreset()) return undefined
    return active
  }
  private async lockMissingWorkspace(item: AgentWorkItem): Promise<boolean> {
    if (await stat(item.cwd).then(info => info.isDirectory(), () => false)) return false
    this.markReadOnly(item.board, item, item.cwd)
    return true
  }
  /**
   * 任务的工作目录已不存在：只读显示它的记录，不在别的目录里接着它的会话。
   * 代理或内核没在运行时也可以看，连接状态如实显示为未连接。
   */
  private markReadOnly(board: string, item: AgentWorkItem, cwd: string): void {
    if (this.currentEngine() === 'acp') {
      if (this.sessionId && this.acpClient?.alive) void this.acpClient.closeSession(this.sessionId)
      this.markAcpDetached(board, item, cwd, undefined, { readOnlyTask: this.missingWorkspaceTask(item, cwd) })
    } else {
      this.markFuxiReadOnly(board, item, cwd)
    }
    if (!this.isBackendAlive()) {
      this.state.connection = 'offline'
      this.changed()
    }
  }
  /**
   * Fuxi 的历史任务只能只读查看（工作目录已不存在）：不打开工作区、不在别的目录里接着它的会话，
   * 任务记录照常显示，要接着做先开始新任务。
   */
  private markFuxiReadOnly(board: string, item: AgentWorkItem, cwd: string): void {
    for (const work of this.state.items) for (const run of work.runs) {
      if (run.status === 'planned') { run.status = 'interrupted'; run.error = '会话已切换，请重新拟定计划后执行。' }
    }
    this.board = board
    this.sessionId = ''
    this.hasRequestContext = false
    this.state = {
      ...this.state,
      engine: 'fuxi',
      seat: AGENT_SEAT,
      activeItemId: item.id,
      workspace: cwd,
      workspaceWarning: undefined,
      connection: 'ready',
      error: null,
      telemetry: undefined,
      acpResume: undefined,
      readOnlyTask: this.missingWorkspaceTask(item, cwd)
    }
    this.changed()
  }
  /** opts.explicit：用户主动打开这项任务；opts.keepSelected：重连时接着用户当前选中的任务（工作目录不在时同样只读，不另起新任务） */
  private async openAcpWorkspace(board: string, item?: AgentWorkItem, cwdOverride?: string, opts?: { explicit?: boolean; keepSelected?: boolean }): Promise<void> {
    const key = createHash('sha256').update(board).digest('hex').slice(0, 16)
    let fallbackWorkspace = this.defaultWorkspace(board)
    let workspaceWarning: string | undefined = undefined
    const candidate = cwdOverride || item?.cwd || fallbackWorkspace
    const acp = this.acpHost()
    const prevSession = this.sessionId
    if (candidate && !(await stat(candidate).then(info => info.isDirectory(), () => false))) {
      if ((opts?.explicit || opts?.keepSelected) && item && !cwdOverride) {
        // 用户主动打开或正选着的历史任务：照常显示这项任务的记录，只读；不在别的目录里接着它的会话
        this.markReadOnly(board, item, candidate)
        return
      }
      item = undefined
      cwdOverride = undefined
      fallbackWorkspace = ''
      workspaceWarning = '原工作目录已不存在或无法访问，历史记录已保留。当前使用应用专用目录，请重新选择项目后开始新任务。'
    }
    const cwd = cwdOverride || item?.cwd || fallbackWorkspace || join(this.root, 'workspaces', key)
    if (!cwdOverride && !item && !fallbackWorkspace) await mkdir(cwd, { recursive: true })
    const mcpServers = toAcpMcpServers(this.options.mcpServers, this.activeSeat())
    let session: AcpSessionResult | undefined
    try {
      if (item && (item.engine ?? 'fuxi') === 'acp' && item.sessionId) {
        const result = await acp.resumeOrLoadSession(item.sessionId, cwd, mcpServers)
        if (result.status === 'resumed') {
          session = result.session
        } else {
          const label = this.acpConfig.label || acpPresetSpec(this.acpConfig.preset)?.label || '当前代理'
          const failure: NonNullable<AgentState['acpResume']> = result.status === 'unsupported'
            ? { itemId: item.id, reason: 'unsupported', message: `${label} 没有提供恢复历史会话的能力，这项任务的记录只能查看；要接着做请开始新任务。` }
            : { itemId: item.id, reason: 'error', message: `没能恢复原会话（${result.error.message}）。原任务和会话都还保留着，可以重试恢复，或开始新任务。` }
          if (failure.reason === 'unsupported' && !opts?.explicit) {
            // 自动连接时不卡在旧任务上：开新会话，旧任务留在任务列表里，打开它就能看记录
            workspaceWarning = failure.message
            item = undefined
          } else {
            if (prevSession) void acp.closeSession(prevSession)
            this.markAcpDetached(board, item, cwd, workspaceWarning, { acpResume: failure })
            return
          }
        }
      }
      session ??= await acp.newSession(cwd, mcpServers)
    } catch (error) {
      this.state.connection = 'error'
      for (const work of this.state.items) for (const run of work.runs) {
        if (run.status === 'planned') { run.status = 'interrupted'; run.error = 'ACP 工作区打开失败，原计划已失效，请重新拟定。' }
      }
      this.report(error)
      this.changed()
      throw error
    }
    if (!session || typeof session.sessionId !== 'string' || !session.sessionId.trim()) {
      const error = new Error('ACP 服务未返回会话 ID')
      this.state.connection = 'error'
      this.report(error)
      this.changed()
      throw error
    }
    if (prevSession && prevSession !== session.sessionId) {
      void acp.closeSession(prevSession)
    }
    for (const work of this.state.items) for (const run of work.runs) {
      if (run.status === 'planned') { run.status = 'interrupted'; run.error = '会话已切换，请重新拟定计划后执行。' }
    }
    this.boardWorkspaces.set(board, cwd)
    this.board = board
    this.sessionId = session.sessionId
    if (item) {
      item.sessionId = session.sessionId
      item.engine = 'acp'
      item.acpPreset = this.currentAcpPreset()
    }
    this.hasRequestContext = false
    const init = acp.initialized
    const configOptions = normalizeAcpConfigOptions(session.configOptions)
    const { choices, model, modelViaConfigId } = mapAcpChoices(session, configOptions)
    this.acpModelViaConfigId = modelViaConfigId
    const tier = acpTierName(session._meta)
    // 新会话的模式由代理决定，宿主切进规划前记下的模式不再适用
    this.acpPrePlanMode = null
    this.state = {
      ...this.state,
      engine: 'acp',
      seat: this.activeSeat(),
      activeItemId: item?.id ?? null,
      workspace: cwd,
      workspaceWarning,
      connection: 'ready',
      error: null,
      provider: 'acp',
      model,
      choices,
      setupNeeded: false,
      // 只有代理明确声明能收图片时才附画布截图；缺省按不支持处理，只发文字和画布结构
      vision: init?.agentCapabilities?.promptCapabilities?.image === true,
      toolLabels: undefined,
      toolStorage: undefined,
      telemetry: undefined,
      acpConfig: { ...this.acpConfig, args: [...this.acpConfig.args] },
      acp: {
        ...this.acpBaseInfo(),
        name: init?.agentInfo?.title || init?.agentInfo?.name || this.acpConfig.label || 'ACP',
        ...(init?.agentInfo?.version ? { version: init.agentInfo.version } : {}),
        ...(tier ? { tier } : {}),
        command: this.acpCommandPath,
        ...(session.modes?.availableModes ? { modes: session.modes.availableModes } : {}),
        ...(session.modes?.currentModeId ? { currentModeId: session.modes.currentModeId } : {}),
        ...(configOptions ? { configOptions } : {})
      },
      acpResume: undefined,
      readOnlyTask: undefined
    }
    this.changed()
  }
  private async openWorkspace(board: string, item?: AgentWorkItem, cwdOverride?: string, opts?: { explicit?: boolean; keepSelected?: boolean }): Promise<void> {
    const key = createHash('sha256').update(board).digest('hex').slice(0, 16)
    let fallbackWorkspace = this.defaultWorkspace(board)
    let workspaceWarning: string | undefined = undefined
    const candidate = cwdOverride || item?.cwd || fallbackWorkspace
    if (candidate && !(await stat(candidate).then(info => info.isDirectory(), () => false))) {
      if ((opts?.explicit || opts?.keepSelected) && item && !cwdOverride) {
        // 用户主动打开或正选着的历史任务：照常显示这项任务的记录，只读；不在别的目录里接着它的会话
        this.markReadOnly(board, item, candidate)
        return
      }
      item = undefined
      cwdOverride = undefined
      fallbackWorkspace = ''
      workspaceWarning = '原工作目录已不存在或无法访问，历史记录已保留。当前使用应用专用目录，请重新选择项目后开始新任务。'
    }
    const cwd = cwdOverride || item?.cwd || fallbackWorkspace || join(this.root, 'workspaces', key)
    if (!cwdOverride && !item && !fallbackWorkspace) await mkdir(cwd, { recursive: true })
    let ready: Ready
    try {
      ready = await this.host().request('workspace.open', {
        cwd, ...(item ? { session_id: item.sessionId } : { new_session: true }), mcp_servers: this.options.mcpServers,
        approval_mode: this.state.approvalMode
      }, false, 90_000) as Ready
    } catch (error) {
      this.state.connection = 'error'
      for (const work of this.state.items) for (const run of work.runs) {
        if (run.status === 'planned') { run.status = 'interrupted'; run.error = '工作区打开失败，原计划已失效，请重新拟定。' }
      }
      this.report(error)
      this.changed()
      throw error
    }
    if (!ready || typeof ready.session_id !== 'string' || !ready.session_id.trim()) {
      const error = new Error('内核未返回会话 ID')
      this.state.connection = 'error'
      this.report(error)
      this.changed()
      throw error
    }
    for (const work of this.state.items) for (const run of work.runs) {
      if (run.status === 'planned') { run.status = 'interrupted'; run.error = '会话已切换，请重新拟定计划后执行。' }
    }
    this.boardWorkspaces.set(board, cwd)
    this.board = board
    this.sessionId = ready.session_id
    if (item) item.sessionId = ready.session_id
    this.hasRequestContext = false
    this.state = {
      ...this.state, engine: 'fuxi', seat: AGENT_SEAT, acpResume: undefined, readOnlyTask: undefined,
      activeItemId: item?.id ?? null, workspace: cwd, workspaceWarning, connection: 'ready', error: null,
      provider: ready.provider, model: ready.model, choices: ready.choices ?? [], setupNeeded: ready.setup_needed, vision: ready.vision,
      toolLabels: toolLabels(ready.tools),
      telemetry: undefined,
      approvalMode: isApprovalMode(ready.approval_mode) ? ready.approval_mode : this.state.approvalMode,
      toolStorage: ready.tool_storage?.mode
        ? {
            mode: String(ready.tool_storage.mode),
            ...(ready.tool_storage.artifacts_dir ? { artifactsDir: String(ready.tool_storage.artifacts_dir) } : {}),
            ...(ready.tool_storage.jobs_dir ? { jobsDir: String(ready.tool_storage.jobs_dir) } : {})
          }
        : undefined
    }
    this.changed()
  }
  /** 编程模式选定项目文件夹。没连接时先记下，连上时用它；正连着这块画板就当场换过去 */
  async useProject(board: string, dir: string): Promise<void> {
    if (this.hasOpenBoard(board) && !sameDir(this.state.workspace, dir)) await this.setWorkspace(board, dir)
    this.projectDirs.set(board, dir)
  }
  /** 不接着旧任务时在哪个目录开工：选过项目文件夹就是它，其次是这块画板上次用的；空字符串是应用专用目录 */
  private defaultWorkspace(board: string): string {
    return this.projectDirs.get(board) ?? (this.state.readOnlyTask && this.board === board ? '' : this.boardWorkspaces.get(board) ?? '')
  }
  /** 正连着的是不是这块画板 */
  hasOpenBoard(board: string): boolean {
    return this.board === board && this.state.connection === 'ready'
  }
  async setWorkspace(board: string, path: string): Promise<void> {
    return this.withTransition(async () => {
      this.requireIdle()
      const resolved = await realpath(path)
      if (!(await stat(resolved)).isDirectory()) throw new Error('请选择文件夹')
      await this.connect(board, { cwd: resolved, forceOpen: true })
    })
  }
  async newTask(board: string): Promise<void> {
    return this.withTransition(async () => {
      this.requireIdle()
      await this.connect(board, { forceOpen: true })
    })
  }
  async openTask(id: string): Promise<void> {
    return this.withTransition(async () => {
      this.requireIdle()
      const item = this.state.items.find(item => item.id === id)
      if (!item) throw new Error('没有找到这项任务')
      if (item.archived) throw new Error('这项任务所属的画板已删除，记录已归档')
      // 已打开的任务也重新检查目录；原会话没恢复或此前只读时继续走下面的恢复流程。
      if (id === this.state.activeItemId && this.state.connection === 'ready' && this.state.acpResume?.itemId !== id && this.state.readOnlyTask?.itemId !== id) {
        await this.lockMissingWorkspace(item)
        return
      }
      const itemEngine: AgentEngine = item.engine === 'acp' ? 'acp' : 'fuxi'
      const itemPreset: AcpPresetId | undefined = itemEngine === 'acp' ? (item.acpPreset ?? 'antigravity') : undefined
      const presetMismatch = itemEngine === 'acp' && itemPreset !== this.currentAcpPreset()
      if (itemEngine !== this.currentEngine() || presetMismatch) {
        if (itemPreset) {
          // 换回这项任务所属的预设，沿用该预设保存的命令；没确认过的命令先问，取消就什么都不换
          const next = this.mergeAcpConfig({ preset: itemPreset })
          await this.preflightAcpLaunch(next)
          this.commitAcpConfig(next)
        }
        this.state = {
          ...this.state,
          engine: itemEngine,
          acpConfig: { ...this.acpConfig, args: [...this.acpConfig.args] },
          seat: itemEngine === 'acp' ? this.activeSeat() : AGENT_SEAT,
          acp: this.acpBaseInfo(),
          acpResume: undefined,
          readOnlyTask: undefined,
          workspace: this.state.readOnlyTask ? '' : this.state.workspace,
          connection: 'starting',
          error: null,
          telemetry: undefined,
          toolLabels: undefined,
          toolStorage: undefined,
          provider: '',
          model: '',
          choices: []
        }
        this.changed()
        await this.stopBackends()
        await this.persistHostSettings()
      }
      if (this.connecting) await this.connecting.catch(() => undefined)
      // 先选中这项任务：记录在本机，代理或内核连不上、启动失败也照样能看
      this.state.activeItemId = item.id
      this.changed()
      // 工作目录已经不在：只能只读查看，不必为它启动或连接代理
      if (await this.lockMissingWorkspace(item)) return
      await this.connect(item.board, { item, forceOpen: true })
    })
  }
  async deleteTask(id: string): Promise<void> {
    return this.withTransition(async () => {
      this.requireIdle()
      this.requireRecording()
      const idx = this.state.items.findIndex(item => item.id === id && !item.archived)
      if (idx < 0) throw new Error('没有找到这项任务')
      const [removed] = this.state.items.splice(idx, 1)
      if (this.state.activeItemId === id) {
        this.state.activeItemId = null
        if (this.isBackendAlive() && this.state.connection === 'ready') {
          if (this.currentEngine() === 'acp') await this.openAcpWorkspace(removed.board, undefined, removed.cwd)
          else await this.openWorkspace(removed.board, undefined, removed.cwd)
        } else {
          this.changed()
        }
      } else {
        this.changed()
      }
      await this.persist()
      setTimeout(() => void this.maybePruneSnapshots(true), 1_000).unref?.()
    })
  }
  async configure(draft: ProviderDraft): Promise<void> {
    return this.withTransition(async () => {
      this.requireIdle()
      if (this.currentEngine() !== 'fuxi') throw new Error('模型 API 配置仅适用于内置 Fuxi 内核')
      if (typeof draft.credential !== 'string' || !draft.credential.trim()) throw new Error('请填写 API Key 或 env:环境变量名')
      await this.host().request('provider.add', draft, true)
      const meta: FuxiProviderMeta = {
        protocol: draft.protocol,
        name: draft.name,
        base_url: draft.base_url,
        model: draft.model,
        context_window: draft.context_window,
        max_tokens: draft.max_tokens,
        vision: draft.vision
      }
      this.fuxiProviders[meta.name] = meta
      const providers: Record<string, FuxiProviderMeta> = {}
      for (const [k, v] of Object.entries(this.fuxiProviders)) providers[k] = { ...v }
      this.state.fuxiProviders = providers
      await this.persistHostSettings()
      this.changed()
      if (this.state.setupNeeded || this.state.provider !== draft.name || this.state.model !== draft.model) await this.selectModelInner(draft.name, draft.model)
    })
  }
  /** 切换审批模式；内核已连上时当场生效（进行中的任务也从下一个工具调用起生效）。YOLO 只在本次运行内有效。 */
  async setApprovalMode(mode: ApprovalMode): Promise<void> {
    if (!isApprovalMode(mode)) throw new Error('审批模式无效')
    if (this.state.connection === 'starting' || this.connecting) throw new Error('内核正在连接，请稍后再切换审批模式')
    if (this.currentEngine() === 'fuxi' && this.state.connection === 'ready' && this.client) {
      const result = await this.host().request('session.set_approval_mode', { mode }) as { mode?: unknown } | undefined
      if (result && result.mode !== undefined && result.mode !== mode) throw new Error('内核没有切换到所选的审批模式')
    }
    this.state.approvalMode = mode
    await this.persistHostSettings()
    this.changed()
  }
  private async selectModelInner(provider: string, model: string): Promise<void> {
    this.requireIdle()
    if (this.currentEngine() === 'acp') {
      if (!this.sessionId) throw new Error('ACP 会话尚未就绪')
      if (this.acpModelViaConfigId) {
        const res = await this.acpHost().setConfigOption(this.sessionId, this.acpModelViaConfigId, model)
        const nextOptions = normalizeAcpConfigOptions(res?.configOptions)
        if (nextOptions && this.state.acp) this.state.acp.configOptions = nextOptions
      } else {
        try {
          await this.acpHost().setModel(this.sessionId, model)
        } catch (err) {
          const modelOpt = this.state.acp?.configOptions?.find(o => o.category === 'model' || o.id === 'model')
          if (!modelOpt) throw err
          const res = await this.acpHost().setConfigOption(this.sessionId, modelOpt.id, model)
          const nextOptions = normalizeAcpConfigOptions(res?.configOptions)
          if (nextOptions && this.state.acp) this.state.acp.configOptions = nextOptions
        }
      }
      this.state.model = model
      this.state.provider = 'acp'
      this.changed()
      return
    }
    await this.host().request('provider.switch', { provider, model }, true)
  }
  async selectModel(provider: string, model: string): Promise<void> {
    return this.withTransition(() => this.selectModelInner(provider, model))
  }
  private async ensureItem(board: string): Promise<{ item: AgentWorkItem; created: boolean; prevActiveItemId: string | null }> {
    this.requireRecording()
    // 这块画板上选着的是只读任务：直接说明，不必为它启动或连接代理
    if (this.state.readOnlyTask && this.item()?.board === board) this.requireWritableTask()
    await this.connect(board)
    let item = this.preferredItem(board)
    if (item && !this.state.readOnlyTask) await this.lockMissingWorkspace(item)
    // 只读查看先说清楚：这项任务本身就不能接着发，和模型设没设好无关
    this.requireWritableTask()
    if (this.state.setupNeeded) throw new Error('请先设置模型')
    const engine = this.currentEngine()
    const preset = engine === 'acp' ? this.currentAcpPreset() : undefined
    const prevActiveItemId = this.state.activeItemId
    if (!item) {
      item = { id: randomUUID(), board, cwd: this.state.workspace, sessionId: this.sessionId, title: '', engine, ...(preset ? { acpPreset: preset } : {}), runs: [] }
      this.state.items.push(item)
      this.state.activeItemId = item.id
      return { item, created: true, prevActiveItemId }
    }
    return { item, created: false, prevActiveItemId }
  }
  private hasRunProgress(run: AgentRun): boolean {
    return Boolean(
      run.taskId || run.tools.length || run.approvals.length ||
      run.reply || run.draft || run.thinking || run.thinkingDraft || run.plan
    )
  }
  /** interrupted：这条消息是插话，打断了这一轮 */
  async submit(input: AgentSubmission, interrupted?: AgentRun): Promise<void> {
    return this.withTransition(async () => {
      this.requireIdle()
      if (this.preparingBoard) throw new Error('上一项任务正在准备，请稍候')
      if (this.changingBoards.has(input.board)) throw new Error('画板正在更新，请稍后发送')
      this.preparingBoard = input.board
      try { await this.submitPrepared(input, interrupted) }
      finally { this.preparingBoard = null }
    })
  }
  private requireSendable(input: AgentInterjectInput): void {
    if (!input.goal.trim() || input.goal.length > 16_000) throw new Error('请填写目标（最多 16000 字符）')
    if (input.capture.pngBase64 && Buffer.byteLength(input.capture.pngBase64, 'base64') > 5 * 1024 * 1024) throw new Error('画布截图超过 5 MiB，请缩小选区后发送')
  }
  private captureImages(capture: AgentInterjectInput['capture']): { media_type: string; data: string }[] {
    return this.state.vision && capture.pngBase64 ? [{ media_type: 'image/png', data: capture.pngBase64 }] : []
  }
  /**
   * 任务进行中插一句话，打断正在做的事、按新要求继续。
   * Fuxi 内核支持时留在同一轮：正在输出的回复立刻停下，已经在跑的工具跑完再听。
   * 外部代理和旧内核没有这个能力：停掉这一轮，收尾后把这句话作为下一轮发出去。
   */
  async interject(input: AgentInterjectInput): Promise<void> {
    this.requireSendable(input)
    const stops = this.stopRequests
    // 还在准备的那一轮先让它发出去，不然代理没见过原来的要求
    if (!(await this.waitUntil(() => !this.transitioning))) throw new Error('上一条消息还在准备，请稍后再插话')
    const item = this.item()
    const run = this.currentRun()
    if (this.state.busy && item && item.board !== input.board) throw new Error(`正在处理画板「${item.board}」的任务，请切回那块画板再插话`)
    if (this.state.busy && run && await this.steer(run, input)) return
    if (this.state.busy) {
      // 已经自己做完、只差收尾的不用停；停的瞬间恰好结束会报错，以下面等到的结果为准
      if (run?.status === 'running') await this.cancelCurrent().catch(() => undefined)
      if (!(await this.waitUntil(() => !this.state.busy && !this.transitioning))) throw new Error('上一轮还没停下来，请稍后再发')
    }
    if (stops !== this.stopRequests) throw new Error('已停止，这句话没有发出')
    const interrupted = run?.status === 'cancelled' || run?.status === 'interrupted' ? run : undefined
    await this.submit({
      ...input,
      mode: run?.mode === 'plan' ? 'plan' : 'direct',
      resume: Boolean(interrupted?.taskId && interrupted.mode !== 'plan' && this.currentEngine() === 'fuxi')
    }, interrupted)
  }
  /** 把话直接递给正在跑的 Fuxi 任务；内核不支持、或任务恰好结束了就返回 false。 */
  private async steer(run: AgentRun, input: AgentInterjectInput): Promise<boolean> {
    const client = this.client
    if (this.currentEngine() !== 'fuxi' || !client?.alive || !client.canSteer || run.status !== 'running') return false
    const text = canvasPrompt(input.goal, input.board, input.capture, undefined, {
      followUp: true, seat: this.activeSeat(), engine: 'fuxi', interrupted: run.goal
    })
    const said: AgentInterjection = { text: input.goal.trim() }
    run.interjections = [...(run.interjections ?? []), said]
    this.changed()
    try {
      await client.request('run.steer', { run_id: run.id, text, images: this.captureImages(input.capture) })
    } catch (error) {
      run.interjections = run.interjections.filter(note => note !== said)
      this.changed()
      // 任务正好在收尾：等它结束，这句话作为下一轮发出去
      if (await this.waitUntil(() => run.status !== 'running', 2_000)) return false
      throw error
    }
    // 等着用户点头的操作内核已经跳过（不算拒绝，之后需要会重新问），这里只把卡片收起来
    for (const approval of run.approvals.filter(approval => !approval.answered)) {
      await this.approve(approval.requestId, false).catch(() => undefined)
    }
    return true
  }
  private async waitUntil(ready: () => boolean, timeoutMs = 30_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (!ready()) {
      if (this.closing || Date.now() > deadline) return false
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    return true
  }
  private async submitPrepared(input: AgentSubmission, interrupted?: AgentRun): Promise<void> {
    this.requireSendable(input)
    const graph = parseCaptureGraph(input.capture)
    const annotations = extractImageAnnotations(graph)
    const capturedSourceImageRef = resolveSourceImageRef(graph, annotations, input.capture.selectedIds)
    const { item, created, prevActiveItemId } = await this.ensureItem(input.board)
    const engine = this.currentEngine()
    const previous = item.runs.at(-1)
    const followUp = item.runs.some(r => engine === 'acp' ? r.status !== 'failed' : Boolean(r.taskId))
    const prevTitle = item.title
    const rollbackItem = () => {
      if (created && item.runs.length === 0) {
        const idx = this.state.items.indexOf(item)
        if (idx >= 0) this.state.items.splice(idx, 1)
        if (this.state.activeItemId === item.id) this.state.activeItemId = prevActiveItemId
      } else {
        item.title = prevTitle
      }
    }
    const shown = typeof input.display === 'string' && input.display.trim() ? input.display.trim().slice(0, 200) : input.goal
    const resume = input.resume === true && engine === 'fuxi'
    let text: string
    try {
      text = canvasPrompt(input.goal, input.board, input.capture, previous, {
        followUp, graph, seat: this.activeSeat(), engine, acpPreset: engine === 'acp' ? this.currentAcpPreset() : undefined,
        interrupted: interrupted?.goal, mode: this.pages?.mode(input.board)
      })
      if (input.resume === true && engine === 'fuxi' && !(previous?.taskId && previous.mode !== 'plan' && ['interrupted', 'cancelled', 'failed'].includes(previous.status))) {
        throw new Error('没有可续接的原任务，请开始新任务')
      }
      if (engine === 'acp') {
        this.acpHost()
        if (!this.sessionId) throw new Error('ACP 会话尚未就绪')
        await this.prepareAcpMode(input.mode)
      } else {
        this.host()
      }
    } catch (error) {
      rollbackItem()
      this.changed()
      throw error
    }
    if (!item.title) item.title = shown.trim().slice(0, 60)
    const mode = resume ? 'resume' : input.mode
    const prevTelemetry = this.state.telemetry ? { ...this.state.telemetry } : undefined
    const run = this.makeRun(item, shown, mode)
    if (annotations.length) run.annotations = annotations
    const sourceImageRef = capturedSourceImageRef ?? (resume ? previous?.sourceImageRef : undefined)
    if (sourceImageRef) run.sourceImageRef = sourceImageRef
    const shot = graph.images.find(img => img.ref === sourceImageRef)?.meta
    if (shot?.page && shot.url && shot.viewport) run.page = { url: shot.url, viewport: shot.viewport, full: Boolean(shot.page.full), hash: shot.page.hash }
    const images = this.captureImages(input.capture)
    try {
      if (mode !== 'plan') await this.beginBaseline(run, item.cwd)
      if (engine === 'acp') await this.persist()
      if (this.stoppedWhilePreparing()) {
        run.status = 'cancelled'
        run.endedAt = new Date().toISOString()
        delete run.baseline
        this.state.busy = false
        this.changed()
        await this.persist().catch(error => this.report(error))
        return
      }
      if (engine === 'acp') {
        await this.startAcpRun(run, text, images, input.mode, { modePrepared: true })
        this.settlePlan(previous, false)
        return
      }
      await this.host().request(resume ? 'run.resume' : 'run.start', {
        run_id: run.id, text, images, ...(resume ? { task_id: previous!.taskId } : { mode: input.mode })
      })
      this.settlePlan(previous, false)
      await this.persist()
    } catch (error) {
      this.preparingRun = null
      if (this.hasRunProgress(run)) {
        this.failed(run, error)
      } else {
        const idx = item.runs.indexOf(run)
        if (idx >= 0) item.runs.splice(idx, 1)
        this.state.telemetry = prevTelemetry
        this.autoApproved.clear()
        this.state.busy = false
        rollbackItem()
        this.changed()
        if (engine === 'acp') await this.persist().catch(() => undefined)
      }
      throw error
    }
  }
  async withBoardChange<T>(board: string, action: () => Promise<T>): Promise<T> {
    if (this.changingBoards.has(board)) throw new Error('画板正在更新，请稍候')
    if (this.preparingBoard === board || (this.state.busy && this.item()?.board === board)) throw new Error('请先停止该画板上的 Agent 任务，再重命名或删除画板')
    this.changingBoards.add(board)
    try { return await action() }
    finally { this.changingBoards.delete(board) }
  }
  async renameBoard(from: string, to: string): Promise<void> {
    if (from === to) return
    for (const item of this.state.items) if (item.board === from && !item.archived) {
      item.board = to
      for (const run of item.runs) if (run.status === 'planned') {
        run.status = 'interrupted'
        run.error = '画板已重命名，请重新拟定计划。'
      }
    }
    const workspace = this.boardWorkspaces.get(from)
    if (workspace) this.boardWorkspaces.set(to, workspace)
    this.boardWorkspaces.delete(from)
    const project = this.projectDirs.get(from)
    if (project) this.projectDirs.set(to, project)
    this.projectDirs.delete(from)
    if (this.board === from) this.board = to
    this.changed()
    await this.persist().catch(error => this.report(error))
  }
  async deleteBoard(board: string): Promise<void> {
    this.boardWorkspaces.delete(board)
    this.projectDirs.delete(board)
    for (const item of this.state.items) if (item.board === board && !item.archived) {
      item.archived = true
      for (const run of item.runs) if (run.status === 'planned') {
        run.status = 'interrupted'
        run.error = '画板已删除，计划已归档，不会在同名新画板上执行。'
      }
      if (this.state.activeItemId === item.id) this.state.activeItemId = null
    }
    if (this.board === board) {
      const prevSession = this.sessionId
      this.board = ''
      this.sessionId = ''
      this.acpModelViaConfigId = null
      this.acpPrePlanMode = null
      this.hasRequestContext = false
      this.state.activeItemId = null
      this.state.telemetry = undefined
      this.state.acpResume = undefined
      this.state.readOnlyTask = undefined
      if (this.state.connection === 'ready') this.state.connection = 'offline'
      if (prevSession && this.currentEngine() === 'acp' && this.acpClient?.alive) void this.acpClient.closeSession(prevSession)
    }
    this.changed()
    await this.persist().catch(error => this.report(error))
  }
  private makeRun(item: AgentWorkItem, goal: string, mode: AgentRun['mode']): AgentRun {
    const run: AgentRun = { id: randomUUID(), mode, goal, status: 'running', startedAt: new Date().toISOString(), reply: '', draft: '', tools: [], approvals: [] }
    item.runs.push(run)
    if (mode !== 'resume' && this.state.telemetry) {
      this.state.telemetry = {
        ...this.state.telemetry,
        requestsUsed: undefined,
        spentTokens: undefined,
        estimatedCost: undefined,
        // Fuxi 报的是整个会话的命中率，可以沿用；ACP 每轮结束才报一次，上一轮的不能算到这一轮头上
        ...(item.engine === 'acp' ? { cacheHitRate: null, cacheObservations: 0 } : {})
      }
    }
    this.preparingRun = { id: run.id, stopped: false }
    this.state.busy = true
    this.state.error = null
    this.changed()
    return run
  }
  /** 准备完、发送前调用：准备期间点过停止就返回 true，调用方不再发送。此后的停止直接发给代理。 */
  private stoppedWhilePreparing(): boolean {
    const stopped = this.preparingRun?.stopped === true
    this.preparingRun = null
    return stopped
  }
  /** 新一轮已经发出：上一轮还停在「等你确认」的计划到此了结，不再显示成待确认 */
  private settlePlan(previous: AgentRun | undefined, executed: boolean): void {
    if (previous?.status !== 'planned') return
    previous.status = executed ? 'completed' : 'interrupted'
    if (!executed) previous.error = '已改发新任务，这份计划没有执行。'
    this.changed()
    void this.persist().catch(error => this.report(error))
  }
  /** 本轮开始前给工作区拍快照；拍不成不拦任务，只记下原因，改动退回按工具记录统计。 */
  private async beginBaseline(run: AgentRun, cwd: string): Promise<void> {
    try {
      const baseline = await captureRoundBaseline(cwd, this.baselines)
      if (baseline) run.baseline = baseline
      else run.roundChangesNote = '工作目录不存在，本轮改动只按工具记录统计。'
    } catch (error) {
      run.roundChangesNote = `没能记下本轮开始前的快照（${error instanceof Error ? error.message : '未知错误'}），本轮改动只按工具记录统计。`
    }
  }
  /** 本轮结束时和开始前的快照比，得到只属于这一轮的改动，并用它校正改动文件摘要。 */
  private async finishBaseline(run: AgentRun): Promise<void> {
    if (!run.baseline || run.roundChanges) return
    try {
      const changes = await collectRoundChanges(run.baseline, this.baselines)
      run.roundChanges = changes
      run.roundChangesNote = undefined
      const names: string[] = []
      for (const file of changes.files) {
        const name = file.path.slice(file.path.lastIndexOf('/') + 1)
        if (name && !names.includes(name)) names.push(name)
        if (names.length >= 4) break
      }
      // Git 忽略的目录、被排除的大文件等可能不在快照里。保留工具的写入证据。
      run.changedFiles = names.length ? names : undefined
      if (!changes.total) {
        const reported = extractChangedFiles(run.tools, this.state.toolLabels)
        if (reported.length) run.reportedWrites = reported
      }
      setTimeout(() => void this.maybePruneSnapshots(), 5_000).unref?.()
    } catch (error) {
      run.roundChangesNote = `没能算出本轮差异（${error instanceof Error ? error.message : '未知错误'}），本轮改动只按工具记录统计。`
    }
  }
  /** 圈的是画布自己拍的页面：改了文件就照原样重拍一张，当作改后的对照图 */
  private async reshootPage(run: AgentRun): Promise<void> {
    const item = this.state.items.find(item => item.runs.includes(run))
    if (this.closing || !run.page || !this.pages || !item) return
    if (!(run.changedFiles ?? extractChangedFiles(run.tools, this.state.toolLabels)).length) return
    try {
      const shot = await this.pages.reshoot(run.page, item.cwd)
      if (!shot) {
        run.verificationWarning = '改了文件，但重拍的页面和改前一模一样：可能改的不是这一屏，也可能要重启开发服务才看得到。'
        return
      }
      await this.saveImage(run, { data: shot.dataURL.slice(shot.dataURL.indexOf(',') + 1), media_type: shot.mimeType, dimensions: [shot.width, shot.height] }, 'page_shot',
        JSON.stringify({ untrusted_page_observation: { url: shot.url }, width: shot.viewport.w, height: shot.viewport.h }))
    } catch (error) {
      run.verificationWarning = `改了文件，但没能重拍页面：${error instanceof Error ? error.message : '未知错误'}`
    }
  }
  async roundDiff(runId: string, path?: string): Promise<string> {
    const run = this.state.items.flatMap(item => item.runs).find(run => run.id === runId)
    const changes = run?.roundChanges
    if (!changes) throw new Error('这一轮没有记录改动快照')
    if (changes.pruned) throw new Error(`这一轮的差异已按保留策略清理（每个项目保留最近 ${KEEP_ROUND_DIFFS} 轮），只剩文件列表`)
    if (path !== undefined && !changes.files.some(file => file.path === path)) throw new Error('这个文件不在本轮改动里')
    return roundPatch(changes, this.baselines, path)
  }
  private failed(run: AgentRun, error: unknown): void {
    run.status = 'failed'
    run.error = error instanceof Error ? error.message : '内核请求失败'
    run.endedAt = new Date().toISOString()
    this.autoApproved.clear()
    this.state.busy = false
    this.changed()
  }
  private async startAcpRun(
    run: AgentRun,
    text: string,
    images: { media_type: string; data: string }[],
    mode: 'direct' | 'plan' | 'execute',
    opts?: { modePrepared?: boolean }
  ): Promise<void> {
    const acp = this.acpHost()
    if (!this.sessionId) throw new Error('ACP 会话尚未就绪')
    if (!opts?.modePrepared) await this.prepareAcpMode(mode)
    const blocks: AcpContentBlock[] = [{ type: 'text', text }]
    // 代理没明确声明能收图片就只发文字（目标、选区和画布结构已在文字里）
    if (this.acpClient?.initialized?.agentCapabilities?.promptCapabilities?.image === true) {
      for (const img of images) blocks.push({ type: 'image', data: img.data, mimeType: img.media_type })
    }
    this.activeAcpRunId = run.id
    this.acpCancelRequested = false
    this.acpPlanSeen = false
    this.acpPlanPresented = false
    this.acpPresentedTools.clear()
    this.acpToolInputs.clear()
    this.acpFallbackTools.clear()
    void this.runAcpPrompt(acp, this.sessionId, run, blocks)
  }
  /** 当前所在的模式：用 configOptions 切时看选项当前值，用 session modes 切时看 currentModeId。 */
  private acpCurrentMode(target: AcpPlanTarget): string | undefined {
    if (target.via === 'config') return this.state.acp?.configOptions?.find(o => o.id === target.configId)?.currentValue || undefined
    return this.state.acp?.currentModeId || undefined
  }
  /** 按代理声明的方式切模式；请求失败就抛错，调用方不发送本轮。 */
  private async switchAcpMode(target: AcpPlanTarget, value: string): Promise<void> {
    const acp = this.acpHost()
    if (target.via === 'config') {
      const res = await acp.setConfigOption(this.sessionId, target.configId, value)
      const next = normalizeAcpConfigOptions(res?.configOptions)
      const reported = Array.isArray(res?.configOptions)
        ? next?.find(opt => opt.id === target.configId)?.currentValue
        : this.acpCurrentMode(target)
      if (this.state.acp) {
        if (Array.isArray(res?.configOptions)) {
          this.state.acp.configOptions = next
          this.state.model = syncModelFromConfigOptions(next, this.state.choices, this.state.model)
        }
        this.state.acp.currentModeId = reported
      }
      this.changed()
      if (reported !== value) throw new Error(`代理回报的当前模式为「${reported || '未知'}」，预期为「${value}」`)
    } else {
      const previousUpdates = this.acpModeUpdates
      await acp.setMode(this.sessionId, value)
      // set_mode 的成功应答本身没有模式字段。若同时收到了模式通知，以代理明确回报的值为准。
      const reported = this.acpModeUpdates === previousUpdates ? value : this.state.acp?.currentModeId
      if (reported !== value) throw new Error(`代理回报的当前模式为「${reported || '未知'}」，预期为「${value}」`)
      if (this.state.acp) {
        this.state.acp.currentModeId = value
        this.state.acp.configOptions = this.state.acp.configOptions?.map(opt =>
          opt.id === 'mode' || opt.category === 'mode' ? { ...opt, currentValue: value } : opt
        )
      }
      this.changed()
    }
  }
  /**
   * 拟计划：先切进代理的规划模式，切成功才发目标。确认执行（或规划后直接发新任务）：切回进入规划前的模式。
   * 代理没有规划模式、切换失败时抛出具体原因，本轮不发送 session/prompt。
   */
  private async prepareAcpMode(mode: 'direct' | 'plan' | 'execute'): Promise<void> {
    const target = acpPlanTarget(this.state.acp)
    const label = this.state.acp?.name || this.acpConfig.label || '当前代理'
    if (mode === 'plan') {
      if (!target) throw new Error(`${label} 没有提供规划模式，不能先拟计划；请直接执行。`)
      const current = this.acpCurrentMode(target)
      if (current === ACP_PLAN_MODE) return
      try { await this.switchAcpMode(target, ACP_PLAN_MODE) }
      catch (error) { throw new Error(`没能切换到 ${label} 的规划模式（${error instanceof Error ? error.message : String(error)}），本轮没有发送。`) }
      this.acpPrePlanMode = current ?? acpFallbackMode(this.state.acp, target) ?? null
      return
    }
    if (!target) {
      const current = this.state.acp?.currentModeId
      if (mode === 'execute' && (!current || current === ACP_PLAN_MODE)) throw new Error('没能确认代理已退出规划模式，本轮没有发送。')
      this.acpPrePlanMode = null
      return
    }
    const current = this.acpCurrentMode(target)
    // 只在代理还停在规划模式时替用户切回；代理自己退出了规划、或用户之后改过模式，都以当前模式为准
    if (current !== undefined && current !== ACP_PLAN_MODE) { this.acpPrePlanMode = null; return }
    const restore = this.acpPrePlanMode ?? (mode === 'execute' ? acpFallbackMode(this.state.acp, target) : undefined)
    if (mode === 'execute' && !restore) throw new Error('没能退出规划模式，代理没有提供可切换的执行模式，本轮没有发送。')
    if (!restore || restore === current) { this.acpPrePlanMode = null; return }
    try { await this.switchAcpMode(target, restore) }
    catch (error) { throw new Error(`没能退出规划模式、切回「${restore}」（${error instanceof Error ? error.message : String(error)}），本轮没有发送。`) }
    this.acpPrePlanMode = null
  }
  /** Fuxi 内核意外断开：已经收到的回复并入正文，进行中的轮次结算快照、落盘后才放开任务。 */
  private onFuxiDisconnected(client: AgentClient, error: Error): void {
    if (this.client !== client) return
    this.client = null
    this.autoApproved.clear()
    if (this.closing) {
      this.state.connection = 'offline'
      this.state.busy = false
      return
    }
    this.state.connection = 'offline'
    this.state.error = error.message
    const interrupted = this.interruptRuns('内核连接已中断，尚未确认的工具结果保持未知；计划需要重新确认。', this.fuxiFinishingRunIds)
    this.changed()
    this.runSettlement = this.settleInterruptedRuns(interrupted).catch(error => this.report(error))
  }
  /**
   * 连接断开：进行中和待确认的轮次标成中断，已经收到的回复和思考并入正文；
   * 返回原本在进行中的轮次（它们可能已经改过文件）。skipRunIds 是正在收尾、由收尾自己结束的轮次。
   */
  private interruptRuns(reason: string, skipRunIds?: string | ReadonlySet<string> | null): AgentRun[] {
    const interrupted: AgentRun[] = []
    const now = new Date().toISOString()
    for (const item of this.state.items) for (const run of item.runs) {
      if (skipRunIds && (typeof skipRunIds === 'string' ? run.id === skipRunIds : skipRunIds.has(run.id))) continue
      if (run.status === 'running') {
        interrupted.push(run)
        this.flushDrafts(run)
      }
      if (run.status === 'running' || run.status === 'planned') {
        run.status = 'interrupted'
        run.error = reason
        run.endedAt ??= now
      }
      for (const approval of run.approvals) approval.answered = true
    }
    return interrupted
  }
  /**
   * 中断的轮次：等正在排队的收尾事件、结果图片、本轮改动快照结算完并落盘，才放开下一轮。
   * 期间 busy 保持，面板不会自动重连，新一轮的改动也不会被算进这一轮。
   */
  private async settleInterruptedRuns(runs: AgentRun[]): Promise<void> {
    try {
      while (this.deferredEvents || this.fuxiFinishingPersists.size) {
        await Promise.allSettled([
          ...(this.deferredEvents ? [this.deferredEvents] : []),
          ...this.fuxiFinishingPersists
        ])
      }
      if (runs.length && this.imageWrites.size) await Promise.allSettled([...this.imageWrites])
      for (const run of runs) {
        if (!run.baseline || run.roundChanges) continue
        const diff = this.finishBaseline(run).catch(error => this.report(error))
        this.roundDiffs.add(diff)
        void diff.finally(() => this.roundDiffs.delete(diff))
        await diff
      }
    } finally {
      this.fuxiFinishingRunIds.clear()
      const needsRelease = runs.length > 0 || this.state.busy
      // 先把中断轮次的最终记录写进磁盘，再放开任务
      try {
        if (runs.length > 0) await this.persist()
      } finally {
        if (needsRelease) {
          this.state.busy = false
          this.changed()
        }
      }
    }
  }
  private clearAcpCancelTimer(): void {
    if (this.acpCancelTimer) clearTimeout(this.acpCancelTimer)
    this.acpCancelTimer = null
  }
  /** 把还在流式输出的回复和思考并入正文，部分回复照常保留。 */
  private flushDrafts(run: AgentRun): void {
    if (this.pendingDelta?.runId === run.id) this.clearDeltaTimer()
    if (run.draft) {
      run.reply += `${run.reply ? '\n\n' : ''}${run.draft}`
      run.draft = ''
    }
    appendThinking(run, run.thinkingDraft ?? '')
    run.thinkingDraft = ''
  }
  private async runAcpPrompt(acp: AcpClient, sessionId: string, run: AgentRun, blocks: AcpContentBlock[]): Promise<void> {
    let result: AcpPromptResult | undefined
    let failure: Error | undefined
    try {
      result = await acp.prompt(sessionId, blocks)
    } catch (error) {
      failure = error instanceof Error ? error : new Error('ACP 请求失败')
    }
    // 这一轮已经被断线处理或超时放弃接管：不再碰它
    if (this.activeAcpRunId !== run.id) return
    // 从这里起由收尾认领这一轮：等图片和快照期间连接断了，断线处理不把它当中断、也不替它放开任务；
    // 停止和超时放弃也不再插手。免得旧轮收尾时清掉已经开始的新一轮
    this.acpFinishingRunId = run.id
    this.runSettlement = this.finishAcpRun(run, result, failure, this.acpCancelRequested)
  }
  private async finishAcpRun(run: AgentRun, result: AcpPromptResult | undefined, failure: Error | undefined, cancelled: boolean): Promise<void> {
    try {
      this.clearAcpCancelTimer()
      this.flushDrafts(run)
      // 请求报错时代理也可能已经改过文件：照常结算快照。没收到完成事件的工具保持原状态（显示为未完成），不按成功算
      if (this.imageWrites.size) await Promise.allSettled([...this.imageWrites])
      if (run.baseline && !run.roundChanges) await this.finishBaseline(run).catch(error => this.report(error))
      if (!failure && !cancelled && run.mode !== 'plan') await this.reshootPage(run)
      if (!failure) {
        if (result?.usage && typeof result.usage === 'object') {
          const u = result.usage as Record<string, unknown>
          const spent = typeof u.totalTokens === 'number'
            ? u.totalTokens
            : (typeof u.inputTokens === 'number' ? u.inputTokens : 0) + (typeof u.outputTokens === 'number' ? u.outputTokens : 0)
          const cacheHitRate = acpCacheHitRate(u)
          if (cacheHitRate !== null) Object.assign(this.ensureTelemetry(), { cacheHitRate, cacheObservations: 1 })
          if (spent > 0 || this.state.telemetry) this.syncFinishedUsage(run, spent > 0 ? spent : undefined)
        }
        const rawStop = typeof result?.stopReason === 'string' && result.stopReason ? result.stopReason : 'end_turn'
        // 交了计划后代理自己以 cancelled 结束（Claude 收到「继续规划」会中断这一轮）：不是用户停的，按规划完成收尾
        const stopReason = rawStop === 'cancelled' && this.acpPlanPresented && !cancelled ? 'end_turn' : rawStop
        if (cancelled || stopReason === 'cancelled') {
          run.status = 'cancelled'
          run.error = undefined
        } else if (stopReason !== 'end_turn') {
          // 截断、拒答、达到请求上限：保留已收到的回复和工具结果，如实标成未完成；规划轮不给「确认并执行」
          run.status = 'failed'
          run.error = acpStopReasonText(stopReason)
        } else if (run.mode === 'plan') {
          // 代理发过结构化计划就只认步骤：撤回成空列表时，回复只是说明，不能当计划确认执行
          const planText = (this.acpPlanPresented || this.acpPlanSeen ? run.plan ?? '' : run.plan || run.reply).trim()
          if (planText) {
            run.plan = run.plan || run.reply
            run.status = 'planned'
          } else {
            run.status = 'failed'
            run.error = this.acpPlanSeen
              ? '代理撤回了全部计划步骤，没有可以确认执行的计划；回复已保留，可补充说明后重新拟定。'
              : '代理结束了规划，但没有给出计划内容；请补充说明后重新拟定。'
          }
        } else {
          const visual = resolveVisualStatus(run, 'completed', this.state.toolLabels)
          run.status = visual.status
          if (visual.compareImageId) run.compareImageId = visual.compareImageId
          if (visual.warning) run.verificationWarning ??= visual.warning
        }
      } else if (cancelled) {
        run.status = 'cancelled'
        run.error = undefined
      } else {
        run.status = 'failed'
        run.error = failure.message
      }
    } catch (error) {
      // 收尾本身出错也要结束这一轮，不能让任务一直挂着
      this.report(error)
      if (run.status === 'running') {
        run.status = 'failed'
        run.error = error instanceof Error ? error.message : '本轮收尾失败'
      }
    } finally {
      run.endedAt = new Date().toISOString()
      for (const approval of run.approvals) approval.answered = true
      this.clearAcpCancelTimer()
      this.clearAcpPermissions(false)
      this.autoApproved.clear()
      this.activeAcpRunId = null
      this.acpCancelRequested = false
      // 先把这一轮的最终记录写进磁盘，再放开任务
      await this.persist().catch(error => this.report(error))
      this.acpFinishingRunId = null
      this.state.busy = false
      this.changed()
    }
  }
  /**
   * 停止后代理在宽限期内没结束本轮：结束这条连接。进程退出后旧轮不可能再有迟到事件混进下一轮；
   * 随后在后台重新连接，有恢复能力的代理会接回同一个会话。
   */
  private async abandonAcpRun(client: AcpClient, runId: string): Promise<void> {
    this.acpCancelTimer = null
    if (this.activeAcpRunId !== runId || this.acpClient !== client || this.acpFinishingRunId === runId) return
    const run = this.activeAcpRun()
    // 先断开：旧连接迟到的输出被忽略、迟到的审批答 cancelled。busy 和 acpCancelRequested 保持到旧进程退出，
    // 这期间面板不会自动重连、也发不了下一轮，新代理不可能和还在写文件的旧进程同时接手同一个会话
    this.acpClient = null
    this.activeAcpRunId = null
    this.acpPrePlanMode = null
    this.sessionId = ''
    this.clearAcpPermissions(true)
    this.autoApproved.clear()
    this.acpToolInputs.clear()
    if (run) {
      this.flushDrafts(run)
      for (const approval of run.approvals) approval.answered = true
    }
    this.changed()
    const exited = await client.stop().catch(() => false)
    if (!exited) this.acpStuck.push(client)
    const stuck = exited
      ? undefined
      : `代理没有响应停止请求，强制结束也没有成功，旧进程${client.pid ? `（PID ${client.pid}）` : ''}可能还在运行。为免和新连接同时改文件，没有自动重连；请先在任务管理器里结束它，再点「重新连接」。`
    if (run) {
      // 旧进程已退出：结算这一轮的改动快照，再标记结束（没能结束时也先记下已有的改动）
      if (this.imageWrites.size) await Promise.allSettled([...this.imageWrites])
      if (run.baseline && !run.roundChanges) await this.finishBaseline(run).catch(error => this.report(error))
      run.status = 'cancelled'
      run.error = stuck ?? '代理没有响应停止请求，已结束这次连接；下一轮会重新连接。'
      run.endedAt = new Date().toISOString()
    }
    this.state.connection = stuck ? 'error' : 'offline'
    if (stuck) this.state.error = stuck
    // 先把这一轮的最终记录写进磁盘，再放开任务
    await this.persist().catch(error => this.report(error))
    this.acpCancelRequested = false
    this.state.busy = false
    this.changed()
    if (!this.closing && !stuck) void this.connect(this.board).catch(error => this.report(error))
  }
  private activeAcpRun(): AgentRun | undefined {
    if (!this.activeAcpRunId) return undefined
    return this.state.items.flatMap(item => item.runs).find(run => run.id === this.activeAcpRunId)
  }
  private enqueueImageSave(run: AgentRun, image: Record<string, unknown>, toolName: string, rawContent?: unknown): void {
    const write = this.saveImage(run, image, toolName, rawContent).catch(err => this.report(err))
    this.imageWrites.add(write)
    void write.finally(() => this.imageWrites.delete(write))
  }
  private acpEventHost(): AcpEventHost {
    return {
      state: this.state,
      sessionId: this.sessionId,
      acpModelViaConfigId: this.acpModelViaConfigId,
      acpCancelRequested: this.acpCancelRequested,
      acpPlanPresented: this.acpPlanPresented,
      acpPresentedTools: this.acpPresentedTools,
      acpFallbackTools: this.acpFallbackTools,
      acpToolInputs: this.acpToolInputs,
      autoApproved: this.autoApproved,
      pendingAcpPermissions: this.pendingAcpPermissions,
      incrementModeUpdates: () => { this.acpModeUpdates++ },
      markPlanSeen: () => { this.acpPlanSeen = true },
      markPlanPresented: () => { this.acpPlanPresented = true },
      activeAcpRun: () => this.activeAcpRun(),
      currentRun: () => this.currentRun(),
      ensureTelemetry: () => this.ensureTelemetry(),
      syncRunUsage: (run, telemetry) => this.syncRunUsage(run, telemetry),
      streamDelta: (run, fields) => this.streamDelta(run, fields),
      changed: () => this.changed(),
      enqueueImageSave: (run, image, toolName, rawContent) => this.enqueueImageSave(run, image, toolName, rawContent)
    }
  }
  private onAcpUpdate(payload: AcpSessionUpdate): void {
    handleAcpUpdate(this.acpEventHost(), payload)
  }
  private onAcpPermission(req: AcpPermissionRequest): void {
    handleAcpPermission(this.acpEventHost(), req)
  }
  async execute(text: string): Promise<void> {
    return this.withTransition(async () => {
      this.requireIdle()
      this.requireRecording()
      if (this.preparingBoard) throw new Error('另一项任务正在准备，请稍候')
      const item = this.item()
      if (this.changingBoards.has(item?.board ?? this.board)) throw new Error('画板正在更新，请稍后确认执行')
      const previous = item?.runs.at(-1)
      if (!item || previous?.status !== 'planned') throw new Error('没有等待确认的计划')
      await this.lockMissingWorkspace(item)
      this.requireWritableTask()
      const engine = this.currentEngine()
      if (engine === 'acp') {
        this.acpHost()
        if (!this.sessionId) throw new Error('ACP 会话尚未就绪')
        await this.prepareAcpMode('execute')
      } else {
        this.host()
      }
      const prevTelemetry = this.state.telemetry ? { ...this.state.telemetry } : undefined
      const run = this.makeRun(item, text || '按确认的计划执行', 'execute')
      if (previous.sourceImageRef) run.sourceImageRef = previous.sourceImageRef
      if (previous.annotations?.length) run.annotations = previous.annotations
      try {
        await this.beginBaseline(run, item.cwd)
        if (engine === 'acp') await this.persist()
        if (this.stoppedWhilePreparing()) {
          // 还没发出去：撤掉这一轮，计划留着，想执行时可以再确认
          item.runs.splice(item.runs.indexOf(run), 1)
          this.state.telemetry = prevTelemetry
          this.state.busy = false
          this.changed()
          await this.persist().catch(error => this.report(error))
          return
        }
        if (engine === 'acp') {
          const promptText = text.trim()
            ? `已确认上述计划，请按计划开始执行。补充说明：${text.trim()}`
            : '已确认上述计划，请按计划开始执行。'
          await this.startAcpRun(run, promptText, [], 'execute', { modePrepared: true })
          this.settlePlan(previous, true)
          return
        }
        await this.host().request('run.execute_plan', { run_id: run.id, text })
        this.settlePlan(previous, true)
        await this.persist()
      } catch (error) {
        this.preparingRun = null
        if (this.hasRunProgress(run)) {
          this.failed(run, error)
        } else {
          const idx = item.runs.indexOf(run)
          if (idx >= 0) item.runs.splice(idx, 1)
          this.state.telemetry = prevTelemetry
          this.autoApproved.clear()
          this.state.busy = false
          this.changed()
          if (engine === 'acp') await this.persist().catch(() => undefined)
        }
        throw error
      }
    })
  }
  async cancel(): Promise<void> {
    this.stopRequests++
    await this.cancelCurrent()
  }
  private async cancelCurrent(): Promise<void> {
    const run = this.currentRun()
    if (!this.state.busy || !run) return
    // 还没发给代理：代理那边没有可停的，记下来，准备完就不发送了
    if (this.preparingRun?.id === run.id) {
      this.preparingRun.stopped = true
      return
    }
    if (this.currentEngine() === 'acp') {
      // 代理已经结束这一轮、宿主正在收尾：没有可停止的了，收尾完会自己放开任务
      if (this.acpCancelRequested || this.acpFinishingRunId) return
      this.acpCancelRequested = true
      // 按协议：取消时先把还挂着的审批都答成 cancelled，再发 session/cancel
      this.clearAcpPermissions(true)
      for (const approval of run.approvals) approval.answered = true
      const client = this.acpClient
      const runId = this.activeAcpRunId
      client?.cancelSession(this.sessionId)
      this.changed()
      if (client && runId) {
        this.clearAcpCancelTimer()
        this.acpCancelTimer = setTimeout(() => {
          this.runSettlement = this.abandonAcpRun(client, runId)
        }, this.options.acpCancelGraceMs ?? 8_000)
      }
      return
    }
    await this.host().request('run.cancel', { run_id: run.id })
  }
  async approve(requestId: string, approved: boolean, remember = false, always = false): Promise<void> {
    if (this.approvingIds.has(requestId)) throw new Error('该审批正在处理，请勿重复提交')
    const run = this.currentRun()
    const approval = run?.approvals.find(a => a.requestId === requestId && !a.answered)
    if (!run || !approval || !this.state.busy) throw new Error('该审批已结束或不属于当前任务')
    const acpPending = this.pendingAcpPermissions.get(requestId)
    let acpOutcome: AcpOutcome | undefined
    if (acpPending) {
      if (remember && (!approved || always || !approval.ruleKey)) throw new Error('这条调用没法记住，只能本次允许')
      if (!approved) {
        acpOutcome = acpRejectOutcome(acpPending.options)
      } else {
        // 「本次允许」「本任务内都允许」都只选 allow_once；后者由宿主自己记住，不在代理那边留永久授权
        const once = acpAllowOnceOption(acpPending.options)
        const permanent = acpPending.options.find(o => o.kind === 'allow_always')
        if (always) {
          if (!permanent || once) throw new Error('这条审批可以只允许一次，不需要永久授权')
          acpOutcome = { outcome: 'selected', optionId: permanent.id }
        } else if (once) {
          acpOutcome = { outcome: 'selected', optionId: once.id }
        } else {
          throw new Error('这个代理只提供永久授权，没有「只允许这一次」；请明确选择「始终允许」，或者拒绝。')
        }
      }
    } else {
      if (always) throw new Error('只有 ACP 代理的审批才有「始终允许」')
      if (remember && (!approved || !approval.preview)) throw new Error('这条调用没法记住，只能本次允许')
    }
    this.approvingIds.add(requestId)
    try {
      if (acpPending) {
        this.pendingAcpPermissions.delete(requestId)
        acpPending.respond(acpOutcome!)
      } else {
        await this.host().request('approval.respond', { request_id: requestId, decision: approved ? 'approve' : 'reject' })
      }
      approval.answered = true
      if (remember) {
        const item = this.state.items.find(i => i.runs.includes(run)) ?? this.item()
        if (item) {
          const allowed = item.allowedCommands ?? []
          const rule = acpPending
            ? { name: approval.name, input: approval.preview ?? '', key: approval.ruleKey }
            : { name: approval.name, input: approval.preview! }
          const same = acpPending
            ? (r: { key?: string }) => r.key === approval.ruleKey
            : (r: { key?: string; name: string; input: string }) => !r.key && r.name === approval.name && r.input === approval.preview
          if (!allowed.some(same)) {
            allowed.push(rule)
            item.allowedCommands = allowed.slice(-ALLOWED_LIMIT)
          }
        }
      }
      this.changed()
    } finally {
      this.approvingIds.delete(requestId)
    }
  }
  /** 清空当前任务里「本任务内都允许」的记录，之后同样的调用重新询问 */
  async clearAllowedCommands(): Promise<void> {
    const item = this.item()
    if (!item?.allowedCommands?.length) return
    item.allowedCommands = undefined
    this.changed()
    await this.persist()
  }
  /** 审批请求和本任务里记住的调用一字不差时，宿主直接批准，不弹给用户。 */
  private autoApproveRemembered(run: AgentRun, approval: AgentApproval, toolId: string): boolean {
    if (!approval.preview) return false
    const item = this.state.items.find(item => item.runs.includes(run))
    if (!item?.allowedCommands?.some(rule => !rule.key && rule.name === approval.name && rule.input === approval.preview)) return false
    const client = this.client
    if (!client?.alive) return false
    approval.answered = true
    approval.autoApproved = true
    if (toolId) this.autoApproved.set(toolId, 'task_rule')
    // 失败时退回让用户自己点：把卡片重新亮出来
    void client.request('approval.respond', { request_id: approval.requestId, decision: 'approve' }).catch(error => {
      approval.answered = false
      approval.autoApproved = false
      if (toolId) this.autoApproved.delete(toolId)
      this.report(error)
      this.changed()
    })
    return true
  }
  async review(runId: string, verdict: AgentRunReview['verdict'], note?: string): Promise<void> {
    if (verdict !== 'approved' && verdict !== 'rejected') throw new Error('核对结论无效')
    const run = this.state.items.flatMap(item => item.runs).find(run => run.id === runId)
    if (!run) throw new Error('找不到这一轮任务')
    if (run.status === 'running') throw new Error('这一轮还没结束')
    if (!['needs_review', 'unverified', 'completed', 'rejected'].includes(run.status)) throw new Error('这一轮没有可核对的结果')
    const text = typeof note === 'string' ? note.trim().slice(0, 2000) : ''
    run.review = { verdict, decidedAt: new Date().toISOString(), ...(text ? { note: text } : {}) }
    run.status = verdict === 'approved' ? 'completed' : 'rejected'
    this.changed()
    await this.persist()
  }
  async image(id: string): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('图片标识无效')
    const image = this.state.items.flatMap(item => item.runs).flatMap(run => run.images ?? []).find(image => image.id === id)
    if (!image) throw new Error('图片不属于已记录的任务')
    const path = join(this.root, 'images', id)
    if ((await stat(path)).size > 5 * 1024 * 1024) throw new Error('结果图片过大')
    const bytes = await readFile(path)
    if (createHash('sha256').update(bytes).digest('hex') !== id) throw new Error('结果图片与原记录不一致')
    return `data:${image.mediaType};base64,${bytes.toString('base64')}`
  }
  private async saveImage(run: AgentRun, image: Record<string, unknown>, toolName: string, rawContent?: unknown): Promise<void> {
    if (typeof image.data !== 'string' || !/^image\/(png|jpeg|webp|gif)$/.test(String(image.media_type))) return
    if (image.data.length > 7 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) throw new Error('内核图片格式无效')
    const bytes = Buffer.from(image.data, 'base64')
    if (!bytes.length || bytes.byteLength > 5 * 1024 * 1024) throw new Error('内核图片超过大小上限')
    const id = createHash('sha256').update(bytes).digest('hex')
    const root = join(this.root, 'images')
    await mkdir(root, { recursive: true })
    await atomicWriteBytes(join(root, id), bytes)
    const dims = Array.isArray(image.dimensions) && Number(image.dimensions[0]) > 0 && Number(image.dimensions[1]) > 0
      ? { w: Math.round(Number(image.dimensions[0])), h: Math.round(Number(image.dimensions[1])) }
      : parseImageBytesSize(bytes)
    let url: string | undefined
    let sourcePath: string | undefined
    let viewport: { w: number; h: number } | undefined
    if (typeof rawContent === 'string' && rawContent.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(rawContent) as {
          untrusted_page_observation?: { url?: unknown }
          source_path?: unknown
          width?: unknown
          height?: unknown
        }
        if (typeof parsed.untrusted_page_observation?.url === 'string' && parsed.untrusted_page_observation.url) {
          url = parsed.untrusted_page_observation.url
        }
        if (typeof parsed.source_path === 'string' && parsed.source_path) {
          sourcePath = parsed.source_path
        }
        if (Number(parsed.width) > 0 && Number(parsed.height) > 0) {
          viewport = { w: Math.round(Number(parsed.width)), h: Math.round(Number(parsed.height)) }
        }
      } catch {}
    }
    const owner = this.state.items.find(item => item.runs.includes(run))
    const roundIdx = owner ? owner.runs.indexOf(run) : -1
    const label = this.state.toolLabels?.[toolName]
    const effectiveTool = label ? label.slice(label.lastIndexOf('/') + 1) : toolName
    const changedFiles = run.changedFiles?.length ? [...run.changedFiles] : extractChangedFiles(run.tools, this.state.toolLabels)
    if (changedFiles.length && !run.changedFiles?.length) run.changedFiles = changedFiles
    const meta: ImageSourceMeta | undefined = dims
      ? {
          naturalWidth: dims.w,
          naturalHeight: dims.h,
          ...(url ? { url } : {}),
          ...(sourcePath ? { sourcePath } : {}),
          ...(viewport ? { viewport } : {}),
          ...(owner ? { workItemId: owner.id } : {}),
          ...(run.taskId ? { taskId: run.taskId } : {}),
          runId: run.id,
          ...(roundIdx >= 0 ? { round: roundIdx + 1 } : {}),
          tool: effectiveTool,
          ...(effectiveTool === 'page_shot' ? { page: { hash: id, ...(run.page?.full ? { full: true as const } : {}) } } : {}),
          ...(run.sourceImageRef ? { sourceImageRef: run.sourceImageRef } : {}),
          ...(changedFiles.length ? { changedFiles, afterEdit: true } : {}),
          capturedAt: new Date().toISOString()
        }
      : undefined
    if (!run.images) run.images = []
    if (!run.images.some(image => image.id === id)) {
      run.images.push({ id, mediaType: image.media_type as AgentResultImage['mediaType'], name: `${effectiveTool} 的图片`, ...(meta ? { meta } : {}) })
    }
    this.changed()
    await this.persist()
  }
  // 结果截图是异步落盘的。收尾事件（run_finished / done）要等已经开始写的图片写完再处理，
  // 否则画布会在图片还没记进本轮时就拿到「已结束」，对照图挑不到、也不会上墙。
  // 一旦有事件在等，后面来的事件也排在它后面，保持原来的顺序。
  private deferredEvents: Promise<void> | null = null
  private onEvent(event: HostEvent): void {
    const finishing = event.event === 'run_finished' || event.event === 'done'
    if (event.event === 'run_finished') {
      if (event.run_id) this.fuxiFinishingRunIds.add(event.run_id)
      // 本轮差异要在定收尾状态之前算好：resolveVisualStatus 和改动摘要都用它
      const run = event.run_id ? this.state.items.flatMap(item => item.runs).find(run => run.id === event.run_id) : undefined
      if (run?.baseline && !run.roundChanges) {
        const { outcome, error: failed } = (event.data ?? {}) as { outcome?: { status?: unknown }; error?: unknown }
        const diff = this.finishBaseline(run)
          .then(() => (failed || outcome?.status !== 'completed' ? undefined : this.reshootPage(run)))
          .catch(error => this.report(error))
        this.roundDiffs.add(diff)
        void diff.finally(() => this.roundDiffs.delete(diff))
      }
    }
    if (
      this.deferredEvents
      || (finishing && (this.imageWrites.size || this.roundDiffs.size || (event.event === 'done' && this.fuxiFinishingPersists.size)))
    ) {
      const next = (this.deferredEvents ?? Promise.resolve())
        .then(async () => {
          if (finishing) {
            while (
              this.imageWrites.size
              || this.roundDiffs.size
              || (event.event === 'done' && this.fuxiFinishingPersists.size)
            ) {
              await Promise.allSettled([
                ...this.imageWrites,
                ...this.roundDiffs,
                ...(event.event === 'done' ? this.fuxiFinishingPersists : [])
              ])
            }
          }
          this.handleEvent(event)
        })
        .catch(error => this.report(error))
      this.deferredEvents = next
      void next.finally(() => { if (this.deferredEvents === next) this.deferredEvents = null })
      return
    }
    this.handleEvent(event)
  }
  private fuxiEventHost(): FuxiEventHost {
    return {
      state: this.state,
      autoApproved: this.autoApproved,
      fuxiFinishingRunIds: this.fuxiFinishingRunIds,
      fuxiFinishingPersists: this.fuxiFinishingPersists,
      getHasRequestContext: () => this.hasRequestContext,
      setHasRequestContext: next => { this.hasRequestContext = next },
      setSessionId: next => { this.sessionId = next },
      activeItem: () => this.item(),
      currentRun: () => this.currentRun(),
      ensureTelemetry: () => this.ensureTelemetry(),
      syncRunUsage: (run, telemetry) => this.syncRunUsage(run, telemetry),
      syncFinishedUsage: (run, spentTokens) => this.syncFinishedUsage(run, spentTokens),
      streamDelta: (run, fields) => this.streamDelta(run, fields),
      flushDrafts: run => this.flushDrafts(run),
      changed: () => this.changed(),
      persist: () => this.persist(),
      report: error => this.report(error),
      enqueueImageSave: (run, image, toolName, rawContent) => this.enqueueImageSave(run, image, toolName, rawContent),
      autoApproveRemembered: (run, approval, toolId) => this.autoApproveRemembered(run, approval, toolId),
      // 没拒成就留着卡片，让用户自己点
      rejectApproval: approval => { void this.approve(approval.requestId, false).catch(() => undefined) }
    }
  }
  private handleEvent(event: HostEvent): void {
    handleFuxiEvent(this.fuxiEventHost(), event)
  }
  async close(): Promise<void> {
    this.closing = true
    if (this.persistTimer) clearTimeout(this.persistTimer)
    if (this.emitTimer) clearTimeout(this.emitTimer)
    this.clearDeltaTimer()
    this.persistTimer = null
    this.emitTimer = null
    this.clearAcpCancelTimer()
    // 让已认领的收尾先完成，包括强停结果；尚在等待代理回复的轮次由 stopBackends 断开。
    await this.runSettlement
    await this.stopBackends()
    await this.runSettlement
    while (this.imageWrites.size || this.roundDiffs.size || this.deferredEvents || this.fuxiFinishingPersists.size || this.pruning) {
      await Promise.allSettled([
        ...this.imageWrites,
        ...this.roundDiffs,
        ...(this.deferredEvents ? [this.deferredEvents] : []),
        ...this.fuxiFinishingPersists,
        ...(this.pruning ? [this.pruning] : [])
      ])
    }
    this.fuxiFinishingRunIds.clear()
    const interrupted = this.interruptRuns('应用退出时任务尚未结束，已保留收到的回复。')
    if (interrupted.length) await this.settleInterruptedRuns(interrupted)
    else await this.persist()
  }
}
