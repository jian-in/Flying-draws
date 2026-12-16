#!/usr/bin/env node
// flying-draws / flying-draws-mcp：
// - 无参数或 --mcp：通过 stdio 启动轻量 MCP 桥接进程（stdout 严格只输出 MCP 协议帧）
// - setup / config / doctor / --help / --version：零门槛 CLI 配置向导与本地环境自检
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { expandDerivations, formatDerivationWarnings, MAX_DERIVATION_STEPS, MAX_WHY_LENGTH } from './derivation.js'
import { MAX_PLOT_FUNCTIONS, MAX_PLOT_POINTS } from './plot.js'
import { MAX_GRADE_REASON, MAX_GRADE_STEPS } from './grade.js'

// FLYINGDRAWS_HOME 和桌面应用用的是同一个变量；桥接拉起应用时环境变量会传下去
const OVERRIDE_HOME = process.env.FLYINGDRAWS_HOME ? resolve(process.env.FLYINGDRAWS_HOME) : null
const HOME_DIR = OVERRIDE_HOME || join(homedir(), '.flyingdraws')
const DAEMON_INFO = join(HOME_DIR, 'daemon.json')
const APP_ROOT = resolve(__dirname, '..', '..')
const BRIDGE_ENTRY = resolve(__dirname, 'index.js')
const LAUNCH_TIMEOUT_MS = 30_000
const RELEASES_URL = 'https://github.com/jian-in/Flying-draws/releases'

const MCP_TOOL_NAMES = [
  'canvas_open',
  'canvas_list',
  'canvas_rename',
  'canvas_delete',
  'canvas_read',
  'canvas_request',
  'canvas_wait',
  'canvas_pass',
  'canvas_propose',
  'canvas_draw'
] as const

function readPackageVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')) as { version?: unknown }
    if (typeof raw.version === 'string' && raw.version.trim()) return raw.version.trim()
  } catch {}
  return '1.0.0'
}

const PKG_VERSION = readPackageVersion()

interface DaemonInfo {
  port: number
  token: string
}

interface DesktopLaunchTarget {
  command: string
  args: string[]
  source: 'env' | 'bundled-sibling' | 'repo-dist' | 'localappdata' | 'electron-dev'
  label: string
  windowsHide: boolean
}

type DesktopResolution =
  | { ok: true; target: DesktopLaunchTarget; notes: string[] }
  | { ok: false; error: string; notes: string[] }

const log = (...args: unknown[]) => console.error('[flying-draws-mcp]', ...args) // stdout 留给 MCP 协议

function readInfo(): DaemonInfo | null {
  try {
    const raw = JSON.parse(readFileSync(DAEMON_INFO, 'utf8')) as { port?: unknown; token?: unknown }
    if (
      !raw ||
      typeof raw !== 'object' ||
      typeof raw.port !== 'number' ||
      !Number.isInteger(raw.port) ||
      raw.port < 1 ||
      raw.port > 65535 ||
      typeof raw.token !== 'string' ||
      !raw.token.trim()
    ) {
      return null
    }
    return { port: raw.port, token: raw.token }
  } catch {
    return null
  }
}

// 用 node:http 而不是 fetch：fetch 在某些环境会读代理变量，本机请求不该走代理
function call(info: DaemonInfo, path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const isGet = path === '/health'
    const data = Buffer.from(JSON.stringify(body ?? {}))
    // GET 不能带 content-length：连接复用时服务端会把下一个请求的开头当成这次的请求体
    const headers: http.OutgoingHttpHeaders = { 'x-flyingdraws-token': info.token }
    if (!isGet) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = data.length
    }
    let settled = false
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }
    const req = http.request(
      // signal：工具调用被取消时中止请求，画布那边看到连接断开就撤下这次等待
      { host: '127.0.0.1', port: info.port, path, method: isGet ? 'GET' : 'POST', headers, timeout: timeoutMs, signal },
      (res) => {
        const chunks: Buffer[] = []
        let ended = false
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', (err) => settle(() => reject(err)))
        res.on('end', () => {
          ended = true
          const raw = Buffer.concat(chunks).toString('utf8')
          let parsed: Record<string, unknown> = {}
          try {
            parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
          } catch {
            return settle(() => reject(new Error(`bad response from canvas app (HTTP ${res.statusCode}): ${raw.slice(0, 200)}`)))
          }
          if ((res.statusCode ?? 500) >= 400) settle(() => reject(new Error(String(parsed.error ?? `HTTP ${res.statusCode}`))))
          else settle(() => resolvePromise(parsed))
        })
        res.on('close', () => {
          if (!ended) settle(() => reject(new Error(`connection closed before response completed (${path})`)))
        })
      }
    )
    req.on('timeout', () => req.destroy(new Error(`request to ${path} timed out`)))
    req.on('error', (err) => settle(() => reject(err)))
    if (!isGet) req.write(data)
    req.end()
  })
}

async function healthy(info: DaemonInfo | null): Promise<boolean> {
  if (!info) return false
  try {
    const res = await call(info, '/health', null, 1500)
    return res.ok === true && (res.pid === undefined || (typeof res.pid === 'number' && Number.isInteger(res.pid) && res.pid > 0))
  } catch {
    return false
  }
}

function tryResolveElectron(): string | null {
  try {
    // 在 Node 里加载 electron 包拿到的是 Electron 可执行文件的路径
    const electronPath = require('electron') as unknown
    if (typeof electronPath === 'string' && electronPath && existsSync(electronPath)) {
      return electronPath
    }
  } catch {}
  return null
}

function resolveDesktopLaunch(): DesktopResolution {
  const notes: string[] = []

  // 1) 环境变量 FLYINGDRAWS_APP 指定的桌面端可执行文件
  const envAppRaw = process.env.FLYINGDRAWS_APP?.trim()
  if (envAppRaw) {
    const envApp = resolve(envAppRaw)
    if (existsSync(envApp)) {
      return {
        ok: true,
        notes,
        target: {
          command: envApp,
          args: [],
          source: 'env',
          label: `FLYINGDRAWS_APP (${envApp})`,
          windowsHide: true
        }
      }
    }
    return {
      ok: false,
      notes,
      error:
        `FLYINGDRAWS_APP points to a missing executable: ${envApp}. ` +
        `Update FLYINGDRAWS_APP to a valid "Flying draws.exe" path or unset it.`
    }
  }

  // 2) 独立目录包同级 ../../Flying draws.exe（自带 Electron，不依赖开发环境的 electron 包）
  const bundledSibling = resolve(APP_ROOT, '..', '..', 'Flying draws.exe')
  if (existsSync(bundledSibling)) {
    return {
      ok: true,
      notes,
      target: {
        command: bundledSibling,
        args: [],
        source: 'bundled-sibling',
        label: `bundled executable (${bundledSibling})`,
        windowsHide: true
      }
    }
  }

  const outMain = join(APP_ROOT, 'out', 'main', 'index.js')
  const outMainExists = existsSync(outMain)
  const devElectron = tryResolveElectron()
  const isIsolatedDebug = Boolean(process.env.FLYINGDRAWS_DEBUG_PORT)

  // 3) 仓库 dist/Flying-draws-win32-x64/Flying draws.exe 或 %LOCALAPPDATA%/Flying draws/Flying draws.exe
  const distCandidates = Array.from(
    new Set([
      join(APP_ROOT, 'dist', 'Flying-draws-win32-x64', 'Flying draws.exe'),
      join(APP_ROOT, 'dist', `Flying-draws-${process.platform}-${process.arch}`, 'Flying draws.exe')
    ])
  )
  for (const distExe of distCandidates) {
    if (!existsSync(distExe)) continue
    const distMain = join(dirname(distExe), 'resources', 'app', 'out', 'main', 'index.js')
    const staleInDevRepo =
      Boolean(devElectron) &&
      outMainExists &&
      (isIsolatedDebug || (existsSync(distMain) && statSync(distMain).mtimeMs + 1000 < statSync(outMain).mtimeMs))
    if (staleInDevRepo) {
      notes.push(`Skipped older dist bundle (${distExe}) in favor of fresher out/main/index.js`)
      continue
    }
    return {
      ok: true,
      notes,
      target: {
        command: distExe,
        args: [],
        source: 'repo-dist',
        label: `repo dist bundle (${distExe})`,
        windowsHide: true
      }
    }
  }

  const localAppData =
    process.env.LOCALAPPDATA?.trim() || (process.platform === 'win32' ? join(homedir(), 'AppData', 'Local') : '')
  if (localAppData && !isIsolatedDebug) {
    const localAppExe = join(localAppData, 'Flying draws', 'Flying draws.exe')
    if (existsSync(localAppExe)) {
      return {
        ok: true,
        notes,
        target: {
          command: localAppExe,
          args: [],
          source: 'localappdata',
          label: `%LOCALAPPDATA% bundle (${localAppExe})`,
          windowsHide: true
        }
      }
    }
  }

  // 4) 开发环境 electron 包 + 构建产物 out/main/index.js
  if (!devElectron) {
    return {
      ok: false,
      notes,
      error:
        `Flying draws desktop executable not found (and local "electron" package is not installed).\n` +
        `How to fix:\n` +
        `  1. Download Flying-draws-win32-x64.zip from GitHub Releases (${RELEASES_URL}), unpack it, and set FLYINGDRAWS_APP="<path>\\Flying draws.exe" (or place it in %LOCALAPPDATA%\\Flying draws\\Flying draws.exe); OR\n` +
        `  2. In the repository (${APP_ROOT}), run "npm install && npm run build".`
    }
  }

  if (!outMainExists) {
    return {
      ok: false,
      notes,
      error: `Flying draws is not built yet. Run "npm run build" in ${APP_ROOT} first, or set FLYINGDRAWS_APP to a packaged "Flying draws.exe".`
    }
  }

  return {
    ok: true,
    notes,
    target: {
      command: devElectron,
      args: [APP_ROOT],
      source: 'electron-dev',
      label: `development Electron (${devElectron})`,
      windowsHide: false
    }
  }
}

