import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer as createTcpServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const DEFAULT_USER_HOME = resolve(homedir(), '.flyingdraws')

export const delay = ms => new Promise(r => setTimeout(r, ms))

function stripWin32ExtendedPrefix(p) {
  if (process.platform !== 'win32') return p
  if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8)
  if (p.startsWith('\\\\?\\')) return p.slice(4)
  return p
}

function normPathForCompare(p) {
  const abs = resolve(stripWin32ExtendedPrefix(p.trim()))
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/**
 * Refuses execution if `dir` resolves to `~/.flyingdraws` (or sits inside it).
 */
export function assertNotUserHome(dir) {
  if (!dir || typeof dir !== 'string' || !dir.trim()) throw new Error('FLYINGDRAWS_HOME 不能为空')
  const clean = stripWin32ExtendedPrefix(dir.trim())
  const target = normPathForCompare(clean)
  const user = normPathForCompare(DEFAULT_USER_HOME)
  const sep = process.platform === 'win32' ? '\\' : '/'
  if (target === user || target.startsWith(user + sep)) {
    throw new Error(`拒绝使用用户主画板目录：${resolve(clean)}`)
  }
  return resolve(clean)
}

/**
 * Records `~/.flyingdraws` existence and top-level mtimeMs using statSync only
 * (never reading or modifying any board files).
 */
export function snapshotUserHome() {
  const existed = existsSync(DEFAULT_USER_HOME)
  if (!existed) return { path: DEFAULT_USER_HOME, existed: false, mtimeMs: null }
  const st = statSync(DEFAULT_USER_HOME)
  return { path: DEFAULT_USER_HOME, existed: true, mtimeMs: st.mtimeMs }
}

/**
 * Asserts `~/.flyingdraws` existence and mtimeMs match the pre-test snapshot.
 */
export function verifyUserHomeUntouched(before) {
  const after = snapshotUserHome()
  assert.equal(after.existed, before.existed, `~/.flyingdraws 存在状态发生变化（${before.existed} -> ${after.existed}）`)
  if (before.existed) {
    assert.equal(after.mtimeMs, before.mtimeMs, `~/.flyingdraws mtimeMs 发生变化（${before.mtimeMs} -> ${after.mtimeMs}）`)
  }
}

/**
 * Resolves an isolated FLYINGDRAWS_HOME directory.
 * Honors `process.env[envVar]` if set (never creating `out/e2e-home`),
 * otherwise creates a unique temp directory under `baseDir` (default `tmpdir()`).
 */
export function createIsolatedHome({ prefix = 'flyingdraws-e2e', envVar = 'FLYINGDRAWS_HOME', baseDir } = {}) {
  const fromEnv = process.env[envVar]?.trim()
  const created = !fromEnv
  let home
  if (fromEnv) {
    home = assertNotUserHome(fromEnv)
    mkdirSync(home, { recursive: true })
  } else {
    const parent = baseDir ? assertNotUserHome(baseDir) : tmpdir()
    mkdirSync(parent, { recursive: true })
    home = assertNotUserHome(mkdtempSync(join(parent, `${prefix}-`)))
  }
  const cleanup = async () => {
    if (!created) return
    assertNotUserHome(home)
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  return { home, created, cleanup }
}

/**
 * Allocates an ephemeral TCP port on 127.0.0.1:0.
 */
export async function reserveFreePort() {
  const srv = createTcpServer()
  await new Promise((resolveListen, rejectListen) => {
    srv.once('error', rejectListen)
    srv.listen(0, '127.0.0.1', resolveListen)
  })
  const addr = srv.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  await new Promise(resolveClose => srv.close(resolveClose))
  if (!port) throw new Error('未能分配空闲端口')
  return port
}

/**
 * Returns `FLYINGDRAWS_DEBUG_PORT` if valid `1..65535`, or reserves a free port when unset / `'0'`.
 */
export async function resolveDebugPort(envVal = process.env.FLYINGDRAWS_DEBUG_PORT) {
  const raw = envVal === undefined || envVal === null ? '' : String(envVal).trim()
  if (!raw || raw === '0') return reserveFreePort()
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`无效的 FLYINGDRAWS_DEBUG_PORT: ${raw}`)
  }
  return n
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

export async function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    await new Promise(resolveKill => {
      execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => resolveKill())
    })
    return
  }
  try { process.kill(pid, 'SIGTERM') } catch {}
  const deadline = Date.now() + 2500
  while (Date.now() < deadline && isPidAlive(pid)) await delay(100)
  if (isPidAlive(pid)) {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

export async function waitForPidExit(pid, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true
    await delay(100)
  }
  return !isPidAlive(pid)
}

