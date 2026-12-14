import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from 'electron'
import type { AgentService } from './agent.ts'
import type { IpcGuard } from './ipcGuard.ts'
import { listProviderModels, type CatalogDraft } from './modelCatalog.ts'
import type {
  AcpBackendConfig,
  AgentDeltaEvent,
  AgentEngine,
  AgentInterjectInput,
  AgentState,
  AgentSubmission,
  ProviderDraft
} from '../shared/agent.ts'

const PROVIDER_PROTOCOLS = new Set<ProviderDraft['protocol']>(['openai-compatible', 'anthropic-messages', 'gemini'])
const PROVIDER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/
const MAX_BASE_URL_LEN = 2048
const MAX_CREDENTIAL_LEN = 4096
const MAX_MODEL_LEN = 512
const MAX_CONTEXT_WINDOW = 2_000_000

export type AgentIpcWindow = Pick<BrowserWindow, 'isDestroyed'> & {
  webContents: { send(channel: string, ...args: unknown[]): void }
}

export type AgentIpcTarget = Pick<
  AgentService,
  | 'snapshot'
  | 'hasBoardItem'
  | 'activeItemBoard'
  | 'connect'
  | 'configure'
  | 'selectModel'
  | 'setEngine'
  | 'setAcpConfig'
  | 'setAcpConfigOption'
  | 'setApprovalMode'
  | 'setWorkspace'
  | 'newTask'
  | 'openTask'
  | 'deleteTask'
  | 'submit'
  | 'execute'
  | 'interject'
  | 'cancel'
  | 'approve'
  | 'clearAllowedCommands'
  | 'review'
  | 'image'
  | 'roundDiff'
> & {
  on(event: 'state', listener: (state: AgentState) => void): unknown
  on(event: 'delta', listener: (delta: AgentDeltaEvent) => void): unknown
}

