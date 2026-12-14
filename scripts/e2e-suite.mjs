// 4-Tier Opaque-Box E2E Suite for Flying draws (80 cases across F1-F6).
// Usage: node scripts/e2e-suite.mjs [--tier <1|2|3|4|all>] [--filter <substr>] [--json]
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import {
  ROOT,
  assertNotUserHome,
  connectCdpPage,
  createMcpClient,
  delay,
  killProcessTree,
  launchElectron,
  readDaemonInfo,
  resolveDebugPort,
  snapshotUserHome,
  stopElectron,
  verifyUserHomeUntouched,
  waitForHealthDown,
  waitForPidExit
} from './lib/e2e-harness.mjs'
import { runAcpE2e } from './e2e-acp.mjs'
import { createMockAcpShims, SAMPLE_PNG_BASE64 } from './lib/mock-acp-cli.mjs'
import { preparePlaceImage, spent } from './validate-real.mjs'

// -------------------- CLI Parsing --------------------
function parseCli(argv) {
  let tier = 'all'
  let filter = ''
  let json = false
  let includeAcp = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--tier' && argv[i + 1]) {
      tier = argv[++i].toLowerCase()
    } else if (a.startsWith('--tier=')) {
      tier = a.slice(7).toLowerCase()
    } else if (a === '--filter' && argv[i + 1]) {
      filter = argv[++i]
    } else if (a.startsWith('--filter=')) {
      filter = a.slice(9)
    } else if (a === '--json') {
      json = true
    } else if (a === '--acp') {
      includeAcp = true
    } else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/e2e-suite.mjs [--tier <1|2|3|4|all>] [--filter <substr>] [--acp] [--json]')
      process.exit(0)
    }
  }
  if (!['1', '2', '3', '4', 'all'].includes(tier)) {
    throw new Error(`Invalid --tier "${tier}". Expected 1|2|3|4|all`)
  }
  return { tier, filter, json, includeAcp }
}

const CLI = parseCli(process.argv.slice(2))
const logLine = msg => {
  if (CLI.json) console.error(msg)
  else console.log(msg)
}

// -------------------- Helpers --------------------
function runCli(args, extraEnv = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const env = { ...process.env, ...extraEnv }
    delete env.ELECTRON_RUN_AS_NODE
    execFile(process.execPath, args, { cwd: ROOT, env, windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
      resolveRun({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

function rawHttp({ port, method = 'POST', path = '/list', headers = {}, body = '' }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolveReq({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', rejectReq)
    if (body) req.write(body)
    req.end()
  })
}

function startMockFuxiServer() {
  let stage = 'draw'
  let calls = 0
  const requests = []
  let hangResponses = []

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') { res.writeHead(404).end(); return }
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const images = (body.messages || [])
        .flatMap(m => (Array.isArray(m.content) ? m.content : []))
        .filter(b => b.type === 'image_url').length
      requests.push({ stage, images, text: JSON.stringify(body) })
      calls++
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const send = (delta, finish_reason = null) =>
        res.write(`data: ${JSON.stringify({ id: 'fd-suite', choices: [{ index: 0, delta, finish_reason }] })}\n\n`)

      if (stage === 'hang') {
        res.write(': waiting\n\n')
        hangResponses.push(res)
        return
      }
      if (stage === 'partial_hang') {
        send({ content: '半截草稿内容保留测试' })
        hangResponses.push(res)
        return
      }
      if (['draw', 'read', 'execute'].includes(stage) && calls === 1) {
        const remote = stage === 'read' ? 'canvas_read' : 'canvas_draw'
        const tool = body.tools?.find(t => t.function.description?.includes(`/${remote}:`))
        if (!tool) throw new Error(`Missing tool ${remote}`)
        const args = remote === 'canvas_read'
          ? { board: 'default', as: 'Fuxi', image: 'always' }
          : { board: 'default', as: 'Fuxi', ops: [{ op: 'add_node', id: 'fuxi_res', label: stage === 'execute' ? '确认执行已通' : '内核接入已通' }] }
        send({ tool_calls: [{ index: 0, id: `call-${stage}-${Date.now()}`, type: 'function', function: { name: tool.function.name, arguments: JSON.stringify(args) } }] })
        send({}, 'tool_calls')
      } else {
        const text = stage === 'plan'
          ? '计划：读取画布结构；新增确认节点；等待执行。'
          : '## Fuxi 完成\n\n已按要求处理画布。'
        send({ content: text })
        send({}, 'stop')
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    } catch (err) {
      res.end(`data: ${JSON.stringify({ error: { message: String(err.message) } })}\n\n`)
    }
  })

  return {
    async start() {
      await new Promise(r => server.listen(0, '127.0.0.1', r))
      return server.address().port
    },
    setStage(next) {
      stage = next
      calls = 0
    },
    requests,
    async close() {
      for (const r of hangResponses) { try { r.end() } catch {} }
      hangResponses = []
      server.closeAllConnections?.()
      await new Promise(r => server.close(r))
    }
  }
}

async function openMoreMenu(page) {
  await page.until(async () => {
    if (await page.js(`Boolean(document.querySelector('.fd-menu'))`)) return true
    await page.js(`document.querySelector('.fd-more')?.click()`)
    await delay(100)
    return Boolean(await page.js(`Boolean(document.querySelector('.fd-menu'))`))
  }, '更多菜单')
}

async function createBoardViaUi(page, name) {
  await page.clickSelector('.fd-new-board')
  await page.until(() => page.js(`Boolean(document.querySelector('.fd-modal input'))`), '新建画板弹窗')
  await page.fillInput('.fd-modal input', name)
  await page.click('创建', { exact: true })
  await page.until(async () => (await page.js(`document.querySelector('.fd-board-select')?.value`)) === name, `切换到画板 ${name}`)
}

function startWait(mcp, args) {
  const p = mcp.call('canvas_wait', args)
  p.catch(() => {})
  return p
}

// -------------------- Runner Registry --------------------
const suiteBaseEnv = process.env.FLYINGDRAWS_HOME?.trim()
const suiteBaseCreated = !suiteBaseEnv
const suiteRoot = suiteBaseEnv ? assertNotUserHome(suiteBaseEnv) : assertNotUserHome(mkdtempSync(join(tmpdir(), 'fd-e2e-suite-')))
mkdirSync(suiteRoot, { recursive: true })
const createdSubDirs = []
function makeSubHome(tag) {
  const dir = assertNotUserHome(mkdtempSync(join(suiteRoot, `${tag}-`)))
  createdSubDirs.push(dir)
  return dir
}

const allCases = []
function defCase(id, tier, feature, title, bugTag, fn) {
  allCases.push({ id, tier, feature, title, bugTag, fn })
}

// Shared resources per session group (lazily initialized if any case in group is selected)
const resources = new Map()
function getGroupSession(key, factory) {
  if (!resources.has(key)) resources.set(key, factory())
  return resources.get(key)
}

async function getCoreSession() {
  return getGroupSession('core', async () => {
    const home = makeSubHome('core')
    const port = await resolveDebugPort('0')
    const electron = await launchElectron({ home, debugPort: port, hidden: true })
    const page = await connectCdpPage(port, { isDead: electron.isDead, getDiagnostics: electron.getDiagnostics })
    await page.until(() => page.js(`Boolean(window.__flyingdrawsApi)`), 'core 画布 API')
    const mcp = await createMcpClient({ home, debugPort: port, name: 'fd-suite-core' })
    const daemon = readDaemonInfo(home)
    return {
      home,
      port,
      electron,
      page,
      mcp,
      daemon,
      async dispose() {
        await mcp.close()
        await electron.stop(page)
      }
    }
  })
}

async function getFuxiSession() {
  return getGroupSession('fuxi', async () => {
    const home = makeSubHome('fuxi')
    const port = await resolveDebugPort('0')
    const mockFuxi = startMockFuxiServer()
    const ssePort = await mockFuxi.start()
    const electron = await launchElectron({ home, debugPort: port, hidden: true })
    const page = await connectCdpPage(port, { isDead: electron.isDead, getDiagnostics: electron.getDiagnostics })
    await page.until(() => page.js(`Boolean(window.__flyingdrawsApi)`), 'fuxi 画布 API')
    const state = () => page.js('window.flyingdraws.agent.state()')
    const finished = (afterId = null) =>
      page.until(async () => {
        const s = await state()
        const run = s.items.find(i => i.id === s.activeItemId)?.runs.at(-1)
        return !s.busy && run && run.id !== afterId && run.status !== 'running' ? run : null
      }, 'Fuxi 轮次结束', 30000)
    const setPlanFirst = async checked => {
      await page.until(() => page.js(`Boolean(document.querySelector('.fd-agent-composer input[type=checkbox]:not(:disabled)'))`), '规划复选框')
      await page.js(`(() => { const e=document.querySelector('.fd-agent-composer input[type=checkbox]'); if(e.checked!==${checked}) e.click(); })()`)
      await page.until(() => page.js(`document.querySelector('.fd-agent-composer input[type=checkbox]').checked===${checked}`), '规划复选框同步')
    }
    const goal = async text => {
      await page.until(() => page.js(`Boolean(document.querySelector('.fd-agent-composer textarea:not(:disabled)'))`), '任务输入框')
      await page.fillInput('.fd-agent-composer textarea', text)
    }
    return {
      home,
      port,
      ssePort,
      mockFuxi,
      electron,
      page,
      state,
      lastRun: async () => {
        const s = await state()
        return s.items.find(i => i.id === s.activeItemId)?.runs.at(-1) ?? null
      },
      finished,
      setPlanFirst,
      goal,
      click: (...args) => page.click(...args),
      configured: false,
      async ensureConfigured() {
        if (this.configured) return
        const isOpen = await page.js(`Boolean(document.querySelector('aside.fd-agent:not([hidden])'))`)
        if (!isOpen) await page.click('内置 Agent')
        await page.until(async () => (await state()).connection === 'ready', 'Fuxi 内核就绪', 25000)
        await page.click('模型设置')
        await page.until(() => page.js(`Boolean(document.querySelector('.fd-agent-settings'))`), '模型设置表单')
        await page.selectValue('.fd-agent-settings select', 'custom')
        await page.fillLabel('配置名称', 'fd-suite-fuxi')
        await page.fillLabel('服务地址', `http://127.0.0.1:${ssePort}/v1`)
        await page.fillLabel('API Key', 'fd-suite-key')
        await page.fillLabel('模型 ID', 'fd-mock-fuxi')
        await page.js(`(() => { const cb = document.querySelector('.fd-agent-settings input[type=checkbox]'); if (!cb.checked) cb.click(); })()`)
        await page.click('保存并使用')
        await page.until(async () => {
          const s = await state()
          return s.vision && !s.setupNeeded
        }, 'Fuxi 模型保存完成')
        this.configured = true
      },
      async ensureReadyNewTask() {
        await this.ensureConfigured()
        if ((await state()).busy) {
          await page.js('window.flyingdraws.agent.cancel()').catch(() => {})
          await page.until(async () => !(await state()).busy, '等待取消完成')
        }
        await page.js(`window.flyingdraws.agent.newTask('default')`)
        await page.until(async () => (await state()).activeItemId === null, '切换新任务')
        await setPlanFirst(false)
      },
      async dispose() {
        await page.js('window.flyingdraws.agent.cancel()').catch(() => {})
        await electron.stop(page)
        await mockFuxi.close()
      }
    }
  })
}

async function getAcpSession() {
  return getGroupSession('acp', async () => {
    const home = makeSubHome('acp')
    const port = await resolveDebugPort('0')
    const binDir = join(home, '_mock_acp_bin')
    const logFile = join(home, '_mock_acp_log.jsonl')
    const stateFile = join(home, '_mock_acp_state.json')
    writeFileSync(logFile, '', 'utf8')
    writeFileSync(stateFile, '{}', 'utf8')
    const shims = createMockAcpShims(binDir)
    const electron = await launchElectron({
      home,
      debugPort: port,
      hidden: true,
      extraEnv: { ...shims.env, MOCK_ACP_LOG_FILE: logFile, MOCK_ACP_STATE_FILE: stateFile }
    })
    const page = await connectCdpPage(port, { isDead: electron.isDead, getDiagnostics: electron.getDiagnostics })
    await page.until(() => page.js(`Boolean(window.__flyingdrawsApi)`), 'ACP 画布 API')
    const state = () => page.js('window.flyingdraws.agent.state()')
    const readLogs = () =>
      existsSync(logFile) ? readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) : []
    const finished = (afterId = null) =>
      page.until(async () => {
        const s = await state()
        const run = s.items.find(i => i.id === s.activeItemId)?.runs.at(-1)
        return !s.busy && run && run.id !== afterId && run.status !== 'running' ? run : null
      }, 'ACP 轮次结束', 30000)
    const setPlanFirst = async checked => {
      await page.until(() => page.js(`Boolean(document.querySelector('.fd-agent-composer input[type=checkbox]:not(:disabled)'))`), 'ACP 规划复选框')
      await page.js(`(() => { const e=document.querySelector('.fd-agent-composer input[type=checkbox]'); if(e.checked!==${checked}) e.click(); })()`)
      await page.until(() => page.js(`document.querySelector('.fd-agent-composer input[type=checkbox]').checked===${checked}`), 'ACP 规划复选框同步')
    }
    const goal = async text => {
      await page.until(() => page.js(`Boolean(document.querySelector('.fd-agent-composer textarea:not(:disabled)'))`), 'ACP 任务输入框')
      await page.fillInput('.fd-agent-composer textarea', text)
    }
    let connected = false
    return {
      home,
      port,
      electron,
      page,
      state,
      lastRun: async () => {
        const s = await state()
        return s.items.find(i => i.id === s.activeItemId)?.runs.at(-1) ?? null
      },
      readLogs,
      finished,
      setPlanFirst,
      goal,
      click: (...args) => page.click(...args),
      async ensureConnected() {
        if (connected && (await state()).connection === 'ready' && (await state()).engine === 'acp') return
        const isOpen = await page.js(`Boolean(document.querySelector('aside.fd-agent:not([hidden])'))`)
        if (!isOpen) await page.click('内置 Agent')
        await page.until(() => page.js(`Boolean(document.querySelector('.fd-engine-switch'))`), '引擎切换标签')
        await page.js(`(() => {
          const tab = [...document.querySelectorAll('.fd-engine-switch [role="tab"]')].find(b => b.textContent.includes('ACP'))
          if (tab && tab.getAttribute('aria-selected') !== 'true') tab.click()
        })()`)
        await page.until(async () => {
          const s = await state()
          return s.engine === 'acp' && s.connection === 'ready'
        }, 'ACP 就绪', 25000)
        connected = true
      },
      async ensureIdleTask() {
        await this.ensureConnected()
        if ((await state()).busy) {
          await page.js('window.flyingdraws.agent.cancel()').catch(() => {})
          await page.until(async () => !(await state()).busy, '等待 ACP 取消完成')
        }
        await page.js(`window.flyingdraws.agent.newTask('default')`)
        await page.until(async () => (await state()).activeItemId === null, 'ACP 切换新任务')
        await setPlanFirst(false)
      },
      async dispose() {
        await page.js('window.flyingdraws.agent.cancel()').catch(() => {})
        await electron.stop(page)
      }
    }
  })
}

// =====================================================================
// TIER 1 — Feature Coverage (30 Cases: 5 per Feature F1..F6)
// =====================================================================

// F1: Isolation, Startup, CLI & Daemon HTTP Security
defCase('T1-F1-01', 1, 'F1', 'Isolated FLYINGDRAWS_HOME & testMode guard', null, async () => {
  const s = await getCoreSession()
  assert.throws(() => assertNotUserHome(join(process.env.USERPROFILE || process.env.HOME || '', '.flyingdraws')), /拒绝使用用户主画板目录/)
  assert.equal(await s.page.js('window.flyingdraws.testMode'), true)
  assert.equal(await s.page.js('Boolean(window.__flyingdrawsApi)'), true)
})

defCase('T1-F1-02', 1, 'F1', 'daemon.json written & GET /health returns 200', null, async () => {
  const s = await getCoreSession()
  const info = readDaemonInfo(s.home)
  assert.ok(info?.port && info?.token && info?.pid)
  const res = await fetch(`http://127.0.0.1:${info.port}/health`)
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.ok, true)
  assert.equal(json.pid, info.pid)
})

defCase('T1-F1-03', 1, 'F1', 'Valid x-flyingdraws-token POST /list returns 200', null, async () => {
  const s = await getCoreSession()
  const info = readDaemonInfo(s.home)
  const res = await rawHttp({
    port: info.port,
    method: 'POST',
    path: '/list',
    headers: { 'x-flyingdraws-token': info.token, 'content-type': 'application/json' },
    body: '{}'
  })
  assert.equal(res.status, 200)
  const parsed = JSON.parse(res.body)
  assert.ok(Array.isArray(parsed.boards) && parsed.current)
})

defCase('T1-F1-04', 1, 'F1', 'Bridge CLI --version, --help, call --list, setup --json', null, async () => {
  const bridge = join(ROOT, 'out/bridge/index.js')
  const v = await runCli([bridge, '--version'])
  const h = await runCli([bridge, '--help'])
  const l = await runCli([bridge, 'call', '--list'])
  const j = await runCli([bridge, 'setup', '--json'])
  assert.equal(v.code, 0)
  assert.equal(h.code, 0)
  assert.equal(l.code, 0)
  assert.ok(l.stdout.includes('canvas_draw') && l.stdout.includes('canvas_propose'))
  assert.equal(j.code, 0)
  assert.ok(JSON.parse(j.stdout))
})

defCase('T1-F1-05', 1, 'F1', 'validate-real.mjs spent() happy JSONL parsing', 'E2-12', async () => {
  const h = makeSubHome('spent-happy')
  const dir = join(h, 'agent', 'sessions', 'fuxi', 's1')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'cache-log.jsonl'), `${JSON.stringify({ input: 1_000_000, output: 250_000, cacheRead: 500_000 })}\n`)
  const out = spent(h)
  assert.equal(out.calls, 1)
  assert.ok(Math.abs(out.hitRate - 0.5) < 1e-9)
  assert.ok(out.cost > 0)
})