export async function waitForHealthDown(port, timeoutMs = 8000) {
  if (!port) return true
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (!res.ok) return true
    } catch {
      return true
    }
    await delay(100)
  }
  return false
}

export function readDaemonInfo(home) {
  const file = join(home, 'daemon.json')
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Stops a running Electron instance cleanly via CDP Browser.close, child exit race,
 * and `taskkill.exe /PID <pid> /T /F` fallback on Windows (or daemon.json pid if child wasn't spawned directly).
 */
export async function stopElectron({ child, home, page, ws, timeoutMs = 7000 } = {}) {
  const sock = page?.ws ?? ws
  if (sock && sock.readyState === WebSocket.OPEN) {
    try {
      sock.send(JSON.stringify({ id: 999999, method: 'Browser.close' }))
    } catch {}
  }
  if (child) {
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.race([
        new Promise(resolveClose => child.once('close', resolveClose)),
        delay(timeoutMs)
      ])
    }
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      await killProcessTree(child.pid)
    }
  } else if (home) {
    const info = readDaemonInfo(home)
    if (info?.pid) {
      await killProcessTree(info.pid)
      await waitForPidExit(info.pid, 5000)
      if (info.port) await waitForHealthDown(info.port, 5000)
    }
  }
  if (page) {
    try { page.close() } catch {}
  } else if (ws) {
    try { ws.close() } catch {}
  }
}

/**
 * Spawns Electron directly in isolated mode and waits for the CDP page endpoint.
 */