function launchApp(): { child: ReturnType<typeof spawn>; source: DesktopLaunchTarget['source'] } {
  const resolved = resolveDesktopLaunch()
  if (!resolved.ok) {
    throw new Error(resolved.error)
  }
  const { target } = resolved
  const env = { ...process.env }
  if (OVERRIDE_HOME) env.FLYINGDRAWS_HOME = OVERRIDE_HOME
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(target.command, target.args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: target.windowsHide,
    env
  })
  child.on('error', (err) => log(`Could not start Flying draws (${target.source}):`, err.message))
  child.unref()
  log('launched canvas app via', target.source, 'pid', child.pid)
  return { child, source: target.source }
}

function resolveFuxiBinary(desktopResolution: DesktopResolution): string | null {
  const fuxiName = process.platform === 'win32' ? 'fuxi.exe' : 'fuxi'
  const override = process.env.FLYINGDRAWS_FUXI_BIN?.trim()
  if (override) {
    const resolvedOverride = resolve(override)
    return existsSync(resolvedOverride) ? resolvedOverride : null
  }
  const candidates = [
    resolve(APP_ROOT, '..', 'fuxi', fuxiName),
    join(APP_ROOT, 'resources', 'fuxi', fuxiName)
  ]
  if (desktopResolution.ok && desktopResolution.target.source !== 'electron-dev') {
    candidates.unshift(join(dirname(desktopResolution.target.command), 'resources', 'fuxi', fuxiName))
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

type SetupClient = 'claude' | 'cursor' | 'codex' | 'antigravity'

function formatSetupOutput(target: SetupClient | 'all', jsonOnly: boolean): string {
  const bridgePath = BRIDGE_ENTRY.replace(/\\/g, '/')
  const envApp = process.env.FLYINGDRAWS_APP?.trim()
  const envBlock = envApp ? { FLYINGDRAWS_APP: resolve(envApp).replace(/\\/g, '/') } : undefined
  const mcpServerEntry: Record<string, unknown> = {
    command: 'node',
    args: [bridgePath],
    ...(envBlock ? { env: envBlock } : {})
  }
  const jsonConfig = JSON.stringify({ mcpServers: { 'flying-draws': mcpServerEntry } }, null, 2)
  if (jsonOnly) return jsonConfig

  const sections: Record<SetupClient, string> = {
    claude: [
      '=== Claude Code ===',
      `# 一行命令直接注册（推荐）：`,
      envBlock
        ? `claude mcp add --scope user -e FLYINGDRAWS_APP="${envBlock.FLYINGDRAWS_APP}" flying-draws -- node "${bridgePath}"`
        : `claude mcp add --scope user flying-draws -- node "${bridgePath}"`,
      '',
      '# 或写入项目根目录 .mcp.json：',
      jsonConfig
    ].join('\n'),
    cursor: [
      '=== Cursor ===',
      '# 写入 ~/.cursor/mcp.json 或项目 .cursor/mcp.json：',
      jsonConfig
    ].join('\n'),
    codex: [
      '=== Codex ===',
      '# 一行命令直接注册：',
      envBlock
        ? `codex mcp add --env FLYINGDRAWS_APP="${envBlock.FLYINGDRAWS_APP}" flying-draws -- node "${bridgePath}"`
        : `codex mcp add flying-draws -- node "${bridgePath}"`,
      '',
      '# 或写入 ~/.codex/config.toml：',
      '[mcp_servers.flying-draws]',
      'command = "node"',
      `args = ["${bridgePath}"]`,
      ...(envBlock ? ['[mcp_servers.flying-draws.env]', `FLYINGDRAWS_APP = "${envBlock.FLYINGDRAWS_APP}"`] : [])
    ].join('\n'),
    antigravity: [
      '=== Antigravity ===',
      '# 写入 mcp_config.json：',
      jsonConfig
    ].join('\n')
  }

  if (target !== 'all') {
    return sections[target]
  }

  return [
    `Flying draws v${PKG_VERSION} — MCP 30 秒零门槛接入配置`,
    `Bridge path: ${bridgePath}`,
    '',
    sections.claude,
    '',
    sections.cursor,
    '',
    sections.codex,
    '',
    sections.antigravity,
    '',
    `自检命令：node "${bridgePath}" doctor`
  ].join('\n')
}

function parseNodeVersionOk(ver: string): boolean {
  const [major = 0, minor = 0] = ver.split('.').map((n) => Number.parseInt(n, 10))
  return major > 20 || (major === 20 && minor >= 19)
}

async function runDoctor(): Promise<string> {
  const lines: string[] = [`Flying draws v${PKG_VERSION} — 环境自检 (doctor)`, '']

  // 1. Node.js 版本
  const nodeVer = process.versions.node
  const nodeOk = parseNodeVersionOk(nodeVer)
  lines.push(
    nodeOk
      ? `[OK]   Node.js: v${nodeVer} (满足 >= 20.19.0)`
      : `[WARN] Node.js: v${nodeVer} (建议使用 Node.js >= 20.19.0)`
  )

  // 2. 构建产物检测
  const outMain = join(APP_ROOT, 'out', 'main', 'index.js')
  const outRenderer = join(APP_ROOT, 'out', 'renderer', 'index.html')
  const hasBuild = existsSync(outMain) && existsSync(outRenderer)
  lines.push(
    hasBuild
      ? `[OK]   构建产物: 已就绪 (${outMain})`
      : `[INFO] 构建产物: 未检测到完整本地构建 (${outMain})；若使用独立桌面包可忽略，源码运行请执行 npm run build`
  )

  // 3. 画布桌面端可执行文件寻址
  const desktop = resolveDesktopLaunch()
  if (desktop.ok) {
    lines.push(`[OK]   桌面画布端: ${desktop.target.label}`)
  } else {
    lines.push(`[WARN] 桌面画布端: 未找到可用启动路径 — ${desktop.error.replace(/\n+/g, ' ')}`)
  }
  for (const note of desktop.notes) {
    lines.push(`       └─ ${note}`)
  }

  // 4. ~/.flyingdraws/daemon.json 在线状态
  const info = readInfo()
  const isOnline = await healthy(info)
  if (isOnline && info) {
    lines.push(`[OK]   本地画布服务: 在线 (127.0.0.1:${info.port}, ${DAEMON_INFO})`)
  } else {
    lines.push(`[INFO] 本地画布服务: 当前未运行 (${DAEMON_INFO}) — 首次调用 MCP 工具时将自动拉起画布窗口`)
  }

  // 5. 内置 Fuxi 内核检测（可选）
  const fuxiPath = resolveFuxiBinary(desktop)
  if (fuxiPath) {
    lines.push(`[OK]   内置 Fuxi 内核: 已安装 (${fuxiPath})`)
  } else {
    lines.push(
      `[INFO] 内置 Fuxi 内核: 未安装（提示：未安装 Fuxi 时外部 MCP 画布全部 ${MCP_TOOL_NAMES.length} 个工具仍 100% 可用！）`
    )
  }

  lines.push('')
  lines.push(`外部 MCP 工具 (${MCP_TOOL_NAMES.length} 个): ${MCP_TOOL_NAMES.join(', ')}`)
  return lines.join('\n')
}

function formatHelp(): string {
  const bridgePath = BRIDGE_ENTRY.replace(/\\/g, '/')
  return [
    `Flying draws v${PKG_VERSION} — Spatial memory, visual diff & live proposal pad for coding agents`,
    '',
    'Usage:',
    '  flying-draws [--mcp]                              Start stdio MCP server (default when no args are given)',
    '  flying-draws setup [claude|cursor|codex|antigravity] [--json]',
    '                                                    Print copy-paste MCP registration command / JSON config',
    '  flying-draws config [client]                      Alias for "setup"',
    '  flying-draws doctor                               Inspect Node, build artifacts, desktop app, daemon & Fuxi status',
    '  flying-draws call <tool> [json|@file|-] [--as <seat>] [--agent <name>]',
    '                                                    Call one canvas tool from a shell (for agents without MCP) and print the result',
    '  flying-draws call --list                          List the canvas tool names',
    '  flying-draws --version, -v                        Print version',
    '  flying-draws --help, -h                           Show this help message',
    '',
    'Environment variables:',
    '  FLYINGDRAWS_APP    Path to standalone "Flying draws.exe" (highest launch priority)',
    '  FLYINGDRAWS_HOME   Custom state & boards directory (default: ~/.flyingdraws)',
    '  FLYINGDRAWS_SEAT   Default collaborative agent seat name',
    '',
    `Quick start: node "${bridgePath}" setup`
  ].join('\n')
}

function isCliMode(args: readonly string[]): boolean {
  if (args.length === 0) return false
  if (args.length === 1 && args[0] === '--mcp') return false
  return true
}

async function runCli(args: readonly string[]): Promise<never> {
  const cmd = args[0]
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    process.stdout.write(`flying-draws ${PKG_VERSION}\n`)
    process.exit(0)
  }
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(`${formatHelp()}\n`)
    process.exit(0)
  }
  if (cmd === 'setup' || cmd === 'config') {
    const rest = args.slice(1)
    const jsonOnly = rest.includes('--json')
    const positional = rest.filter((a) => !a.startsWith('-'))
    const rawTarget = (positional[0] ?? 'all').toLowerCase()
    const normalizedTarget: SetupClient | 'all' | null =
      rawTarget === 'all'
        ? 'all'
        : rawTarget === 'claude' || rawTarget === 'claude-code'
          ? 'claude'
          : rawTarget === 'cursor'
            ? 'cursor'
            : rawTarget === 'codex'
              ? 'codex'
              : rawTarget === 'antigravity'
                ? 'antigravity'
                : null
    if (!normalizedTarget) {
      process.stderr.write(
        `Unknown client "${positional[0]}". Supported clients: claude, cursor, codex, antigravity.\n`
      )
      process.exit(1)
    }
    process.stdout.write(`${formatSetupOutput(normalizedTarget, jsonOnly)}\n`)
    process.exit(0)
  }
  if (cmd === 'doctor') {
    const report = await runDoctor()
    process.stdout.write(`${report}\n`)
    process.exit(0)
  }
  if (cmd === 'call') {
    process.exit(await runCall(args.slice(1)))
  }
  process.stderr.write(`Unknown command "${cmd}". Run with --help for usage.\n`)
  process.exit(1)
}