// F2: Board Lifecycle, Persistence, Paper & Theme
defCase('T1-F2-01', 1, 'F2', 'UI new board creation via modal', null, async () => {
  const s = await getCoreSession()
  try {
    await createBoardViaUi(s.page, 't1-board-ui')
    assert.equal(await s.page.js(`document.querySelector('.fd-board-select')?.value`), 't1-board-ui')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-board-ui' }).catch(() => {})
  }
})

defCase('T1-F2-02', 1, 'F2', 'MCP canvas_open creates board with title', null, async () => {
  const s = await getCoreSession()
  try {
    const out = s.mcp.textOf(await s.mcp.call('canvas_open', { board: 't1-mcp-board', title: 'T1 MCP 画板' }))
    assert.match(out, /t1-mcp-board/)
    await s.page.until(async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 't1-mcp-board', '下拉框同步 t1-mcp-board')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-mcp-board' }).catch(() => {})
  }
})

defCase('T1-F2-03', 1, 'F2', 'UI .fd-board-select switches board', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f2-03', title: 'T1 F2 03' })
    await s.page.until(async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 't1-f2-03', '切到 t1-f2-03')
    await s.page.selectValue('.fd-board-select', 'default')
    await s.page.until(async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 'default', '切回 default')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-f2-03' }).catch(() => {})
  }
})

defCase('T1-F2-04', 1, 'F2', 'UI rename board migrates board file', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-mcp-board', title: 'T1 MCP 画板' })
    await s.page.until(async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 't1-mcp-board', '切到 t1-mcp-board')
    await openMoreMenu(s.page)
    await s.page.click('重命名', { exact: true })
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-modal input'))`), '重命名弹窗')
    await s.page.fillInput('.fd-modal input', 't1-renamed')
    await s.page.click('保存', { exact: true })
    await s.page.until(
      async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 't1-renamed' && existsSync(join(s.home, 'boards', 't1-renamed.excalidraw')),
      '重命名迁移完成'
    )
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-renamed' }).catch(() => {})
    await s.mcp.call('canvas_delete', { board: 't1-mcp-board' }).catch(() => {})
  }
})

defCase('T1-F2-05', 1, 'F2', '立即保存 persists board file & default #fffbe6 paper', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f2-save', title: 'T1 Save' })
    await s.page.until(async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 't1-f2-save', '切到 t1-f2-save')
    await openMoreMenu(s.page)
    await s.page.click('立即保存', { exact: true })
    await s.page.until(() => s.page.js(`document.querySelector('.fd-save')?.textContent?.trim() === '已保存'`), '保存状态已保存')
    const saved = JSON.parse(readFileSync(join(s.home, 'boards', 't1-f2-save.excalidraw'), 'utf8'))
    assert.equal(saved.appState?.viewBackgroundColor?.toLowerCase(), '#fffbe6')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-f2-save' }).catch(() => {})
  }
})

// F3: Canvas Drawing, Proposals, Diffing, Semantic Annotations & Seats
defCase('T1-F3-01', 1, 'F3', 'canvas_draw adds nodes and edges', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f3-01', title: 'T1 F3 01' })
    const res = s.mcp.textOf(await s.mcp.call('canvas_draw', {
      board: 't1-f3-01',
      ops: [
        { op: 'add_node', id: 'a', label: '入口' },
        { op: 'add_node', id: 'b', label: '处理' },
        { op: 'add_edge', from: 'a', to: 'b', label: '下一步' }
      ]
    }))
    assert.match(res, /Drawn: 2 node\(s\), 1 arrow\(s\)/)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-f3-01' }).catch(() => {})
  }
})

defCase('T1-F3-02', 1, 'F3', 'canvas_read returns summary and graph', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f3-02', title: 'T1 F3 02' })
    await s.mcp.call('canvas_draw', {
      board: 't1-f3-02',
      ops: [
        { op: 'add_node', id: 'a', label: '入口' },
        { op: 'add_node', id: 'b', label: '处理' },
        { op: 'add_edge', from: 'a', to: 'b', label: '下一步' }
      ]
    })
    const res = s.mcp.textOf(await s.mcp.call('canvas_read', { board: 't1-f3-02', format: 'graph', image: 'never' }))
    assert.match(res, /「入口」/)
    assert.match(res, /结构（JSON）/)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-f3-02' }).catch(() => {})
  }
})

defCase('T1-F3-03', 1, 'F3', 'canvas_propose renders dashed translucent proposal', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f3-03', title: 'T1 F3 03' })
    const res = s.mcp.textOf(await s.mcp.call('canvas_propose', {
      board: 't1-f3-03',
      question: 'T1 提议确认？',
      ops: [{ op: 'add_node', id: 'p1', label: '提议节点' }]
    }))
    const reqId = res.match(/req_\w+/)?.[0]
    assert.ok(reqId)
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-banner'))`), '提议横幅')
    const propEl = await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.customData?.flyingdraws?.layer === 'proposal' && e.type === 'rectangle')`)
    assert.equal(propEl?.opacity, 55)
    assert.equal(propEl?.strokeStyle, 'dashed')
    await s.page.click('不对，去掉', { exact: true })
    await s.page.until(() => s.page.js(`!document.querySelector('.fd-banner')`), '横幅关闭')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-f3-03' }).catch(() => {})
  }
})

defCase('T1-F3-04', 1, 'F3', 'UI 对，就这样 settles proposal to layer final', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f3-04', title: 'T1 F3 04' })
    const res = s.mcp.textOf(await s.mcp.call('canvas_propose', {
      board: 't1-f3-04',
      question: 'T1 确认落盘？',
      ops: [{ op: 'add_node', id: 'p1', label: '提议节点' }]
    }))
    const reqId = res.match(/req_\w+/)?.[0]
    assert.ok(reqId)
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-banner'))`), '提议横幅')
    const waitP = startWait(s.mcp, { request_id: reqId, timeout_s: 20, image: 'never' })
    await s.page.click('对，就这样', { exact: true })
    const waitOut = s.mcp.textOf(await waitP)
    assert.match(waitOut, /ACCEPTED/)
    const finalEl = await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.type === 'rectangle' && e.customData?.flyingdraws?.layer === 'final')`)
    assert.equal(finalEl?.opacity, 100)
    assert.equal(finalEl?.strokeStyle, 'solid')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-f3-04' }).catch(() => {})
  }
})

defCase('T1-F3-05', 1, 'F3', 'canvas_request + UI 发送 delivers submitted to canvas_wait', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f3-05', title: 'T1 F3 05' })
    const reqOut = s.mcp.textOf(await s.mcp.call('canvas_request', { board: 't1-f3-05', prompt: '请补充说明' }))
    const reqId = reqOut.match(/req_\w+/)?.[0]
    assert.ok(reqId)
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-banner'))`), 'draw 请求横幅')
    const waitP = startWait(s.mcp, { request_id: reqId, timeout_s: 20, image: 'never' })
    await s.page.click('发送', { exact: true })
    const waitOut = s.mcp.textOf(await waitP)
    assert.match(waitOut, /The user sent the canvas/)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-f3-05' }).catch(() => {})
  }
})

// F4: Interactive Controls & Sanitization
defCase('T1-F4-01', 1, 'F4', 'Author filter 我画的 hides agent elements', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f4-01', title: 'T1 F4 01' })
    await s.mcp.call('canvas_draw', { board: 't1-f4-01', ops: [{ op: 'add_node', id: 'ag1', label: 'Agent节点' }] })
    await s.page.until(() => s.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.customData?.flyingdraws?.author === 'agent')`), 'Agent 元素出现')
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      const base = all.find(e => !e.isDeleted && e.type === 'rectangle')
      const mine = { ...base, id: 't1_user_rect', x: base.x + 260, y: base.y, boundElements: null, opacity: 100, locked: false }
      delete mine.customData; delete mine.index
      api.updateScene({ elements: [...all, mine] })
    })()`)
    await s.page.click('我画的', { exact: true })
    await s.page.until(() => s.page.js(`
      window.__flyingdrawsApi.getSceneElements().filter(e => e.customData?.flyingdraws?.author === 'agent').every(e => e.opacity === 0 && e.locked === true)
    `), 'agent 元素隐藏锁定')
    const userEl = await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.id === 't1_user_rect')`)
    assert.equal(userEl?.opacity, 100)
    assert.equal(userEl?.locked, false)
  } finally {
    await s.page.click('全部', { exact: true }).catch(() => {})
    await s.mcp.call('canvas_delete', { board: 't1-f4-01' }).catch(() => {})
  }
})

defCase('T1-F4-02', 1, 'F4', 'Author filter 全部 restores opacity and lock', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f4-02', title: 'T1 F4 02' })
    await s.mcp.call('canvas_draw', { board: 't1-f4-02', ops: [{ op: 'add_node', id: 'ag2', label: 'Agent恢复节点' }] })
    await s.page.until(() => s.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.customData?.flyingdraws?.author === 'agent')`), 'Agent 元素出现')
    await s.page.click('我画的', { exact: true })
    await s.page.until(() => s.page.js(`(() => {
      const agentEls = window.__flyingdrawsApi.getSceneElements().filter(e => e.customData?.flyingdraws?.author === 'agent')
      return agentEls.length > 0 && agentEls.every(e => e.opacity === 0 && e.locked === true)
    })()`), 'agent 元素已隐藏')
    await s.page.click('全部', { exact: true })
    const agentEls = await s.page.until(() => s.page.js(`(() => {
      const els = window.__flyingdrawsApi.getSceneElements().filter(e => e.customData?.flyingdraws?.author === 'agent')
      return els.length > 0 && els.every(e => e.opacity === 100 && !e.locked) ? els : null
    })()`), '全部恢复可见')
    assert.ok(agentEls.length > 0, 'Expected at least 1 agent element (non-vacuous)')
  } finally {
    await s.page.click('全部', { exact: true }).catch(() => {})
    await s.mcp.call('canvas_delete', { board: 't1-f4-02' }).catch(() => {})
  }
})

defCase('T1-F4-03', 1, 'F4', 'CanvasMinimap collapse/expand & 适应全图', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f4-03', title: 'T1 F4 03' })
    await s.mcp.call('canvas_draw', { board: 't1-f4-03', ops: [{ op: 'add_node', id: 'm1', label: '小地图节点' }] })
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-minimap'))`), 'Minimap 存在')
    await s.page.clickSelector('button.fd-minimap-btn[aria-label="折叠全局预览"]')
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('button.fd-minimap-pill'))`), 'Minimap 折叠成药丸')
    await s.page.clickSelector('button.fd-minimap-pill')
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('canvas.fd-minimap-canvas'))`), 'Minimap 展开')
    await s.page.clickSelector('button.fd-minimap-btn[aria-label="适应全图"]')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-f4-03' }).catch(() => {})
  }
})

defCase('T1-F4-04', 1, 'F4', 'StrokeWidthSlider adjusts strokeWidth on selected element', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't1-f4-04', title: 'T1 F4 04' })
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const rect = {
        id: 't1_user_rect', type: 'rectangle', x: 120, y: 120, width: 120, height: 70, angle: 0,
        strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2,
        strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null, seed: 1, version: 1,
        versionNonce: 1, index: null, isDeleted: false, groupIds: [], frameId: null, boundElements: null,
        updated: Date.now(), link: null, locked: false
      }
      api.updateScene({ elements: [rect], appState: { selectedElementIds: { t1_user_rect: true } } })
    })()`)
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('input[data-testid="fd-stroke-width"]'))`), '描边滑杆出现')
    await s.page.fillInput('input[data-testid="fd-stroke-width"]', '25')
    await s.page.until(async () => (await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.id === 't1_user_rect')?.strokeWidth`)) === 5, '描边变为 5px')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't1-f4-04' }).catch(() => {})
  }
})

defCase('T1-F4-05', 1, 'F4', 'Theme switches to dark & persists across reload', null, async () => {
  const s = await getCoreSession()
  try {
    await s.page.js(`window.__flyingdrawsApi.updateScene({ appState: { theme: 'dark' } })`)
    await s.page.until(async () => (await s.page.js(`document.documentElement.dataset.fdTheme`)) === 'dark', '深色主题生效')
    await s.page.until(() => {
      try {
        return JSON.parse(readFileSync(join(s.home, 'state.json'), 'utf8')).theme === 'dark'
      } catch {
        return false
      }
    }, 'state.json 落盘 dark')
    await s.page.reloadAndWait({ label: '重载后画布 API 就绪' })
    await s.page.until(async () => (await s.page.js(`document.documentElement.dataset.fdTheme`)) === 'dark', '重载后保持深色主题')
  } finally {
    await s.page.until(() => s.page.js(`Boolean(window.__flyingdrawsApi)`), '恢复前 API 就绪', 5000).catch(() => {})
    await s.page.js(`window.__flyingdrawsApi?.updateScene({ appState: { theme: 'light' } })`).catch(() => {})
    await s.page.until(async () => (await s.page.js(`document.documentElement.dataset.fdTheme`)) === 'light', '恢复浅色主题', 5000).catch(() => {})
  }
})

// F5: Built-in Fuxi Agent UI & SSE Workflow
defCase('T1-F5-01', 1, 'F5', 'Configure Fuxi mock SSE endpoint via UI', null, async () => {
  const f = await getFuxiSession()
  await f.ensureConfigured()
  const st = await f.state()
  assert.equal(st.setupNeeded, false)
  assert.equal(st.model, 'fd-mock-fuxi')
})

defCase('T1-F5-02', 1, 'F5', 'Fuxi submit goal streams reply & tool execution', null, async () => {
  const f = await getFuxiSession()
  await f.ensureConfigured()
  f.mockFuxi.setStage('read')
  await f.setPlanFirst(false)
  await f.goal('读取画布结构并回复')
  await f.click('开始执行')
  await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), 'Fuxi 读取审批')
  await f.click('本次允许')
  const run = await f.finished()
  assert.ok(['completed', 'unverified'].includes(run.status), run.error || run.status)
  assert.ok(run.reply.includes('Fuxi 完成'))
})

defCase('T1-F5-03', 1, 'F5', 'Fuxi canvas_draw updates live canvas', null, async () => {
  const f = await getFuxiSession()
  await f.ensureConfigured()
  f.mockFuxi.setStage('draw')
  const prev = (await f.lastRun())?.id
  await f.setPlanFirst(false)
  await f.goal('新增节点到画布')
  await f.click('开始执行')
  await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), 'Fuxi 绘制审批')
  await f.click('本次允许')
  const run = await f.finished(prev)
  assert.ok(['completed', 'unverified'].includes(run.status))
  const hasNode = await f.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.type === 'text' && (e.text || '').includes('内核接入已通'))`)
  assert.equal(hasNode, true)
})

