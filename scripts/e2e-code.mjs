// 编程模式端到端：隔离实例 + 一个真的 React 小项目（test/fixtures/code-demo），开发服务用本仓库的 Vite 起。不调用模型。
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchElectron, connectCdpPage, createMcpClient, delay } from './lib/e2e-harness.mjs'
import { createMockAcpShims } from './lib/mock-acp-cli.mjs'

const root = resolve('.')
const home = mkdtempSync(join(tmpdir(), 'fd-code-'))
const demo = join(home, '任务清单')
cpSync('test/fixtures/code-demo', demo, { recursive: true })
// 借本仓库装好的 react 和 vite：目录联接过去，不用另装依赖
mkdirSync(join(demo, 'node_modules'))
for (const name of ['react', 'react-dom', 'scheduler', 'vite', '@vitejs']) symlinkSync(join(root, 'node_modules', name), join(demo, 'node_modules', name), 'junction')
mkdirSync(join(demo, 'node_modules', '.bin'))
writeFileSync(join(demo, 'node_modules', '.bin', 'vite'), `#!/bin/sh\nexec node "${join(root, 'node_modules/vite/bin/vite.js').replaceAll('\\', '/')}" "$@"\n`, { mode: 0o755 })
writeFileSync(join(demo, 'node_modules', '.bin', 'vite.cmd'), `@node "${join(root, 'node_modules/vite/bin/vite.js')}" %*\r\n`)
writeFileSync(join(demo, 'vite.config.mjs'), `import react from '@vitejs/plugin-react'
export default { plugins: [react()], server: { port: 5187, host: '127.0.0.1', fs: { strict: false } }, cacheDir: '.vite-cache' }\n`)
writeFileSync(join(demo, '.gitignore'), 'node_modules\n.vite-cache\n')