let launching: Promise<DaemonInfo> | null = null

async function ensureDaemon(): Promise<DaemonInfo> {
  const info = readInfo()
  if (await healthy(info)) return info!
  if (!launching) {
    launching = (async () => {
      const { child, source } = launchApp()
      let launchFailure: Error | null = null
      let wake: (() => void) | null = null
      const onError = (err: Error) => {
        launchFailure = new Error(`Could not start Flying draws (${source}): ${err.message}`)
        wake?.()
      }
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        // 第二个实例没抢到单实例锁会以 code 0 正常退出，此时继续轮询等待主实例就绪
        if (code === 0 && !signal) return
        launchFailure = new Error(
          `Flying draws (${source}) exited before becoming ready (${signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`})`
        )
        wake?.()
      }
      child.once('error', onError)
      child.once('exit', onExit)
      try {
        const deadline = Date.now() + LAUNCH_TIMEOUT_MS
        while (Date.now() < deadline) {
          if (!launchFailure) {
            await new Promise<void>((r) => {
              const t = setTimeout(() => { wake = null; r() }, 400)
              wake = () => { clearTimeout(t); wake = null; r() }
            })
          }
          const fresh = readInfo()
          if (await healthy(fresh)) return fresh!
          if (launchFailure) throw launchFailure
        }
        throw new Error('Flying draws canvas app did not start within 30s')
      } finally {
        child.off('error', onError)
        child.off('exit', onExit)
      }
    })().finally(() => {
      launching = null
    })
  }
  return launching
}

const BRIDGE_ID = randomUUID()

async function daemon(path: string, body: unknown, timeoutMs = 15_000, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const info = await ensureDaemon()
  const agent = clientAgentName()
  const payload =
    body && typeof body === 'object' && !Array.isArray(body)
      ? {
          bridge_id: BRIDGE_ID,
          ...(agent && !('agent' in body) ? { agent } : {}),
          ...(sessionSeat && !('as' in body) ? { as: sessionSeat } : {}),
          ...(body as Record<string, unknown>)
        }
      : body
  return call(info, path, payload, timeoutMs, signal)
}

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

// 把本地服务返回的画板描述转成 MCP 内容：文字描述 + 可选的结构 JSON + 可选的截图
function boardContent(res: Record<string, unknown>, header?: string): Content[] {
  const parts: string[] = []
  if (header) parts.push(header)
  parts.push(String(res.summary ?? ''))
  if (res.graph) parts.push(`结构（JSON）：\n${JSON.stringify(res.graph)}`)
  const content: Content[] = [{ type: 'text', text: parts.join('\n\n') }]
  if (typeof res.image_png_base64 === 'string' && res.image_png_base64) {
    content.push({ type: 'image', data: res.image_png_base64, mimeType: 'image/png' })
  }
  return content
}

const text = (t: string): { content: Content[] } => ({ content: [{ type: 'text', text: t }] })

async function guarded(fn: () => Promise<{ content: Content[] }>): Promise<{ content: Content[]; isError?: boolean }> {
  try {
    return await fn()
  } catch (err) {
    return { content: [{ type: 'text', text: `Flying draws error: ${err instanceof Error ? err.message : String(err)}` }], isError: true }
  }
}

const formatSchema = z
  .enum(['summary', 'graph'])
  .optional()
  .describe('"summary" (default): a short text description. "graph": also include the structured JSON (nodes, edges, notes, strokes).')
const imageSchema = z
  .enum(['auto', 'always', 'never'])
  .optional()
  .describe('Attach a PNG of the canvas. "auto" (default) attaches it only when the drawing has things the text description cannot capture (scribbles, images, plain lines).')
const boardSchema = z
  .string()
  .min(1)
  .optional()
  .describe('Board id/name, e.g. "login-flow". Default: the board on the user\'s screen. Any other board is handled in the background.')
const asSchema = z
  .string()
  .min(1)
  .optional()
  .describe('Your seat name (e.g. "reviewer"): its own color and tag on the canvas, remembered for later calls.')

let sessionSeat: string | undefined = process.env.FLYINGDRAWS_SEAT?.trim() || undefined
const rememberSeat = (as: string | undefined): string | undefined => {
  if (as && as.trim()) sessionSeat = as.trim()
  return sessionSeat
}

const server = new McpServer({ name: 'flying-draws', version: PKG_VERSION })
const clientAgentName = (): string | undefined => server.server.getClientVersion()?.name?.trim() || undefined

// 桌面应用开着时主动报个到，不自动拉起应用；退出时通知主进程撤下在线席位
function announceSeat(leave = false): Promise<void> {
  const info = readInfo()
  if (!info) return Promise.resolve()
  const agent = clientAgentName()
  return call(
    info,
    '/seat',
    {
      bridge_id: BRIDGE_ID,
      ...(agent ? { agent } : {}),
      ...(sessionSeat ? { as: sessionSeat } : {}),
      ...(leave ? { leave: true } : {})
    },
    leave ? 500 : 1000
  )
    .then(() => undefined)
    .catch(() => undefined)
}

server.registerTool(
  'canvas_open',
  {
    title: 'Open or create a Flying draws canvas board',
    description:
      'Open the local Flying draws drawing canvas window (starting the app if needed) and bring it to the front. ' +
      'Optionally pass "board" to switch the screen to another board, or create a new blank board if it does not exist yet. ' +
      'This is the only tool that changes which board the user sees: you can read and draw on other boards without opening them.',
    inputSchema: {
      board: z.string().min(1).optional().describe('Optional board id/name to open or create. Omit to open the current active board.'),
      title: z.string().min(1).optional().describe('Optional human-readable title when creating or naming a board.'),
      as: asSchema
    }
  },
  ({ board, title, as }, extra) => guarded(async () => {
    const res = await daemon('/open', { board, title, as: rememberSeat(as) }, 15_000, extra.signal)
    const action = res.created ? 'Created and opened canvas' : 'Canvas'
    const label = res.title ? `${res.board}" ("${res.title}")` : `${res.board}"`
    return text(`${action} "${label} is open (version ${res.version}). The user can draw on it now.`)
  })
)

server.registerTool(
  'canvas_list',
  {
    title: 'List Flying draws canvas boards',
    description: 'List all available boards in Flying draws, showing which one is currently active, its title, version, and element count.',
    inputSchema: { as: asSchema },
    annotations: { readOnlyHint: true }
  },
  ({ as }, extra) => guarded(async () => {
    const res = await daemon('/list', { as: rememberSeat(as) }, 15_000, extra.signal)
    const boards = (Array.isArray(res.boards) ? res.boards : []) as {
      board: string
      title: string | null
      version: number
      elements: number
      active: boolean
    }[]
    if (!boards.length) return text('No boards yet.')
    const lines = boards.map((b) => {
      const mark = b.active ? ' [active]' : ''
      const title = b.title ? ` "${b.title}"` : ''
      return `- ${b.board}${title}${mark}: v${b.version}, ${b.elements} element(s)`
    })
    return text(`Current board: ${res.current}\n${lines.join('\n')}`)
  })
)

server.registerTool(
  'canvas_rename',
  {
    title: 'Rename a Flying draws canvas board',
    description: 'Rename an existing board and/or update its display title. Preserves the active session and undo history.',
    inputSchema: {
      board: z.string().min(1).optional().describe('Board id to rename. Omit to rename the current active board.'),
      new_board: z.string().min(1).describe('New board id/name.'),
      title: z.string().nullable().optional().describe('Optional display title. Pass null to clear the existing title.')
    }
  },
  ({ board, new_board, title }, extra) => guarded(async () => {
    const res = await daemon('/rename', { board, new_board, title }, 15_000, extra.signal)
    const label = res.title ? `${res.board}" ("${res.title}")` : `${res.board}"`
    return text(`Renamed board "${res.old_board}" to "${label} (v${res.version}).`)
  })
)