defCase('T1-F5-04', 1, 'F5', 'Fuxi 先拟计划 -> 确认并执行', null, async () => {
  const f = await getFuxiSession()
  await f.ensureConfigured()
  f.mockFuxi.setStage('plan')
  const prev = (await f.lastRun())?.id
  await f.setPlanFirst(true)
  await f.goal('先拟计划再执行')
  await f.click('拟定计划')
  const planned = await f.finished(prev)
  assert.equal(planned.status, 'planned')
  f.mockFuxi.setStage('execute')
  await f.click('确认并执行')
  await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), 'Fuxi 执行审批')
  await f.click('本次允许')
  const done = await f.finished(planned.id)
  assert.ok(['completed', 'unverified'].includes(done.status))
  await f.setPlanFirst(false)
})

defCase('T1-F5-05', 1, 'F5', 'Fuxi task history 新任务 & switching tasks', null, async () => {
  const f = await getFuxiSession()
  await f.ensureConfigured()
  await f.setPlanFirst(false)
  let firstItemId = (await f.state()).activeItemId
  if (!firstItemId) {
    f.mockFuxi.setStage('read')
    const prev0 = (await f.lastRun())?.id
    await f.goal('第一个前置任务')
    await f.click('开始执行')
    await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), '第一个任务审批')
    await f.click('本次允许')
    await f.finished(prev0)
    firstItemId = (await f.state()).activeItemId
  }
  assert.ok(firstItemId, 'Expected non-null firstItemId')
  await f.page.clickSelector('.fd-agent-new:not(:disabled)')
  await f.page.until(async () => (await f.state()).activeItemId === null, '新建空白任务')
  f.mockFuxi.setStage('read')
  await f.goal('第二个任务')
  await f.click('开始执行')
  await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), '新任务审批')
  await f.click('本次允许')
  const r2 = await f.finished()
  const secondItemId = (await f.state()).activeItemId
  assert.ok(secondItemId && secondItemId !== firstItemId && r2.status, `Expected distinct non-null task IDs: first=${firstItemId}, second=${secondItemId}`)
  await f.page.js("document.querySelector('.fd-agent-context-summary')?.click()")
  await f.page.selectValue('select.fd-agent-history', firstItemId)
  await f.page.until(async () => (await f.state()).activeItemId === firstItemId, '切回第一个历史任务')
})

// F6: ACP Agent UI (Tier 1: T1-F6-01..05)
defCase('T1-F6-01', 1, 'F6', 'Switch to ACP engine & auto-detect all 4 presets', null, async () => {
  const a = await getAcpSession()
  await a.ensureConnected()
  const detected = await a.page.js(`[...document.querySelectorAll('.fd-acp-roster-btn')].filter(b => b.querySelector('.fd-acp-roster-dot-ok')).map(b => b.dataset.preset)`)
  for (const p of ['antigravity', 'claude', 'codex', 'opencode']) {
    assert.ok(detected.includes(p), `Missing detected preset ${p}`)
  }
})

defCase('T1-F6-02', 1, 'F6', 'Switch ACP presets (antigravity/claude/codex/opencode)', null, async () => {
  const a = await getAcpSession()
  await a.ensureConnected()
  for (const p of ['claude', 'codex', 'opencode', 'antigravity']) {
    await a.page.clickSelector(`.fd-acp-roster-btn[data-preset="${p}"]`)
    await a.page.until(async () => (await a.state()).connection === 'ready' && (await a.state()).acp?.preset === p, `预设 ${p}`)
  }
})

defCase('T1-F6-03', 1, 'F6', 'Toggle .fd-acp-pill sends session/set_config_option', null, async () => {
  const a = await getAcpSession()
  await a.ensureConnected()
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-acp-pills button.fd-acp-pill'))`), 'ACP pill')
  await a.page.js(`(() => {
    const b = [...document.querySelectorAll('.fd-acp-pills button.fd-acp-pill')].find(x => x.textContent.trim() === '极深')
    if (!b) throw new Error('极深 pill not found')
    b.click()
  })()`)
  await a.page.until(async () => a.readLogs().some(l => l.event === 'set_config_option' && l.configId === 'thought_level' && l.value === 'xhigh'), 'set_config_option 记录')
})

defCase('T1-F6-04', 1, 'F6', 'ACP prompt completes with thought_chunk + message_chunk', null, async () => {
  const a = await getAcpSession()
  await a.ensureIdleTask()
  const prev = (await a.lastRun())?.id
  await a.goal('STREAM_THINK 简单回复测试')
  await a.click('开始执行')
  const run = await a.finished(prev)
  assert.equal(run.status, 'completed')
  assert.ok(run.thinking.includes('正在分析画布结构'))
  assert.ok(run.reply.includes('ACP回复'))
})

defCase('T1-F6-05', 1, 'F6', 'ACP tool call approval via 本次允许', null, async () => {
  const a = await getAcpSession()
  await a.ensureIdleTask()
  const prev = (await a.lastRun())?.id
  await a.goal('NEED_PERM 单次允许测试')
  await a.click('开始执行')
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), '第 1 次审批')
  await a.click('本次允许')
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), '第 2 次审批')
  await a.click('本次允许')
  const run = await a.finished(prev)
  assert.equal(run.status, 'completed')
})

// =====================================================================
// TIER 2 — Boundary & Corner Cases (36 Cases: 6 per Feature F1..F6)
// =====================================================================

// Tier 2 F1
defCase('T2-F1-01', 2, 'F1', 'Daemon rejects Origin header with 403', null, async () => {
  const s = await getCoreSession()
  const info = readDaemonInfo(s.home)
  const res = await rawHttp({
    port: info.port,
    headers: { Origin: 'http://evil.example', 'x-flyingdraws-token': info.token, 'content-type': 'application/json' },
    body: '{}'
  })
  assert.equal(res.status, 403)
})

defCase('T2-F1-02', 2, 'F1', 'Daemon rejects Host: 127.0.0.1:123.evil with 403', 'E1-17b', async () => {
  const s = await getCoreSession()
  const info = readDaemonInfo(s.home)
  const res = await rawHttp({
    port: info.port,
    headers: { Host: '127.0.0.1:123.evil', 'x-flyingdraws-token': info.token, 'content-type': 'application/json' },
    body: '{}'
  })
  assert.equal(res.status, 403, `Expected 403 for forged Host header (E1-17b), got ${res.status}`)
})

defCase('T2-F1-03', 2, 'F1', 'Daemon rejects missing/wrong token with 401', null, async () => {
  const s = await getCoreSession()
  const info = readDaemonInfo(s.home)
  const r1 = await rawHttp({ port: info.port, headers: { 'content-type': 'application/json' }, body: '{}' })
  const r2 = await rawHttp({ port: info.port, headers: { 'x-flyingdraws-token': 'wrong-tok', 'content-type': 'application/json' }, body: '{}' })
  assert.equal(r1.status, 401)
  assert.equal(r2.status, 401)
})

defCase('T2-F1-04', 2, 'F1', 'Daemon rejects GET /list with 405', null, async () => {
  const s = await getCoreSession()
  const info = readDaemonInfo(s.home)
  const res = await rawHttp({ port: info.port, method: 'GET', path: '/list', headers: { 'x-flyingdraws-token': info.token } })
  assert.equal(res.status, 405)
})

defCase('T2-F1-05', 2, 'F1', 'Daemon returns 413 for >8 MiB body & 400 for malformed JSON', null, async () => {
  const s = await getCoreSession()
  const info = readDaemonInfo(s.home)
  const big = 'x'.repeat(8 * 1024 * 1024 + 128)
  const rBig = await rawHttp({
    port: info.port,
    headers: { 'x-flyingdraws-token': info.token, 'content-type': 'application/json' },
    body: big
  })
  assert.equal(rBig.status, 413)
  const rBad = await rawHttp({
    port: info.port,
    headers: { 'x-flyingdraws-token': info.token, 'content-type': 'application/json' },
    body: '{bad json'
  })
  assert.equal(rBad.status, 400)
})

defCase('T2-F1-06', 2, 'F1', 'bridge setup codex includes FLYINGDRAWS_APP & validate-real tolerant parsing', 'E1-18/E2-12', async () => {
  const bridge = join(ROOT, 'out/bridge/index.js')
  const out = await runCli([bridge, 'setup', 'codex'], { FLYINGDRAWS_APP: 'C:\\fake\\FlyingDraws.exe' })
  assert.equal(out.code, 0)
  assert.ok(out.stdout.includes('FLYINGDRAWS_APP'), `Expected FLYINGDRAWS_APP in setup codex output (E1-18), got:\n${out.stdout}`)

  // Also verify corrupt JSONL tolerance + non-PNG place sizing
  const h = makeSubHome('t2-f1-06')
  const sess = join(h, 'agent', 'sessions', 'fuxi', 's1')
  mkdirSync(sess, { recursive: true })
  writeFileSync(join(sess, 'cache-log.jsonl'), '{"input":1000,"output":200}\r\n{"input":NaN}\r\n{"partial":\r\n')
  const sp = spent(h)
  assert.equal(sp.calls, 1)
  const gifPath = join(h, 't.gif')
  const gif = Buffer.alloc(10); gif.write('GIF89a', 0, 'ascii'); gif.writeUInt16LE(120, 6); gif.writeUInt16LE(80, 8)
  writeFileSync(gifPath, gif)
  const placed = preparePlaceImage(gifPath)
  assert.equal(placed.mimeType, 'image/gif')
  assert.deepEqual([placed.w, placed.h], [120, 80])
})

// Tier 2 F2
defCase('T2-F2-01', 2, 'F2', 'Empty board name validation shows 画板名称不能为空', null, async () => {
  const s = await getCoreSession()
  await s.page.clickSelector('.fd-new-board')
  await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-modal input'))`), '弹窗')
  await s.page.fillInput('.fd-modal input', '   ')
  await s.page.click('创建', { exact: true })
  const err = await s.page.js(`document.querySelector('.fd-modal .fd-error')?.textContent?.trim()`)
  assert.equal(err, '画板名称不能为空')
  await s.page.click('取消', { exact: true })
  await s.page.until(() => s.page.js(`!document.querySelector('.fd-modal')`), '弹窗关闭')
})

defCase('T2-F2-02', 2, 'F2', 'Blank board creation/switch does NOT trigger spurious auto-save', 'E2-04', async () => {
  const s = await getCoreSession()
  try {
    await createBoardViaUi(s.page, 't2-blank-e204')
    const initialStatus = await s.page.js(`document.querySelector('.fd-save')?.textContent?.trim()`)
    assert.equal(initialStatus, '未修改', `Expected 未修改 right after blank board creation (E2-04), got "${initialStatus}"`)
    const boardFile = join(s.home, 'boards', 't2-blank-e204.excalidraw')
    const mtimeBefore = statSync(boardFile).mtimeMs
    await delay(950)
    const status = await s.page.js(`document.querySelector('.fd-save')?.textContent?.trim()`)
    assert.equal(status, '未修改', `Expected 未修改 on blank board after 950ms (E2-04), got "${status}"`)
    assert.equal(statSync(boardFile).mtimeMs, mtimeBefore, 'Expected blank board file mtimeMs unchanged after 950ms (E2-04)')
    const diskJson = JSON.parse(readFileSync(boardFile, 'utf8'))
    assert.equal(diskJson.flyingdraws?.version, 1, `Expected flyingdraws.version === 1 on blank board (E2-04), got ${diskJson.flyingdraws?.version}`)

    // Switch away and back without editing -> no spurious save
    await s.page.selectValue('.fd-board-select', 'default')
    await s.page.until(async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 'default', '切回 default')
    await s.page.selectValue('.fd-board-select', 't2-blank-e204')
    await s.page.until(async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 't2-blank-e204', '切回 t2-blank-e204')
    const mtimeAfterSwitch = statSync(boardFile).mtimeMs
    await delay(950)
    assert.equal(statSync(boardFile).mtimeMs, mtimeAfterSwitch, 'Expected no spurious auto-save after switching back to blank board (E2-04)')
    const diskAfterSwitch = JSON.parse(readFileSync(boardFile, 'utf8'))
    assert.equal(diskAfterSwitch.flyingdraws?.version, 1, `Expected flyingdraws.version === 1 after switching back (E2-04), got ${diskAfterSwitch.flyingdraws?.version}`)
    const statusAfterSwitch = await s.page.js(`document.querySelector('.fd-save')?.textContent?.trim()`)
    assert.equal(statusAfterSwitch, '已保存', `Expected 已保存 when switching back to existing board (E2-04), got "${statusAfterSwitch}"`)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-blank-e204' }).catch(() => {})
  }
})

defCase('T2-F2-03', 2, 'F2', 'canvas_rename omitting title preserves display title', 'E1-02', async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-rename-src', title: '保留的原标题' })
    await s.mcp.call('canvas_rename', { board: 't2-rename-src', new_board: 't2-rename-dst' })
    const listText = s.mcp.textOf(await s.mcp.call('canvas_list'))
    assert.ok(listText.includes('t2-rename-dst "保留的原标题"'), `Expected title preserved after rename without title (E1-02), got:\n${listText}`)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-rename-dst' }).catch(() => {})
    await s.mcp.call('canvas_delete', { board: 't2-rename-src' }).catch(() => {})
  }
})

