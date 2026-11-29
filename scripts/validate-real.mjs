// 真实任务驱动：扮演用户操作一个隔离的 Flying draws 实例（放截图、画圈、发任务、审批、核对）。
// 每次连一下页面的 CDP，做完就退出。实例由 launch 在后台常驻，不要对用户的 ~/.flyingdraws 使用。
//
// 预算是按隔离 home 里的 cache-log 事后估算的：开新一轮前若估算已达上限就拒绝；
// 轮次进行中估算到达上限才 cancel。这不是请求发出前的硬闸，也拦不住单次调用本身的花费。
//
// 用法（参数也可放在命令后面；对应环境变量写在括号里）：
//   node scripts/validate-real.mjs [参数] <命令> [命令参数...]
//   --home       隔离数据目录（FLYINGDRAWS_VALIDATE_HOME，默认 out/validate-home，相对仓库根）
//   --page-port  页面 remote-debugging 端口（FLYINGDRAWS_VALIDATE_PAGE_PORT，默认 9351）
//   --main-port  主进程 --inspect 端口（FLYINGDRAWS_VALIDATE_MAIN_PORT，默认 9352）
//   --budget     估算费用上限，元（FLYINGDRAWS_VALIDATE_BUDGET，默认 5）
//   --price-hit  缓存命中单价，元/百万 token（FLYINGDRAWS_VALIDATE_PRICE_HIT，默认 0.04）
//   --price-miss 未命中单价（FLYINGDRAWS_VALIDATE_PRICE_MISS，默认 2）
//   --price-out  输出单价（FLYINGDRAWS_VALIDATE_PRICE_OUT，默认 8）
//   --log        驱动日志（FLYINGDRAWS_VALIDATE_LOG，默认 out/validate-evidence/log.jsonl）
//
// 默认单价是先前 deepseek-flash 高峰价，换模型时要改。launch 会设置 FLYINGDRAWS_HOME 和
// FLYINGDRAWS_DEBUG_PORT，并加上 FLYINGDRAWS_TEST_HIDDEN=1（窗口不显示）。若环境里已有
// FLYINGDRAWS_E2E_APP，则启动那个打包好的 exe，否则启动本仓库的 Electron。
//
// 命令：help、launch、workspace、state、js、click、place、loop、select、images、goal、
// run、watch、save-image、shot、review、spent。help / spent 不连接实例。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertNotUserHome } from './lib/e2e-harness.mjs'
import { parseImageBytesSize, parseImageHeaderSize } from '../src/main/imageSize.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const KNOWN_FLAGS = new Set(['home', 'page-port', 'main-port', 'budget', 'price-hit', 'price-miss', 'price-out', 'log'])
const COMMANDS = ['help', 'launch', 'workspace', 'state', 'js', 'click', 'place', 'loop', 'select', 'images', 'goal', 'run', 'watch', 'save-image', 'shot', 'review', 'spent']
const NEEDS_PAGE = new Set(['state', 'js', 'click', 'place', 'loop', 'select', 'images', 'goal', 'run', 'watch', 'save-image', 'shot', 'review'])

export const DEFAULT_PRICE = { hit: 0.04, miss: 2, out: 8 }

function usage() {
  console.log(`用法：node scripts/validate-real.mjs [参数] <命令> [命令参数...]
命令：${COMMANDS.join('、')}
参数：--home --page-port --main-port --budget --price-hit --price-miss --price-out --log
预算按 cache-log 事后估算，超了才停，不是调用前的硬闸。详情见脚本开头注释。`)
}

export function resolveValidateHome(explicitHome, envHome = process.env.FLYINGDRAWS_VALIDATE_HOME) {
  if (explicitHome !== undefined) {
    const trimmed = String(explicitHome).trim()
    if (!trimmed) throw new Error('--home 不能为空')
    return assertNotUserHome(resolve(root, trimmed))
  }
  const envTrimmed = typeof envHome === 'string' ? envHome.trim() : ''
  return assertNotUserHome(resolve(root, envTrimmed || join('out', 'validate-home')))
}