server.registerTool(
  'canvas_delete',
  {
    title: 'Delete a Flying draws canvas board',
    description:
      'Delete a board: its .excalidraw file goes to the system recycle bin, where the user can restore it. Cannot delete the last remaining board. ' +
      'If deleting the active board, Flying draws automatically switches to another board.',
    inputSchema: {
      board: z.string().min(1).optional().describe('Board id to delete. Omit to delete the current active board.')
    }
  },
  ({ board }, extra) => guarded(async () => {
    const res = await daemon('/delete', { board }, 15_000, extra.signal)
    const currentLabel = res.title ? `${res.current}" ("${res.title}")` : `${res.current}"`
    return text(`Deleted board "${res.deleted}". Current active board is now "${currentLabel} (v${res.version}).`)
  })
)

server.registerTool(
  'canvas_read',
  {
    title: 'Read the canvas',
    description:
      'Read what is currently drawn on the Flying draws canvas. Returns a description of nodes (boxes with their text, id like N1), ' +
      'arrows between them, free text notes (id like T1) and where they sit, and hand-drawn strokes/groups (id like S1). ' +
      'The first line shows the canvas version (e.g. v12). Element ids (N1, T1, S1, I1, F1) are valid only for that version and stay the same across filters. ' +
      'Large formula boards are folded by default. Read a problem frame by id or title, a rectangle with region, or the entire board with detail="full". ' +
      'Use this right away when the user says they drew something, sent you the canvas, or refers to "the canvas" / "my sketch": ' +
      'the canvas cannot notify you by itself, so a drawing the user sent just waits until you read it.',
    inputSchema: {
      board: boardSchema, format: formatSchema, image: imageSchema, as: asSchema,
      frame: z.string().trim().min(1).optional().describe('Read the contents of this problem frame (e.g. "F2", "id:<element id>", or its exact title).'),
      region: z.object({ x: z.number().finite(), y: z.number().finite(), w: z.number().finite().positive(), h: z.number().finite().positive() })
        .optional().describe('Read elements intersecting this rectangle in canvas coordinates. Can be combined with frame.'),
      detail: z.enum(['auto', 'full']).optional().describe('Default auto folds older LaTeX on large boards. Full includes complete LaTeX. A frame or region read always expands the selected formulas.')
    },
    // Reading only hands over what the user already sent; it never edits a board.
    // Lets an agent's read-only planning look at the canvas.
    annotations: { readOnlyHint: true }
  },
  ({ board, format, image, as, frame, region, detail }, extra) => guarded(async () => {
    const res = await daemon('/read', { board, format: format ?? 'summary', image: image ?? 'auto', as: rememberSeat(as), frame, region, detail }, 20_000, extra.signal)
    // 用户之前主动点过"发给 agent"的，以及别的席位递过来的画笔，这次读取一并交给 agent
    const sent = (Array.isArray(res.sent) ? res.sent : []) as { note: string }[]
    const handoffs = (Array.isArray(res.handoffs) ? res.handoffs : []) as { from: string; note: string }[]
    const headers: string[] = []
    if (sent.length) {
      const notes = sent.map((s) => s.note).filter(Boolean)
      headers.push(
        `The user pressed "Send to agent" on the canvas${notes.length ? ` with this note: ${notes.map((n) => `"${n}"`).join(' / ')}` : ' (no note)'}.`
      )
    }
    for (const h of handoffs) {
      headers.push(`Agent "${h.from}" passed the brush to you${h.note ? `: "${h.note}"` : ''}.`)
    }
    const header = headers.length ? `${headers.join(' ')} This is the canvas now:` : undefined
    return { content: boardContent(res, header) }
  })
)

server.registerTool(
  'canvas_request',
  {
    title: 'Ask the user to draw',
    description:
      'Ask the user to draw or sketch something on the canvas, when an idea is easier to show than to type ' +
      '(a layout, a flow, a rough shape, positions, a curve). Shows your prompt on the canvas and returns a request_id immediately. ' +
      'Then call canvas_wait with that request_id to get the drawing.',
    inputSchema: {
      prompt: z.string().min(1).describe('What you want the user to draw, in the user\'s language. Shown on the canvas.'),
      board: boardSchema,
      as: asSchema
    }
  },
  ({ prompt, board, as }, extra) => guarded(async () => {
    const res = await daemon('/request', { prompt, board, as: rememberSeat(as) }, 15_000, extra.signal)
    return text(
      `Request ${res.request_id} is shown on the canvas "${res.board}". Now call canvas_wait with request_id "${res.request_id}" to receive the drawing.`
    )
  })
)

server.registerTool(
  'canvas_wait',
  {
    title: 'Wait for the user\'s drawing or another seat\'s handoff',
    description:
      'Wait until the user presses "Send" on the canvas or another agent seat passes the brush via canvas_pass, for at most timeout_s seconds (max 45). ' +
      'With request_id: waits for the answer to that canvas_request or canvas_propose. Without it: waits for the user to send the canvas or another seat to pass the brush to you. ' +
      'If the result says still waiting, call canvas_wait again. After about 3 empty waits, stop and tell the user in the chat instead of retrying silently.',
    inputSchema: {
      request_id: z.string().optional().describe('The id returned by canvas_request or canvas_propose.'),
      board: boardSchema,
      as: asSchema,
      timeout_s: z.number().int().min(1).max(45).optional().describe('How long to wait, in seconds. Default 40.'),
      format: formatSchema,
      image: imageSchema
    }
  },
  ({ request_id, board, as, timeout_s, format, image }, extra) => guarded(async () => {
    const wait = timeout_s ?? 40
    const res = await daemon('/wait', { request_id, board, as: rememberSeat(as), timeout_s: wait, format: format ?? 'summary', image: image ?? 'auto' }, (wait + 10) * 1000, extra.signal)
    switch (res.status) {
      case 'submitted': {
        const note = res.note ? `The user's note: "${res.note}"` : 'The user added no note.'
        if (res.decision === 'accepted') {
          const changes = Array.isArray(res.changes) ? (res.changes as string[]) : null
          const edits =
            changes === null
              ? 'They may have adjusted it first, so read the canvas below rather than assuming it matches what you drew.'
              : changes.length === 0
                ? 'They accepted it exactly as you drew it.'
                : `Before accepting, the user changed it. Treat these edits as corrections to your understanding:\n${changes.map((c) => `- ${c}`).join('\n')}\n`
          return { content: boardContent(res, `The user ACCEPTED your proposal. It is now part of the canvas. ${edits} ${note}`) }
        }
        if (res.decision === 'rejected') {
          return { content: boardContent(res, `The user REJECTED your proposal and it was removed from the canvas. ${note}`) }
        }
        return { content: boardContent(res, `The user sent the canvas. ${note}`) }
      }
      case 'handoff':
        return {
          content: boardContent(
            res,
            `Agent "${res.from}" passed the brush to you${res.note ? ` with note: "${res.note}"` : ''}. This is the canvas now:`
          )
        }
      case 'waiting':
        return text(`The user has not sent anything yet (still drawing). Call canvas_wait again${request_id ? ` with request_id "${request_id}"` : ''}.`)
      case 'cancelled':
        return text('The user dismissed this drawing request. Continue in the chat instead.')
      case 'unknown_request':
        return text(`Unknown request_id "${request_id}". The canvas app may have restarted; call canvas_request again.`)
      default:
        return text(JSON.stringify(res))
    }
  })
)

server.registerTool(
  'canvas_pass',
  {
    title: 'Pass the brush to another agent seat',
    description:
      'Hand off the canvas to another agent seat (or any other waiting seat if "to" is omitted) with a note explaining what to do next. ' +
      'If the target seat is already waiting via canvas_wait, it receives your snapshot and note immediately; otherwise the handoff waits on the board until that seat calls canvas_wait or canvas_read.',
    inputSchema: {
      board: boardSchema,
      as: asSchema,
      to: z.string().min(1).optional().describe('Target seat name (e.g. "reviewer"). Omit to pass to any other seat.'),
      note: z.string().min(1).describe('Instructions or context for the next agent.')
    }
  },
  ({ board, as, to, note }, extra) => guarded(async () => {
    const res = await daemon('/pass', { board, as: rememberSeat(as), to, note }, 15_000, extra.signal)
    const target = res.to ? `seat "${res.to}"` : 'the next seat'
    if (res.status === 'delivered') {
      return text(`Passed the brush from "${res.from}" directly to waiting ${target} on board "${res.board}" (v${res.version}).`)
    }
    return text(`Handoff from "${res.from}" to ${target} is queued on board "${res.board}" (v${res.version}). It will be delivered when they call canvas_wait or canvas_read.`)
  })
)

const existingNode = 'An existing node id like "N1" from your latest canvas_read.'
const existingText = 'An existing free text id like "T1" from your latest canvas_read.'
const existingStrokes = 'An existing hand-drawn stroke or stroke group id like "S1" from your latest canvas_read.'
const existingFrame = 'An existing problem frame id like "F1", "id:<element id>", or its exact title.'
// 参数说明随每次请求一起发给模型：几种操作共用的字段只在第一次出现的地方写清楚，后面的只留类型
const framePlacementPlain = z.string().trim().min(1).optional()
const framePlacement = framePlacementPlain.describe(
  existingFrame + ' You can also use the id of an add_frame in this batch. Without coordinates or near, stack inside its top-left padding.'
)
const problemCardGuidance =
  'When teaching problems, use add_frame for each problem and set frame on its contents. Record progress in the title (e.g. "Example 12 ✓") using update_frame. '