defCase('T2-F2-04', 2, 'F2', 'Deleting last remaining board is disabled in UI', null, async () => {
  const s = await getCoreSession()
  const boardsOut = s.mcp.textOf(await s.mcp.call('canvas_list'))
  // Ensure only default remains
  for (const line of boardsOut.split(/\r?\n/)) {
    const m = line.match(/^\s*-\s*([^\s":]+)/)
    if (m && m[1] !== 'default') {
      await s.mcp.call('canvas_delete', { board: m[1] }).catch(() => {})
    }
  }
  await s.page.until(async () => (await s.page.js(`document.querySelectorAll('.fd-board-select option').length`)) === 1, '只剩一块画板')
  await openMoreMenu(s.page)
  const disabled = await s.page.js(`document.querySelector('.fd-menu .fd-menu-danger')?.disabled`)
  assert.equal(disabled, true)
  await s.page.js(`document.querySelector('.fd-more')?.click()`)
  await s.page.until(() => s.page.js(`!document.querySelector('.fd-menu')`), '关闭菜单')
})

defCase('T2-F2-05', 2, 'F2', 'Modal open blocks Ctrl+O from opening file picker', 'E2-15', async () => {
  const s = await getCoreSession()
  await s.page.clickSelector('.fd-new-board')
  await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-modal'))`), '新建弹窗打开')
  await s.page.js(`(() => {
    window.__fdFileClicks = 0
    window.__fdOrigInputClick = HTMLInputElement.prototype.click
    HTMLInputElement.prototype.click = function(...a) {
      if (this.type === 'file') window.__fdFileClicks++
      return window.__fdOrigInputClick.apply(this, a)
    }
  })()`)
  try {
    await s.page.js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, bubbles: true, cancelable: true }))`)
    await delay(150)
    const clicks = await s.page.js(`window.__fdFileClicks`)
    assert.equal(clicks, 0, `Expected Ctrl+O blocked while modal open (E2-15), got ${clicks} file input click(s)`)
  } finally {
    await s.page.js(`(() => { if (window.__fdOrigInputClick) { HTMLInputElement.prototype.click = window.__fdOrigInputClick; delete window.__fdOrigInputClick } })()`)
    await s.page.click('取消', { exact: true })
    await s.page.until(() => s.page.js(`!document.querySelector('.fd-modal')`), '弹窗关闭')
  }
})

defCase('T2-F2-06', 2, 'F2', 'Legacy #ffffff converts to #fffbe6 while exactBackground preserves #ffffff', null, async () => {
  const s = await getCoreSession()
  await s.mcp.call('canvas_open', { board: 't2-legacy-bg', title: 'Legacy BG' })
  await s.page.until(async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 't2-legacy-bg', '切到 t2-legacy-bg')
  // Legacy board without exactBackground
  const f1 = join(s.home, 'boards', 't2-legacy-seed.excalidraw')
  writeFileSync(f1, JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: { viewBackgroundColor: '#ffffff' }, files: {} }))
  await s.mcp.call('canvas_open', { board: 't2-legacy-seed' })
  await s.page.until(async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 't2-legacy-seed', '加载 legacy-seed')
  const bg1 = await s.page.js(`window.__flyingdrawsApi.getAppState().viewBackgroundColor?.toLowerCase()`)
  assert.equal(bg1, '#fffbe6')

  // Explicit exactBackground: true in flyingdraws metadata preserves #ffffff
  const f2 = join(s.home, 'boards', 't2-exact-bg.excalidraw')
  writeFileSync(f2, JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
    flyingdraws: { version: 1, exactBackground: true }
  }))
  await s.mcp.call('canvas_open', { board: 't2-exact-bg' })
  await s.page.until(async () => (await s.page.js(`document.querySelector('.fd-board-select')?.value`)) === 't2-exact-bg', '加载 exact-bg')
  const bg2 = await s.page.js(`window.__flyingdrawsApi.getAppState().viewBackgroundColor?.toLowerCase()`)
  assert.equal(bg2, '#ffffff')

  await s.mcp.call('canvas_delete', { board: 't2-legacy-bg' })
  await s.mcp.call('canvas_delete', { board: 't2-legacy-seed' })
  await s.mcp.call('canvas_delete', { board: 't2-exact-bg' })
})

// Tier 2 F3
defCase('T2-F3-01', 2, 'F3', 'base_version mismatch on edited node returns conflict', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f3-01', title: 'T2 F3 01' })
    const d = s.mcp.textOf(await s.mcp.call('canvas_draw', { board: 't2-f3-01', ops: [{ op: 'add_node', id: 'n1', label: '原节点' }] }))
    const v = Number(d.match(/version (\d+)/)[1])
    const nid = d.match(/n1 = (N\d+)/)[1]
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      api.updateScene({ elements: all.map(e => e.type === 'rectangle' ? { ...e, x: e.x + 80, version: e.version + 1, versionNonce: 99 } : e) })
    })()`)
    const res = await s.mcp.call('canvas_draw', { board: 't2-f3-01', base_version: v, ops: [{ op: 'update_node', id: nid, label: '冲突修改' }] })
    assert.equal(res.isError, true)
    assert.match(s.mcp.textOf(res), /conflict/)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-f3-01' }).catch(() => {})
  }
})

defCase('T2-F3-02', 2, 'F3', 'canvas_draw invalid op returns invalid error', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f3-02', title: 'T2 F3 02' })
    await s.mcp.call('canvas_draw', { board: 't2-f3-02', ops: [{ op: 'add_node', id: 'n1', label: '节点1' }] })
    const res = await s.mcp.call('canvas_draw', { board: 't2-f3-02', ops: [{ op: 'add_edge', from: 'missing_node', to: 'N1' }] })
    assert.equal(res.isError, true)
    assert.match(s.mcp.textOf(res), /unknown node|invalid|conflict/)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-f3-02' }).catch(() => {})
  }
})

defCase('T2-F3-03', 2, 'F3', 'canvas_propose without question rejected', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f3-03', title: 'T2 F3 03' })
    const res = await s.mcp.call('canvas_propose', { board: 't2-f3-03', question: '   ', ops: [{ op: 'add_node', id: 'x', label: 'X' }] })
    assert.equal(res.isError, true)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-f3-03' }).catch(() => {})
  }
})

defCase('T2-F3-04', 2, 'F3', 'Deleting marker frame rejects single edit', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f3-04', title: 'T2 F3 04' })
    await s.mcp.call('canvas_draw', { board: 't2-f3-04', ops: [{ op: 'add_node', id: 'n1', label: '原节点' }] })
    const r = s.mcp.textOf(await s.mcp.call('canvas_read', { board: 't2-f3-04', image: 'never' }))
    const v = Number(r.match(/v(\d+)：/)[1])
    const nid = r.match(/(N\d+) 「原节点」/)[1]
    const p = s.mcp.textOf(await s.mcp.call('canvas_propose', {
      board: 't2-f3-04',
      base_version: v,
      question: '删 marker 验证？',
      ops: [{ op: 'set_style', id: nid, color: '#2f9e44' }, { op: 'add_node', id: 'extra', label: '新增框' }]
    }))
    const reqId = p.match(/req_\w+/)[0]
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-banner'))`), '提议横幅')
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      api.updateScene({ elements: all.map(e => e.customData?.flyingdraws?.role === 'marker' ? { ...e, isDeleted: true, version: e.version + 1 } : e) })
    })()`)
    const waitP = startWait(s.mcp, { request_id: reqId, timeout_s: 20, image: 'never' })
    await s.page.click('对，就这样', { exact: true })
    const out = s.mcp.textOf(await waitP)
    assert.match(out, /不同意/)
    assert.match(out, /新增框/)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-f3-04' }).catch(() => {})
  }
})

defCase('T2-F3-05', 2, 'F3', 'Diagonal move (20,20) emits valid direction without 往挪了', 'E1-05', async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f3-05', title: 'T2 F3 05' })
    const p = s.mcp.textOf(await s.mcp.call('canvas_propose', {
      board: 't2-f3-05',
      question: '斜向微调验证？',
      ops: [{ op: 'add_node', id: 'diag', label: '斜移节点' }]
    }))
    const reqId = p.match(/req_\w+/)[0]
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-banner'))`), '斜移提议横幅')
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      const tx = all.find(e => !e.isDeleted && e.type === 'text' && e.text === '斜移节点')
      const boxId = tx.containerId
      api.updateScene({
        elements: all.map(e => (e.id === boxId || e.id === tx.id) ? { ...e, x: e.x + 20, y: e.y + 20, version: e.version + 1 } : e)
      })
    })()`)
    const waitP = startWait(s.mcp, { request_id: reqId, timeout_s: 20, image: 'never' })
    await s.page.click('对，就这样', { exact: true })
    const out = s.mcp.textOf(await waitP)
    assert.ok(!out.includes('往挪了'), `Malformed direction "往挪了" emitted (E1-05):\n${out}`)
    assert.match(out, /往右下挪了|挪了/)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-f3-05' }).catch(() => {})
  }
})

defCase('T2-F3-06', 2, 'F3', 'update_node preserves custom fontFamily on bound text', 'E2-11', async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f3-06', title: 'T2 F3 06' })
    await s.mcp.call('canvas_draw', { board: 't2-f3-06', ops: [{ op: 'add_node', id: 'diag', label: '斜移节点' }] })
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      api.updateScene({
        elements: all.map(e => e.type === 'text' && e.text === '斜移节点' ? { ...e, fontFamily: 3, version: e.version + 1 } : e)
      })
    })()`)
    const r = s.mcp.textOf(await s.mcp.call('canvas_read', { board: 't2-f3-06', image: 'never' }))
    const v = Number(r.match(/v(\d+)：/)[1])
    const nid = r.match(/(N\d+) 「斜移节点」/)[1]
    const drawRes = await s.mcp.call('canvas_draw', { board: 't2-f3-06', base_version: v, ops: [{ op: 'update_node', id: nid, label: '保留等宽字体' }] })
    assert.equal(Boolean(drawRes.isError), false, `Expected update_node to succeed (E2-11), got: ${s.mcp.textOf(drawRes)}`)
    const ff = await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.type === 'text' && (e.originalText || e.text) === '保留等宽字体')?.fontFamily`)
    assert.equal(ff, 3, `Expected fontFamily 3 preserved after update_node (E2-11), got ${ff}`)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-f3-06' }).catch(() => {})
  }
})

// Tier 2 F4
defCase('T2-F4-01', 2, 'F4', 'Author filter + modify/delete + Ctrl+Z Undo + 全部 keeps hiddenStateRef synced', 'E2-08', async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f4-01', title: 'T2 F4 01' })
    await s.mcp.call('canvas_draw', { board: 't2-f4-01', ops: [{ op: 'add_node', id: 'a1', label: '过滤底图' }] })
    await s.page.until(() => s.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.customData?.flyingdraws?.author === 'agent')`), 'agent 节点出现')
    // Seed an existing user rectangle before filtering so modify + Undo under filter is exercised
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      const base = all.find(e => !e.isDeleted && e.type === 'rectangle')
      const u1 = {
        ...base, id: 't2_f4_existing_user', x: base.x + 280, y: base.y + 40, width: 110, height: 60,
        boundElements: null, opacity: 100, locked: false, version: 1, versionNonce: 701
      }
      delete u1.customData; delete u1.index
      api.updateScene({ elements: [...all, u1], captureUpdate: 'IMMEDIATELY' })
    })()`)
    await s.page.until(() => s.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.id === 't2_f4_existing_user')`), '用户既有矩形出现')
    await s.page.click('我画的', { exact: true })
    await s.page.until(() => s.page.js(`
      window.__flyingdrawsApi.getSceneElements().filter(e => e.customData?.flyingdraws?.author === 'agent').every(e => e.opacity === 0 && e.locked === true)
    `), 'agent 已隐藏')
    // Modify the existing user element & add another element while filtered, then Ctrl+Z twice
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      api.updateScene({
        elements: all.map(e => e.id === 't2_f4_existing_user' ? { ...e, isDeleted: true, version: e.version + 1, versionNonce: 702 } : e),
        captureUpdate: 'IMMEDIATELY'
      })
    })()`)
    await s.page.until(() => s.page.js(`!window.__flyingdrawsApi.getSceneElements().some(e => e.id === 't2_f4_existing_user')`), '过滤期间删除用户矩形')
    await s.page.js(`document.querySelector('.excalidraw')?.focus()`)
    await s.page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 })
    await s.page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 })
    await s.page.until(() => s.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.id === 't2_f4_existing_user')`), 'Ctrl+Z 撤销删除')
    // Under active filter 我画的, agent elements must STILL stay hidden after Undo
    const stillHiddenUnderFilter = await s.page.js(`(() => {
      const els = window.__flyingdrawsApi.getSceneElements().filter(e => e.customData?.flyingdraws?.author === 'agent')
      return els.length > 0 && els.every(e => e.opacity === 0 && e.locked === true)
    })()`)
    assert.equal(stillHiddenUnderFilter, true, 'Agent elements became visible/desynced during Undo under filter (E2-08)')
    await s.page.click('全部', { exact: true })
    await s.page.until(() => s.page.js(`(() => {
      const els = window.__flyingdrawsApi.getSceneElements().filter(e => e.customData?.flyingdraws?.author === 'agent')
      return els.length > 0 && els.every(e => e.opacity === 100 && !e.locked)
    })()`), '全部恢复 agent 元素')
  } finally {
    await s.page.click('全部', { exact: true }).catch(() => {})
    await s.mcp.call('canvas_delete', { board: 't2-f4-01' }).catch(() => {})
  }
})

defCase('T2-F4-02', 2, 'F4', 'StrokeWidthSlider 0 -> 0.1px, 100 -> 20px & single-step Undo', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f4-02', title: 'T2 F4 02' })
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const el = {
        id: 't2_sw_rect', type: 'rectangle', x: 140, y: 140, width: 120, height: 70, angle: 0,
        strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2,
        strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null, seed: 2, version: 1,
        versionNonce: 2, index: null, isDeleted: false, groupIds: [], frameId: null, boundElements: null,
        updated: Date.now(), link: null, locked: false
      }
      api.updateScene({ elements: [el], appState: { selectedElementIds: { t2_sw_rect: true } }, captureUpdate: 'IMMEDIATELY' })
    })()`)
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('input[data-testid="fd-stroke-width"]'))`), '滑杆')
    await s.page.fillInput('input[data-testid="fd-stroke-width"]', '0')
    await s.page.until(async () => (await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.id === 't2_sw_rect')?.strokeWidth`)) === 0.1, '0.1px hairline')
    await s.page.fillInput('input[data-testid="fd-stroke-width"]', '100')
    await s.page.until(async () => (await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.id === 't2_sw_rect')?.strokeWidth`)) === 20, '20px max')
    await s.page.js(`document.querySelector('.excalidraw')?.focus()`)
    await s.page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 })
    await s.page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 })
    await s.page.until(async () => (await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.id === 't2_sw_rect')?.strokeWidth`)) === 0.1, '单步 Ctrl+Z 恢复到上一步 0.1px')
    await s.page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 })
    await s.page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 })
    await s.page.until(async () => (await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.id === 't2_sw_rect')?.strokeWidth`)) === 2, '再按 Ctrl+Z 恢复初始 2px')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-f4-02' }).catch(() => {})
  }
})

