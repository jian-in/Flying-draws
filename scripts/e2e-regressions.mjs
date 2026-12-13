// 画板恢复、异步导入和学习进度。只使用临时画板、模拟 ACP 和本地 MCP。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchElectron, connectCdpPage, createMcpClient } from './lib/e2e-harness.mjs'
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
  await click('放到画布')
  await open('B')
  await until(() => js("document.querySelector('.fd-pdf-ready')?.innerText.includes('放回「A」')"), '保留裁图')
  await click('已裁好 3 张')
  await until(() => disk('A').elements.filter(e => e.type === 'frame').length === 3, '放回 A')
  assert.equal(disk('A').elements.filter(e => e.type === 'image').length, 3)
  assert.equal(disk('B').elements.length, 0)
  console.log('PASS PDF 切板后保留裁图并放回原板')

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
} finally {
  await mcp?.close()
  await app?.stop(page)
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
}