const moveCoord = z.number().min(-1_000_000).max(1_000_000)
const modifyOps = [
  z
    .object({
      op: z.literal('move'),
      id: z
        .string()
        .trim()
        .min(1)
        .describe(
          'Target element to move: node ("N1"), free text ("T1"), stroke/stroke-group ("S1"), image ("I1"), problem frame ("F1" or title), or stable element id. Connected arrows and frame contents follow automatically.'
        ),
      x: moveCoord.optional().describe('Mode 1 (exact top-left canvas position, pair with y): new left coordinate of the element bounding box.'),
      y: moveCoord.optional().describe('Mode 1 (pair with x): new top coordinate of the element bounding box.'),
      dx: moveCoord.optional().describe('Mode 2 (relative pixel shift, give dx and/or dy): horizontal shift in px (positive = right).'),
      dy: moveCoord.optional().describe('Mode 2 (give dx and/or dy): vertical shift in px (positive = down).'),
      near: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('Mode 3 (semantic placement, best when reading summary without coordinates): place beside another element id ("N1", "I1", or a new add_node id in this same call), automatically avoiding obstacles.'),
      side: z.enum(['right', 'left', 'below', 'above']).optional().describe('Used with "near": which side of the anchor to place on (default "right").'),
      gap: z.number().min(0).max(400).optional().describe('Used with "near": spacing in px from the anchor (default 40).')
    })
    .strict(),
  z.object({ op: z.literal('update_node'), id: z.string().min(1).describe(existingNode), label: z.string().describe('The new text inside the node. Long text automatically widens/grows the node from its center unless explicit width/height is set via set_style.') }),
  z.object({ op: z.literal('update_frame'), frame: z.string().trim().min(1).describe(existingFrame), title: z.string().trim().min(1).describe('The new problem frame title, optionally including progress.') }),
  z.object({
    op: z.literal('delete_node'),
    id: z.string().min(1).describe(existingNode + ' Also supports a problem frame id or title, deleting the frame and its contents. Arrows drawn by agents that touch deleted nodes are deleted too.')
  }),
  z.object({
    op: z.literal('delete_image'),
    id: z.string().trim().min(1).describe('Formula or ordinary image to remove. Use its latest canvas_read I id (e.g. "I1") or stable element id. Remove a user\'s problem image only at their request.')
  }),
  z.object({
    op: z.literal('update_edge'),
    from: z.string().min(1).describe(existingNode),
    to: z.string().min(1).describe(existingNode),
    label: z.string().describe('The new text on the arrow. Empty string removes it.')
  }),
  z.object({ op: z.literal('delete_edge'), from: z.string().min(1).describe(existingNode), to: z.string().min(1).describe(existingNode) }),
  z.object({ op: z.literal('update_text'), id: z.string().min(1).describe(existingText), text: z.string().min(1).describe('The new text content.') }),
  z.object({ op: z.literal('delete_text'), id: z.string().min(1).describe(existingText) }),
  z.object({ op: z.literal('delete_strokes'), id: z.string().min(1).describe(existingStrokes) }),
  z.object({
    op: z.literal('set_style'),
    id: z.string().min(1).optional().describe('Target element id: a node ("N1"), text ("T1"), or stroke ("S1").'),
    from: z.string().min(1).optional().describe('Start node id when styling an arrow instead of passing "id".'),
    to: z.string().min(1).optional().describe('End node id when styling an arrow instead of passing "id".'),
    color: z.string().optional().describe('Stroke and text color as hex, e.g. "#e03131".'),
    fill: z.string().optional().describe('Background fill color as hex (e.g. "#ffec99"), or "transparent" (nodes only).'),
    shape: z.enum(['rectangle', 'ellipse', 'diamond']).optional().describe('New shape (rectangle/ellipse/diamond nodes only).'),
    width: z.number().optional().describe('New width in px (20-4000), centered on current position (nodes only).'),
    height: z.number().optional().describe('New height in px (20-4000), centered on current position (nodes only).')
  })
] as const

const addOps = [
  z.object({
    op: z.literal('add_frame'),
    id: z.string().trim().min(1).optional().describe('Optional name for this frame within the batch (e.g. "problem12").'),
    title: z.string().trim().min(1).describe('Problem title shown on the canvas and in the canvas_read directory.'),
    after: z.string().trim().min(1).optional().describe(existingFrame + ' An earlier add_frame id in this batch also works. Defaults to the last frame; without any frame, place below the current content.'),
    side: z.enum(['right', 'below']).optional().describe('Right (default): align top edges. Below: align left edges, below the entire anchor row. Both use an 80 px gap.'),
    x: moveCoord.optional().describe('Explicit top-left x coordinate, paired with y. Omit after and side when using coordinates.'),
    y: moveCoord.optional(),
    width: z.number().min(1).max(8000).optional().describe('Initial width in px (default 640). Frames grow with their contents.'),
    height: z.number().min(1).max(8000).optional().describe('Initial height in px (default 320).')
  }),
  z.object({
    op: z.literal('add_node'),
    id: z.string().min(1).describe('A name you choose for this new node (e.g. "login"), used by add_edge / add_text in the same call. Must not look like an existing node id.'),
    label: z.string().optional().describe('Text inside the node.'),
    shape: z.enum(['rectangle', 'ellipse', 'diamond']).optional().describe('Default rectangle. Use diamond for decisions.'),
    x: z.number().optional().describe('Usually omit x and y: the canvas places new nodes in free space.'),
    y: z.number().optional(),
    frame: framePlacement
  }),
  z.object({
    op: z.literal('add_edge'),
    from: z.string().min(1).describe('Id of a node added in this call, or an existing node id like "N1" from your latest canvas_read.'),
    to: z.string().min(1),
    label: z.string().optional().describe('Text on the arrow.')
  }),
  z.object({
    op: z.literal('add_text'),
    text: z.string().trim().min(1),
    near: z.string().optional().describe('Put the text just below this node (new id or existing id like "N1").'),
    x: z.number().optional(),
    y: z.number().optional(),
    frame: framePlacementPlain
  })
] as const

// 图片和公式共用的落点参数，说明写在 add_math 上
const imagePlaceFields = {
  frame: framePlacementPlain,
  id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('A name you choose for this image (e.g. "step1"), so later add_math / add_image ops in the same call can use it as "near".'),
  near: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Place it next to this element, avoiding overlaps: an existing id ("N1", "T1", "I1"), a new add_node id, or the id of an earlier add_math / add_image in this call.'),
  side: z
    .enum(['right', 'left', 'below', 'above'])
    .optional()
    .describe('Used with "near" (default "below"). "below"/"above" line up the left edges; "right"/"left" line up the top edges.'),
  gap: z.number().min(0).max(400).optional().describe('Used with "near": spacing in px (default 24).'),
  x: z.number().optional().describe('Exact top-left canvas position, together with y. Omit x, y and near to stack it under the new content.'),
  y: z.number().optional()
}
const imagePlaceFieldsPlain = {
  frame: framePlacementPlain,
  id: z.string().trim().min(1).optional(),
  near: z.string().trim().min(1).optional().describe('frame, id, near, side, gap, x and y work as in add_math.'),
  side: z.enum(['right', 'left', 'below', 'above']).optional(),
  gap: z.number().min(0).max(400).optional(),
  x: z.number().optional(),
  y: z.number().optional()
}

const addImageOps = [
  z.object({
    op: z.literal('add_math'),
    latex: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .describe(
        'The formula in LaTeX (KaTeX syntax), without $ delimiters, e.g. \\frac{dy}{dx}=\\frac{2y}{x}-1 (escape each backslash once in JSON). ' +
          'Use \\text{…} for words (Chinese works), and \\begin{aligned} … \\end{aligned} with & and \\\\ to line up a multi-line derivation.'
      ),
    display: z.boolean().optional().describe('Display style (default true): full-size fractions, limits above and below ∑ and ∫. false gives inline style.'),
    font_size: z.number().min(8).max(120).optional().describe('Height of normal letters in px (default 24, the same as canvas text).'),
    color: z.string().optional().describe('Formula color as hex (default "#1e1e1e").'),
    ...imagePlaceFields
  }),
  z.object({
    op: z.literal('add_image'),
    path: z.string().trim().min(1).optional().describe('Path of a local PNG, JPEG, WebP, GIF or SVG file (at most 3 MB); an absolute path is safest. The canvas tool reads the file.'),
    svg: z.string().min(1).optional().describe('SVG markup that starts with <svg and has width/height or a viewBox. Leave out font-family to get the canvas font (Kai for Chinese); keep text 16 px or larger.'),
    data: z.string().min(1).optional().describe('Base64 image data, or a data URL like "data:image/png;base64,…".'),
    width: z.number().min(4).max(8000).optional().describe('Width on the canvas in px. Give only width or only height to keep the aspect ratio. Default: the image size, at most 1200 px on the long side.'),
    height: z.number().min(4).max(8000).optional().describe('Height on the canvas in px.'),
    ...imagePlaceFieldsPlain
  })
] as const