defCase('T2-F4-03', 2, 'F4', 'CanvasMinimap drag pans viewport & dodges .App-menu__left', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f4-03', title: 'T2 F4 03' })
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const el = {
        id: 't2_mm_rect', type: 'rectangle', x: 180, y: 180, width: 140, height: 80, angle: 0,
        strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2,
        strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null, seed: 3, version: 1,
        versionNonce: 3, index: null, isDeleted: false, groupIds: [], frameId: null, boundElements: null,
        updated: Date.now(), link: null, locked: false
      }
      api.updateScene({ elements: [el], appState: { selectedElementIds: {} } })
    })()`)
    await s.page.js(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
    const beforeScroll = await s.page.js(`(() => { const a = window.__flyingdrawsApi.getAppState(); return { x: a.scrollX, y: a.scrollY } })()`)
    const rect = await s.page.js(`(() => { const r = document.querySelector('canvas.fd-minimap-canvas').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height } })()`)
    await s.page.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x + 15, y: rect.y + 15, button: 'left', clickCount: 1 })
    await s.page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x + rect.w - 15, y: rect.y + rect.h - 15, button: 'left' })
    await s.page.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x + rect.w - 15, y: rect.y + rect.h - 15, button: 'left', clickCount: 1 })
    await delay(150)
    const afterScroll = await s.page.js(`(() => { const a = window.__flyingdrawsApi.getAppState(); return { x: a.scrollX, y: a.scrollY } })()`)
    assert.ok(afterScroll.x !== beforeScroll.x || afterScroll.y !== beforeScroll.y, 'Minimap drag did not pan scrollX/scrollY')

    // Select element to open Excalidraw .App-menu__left inspector and verify minimap dodges it
    await s.page.js(`window.__flyingdrawsApi.updateScene({ appState: { selectedElementIds: { t2_mm_rect: true } } })`)
    const boxes = await s.page.until(() => s.page.js(`(() => {
      const lp = document.querySelector('.excalidraw .App-menu__left')
      const mm = document.querySelector('.fd-minimap')
      if (!lp || !mm) return null
      const lr = lp.getBoundingClientRect()
      const mr = mm.getBoundingClientRect()
      if (lr.width <= 24 || lr.height <= 24 || !mm.classList.contains('fd-minimap-dodged')) return null
      const noOverlap =
        mr.left >= lr.right - 1 ||
        mr.right <= lr.left + 1 ||
        mr.top >= lr.bottom - 1 ||
        mr.bottom <= lr.top + 1
      if (!noOverlap) return null
      return {
        dodged: mm.classList.contains('fd-minimap-dodged'),
        lp: { left: lr.left, right: lr.right, top: lr.top, bottom: lr.bottom },
        mm: { left: mr.left, right: mr.right, top: mr.top, bottom: mr.bottom }
      }
    })()`), 'Minimap 自动避让 .App-menu__left')
    assert.equal(boxes.dodged, true)
  } finally {
    await s.page.js(`window.__flyingdrawsApi.updateScene({ appState: { selectedElementIds: {} } })`).catch(() => {})
    await s.mcp.call('canvas_delete', { board: 't2-f4-03' }).catch(() => {})
  }
})

defCase('T2-F4-04', 2, 'F4', 'CVE-2026-97224 generationData.html stripped with toast', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f4-04', title: 'T2 F4 04' })
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const xss = {
        id: 'cve_test_rect', type: 'rectangle', x: 200, y: 120, width: 160, height: 80, angle: 0,
        strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2,
        strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null, seed: 4, version: 1,
        versionNonce: 4, index: null, isDeleted: false, groupIds: [], frameId: null, boundElements: null,
        updated: Date.now(), link: null, locked: false,
        customData: { generationData: { html: '<img src=x onerror=alert(1)>' } }
      }
      api.updateScene({ elements: [xss] })
    })()`)
    await s.page.until(async () => /CVE-2026-97224/.test((await s.page.js(`document.querySelector('.fd-toast')?.textContent ?? ''`)) || ''), 'CVE 提示条')
    const htmlLeft = await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.id === 'cve_test_rect')?.customData?.generationData?.html`)
    assert.equal(htmlLeft, undefined)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-f4-04' }).catch(() => {})
  }
})

defCase('T2-F4-05', 2, 'F4', 'Ctrl+Delete clears canvas undoably', null, async () => {
  const s = await getCoreSession()
  await s.mcp.call('canvas_open', { board: 't2-f4-05', title: 'T2 F4 05' })
  await s.mcp.call('canvas_draw', { board: 't2-f4-05', ops: [{ op: 'add_node', id: 'del1', label: '待清空节点' }] })
  await s.page.until(async () => (await s.page.js(`window.__flyingdrawsApi.getSceneElements().length`)) > 0, '节点存在')
  await s.page.js(`(() => {
    window.__fdOrigConfirm = window.confirm
    window.__fdConfirmCount = 0
    window.confirm = () => { window.__fdConfirmCount++; return true }
  })()`)
  try {
    await s.page.js(`(() => {
      const target = document.querySelector('.excalidraw canvas') || document.querySelector('.excalidraw')
      target?.focus?.()
      target?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', ctrlKey: true, bubbles: true, cancelable: true }))
    })()`)
    await s.page.until(async () => (await s.page.js(`window.__flyingdrawsApi.getSceneElements().length`)) === 0, 'Ctrl+Delete 清空画布')
    assert.ok((await s.page.js(`window.__fdConfirmCount`)) >= 1)
  } finally {
    await s.page.js(`(() => { if (window.__fdOrigConfirm) { window.confirm = window.__fdOrigConfirm; delete window.__fdOrigConfirm } })()`)
    await s.mcp.call('canvas_delete', { board: 't2-f4-05' }).catch(() => {})
  }
})

defCase('T2-F4-06', 2, 'F4', 'StrokeWidthSlider remains healthy after deselect/reselect', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't2-f4-sw', title: 'SW' })
    await s.mcp.call('canvas_draw', { board: 't2-f4-sw', ops: [{ op: 'add_node', id: 'sw', label: 'SW' }] })
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const id = api.getSceneElements().find(e => e.type === 'rectangle').id
      api.updateScene({ appState: { selectedElementIds: { [id]: true } } })
    })()`)
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('input[data-testid="fd-stroke-width"]'))`), '滑杆挂载')
    await s.page.js(`window.__flyingdrawsApi.updateScene({ appState: { selectedElementIds: {} } })`)
    await s.page.until(() => s.page.js(`!document.querySelector('input[data-testid="fd-stroke-width"]')`), '滑杆卸载')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't2-f4-sw' }).catch(() => {})
  }
})

// Tier 2 F5
defCase('T2-F5-01', 2, 'F5', 'Fuxi missing API key keeps setupNeeded and blocks submit', null, async () => {
  const home = makeSubHome('fuxi-nokey')
  const port = await resolveDebugPort('0')
  const electron = await launchElectron({ home, debugPort: port, hidden: true })
  let page = null
  try {
    page = await connectCdpPage(port, { isDead: electron.isDead, getDiagnostics: electron.getDiagnostics })
    await page.until(() => page.js(`Boolean(window.__flyingdrawsApi)`), 'api')
    await page.click('内置 Agent')
    await page.until(async () => (await page.js('window.flyingdraws.agent.state()')).connection === 'ready', 'ready')
    const st = await page.js('window.flyingdraws.agent.state()')
    assert.equal(st.setupNeeded, true)
    await assert.rejects(
      () => page.js(`window.flyingdraws.agent.submit({ board: 'default', goal: '没有密钥', capture: { sceneJson: JSON.stringify({ elements: [], files: {} }), pngBase64: null, selectedIds: [] }, mode: 'direct' })`),
      /模型|设置|密钥/
    )
  } finally {
    await electron.stop(page)
  }
})

defCase('T2-F5-02', 2, 'F5', 'Fuxi mid-stream 停止 preserves partial run.draft in reply', 'E2-02', async () => {
  const f = await getFuxiSession()
  await f.ensureConfigured()
  f.mockFuxi.setStage('partial_hang')
  await f.setPlanFirst(false)
  const prev = (await f.lastRun())?.id
  await f.goal('测试流式中途停止保留草稿')
  await f.click('开始执行')
  await f.page.until(async () => {
    const s = await f.state()
    const run = s.items.find(i => i.id === s.activeItemId)?.runs.at(-1)
    return run && (run.draft.includes('半截草稿') || run.reply.includes('半截草稿'))
  }, '收到部分文本 delta')
  await f.click('停止')
  const cancelled = await f.finished(prev)
  assert.equal(cancelled.status, 'cancelled')
  assert.ok(cancelled.reply.includes('半截草稿内容保留测试'), `Partial draft wiped on cancel (E2-02): reply="${cancelled.reply}"`)
})

defCase('T2-F5-03', 2, 'F5', 'Fuxi YOLO confirmation dialog (取消 vs 开启 YOLO)', null, async () => {
  const f = await getFuxiSession()
  await f.ensureConfigured()
  await f.page.clickSelector('button.fd-agent-yolo')
  await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-yolo-confirm'))`), 'YOLO 确认框')
  await f.click('取消', { exact: true })
  assert.equal((await f.state()).approvalMode, 'auto-safe')
  await f.page.clickSelector('button.fd-agent-yolo')
  await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-yolo-confirm'))`), 'YOLO 确认框')
  await f.click('开启 YOLO', { exact: true })
  await f.page.until(async () => (await f.state()).approvalMode === 'full-access', 'YOLO 已开启')
  await f.page.js(`window.flyingdraws.agent.setApprovalMode('auto-safe')`)
})

defCase('T2-F5-04', 2, 'F5', 'Fuxi 模型设置 prefills current non-secret provider/model after reload', 'E2-15', async () => {
  const f = await getFuxiSession()
  await f.ensureConfigured()
  await f.page.reloadAndWait({ label: '重载后画布 API' })
  await f.click('内置 Agent')
  await f.page.until(async () => (await f.state()).connection === 'ready', '重载后 Fuxi 内核就绪', 25000)
  try {
    await f.click('模型设置')
    await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-settings'))`), '模型设置')
    const prefilled = await f.page.js(`(() => {
      const lbl = p => [...document.querySelectorAll('.fd-agent-settings label')].find(l => l.textContent.trim().startsWith(p))
      return {
        preset: document.querySelector('.fd-agent-settings select')?.value,
        url: lbl('服务地址')?.querySelector('input')?.value,
        model: lbl('模型 ID')?.querySelector('input')?.value
      }
    })()`)
    assert.equal(prefilled.preset, 'custom', `Expected non-deepseek preset "custom" prefilled (E2-15), got "${prefilled.preset}"`)
    assert.equal(prefilled.model, 'fd-mock-fuxi', `Expected model prefilled (E2-15), got "${prefilled.model}"`)
    assert.ok(prefilled.url?.includes(String(f.ssePort)), `Expected url prefilled (E2-15), got "${prefilled.url}"`)
  } finally {
    if (await f.page.js(`Boolean(document.querySelector('.fd-agent-settings'))`).catch(() => false)) {
      await f.click('返回任务').catch(() => {})
    }
  }
})

defCase('T2-F5-05', 2, 'F5', 'Fuxi done persists work-items.json before busy=false', 'E2-09', async () => {
  const f = await getFuxiSession()
  await f.ensureReadyNewTask()
  f.mockFuxi.setStage('read')
  const prev = (await f.lastRun())?.id
  await f.goal('测试落盘时序')
  await f.click('开始执行')
  await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), '审批')
  await f.click('本次允许')
  const run = await f.finished(prev)
  const disk = JSON.parse(readFileSync(join(f.home, 'agent', 'work-items.json'), 'utf8'))
  const diskRun = disk.items.flatMap(i => i.runs).find(r => r.id === run.id)
  assert.ok(diskRun && diskRun.status === run.status, 'work-items.json did not reflect finished run when busy=false (E2-09)')
})

defCase('T2-F5-06', 2, 'F5', 'agent.cancel() during active run transitions cleanly', null, async () => {
  const f = await getFuxiSession()
  await f.ensureReadyNewTask()
  const beforeHangCount = f.mockFuxi.requests.filter(r => r.stage === 'hang').length
  f.mockFuxi.setStage('hang')
  const prev = (await f.lastRun())?.id
  await f.goal('测试 API cancel')
  await f.click('开始执行')
  await f.page.until(
    async () => (await f.state()).busy === true && f.mockFuxi.requests.filter(r => r.stage === 'hang').length > beforeHangCount,
    'Fuxi 进入等待中的请求'
  )
  await f.page.js(`window.flyingdraws.agent.cancel()`)
  const run = await f.finished(prev)
  assert.equal(run.status, 'cancelled')
})

// Tier 2 F6
defCase('T2-F6-01', 2, 'F6', 'Directory matching ACP binary name is NOT treated as executable', 'E1-17a', async () => {
  const home = makeSubHome('acp-dir-shadow')
  const port = await resolveDebugPort('0')
  const fakeLocal = join(home, 'fake-localappdata')
  const shadowDir = join(fakeLocal, 'agy', 'bin', 'agy.exe')
  mkdirSync(shadowDir, { recursive: true }) // Directory named agy.exe!
  const electron = await launchElectron({
    home,
    debugPort: port,
    hidden: true,
    extraEnv: {
      LOCALAPPDATA: fakeLocal,
      USERPROFILE: home,
      HOME: home,
      FLYINGDRAWS_ACP_BIN: '',
      PATH: ''
    }
  })
  let page = null
  try {
    page = await connectCdpPage(port, { isDead: electron.isDead, getDiagnostics: electron.getDiagnostics })
    await page.until(() => page.js(`Boolean(window.__flyingdrawsApi)`), 'api')
    await page.click('内置 Agent')
    await page.until(() => page.js(`Boolean(document.querySelector('.fd-engine-switch'))`), '引擎切换标签')
    await page.js(`(() => {
      const tab = [...document.querySelectorAll('.fd-engine-switch [role="tab"]')].find(b => b.textContent.includes('ACP'))
      tab?.click()
    })()`)
    const s = await page.until(async () => {
      const cur = await page.js('window.flyingdraws.agent.state()')
      return cur?.engine === 'acp' && cur?.acp?.detectedPresets !== undefined ? cur : null
    }, 'ACP 探测结果就绪', 15000)
    assert.equal(s.acp?.detectedPresets?.antigravity ?? null, null, `Directory ${shadowDir} falsely detected as executable (E1-17a)`)
  } finally {
    await electron.stop(page)
  }
})

defCase('T2-F6-02', 2, 'F6', 'ACP 本任务内都允许 auto-approves follow-up + 清空', null, async () => {
  const a = await getAcpSession()
  await a.ensureIdleTask()
  const prev = (await a.lastRun())?.id
  await a.goal('NEED_PERM 本任务规则自动放行')
  await a.click('开始执行')
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), '审批卡片')
  await a.click('本任务内都允许')
  const run = await a.finished(prev)
  assert.equal(run.status, 'completed')
  assert.ok(run.approvals.some(x => x.autoApproved))
  await a.click('清空')
  await a.page.until(() => a.page.js(`!document.querySelector('.fd-agent-allowed')`), '规则已清空')
})

defCase('T2-F6-03', 2, 'F6', 'allow_always-only permission renders 始终允许 card', null, async () => {
  const a = await getAcpSession()
  await a.ensureIdleTask()
  const prev = (await a.lastRun())?.id
  await a.goal('PERM_ALWAYS_ONLY 测试')
  await a.click('开始执行')
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), '始终允许卡片')
  const btns = await a.page.js(`[...document.querySelectorAll('.fd-agent-approval button')].map(b => b.textContent.trim())`)
  assert.ok(btns.some(t => t.startsWith('始终允许')) && !btns.some(t => t.startsWith('本次允许')))
  await a.click('始终允许')
  const run = await a.finished(prev)
  assert.equal(run.status, 'completed')
})

defCase('T2-F6-04', 2, 'F6', 'ACP plan + mode switch failure keeps 确认并执行 ↗ retryable', 'E2-01', async () => {
  const a = await getAcpSession()
  await a.ensureIdleTask()
  await a.setPlanFirst(true)
  const prev = (await a.lastRun())?.id
  await a.goal('PLAN_FAIL_EXEC_MODE 测试切模式失败重试')
  await a.click('拟定计划')
  const planned = await a.finished(prev)
  assert.equal(planned.status, 'planned')
  // 1st click: mock fails set_config_option/set_mode once
  await a.click('确认并执行')
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-agent-error[role="alert"]'))`), '显示切模式失败提示')
  // E2-01 check: run list must NOT be polluted with failed run, button 确认并执行 must stay actionable!
  const canRetry = await a.page.js(`[...document.querySelectorAll('.fd-agent-actions button')].some(b => !b.disabled && b.textContent.trim().startsWith('确认并执行'))`)
  assert.equal(canRetry, true, '确认并执行 button disappeared/disabled after mode-switch error (E2-01)')
  await a.click('确认并执行')
  const done = await a.finished(planned.id)
  assert.equal(done.status, 'completed')
  await a.setPlanFirst(false)
})

defCase('T2-F6-05', 2, 'F6', 'ResultImage lightbox closes on Escape immediately after click', 'E2-10', async () => {
  const a = await getAcpSession()
  await a.ensureIdleTask()
  const prev = (await a.lastRun())?.id
  await a.goal('RESULT_IMAGE 测试大图 Escape 关闭')
  await a.click('开始执行')
  await a.finished(prev)
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-agent-result-image img'))`), '结果图')
  await a.page.js(`document.querySelector('.fd-agent-result-image img').click()`)
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-agent-lightbox'))`), '大图预览打开')
  await a.page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await a.page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await delay(250)
  const closed = await a.page.js(`!document.querySelector('.fd-agent-lightbox')`)
  if (!closed) await a.page.js(`document.querySelector('.fd-agent-lightbox')?.click()`)
  assert.equal(closed, true, 'Escape did not close ResultImage lightbox without manual focus (E2-10)')
})

