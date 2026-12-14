// 真 Electron + 真 Fuxi 内核 + 本机 SSE 假供应商。仅写隔离目录，不调用外部模型。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createIsolatedHome,
  resolveDebugPort,
  snapshotUserHome,
  verifyUserHomeUntouched
} from './lib/e2e-harness.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const userHomeBefore = snapshotUserHome()
const isolated = createIsolatedHome({ prefix: 'agent-e2e', baseDir: join(root, 'out') })
const home = isolated.home
const output = resolve(process.env.FLYINGDRAWS_E2E_OUT || join(root, 'out', 'e2e'))
await mkdir(home, { recursive: true })
await mkdir(output, { recursive: true })
await mkdir(join(home, 'agent'), { recursive: true })
await writeFile(join(home, 'agent', 'work-items.json'), JSON.stringify({ version: 1, items: [{
  id: 'moved-project', board: 'default', cwd: join(home, 'moved-away-project'), sessionId: 'old-session', title: '原项目（已移动）', runs: []
}] }))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
let stage = 'draw'
let calls = 0
const requests = []
const provider = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST') { res.writeHead(404).end(); return }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const images = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(block => block.type === 'image_url').length
    requests.push({ stage, images, text: JSON.stringify(body) })
    calls++
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (stage === 'hang') { res.write(': waiting\n\n'); return }
    // 说到一半就停住，不结束也不报错：插话要能把它打断
    if (stage === 'stall') { res.write(`data: ${JSON.stringify({ id: 'fd-test', choices: [{ index: 0, delta: { content: '先按原来的想法画一个圆，' }, finish_reason: null }] })}\n\n`); return }
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'fd-test', choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    if (['draw', 'read', 'execute', 'wait'].includes(stage) && calls === 1) {
      const remote = stage === 'read' ? 'canvas_read' : stage === 'wait' ? 'canvas_wait' : 'canvas_draw'
      const tool = body.tools?.find(tool => tool.function.description?.includes(`/${remote}:`))
      if (!tool) throw new Error(`没有注册 ${remote}`)
      const args = remote === 'canvas_wait' ? { board: 'default', as: 'Fuxi', timeout_s: 40 }
        : remote === 'canvas_read' ? { board: 'default', as: 'Fuxi', image: 'always' }
        : { board: 'default', as: 'Fuxi', ops: [{ op: 'add_node', id: 'result', label: stage === 'execute' ? '确认执行已通' : '内核接入已通' }] }
      send({ tool_calls: [{ index: 0, id: `call-${stage}`, type: 'function', function: { name: tool.function.name, arguments: JSON.stringify(args) } }] })
      send({}, 'tool_calls')
    } else {
      send({ content: stage === 'plan' ? '计划：读取画布结构；在空位新增结果节点；说明完成情况，等待确认执行。' : '## 工作区核对\n\n| 动作 | 结果 |\n|---|---|\n| `canvas_read` | **已完成** |\n\n[参考](https://example.org/) · [x](javascript:alert(1)) · <img src=x onerror=alert(1)>' })
      send({}, 'stop')
    }
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } })}\n\n`)
    res.end('data: [DONE]\n\n')
  } catch (error) { res.end(`data: ${JSON.stringify({ error: { message: String(error.message) } })}\n\n`) }
})
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve))
const providerPort = provider.address().port
const debugPort = await resolveDebugPort()
const relHome = relative(root, home)
const homeEnv = relHome && !relHome.startsWith('..') && !isAbsolute(relHome) ? relHome : home
const env = { ...process.env, FLYINGDRAWS_HOME: homeEnv, FLYINGDRAWS_DEBUG_PORT: String(debugPort), FLYINGDRAWS_TEST_HIDDEN: '1' }
delete env.ELECTRON_RUN_AS_NODE
const packaged = process.env.FLYINGDRAWS_E2E_APP
const bridgeRoot = packaged ? join(dirname(packaged), 'resources', 'app') : root
const electron = packaged || join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
const child = spawn(electron, packaged ? [] : [root], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
let diagnostics = ''
let launchError
child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-4000) })
child.once('error', error => { launchError = error })
let ws
let client
let js
const until = async (check, label, timeout = 20000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(100)
  }
  throw new Error(`等待超时：${label}`)
}
try {
  const page = await until(async () => {
    if (launchError || child.exitCode !== null || child.signalCode !== null) throw new Error(`应用启动失败：${launchError?.message || child.exitCode}\n${diagnostics}`)
    try { return (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find(page => page.type === 'page') } catch { return null }
  }, 'Electron 页面')
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise(resolve => ws.addEventListener('open', resolve))
  let serial = 0
  const pending = new Map()
  ws.addEventListener('message', event => {
    const reply = JSON.parse(event.data)
    const item = pending.get(reply.id)
    if (item) { clearTimeout(item.timer); pending.delete(reply.id); item.resolve(reply) }
  })
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial
    pending.set(id, { resolve, timer: setTimeout(() => { pending.delete(id); reject(new Error(`CDP 超时：${method}`)) }, 20000) })
    ws.send(JSON.stringify({ id, method, params }))
  })
  js = async expression => {
    let reply
    try { reply = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }) }
    catch (error) { throw new Error(`${error.message} · ${expression.slice(0, 85)}`) }
    if (reply.result?.exceptionDetails) throw new Error(reply.result.exceptionDetails.exception?.description || '页面执行失败')
    return reply.result?.result?.value
  }
  const click = async label => {
    const selector = `[...document.querySelectorAll('button')].find(b=>!b.disabled&&b.textContent.trim().startsWith(${JSON.stringify(label)}))`
    await until(() => js(`Boolean(${selector})`), `按钮 ${label}`)
    await js(`(${selector}).click()`)
  }
  const setPlanFirst = async checked => {
    await until(() => js(`Boolean(document.querySelector('.fd-agent-composer input[type=checkbox]:not(:disabled)'))`), '规划开关就绪')
    await js(`(() => { const e=document.querySelector('.fd-agent-composer input[type=checkbox]'); if(e.checked!==${checked}) e.click(); })()`)
    await until(() => js(`document.querySelector('.fd-agent-composer input[type=checkbox]').checked===${checked}`), '规划开关同步')
  }
  const fill = (label, text) => js(`(() => { const l=[...document.querySelectorAll('.fd-agent-settings label')].find(l=>l.textContent.trim().startsWith(${JSON.stringify(label)})); const e=l?.querySelector('input'); if(!e) throw Error('找不到输入框'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(text)}); e.dispatchEvent(new Event('input',{bubbles:true})); })()`)
  const goal = async text => {
    await until(() => js(`Boolean(document.querySelector('.fd-agent-composer textarea:not(:disabled)'))`), '任务输入框就绪')
    await js(`document.querySelector('.fd-agent-composer textarea').focus()`)
    await cdp('Input.insertText', { text })
  }
  const state = () => js('window.flyingdraws.agent.state()')
  const activeItem = async () => { const value = await state(); return value.items.find(item => item.id === value.activeItemId) }
  const finished = (afterId = null) => until(async () => {
    const s = await state()
    const run = s.items.find(item => item.id === s.activeItemId)?.runs.at(-1)
    return !s.busy && run && run.id !== afterId && run.status !== 'running' ? run : null
  }, '任务结束', 30000)
  await until(() => js('Boolean(window.__flyingdrawsApi)'), '画布 API')
  console.log('✔ 隔离画布页面就绪')
  await click('内置 Agent')
  await until(async () => (await state()).connection === 'ready', '内核就绪')
  assert.ok((await state()).workspaceWarning, '丢失工作目录时没有给出恢复提示')
  assert.equal((await state()).activeItemId, null)
  console.log('✔ Electron 与内置 Fuxi 初始化完成')
  await click('模型设置')
  const settingsField = label => `[...document.querySelectorAll('.fd-agent-settings label')].find(l=>l.textContent.trim().startsWith(${JSON.stringify(label)}))`
  const visionChecked = `document.querySelector('.fd-agent-settings input[type=checkbox]').checked`
  // 默认是已实测的 deepseek-flash 预设：只差密钥，看图默认打开
  await until(() => js(`Boolean(${settingsField('服务商')})`), '模型设置表单')
  assert.deepEqual(await js(`({ url: ${settingsField('服务地址')}.querySelector('input').value, model: ${settingsField('模型 ID')}.querySelector('input').value, vision: ${visionChecked} })`),
    { url: 'https://api.deepseek.com/v1', model: 'deepseek-flash', vision: true })
  const keyValue = `${settingsField('API Key')}.querySelector('input').value`
  const presetValue = `${settingsField('服务商')}.querySelector('select').value`
  const selectPreset = id => js(`(() => { const s=${settingsField('服务商')}.querySelector('select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,${JSON.stringify(id)}); s.dispatchEvent(new Event('change',{bubbles:true})); })()`)
  // 预设下把服务地址改到别的主机：已填的密钥清空，服务商不再显示为预设
  await fill('API Key', 'fd-should-be-cleared')
  await fill('服务地址', 'https://example.invalid/v1')
  await until(() => js(`${keyValue}==='' && ${presetValue}==='custom'`), '改主机后清空密钥')
  // 切回预设、填上密钥，再换成自定义：密钥和表单都清空，看图要用户自己勾
  await selectPreset('deepseek-flash')
  await fill('API Key', 'fd-should-be-cleared')
  await selectPreset('custom')
  await until(() => js(`!${visionChecked} && ${settingsField('模型 ID')}.querySelector('input').value==='' && ${keyValue}===''`), '切到自定义服务商')
  console.log('✔ 模型设置默认是 deepseek-flash 预设；换服务商或改主机都会清空密钥')
  await fill('配置名称', 'fd-test')
  await fill('服务地址', `http://127.0.0.1:${providerPort}/v1`)
  await fill('API Key', 'fd-e2e-not-a-real-key')
  await fill('模型 ID', 'fd-mock')
  await js(`document.querySelector('.fd-agent-settings input[type=checkbox]').click()`)
  await click('保存并使用')
  await until(async () => (await state()).vision && !(await state()).setupNeeded, '模型保存与切换')
  // 设置区（模型、工作目录、任务）能收起成一行摘要给对话让位置，状态记在本机，点摘要再展开
  await click('收起')
  await until(() => js(`Boolean(document.querySelector('.fd-agent-context-summary'))`), '设置区收起')
  assert.ok((await js(`document.querySelector('.fd-agent-context-summary').textContent`)).includes('fd-mock'), '收起后的摘要里应有当前模型')
  assert.equal(await js(`localStorage.getItem('fd:agent-context-collapsed')`), '1')
  assert.equal(await js(`Boolean(document.querySelector('.fd-agent-model-row'))`), false)
  await js(`document.querySelector('.fd-agent-context-summary').click()`)
  await until(() => js(`Boolean(document.querySelector('.fd-agent-model-row'))`), '设置区展开')
  assert.equal(await js(`localStorage.getItem('fd:agent-context-collapsed')`), '0')
  console.log('✔ 设置区可以收起成一行摘要再展开，状态记在本机')
  const sdk = path => pathToFileURL(join(root, 'node_modules/@modelcontextprotocol/sdk/dist/esm', path)).href
  const { Client } = await import(sdk('client/index.js'))
  const { StdioClientTransport } = await import(sdk('client/stdio.js'))
  client = new Client({ name: 'fd-agent-test', version: '1' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(bridgeRoot, 'out/bridge/index.js')], env, stderr: 'pipe' }))
  await client.callTool({ name: 'canvas_draw', arguments: { board: 'default', ops: [{ op: 'add_node', id: 'idea', label: '想法' }] } })
  await until(() => js(`Boolean(document.querySelector('.fd-agent-composer input[type=checkbox]'))`), '规划开关出现')
  assert.equal(await js(`document.querySelector('.fd-agent-composer input[type=checkbox]').checked`), false, '新打开时应默认直接执行，不先拟计划')
  await setPlanFirst(false)
  await goal('请在画布上新增一个结果节点')
  await click('开始执行')
  await until(() => js('Boolean(document.querySelector(".fd-agent-approval"))'), '工具审批')
  await click('本次允许')
  const first = await finished()
  assert.ok(['completed', 'unverified'].includes(first.status), first.error || first.status)
  assert.ok(requests.some(request => request.stage === 'draw' && request.images > 0), '首轮截图没有传入模型')
  await until(() => js(`[...document.querySelectorAll('.fd-agent-reply')].some(el =>
    el.querySelector('h2')?.textContent === '工作区核对' && el.querySelector('table td code')?.textContent === 'canvas_read'
    && el.querySelector('td strong')?.textContent === '已完成' && !el.textContent.includes('|---|')
    && el.querySelectorAll('a').length === 1 && el.querySelector('a[href="https://example.org/"][target="_blank"][rel="noopener noreferrer"]')
    && !el.querySelector('img') && el.textContent.includes('[x](javascript:alert(1))'))`), '回复显示 Markdown 标题和表格')
  const board = await client.callTool({ name: 'canvas_read', arguments: { image: 'never' } })
  assert.match(JSON.stringify(board), /内核接入已通/)
  const session = (await activeItem()).sessionId
  assert.notEqual(session, 'old-session')
  console.log('✔ 界面保存模型、首轮图片、审批及画布回填完成')
  stage = 'read'; calls = 0
  await goal('请读取当前画布图片并说明结构')
  await click('开始执行')
  await until(() => js('Boolean(document.querySelector(".fd-agent-approval"))'), '读取画布审批')
  await click('本次允许')
  const second = await finished()
  assert.ok(['completed', 'unverified'].includes(second.status), second.error || second.status)
  const reads = requests.filter(request => request.stage === 'read')
  assert.ok(reads.length >= 2 && reads.at(-1).images > reads[0].images, 'MCP 图像没有进入后续模型请求')
  assert.equal((await activeItem()).sessionId, session)
  assert.notEqual(first.taskId, second.taskId)
  await until(() => js('Boolean(document.querySelector(".fd-agent-result-image img"))'), '工具结果图片预览')
  await js(`(() => { const api=window.__flyingdrawsApi; const first=api.getSceneElements()[0]; api.updateScene({elements:[...api.getSceneElementsIncludingDeleted(),{...first,id:'deleted-for-test',boundElements:[],isDeleted:true,x:100000,y:100000}]}); })()`)
  await click('我画的')
  await click('放到画布')
  await until(() => js('window.__flyingdrawsApi.getSceneElements().some(e=>e.type==="image")'), '结果图片回到画布')
  assert.equal(await js(`window.__flyingdrawsApi.getSceneElementsIncludingDeleted().some(e=>e.id==='deleted-for-test'&&e.isDeleted)`), true)
  assert.equal(await js(`window.__flyingdrawsApi.getSceneElements().filter(e=>e.customData?.flyingdraws?.author==='agent').every(e=>e.opacity===0&&e.locked)`), true)
  assert.equal(await js(`window.__flyingdrawsApi.getSceneElements().filter(e=>e.type==='image').every(e=>e.y<10000)`), true)
  await click('全部')
  console.log('✔ Completed 后同会话新任务及 MCP 图片回传完成')
  stage = 'plan'; calls = 0
  await setPlanFirst(true)
  await goal('先规划，再在画布上增加确认结果')
  await click('拟定计划')
  const planned = await finished(second.id)
  assert.equal(planned.status, 'planned', planned.error || planned.status)
  stage = 'execute'; calls = 0
  await click('确认并执行')
  await until(() => js('Boolean(document.querySelector(".fd-agent-approval"))'), '计划执行审批')
  await click('本次允许')
  assert.ok(['completed', 'unverified'].includes((await finished(planned.id)).status))
  console.log('✔ 计划确认和控制器执行完成')
  stage = 'hang'; calls = 0
  await setPlanFirst(false)
  await goal('保持等待以验证停止')
  await click('开始执行')
  await until(() => Promise.resolve(requests.some(request => request.stage === 'hang')), '等待中的请求')
  const refusedRename = await client.callTool({ name: 'canvas_rename', arguments: { board: 'default', new_board: 'during-run' } })
  assert.equal(refusedRename.isError, true)
  assert.match(JSON.stringify(refusedRename), /先停止该画板/)
  // 模型一直不回话：45 秒内不提示，之后输入框上方出现「没有输出」的提示，停止后提示消失
  const quietText = 'document.querySelector(".fd-agent-quiet")?.textContent ?? ""'
  assert.equal(await js(quietText), '')
  const quiet = await until(() => js(quietText), '长时间没输出的提示', 70000)
  assert.match(quiet, /已经 \d+ 秒没有输出，可能在等模型回复或在后台重试。/)
  // 提示在输入框上方，不用滚动也看得到
  assert.equal(await js(`(() => { const hint = document.querySelector('.fd-agent-quiet').getBoundingClientRect(); return hint.height > 0 && hint.top >= 0 && hint.bottom <= window.innerHeight })()`), true)
  // 隐藏的测试窗口不重绘，captureWindow 会拿到旧帧；CDP 截图会现画一帧
  const quietShot = await cdp('Page.captureScreenshot', { format: 'png' })
  await writeFile(join(output, 'agent-quiet.png'), Buffer.from(quietShot.result.data, 'base64'))
  await click('停止')
  const cancelled = await finished()
  assert.equal(cancelled.status, 'cancelled')
  await until(async () => (await js(quietText)) === '', '停止后提示消失')
  console.log('✔ 长时间没输出会提示，停止后提示消失')
  console.log('✔ 停止请求完成，模型调用全部来自本机假供应商')
  stage = 'resume'; calls = 0
  await goal('继续原任务，说明当前结果')
  await click('继续原任务')
  const resumed = await finished(cancelled.id)
  assert.ok(['completed', 'unverified'].includes(resumed.status), resumed.error || resumed.status)
  assert.equal(resumed.taskId, cancelled.taskId)
  await client.callTool({ name: 'canvas_rename', arguments: { board: 'default', new_board: 'agent-history-check' } })
  assert.equal((await activeItem()).board, 'agent-history-check')
  await client.callTool({ name: 'canvas_rename', arguments: { board: 'agent-history-check', new_board: 'default' } })
  assert.equal((await activeItem()).board, 'default')
  console.log('✔ 显式续接保留原task，画板重命名保留任务归属，运行时禁止改名')
  // 运行中插话：输入框照常能打字，Enter 打断正在输出的回复。内核有 run.steer 就留在同一轮；旧内核停下这一轮再续接原任务
  stage = 'stall'; calls = 0
  await goal('画一个圆')
  await click('开始执行')
  await until(() => js(`document.querySelector('.fd-agent-draft')?.textContent.includes('先按原来的想法')`), '回复说到一半')
  const interrupting = (await activeItem()).runs.at(-1)
  await goal('改成方的')
  await until(() => js(`[...document.querySelectorAll('.fd-agent-actions button')].map(b=>b.textContent.trim()).join('|')==='停止|插话 ↗'`), '停止和插话按钮')
  const typingShot = await cdp('Page.captureScreenshot', { format: 'png' })
  await writeFile(join(output, 'agent-interject-typing.png'), Buffer.from(typingShot.result.data, 'base64'))
  stage = 'steer'; calls = 0
  const steerAt = Date.now()
  for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
  const steered = await until(async () => {
    const run = (await activeItem()).runs.at(-1)
    return !(await state()).busy && run.status !== 'running' && (run.id !== interrupting.id || run.status !== 'cancelled') ? run : null
  }, '插话后完成', 30000)
  assert.ok(Date.now() - steerAt < 10000, '插话后没有及时打断')
  const sameRound = steered.id === interrupting.id
  if (!sameRound) assert.deepEqual([steered.mode, (await activeItem()).runs.at(-2).status], ['resume', 'cancelled'])
  assert.equal(steered.taskId, interrupting.taskId)
  assert.ok(['completed', 'unverified'].includes(steered.status), steered.error || steered.status)
  const steerRequest = requests.find(request => request.stage === 'steer')
  assert.ok(steerRequest.text.includes('原来的要求：「画一个圆」') && steerRequest.text.includes('改成方的') && steerRequest.images > 0, '打断后的请求应带上原来的要求、新话和当前画面')
  if (sameRound) assert.ok(steerRequest.text.includes('先按原来的想法画一个圆'), '说到一半的回复应留在对话里')
  if (sameRound) await until(() => js(`(() => {
    const parts = [...document.querySelector('.fd-agent-run:last-child').querySelectorAll('.fd-agent-reply, .fd-agent-said')].map(e => e.textContent)
    return parts.length === 3 && parts[0].includes('先按原来的想法') && parts[1] === '改成方的' && parts[2].includes('工作区核对')
  })()`), '插话显示在被打断的位置')
  assert.equal(await js(`document.querySelector('.fd-agent-composer textarea').value`), '', '发出后输入框应清空')
  const steerShot = await cdp('Page.captureScreenshot', { format: 'png' })
  await writeFile(join(output, 'agent-interject.png'), Buffer.from(steerShot.result.data, 'base64'))
  console.log(`✔ 运行中插话能打断正在输出的回复，${sameRound ? '留在同一轮继续' : '旧内核停下这一轮后续接原任务'}`)
  // YOLO：开启后整轮不再出现审批，侧栏显示红色标识；关掉后恢复询问
  await js(`window.flyingdraws.agent.setApprovalMode('full-access')`)
  assert.equal((await state()).approvalMode, 'full-access')
  await until(() => js(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'YOLO · 开')`), 'YOLO 标识')
  stage = 'draw'; calls = 0
  await setPlanFirst(false)
  await goal('YOLO 下在画布上新增一个结果节点')
  await click('开始执行')
  const yoloRun = await finished(steered.id)
  assert.ok(['completed', 'unverified'].includes(yoloRun.status), yoloRun.error || yoloRun.status)
  assert.equal(yoloRun.approvals.length, 0, 'YOLO 下不应出现审批')
  // 画布工具正在跑的时候点停止：内核会丢掉那条连接，下一轮要能自己重新连上
  stage = 'wait'; calls = 0
  await goal('等我在画布上操作')
  await click('开始执行')
  await until(async () => (await activeItem()).runs.at(-1).tools.some(tool => tool.status === 'running'), '画布工具运行中')
  await delay(500)
  await click('停止')
  const stoppedRun = await finished(yoloRun.id)
  assert.equal(stoppedRun.status, 'cancelled')
  stage = 'draw'; calls = 0
  await goal('停止之后再画一个结果节点')
  await click('继续原任务')
  const redrawn = await finished(stoppedRun.id)
  assert.ok(['completed', 'unverified'].includes(redrawn.status), redrawn.error || redrawn.status)
  assert.deepEqual(redrawn.tools.map(tool => tool.status), ['completed'], '停止过画布工具之后，下一轮应能照常使用画布')
  console.log('✔ 停止正在运行的画布工具后，下一轮仍能使用画布')
  await js(`window.flyingdraws.agent.setApprovalMode('auto-safe')`)
  stage = 'draw'; calls = 0
  await goal('关掉 YOLO 后再新增一个结果节点')
  await click('开始执行')
  await until(() => js('Boolean(document.querySelector(".fd-agent-approval"))'), '关掉 YOLO 后恢复审批')
  await click('本次允许')
  const asked = await finished(redrawn.id)
  assert.ok(['completed', 'unverified'].includes(asked.status))
  // 等审批时插话：卡片收起，按新话继续，不能记成用户拒绝了操作
  stage = 'draw'; calls = 0
  await goal('再画一个节点')
  await click('开始执行')
  await until(() => js('Boolean(document.querySelector(".fd-agent-approval"))'), '等审批')
  stage = 'steer'; calls = 0
  await goal('先别画，说说现状')
  await click('插话')
  const talked = await finished(asked.id)
  assert.ok(['completed', 'unverified'].includes(talked.status), talked.error || talked.status)
  assert.equal(await js('Boolean(document.querySelector(".fd-agent-approval"))'), false, '插话后审批卡片应收起')
  assert.ok(!JSON.stringify(talked.outcome?.unverified ?? []).includes('refused'), '插话不应记成拒绝操作')
  console.log('✔ 等审批时插话会收起卡片继续，不记成拒绝')
  console.log('✔ YOLO 开启后整轮无审批，关闭后恢复询问')
  await js(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
  // 本机 Fuxi 的全机规则（%APPDATA%\fuxi\AGENTS.md，供用户单独使用的 Fuxi）不能带进 Flying draws 的会话
  const machineRule = process.platform === 'win32' && process.env.APPDATA ? join(process.env.APPDATA, 'fuxi', 'AGENTS.md') : null
  if (machineRule && existsSync(machineRule)) {
    const probes = readFileSync(machineRule, 'utf8').split(/\r?\n/).map(line => line.trim()).filter(line => line.length >= 12 && !/["\\<>`]/.test(line)).slice(0, 5).map(line => line.slice(0, 40))
    assert.ok(probes.length, '全机规则里找不到可用来比对的行')
    const leaked = requests.filter(request => probes.some(probe => request.text.includes(probe)))
    assert.equal(leaked.length, 0, `全机规则被带进了 ${leaked.length} 次模型请求`)
    console.log(`✔ 本机 Fuxi 全机规则没有进入会话（比对 ${probes.length} 行 × ${requests.length} 次请求）`)
  }
  const shot = await js('window.flyingdraws.captureWindow()')
  await writeFile(join(output, 'agent.png'), Buffer.from(shot, 'base64'))
  await js(`window.__flyingdrawsApi.updateScene({appState:{theme:'dark'}})`)
  await delay(250)
  const dark = await js('window.flyingdraws.captureWindow()')
  await writeFile(join(output, 'agent-dark.png'), Buffer.from(dark, 'base64'))
  await writeFile(join(output, 'agent-report.json'), JSON.stringify({ passed: true, requests: requests.length, images: requests.map(request => request.images), externalModels: false }, null, 2))
  console.log(`✔ 截图：${join(output, 'agent.png')}`)
} finally {
  await client?.close().catch(() => undefined)
  if (js) await js('window.flyingdraws.agent.cancel()').catch(() => undefined)
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: 999999, method: 'Browser.close' }))
  await Promise.race([new Promise(resolve => child.once('close', resolve)), delay(7000)])
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    if (process.platform === 'win32') await new Promise(resolve => execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, resolve))
    else child.kill()
  }
  ws?.close()
  provider.closeAllConnections()
  await new Promise(resolve => provider.close(resolve))
  await isolated.cleanup()
  verifyUserHomeUntouched(userHomeBefore)
}