const shots = process.env.FD_SHOTS
const shims = createMockAcpShims(join(home, '_shims'))
let app, page, mcp
const done = []
const pass = (text) => { done.push(text); console.log('PASS ' + text) }
try {
  app = await launchElectron({ home, extraEnv: { ...shims.env, MOCK_ACP_LOG_FILE: join(home, 'logs.jsonl'), MOCK_ACP_STATE_FILE: join(home, 'state-acp.json') } })
  page = await connectCdpPage(app.debugPort)
  const { js, until, click, clickSelector, fillInput } = page
  const shoot = async (name) => {
    if (!shots) return
    await js('window.flyingdraws.captureWindow().then(() => 1)')
    await delay(1200)
    writeFileSync(join(shots, name + '.png'), Buffer.from(await js('window.flyingdraws.captureWindow()'), 'base64'))
  }
  const text = (selector) => js(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`)
  const scene = () => js('window.__flyingdrawsApi.getSceneElements().map(e => ({ id: e.id, type: e.type, x: e.x, y: e.y, w: e.width, h: e.height, text: e.text ?? e.name ?? null, frameId: e.frameId, fd: { ...e.customData?.flyingdraws, page: e.customData?.flyingdraws?.page ? { title: e.customData.flyingdraws.page.title, count: e.customData.flyingdraws.page.elements.length } : undefined } }))')
  await until(() => js('!!window.__flyingdrawsApi && !document.documentElement.hasAttribute("data-fd-loading")'), '画布载入')

  // 默认学习模式；切到编程模式，题册和导入 PDF 收起来，左边出现项目面板
  assert.equal(await js(`document.querySelector('.fd-mode-switch [aria-checked=true]').innerText`), '学习')
  assert.ok(!(await js(`!!document.querySelector('.fd-proj')`)))
  await click('编程')
  await until(() => js(`!!document.querySelector('.fd-proj-start')`), '项目面板')
  await clickSelector('.fd-more')
  const menu = await js(`[...document.querySelectorAll('.fd-more-menu button, [role=menuitem]')].map(b => b.innerText).join('|')`)
  assert.ok(menu.includes('项目面板') && !menu.includes('题册') && !menu.includes('导入 PDF'), menu)
  await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  const file = (board) => join(home, 'boards', board + '.excalidraw')
  await until(() => JSON.parse(readFileSync(file('default'), 'utf8')).flyingdraws.mode === 'code', '模式落盘')
  await shoot('code-1-empty')
  pass('默认学习模式，切到编程模式后入口各归各的，模式跟着画板存下来')

  // 选项目文件夹：系统对话框弹不了，替它把路径交进去，其余照走界面
  await js(`window.flyingdraws.project.choose(${JSON.stringify(demo)}).then(() => 1)`)
  await click('学习')
  await until(() => js(`!document.querySelector('.fd-proj')`), '切回学习')
  await click('编程')
  await until(async () => (await text('.fd-proj-title')) === '任务清单', '项目载入')
  assert.match(await js(`document.querySelector('.fd-proj input[type=search]').placeholder`), /共 \d+ 个/)
  await until(() => js(`window.__flyingdrawsApi.getAppState().width === document.querySelector('.excalidraw').clientWidth`), '画布量到面板打开后的宽度')
  await click('把项目地图画到画布')
  await until(async () => (await scene()).some((e) => e.fd.map), '项目地图')
  const map = await scene()
  const frame = map.find((e) => e.fd.map)
  const files = map.filter((e) => e.fd.file).map((e) => e.fd.file)
  assert.deepEqual([...files].sort(), ['index.html', 'src/App.jsx', 'src/app.css', 'src/components/FilterBar.jsx', 'src/components/TaskCard.jsx', 'src/main.jsx'])
  assert.equal(frame.text, '项目地图 · 任务清单')
  assert.equal(map.filter((e) => e.type === 'arrow').length, 5)
  await until(() => js(`[...document.querySelectorAll('.fd-proj-file.is-drawn')].some(b => b.innerText.includes('App.jsx'))`), '目录里标出已经在画布上的')
  await until(() => js(`(() => { const a = window.__flyingdrawsApi, s = a.getAppState(), z = s.zoom.value, f = a.getSceneElements().find(e => e.customData?.flyingdraws?.map); const x = (f.x + s.scrollX) * z; return x >= 0 && x + f.width * z <= s.width })()`), '整张地图在视野里', 8_000)
  await shoot('code-2-map')
  // 重画：还是一张，放在原处；用户画在上面的留着
  await js(`(() => { const a = window.__flyingdrawsApi, f = a.getSceneElements().find(e => e.customData?.flyingdraws?.map); const n = a.getSceneElements().find(e => e.type === 'rectangle');
    a.updateScene({ elements: [...a.getSceneElements(), { ...n, id: 'mine', customData: undefined, boundElements: null, frameId: f.id, x: f.x + 10, y: f.y + 10 }] }) })()`)
  await click('重画项目地图')
  await until(async () => { const now = (await scene()).filter((e) => e.fd.map); return now.length === 1 && now[0].id !== frame.id }, '重画地图')
  const again = await scene()
  assert.deepEqual([again.find((e) => e.fd.map).x, again.find((e) => e.fd.map).y], [frame.x, frame.y])
  assert.equal(again.filter((e) => e.fd.file).length, 6)
  assert.ok(again.some((e) => e.id === 'mine'))
  await js(`window.__flyingdrawsApi.updateScene({ elements: window.__flyingdrawsApi.getSceneElements().filter(e => e.id !== 'mine') })`)
  pass('项目地图：入口、组件和样式连好线；重画换掉旧的，用户画的留着')

  // 目录里没上图的文件点一下放到画布
  await fillInput('.fd-proj input[type=search]', 'package')
  await js(`[...document.querySelectorAll('.fd-proj-file')].find(b => b.innerText.includes('package.json')).click()`)
  await until(async () => (await scene()).some((e) => e.fd.file === 'package.json'), '单个文件上画布')
  await fillInput('.fd-proj input[type=search]', '')
  pass('目录里找文件，点一下放到画布')

  // 起开发服务，认出网址后自动打开页面
  await click('启动', { exact: true })
  await until(async () => (await js('window.flyingdraws.page.state()')).title === '任务清单', '开发服务起来并打开页面', 60_000)
  const state = await js('window.flyingdraws.page.state()')
  assert.deepEqual([state.url, state.error], ['http://127.0.0.1:5187/', null])
  await until(async () => /npm run dev 在跑/.test(await text('.fd-proj')), '面板显示在跑')
  await delay(500)
  await click('拍到画布')
  await until(async () => (await scene()).some((e) => e.fd.page), '页面上画布', 20_000)
  const v1 = (await scene()).find((e) => e.fd.page)
  assert.deepEqual([v1.fd.page.title, v1.fd.imageMeta.url, v1.fd.imageMeta.tool], ['任务清单', 'http://127.0.0.1:5187/', 'page_shot'])
  assert.ok(v1.fd.page.count > 15, `记下了 ${v1.fd.page.count} 个元素`)
  const [scale, els] = await js(`(() => { const e = window.__flyingdrawsApi.getSceneElements().find(e => e.id === ${JSON.stringify(v1.id)}); return [e.width / e.customData.flyingdraws.imageMeta.naturalWidth, e.customData.flyingdraws.page.elements] })()`)
  const add = els.find((e) => e.text === '新建任务')
  assert.equal(add.component, 'App')
  assert.match(add.source, /^src\/App\.jsx:1[789]$/)
  assert.ok(els.some((e) => e.component === 'TaskCard' && e.root && /^src\/components\/TaskCard\.jsx:\d+$/.test(e.source)), '组件最外层标出来')
  await click('拍到画布')
  await delay(1500)
  assert.equal((await scene()).filter((e) => e.fd.page).length, 1, '同一屏不重复放')
  pass('启动开发服务后自动打开页面，拍下的每个元素都知道是哪个组件、哪一行')

  // 圈一下：画布上标出圈到了什么，canvas_read 里也写着
  const ring = { x: v1.x + (add.x - 14) * scale, y: v1.y + (add.y - 12) * scale, w: (add.w + 28) * scale, h: (add.h + 24) * scale }
  await js(`(() => { const a = window.__flyingdrawsApi, r = ${JSON.stringify(ring)}, pts = Array.from({ length: 40 }, (_, i) => { const t = -2 + i / 39 * 6.5; return [r.w / 2 * Math.cos(t), r.h / 2 * Math.sin(t)] })
    const [x0, y0] = pts[0]
    a.updateScene({ elements: [...a.getSceneElements(), { id: 'ring', type: 'freedraw', x: r.x + r.w / 2 + x0, y: r.y + r.h / 2 + y0, width: r.w, height: r.h, angle: 0, strokeColor: '#e03131', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 1, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: Date.now(), link: null, locked: false, points: pts.map(([x, y]) => [x - x0, y - y0]), pressures: [], simulatePressure: true, lastCommittedPoint: null }] }) })()`)
  await until(async () => /「新建任务」按钮 · App\.jsx:1[789]/.test(await text('.fd-page-tag')), '圈画标注')
  await js(`window.__flyingdrawsApi.updateScene({ appState: { selectedElementIds: { ${JSON.stringify(v1.id)}: true } } })`)
  await until(async () => (await js(`[...document.querySelectorAll('.fd-page-outline span')].map(e => e.innerText)`)).includes('TaskCard'), '组件轮廓')
  await js(`window.__flyingdrawsApi.scrollToContent(window.__flyingdrawsApi.getSceneElements().find(e => e.id === ${JSON.stringify(v1.id)}), { fitToViewport: true, viewportZoomFactor: 0.8 })`)
  await delay(700)
  await shoot('code-3-circle')
  mcp = await createMcpClient({ home, debugPort: app.debugPort, name: 'claude-code' })
  const read = mcp.textOf(await mcp.call('canvas_read', { image: 'never' }))
  assert.match(read, /圈选原图像素区域 .*，对应 <button\.add>「新建任务」（组件 App，src\/App\.jsx:1[789]）/)
  assert.match(read, /「App\.jsx」矩形，文件 src\/App\.jsx/)
  pass('圈住按钮，画布标出元素和源码行，外部代理读画布也看得到')

  // 改了代码点重拍：热更新后的样子排在右边；没改过就说没变化
  await click('重拍对照')
  await until(async () => /一模一样/.test(await text('.fd-toast')), '没变化', 30_000)
  pass('没改过就重拍：告诉你没有变化')

  // 发给内置代理（模拟的）：它收到圈住的元素和源码位置，在项目文件夹里改；改完画布自动重拍，排在右边并标出原来圈的地方
  const css = join(demo, 'src', 'app.css')
  await js(`window.__flyingdrawsApi.updateScene({ appState: { selectedElementIds: {} } })`)
  await js(`window.flyingdraws.agent.setEngine('acp', 'default').then(() => 1)`)
  await click('内置 Agent')
  await until(async () => { const s = await js('window.flyingdraws.agent.state()'); return s.connection === 'ready' && s.engine === 'acp' }, '代理就绪', 30_000)
  assert.equal(resolve((await js('window.flyingdraws.agent.state()')).workspace).toLowerCase(), resolve(demo).toLowerCase(), '代理直接在选好的项目文件夹里干活')
  await fillInput('.fd-agent-composer textarea', '按钮太淡了 PAGE_EDIT:#b9c7e8=>#2f6fed')
  await clickSelector('.fd-agent-actions .fd-agent-primary')
  await until(async () => (await scene()).filter((e) => e.fd.page).length === 2, '改完自动重拍上画布', 40_000)
  const run = (await js('window.flyingdraws.agent.state()')).items.at(-1).runs.at(-1)
  assert.deepEqual([run.status, run.changedFiles, run.images.length, run.verificationWarning], ['needs_review', ['app.css'], 1, undefined])
  const sent = readFileSync(join(home, 'logs.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).findLast((line) => line.event === 'prompt').textSlice
  assert.match(sent, /对应 <button\.add>「新建任务」（组件 App，src\/App\.jsx:1[789]）/)
  assert.match(sent, /画布会照原样重拍一张/)
  assert.doesNotMatch(sent, /add_derivation/)
  const auto = (await scene()).filter((e) => e.fd.page).sort((a, b) => a.x - b.x)
  assert.ok(auto[1].x > auto[0].x + auto[0].w && Math.abs(auto[1].w - auto[0].w) < 1 && auto[1].fd.page.count > 15, '新图也记着元素出处')
  assert.ok((await scene()).some((e) => e.text === '第 1 轮 · app.css') && (await scene()).some((e) => /对照 #1/.test(e.text ?? '')))
  // 新旧两张一起进视野，并排看得全（隐藏窗口一秒才刷一帧，多等一会儿）
  const inView = (ids) => js(`(() => { const a = window.__flyingdrawsApi, s = a.getAppState(), z = s.zoom.value; return a.getSceneElements().filter(e => ${JSON.stringify(ids)}.includes(e.id)).every(e => { const x = (e.x + s.scrollX) * z, y = (e.y + s.scrollY) * z; return x >= 0 && y >= 0 && x + e.width * z <= s.width && y + e.height * z <= s.height }) })()`)
  await until(() => inView(auto.map((e) => e.id)), '新旧两张都在视野里', 8_000)
  await shoot('code-5-agent')
  await click('内置 Agent')
  pass('代理按圈的位置改完，画布自动重拍、排在右边、标出原来圈的地方')

  await js(`window.__flyingdrawsApi.updateScene({ appState: { selectedElementIds: { ${JSON.stringify(v1.id)}: true } } })`)
  await click('重拍对照')
  await until(async () => /已经在画布上|重拍好了/.test(await text('.fd-toast')), '重拍同一个结果', 30_000)
  writeFileSync(css, readFileSync(css, 'utf8').replace('#b5bac4', '#5f6675'))
  await delay(800)
  await js(`window.__flyingdrawsApi.updateScene({ appState: { selectedElementIds: { ${JSON.stringify(auto[1].id)}: true } } })`)
  await click('重拍对照')
  await until(async () => (await scene()).filter((e) => e.fd.page).length === 3, '重拍上画布', 30_000)
  const two = (await scene()).filter((e) => e.fd.page).sort((a, b) => a.x - b.x)
  assert.ok(two[2].x > two[1].x + two[1].w && two[2].y === two[1].y && Math.abs(two[2].w - two[1].w) < 1, '排在右边、一样大')
  assert.ok((await scene()).some((e) => e.type === 'text' && e.text === '重拍'))
  await delay(500)
  await shoot('code-4-reshoot')
  pass('自己改了代码点重拍：排在选中那张的右边')

  // 页面窗口关掉、换了宽度，也能照原来的大小在后台重拍
  writeFileSync(css, readFileSync(css, 'utf8').replace('border-radius: 4px', 'border-radius: 12px'))
  await js('window.flyingdraws.page.width(390).then(() => 1)')
  await delay(800)
  const meta = two[0].fd.imageMeta
  const behind = await js(`window.flyingdraws.page.reshoot({ url: ${JSON.stringify(meta.url)}, viewport: ${JSON.stringify(meta.viewport)}, full: false, hash: 'none' }).then(s => ({ w: s.width, v: s.viewport, n: s.elements.filter(e => e.source).length }))`)
  assert.deepEqual([behind.v, behind.n > 10], [meta.viewport, true])
  await js('window.flyingdraws.page.width(null).then(() => 1)')
  pass('页面窗口不在那一屏时，后台照原来的大小重拍')

  // 拍整页：内容比一屏高时拍全，页面窗口拍完恢复原样
  const before = (await scene()).filter((e) => e.fd.page).length
  writeFileSync(css, readFileSync(css, 'utf8') + '\n.list::after { content: ""; height: 1500px; }\n')
  await delay(800)
  await click('拍整页')
  await until(async () => (await scene()).filter((e) => e.fd.page).length === before + 1, '整页上画布', 20_000)
  const tall = (await scene()).filter((e) => e.fd.page).at(-1)
  assert.ok(tall.fd.imageMeta.naturalHeight > 1800 && tall.fd.imageMeta.page.full, JSON.stringify(tall.fd.imageMeta))
  assert.equal(tall.fd.imageMeta.viewport.h, meta.viewport.h, '记的是平常的窗口大小')
  assert.ok(tall.y > Math.max(...two.map((e) => e.y + e.h)), '另一屏另起一行')
  pass('拍整页：内容拍全，另起一行')

  // 停掉开发服务：端口放开，再拍会说清原因
  await click('停掉')
  await until(async () => fetch('http://127.0.0.1:5187/').then(() => false, () => true), '端口放开', 10_000)
  const failed = await js(`window.flyingdraws.page.open('http://127.0.0.1:5187/').then(() => '', e => e.message)`)
  assert.match(failed, /连不上 .*开发服务是不是还没起来/)
  pass('停掉开发服务，端口放开；打不开页面时说明原因')

  // 换画板：新板是学习模式；换回来还是编程模式，项目还在
  await js(`window.flyingdraws.page.state().then(() => 1)`)
  await clickSelector('.fd-new-board')
  await fillInput('input[placeholder*="login-flow"]', '学习板')
  await js("document.querySelector('input[placeholder*=login-flow]').closest('.fd-modal').querySelector('button:last-of-type').click()")
  await until(async () => (await js(`document.querySelector('.fd-board-select').value`)) === '学习板' && (await js(`document.querySelector('.fd-mode-switch [aria-checked=true]').innerText`)) === '学习', '新板是学习模式')
  assert.ok(!(await js(`!!document.querySelector('.fd-proj')`)))
  await js(`(() => { const s = document.querySelector('.fd-board-select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'default'); s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await until(async () => (await js(`document.querySelector('.fd-mode-switch [aria-checked=true]').innerText`)) === '编程' && (await text('.fd-proj-title')) === '任务清单', '换回来')
  await until(() => js('!!document.querySelector(".fd-save-ok")'), '已保存')
  pass('每块画板各记各的模式和项目')
  console.log(`\n编程模式端到端 ${done.length}/${done.length} 通过`)
} finally {
  await mcp?.close()
  await app?.stop(page)
  rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 400 })
}