export async function launchElectron({
  root = ROOT,
  home,
  debugPort,
  hidden = true,
  inspectPort,
  extraEnv = {},
  packaged = process.env.FLYINGDRAWS_E2E_APP,
  timeoutMs = 25000
}) {
  const safeHome = assertNotUserHome(home)
  mkdirSync(safeHome, { recursive: true })
  const port = debugPort ?? await resolveDebugPort()
  const electron = packaged || join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!existsSync(electron)) throw new Error(`找不到 Electron 可执行文件：${electron}`)

  const env = {
    ...process.env,
    ...extraEnv,
    FLYINGDRAWS_HOME: safeHome,
    FLYINGDRAWS_DEBUG_PORT: String(port)
  }
  if (hidden) env.FLYINGDRAWS_TEST_HIDDEN = '1'
  else if (extraEnv.FLYINGDRAWS_TEST_HIDDEN === undefined) delete env.FLYINGDRAWS_TEST_HIDDEN
  delete env.ELECTRON_RUN_AS_NODE

  const args = []
  if (inspectPort) args.push(`--inspect=127.0.0.1:${inspectPort}`)
  if (!packaged) args.push(root)

  const child = spawn(electron, args, {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe']
  })

  let diagnostics = ''
  let launchError = null
  child.stderr.on('data', chunk => {
    diagnostics = (diagnostics + chunk.toString()).slice(-4000)
  })
  child.once('error', error => {
    launchError = error
  })

  const isDead = () => Boolean(launchError || child.exitCode !== null || child.signalCode !== null)
  const getDiagnostics = () => diagnostics

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (isDead()) {
      throw new Error(`应用启动失败：${launchError?.message || `exit=${child.exitCode} sig=${child.signalCode}`}\n${diagnostics}`)
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`)
      const targets = await res.json()
      const pageTarget = Array.isArray(targets)
        ? (targets.find(t => t.type === 'page' && String(t.url || '').startsWith('file:')) || targets.find(t => t.type === 'page'))
        : null
      if (pageTarget?.webSocketDebuggerUrl) {
        return {
          child,
          home: safeHome,
          debugPort: port,
          pageTarget,
          isDead,
          getDiagnostics,
          stop: (pageOrWs) => stopElectron({
            child,
            home: safeHome,
            page: pageOrWs?.ws ? pageOrWs : undefined,
            ws: pageOrWs?.ws ? undefined : pageOrWs
          })
        }
      }
    } catch {}
    await delay(150)
  }
  await stopElectron({ child, home: safeHome })
  throw new Error(`等待 Electron 调试端口超时（port=${port}）\n${diagnostics}`)
}

/**
 * Connects to an Electron page via CDP WebSocket with per-call timeouts,
 * WebSocket close/error rejection, and React-friendly DOM interaction helpers.
 */
export async function connectCdpPage(debugPort, {
  timeoutMs = 20000,
  connectTimeoutMs = 20000,
  isDead,
  getDiagnostics
} = {}) {
  let target = null
  const deadline = Date.now() + connectTimeoutMs
  while (Date.now() < deadline && !target) {
    if (isDead?.()) {
      throw new Error(`Electron 进程已退出：${getDiagnostics?.() || ''}`)
    }
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json`)
      const list = await res.json()
      if (Array.isArray(list)) {
        target = list.find(t => t.type === 'page' && String(t.url || '').startsWith('file:')) || list.find(t => t.type === 'page') || null
      }
    } catch {}
    if (!target) await delay(200)
  }
  if (!target?.webSocketDebuggerUrl) {
    throw new Error(`找不到画布调试页面（port=${debugPort}）`)
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolveOpen, rejectOpen) => {
    const timer = setTimeout(() => rejectOpen(new Error(`CDP WebSocket 连接超时（port=${debugPort}）`)), connectTimeoutMs)
    const onOpen = () => { clearTimeout(timer); cleanup(); resolveOpen() }
    const onErr = err => { clearTimeout(timer); cleanup(); rejectOpen(err instanceof Error ? err : new Error(String(err?.message || 'CDP WebSocket 错误'))) }
    const onClose = () => { clearTimeout(timer); cleanup(); rejectOpen(new Error('CDP WebSocket 在连接建立前已关闭')) }
    const cleanup = () => {
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('error', onErr)
      ws.removeEventListener('close', onClose)
    }
    ws.addEventListener('open', onOpen)
    ws.addEventListener('error', onErr)
    ws.addEventListener('close', onClose)
  })

  let serial = 0
  const pending = new Map()
  let closed = false

  const rejectAll = reason => {
    for (const [id, item] of pending.entries()) {
      clearTimeout(item.timer)
      pending.delete(id)
      item.reject(reason)
    }
  }

  ws.addEventListener('message', event => {
    let msg
    try { msg = JSON.parse(event.data) } catch { return }
    if (msg.id && pending.has(msg.id)) {
      const item = pending.get(msg.id)
      clearTimeout(item.timer)
      pending.delete(msg.id)
      if (msg.error) item.reject(new Error(`CDP 错误 ${msg.error.code ?? ''}: ${msg.error.message || JSON.stringify(msg.error)}`))
      else item.resolve(msg)
    }
  })

  ws.addEventListener('error', () => {
    closed = true
    rejectAll(new Error('CDP WebSocket 发生错误'))
  })

  ws.addEventListener('close', () => {
    closed = true
    rejectAll(new Error('CDP WebSocket 已关闭'))
  })

  const cdp = (method, params = {}, callTimeout = timeoutMs) => {
    if (closed || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP 连接不可用，无法调用 ${method}`))
    }
    return new Promise((resolveCall, rejectCall) => {
      const id = ++serial
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectCall(new Error(`CDP 超时（${callTimeout}ms）：${method}`))
      }, callTimeout)
      pending.set(id, { resolve: resolveCall, reject: rejectCall, timer })
      try {
        ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        pending.delete(id)
        rejectCall(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  const js = async (expression, callTimeout = timeoutMs) => {
    const reply = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, callTimeout)
    if (reply.result?.exceptionDetails) {
      const ex = reply.result.exceptionDetails
      throw new Error(ex.exception?.description || ex.text || 'CDP Runtime.evaluate exception')
    }
    return reply.result?.result?.value
  }

  const until = async (check, label = '条件', waitTimeout = 15000, interval = 100) => {
    const end = Date.now() + waitTimeout
    while (Date.now() < end) {
      if (isDead?.()) {
        throw new Error(`等待「${label}」时 Electron 已退出：${getDiagnostics?.() || ''}`)
      }
      const value = await check()
      if (value) return value
      await delay(interval)
    }
    throw new Error(`等待超时：${label}`)
  }

  const click = async (label, { exact = false, timeout = 10000 } = {}) => {
    const expr = exact
      ? `[...document.querySelectorAll('button')].find(b => !b.disabled && b.textContent.trim() === ${JSON.stringify(label)})`
      : `[...document.querySelectorAll('button')].find(b => !b.disabled && b.textContent.trim().startsWith(${JSON.stringify(label)}))`
    await until(() => js(`Boolean(${expr})`), `按钮「${label}」`, timeout)
    await js(`(${expr}).click()`)
    return true
  }

  const clickSelector = async (selector, timeout = 10000) => {
    await until(() => js(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), `元素 ${selector}`, timeout)
    await js(`document.querySelector(${JSON.stringify(selector)}).click()`)
    return true
  }

  const fillInput = async (selector, value) => {
    const ok = await js(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return false
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(String(value))})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new Error(`找不到输入框：${selector}`)
  }

  const fillLabel = async (labelPrefix, value, containerSelector = '.fd-agent-settings') => {
    const ok = await js(`(() => {
      const l = [...document.querySelectorAll(${JSON.stringify(`${containerSelector} label`)})].find(x => x.textContent.trim().startsWith(${JSON.stringify(labelPrefix)}))
      const el = l?.querySelector('input, textarea')
      if (!el) return false
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(String(value))})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new Error(`找不到表单字段：${labelPrefix}`)
  }

  const selectValue = async (selector, value) => {
    const ok = await js(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return false
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(String(value))})
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new Error(`找不到下拉框：${selector}`)
  }

  const typeInto = async (selector, text) => {
    await until(() => js(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), `输入框 ${selector}`)
    await js(`document.querySelector(${JSON.stringify(selector)}).focus()`)
    await cdp('Input.insertText', { text })
  }

  const isTransientNavError = err => {
    const msg = String(err?.message || err)
    return (
      msg.includes('-32000') ||
      msg.includes('Execution context was destroyed') ||
      msg.includes('Cannot find context') ||
      msg.includes('Inspected target navigated or closed')
    )
  }

  const reloadAndWait = async ({
    readyExpr = 'Boolean(window.__flyingdrawsApi) && Boolean(document.documentElement?.dataset)',
    label = '页面重载就绪',
    waitTimeout = 20000
  } = {}) => {
    const token = `__fd_reload_${++serial}_${Date.now()}`
    await js(`window.__fdReloadSentinel = ${JSON.stringify(token)}`)
    await cdp('Page.reload', {})
    return until(async () => {
      try {
        return await js(
          `window.__fdReloadSentinel !== ${JSON.stringify(token)} && document?.readyState === 'complete' && Boolean(document.documentElement) && (${readyExpr})`
        )
      } catch (err) {
        if (isTransientNavError(err)) return false
        throw err
      }
    }, label, waitTimeout)
  }

  const screenshot = async file => {
    const res = await cdp('Page.captureScreenshot', { format: 'png' })
    const buf = Buffer.from(res.result.data, 'base64')
    if (file) {
      mkdirSync(dirname(file), { recursive: true })
      const { writeFileSync } = await import('node:fs')
      writeFileSync(file, buf)
    }
    return buf
  }

  const close = () => {
    closed = true
    rejectAll(new Error('CDP 连接已主动关闭'))
    try { ws.close() } catch {}
  }

  return {
    ws,
    cdp,
    js,
    until,
    click,
    clickSelector,
    fillInput,
    fillLabel,
    selectValue,
    typeInto,
    reloadAndWait,
    screenshot,
    close
  }
}

