// 画板恢复、异步导入和学习进度。只使用临时画板、模拟 ACP 和本地 MCP。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchElectron, connectCdpPage, createMcpClient, delay } from './lib/e2e-harness.mjs'
import { createMockAcpShims } from './lib/mock-acp-cli.mjs'

const home = mkdtempSync(join(tmpdir(), 'fd-regressions-'))
const file = board => join(home, 'boards', board + '.excalidraw')
const disk = board => JSON.parse(readFileSync(file(board), 'utf8'))
const bad = '{"type":"excalidraw","elements":[{"id":"oldDraft"'
mkdirSync(join(home, 'boards'))
writeFileSync(file('default'), bad)
const shims = createMockAcpShims(join(home, '_shims'))
let app, page, mcp
try {
  app = await launchElectron({ home, extraEnv: {
    ...shims.env, MOCK_ACP_LOG_FILE: join(home, 'logs.jsonl'), MOCK_ACP_STATE_FILE: join(home, 'state-acp.json')
  } })
  page = await connectCdpPage(app.debugPort)
  const { js, until, click, clickSelector, fillInput } = page
  const board = () => js('document.querySelector(".fd-board-select")?.value')
  await until(() => js('!!window.__flyingdrawsApi && document.readyState==="complete" && !document.documentElement.hasAttribute("data-fd-loading")'), '画布载入')
  const draft = await board()
  assert.match(draft, /^恢复草稿-/)
  mcp = await createMcpClient({ home, debugPort: app.debugPort })
  const call = async (method, args) => {
    const res = await mcp.call(method, args)
    assert.ok(!res.isError, mcp.textOf(res).slice(0, 300))
    return res
  }
  const open = board => call('canvas_open', { board, background: true })
  const checkOriginal = () => assert.equal(readFileSync(file('default'), 'utf8'), bad)
  await call('canvas_draw', { ops: [{ op: 'add_node', id: 'note', label: '恢复后新笔迹' }] })
  await clickSelector('.fd-new-board')
  await fillInput('input[placeholder*="login-flow"]', 'B')
  await js("document.querySelector('input[placeholder*=login-flow]').closest('.fd-modal').querySelector('button:last-of-type').click()")
  await until(async () => await board() === 'B', '从草稿新建 B')
  checkOriginal()
  assert.ok(disk(draft).elements.length)
  await call('canvas_delete', { board: draft })
  const drop = (name, type, bytes) => js(`(() => {
    window.confirm = () => true
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File([Uint8Array.from(atob("${bytes.toString('base64')}"), c => c.charCodeAt(0))], "${name}", { type: "${type}" }))
    document.querySelector('.excalidraw canvas').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }))
    return true
  })()`)
  const example = JSON.parse(readFileSync('examples/architecture-sketch.excalidraw', 'utf8'))
  const shape = example.elements.find(e => e.type === 'rectangle')
  for (const [id, x] of [['alpha', 120], ['bravo', 500], ['bravo', 750]]) {
    const scene = { ...example, elements: [{ ...shape, id, boundElements: null, groupIds: [], version: 5,
      versionNonce: id === 'alpha' ? 51 : 52, x }] }
    await drop('scene.excalidraw', 'application/vnd.excalidraw+json', Buffer.from(JSON.stringify(scene)))
    // canvas_read 也会存盘，这里只观察文件和状态栏。
    await until(() => disk('B').elements[0]?.x === x, '同版本导入 ' + id)
    await until(() => js('!!document.querySelector(".fd-save-ok")'), '已保存')
  }
  const rejected = await mcp.call('canvas_delete', { board: 'B' })
  assert.match(mcp.textOf(rejected), /已保留当前画板/)
  await call('canvas_read', { image: 'never' })
  assert.equal(await board(), 'B')
  assert.equal(disk('B').elements[0].id, 'bravo')
  checkOriginal()
  await open('A')
  await open('B')
  await call('canvas_delete', { board: 'B' })
  assert.equal(await board(), 'A')
  checkOriginal()
  console.log('PASS 原件保留、草稿、同版本替换、删除失败和跳过坏板')

  await drop('sample.pdf', 'application/pdf', readFileSync('test/fixtures/study.pdf'))
  await click('自动识别例题')
  await until(() => js("document.querySelector('.fd-pdf-modal')?.innerText.includes('已识别 3 道')"), 'PDF 识别 3 题')
  // 先切走再确认：反过来的话，裁得快时图已经放进 A 了，就不会有「放回」
  await open('B')
  await click('放到画布')
  await until(() => js("document.querySelector('.fd-pdf-ready')?.innerText.includes('放回「A」')"), '保留裁图')
  await click('已裁好 3 张')
  await until(() => disk('A').elements.filter(e => e.type === 'frame').length === 3, '放回 A')
  assert.equal(disk('A').elements.filter(e => e.type === 'image').length, 3)
  assert.equal(disk('B').elements.length, 0)
  console.log('PASS PDF 切板后保留裁图并放回原板')

  // 图片只在第一次交给主进程，之后存盘都靠它补齐：删掉一张、改两次名再撤销，文件里还得是原来那三张
  const pictures = () => Object.fromEntries(Object.values(disk('A').files).map(f => [f.id, f.dataURL]))
  const original = pictures()
  assert.equal(Object.keys(original).length, 3)
  await js(`(() => {
    const api = window.__flyingdrawsApi
    const all = api.getSceneElementsIncludingDeleted()
    const { id } = all.find(e => e.type === 'image')
    api.updateScene({ elements: all.map(e => e.id === id ? { ...e, isDeleted: true, version: e.version + 1, versionNonce: 1 } : e), captureUpdate: 'IMMEDIATELY' })
  })()`)
  await until(() => Object.keys(pictures()).length === 2, '删掉的题图不再占着文件')
  await call('canvas_rename', { board: 'A', new_board: 'A-改名' })
  await call('canvas_rename', { board: 'A-改名', new_board: 'A' })
  await js("document.querySelector('.excalidraw').focus()")
  for (const type of ['rawKeyDown', 'keyUp']) await page.cdp('Input.dispatchKeyEvent', { type, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 })
  await until(() => Object.keys(pictures()).length === 3, '撤销后题图回到文件里')
  assert.deepEqual(pictures(), original)
  console.log('PASS 删图、改名、撤销之后，题图一张不少、内容不变')

  // 用真的鼠标事件写一笔，写到一半时让 agent 去碰别的画板
  const strokes = () => disk('写字').elements.filter(e => e.type === 'freedraw')
  const mouse = (type, x, y) => page.cdp('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: type === 'mouseMoved' ? 0 : 1 })
  const write = async (y, midway) => {
    await js("window.__flyingdrawsApi.setActiveTool({ type: 'freedraw' })")
    // 页面忙的时候，按下会抢在工具生效之前，这一笔就成了框选
    await until(() => js("window.__flyingdrawsApi.getAppState().activeTool.type === 'freedraw'"), '切到画笔')
    await mouse('mousePressed', 500, y)
    for (let i = 1; i <= 40; i++) {
      await mouse('mouseMoved', 500 + i * 8, y + (i % 6) * 3)
      if (i === 20) await midway?.()
    }
    await mouse('mouseReleased', 821, y)
  }
  await open('写字')
  await call('canvas_draw', { ops: [{ op: 'add_node', id: 'first', label: '空画板上的第一个' }] })
  assert.equal(await js(`(() => {
    const api = window.__flyingdrawsApi, s = api.getAppState(), z = s.zoom.value
    const map = document.querySelector('.fd-minimap').getBoundingClientRect(), canvas = document.querySelector('.fd-canvas').getBoundingClientRect()
    return api.getSceneElements().some(e => {
      const x = (e.x + s.scrollX) * z + canvas.left, y = (e.y + s.scrollY) * z + canvas.top
      return x < map.right && x + e.width * z > map.left && y < map.bottom && y + e.height * z > map.top
    })
  })()`), false)
  await write(300)
  await until(() => strokes().length === 1, '没人打扰时的一笔')
  const whole = i => strokes()[i]?.width > 310
  assert.ok(whole(0))
  await write(420, async () => {
    await call('canvas_draw', { board: 'B', as: '后台', ops: [{ op: 'add_node', id: 'n', label: '后台画的' }] })
    const read = await call('canvas_read', { board: 'B', image: 'always' })
    assert.match(mcp.textOf(read), /「后台画的」/)
    assert.ok(read.content.some(c => c.type === 'image'))
  })
  await until(() => strokes().length === 2, '写到一半有人读写别的画板')
  assert.ok(whole(1))
  assert.equal(await board(), '写字')
  assert.ok(disk('B').elements.some(e => e.text === '后台画的'))
  assert.equal(await js("document.querySelector('.fd-toast')?.innerText"), '后台 在「B」画了新内容')
  let opening
  await write(540, async () => { opening = open('B'); await delay(300) })
  await opening
  assert.equal(await board(), 'B')
  assert.ok(whole(2))
  assert.ok(await js("window.__flyingdrawsApi.getSceneElements().some(e => e.text === '后台画的')"))
  console.log('PASS 写字时 agent 读写别的画板不切走画面，要打开别的画板也等松笔，笔迹都完整')

  // 用户正在画布上：别的画板要他表态时只提示；不在画布前：照旧切过去
  const focused = yes => js(`void (document.hasFocus = () => ${yes})`)
  await open('写字')
  await focused(true)
  await call('canvas_propose', { board: 'B', question: '这样行吗', ops: [{ op: 'add_node', id: 'p', label: '提议的' }] })
  assert.equal(await board(), '写字')
  await click('过去看看')
  await click('对，就这样')
  await until(() => disk('B').elements.some(e => e.text === '提议的' && e.customData.flyingdraws.layer === 'final'), '过去接受提议')
  await focused(false)
  await open('写字')
  await call('canvas_request', { board: 'B', prompt: '画一下' })
  assert.equal(await board(), 'B')
  await click('不画了')
  console.log('PASS 别的画板等用户回应：在画布上时给提示，不在时切过去')

  // 存盘失败（拿同名文件夹占住位置）后不用再动笔，占用解除就自己补上
  await open('写字')
  rmSync(file('写字'))
  mkdirSync(file('写字'))
  await write(660)
  await until(() => js("document.querySelector('.fd-save-error')?.innerText === '没存上，正在重试'"), '提示没存上')
  rmdirSync(file('写字'))
  await until(() => existsSync(file('写字')) && strokes().length === 4, '自己补存')
  await until(() => js('!!document.querySelector(".fd-save-ok")'), '恢复已保存')
  await open('A')
  await call('canvas_delete', { board: '写字' })
  console.log('PASS 存盘失败后自己重试，笔迹没有丢')

  await click('内置 Agent')
  await until(() => js('!!document.querySelector(".fd-engine-switch")'), '代理面板')
  await js("[...document.querySelectorAll('.fd-engine-switch [role=tab]')].find(b=>b.textContent.includes('ACP')).click()")
  const state = () => js('window.flyingdraws.agent.state()')
  const ready = async () => {
    const s = await state()
    return s.engine === 'acp' && s.connection === 'ready' && s.workspace
  }
  const cwd = await until(ready, 'ACP 就绪')
  const input = '.fd-agent-composer textarea'
  const goal = () => js(`document.querySelector('${input}')?.value`)
  await fillInput(input, '只改 A 的标题')
  await open('B')
  await until(async () => await ready() && (await state()).workspace !== cwd, 'B 独立目录')
  assert.equal(await goal(), '')
  await clickSelector('.fd-agent-new')
  await open('A')
  await until(async () => (await ready()) === cwd && (await goal()) === '只改 A 的标题', 'A 目录和草稿恢复')
  await call('canvas_rename', { board: 'A', new_board: 'renamed' })
  await until(async () => await board() === 'renamed' && await goal() === '只改 A 的标题', '改名保留未发草稿')
  await call('canvas_rename', { board: 'renamed', new_board: 'A' })
  await until(async () => await board() === 'A' && (await ready()) === cwd, '改名还原')
  console.log('PASS ACP 跨板草稿和目录恢复、改名')

  const draw = op => call('canvas_draw', { base_version: disk('A').flyingdraws.version, ops: [op] })
  await draw({ op: 'grade_steps', x: 500, frame: 'F1', steps: [{ y: 200, latex: '?', verdict: 'unclear' }] })
  assert.ok(disk('A').elements.some(e => e.customData?.flyingdraws?.grade))
  await clickSelector('.fd-more')
  await click('题册')
  await until(() => js("document.querySelectorAll('.fd-pidx-row').length === 3"), '题册')
  const count = () => js("document.querySelectorAll('.fd-pidx-badge.is-explained').length")
  assert.equal(await count(), 0)
  await clickSelector('.fd-pidx-start')
  await until(() => js("document.querySelector('.fd-pidx-notice')?.innerText.includes('未写入讲解')"), '纯文字回复停止连讲', 30000)
  assert.equal(await count(), 0)
  assert.equal((await state()).items.flatMap(i => i.runs).length, 1)
  console.log('PASS 批注和纯文字回复均不增加进度，只发一轮请求')

  await draw({ op: 'add_math', frame: 'F1', latex: '2+2=4' })
  await until(async () => await count() === 1, '正式讲解')
  await click('开始模考')
  await click('交卷')
  await clickSelector('.fd-exam-rate [data-rating="1"]')
  const review = () => disk('A').elements.find(e => e.type === 'frame' && e.customData?.flyingdraws?.review)?.customData.flyingdraws.review
  await until(() => review()?.reps === 1, '模考评分存盘')
  assert.equal(review().due - review().last, 600000)
  assert.equal(await js("document.querySelector('.fd-pidx-review-go').disabled"), true)
  await clickSelector('[data-frame-ref="F1"]')
  await click('遮住解答自测')
  await click('全部揭开')
  assert.equal(await js("!!document.querySelector('.fd-exam-rate')"), false)
  await clickSelector('.fd-selftest-rate [data-rating="3"]')
  await until(() => review()?.reps === 2, '提前复习存盘')
  assert.equal(review().lapses, 1)
  console.log('PASS 模考改分入口收起，10 分钟排期和手动提前自测可共存')

  // 在本次测试的专用目录建 Git 仓库，真实写入一个被忽略的文件。
  assert.ok(cwd.startsWith(home))
  execFileSync('git', ['init', '-q'], { cwd, windowsHide: true })
  writeFileSync(join(cwd, '.gitignore'), 'mock-edited.txt\n')
  await fillInput(input, 'WORKSPACE_EDIT')
  await click('开始执行')
  await until(() => js(`[...document.querySelectorAll('details.fd-agent-changes')].some(el =>
    el.textContent.includes('工具报告写入') && el.textContent.includes('mock-edited.txt') && el.textContent.includes('比对目录'))`), 'Git 忽略文件的写入说明')
  assert.match(readFileSync(join(cwd, 'mock-edited.txt'), 'utf8'), /added by mock acp/)
  console.log('PASS Git 忽略文件实际写入后仍显示文件名和比对目录')

  await until(async () => !(await state()).busy, '上一轮收尾')

  // A 的任务还在等审批就去 B 忙别的，B 上也跑过任务；回到 A 时，A 的结果图照样自动放上画布
  const lastRun = async b => (await state()).items.filter(i => i.board === b).flatMap(i => i.runs).at(-1)
  const finished = (b, label) => until(async () => !(await state()).busy && (await lastRun(b))?.status === 'completed', label, 20000)
  await fillInput(input, 'NEED_PERM RESULT_IMAGE 出一张结果图')
  await click('开始执行')
  await until(async () => (await lastRun('A'))?.approvals?.length, 'A 等审批')
  await open('B')
  let approved = 0
  await until(async () => {
    const waiting = (await lastRun('A')).approvals.find(a => !a.answered)
    if (waiting) {
      await js(`window.flyingdraws.agent.approve(${JSON.stringify(waiting.requestId)}, true)`)
      approved += 1
    }
    return approved === 2
  }, '批准 A 的两步操作')
  await finished('A', 'A 的任务在后台做完')
  await js("window.flyingdraws.agent.connect('B')")
  await until(ready, 'B 的代理就绪')
  await fillInput(input, '在 B 上说句话')
  await click('开始执行')
  await finished('B', 'B 的任务')
  await delay(5500)
  const results = () => disk('A').elements.filter(e => e.customData?.flyingdraws?.result).length
  assert.equal(results(), 0)
  await open('A')
  await until(() => results() === 1, 'A 的结果图自动上墙', 8000)
  console.log('PASS 人在别的画板时做完的任务，回来后结果图照样自动上墙')
  // 在页面里补一个图形，相当于用户刚画完一笔；离题目卡片远一些
  const addShape = id => `(() => {
    const api = window.__flyingdrawsApi
    const el = ${JSON.stringify({ ...shape, id, boundElements: null, groupIds: [], frameId: null, version: 1, versionNonce: 1, x: -3000, y: -3000 })}
    api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), el] })
  })()`
  const onDisk = id => disk('A').elements.some(e => e.id === id)
  await clickSelector('.fd-new-board')
  await fillInput('input[placeholder*="login-flow"]', 'A')
  // 画完马上点创建：那一笔已经排上自动存盘、还没到时间。只看文件，不读画布（读画布也会存盘）
  await js(`(async () => { ${addShape('before-create')}; await new Promise(r => setTimeout(r, 200)); document.querySelector('.fd-modal .fd-primary').click() })()`)
  await until(() => js("document.querySelector('.fd-modal .fd-error')?.innerText.includes('已存在')"), '同名新建报错')
  await until(() => onDisk('before-create'), '新建失败后照常存盘')
  await click('取消', { exact: true })
  console.log('PASS 新建同名画板失败，刚画的一笔没有丢')

  const version = () => disk('A').flyingdraws.version
  await js("[...document.querySelectorAll('.fd-filter button')].find(b => b.textContent.trim() === '我画的').click()")
  await call('canvas_read', { image: 'never' })
  const filtered = version()
  await call('canvas_read', { image: 'never' })
  await call('canvas_read', { image: 'never' })
  assert.equal(version(), filtered)
  await js("[...document.querySelectorAll('.fd-filter button')].find(b => b.textContent.trim() === '全部').click()")
  await call('canvas_read', { image: 'never' })
  assert.equal(version(), filtered)
  console.log('PASS 按作者筛选时反复读画布，版本号不空涨')

  await call('canvas_open', { board: 'A', title: '真题讲解', background: true })
  await until(() => js("document.querySelector('.fd-board-select').selectedOptions[0].textContent.startsWith('真题讲解')"), '当前画板换标题后页面跟着刷新')
  console.log('PASS 给当前画板换标题，页面马上显示')

  await js(addShape('before-rename'))
  await call('canvas_rename', { board: 'A', new_board: 'A-改名' })
  await until(() => js('!!document.querySelector(".fd-save-ok")'), '改名后回到已保存')
  assert.ok(disk('A-改名').elements.some(e => e.id === 'before-rename'))
  await call('canvas_rename', { board: 'A-改名', new_board: 'A', title: '真题讲解' })
  console.log('PASS 刚画完就被 agent 改名，笔迹在，状态不会停在保存中')

  // 三张卡片都讲过、都到期：复习第一张时把第二张的讲解删光，评分后应接着第三张
  for (const frame of ['F2', 'F3']) await draw({ op: 'add_math', frame, latex: '3+3=6' })
  await open('B')
  const scene = disk('A')
  const cards = scene.elements.filter(e => e.type === 'frame' && !e.isDeleted)
  cards.forEach((card, i) => {
    card.name = `复习题${i + 1}`
    card.customData = { ...card.customData, flyingdraws: { ...card.customData?.flyingdraws,
      review: { ...review(), last: Date.now() - 5 * 86_400_000, due: Date.now() - (10 - i) * 60_000 } } }
  })
  writeFileSync(file('A'), JSON.stringify(scene))
  await open('A')
  await click('开始今日复习（3 道）')
  const testing = name => until(() => js(`document.querySelector('.fd-selftest-label')?.innerText.includes('${name}')`), '自测 ' + name)
  await testing('复习题1')
  await js(`(() => {
    const api = window.__flyingdrawsApi
    api.updateScene({ elements: api.getSceneElementsIncludingDeleted().map(e =>
      e.frameId === ${JSON.stringify(cards[1].id)} && e.customData?.flyingdraws?.author === 'agent' ? { ...e, isDeleted: true, version: e.version + 1 } : e) })
  })()`)
  await click('全部揭开')
  await clickSelector('.fd-selftest-rate [data-rating="3"]')
  await testing('复习题3')
  console.log('PASS 连着复习时跳过没有讲解的卡片')

  // 画完马上退出：最后一笔也要落盘
  await js(addShape('before-quit'))
  await mcp.close()
  mcp = null
  await app.stop(page)
  app = page = null
  assert.ok(onDisk('before-quit'))
  console.log('PASS 画完马上退出，最后一笔已落盘')
} finally {
  await mcp?.close()
  await app?.stop(page)
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