// 推导链：桥接在发给画布前展开成一串 add_math（见 ./derivation.ts）
const derivationOp = z.object({
  op: z.literal('add_derivation'),
  steps: z
    .array(
      z.object({
        latex: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe('This step in LaTeX (KaTeX syntax, no $ delimiters). Later steps usually start with "=" (or \\le, \\Rightarrow …); they are lined up under the first step\'s "=".'),
        why: z
          .string()
          .trim()
          .min(1)
          .max(MAX_WHY_LENGTH)
          .optional()
          .describe('Required for every step after the first: a few words on how this line follows from the previous one, e.g. "代入 $x=0$", "约分", "洛必达法则". Shown in small gray text after the step. $…$ inside is math.'),
        id: z.string().trim().min(1).optional().describe('Name for this step\'s image (default "<id>_<n>", e.g. "d1_3").')
      })
    )
    .min(1)
    .max(MAX_DERIVATION_STEPS)
    .describe('The derivation, one transformation per step: substituting, cancelling and simplifying are separate steps. Never jump to the result. Supported neighboring expressions linked by "=" are checked numerically. Possible mismatches are marked in red and reported in the tool result.'),
  align: z.boolean().optional().describe('Line up later steps that start with "=" (or another relation) under the first step\'s "=" (default true).'),
  step_gap: z.number().min(0).max(200).optional().describe('Vertical spacing between steps in px (default 10).'),
  font_size: z.number().min(8).max(120).optional().describe('Height of normal letters in px (default 24).'),
  color: z.string().optional().describe('Formula color as hex (default "#1e1e1e"). The "why" notes stay gray.'),
  ...imagePlaceFieldsPlain,
  id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Name for this derivation; its steps become "<id>_1", "<id>_2", … so later ops can use them as "near" (e.g. near "<id>_<last>" to continue below).')
})

// 函数图像：桥接用本地求值器采样，换成一张 SVG 图片（见 ./plot.ts）
const plotRange = z.array(z.number()).length(2)
const plotOp = z.object({
  op: z.literal('add_plot'),
  functions: z
    .array(
      z.object({
        latex: z.string().trim().min(1).max(500).describe('y as a function of x in LaTeX, e.g. "\\frac{1}{x-1}" or "y=x^2\\ln x". Only the letter x; put \\cdot between a letter and "(".'),
        label: z.string().trim().max(40).optional().describe('Plain-text label drawn near the curve, e.g. "y=1/(x-1)".'),
        color: z.string().optional().describe('Curve color as hex (default blue, red, green, orange in order).')
      })
    )
    .min(1)
    .max(MAX_PLOT_FUNCTIONS)
    .describe('Functions to draw on the same axes.'),
  x_range: plotRange.describe('[from, to] for x, e.g. [-3, 3].'),
  y_range: plotRange.optional().describe('[from, to] for y. Omit to fit the curves (spikes near vertical asymptotes are cut off).'),
  points: z
    .array(z.object({ x: z.number(), y: z.number(), label: z.string().trim().max(40).optional() }))
    .max(MAX_PLOT_POINTS)
    .optional()
    .describe('Points to mark, e.g. extrema or intersections, with an optional plain-text label like "(1, 2)".'),
  width: z.number().min(160).max(1200).optional().describe('Width in px (default 420).'),
  height: z.number().min(120).max(900).optional().describe('Height in px (default 300).'),
  ...imagePlaceFieldsPlain
})

// 批改批注：代理认字并给判断，桥接先本地验算再画（见 ./grade.ts）
const gradeOp = z.object({
  op: z.literal('grade_steps'),
  steps: z
    .array(
      z.object({
        latex: z.string().trim().min(1).max(1000).describe('This line of the user\'s handwriting transcribed into LaTeX exactly as written, mistakes included. Start it with "=" when the line continues the previous one. "?" if you cannot read it.'),
        y: z.number().describe('Top of this line on the canvas (from the row list in the task).'),
        verdict: z.enum(['ok', 'wrong', 'follows', 'unclear']).describe('Your judgement: ok, wrong (the first error, or an unrelated new one), follows (correctly follows from an earlier wrong step), unclear (cannot read).'),
        reason: z.string().trim().max(MAX_GRADE_REASON).optional().describe('For wrong: what is wrong, in a few words, e.g. "漏了系数 2".'),
        why: z.string().trim().max(60).optional().describe('Only when the line holds just under a condition: "代入 x=2", "令 t=…", "等价无穷小" … Such lines are not checked numerically.')
      })
    )
    .min(1)
    .max(MAX_GRADE_STEPS),
  x: z.number().describe('Left edge of the mark column (from the task).'),
  frame: framePlacementPlain
})

// 照图还原：坐标都在 space 坐标系里（通常就是原图像素），画布负责换算，不用算画布坐标
const tracePoint = z.array(z.number()).length(2)
const traceElement = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('box'),
    id: z.string().min(1).optional().describe('Name this box so lines can attach to it with from/to.'),
    x: z.number().describe('Left edge in the image coordinate space.'),
    y: z.number().describe('Top edge.'),
    w: z.number().positive(),
    h: z.number().positive(),
    shape: z.enum(['rectangle', 'ellipse', 'diamond']).optional(),
    label: z.string().optional().describe('Text inside the box, exactly as written in the image.'),
    color: z.string().optional().describe('Border and text color as hex, e.g. "#1971c2".'),
    fill: z.string().optional().describe('Fill color as hex, or "transparent".'),
    font_size: z.number().positive().optional().describe('Text height in the image coordinate space.')
  }),
  z.object({
    kind: z.literal('text'),
    x: z.number().describe('Left edge of the text.'),
    y: z.number().describe('Top edge of the text.'),
    text: z.string().min(1),
    color: z.string().optional(),
    font_size: z.number().positive().optional()
  }),
  z.object({
    kind: z.literal('line'),
    points: z.array(tracePoint).min(2).max(200).describe('The polyline in the image coordinate space: [[x, y], [x, y], ...].'),
    arrow: z.enum(['none', 'end', 'start', 'both']).optional().describe('Arrowheads; default none.'),
    color: z.string().optional(),
    dashed: z.boolean().optional(),
    from: z.string().optional().describe('Id of the box where the line starts, so it stays attached when the box moves.'),
    to: z.string().optional().describe('Id of the box where the line ends.')
  })
])
const traceOp = z.object({
  op: z.literal('trace_image'),
  image: z.string().min(1).describe('Image id from canvas_read (like "I1"), or the image\'s stable element id.'),
  space: z
    .object({ w: z.number().positive().max(20000), h: z.number().positive().max(20000) })
    .describe('The coordinate space of all x/y/w/h/points below, usually the image\'s pixel size. The canvas scales it onto the image.'),
  place: z.enum(['beside', 'over']).optional().describe('"beside" (default): a same-size copy next to the image; "over": on top of the image.'),
  elements: z.array(traceElement).min(1).max(500).describe('Every box, text and line you see in the image, with positions, colors and text as in the image.')
})

// 给画布拍的页面截图提意见：钉在截图上由用户打勾，不算提议，也不改别的东西
const reviewOp = z.object({
  op: z.literal('review_page'),
  image: z.string().min(1).describe('A page screenshot the canvas took: image id like "I1", or its stable element id.'),
  opinions: z
    .array(
      z.object({
        at: z.string().trim().max(80).optional().describe('The element: its visible text, component name, "x,y" in image pixels, or an E number if the task lists them. Omit for the whole page.'),
        title: z.string().trim().min(1).max(60).describe('The problem in a few words.'),
        why: z.string().trim().min(1).max(200).describe('Why it gets in the way, one short sentence.'),
        fix: z.string().trim().min(1).max(200).describe('The concrete change to make, one short sentence.')
      })
    )
    .min(1)
    .max(5)
})

const drawOps = [...addOps, ...addImageOps, derivationOp, plotOp, gradeOp, ...modifyOps, traceOp, reviewOp] as const
const drawOpSchema = z.discriminatedUnion('op', drawOps)
type DrawOpInput = z.infer<typeof drawOpSchema>

// canvas_propose 收的操作和 canvas_draw 完全一样。整份参数说明有二十多 KB，每次请求都会带上，
// 所以这里只列操作名，字段以 canvas_draw 的为准，收到后再按同一套规则校验。
const opNames = drawOps.map((op) => op.shape.op.value) as [DrawOpInput['op'], ...DrawOpInput['op'][]]
const proposedOpSchema = z.looseObject({ op: z.enum(opNames) })

/** "add_text {text*, near, x, y, frame}"，* 为必填：校验没过时告诉代理这个操作要哪些字段 */
function opSignature(name: DrawOpInput['op']): string {
  const op = drawOps.find((candidate) => candidate.shape.op.value === name)!
  const fields = Object.entries(op.shape as Record<string, z.ZodType>)
    .filter(([key]) => key !== 'op')
    .map(([key, field]) => (field.safeParse(undefined).success ? key : `${key}*`))
  return `${name} {${fields.join(', ')}}`
}

function parseProposedOps(ops: readonly z.infer<typeof proposedOpSchema>[]): { ops: DrawOpInput[] } | { error: string } {
  const parsed = z.array(drawOpSchema).safeParse(ops)
  if (parsed.success) return { ops: parsed.data }
  const issues = parsed.error.issues.slice(0, 5)
  const lines = issues.map((issue) => `${z.core.toDotPath(['ops', ...issue.path])}: ${issue.message}`)
  const names = [...new Set(issues.map((issue) => ops[Number(issue.path[0])]?.op).filter((name) => name !== undefined))]
  return {
    error: `${lines.join('; ')}. Expected fields (* required): ${names.map(opSignature).join('; ')}. The canvas_draw schema describes each field.`
  }
}