export interface AgentIpcDeps<TWindow extends AgentIpcWindow = AgentIpcWindow> {
  service: AgentIpcTarget
  window: () => TWindow | null
  board: () => string
  ipc: Pick<IpcGuard, 'handle'>
  showOpenDialog: (target: TWindow | null, options: OpenDialogOptions) => Promise<OpenDialogReturnValue>
  fetchModels?: (query: CatalogDraft) => Promise<string[]>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function validateProviderDraft(raw: unknown): ProviderDraft {
  if (!isPlainObject(raw)) throw new Error('参数无效')
  if (!PROVIDER_PROTOCOLS.has(raw.protocol as ProviderDraft['protocol'])) {
    throw new Error('接口协议无效')
  }
  const protocol = raw.protocol as ProviderDraft['protocol']

  if (typeof raw.name !== 'string') throw new Error('配置名称无效')
  const name = raw.name.trim()
  if (!PROVIDER_NAME_RE.test(name)) {
    throw new Error('配置名称只支持 1~64 位英文、数字、下划线或短横线')
  }

  if (typeof raw.base_url !== 'string') throw new Error('服务地址无效')
  const base_url = raw.base_url.trim()
  if (!base_url || base_url.length > MAX_BASE_URL_LEN) {
    throw new Error('服务地址不能为空且不能超过 2048 个字符')
  }
  let url: URL
  try {
    url = new URL(base_url)
  } catch {
    throw new Error('服务地址不是有效的网址')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('服务地址必须是 http 或 https')
  }
  if (url.username || url.password) {
    throw new Error('服务地址里不能带用户名或密码')
  }

  if (typeof raw.credential !== 'string') throw new Error('凭据无效')
  const credential = raw.credential.trim()
  if (!credential || credential.length > MAX_CREDENTIAL_LEN) {
    throw new Error('请填写 API Key 或 env:环境变量名')
  }

  if (typeof raw.model !== 'string') throw new Error('模型 ID 无效')
  const model = raw.model.trim()
  if (!model || model.length > MAX_MODEL_LEN) {
    throw new Error('请填写有效的模型 ID')
  }

  if (typeof raw.context_window !== 'number' || !Number.isFinite(raw.context_window)) {
    throw new Error('上下文长度上限无效')
  }
  const context_window = Math.trunc(raw.context_window)
  if (context_window < 1 || context_window > MAX_CONTEXT_WINDOW) {
    throw new Error('上下文长度上限超出有效范围')
  }

  if (typeof raw.max_tokens !== 'number' || !Number.isFinite(raw.max_tokens)) {
    throw new Error('单次输出上限无效')
  }
  const max_tokens = Math.trunc(raw.max_tokens)
  if (max_tokens < 1 || max_tokens > context_window) {
    throw new Error('单次输出上限必须在 1 到上下文长度之间')
  }

  if (typeof raw.vision !== 'boolean') {
    throw new Error('看图能力标记无效')
  }

  return {
    protocol,
    name,
    base_url,
    credential,
    model,
    context_window,
    max_tokens,
    vision: raw.vision
  }
}

/** 随消息带上的画板、文字和画面；发送和插话共用 */
function validateMessage(input: unknown, board: string): AgentInterjectInput {
  if (!isPlainObject(input)) throw new Error('参数无效')
  if (typeof input.board !== 'string' || input.board !== board) throw new Error('画板已切换，请重新发送')
  if (typeof input.goal !== 'string') throw new Error('参数无效')
  if (!isPlainObject(input.capture)) throw new Error('参数无效')
  if (
    typeof input.capture.sceneJson !== 'string' ||
    (input.capture.pngBase64 !== null && typeof input.capture.pngBase64 !== 'string') ||
    !Array.isArray(input.capture.selectedIds) ||
    !input.capture.selectedIds.every(id => typeof id === 'string')
  ) {
    throw new Error('参数无效')
  }
  return input as unknown as AgentInterjectInput
}

export function attachAgentIpc<TWindow extends AgentIpcWindow = AgentIpcWindow>({
  service,
  window,
  board,
  ipc,
  showOpenDialog,
  fetchModels = listProviderModels
}: AgentIpcDeps<TWindow>): void {
  service.on('state', state => {
    const target = window()
    if (target && !target.isDestroyed()) target.webContents.send('agent:state', state)
  })
  service.on('delta', delta => {
    const target = window()
    if (target && !target.isDestroyed()) target.webContents.send('agent:delta', delta)
  })
  ipc.handle('agent:state', () => service.snapshot())
  ipc.handle('agent:connect', (_event, requestedBoard: unknown) => {
    if (typeof requestedBoard !== 'string' || requestedBoard !== board()) {
      throw new Error('画板已切换，请重新打开 Agent 面板')
    }
    return service.connect(requestedBoard)
  })
  ipc.handle('agent:configure', (_event, draft: unknown) => service.configure(validateProviderDraft(draft)))
  // 设置面板「拉取模型」用：只读一次服务商的模型列表，不经内核、不发任务
  ipc.handle('agent:models', (_event, query: unknown) => {
    if (!isPlainObject(query)) throw new Error('参数无效')
    if (typeof query.base_url !== 'string' || query.base_url.length > 2048) throw new Error('服务地址无效')
    if (typeof query.credential !== 'string' || query.credential.length > 4096) throw new Error('凭据无效')
    return fetchModels(query as unknown as CatalogDraft)
  })
  ipc.handle('agent:model', (_event, provider: unknown, model: unknown) => {
    if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) {
      throw new Error('参数无效')
    }
    return service.selectModel(provider, model)
  })
  ipc.handle('agent:engine', (_event, engine: unknown, requestedBoard: unknown, acpConfig?: unknown) => {
    if (engine !== 'fuxi' && engine !== 'acp') throw new Error('未知的 Agent 后端')
    if (typeof requestedBoard !== 'string' || requestedBoard !== board()) throw new Error('画板已切换，请重试')
    if (acpConfig !== undefined && !isPlainObject(acpConfig)) throw new Error('参数无效')
    return service.setEngine(engine as AgentEngine, requestedBoard, acpConfig as Partial<AcpBackendConfig> | undefined)
  })
  ipc.handle('agent:acp-config', (_event, config: unknown, requestedBoard: unknown) => {
    if (!isPlainObject(config)) throw new Error('参数无效')
    if (typeof requestedBoard !== 'string' || requestedBoard !== board()) throw new Error('画板已切换，请重试')
    return service.setAcpConfig(config as Partial<AcpBackendConfig>, requestedBoard)
  })
  ipc.handle('agent:acp-option', (_event, configId: unknown, value: unknown) => {
    if (typeof configId !== 'string' || !configId || typeof value !== 'string') throw new Error('参数无效')
    return service.setAcpConfigOption(configId, value)
  })
  ipc.handle('agent:approval-mode', (_event, mode: unknown) => {
    if (mode !== 'auto-safe' && mode !== 'full-access') throw new Error('审批模式无效')
    return service.setApprovalMode(mode)
  })
  ipc.handle('agent:workspace', async (_event, requestedBoard: unknown) => {
    if (typeof requestedBoard !== 'string' || requestedBoard !== board()) throw new Error('画板已切换，请重新选择目录')
    const target = window()
    const options: OpenDialogOptions = { title: '选择 Agent 工作目录', properties: ['openDirectory'] }
    const result = target && !target.isDestroyed()
      ? await showOpenDialog(target, options)
      : await showOpenDialog(null, options)
    if (result.canceled || !result.filePaths[0]) return null
    if (requestedBoard !== board()) throw new Error('画板已切换，请重新选择目录')
    await service.setWorkspace(requestedBoard, result.filePaths[0])
    return result.filePaths[0]
  })
  ipc.handle('agent:new', (_event, requestedBoard: unknown) => {
    if (typeof requestedBoard !== 'string' || requestedBoard !== board()) throw new Error('画板已切换')
    return service.newTask(requestedBoard)
  })
  ipc.handle('agent:open', (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('参数无效')
    if (!service.hasBoardItem(id, board())) throw new Error('任务不属于当前画板')
    return service.openTask(id)
  })
  ipc.handle('agent:delete', (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('参数无效')
    if (!service.hasBoardItem(id, board())) throw new Error('任务不属于当前画板')
    return service.deleteTask(id)
  })
  ipc.handle('agent:submit', (_event, input: unknown) => {
    if (!isPlainObject(input)) throw new Error('参数无效')
    if (input.mode !== 'direct' && input.mode !== 'plan') throw new Error('任务模式无效')
    validateMessage(input, board())
    return service.submit(input as unknown as AgentSubmission)
  })
  ipc.handle('agent:interject', (_event, input: unknown) => service.interject(validateMessage(input, board())))
  ipc.handle('agent:execute', (_event, text: unknown) => {
    if (typeof text !== 'string') throw new Error('参数无效')
    const itemBoard = service.activeItemBoard()
    if (itemBoard && itemBoard !== board()) throw new Error('画板已切换，请切回原画板或重新拟定计划')
    return service.execute(text)
  })
  ipc.handle('agent:cancel', () => service.cancel())
  ipc.handle('agent:approve', (_event, requestId: unknown, approved: unknown, remember?: unknown, always?: unknown) => {
    if (typeof requestId !== 'string' || !requestId || typeof approved !== 'boolean') throw new Error('参数无效')
    return service.approve(requestId, approved, remember === true, always === true)
  })
  ipc.handle('agent:clear-allowed', () => service.clearAllowedCommands())
  ipc.handle('agent:review', (_event, runId: unknown, verdict: unknown, note?: unknown) => {
    if (typeof runId !== 'string' || !runId || (note !== undefined && typeof note !== 'string')) {
      throw new Error('参数无效')
    }
    return service.review(runId, verdict as 'approved' | 'rejected', note)
  })
  ipc.handle('agent:image', (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('参数无效')
    return service.image(id)
  })
  ipc.handle('agent:round-diff', (_event, runId: unknown, path?: unknown) => {
    if (typeof runId !== 'string' || !runId || (path !== undefined && typeof path !== 'string')) throw new Error('参数无效')
    return service.roundDiff(runId, path)
  })
}
