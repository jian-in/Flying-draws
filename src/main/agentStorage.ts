// AgentService 的本地持久化、启动恢复、历史裁剪与快照保留策略。
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { LiveSnapshots } from './roundBaseline.ts'
import {
  ACP_TRUST_LIMIT,
  acpPresetDefaults,
  isAcpPresetId,
  isAgentEngine,
  isApprovalMode,
  normalizeAcpConfig,
  sameAcpConfig
} from './agentAcpHelpers.ts'
import {
  DEFAULT_ACP_CONFIG,
  type AcpBackendConfig,
  type AcpPresetId,
  type AgentEngine,
  type AgentRun,
  type AgentWorkItem,
  type ApprovalMode,
  type FuxiProviderMeta,
  type SnapshotMode
} from '../shared/agent.ts'

/** 每个仓库保留最近多少轮的可查看差异；更早的只留文件列表 */
export const KEEP_ROUND_DIFFS = 50
/** 每个画板最多保留多少条未归档任务记录 */
export const KEEP_ITEMS_PER_BOARD = 30
/** 已删除画板的归档任务最多保留多少条 */
export const KEEP_ARCHIVED_ITEMS = 10
/** 保持完整思考与工具输出详情的最近未归档任务数 */
const KEEP_FULL_DETAIL_ITEMS = 10
/** 旧任务已完成轮次保留的思考字符上限 */
const OLD_RUN_THINKING_LIMIT = 4_000
/** 旧任务已完成轮次保留的工具输入/结果字符上限 */
const OLD_RUN_TOOL_TEXT_LIMIT = 2_000
/** 任务记录序列化后的目标体积上限（15 MiB） */
const COMPACT_RECORDS_BYTES = 15 * 1024 * 1024
/** 启动时允许自动裁剪恢复的最大记录文件体积（100 MiB） */
const MAX_RECOVERABLE_RECORDS_BYTES = 100 * 1024 * 1024

/**
 * 回收快照前的保留名单：每个仓库最近 keep 轮的前后两棵树，加上正在进行的轮次的起点。
 * 更早的轮次返回在 expired 里，调用方把它们标成已清理。
 */
export function planSnapshotRetention(runs: readonly AgentRun[], keep = KEEP_ROUND_DIFFS): { live: LiveSnapshots[]; expired: AgentRun[] } {
  const byRoot = new Map<string, AgentRun[]>()
  const live = new Map<string, { mode: SnapshotMode; trees: Set<string> }>()
  const add = (root: string, mode: SnapshotMode, ...trees: string[]) => {
    const slot = live.get(root) ?? { mode, trees: new Set<string>() }
    for (const tree of trees) slot.trees.add(tree)
    live.set(root, slot)
  }
  for (const run of runs) {
    if (run.roundChanges && !run.roundChanges.pruned) {
      const list = byRoot.get(run.roundChanges.root) ?? []
      list.push(run)
      byRoot.set(run.roundChanges.root, list)
    } else if (run.baseline && !run.roundChanges && (run.status === 'running' || run.status === 'planned')) {
      add(run.baseline.root, run.baseline.mode ?? 'git', run.baseline.tree)
    }
  }
  const expired: AgentRun[] = []
  for (const [root, list] of byRoot) {
    const time = (run: AgentRun) => Date.parse(run.endedAt ?? run.startedAt) || 0
    list.sort((a, b) => time(b) - time(a))
    for (const run of list.slice(0, keep)) add(root, run.roundChanges!.mode ?? 'git', run.roundChanges!.before, run.roundChanges!.after)
    expired.push(...list.slice(keep))
  }
  return { live: [...live].map(([root, slot]) => ({ root, mode: slot.mode, trees: [...slot.trees] })), expired }
}

function isProtectedItem(item: AgentWorkItem, activeItemId: string | null): boolean {
  return item.id === activeItemId || item.runs.some(run => run.status === 'running' || run.status === 'planned')
}