defCase('T2-F6-06', 2, 'F6', 'FileDiff transient error allows retry on re-toggle', 'E2-10', async () => {
  const a = await getAcpSession()
  await a.ensureIdleTask()
  const prev = (await a.lastRun())?.id
  await a.goal('WORKSPACE_EDIT 测试差异读取失败重试')
  await a.click('开始执行')
  await a.finished(prev)
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('details.fd-agent-changes'))`), '本轮改动')
  await a.page.js(`document.querySelector('details.fd-agent-changes > summary').click()`)
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('details.fd-agent-changes details > summary'))`), 'FileDiff summary')
  const baselinesDir = join(a.home, 'agent', 'baselines')
  const baselinesBak = join(a.home, 'agent', 'baselines.bak')
  assert.equal(existsSync(baselinesDir), true, 'Expected agent/baselines directory to exist')
  renameSync(baselinesDir, baselinesBak)
  try {
    await a.page.js(`document.querySelector('details.fd-agent-changes details > summary').click()`)
    await a.page.until(async () => /差异读取失败/.test((await a.page.js(`document.querySelector('details.fd-agent-changes details .fd-agent-error')?.textContent ?? ''`)) || ''), '首次错误提示')
  } finally {
    if (existsSync(baselinesBak) && !existsSync(baselinesDir)) {
      renameSync(baselinesBak, baselinesDir)
    }
  }
  // Collapse and re-open to retry
  await a.page.js(`document.querySelector('details.fd-agent-changes details > summary').click()`)
  await delay(100)
  await a.page.js(`document.querySelector('details.fd-agent-changes details > summary').click()`)
  await a.page.until(() => a.page.js(`Boolean(document.querySelector('pre.fd-agent-diff .fd-diff-add'))`), '重试加载成功显示 diff (E2-10)', 3000)
  const errAfterRetry = await a.page.js(`document.querySelector('details.fd-agent-changes details .fd-agent-error')?.textContent ?? null`)
  assert.equal(errAfterRetry, null, `Expected FileDiff error cleared after retry (E2-10), got "${errAfterRetry}"`)
})

// =====================================================================
// TIER 3 — Cross-Feature Combinations (8 Cases: T3-P1..P8)
// =====================================================================

defCase('T3-P1', 3, 'F1+F2', 'Multi-board persistence across Electron kill & restart', null, async () => {
  const home = makeSubHome('t3-p1')
  const port1 = await resolveDebugPort('0')
  let mcp = await createMcpClient({ home, debugPort: port1, name: 'fd-t3-p1' })
  let page = null
  try {
    await mcp.call('canvas_open', { board: 'p1-b1', title: 'P1 Board 1' })
    await mcp.call('canvas_draw', { board: 'p1-b1', ops: [{ op: 'add_node', id: 'n', label: '持久化节点' }] })
    await mcp.call('canvas_propose', { board: 'p1-b1', question: '重启还在吗？', ops: [{ op: 'add_node', id: 'p', label: '待定提议' }] })
    await stopElectron({ home })
    await mcp.close()

    const port2 = await resolveDebugPort('0')
    mcp = await createMcpClient({ home, debugPort: port2, name: 'fd-t3-p1-r2' })
    const out = mcp.textOf(await mcp.call('canvas_read', { board: 'p1-b1', image: 'never' }))
    assert.match(out, /持久化节点/)
    assert.match(out, /待定提议/)
    page = await connectCdpPage(port2)
    await page.until(() => page.js(`Boolean(document.querySelector('.fd-banner'))`), '重启后提议横幅恢复')
    await page.click('不对，去掉', { exact: true })
  } finally {
    await mcp.close()
    await stopElectron({ home, page })
  }
})

defCase('T3-P2', 3, 'F2+F3', 'Board switch + two-seat canvas_pass handoff', null, async () => {
  const s = await getCoreSession()
  await s.mcp.call('canvas_open', { board: 't3-p2', title: 'P2' })
  const mcp2 = await createMcpClient({ home: s.home, debugPort: s.port, name: 'fd-suite-peer' })
  try {
    await s.mcp.call('canvas_read', { board: 't3-p2', as: 'SeatA', image: 'never' })
    await mcp2.call('canvas_read', { board: 't3-p2', as: 'SeatB', image: 'never' })
    const passRes = s.mcp.textOf(await s.mcp.call('canvas_pass', { board: 't3-p2', as: 'SeatA', to: 'SeatB', note: '交棒给SeatB' }))
    assert.match(passRes, /queued/)
    const got = s.mcp.textOf(await mcp2.call('canvas_read', { board: 't3-p2', as: 'SeatB', image: 'never' }))
    assert.match(got, /交棒给SeatB/)
  } finally {
    await mcp2.close()
    await s.mcp.call('canvas_delete', { board: 't3-p2' })
  }
})

defCase('T3-P3', 3, 'F3+F4', 'Author filter + canvas_propose + marker deletion + minimap fit', null, async () => {
  const s = await getCoreSession()
  try {
    await s.mcp.call('canvas_open', { board: 't3-p3', title: 'P3' })
    await s.mcp.call('canvas_draw', { board: 't3-p3', as: 'Architect', ops: [{ op: 'add_node', id: 'arch', label: '架构框' }] })
    const r0 = s.mcp.textOf(await s.mcp.call('canvas_read', { board: 't3-p3', image: 'never' }))
    const v0 = Number(r0.match(/v(\d+)：/)[1])
    const aid = r0.match(/(N\d+) 「架构框」/)[1]
    await s.page.click('我画的', { exact: true })
    const prop = s.mcp.textOf(await s.mcp.call('canvas_propose', {
      board: 't3-p3',
      base_version: v0,
      question: '过滤期间提议？',
      ops: [{ op: 'set_style', id: aid, color: '#e03131' }, { op: 'add_node', id: 'n2', label: '新节点' }]
    }))
    const reqId = prop.match(/req_\w+/)[0]
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-banner'))`), '提议横幅')
    const markerDeleted = await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      const marker = all.find(e => !e.isDeleted && e.customData?.flyingdraws?.role === 'marker')
      if (!marker) return false
      const gid = marker.groupIds?.[0]
      api.updateScene({
        elements: all.map(e => (e.id === marker.id || (gid && e.groupIds?.includes(gid))) ? { ...e, isDeleted: true, version: e.version + 1 } : e)
      })
      return true
    })()`)
    assert.equal(markerDeleted, true, 'Expected proposal marker frame to exist')
    await s.page.clickSelector('button.fd-minimap-btn[aria-label="适应全图"]')
    const waitP = startWait(s.mcp, { request_id: reqId, timeout_s: 20, image: 'never' })
    await s.page.click('对，就这样', { exact: true })
    const waitOut = s.mcp.textOf(await waitP)
    assert.match(waitOut, /ACCEPTED/)
    assert.match(waitOut, /不同意/)
  } finally {
    await s.page.click('全部', { exact: true }).catch(() => {})
    await s.mcp.call('canvas_delete', { board: 't3-p3' }).catch(() => {})
  }
})

defCase('T3-P4', 3, 'F3+F5', 'Fuxi visual canvas roundtrip: annotated diagram -> canvas_draw', null, async () => {
  const f = await getFuxiSession()
  await f.ensureReadyNewTask()
  await f.page.js(`(() => {
    const api = window.__flyingdrawsApi
    const all = api.getSceneElementsIncludingDeleted()
    const fileId = 'p4_file_' + Date.now()
    const imgId = 'p4_img_' + Date.now()
    api.addFiles([{ id: fileId, dataURL: 'data:image/png;base64,${SAMPLE_PNG_BASE64}', mimeType: 'image/png', created: Date.now() }])
    const mk = (id, type, x, y, w, h, extra) => ({
      id, type, x, y, width: w, height: h, angle: 0, strokeColor: '#e03131', backgroundColor: 'transparent',
      fillStyle: 'solid', strokeWidth: 3, strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null,
      seed: 11, version: 1, versionNonce: 11, index: null, isDeleted: false, groupIds: [], frameId: null,
      boundElements: null, updated: Date.now(), link: null, locked: false, ...extra
    })
    const imgEl = mk(imgId, 'image', 40, 40, 120, 120, { strokeColor: 'transparent', strokeWidth: 1, status: 'saved', fileId, scale: [1, 1], crop: null })
    const loopEl = mk('p4_loop_' + Date.now(), 'freedraw', 60, 60, 40, 40, { points: [[0,0],[40,0],[40,40],[0,40],[0,0]], pressures: [0.5,0.5,0.5,0.5,0.5], simulatePressure: true, lastCommittedPoint: [0,0] })
    api.updateScene({ elements: [...all, imgEl, loopEl], appState: { selectedElementIds: { [imgId]: true } } })
  })()`)
  f.mockFuxi.setStage('draw')
  const prev = (await f.lastRun())?.id
  await f.goal('看图并在画布增加节点')
  await f.click('开始执行')
  await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), '审批')
  await f.click('本次允许')
  const run = await f.finished(prev)
  assert.ok(['completed', 'unverified'].includes(run.status))
  assert.ok(f.mockFuxi.requests.at(-1).images >= 1)
})

defCase('T3-P5', 3, 'F3+F6', 'ACP invokes MCP bridge with FLYINGDRAWS_SEAT & ReviewBox feedback', null, async () => {
  const a = await getAcpSession()
  await a.ensureIdleTask()
  const prev = (await a.lastRun())?.id
  await a.page.js(`(() => {
    const api = window.__flyingdrawsApi
    const all = api.getSceneElementsIncludingDeleted()
    const fileId = 'p5_file_' + Date.now()
    const imgId = 'p5_img_' + Date.now()
    api.addFiles([{ id: fileId, dataURL: 'data:image/png;base64,${SAMPLE_PNG_BASE64}', mimeType: 'image/png', created: Date.now() }])
    const mk = (id, type, x, y, w, h, extra) => ({
      id, type, x, y, width: w, height: h, angle: 0, strokeColor: '#e03131', backgroundColor: 'transparent',
      fillStyle: 'solid', strokeWidth: 3, strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null,
      seed: 22, version: 1, versionNonce: 22, index: null, isDeleted: false, groupIds: [], frameId: null,
      boundElements: null, updated: Date.now(), link: null, locked: false, ...extra
    })
    const imgEl = mk(imgId, 'image', 40, 40, 120, 120, { strokeColor: 'transparent', strokeWidth: 1, status: 'saved', fileId, scale: [1, 1], crop: null })
    const loopEl = mk('p5_loop_' + Date.now(), 'freedraw', 60, 60, 40, 40, { points: [[0,0],[40,0],[40,40],[0,40],[0,0]], pressures: [0.5,0.5,0.5,0.5,0.5], simulatePressure: true, lastCommittedPoint: [0,0] })
    api.updateScene({ elements: [...all, imgEl, loopEl], appState: { selectedElementIds: { [imgId]: true } } })
  })()`)
  await a.goal('MCP_DRAW RESULT_IMAGE ACP 画图并核对')
  await a.click('开始执行')
  const run = await a.finished(prev)
  assert.equal(run.status, 'needs_review')
  const hasAcpNode = await a.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.type === 'text' && (e.text || '').includes('ACP-Antigravity'))`)
  assert.equal(hasAcpNode, true)
  await a.click('没改对…')
  await a.page.fillInput('.fd-agent-review textarea', 'P5 对比不够明显')
  await a.click('记下，下一轮接着改')
  await a.page.until(async () => (await a.lastRun())?.status === 'rejected', '已记为 rejected')
  await a.goal('根据 P5 意见修改')
  await a.click('开始执行')
  const r2 = await a.finished(run.id)
  assert.equal(r2.status, 'completed')
  assert.ok(a.readLogs().some(l => l.event === 'prompt' && l.textSlice?.includes('P5 对比不够明显')))
})

defCase('T3-P6', 3, 'F4+F6', 'Author filter + minimap active during ACP WorkspaceEdit + ResultImage + dark theme', null, async () => {
  const a = await getAcpSession()
  await a.ensureIdleTask()
  await a.page.js(`window.__flyingdrawsApi.updateScene({ elements: [] })`)
  try {
    await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-minimap'))`), 'Minimap 存在')
    await a.page.click('我画的', { exact: true })
    await a.page.js(`window.__flyingdrawsApi.updateScene({ appState: { theme: 'dark' } })`)
    await a.page.until(async () => (await a.page.js(`document.documentElement.dataset.fdTheme`)) === 'dark', '深色主题生效')
    const prev = (await a.lastRun())?.id
    await a.goal('WORKSPACE_EDIT RESULT_IMAGE 深色下修改文件并出图')
    await a.click('开始执行')
    const run = await a.finished(prev)
    assert.equal(run.status, 'completed')
    assert.ok((run.roundChanges?.files?.length ?? 0) >= 1, 'Expected roundChanges workspace diff in T3-P6')
    await a.click('放到画布')
    await a.page.until(() => a.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.type === 'image')`), '图片放上画布')
  } finally {
    await a.page.click('全部', { exact: true }).catch(() => {})
    await a.page.js(`window.__flyingdrawsApi.updateScene({ appState: { theme: 'light' } })`).catch(() => {})
    await a.page.until(async () => (await a.page.js(`document.documentElement.dataset.fdTheme`)) === 'light', '恢复浅色主题', 5000).catch(() => {})
  }
})

defCase('T3-P7', 3, 'F1+F6', 'ACP fault isolation: null JSON frame & unexpected exit keep main alive without auto-reconnect loop', 'E2-06/E2-03', async () => {
  const home = makeSubHome('t3-p7')
  const port = await resolveDebugPort('0')
  const binDir = join(home, '_mock_acp_bin')
  const logFile = join(home, '_mock_acp_log.jsonl')
  const stateFile = join(home, '_mock_acp_state.json')
  writeFileSync(logFile, '', 'utf8')
  writeFileSync(stateFile, '{}', 'utf8')
  const shims = createMockAcpShims(binDir)
  const electron = await launchElectron({
    home,
    debugPort: port,
    hidden: true,
    extraEnv: { ...shims.env, MOCK_ACP_LOG_FILE: logFile, MOCK_ACP_STATE_FILE: stateFile }
  })
  let page = null
  try {
    page = await connectCdpPage(port, { isDead: electron.isDead, getDiagnostics: electron.getDiagnostics })
    await page.until(() => page.js(`Boolean(window.__flyingdrawsApi)`), 'P7 画布 API')
    const state = () => page.js('window.flyingdraws.agent.state()')
    const lastRun = async () => {
      const s = await state()
      return s.items.find(i => i.id === s.activeItemId)?.runs.at(-1) ?? null
    }
    const finished = (afterId = null) =>
      page.until(async () => {
        const s = await state()
        const run = s.items.find(i => i.id === s.activeItemId)?.runs.at(-1)
        return !s.busy && run && run.id !== afterId && run.status !== 'running' ? run : null
      }, 'P7 ACP 轮次结束', 30000)
    const goal = async text => {
      await page.until(() => page.js(`Boolean(document.querySelector('.fd-agent-composer textarea:not(:disabled)'))`), 'P7 ACP 输入框')
      await page.fillInput('.fd-agent-composer textarea', text)
    }

    await page.click('内置 Agent')
    await page.until(() => page.js(`Boolean(document.querySelector('.fd-engine-switch'))`), 'P7 引擎切换')
    await page.js(`(() => {
      const tab = [...document.querySelectorAll('.fd-engine-switch [role="tab"]')].find(b => b.textContent.includes('ACP'))
      tab?.click()
    })()`)
    await page.until(async () => {
      const s = await state()
      return s.engine === 'acp' && s.connection === 'ready'
    }, 'P7 ACP 就绪', 25000)

    const daemon = readDaemonInfo(home)
    const errors = []

    // Part A: UNEXPECTED_EXIT -> error stays visible (no auto-reconnect loop E2-03) + partial draft flushed
    try {
      const prev1 = (await lastRun())?.id
      await goal('UNEXPECTED_EXIT 模拟意外退出')
      await page.click('开始执行')
      await finished(prev1)
      await delay(800) // allow any buggy auto-reconnect useEffect to fire if present
      const stAfterExit = await state()
      assert.notEqual(stAfterExit.connection, 'ready', 'ACP auto-reconnected after unexpected exit, wiping error (E2-03)')
      assert.ok(stAfterExit.error, 'Expected error preserved after ACP unexpected exit (E2-03)')
      const exitRun = stAfterExit.items.find(i => i.id === stAfterExit.activeItemId)?.runs.at(-1)
      assert.ok(exitRun?.reply?.includes('部分输出内容'), 'Partial draft should be flushed on disconnect')
    } catch (err) {
      errors.push(`Part A (E2-03): ${err instanceof Error ? err.message : String(err)}`)
    }
    if ((await state()).connection !== 'ready') {
      await page.click('重新连接 ACP')
      await page.until(async () => (await state()).connection === 'ready', 'Part A 后重连恢复')
    }

    // Part B: EMIT_NULL_JSON -> Electron main must stay alive (/health 200), clean error (E2-06)
    try {
      const prev2 = (await lastRun())?.id
      await goal('EMIT_NULL_JSON 模拟原始 null 帧')
      await page.click('开始执行')
      await finished(prev2)
      const health = await fetch(`http://127.0.0.1:${daemon.port}/health`)
      assert.equal(health.status, 200, 'Main process died on null JSON frame (E2-06)')
      if ((await state()).connection !== 'ready') {
        await page.click('重新连接 ACP')
        await page.until(async () => (await state()).connection === 'ready', 'null 帧后重连恢复')
      }
    } catch (err) {
      errors.push(`Part B (E2-06): ${err instanceof Error ? err.message : String(err)}`)
    }
    if (errors.length) {
      throw new Error(errors.join(' | '))
    }
  } finally {
    await electron.stop(page)
  }
})