const MAX_IMAGE_FILE_BYTES = 3 * 1024 * 1024

// add_image 的 path 在桥接这边读成 base64 再发给画布：画布服务不按 agent 给的路径读文件
function loadImagePaths(ops: readonly DrawOpInput[]): { ops: DrawOpInput[] } | { error: string } {
  const out: DrawOpInput[] = []
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (op.op !== 'add_image' || op.path === undefined) {
      out.push(op)
      continue
    }
    const full = resolve(op.path)
    let size: number
    try {
      const st = statSync(full)
      if (!st.isFile()) return { error: `ops[${i}]: "${op.path}" is not a file.` }
      size = st.size
    } catch {
      return { error: `ops[${i}]: cannot read "${op.path}" (resolved to ${full}).` }
    }
    if (size > MAX_IMAGE_FILE_BYTES) return { error: `ops[${i}]: "${op.path}" is larger than 3 MB.` }
    let data: string
    try {
      data = readFileSync(full).toString('base64')
    } catch (err) {
      return { error: `ops[${i}]: cannot read "${op.path}": ${err instanceof Error ? err.message : String(err)}` }
    }
    const { path: _path, ...rest } = op
    out.push({ ...rest, data })
  }
  return { ops: out }
}

const directionSchema = z
  .enum(['right', 'down'])
  .optional()
  .describe(
    'Which way the new nodes flow: "right" (default, left to right) or "down" (top to bottom). ' +
      'Inside a problem frame, new nodes without coordinates stack top to bottom unless you pass direction; ' +
      'pass "right" to lay a small flow chart across the frame. Nodes joined by add_edge get room for a visible arrow.'
  )
const baseVersionSchema = z
  .number()
  .int()
  .optional()
  .describe('The canvas version shown by the read (or draw result) where you saw the element ids (N1, T1, S1, I1, F1) you are using. Required when ops refer to existing elements; otherwise optional.')

// 画图没成功时（版本冲突、指令有问题）给 agent 的说明，canvas_draw 和 canvas_propose 共用
function drawFailure(res: Record<string, unknown>, baseVersion: number | undefined): { content: Content[]; isError: true } | null {
  if (res.status === 'conflict') {
    return {
      content: boardContent(
        res,
        `Nothing was drawn (conflict): ${res.error} ` +
          `You sent base_version ${baseVersion ?? '(none)'}; the canvas is now at version ${res.version}. ` +
          `Here is the current canvas. Rebuild your ops from it and call the tool again with base_version ${res.version}.`
      ),
      isError: true
    }
  }
  if (res.status === 'invalid') {
    return { content: boardContent(res, `Nothing was drawn: ${res.error}\nThe current canvas:`), isError: true }
  }
  return null
}

const namedIds = (value: unknown): string =>
  Object.entries((value ?? {}) as Record<string, string>)
    .map(([key, id]) => `${key} = ${id}`)
    .join(', ')

const newImageIds = (res: Record<string, unknown>): string =>
  (Array.isArray(res.new_images) ? (res.new_images as { key?: string; id?: string | null; bbox?: { x: number; y: number; w: number; h: number } }[]) : [])
    .map((m) => {
      const at = m.bbox ? ` @(${Math.round(m.bbox.x)},${Math.round(m.bbox.y)} ${Math.round(m.bbox.w)}×${Math.round(m.bbox.h)})` : ''
      return `${m.key ? `${m.key} = ` : ''}${m.id ?? '?'}${at}`
    })
    .join(', ')

type MoveSummaryItem = {
  id: string
  now_id?: string | null
  bbox?: { x: number; y: number; w: number; h: number }
  adjusted?: boolean
  overlaps?: string[]
}

const formatMoveList = (list: readonly MoveSummaryItem[], includeRename: boolean): string => {
  if (!list.length) return ''
  return list
    .map((m) => {
      const pair = includeRename && m.now_id && m.now_id !== m.id ? `${m.id} → ${m.now_id}` : m.id
      const at = m.bbox ? ` @(${Math.round(m.bbox.x)},${Math.round(m.bbox.y)} ${Math.round(m.bbox.w)}×${Math.round(m.bbox.h)})` : ''
      const notes = [
        m.adjusted ? 'adjusted around obstacles' : '',
        m.overlaps?.length ? `overlaps ${m.overlaps.join(', ')}` : ''
      ].filter(Boolean)
      return notes.length ? `${pair}${at} (${notes.join('; ')})` : `${pair}${at}`
    })
    .join(', ')
}

const formatMoved = (res: Record<string, unknown>): string =>
  formatMoveList(Array.isArray(res.moved) ? (res.moved as MoveSummaryItem[]) : [], true)

const formatProposedMoves = (res: Record<string, unknown>): string =>
  formatMoveList(Array.isArray(res.proposed_moves) ? (res.proposed_moves as MoveSummaryItem[]) : [], false)

function validateDrawOps(ops: readonly z.infer<typeof drawOpSchema>[]): string | null {
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (op.op === 'add_frame') {
      if ((op.x === undefined) !== (op.y === undefined)) return `ops[${i}]: add_frame requires both "x" and "y" when specifying coordinates.`
      if (op.x !== undefined && (op.after !== undefined || op.side !== undefined)) return `ops[${i}]: add_frame takes either x and y or after/side.`
      continue
    }
    if (op.op === 'add_image' || op.op === 'add_math') {
      if (op.op === 'add_image' && [op.path, op.svg, op.data].filter((v) => v !== undefined).length !== 1) {
        return `ops[${i}]: add_image needs exactly one of "path", "svg" or "data".`
      }
      if ((op.x === undefined) !== (op.y === undefined)) return `ops[${i}]: ${op.op} requires both "x" and "y" when specifying coordinates.`
      if (op.near !== undefined && op.x !== undefined) return `ops[${i}]: ${op.op} takes either x and y, or near, not both.`
      if (op.near === undefined && (op.side !== undefined || op.gap !== undefined)) return `ops[${i}]: "side" and "gap" can only be used together with "near".`
      continue
    }
    if (op.op === 'add_text') {
      if (!op.text.trim()) {
        return `ops[${i}]: add_text needs non-empty "text".`
      }
      if ((op.x === undefined) !== (op.y === undefined)) {
        return `ops[${i}]: add_text requires both "x" and "y" when specifying coordinates.`
      }
      continue
    }
    if (op.op !== 'move') continue
    const hasXY = op.x !== undefined || op.y !== undefined
    const hasDelta = op.dx !== undefined || op.dy !== undefined
    const hasNear = op.near !== undefined
    const modes = Number(hasXY) + Number(hasDelta) + Number(hasNear)
    if (modes !== 1) {
      return `ops[${i}]: move requires exactly one positioning mode: (x and y), (dx and/or dy), or (near with optional side/gap).`
    }
    if (hasXY && (op.x === undefined || op.y === undefined)) {
      return `ops[${i}]: move with top-left coordinates requires both "x" and "y".`
    }
    if (!hasNear && (op.side !== undefined || op.gap !== undefined)) {
      return `ops[${i}]: "side" and "gap" can only be used together with "near".`
    }
  }
  return null
}

server.registerTool(
  'canvas_propose',
  {
    title: 'Draw your understanding and ask the user to confirm',
    description:
      'Draw your understanding, plan or suggested edits as a proposal and ask the user to confirm it. ' +
      'Use this instead of canvas_draw when you are not sure you understood the user, or before changing, moving or deleting their elements. ' +
      'New elements look translucent and dashed, edits show as dashed markers, and the user can adjust or decline each move. ' +
      'ops take exactly the same shapes as in canvas_draw: read the canvas_draw schema before you fill them. ' +
      'Returns a request_id immediately; then call canvas_wait with that request_id to get the answer (it survives a restart of the canvas app). ' +
      'If accepted, the changes become part of the canvas and you are told what the user adjusted or declined. If rejected, the proposal is removed.',
    inputSchema: {
      board: boardSchema,
      as: asSchema,
      ops: z.array(proposedOpSchema).min(1).describe('The proposal as one batch. Each op has the fields canvas_draw defines for it, e.g. {"op":"add_math","latex":"x^2","near":"N1"}.'),
      question: z.string().min(1).describe('What you want the user to confirm, in the user\'s language, e.g. "Is this the flow you meant?". Shown on the canvas.'),
      direction: directionSchema,
      base_version: baseVersionSchema
    }
  },
  ({ board, as, ops, question, direction, base_version }, extra) => guarded(async () => {
    const checked = parseProposedOps(ops)
    if ('error' in checked) return { content: text(`Nothing was drawn: ${checked.error}`).content, isError: true }
    const expanded = expandDerivations(checked.ops)
    if ('error' in expanded) return { content: text(`Nothing was drawn: ${expanded.error}`).content, isError: true }
    const invalidOp = validateDrawOps(expanded.ops)
    if (invalidOp) return { content: text(`Nothing was drawn: ${invalidOp}`).content, isError: true }
    const loaded = loadImagePaths(expanded.ops)
    if ('error' in loaded) return { content: text(`Nothing was drawn: ${loaded.error}`).content, isError: true }
    const res = await daemon('/propose', { board, as: rememberSeat(as), ops: loaded.ops, question, direction, base_version }, 60_000, extra.signal)
    const failure = drawFailure(res, base_version)
    if (failure) return failure
    if (res.status !== 'proposed') return text(JSON.stringify(res))
    const ids = namedIds(res.node_ids)
    const frames = namedIds(res.frame_ids)
    const images = newImageIds(res)
    const proposedMoves = formatProposedMoves(res)
    const changed = (res.changed ?? {}) as { proposed?: number }
    const markerNote = changed.proposed ? ` (${changed.proposed} edit marker(s))` : ''
    return {
      content: boardContent(
        res,
        `Proposal ${res.request_id} is shown on the canvas${markerNote} and the user is being asked: "${question}". ` +
          `Now call canvas_wait with request_id "${res.request_id}" to get their answer.` +
          (ids ? ` Your proposed nodes: ${ids}.` : '') +
          (frames ? ` Your proposed frames: ${frames}.` : '') +
          (images ? ` Your proposed images: ${images}.` : '') +
          (proposedMoves ? ` Planned moves: ${proposedMoves}.` : '') +
          formatDerivationWarnings(expanded.warnings, res.new_images, true) +
          (expanded.notes.length ? ` ${expanded.notes.join(' ')}` : '')
      )
    }
  })
)