function defaultHome() {
  return resolveValidateHome(undefined)
}

/** 所有会话的调用记录累计费用（元，事后估算）与调用次数 */
export function spent(homeDir = defaultHome(), price = DEFAULT_PRICE) {
  let cost = 0, calls = 0, hit = 0, input = 0
  const sessions = join(homeDir, 'agent', 'sessions')
  if (!existsSync(sessions)) return { cost, calls, hitRate: 0 }
  for (const a of readdirSync(sessions, { withFileTypes: true })) {
    if (!a.isDirectory()) continue
    const agentDir = join(sessions, a.name)
    for (const s of readdirSync(agentDir, { withFileTypes: true })) {
      if (!s.isDirectory()) continue
      const f = join(agentDir, s.name, 'cache-log.jsonl')
      if (!existsSync(f)) continue
      for (const rawLine of readFileSync(f, 'utf8').split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        let r
        try {
          r = JSON.parse(line)
        } catch {
          continue
        }
        if (!r || typeof r !== 'object' || Array.isArray(r)) continue
        if (typeof r.input !== 'number' || typeof r.output !== 'number') continue
        if (r.cacheRead !== undefined && r.cacheRead !== null && typeof r.cacheRead !== 'number') continue
        const inp = r.input
        const out = r.output
        const read = r.cacheRead === undefined || r.cacheRead === null ? 0 : r.cacheRead
        if (!Number.isFinite(inp) || inp < 0 || !Number.isFinite(out) || out < 0 || !Number.isFinite(read) || read < 0) {
          continue
        }
        cost += (read * price.hit + Math.max(0, inp - read) * price.miss + out * price.out) / 1e6
        calls++
        hit += read
        input += inp
      }
    }
  }
  return { cost, calls, hitRate: input ? hit / input : 0 }
}

function detectImageMime(bytes, filePath) {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return 'image/png'
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) return 'image/gif'
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'

  const headText = bytes.subarray(0, Math.min(bytes.length, 1024)).toString('utf8').trimStart()
  if (/^(?:<\?xml\b[\s\S]*?)?<svg\b/i.test(headText)) return 'image/svg+xml'

  const ext = extname(filePath || '').toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.svg') return 'image/svg+xml'
  return null
}

/** 读取图片文件一次，识别 MIME 并解析像素尺寸（支持 PNG / JPEG / WebP / GIF / SVG）。 */
export function preparePlaceImage(file) {
  if (!file || typeof file !== 'string') throw new Error('用法：place <图片路径> <x> <y> [scale]')
  if (!existsSync(file)) throw new Error(`找不到图片文件：${file}`)
  if (!statSync(file).isFile()) throw new Error(`图片路径不是文件：${file}`)
  const bytes = readFileSync(file)
  if (!bytes.length) throw new Error(`图片文件为空：${file}`)
  const mimeType = detectImageMime(bytes, file)
  if (!mimeType) throw new Error(`不支持的图片格式：${file}`)
  const dataURL = `data:${mimeType};base64,${bytes.toString('base64')}`
  const size = parseImageBytesSize(bytes) ?? parseImageHeaderSize(dataURL)
  if (!size) throw new Error(`无法解析图片尺寸：${file}`)
  return { mimeType, dataURL, w: size.w, h: size.h }
}

const DANGER = /git\s+(push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--|branch\s+-D|stash\s+(drop|clear))|rm\s+-[a-z]*r|Remove-Item\s+.*-Recurse|del\s+\/s|rmdir\s+\/s|format\s+[a-z]:|npm\s+publish|curl[^|]*\|\s*(sh|bash)|Invoke-Expression|iex\s/i

const base = (id, type, x, y, w, h, extra = {}) => ({
  id, type, x, y, width: w, height: h, angle: 0, strokeColor: '#e03131', backgroundColor: 'transparent', fillStyle: 'solid',
  strokeWidth: 3, strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null, seed: Math.floor(Math.random() * 1e9),
  version: 1, versionNonce: Math.floor(Math.random() * 1e9), index: null, isDeleted: false, groupIds: [], frameId: null,
  boundElements: null, updated: Date.now(), link: null, locked: false, ...extra
})