defCase('T3-P8', 3, 'F2+F6', 'Missing workspace on board-a locks read-only; switching to board-b clears stale workspaceWarning', 'E2-07', async () => {
  const home = makeSubHome('t3-p8')
  const port = await resolveDebugPort('0')
  const binDir = join(home, '_bin')
  const shims = createMockAcpShims(binDir)
  mkdirSync(join(home, 'agent'), { recursive: true })
  mkdirSync(join(home, 'boards'), { recursive: true })
  writeFileSync(join(home, 'boards', 'default.excalidraw'), JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: { viewBackgroundColor: '#fffbe6' }, files: {} }))
  writeFileSync(join(home, 'boards', 'board-b.excalidraw'), JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: { viewBackgroundColor: '#fffbe6' }, files: {} }))
  writeFileSync(join(home, 'agent', 'host-settings.json'), JSON.stringify({ engine: 'acp', acpPreset: 'antigravity' }))
  writeFileSync(join(home, 'agent', 'work-items.json'), JSON.stringify({
    version: 1,
    items: [{
      id: 'missing-ws-task',
      board: 'default',
      cwd: join(home, 'does-not-exist-ws'),
      sessionId: 'old-acp-sess',
      engine: 'acp',
      acpPreset: 'antigravity',
      title: '丢失目录任务',
      runs: []
    }]
  }))
  const electron = await launchElectron({ home, debugPort: port, hidden: true, extraEnv: shims.env })
  let page = null
  try {
    page = await connectCdpPage(port, { isDead: electron.isDead, getDiagnostics: electron.getDiagnostics })
    await page.until(() => page.js(`Boolean(window.__flyingdrawsApi)`), 'api')
    await page.click('内置 Agent')
    await page.until(async () => Boolean((await page.js('window.flyingdraws.agent.state()')).workspaceWarning), '显示丢失目录提示')
    await page.selectValue('select.fd-agent-history', 'missing-ws-task')
    await page.until(() => page.js(`Boolean(document.querySelector('.fd-agent-resume'))`), '只读锁定提示')
    // Switch to board-b -> stale workspaceWarning MUST clear (E2-07)
    await page.selectValue('.fd-board-select', 'board-b')
    await page.until(async () => (await page.js(`document.querySelector('.fd-board-select')?.value`)) === 'board-b', '切到 board-b')
    await page.until(async () => {
      const s = await page.js('window.flyingdraws.agent.state()')
      return s.connection === 'ready' && !s.readOnlyTask
    }, 'board-b ACP 就绪')
    const warnOnB = await page.js(`window.flyingdraws.agent.state().then(s => s.workspaceWarning)`)
    assert.ok(!warnOnB, `Stale workspaceWarning leaked to board-b (E2-07): ${warnOnB}`)
  } finally {
    await electron.stop(page)
  }
})

// =====================================================================
// TIER 4 — Real-World Application Scenarios (6 Cases: T4-S1..S6)
// =====================================================================

defCase('T4-S1', 4, 'F1,F2,F3,F4', 'Architecture diagramming & multi-agent proposal review', null, async () => {
  const s = await getCoreSession()
  try {
    await createBoardViaUi(s.page, 't4-arch')
    const d = s.mcp.textOf(await s.mcp.call('canvas_draw', {
      board: 't4-arch',
      ops: [
        { op: 'add_node', id: 'gw', label: 'API网关' },
        { op: 'add_node', id: 'svc', label: '业务服务' },
        { op: 'add_node', id: 'db', label: '主数据库' },
        { op: 'add_edge', from: 'gw', to: 'svc' },
        { op: 'add_edge', from: 'svc', to: 'db' }
      ]
    }))
    const v = Number(d.match(/version (\d+)/)[1])
    const svcId = d.match(/svc = (N\d+)/)[1]
    const dbId = d.match(/db = (N\d+)/)[1]
    const prop = s.mcp.textOf(await s.mcp.call('canvas_propose', {
      board: 't4-arch',
      base_version: v,
      question: '架构增加缓存并迁移数据库？',
      ops: [
        { op: 'add_node', id: 'cache', label: 'Redis缓存' },
        { op: 'set_style', id: svcId, color: '#2f9e44' },
        { op: 'move', id: dbId, dx: 200, dy: 0 }
      ]
    }))
    const reqId = prop.match(/req_\w+/)[0]
    await s.page.until(() => s.page.js(`Boolean(document.querySelector('.fd-banner'))`), '架构提议横幅')
    // Locally veto ONLY the set_style marker (keep move's origin marker intact!) & nudge move-ghost by (+40, +50)
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      const ghost = all.find(e => !e.isDeleted && e.type === 'rectangle' && e.customData?.flyingdraws?.role === 'move-ghost')
      const ghostMoveOf = ghost?.customData?.flyingdraws?.moveOf
      const styleMarker = all.find(e => !e.isDeleted && e.type === 'rectangle' && e.customData?.flyingdraws?.role === 'marker' && e.id !== ghostMoveOf)
      const styleGid = styleMarker?.groupIds?.[0]
      api.updateScene({
        elements: all.map(e => {
          if (styleMarker && (e.id === styleMarker.id || (styleGid && e.groupIds?.includes(styleGid)))) {
            return { ...e, isDeleted: true, version: e.version + 1 }
          }
          if (ghost && (e.id === ghost.id || e.containerId === ghost.id)) {
            return { ...e, x: e.x + 40, y: e.y + 50, version: e.version + 1 }
          }
          return e
        })
      })
    })()`)
    const waitP = startWait(s.mcp, { request_id: reqId, timeout_s: 20, image: 'never' })
    await s.page.click('对，就这样', { exact: true })
    const res = s.mcp.textOf(await waitP)
    assert.match(res, /ACCEPTED/)
    assert.match(res, /不同意/)
    assert.match(res, /微调了/)
    assert.match(res, /Redis缓存/)
    await s.page.clickSelector('button.fd-minimap-btn[aria-label="适应全图"]')
  } finally {
    await s.mcp.call('canvas_delete', { board: 't4-arch' }).catch(() => {})
  }
})

defCase('T4-S2', 4, 'F1,F2,F3,F5', 'Built-in Fuxi plan-execute-verify loop', null, async () => {
  const f = await getFuxiSession()
  await f.ensureReadyNewTask()
  f.mockFuxi.setStage('plan')
  await f.setPlanFirst(true)
  const prev = (await f.lastRun())?.id
  await f.goal('S2 完整规划并执行')
  await f.click('拟定计划')
  const planned = await f.finished(prev)
  assert.equal(planned.status, 'planned')
  f.mockFuxi.setStage('execute')
  await f.click('确认并执行')
  await f.page.until(() => f.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), 'S2 审批')
  await f.click('本次允许')
  const execDone = await f.finished(planned.id)
  assert.ok(['completed', 'unverified'].includes(execDone.status))
  const disk = JSON.parse(readFileSync(join(f.home, 'agent', 'work-items.json'), 'utf8'))
  assert.ok(disk.items.some(i => i.runs.some(r => r.id === execDone.id && r.status === execDone.status)))
  await f.setPlanFirst(false)
})

defCase('T4-S3', 4, 'F1,F3,F4,F6', 'ACP multi-preset coding + canvas collaboration', null, async () => {
  const a = await getAcpSession()
  await a.ensureIdleTask()
  try {
    await a.page.clickSelector('.fd-acp-roster-btn[data-preset="codex"]')
    await a.page.until(async () => (await a.state()).connection === 'ready' && (await a.state()).acp?.preset === 'codex', '切到 codex')
    await a.page.clickSelector('.fd-acp-roster-btn[data-preset="antigravity"]')
    await a.page.until(async () => (await a.state()).connection === 'ready' && (await a.state()).acp?.preset === 'antigravity', '切回 antigravity')

    // Toggle thought_level pill
    await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-acp-pills button.fd-acp-pill'))`), 'ACP 快捷选项')
    await a.page.js(`(() => {
      const b = [...document.querySelectorAll('.fd-acp-pills button.fd-acp-pill')].find(x => x.textContent.trim() === '极深')
      if (!b) throw new Error('极深 pill not found')
      b.click()
    })()`)
    await a.page.until(() => a.page.js(`
      [...document.querySelectorAll('.fd-acp-pills button.fd-acp-pill')].find(x => x.textContent.trim() === '极深')?.getAttribute('aria-pressed') === 'true'
    `), '极深 pill 激活')

    // Seed annotated image + red loop on canvas so visual ReviewBox activates
    await a.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      const fileId = 's3_file_' + Date.now()
      const imgId = 's3_src_img'
      const loopId = 's3_src_loop'
      api.addFiles([{ id: fileId, dataURL: 'data:image/png;base64,${SAMPLE_PNG_BASE64}', mimeType: 'image/png', created: Date.now() }])
      const mk = (id, type, x, y, w, h, extra) => ({
        id, type, x, y, width: w, height: h, angle: 0, strokeColor: '#e03131', backgroundColor: 'transparent',
        fillStyle: 'solid', strokeWidth: 3, strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null,
        seed: 33, version: 1, versionNonce: 33, index: null, isDeleted: false, groupIds: [], frameId: null,
        boundElements: null, updated: Date.now(), link: null, locked: false, ...extra
      })
      const imgEl = mk(imgId, 'image', 60, 60, 120, 120, { strokeColor: 'transparent', strokeWidth: 1, status: 'saved', fileId, scale: [1, 1], crop: null })
      const loopEl = mk(loopId, 'freedraw', 80, 80, 40, 40, { points: [[0,0],[40,0],[40,40],[0,40],[0,0]], pressures: [0.5,0.5,0.5,0.5,0.5], simulatePressure: true, lastCommittedPoint: [0,0] })
      api.updateScene({ elements: [...all, imgEl, loopEl], appState: { selectedElementIds: { [imgId]: true, [loopId]: true } } })
    })()`)

    // 先拟计划 -> 确认并执行 with NEED_PERM (本任务内都允许) + WORKSPACE_EDIT + RESULT_IMAGE
    await a.setPlanFirst(true)
    const prev = (await a.lastRun())?.id
    await a.goal('PLAN_FLOW 先拟 S3 计划')
    await a.click('拟定计划')
    const planned = await a.finished(prev)
    assert.equal(planned.status, 'planned')

    await a.goal('NEED_PERM WORKSPACE_EDIT RESULT_IMAGE 按计划执行并出图')
    await a.click('确认并执行')
    await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-agent-approval'))`), 'S3 工具审批卡')
    await a.click('本任务内都允许')
    const execDone = await a.finished(planned.id)
    assert.equal(execDone.status, 'needs_review')
    assert.ok(execDone.approvals.some(x => x.autoApproved), 'Expected 2nd NEED_PERM call auto-approved')

    // Inspect RoundChangesView & FileDiff
    await a.page.until(() => a.page.js(`Boolean(document.querySelector('details.fd-agent-changes'))`), 'S3 本轮改动面板')
    await a.page.js(`document.querySelector('details.fd-agent-changes > summary').click()`)
    await a.page.until(() => a.page.js(`Boolean(document.querySelector('details.fd-agent-changes details > summary'))`), 'S3 FileDiff summary')
    await a.page.js(`document.querySelector('details.fd-agent-changes details > summary').click()`)
    await a.page.until(() => a.page.js(`Boolean(document.querySelector('pre.fd-agent-diff .fd-diff-add'))`), 'S3 FileDiff 新增行渲染')

    // Place ResultImage on canvas (or confirm auto-placed)
    await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-agent-result-image button'))`), 'S3 结果图按钮')
    const alreadyPlaced = await a.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.type === 'image' && e.id !== 's3_src_img')`)
    if (!alreadyPlaced) {
      await a.click('放到画布')
    }
    await a.page.until(() => a.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.type === 'image' && e.id !== 's3_src_img')`), 'S3 结果图上画布')

    // Reject via ReviewBox -> complete follow-up revision
    await a.page.until(() => a.page.js(`Boolean(document.querySelector('.fd-agent-review'))`), 'S3 视觉核对框')
    await a.click('没改对…')
    await a.page.fillInput('.fd-agent-review textarea', 'S3 细节还需调整')
    await a.click('记下，下一轮接着改')
    await a.page.until(async () => (await a.lastRun())?.status === 'rejected', 'S3 核对记为 rejected')
    await a.setPlanFirst(false)
    await a.goal('根据 S3 意见完成修改')
    await a.click('开始执行')
    const followUp = await a.finished(execDone.id)
    assert.equal(followUp.status, 'completed')
    assert.ok(a.readLogs().some(l => l.event === 'prompt' && l.textSlice?.includes('S3 细节还需调整')))
  } finally {
    if (await a.page.js(`Boolean(document.querySelector('.fd-agent-allowed button'))`).catch(() => false)) {
      await a.click('清空').catch(() => {})
    }
    await a.setPlanFirst(false).catch(() => {})
  }
})