function trimHistoricalRun(run: AgentRun): AgentRun {
  if (run.status === 'running' || run.status === 'planned') return { ...run, draft: '', thinkingDraft: '' }
  const thinking = run.thinking && run.thinking.length > OLD_RUN_THINKING_LIMIT
    ? `…${run.thinking.slice(-OLD_RUN_THINKING_LIMIT)}`
    : run.thinking
  const tools = run.tools.map(tool => ({
    ...tool,
    input: tool.input.length > OLD_RUN_TOOL_TEXT_LIMIT ? tool.input.slice(0, OLD_RUN_TOOL_TEXT_LIMIT) : tool.input,
    ...(tool.result !== undefined && tool.result.length > OLD_RUN_TOOL_TEXT_LIMIT
      ? { result: tool.result.slice(0, OLD_RUN_TOOL_TEXT_LIMIT) }
      : {})
  }))
  return { ...run, draft: '', thinkingDraft: '', thinking, tools }
}

/**
 * 裁剪任务记录体积与数量：
 * - 已归档任务最多保留最近 KEEP_ARCHIVED_ITEMS 条
 * - 每个画板最多保留最近 KEEP_ITEMS_PER_BOARD 条未归档任务（始终保留活动任务与运行/规划中任务）
 * - 最近 KEEP_FULL_DETAIL_ITEMS 条未归档任务以外的历史任务（及所有归档任务）裁剪旧轮次的冗长思考与工具输出
 * - 序列化 JSON 超过 15 MiB 时从最早的非活动任务开始渐进移除
 */
export function compactItems(items: readonly AgentWorkItem[], activeItemId: string | null): AgentWorkItem[] {
  const archived = items.filter(item => item.archived).slice(-KEEP_ARCHIVED_ITEMS)
  const archivedKeep = new Set(archived.map(item => item.id))

  const byBoard = new Map<string, AgentWorkItem[]>()
  for (const item of items) {
    if (item.archived) continue
    const list = byBoard.get(item.board) ?? []
    list.push(item)
    byBoard.set(item.board, list)
  }

  const nonArchivedKeep = new Set<string>()
  for (const list of byBoard.values()) {
    if (list.length <= KEEP_ITEMS_PER_BOARD) {
      for (const item of list) nonArchivedKeep.add(item.id)
      continue
    }
    const protectedIds = new Set(list.filter(item => isProtectedItem(item, activeItemId)).map(item => item.id))
    for (const id of protectedIds) nonArchivedKeep.add(id)
    const slots = Math.max(0, KEEP_ITEMS_PER_BOARD - protectedIds.size)
    const rest = list.filter(item => !protectedIds.has(item.id)).slice(-slots)
    for (const item of rest) nonArchivedKeep.add(item.id)
  }

  const kept = items.filter(item => item.archived ? archivedKeep.has(item.id) : nonArchivedKeep.has(item.id))
  const recentNonArchivedIds = new Set(
    kept.filter(item => !item.archived).slice(-KEEP_FULL_DETAIL_ITEMS).map(item => item.id)
  )

  const compacted = kept.map(item => {
    const keepFull = !item.archived && (recentNonArchivedIds.has(item.id) || isProtectedItem(item, activeItemId))
    return {
      ...item,
      runs: item.runs.map(run => keepFull ? { ...run, draft: '', thinkingDraft: '' } : trimHistoricalRun(run))
    }
  })

  while (compacted.length > 1 && Buffer.byteLength(JSON.stringify({ version: 1, items: compacted }), 'utf8') > COMPACT_RECORDS_BYTES) {
    const dropArchIdx = compacted.findIndex(item => item.archived && !isProtectedItem(item, activeItemId))
    if (dropArchIdx >= 0) {
      compacted.splice(dropArchIdx, 1)
      continue
    }
    const dropIdx = compacted.findIndex(item => !isProtectedItem(item, activeItemId))
    if (dropIdx < 0) break
    compacted.splice(dropIdx, 1)
  }

  return compacted
}

export function sanitizeFuxiProviderMeta(raw: unknown): FuxiProviderMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (r.protocol !== 'openai-compatible' && r.protocol !== 'anthropic-messages' && r.protocol !== 'gemini') return null
  const name = typeof r.name === 'string' ? r.name.trim() : ''
  const base_url = typeof r.base_url === 'string' ? r.base_url.trim() : ''
  const model = typeof r.model === 'string' ? r.model.trim() : ''
  if (!name || !base_url || !model) return null
  if (typeof r.context_window !== 'number' || !Number.isFinite(r.context_window)) return null
  if (typeof r.max_tokens !== 'number' || !Number.isFinite(r.max_tokens)) return null
  const context_window = Math.trunc(r.context_window)
  const max_tokens = Math.trunc(r.max_tokens)
  if (context_window < 1 || max_tokens < 1 || max_tokens > context_window) return null
  if (typeof r.vision !== 'boolean') return null
  return {
    protocol: r.protocol,
    name,
    base_url,
    model,
    context_window,
    max_tokens,
    vision: r.vision
  }
}