function assertFree(port) {
  return new Promise((resolveFree, reject) => {
    const server = createServer()
    server.once('error', () => reject(new Error(`端口 ${port} 已被占用`)))
    server.listen(port, '127.0.0.1', () => server.close(resolveFree))
  })
}

async function connect(port, pickTarget) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
  const target = list.find(pickTarget)
  if (!target) throw new Error(`端口 ${port} 上找不到目标`)
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolveOpen, reject) => {
    const t = setTimeout(() => reject(new Error(`连接调试端口 ${port} 超时`)), 15000)
    ws.addEventListener('open', () => { clearTimeout(t); resolveOpen() })
    ws.addEventListener('error', err => { clearTimeout(t); reject(err) })
  })
  let id = 0
  const pending = new Map()
  const rejectAll = err => {
    for (const [k, item] of pending.entries()) {
      clearTimeout(item.timer)
      pending.delete(k)
      item.reject(err)
    }
  }
  ws.addEventListener('message', e => {
    let m
    try { m = JSON.parse(e.data) } catch { return }
    if (m.id && pending.has(m.id)) {
      const item = pending.get(m.id)
      clearTimeout(item.timer)
      pending.delete(m.id)
      item.resolve(m)
    }
  })
  ws.addEventListener('error', () => rejectAll(new Error('CDP 连接出错')))
  ws.addEventListener('close', () => rejectAll(new Error('CDP 连接已关闭')))
  const send = (method, params = {}) => new Promise((r, rej) => {
    const i = ++id
    const timer = setTimeout(() => { pending.delete(i); rej(new Error(`CDP 超时：${method}`)) }, 20000)
    pending.set(i, { resolve: r, reject: rej, timer })
    ws.send(JSON.stringify({ id: i, method, params }))
  })
  const js = async expr => {
    const reply = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
    if (reply.result?.exceptionDetails) throw new Error(reply.result.exceptionDetails.exception?.description || '执行失败')
    return reply.result?.result?.value
  }
  return { ws, send, js, close: () => { rejectAll(new Error('CDP 已关闭')); try { ws.close() } catch {} } }
}