/**
 * Connects an MCP stdio client to `out/bridge/index.js` under an isolated FLYINGDRAWS_HOME.
 */
export async function createMcpClient({
  root = ROOT,
  home,
  debugPort,
  name = 'flying-draws-e2e',
  version = '0.0.1',
  extraEnv = {},
  stderr = 'pipe'
}) {
  const safeHome = assertNotUserHome(home)
  mkdirSync(safeHome, { recursive: true })
  const packaged = process.env.FLYINGDRAWS_E2E_APP
  const bridgeRoot = packaged ? join(dirname(packaged), 'resources', 'app') : root
  const sdk = p => pathToFileURL(join(root, 'node_modules/@modelcontextprotocol/sdk/dist/esm', p)).href
  const { Client } = await import(sdk('client/index.js'))
  const { StdioClientTransport } = await import(sdk('client/stdio.js'))

  const env = {
    ...process.env,
    ...extraEnv,
    FLYINGDRAWS_HOME: safeHome
  }
  if (debugPort !== undefined && debugPort !== null) {
    env.FLYINGDRAWS_DEBUG_PORT = String(debugPort)
  }
  delete env.ELECTRON_RUN_AS_NODE

  const client = new Client({ name, version })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(bridgeRoot, 'out/bridge/index.js')],
    env,
    stderr
  })
  await client.connect(transport)

  const call = (toolName, args = {}, timeout = 120000) =>
    client.callTool({ name: toolName, arguments: args }, undefined, { timeout })

  const textOf = res =>
    (res?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n')

  const close = () => client.close().catch(() => undefined)

  return { client, transport, call, textOf, close }
}