export interface LoadedHostSettings {
  approvalMode: ApprovalMode
  engine: AgentEngine
  acpConfig: AcpBackendConfig
  acpProfiles: Partial<Record<AcpPresetId, AcpBackendConfig>>
  acpTrusted: string[]
  fuxiProviders: Record<string, FuxiProviderMeta>
}

/** 读取并迁移 host-settings.json；YOLO（full-access）绝不跨重启采纳。 */
export function loadHostSettings(settingsPath: string): LoadedHostSettings {
  let approvalMode: ApprovalMode = 'auto-safe'
  let engine: AgentEngine = 'fuxi'
  let acpConfig: AcpBackendConfig = { ...DEFAULT_ACP_CONFIG, args: [...DEFAULT_ACP_CONFIG.args] }
  const acpProfiles: Partial<Record<AcpPresetId, AcpBackendConfig>> = {}
  let acpTrusted: string[] = []
  const fuxiProviders: Record<string, FuxiProviderMeta> = {}

  try {
    if (existsSync(settingsPath)) {
      const saved = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
        approvalMode?: unknown
        engine?: unknown
        acpPreset?: unknown
        acpProfiles?: Record<string, unknown>
        acpTrusted?: unknown
        fuxiProviders?: Record<string, unknown>
        /** 旧版：只有当前选中预设的一份配置 */
        acpConfig?: Partial<AcpBackendConfig>
        /** 旧版：其他预设只记了席位名 */
        acpSeats?: Record<string, unknown>
      }
      if (isApprovalMode(saved.approvalMode) && saved.approvalMode !== 'full-access') approvalMode = saved.approvalMode
      if (isAgentEngine(saved.engine)) engine = saved.engine
      if (saved.acpSeats && typeof saved.acpSeats === 'object') {
        for (const [k, v] of Object.entries(saved.acpSeats)) {
          if (isAcpPresetId(k) && typeof v === 'string' && v.trim()) {
            acpProfiles[k] = normalizeAcpConfig({ ...acpPresetDefaults(k), seat: v })
          }
        }
      }
      // 旧版单配置归入它当时选中的预设
      if (saved.acpConfig && typeof saved.acpConfig === 'object') {
        const legacy = normalizeAcpConfig(saved.acpConfig)
        acpProfiles[legacy.preset ?? 'antigravity'] = legacy
      }
      if (saved.acpProfiles && typeof saved.acpProfiles === 'object') {
        for (const [k, v] of Object.entries(saved.acpProfiles)) {
          if (isAcpPresetId(k) && v && typeof v === 'object') {
            acpProfiles[k] = normalizeAcpConfig({ ...(v as Partial<AcpBackendConfig>), preset: k })
          }
        }
      }
      if (Array.isArray(saved.acpTrusted)) {
        acpTrusted = saved.acpTrusted.filter((v): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)).slice(-ACP_TRUST_LIMIT)
      }
      if (saved.fuxiProviders && typeof saved.fuxiProviders === 'object' && !Array.isArray(saved.fuxiProviders)) {
        for (const [k, v] of Object.entries(saved.fuxiProviders)) {
          const meta = sanitizeFuxiProviderMeta(v)
          if (meta && k.trim() === meta.name) fuxiProviders[meta.name] = meta
        }
      }
      const presetId: AcpPresetId = isAcpPresetId(saved.acpPreset)
        ? saved.acpPreset
        : isAcpPresetId(saved.acpConfig?.preset) ? saved.acpConfig.preset : 'antigravity'
      acpConfig = acpProfiles[presetId] ?? normalizeAcpConfig(acpPresetDefaults(presetId))
    }
  } catch { /* 设置损坏时用默认设置 */ }

  return { approvalMode, engine, acpConfig, acpProfiles, acpTrusted, fuxiProviders }
}