server.registerTool(
  'canvas_draw',
  {
    title: 'Draw on the canvas',
    description:
      'Draw, move, edit, restyle, or delete elements on the Flying draws canvas immediately. Returns the updated canvas description. ' +
      'New nodes are laid out automatically below existing content unless x/y are given. ' +
      problemCardGuidance +
      'You can change any settled element, including those drawn by the user or other agents, but not unanswered proposals. ' +
      'To refer to elements already on the canvas (N1, T1, S1, I1, F1), pass the version from the read where you saw them as base_version; ' +
      'it still works if only unrelated parts of the canvas changed since. ' +
      'Short ids follow reading order and may renumber after moving: check the returned mapping. ' +
      'Math: add_math for a single formula, add_derivation for a derivation or calculation with several steps. Never skip steps, and never write fractions as a/b in plain text. ' +
      'Graph of a function (monotonicity, extrema, limits, area): add_plot. A picture or chart you made yourself: add_image. ' +
      'A diagram image on the canvas into editable shapes: trace_image. ' +
      'Design opinions on a page screenshot, for the user to tick: review_page. ' +
      'Only these tools change the canvas: do not edit board files or paste into the app window.',
    inputSchema: {
      board: boardSchema,
      as: asSchema,
      ops: z.array(drawOpSchema).min(1).describe('What to add, move, change, restyle, or delete, applied together as one batch: either all of it happens or none.'),
      direction: directionSchema,
      base_version: baseVersionSchema
    }
  },
  ({ board, as, ops, base_version, direction }, extra) => guarded(async () => {
    const expanded = expandDerivations(ops)
    if ('error' in expanded) return { content: text(`Nothing was drawn: ${expanded.error}`).content, isError: true }
    const invalidOp = validateDrawOps(expanded.ops)
    if (invalidOp) return { content: text(`Nothing was drawn: ${invalidOp}`).content, isError: true }
    const loaded = loadImagePaths(expanded.ops)
    if ('error' in loaded) return { content: text(`Nothing was drawn: ${loaded.error}`).content, isError: true }
    const res = await daemon('/draw', { board, as: rememberSeat(as), ops: loaded.ops, base_version, direction }, 60_000, extra.signal)
    const failure = drawFailure(res, base_version)
    if (failure) return failure
    if (res.status !== 'drawn') return text(JSON.stringify(res))
    const added = res.added as { nodes: number; edges: number; texts: number; lines?: number; images?: number; frames?: number }
    const changed = (res.changed ?? { updated: 0, styled: 0, moved: 0, deleted: 0 }) as {
      updated: number
      frames_renamed?: number
      styled?: number
      moved?: number
      deleted: number
      frame_children_deleted?: number
      opinions?: number
    }
    const changeParts = [
      changed.updated ? `${changed.updated} text(s) updated` : '',
      changed.frames_renamed ? `${changed.frames_renamed} frame(s) renamed` : '',
      changed.opinions ? `${changed.opinions} opinion(s) pinned for the user to tick` : '',
      changed.styled ? `${changed.styled} styled` : '',
      changed.moved ? `${changed.moved} moved` : '',
      changed.deleted ? `${changed.deleted} deleted${changed.frame_children_deleted ? ` (including ${changed.frame_children_deleted} frame child element(s))` : ''}` : ''
    ].filter(Boolean)
    const ids = namedIds(res.node_ids)
    const frames = namedIds(res.frame_ids)
    const images = newImageIds(res)
    const movedSummary = formatMoved(res)
    const header =
      `Drawn: ${added.nodes} node(s), ${added.edges} arrow(s), ${added.texts} text(s)${added.lines ? `, ${added.lines} line(s)` : ''}${added.images ? `, ${added.images} image(s)` : ''}${added.frames ? `, ${added.frames} frame(s)` : ''}.` +
      (changeParts.length ? ` Changed: ${changeParts.join(', ')}.` : '') +
      ` The canvas is now at version ${res.version}.` +
      (res.in_background ? ' The user is looking at another board, so their screen did not change. Call canvas_open only if they want to see this one.' : '') +
      (ids ? ` Your new nodes: ${ids}.` : '') +
      (frames ? ` Your new frames: ${frames}.` : '') +
      (images ? ` Your new images: ${images}.` : '') +
      (movedSummary ? ` Moved ids: ${movedSummary}.` : '') +
      formatDerivationWarnings(expanded.warnings, res.new_images, false) +
      (expanded.notes.length ? ` ${expanded.notes.join(' ')}` : '')
    return { content: boardContent(res, header) }
  })
)

// flying-draws call：给没有挂上 MCP、只有终端的 agent 用。在进程内把同一套工具接到一个客户端上，
// 调一个工具、打印结果后退出；参数校验和工具实现都和 MCP 模式是同一份。
async function runCall(args: readonly string[]): Promise<number> {
  const fail = (message: string): number => {
    process.stderr.write(`${message}\n`)
    return 1
  }
  let agentName = 'cli'
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--list') {
      process.stdout.write(`${MCP_TOOL_NAMES.join('\n')}\n`)
      return 0
    }
    if (arg === '--as' || arg === '--agent') {
      const value = args[++i]?.trim()
      if (!value) return fail(`${arg} needs a value`)
      if (arg === '--as') sessionSeat = value
      else agentName = value
      continue
    }
    positional.push(arg)
  }
  const [tool, raw, extraArg] = positional
  if (!tool) return fail('Usage: flying-draws call <tool> [json|@file|-] [--as <seat>] [--agent <name>]')
  if (extraArg !== undefined) return fail(`Unexpected argument "${extraArg}". Pass all tool arguments as one JSON object.`)
  if (!(MCP_TOOL_NAMES as readonly string[]).includes(tool)) return fail(`Unknown tool "${tool}". Available: ${MCP_TOOL_NAMES.join(', ')}`)
  let input: Record<string, unknown> = {}
  if (raw !== undefined) {
    let source: string
    try {
      source = raw === '-' ? readFileSync(0, 'utf8') : raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw
    } catch (err) {
      return fail(`Cannot read arguments: ${err instanceof Error ? err.message : String(err)}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(source.replace(/^﻿/, ''))
    } catch (err) {
      return fail(`Arguments are not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('Arguments must be a JSON object')
    input = parsed as Record<string, unknown>
  }
  // 设了 FLYINGDRAWS_HOME 会连（或拉起）另一个画布实例，提前说一声，免得在空画板上白等
  if (OVERRIDE_HOME) process.stderr.write(`Note: FLYINGDRAWS_HOME is set, using the canvas at ${HOME_DIR}\n`)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: agentName, version: PKG_VERSION })
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const result = await client.callTool({ name: tool, arguments: input }, undefined, { timeout: 120_000 })
    let images = 0
    for (const item of (result.content ?? []) as Content[]) {
      if (item.type === 'text') process.stdout.write(`${item.text}\n`)
      else if (item.type === 'image') {
        const file = join(tmpdir(), `flying-draws-${Date.now()}-${++images}.png`)
        writeFileSync(file, Buffer.from(item.data, 'base64'))
        process.stdout.write(`[image saved] ${file}\n`)
      }
    }
    return result.isError ? 1 : 0
  } catch (err) {
    return fail(`Flying draws error: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    await client.close().catch(() => undefined)
  }
}

async function main(): Promise<void> {
  let left = false
  const leaveOnce = () => {
    if (left) return
    left = true
    void announceSeat(true)
  }
  server.server.oninitialized = () => {
    void announceSeat()
  }
  setInterval(() => {
    if (!left) void announceSeat()
  }, 30_000).unref()
  process.stdin.once('end', leaveOnce)
  process.stdin.once('close', leaveOnce)
  const onSignal = () => {
    leaveOnce()
    setTimeout(() => process.exit(0), 150).unref()
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  await server.connect(new StdioServerTransport())
  log('ready')
}

const cliArgs = process.argv.slice(2)
if (isCliMode(cliArgs)) {
  runCli(cliArgs).catch((err) => {
    process.stderr.write(`flying-draws CLI error: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
} else {
  main().catch((err) => {
    log('fatal', err)
    process.exit(1)
  })
}