async function runCli() {
  const raw = process.argv.slice(2)
  if (raw.includes('--help') || raw.includes('-h')) {
    usage()
    process.exit(0)
  }
  const flags = {}
  const positionals = []
  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]
    if (token.startsWith('--')) {
      const value = raw[++i]
      if (value === undefined || value.startsWith('--')) throw new Error(`缺少 ${token} 的值`)
      flags[token.slice(2)] = value
    } else positionals.push(token)
  }
  for (const key of Object.keys(flags)) {
    if (!KNOWN_FLAGS.has(key)) throw new Error(`未知参数 --${key}`)
  }
  const pick = (flag, envName, fallback) => {
    if (flags[flag] !== undefined) {
      const trimmed = flags[flag].trim()
      if (!trimmed) throw new Error(`--${flag} 不能为空`)
      return trimmed
    }
    return process.env[envName]?.trim() || fallback
  }
  const number = (value, name) => {
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} 不是有效的非负数字：${value}`)
    return n
  }
  const portOf = (value, name) => {
    const n = Number(value)
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} 不是有效端口：${value}`)
    return n
  }

  const HOME = resolveValidateHome(flags.home)

  const PAGE_PORT = portOf(pick('page-port', 'FLYINGDRAWS_VALIDATE_PAGE_PORT', '9351'), '页面端口')
  const MAIN_PORT = portOf(pick('main-port', 'FLYINGDRAWS_VALIDATE_MAIN_PORT', '9352'), '主进程端口')
  const BUDGET = number(pick('budget', 'FLYINGDRAWS_VALIDATE_BUDGET', '5'), '预算')
  const PRICE = {
    hit: number(pick('price-hit', 'FLYINGDRAWS_VALIDATE_PRICE_HIT', '0.04'), '命中单价'),
    miss: number(pick('price-miss', 'FLYINGDRAWS_VALIDATE_PRICE_MISS', '2'), '未命中单价'),
    out: number(pick('price-out', 'FLYINGDRAWS_VALIDATE_PRICE_OUT', '8'), '输出单价')
  }
  const LOG = resolve(root, pick('log', 'FLYINGDRAWS_VALIDATE_LOG', join('out', 'validate-evidence', 'log.jsonl')))
  if (PAGE_PORT === MAIN_PORT) throw new Error('页面端口和主进程端口不能相同')

  const log = entry => {
    mkdirSync(dirname(LOG), { recursive: true })
    appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n')
  }
  const page = () => connect(PAGE_PORT, t => t.type === 'page' && t.url.startsWith('file:'))

  async function launch() {
    await assertFree(PAGE_PORT)
    await assertFree(MAIN_PORT)
    const packaged = process.env.FLYINGDRAWS_E2E_APP
    const electron = packaged || join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
    if (!existsSync(electron)) throw new Error(`找不到 Electron：${electron}`)
    mkdirSync(HOME, { recursive: true })
    const appHome = relative(root, HOME)
    const homeForApp = appHome && !appHome.startsWith('..') && !isAbsolute(appHome) ? appHome : HOME
    const env = {
      ...process.env,
      FLYINGDRAWS_HOME: homeForApp,
      FLYINGDRAWS_DEBUG_PORT: String(PAGE_PORT),
      FLYINGDRAWS_TEST_HIDDEN: '1'
    }
    delete env.ELECTRON_RUN_AS_NODE
    const args = [`--inspect=127.0.0.1:${MAIN_PORT}`]
    if (!packaged) args.push(root)
    const child = spawn(electron, args, {
      cwd: root,
      env,
      windowsHide: true,
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe']
    })
    let diagnostics = ''
    let launchError
    child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-4000) })
    child.once('error', error => { launchError = error })
    const stop = () => {
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      else child.kill()
    }
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      if (launchError || child.exitCode !== null) throw new Error(`应用启动失败：${launchError?.message || child.exitCode}\n${diagnostics}`)
      try {
        const list = await (await fetch(`http://127.0.0.1:${PAGE_PORT}/json`)).json()
        if (list.some(t => t.type === 'page')) {
          child.stderr.destroy()
          child.unref()
          console.log(JSON.stringify({ pid: child.pid, home: homeForApp, pagePort: PAGE_PORT, mainPort: MAIN_PORT, hidden: true }))
          return
        }
      } catch {}
      await sleep(200)
    }
    stop()
    throw new Error(`等待页面调试端口超时\n${diagnostics}`)
  }

  const [cmd, ...args] = positionals
  if (!cmd || cmd === 'help') {
    usage()
    process.exit(0)
  }
  if (!COMMANDS.includes(cmd)) {
    console.log('未知命令', cmd)
    usage()
    process.exit(1)
  }

  let p = null
  try {
    if (NEEDS_PAGE.has(cmd)) p = await page()
    switch (cmd) {
      case 'launch':
        await launch()
        break
      case 'workspace': {
        if (!args[0]) throw new Error('用法：workspace <目录路径> [board]')
        const dir = resolve(args[0])
        let main = null
        let q = null
        let patched = false
        try {
          main = await connect(MAIN_PORT, () => true)
          await main.js(`(() => {
            const req = process.getBuiltinModule?.('module')?.createRequire?.(process.execPath)
              ?? globalThis.require
              ?? process.mainModule?.require
            if (!req) throw new Error('无法加载 electron 模块')
            const { dialog } = req('electron')
            if (!('__fdSavedShowOpenDialog' in globalThis)) {
              globalThis.__fdSavedShowOpenDialog = dialog.showOpenDialog
            }
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [${JSON.stringify(dir)}] })
            return true
          })()`)
          patched = true
          q = await page()
          const board = args[1] || (await q.js(`document.querySelector('.fd-board-select')?.value || 'default'`))
          console.log(await q.js(`window.flyingdraws.agent.chooseWorkspace(${JSON.stringify(board)})`))
          console.log('workspace =', (await q.js('window.flyingdraws.agent.state()')).workspace)
        } finally {
          if (patched && main) {
            await main.js(`(() => {
              const req = process.getBuiltinModule?.('module')?.createRequire?.(process.execPath)
                ?? globalThis.require
                ?? process.mainModule?.require
              if (req && '__fdSavedShowOpenDialog' in globalThis) {
                const { dialog } = req('electron')
                dialog.showOpenDialog = globalThis.__fdSavedShowOpenDialog
                delete globalThis.__fdSavedShowOpenDialog
              }
              return true
            })()`).catch(() => {})
          }
          q?.close()
          main?.close()
        }
        break
      }
      case 'state': {
        const s = await p.js('window.flyingdraws.agent.state()')
        const item = s.items.find(i => i.id === s.activeItemId)
        console.log(JSON.stringify({ connection: s.connection, busy: s.busy, setupNeeded: s.setupNeeded, vision: s.vision, model: s.model, workspace: s.workspace, approvalMode: s.approvalMode, error: s.error, item: item && { id: item.id, title: item.title, runs: item.runs.map(r => ({ id: r.id, status: r.status, tools: r.tools.length, approvals: r.approvals.length, images: r.images?.length ?? 0, compare: r.compareImageId, changed: r.roundChanges?.files.map(f => f.path), warning: r.verificationWarning })) } }, null, 1))
        break
      }
      case 'js': console.log(JSON.stringify(await p.js(args.join(' ')), null, 1)); break
      case 'click': {
        const label = args.join(' ')
        const ok = await p.js(`(() => { const b=[...document.querySelectorAll('button')].find(b=>!b.disabled&&b.textContent.trim().startsWith(${JSON.stringify(label)})); if(!b) return false; b.click(); return true })()`)
        console.log(ok ? `点了「${label}」` : `没找到可点的「${label}」`)
        break
      }
      case 'place': {
        // place <image> <x> <y> [scale]：把图片放到画布，返回元素 id
        const [file, xRaw, yRaw, scaleRaw = '0.5'] = args
        const xNum = Number(xRaw)
        const yNum = Number(yRaw)
        const scaleNum = Number(scaleRaw)
        if (!file || !Number.isFinite(xNum) || !Number.isFinite(yNum) || !Number.isFinite(scaleNum) || scaleNum <= 0) {
          throw new Error('用法：place <图片路径> <x> <y> [scale>0]')
        }
        const img = preparePlaceImage(file)
        const id = `user_img_${Date.now()}`
        const fileId = `file_${Date.now()}`
        const wScaled = img.w * scaleNum
        const hScaled = img.h * scaleNum
        const el = base(id, 'image', xNum, yNum, wScaled, hScaled, { strokeColor: 'transparent', strokeWidth: 1, status: 'saved', fileId, scale: [1, 1], crop: null })
        await p.js(`(() => { const api=window.__flyingdrawsApi; api.addFiles([{ id: ${JSON.stringify(fileId)}, dataURL: ${JSON.stringify(img.dataURL)}, mimeType: ${JSON.stringify(img.mimeType)}, created: Date.now() }]); api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), ${JSON.stringify(el)}] }); })()`)
        console.log(JSON.stringify({ id, mimeType: img.mimeType, x: xNum, y: yNum, w: wScaled, h: hScaled, natural: [img.w, img.h] }))
        break
      }
      case 'loop': {
        // loop <imageElementId> <px> <py> <pw> <ph>：在图上按原图像素画一个手绘圈（略大于框），返回圈的 id
        const [imageId, px, py, pw, ph] = args.map((v, i) => (i ? Number(v) : v))
        const img = await p.js(`(() => { const e=window.__flyingdrawsApi.getSceneElements().find(e=>e.id===${JSON.stringify(imageId)}); const f=e&&window.__flyingdrawsApi.getFiles()[e.fileId]; return e && { x:e.x, y:e.y, w:e.width, h:e.height } })()`)
        if (!img) throw new Error('找不到图片元素')
        const natural = await p.js(`(() => new Promise(r => { const e=window.__flyingdrawsApi.getSceneElements().find(e=>e.id===${JSON.stringify(imageId)}); const f=window.__flyingdrawsApi.getFiles()[e.fileId]; const im=new Image(); im.onload=()=>r([im.naturalWidth, im.naturalHeight]); im.src=f.dataURL }))()`)
        const s = img.w / natural[0]
        const cx = img.x + (px + pw / 2) * s, cy = img.y + (py + ph / 2) * s
        const rx = (pw / 2) * s * 1.25 + 6, ry = (ph / 2) * s * 1.35 + 6
        const pts = []
        for (let k = 0; k <= 40; k++) { const a = -Math.PI / 2 + (k / 40) * Math.PI * 2.08; pts.push([Math.cos(a) * rx, Math.sin(a) * ry]) }
        const minX = Math.min(...pts.map(q => q[0])), minY = Math.min(...pts.map(q => q[1]))
        const rel = pts.map(([a, b]) => [a - minX, b - minY])
        const id = `user_loop_${Date.now()}`
        const el = base(id, 'freedraw', cx + minX, cy + minY, Math.max(...rel.map(q => q[0])), Math.max(...rel.map(q => q[1])), { points: rel, pressures: rel.map(() => 0.5), simulatePressure: true, lastCommittedPoint: rel.at(-1) })
        await p.js(`(() => { const api=window.__flyingdrawsApi; api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), ${JSON.stringify(el)}] }); })()`)
        console.log(JSON.stringify({ id, canvas: { cx, cy, rx, ry } }))
        break
      }
      case 'select': {
        await p.js(`window.__flyingdrawsApi.updateScene({ appState: { selectedElementIds: ${JSON.stringify(Object.fromEntries(args.map(a => [a, true])))} } })`)
        console.log('已选中', args.join(', '))
        break
      }
      case 'images': {
        console.log(JSON.stringify(await p.js(`window.__flyingdrawsApi.getSceneElements().filter(e=>e.type==='image').map(e=>({ id:e.id, x:Math.round(e.x), y:Math.round(e.y), w:Math.round(e.width), h:Math.round(e.height), meta: e.customData?.flyingdraws }))`), null, 1))
        break
      }
      case 'goal': {
        const text = args.join(' ')
        await p.js(`document.querySelector('.fd-agent-composer textarea').focus()`)
        await p.send('Input.insertText', { text })
        console.log('已填目标')
        break
      }
      case 'run':
      case 'watch': {
        // run：点开始执行后守着新的一轮；watch：守着已经在跑的最后一轮。按规则审批、记录、估算超预算就停
        const label = args[0] ?? 'round'
        const lastRun = async () => { const s = await p.js('window.flyingdraws.agent.state()'); return s.items.find(i => i.id === s.activeItemId)?.runs.at(-1) }
        const previousId = cmd === 'run' ? (await lastRun())?.id : undefined
        const before = cmd === 'run' ? spent(HOME, PRICE) : JSON.parse(args[1] ?? 'null') ?? spent(HOME, PRICE)
        if (cmd === 'run') {
          if (before.cost >= BUDGET) throw new Error(`估算已花 ¥${before.cost.toFixed(2)}，到达上限 ¥${BUDGET}，不再开新一轮`)
          const clicked = await p.js(`(() => { const b=[...document.querySelectorAll('button')].find(b=>!b.disabled&&/^(开始执行|拟定计划)/.test(b.textContent.trim())); if(!b) return false; b.click(); return true })()`)
          if (!clicked) throw new Error('开始执行按钮不可点')
          log({ label, event: 'start', spent: before })
        }
        const t0 = Date.now()
        const answered = new Set()
        let runId = null
        while (true) {
          await sleep(1500)
          const s = await p.js('window.flyingdraws.agent.state()')
          const run = s.items.find(i => i.id === s.activeItemId)?.runs.at(-1)
          if (!run || run.id === previousId) continue // 新一轮还没出现
          if (!runId) runId = run.id
          const remember = args.includes('remember')
          for (const a of run?.approvals ?? []) {
            if (answered.has(a.requestId)) continue
            if (a.answered) {
              if (a.autoApproved) { answered.add(a.requestId); log({ label, event: 'host-auto', name: a.name, preview: a.preview }); console.log(`本任务内已允许（自动）：${a.name} ${a.preview?.slice(0, 120)}`) }
              continue
            }
            answered.add(a.requestId)
            const danger = DANGER.test(`${a.name} ${a.description}`)
            const keep = !danger && remember && Boolean(a.preview)
            await p.js(`window.flyingdraws.agent.approve(${JSON.stringify(a.requestId)}, ${!danger}, ${keep})`).catch(e => log({ label, event: 'approve-error', error: String(e) }))
            log({ label, event: danger ? 'reject' : keep ? 'approve-remember' : 'approve', name: a.name, description: a.description.slice(0, 600) })
            const why = (a.description.match(/未自动放行：[^\n]*/) || [''])[0]
            console.log(`${danger ? '拒绝' : keep ? '本任务内都允许' : '允许'}：${a.name} ${a.preview?.slice(0, 120) ?? ''} ${why}`)
          }
          const now = spent(HOME, PRICE)
          if (now.cost >= BUDGET && s.busy) {
            await p.js('window.flyingdraws.agent.cancel()').catch(() => undefined)
            log({ label, event: 'budget-stop', spent: now })
            console.log(`估算费用到达上限 ¥${BUDGET}，已停止本轮`)
          }
          if (!s.busy && run && run.status !== 'running' && run.id === runId) {
            const after = spent(HOME, PRICE)
            const summary = {
              label, status: run.status, seconds: Math.round((Date.parse(run.endedAt ?? new Date().toISOString()) - Date.parse(run.startedAt)) / 1000),
              wall: Math.round((Date.now() - t0) / 1000),
              cost: +(after.cost - before.cost).toFixed(3), calls: after.calls - before.calls, totalCost: +after.cost.toFixed(3), hitRate: +(after.hitRate * 100).toFixed(1),
              tools: run.tools.length, manualApprovals: run.approvals.filter(a => !a.autoApproved).length,
              autoApproved: run.tools.filter(t => t.autoApproved).map(t => `${t.name}:${t.autoApproved}`),
              changed: run.roundChanges ? run.roundChanges.files.map(f => `${f.status} ${f.path} +${f.additions} -${f.deletions}`) : run.roundChangesNote,
              preexisting: run.roundChanges?.preexisting, compare: run.compareImageId, warning: run.verificationWarning, error: run.error
            }
            log({ event: 'end', ...summary, reply: run.reply })
            console.log(JSON.stringify(summary, null, 1))
            console.log('--- 回复 ---\n' + run.reply)
            break
          }
        }
        break
      }
      case 'save-image': {
        const url = await p.js(`window.flyingdraws.agent.image(${JSON.stringify(args[0])})`)
        writeFileSync(args[1], Buffer.from(url.split(',')[1], 'base64'))
        console.log('已保存', args[1])
        break
      }
      case 'shot': {
        await p.js('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
        await sleep(800)
        writeFileSync(args[0], Buffer.from(await p.js('window.flyingdraws.captureWindow()'), 'base64'))
        console.log('已截图', args[0])
        break
      }
      case 'review': {
        const [runId, verdict, ...note] = args
        await p.js(`window.flyingdraws.agent.review(${JSON.stringify(runId)}, ${JSON.stringify(verdict)}, ${JSON.stringify(note.join(' '))})`)
        log({ event: 'review', runId, verdict, note: note.join(' ') })
        console.log('已记录核对结论', verdict)
        break
      }
      case 'spent': {
        const s = spent(HOME, PRICE)
        console.log(`累计 ¥${s.cost.toFixed(3)}（按日志估算），${s.calls} 次调用，缓存命中 ${(s.hitRate * 100).toFixed(1)}%`)
        break
      }
      default: console.log('未知命令', cmd); process.exitCode = 1
    }
  } finally {
    p?.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli()
}