/** 构造要写入 host-settings.json 的持久化负载（YOLO 不落盘，退出即失效）。 */
export function buildHostSettingsPayload(input: {
  approvalMode: ApprovalMode
  engine: AgentEngine
  preset: AcpPresetId
  acpProfiles: Partial<Record<AcpPresetId, AcpBackendConfig>>
  acpTrusted: readonly string[]
  fuxiProviders: Record<string, FuxiProviderMeta>
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    approvalMode: input.approvalMode === 'full-access' ? 'auto-safe' : input.approvalMode
  }
  if (input.engine !== 'fuxi') payload.engine = input.engine
  if (input.preset !== 'antigravity') payload.acpPreset = input.preset
  const profiles: Partial<Record<AcpPresetId, AcpBackendConfig>> = {}
  for (const [id, cfg] of Object.entries(input.acpProfiles) as [AcpPresetId, AcpBackendConfig][]) {
    if (!sameAcpConfig(cfg, normalizeAcpConfig(acpPresetDefaults(id)))) profiles[id] = cfg
  }
  if (Object.keys(profiles).length) payload.acpProfiles = profiles
  if (input.acpTrusted.length) payload.acpTrusted = input.acpTrusted
  const fuxiProviders: Record<string, FuxiProviderMeta> = {}
  for (const [name, meta] of Object.entries(input.fuxiProviders)) {
    fuxiProviders[name] = {
      protocol: meta.protocol,
      name: meta.name,
      base_url: meta.base_url,
      model: meta.model,
      context_window: meta.context_window,
      max_tokens: meta.max_tokens,
      vision: meta.vision
    }
  }
  if (Object.keys(fuxiProviders).length) payload.fuxiProviders = fuxiProviders
  return payload
}

export interface LoadedWorkItems {
  items: AgentWorkItem[]
  recordsWritable: boolean
  recordsWarning?: string
}

/** 读取 work-items.json，把遗留 running/planned 降级为 interrupted，损坏时备份原文件。 */
export function loadWorkItems(recordsPath: string, rootDir: string): LoadedWorkItems {
  let preserveOnly = false
  try {
    if (!existsSync(recordsPath)) return { items: [], recordsWritable: true }
    const bytes = readFileSync(recordsPath)
    if (bytes.byteLength > MAX_RECOVERABLE_RECORDS_BYTES) {
      preserveOnly = true
      throw new Error('任务记录过大，未自动加载')
    }
    const saved = JSON.parse(bytes.toString('utf8')) as { version: number; items: AgentWorkItem[] }
    if (saved.version !== 1) {
      preserveOnly = true
      throw new Error('任务记录版本无法识别，请使用兼容的应用版本')
    }
    if (!Array.isArray(saved.items)) throw new Error('任务记录不完整')
    for (const item of saved.items) {
      if (!item.id || !item.cwd || !Array.isArray(item.runs)) throw new Error('任务记录不完整')
      for (const run of item.runs) {
        run.draft = ''
        run.thinkingDraft = ''
        for (const approval of run.approvals) approval.answered = true
        if (run.status === 'running' || run.status === 'planned') {
          run.status = 'interrupted'
          run.error = run.mode === 'plan' ? '上次的计划已存档，请重新拟定后执行。' : '应用上次退出时任务尚未结束，请明确选择继续。'
        }
      }
    }
    return { items: compactItems(saved.items, null), recordsWritable: true }
  } catch (error) {
    if (!preserveOnly && existsSync(recordsPath)) {
      const backup = join(rootDir, `work-items.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}.json`)
      try {
        renameSync(recordsPath, backup)
        return {
          items: [],
          recordsWritable: true,
          recordsWarning: '原任务记录无法读取，已保留备份；新任务会正常保存。'
        }
      } catch {
        // 备份失败则进入只读保护模式
      }
    }
    return {
      items: [],
      recordsWritable: false,
      recordsWarning: `未加载任务历史：${error instanceof Error ? error.message : '读取失败'}。原文件已保留，修复记录前不会开始新任务。`
    }
  }
}

/** 清理不再被任何任务记录引用的孤儿结果图文件。 */
export async function pruneOrphanImages(rootDir: string, items: readonly AgentWorkItem[]): Promise<void> {
  const imagesDir = join(rootDir, 'images')
  if (!existsSync(imagesDir)) return
  const referenced = new Set<string>()
  for (const item of items) {
    for (const run of item.runs) {
      for (const image of run.images ?? []) referenced.add(image.id)
    }
  }
  const entries = await readdir(imagesDir).catch(() => [] as string[])
  for (const name of entries) {
    if (/^[a-f0-9]{64}$/.test(name) && !referenced.has(name)) {
      await unlink(join(imagesDir, name)).catch(() => {})
    }
  }
}