defCase('T4-S4', 4, 'F1,F2,F3,F4', 'Two-seat multi-agent handoff & dynamic author filtering', null, async () => {
  const s = await getCoreSession()
  await s.mcp.call('canvas_open', { board: 't4-collab', title: 'S4 协作' })
  const peer = await createMcpClient({ home: s.home, debugPort: s.port, name: 'fd-s4-reviewer' })
  try {
    await s.mcp.call('canvas_draw', { board: 't4-collab', as: 'architect', ops: [{ op: 'add_node', id: 'a1', label: '架构草案' }] })
    await peer.call('canvas_draw', { board: 't4-collab', as: 'reviewer', ops: [{ op: 'add_node', id: 'r1', label: '评审意见' }] })
    await s.page.until(async () => {
      const tabs = await s.page.js(`[...document.querySelectorAll('.fd-filter button')].map(b => b.textContent.trim())`)
      return tabs.includes('architect') && tabs.includes('reviewer')
    }, '动态席位筛选标签出现')
    await s.page.click('reviewer', { exact: true })
    await s.page.until(() => s.page.js(`
      window.__flyingdrawsApi.getSceneElements().filter(e => e.customData?.flyingdraws?.agent === 'architect').every(e => e.opacity === 0 && e.locked)
    `), '仅显示 reviewer')
    // Draw + Ctrl+Z Undo while seat filter is active
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      const tempRect = {
        id: 's4_temp_user_rect', type: 'rectangle', x: 300, y: 120, width: 100, height: 60, angle: 0,
        strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2,
        strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null, seed: 44, version: 1,
        versionNonce: 44, index: null, isDeleted: false, groupIds: [], frameId: null, boundElements: null,
        updated: Date.now(), link: null, locked: false
      }
      api.updateScene({ elements: [...all, tempRect], captureUpdate: 'IMMEDIATELY' })
    })()`)
    await s.page.until(() => s.page.js(`window.__flyingdrawsApi.getSceneElements().some(e => e.id === 's4_temp_user_rect')`), 'S4 临时用户矩形出现')
    await s.page.js(`document.querySelector('.excalidraw')?.focus()`)
    await s.page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 })
    await s.page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 })
    await s.page.until(() => s.page.js(`!window.__flyingdrawsApi.getSceneElements().some(e => e.id === 's4_temp_user_rect')`), 'S4 过滤期间 Undo 撤回临时矩形')
    await s.page.click('全部', { exact: true })
    await s.page.until(() => s.page.js(`
      window.__flyingdrawsApi.getSceneElements().filter(e => e.customData?.flyingdraws?.agent === 'architect').every(e => e.opacity === 100 && !e.locked)
    `), 'S4 切回全部后恢复架构师元素')
    const pass = s.mcp.textOf(await s.mcp.call('canvas_pass', { board: 't4-collab', as: 'architect', to: 'reviewer', note: '请复核 S4' }))
    assert.match(pass, /queued/)
    const read = s.mcp.textOf(await peer.call('canvas_read', { board: 't4-collab', as: 'reviewer', image: 'never' }))
    assert.match(read, /请复核 S4/)
    assert.match(read, /架构草案/)
    assert.match(read, /评审意见/)
  } finally {
    await s.page.click('全部', { exact: true }).catch(() => {})
    await peer.close()
    await s.mcp.call('canvas_delete', { board: 't4-collab' }).catch(() => {})
  }
})

defCase('T4-S5', 4, 'F1,F2,F3,F6', 'Crash, malformed protocol & pending-request recovery', null, async () => {
  const home = makeSubHome('t4-s5')
  const port1 = await resolveDebugPort('0')
  const binDir = join(home, '_bin')
  const logFile = join(home, '_mock_acp_log.jsonl')
  const stateFile = join(home, '_mock_acp_state.json')
  writeFileSync(logFile, '', 'utf8')
  writeFileSync(stateFile, '{}', 'utf8')
  const shims = createMockAcpShims(binDir)
  const acpEnv = { ...shims.env, MOCK_ACP_LOG_FILE: logFile, MOCK_ACP_STATE_FILE: stateFile }
  let mcp = await createMcpClient({ home, debugPort: port1, name: 'fd-t4-s5', extraEnv: acpEnv })
  let page = null
  try {
    const pRes = mcp.textOf(await mcp.call('canvas_propose', { question: 'S5 崩溃前挂起提议？', ops: [{ op: 'add_node', id: 's5', label: 'S5节点' }] }))
    const propReqId = pRes.match(/req_\w+/)[0]
    const rRes = mcp.textOf(await mcp.call('canvas_request', { prompt: 'S5 崩溃前排队请求' }))
    const drawReqId = rRes.match(/req_\w+/)[0]
    const info1 = readDaemonInfo(home)
    await killProcessTree(info1.pid)
    await waitForPidExit(info1.pid, 8000)
    await waitForHealthDown(info1.port, 8000)
    await mcp.close()

    const port2 = await resolveDebugPort('0')
    mcp = await createMcpClient({ home, debugPort: port2, name: 'fd-t4-s5-r2', extraEnv: acpEnv })
    const stillProp = mcp.textOf(await mcp.call('canvas_wait', { request_id: propReqId, timeout_s: 2, image: 'never' }))
    const stillReq = mcp.textOf(await mcp.call('canvas_wait', { request_id: drawReqId, timeout_s: 2, image: 'never' }))
    assert.match(stillProp, /has not sent anything yet/)
    assert.match(stillReq, /has not sent anything yet/)

    page = await connectCdpPage(port2)
    await page.until(() => page.js(`Boolean(document.querySelector('.fd-banner'))`), '恢复提议横幅')
    const waitAccept = startWait(mcp, { request_id: propReqId, timeout_s: 20, image: 'never' })
    await page.click('对，就这样', { exact: true })
    assert.match(mcp.textOf(await waitAccept), /ACCEPTED/)

    await page.until(() => page.js(`Boolean(document.querySelector('.fd-banner'))`), '恢复排队的 canvas_request 横幅')
    const waitSend = startWait(mcp, { request_id: drawReqId, timeout_s: 20, image: 'never' })
    await page.click('发送', { exact: true })
    assert.match(mcp.textOf(await waitSend), /The user sent the canvas/)

    // F6 ACP unkillable-cancel (IGNORE_CANCEL) + malformed null JSON frame (EMIT_NULL_JSON) recovery
    await page.click('内置 Agent')
    await page.until(() => page.js(`Boolean(document.querySelector('.fd-engine-switch'))`), 'S5 引擎切换')
    await page.js(`(() => {
      const tab = [...document.querySelectorAll('.fd-engine-switch [role="tab"]')].find(b => b.textContent.includes('ACP'))
      tab?.click()
    })()`)
    await page.until(async () => {
      const st = await page.js('window.flyingdraws.agent.state()')
      return st.engine === 'acp' && st.connection === 'ready'
    }, 'S5 ACP 就绪', 25000)

    await page.fillInput('.fd-agent-composer textarea', 'IGNORE_CANCEL 验证无响应取消恢复')
    await page.click('开始执行')
    // 要等代理真的收到任务再停：准备期间就停的话，这一轮根本不会发给代理
    const acpLogs = () => readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
    await page.until(() => acpLogs().some(l => l.event === 'prompt' && l.textSlice.includes('IGNORE_CANCEL')), '代理收到 IGNORE_CANCEL 任务')
    await page.click('停止')
    const cancelRun = await page.until(async () => {
      const st = await page.js('window.flyingdraws.agent.state()')
      const run = st.items.find(i => i.id === st.activeItemId)?.runs.at(-1)
      return !st.busy && run?.status === 'cancelled' && st.connection === 'ready' ? run : null
    }, 'IGNORE_CANCEL 超时强停并恢复就绪', 25000)
    assert.equal(cancelRun.status, 'cancelled')
    assert.ok(acpLogs().some(l => l.event === 'session_cancel' && l.ignoreCancel === true), 'Expected IGNORE_CANCEL session_cancel in mock ACP log')

    // EMIT_NULL_JSON -> main process stays alive & UI recovers cleanly
    await page.fillInput('.fd-agent-composer textarea', 'EMIT_NULL_JSON 模拟原始 null 帧')
    await page.click('开始执行')
    await page.until(async () => {
      const st = await page.js('window.flyingdraws.agent.state()')
      const run = st.items.find(i => i.id === st.activeItemId)?.runs.at(-1)
      return !st.busy && run && run.id !== cancelRun.id && run.status !== 'running'
    }, 'EMIT_NULL_JSON 轮次结束', 25000)
    const info2 = readDaemonInfo(home)
    const health = await fetch(`http://127.0.0.1:${info2.port}/health`)
    assert.equal(health.status, 200, 'Main process died on null JSON frame in T4-S5')
    if ((await page.js('window.flyingdraws.agent.state()')).connection !== 'ready') {
      await page.click('重新连接 ACP')
      await page.until(async () => (await page.js('window.flyingdraws.agent.state()')).connection === 'ready', 'null 帧后重连恢复')
    }
  } finally {
    await mcp.close()
    await stopElectron({ home, page })
  }
})

defCase('T4-S6', 4, 'F1,F2,F3,F4', 'Security, sanitization & multi-board workspace hygiene', null, async () => {
  const s = await getCoreSession()
  const info = readDaemonInfo(s.home)
  const errors = []

  // Sanitize CVE-2026-97224 + preserve fontFamily on update + spent()
  try {
    await s.mcp.call('canvas_open', { board: 't4-s6', title: 'S6' })
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const base = {
        id: 's6_box', type: 'rectangle', x: 100, y: 100, width: 160, height: 80, angle: 0,
        strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2,
        strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null, seed: 1, version: 1,
        versionNonce: 1, index: null, isDeleted: false, groupIds: [], frameId: null, boundElements: null,
        updated: Date.now(), link: null, locked: false,
        customData: { generationData: { html: '<script>x()</script>' } }
      }
      api.updateScene({ elements: [base] })
    })()`)
    await s.page.until(async () => /CVE-2026-97224/.test((await s.page.js(`document.querySelector('.fd-toast')?.textContent ?? ''`)) || ''), 'S6 CVE 清理提示')
    const s6Html = await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.id === 's6_box')?.customData?.generationData?.html`)
    assert.equal(s6Html, undefined, 'Expected generationData.html stripped on s6_box')

    await s.mcp.call('canvas_draw', { board: 't4-s6', ops: [{ op: 'add_node', id: 'ffn', label: '字体源' }] })
    await s.page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      api.updateScene({
        elements: all.map(e => e.type === 'text' && e.text === '字体源' ? { ...e, fontFamily: 3, version: e.version + 1 } : e)
      })
    })()`)
    const r2 = s.mcp.textOf(await s.mcp.call('canvas_read', { board: 't4-s6', image: 'never' }))
    const ver2 = Number(r2.match(/v(\d+)：/)[1])
    const nid2 = r2.match(/(N\d+) 「字体源」/)[1]
    const drawRes = await s.mcp.call('canvas_draw', { board: 't4-s6', base_version: ver2, ops: [{ op: 'update_node', id: nid2, label: '字体保留' }] })
    if (drawRes.isError) errors.push(`Expected update_node to succeed in T4-S6 (E2-11), got: ${s.mcp.textOf(drawRes)}`)
    const ff = await s.page.js(`window.__flyingdrawsApi.getSceneElements().find(e => e.type === 'text' && (e.originalText || e.text) === '字体保留')?.fontFamily`)
    if (ff !== 3) errors.push(`Expected fontFamily 3 preserved on update_node in T4-S6 (E2-11), got ${ff}`)

    // Verify validate-real.mjs spent() on mixed-format session logs
    const spentHome = makeSubHome('t4-s6-spent')
    const sessDir = join(spentHome, 'agent', 'sessions', 'fuxi', 's1')
    mkdirSync(sessDir, { recursive: true })
    writeFileSync(join(sessDir, 'cache-log.jsonl'), [
      JSON.stringify({ input: 500_000, output: 100_000, cacheRead: 250_000 }),
      JSON.stringify({ input: null, output: 5 }),
      JSON.stringify({ input: true, output: false }),
      '{"input": 100, "output":'
    ].join('\r\n') + '\r\n', 'utf8')
    const sp = spent(spentHome)
    assert.equal(sp.calls, 1)
    assert.ok(Math.abs(sp.hitRate - 0.5) < 1e-9)
  } finally {
    await s.mcp.call('canvas_delete', { board: 't4-s6' }).catch(() => {})
  }

  // Daemon rejects forged Origin + Host + missing/wrong token
  const rOrigin = await rawHttp({ port: info.port, headers: { Origin: 'https://bad.tld', 'x-flyingdraws-token': info.token, 'content-type': 'application/json' }, body: '{}' })
  const rHost = await rawHttp({ port: info.port, headers: { Host: '127.0.0.1:999.evil', 'x-flyingdraws-token': info.token, 'content-type': 'application/json' }, body: '{}' })
  const rMissingTok = await rawHttp({ port: info.port, headers: { 'content-type': 'application/json' }, body: '{}' })
  const rWrongTok = await rawHttp({ port: info.port, headers: { 'x-flyingdraws-token': 'bad-token', 'content-type': 'application/json' }, body: '{}' })
  if (rOrigin.status !== 403) errors.push(`Expected Origin 403, got ${rOrigin.status}`)
  if (rHost.status !== 403) errors.push(`Expected Host 403 (E1-17b), got ${rHost.status}`)
  if (rMissingTok.status !== 401) errors.push(`Expected missing token 401, got ${rMissingTok.status}`)
  if (rWrongTok.status !== 401) errors.push(`Expected wrong token 401, got ${rWrongTok.status}`)
  if (errors.length) throw new Error(errors.join(' | '))
})

// -------------------- Execute Selected Cases --------------------
const selected = allCases.filter(c => {
  if (CLI.tier !== 'all' && String(c.tier) !== CLI.tier) return false
  if (CLI.filter) {
    const q = CLI.filter.toLowerCase()
    if (!c.id.toLowerCase().includes(q) && !c.title.toLowerCase().includes(q) && !(c.bugTag || '').toLowerCase().includes(q)) {
      return false
    }
  }
  return true
})

const userHomeBefore = snapshotUserHome()
const results = []
let exitCode = 0

try {
  for (const c of selected) {
    const t0 = Date.now()
    try {
      await c.fn()
      const ms = Date.now() - t0
      results.push({ id: c.id, tier: c.tier, feature: c.feature, title: c.title, bugTag: c.bugTag, status: 'PASS', ms })
      logLine(`[PASS] ${c.id}${c.bugTag ? ` [${c.bugTag}]` : ''} (${c.feature}) - ${c.title} (${ms}ms)`)
    } catch (err) {
      const ms = Date.now() - t0
      const error = err instanceof Error ? (err.message || String(err)) : String(err)
      results.push({ id: c.id, tier: c.tier, feature: c.feature, title: c.title, bugTag: c.bugTag, status: 'FAIL', ms, error })
      logLine(`[FAIL] ${c.id}${c.bugTag ? ` [${c.bugTag}]` : ''} (${c.feature}) - ${c.title} (${ms}ms)\n       ${error.split('\n')[0]}`)
      exitCode = 1
    }
  }
  if (CLI.includeAcp) {
    const acpHome = makeSubHome('acp-standalone')
    const acpRes = await runAcpE2e({
      home: acpHome,
      onCheck: item => {
        const status = item.ok ? 'PASS' : 'FAIL'
        results.push({ id: item.id, tier: 'acp', feature: 'F6', title: item.label, status, ms: 0, ...(item.detail ? { error: item.detail } : {}) })
        logLine(`[${status}] ${item.id} (F6) - ${item.label}${item.detail ? `\n       ${item.detail}` : ''}`)
      }
    })
    if (acpRes.failures) exitCode = 1
  }
} finally {
  for (const [, resPromise] of resources.entries()) {
    try {
      const res = await resPromise
      await res?.dispose?.()
    } catch {}
  }
  for (const d of createdSubDirs) {
    await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  }
  if (suiteBaseCreated) {
    await rm(suiteRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  }
  try {
    verifyUserHomeUntouched(userHomeBefore)
  } catch (err) {
    logLine(`[FAIL] USER_HOME_GUARD - ${err.message}`)
    exitCode = 1
  }
}

const summaryByTier = {}
for (const r of results) {
  const k = `tier${r.tier}`
  summaryByTier[k] ??= { total: 0, pass: 0, fail: 0 }
  summaryByTier[k].total++
  if (r.status === 'PASS') summaryByTier[k].pass++
  else summaryByTier[k].fail++
}

const totalPass = results.filter(r => r.status === 'PASS').length
const totalFail = results.filter(r => r.status === 'FAIL').length

if (CLI.json) {
  console.log(JSON.stringify({ total: results.length, pass: totalPass, fail: totalFail, tiers: summaryByTier, results }, null, 2))
} else {
  console.log('\n=== E2E Suite Summary ===')
  for (const [k, v] of Object.entries(summaryByTier)) {
    console.log(`${k}: ${v.pass}/${v.total} passed (${v.fail} failed)`)
  }
  console.log(`Total: ${totalPass}/${results.length} passed (${totalFail} failed)`)
}

process.exit(exitCode)
