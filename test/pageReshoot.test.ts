// 编程模式：内置 Agent 在选好的项目文件夹里干活，圈的是画布拍的页面时，改完照原样重拍当对照
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AgentService, type PageHooks } from '../src/main/agent.ts'
import type { AgentRun } from '../src/shared/agent.ts'
import type { PageShot, PageTarget } from '../src/shared/codeMode.ts'

// 1×1 的 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const HASH = createHash('sha256').update(Buffer.from(PNG, 'base64')).digest('hex')
const TARGET: PageTarget = { url: 'http://localhost:5173/', viewport: { w: 1280, h: 800 }, full: false, hash: 'before' }
const SHOT: PageShot = { hash: HASH, mimeType: 'image/png', dataURL: `data:image/png;base64,${PNG}`, url: TARGET.url, title: '任务', width: 1, height: 1, viewport: TARGET.viewport, full: false, elements: [] }

const scene = JSON.stringify({
  elements: [
    { id: 'shot', type: 'image', x: 0, y: 0, width: 960, height: 600, customData: { flyingdraws: { author: 'agent', imageMeta: { naturalWidth: 1280, naturalHeight: 800, url: TARGET.url, viewport: TARGET.viewport, page: { hash: 'before' } }, page: { title: '任务', elements: [{ x: 100, y: 100, w: 80, h: 30, tag: 'button', text: '保存', component: 'App', source: 'src/App.jsx:9' }] } } } },
    { id: 'box', type: 'rectangle', x: 70, y: 70, width: 70, height: 34 }
  ]
})

async function setup(t: TestContext, reshoot: PageHooks['reshoot']) {
  const home = await mkdtemp(join(tmpdir(), 'fd-reshoot-'))
  const dir = join(home, '项目')
  await mkdir(dir)
  await writeFile(join(dir, 'app.css'), 'a{color:red}')
  const service = new AgentService({ home, executable: () => { throw new Error('不应启动真实内核') }, mcpServers: {} })
  // 关的时候还会落一次盘，先关再删
  t.after(async () => {
    await service.close().catch(() => undefined)
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const asked: { method: string; params: Record<string, unknown> }[] = []
  const live = service as unknown as { client: unknown; onEvent(event: unknown): void }
  live.client = {
    alive: true, stop: async () => undefined,
    request: async (method: string, params: Record<string, unknown>) => {
      asked.push({ method, params })
      return method === 'workspace.open' ? { session_id: 's1', provider: 'p', model: 'm', setup_needed: false, vision: true, choices: [] } : {}
    }
  }
  const targets: PageTarget[] = []
  service.pages = { mode: () => 'code', reshoot: (target, at) => { targets.push(target); assert.equal(at, project); return reshoot(target, at) } }
  const project = await realpath(dir)
  await service.useProject('b', project)
  /** 发一轮、改文件（不给就不改）、按给的状态收尾 */
  const round = async (css: string | null, status = 'completed'): Promise<AgentRun> => {
    await service.submit({ board: 'b', goal: '按钮太淡了', mode: 'direct', capture: { sceneJson: scene, selectedIds: [], pngBase64: null } })
    const { id } = service.snapshot().items[0].runs.at(-1)!
    if (css) await writeFile(join(dir, 'app.css'), css)
    live.onEvent({ type: 'event', seq: 1, run_id: id, req: 1, event: 'run_finished', data: { outcome: { status } } })
    live.onEvent({ type: 'event', seq: 2, run_id: id, req: 1, event: 'done', data: {} })
    const deadline = Date.now() + 8_000
    while (service.snapshot().busy && Date.now() < deadline) await new Promise((done) => setTimeout(done, 10))
    return service.snapshot().items[0].runs.at(-1)!
  }
  return { home, project, asked, targets, round }
}

test('改完自动重拍：图记进这一轮、等用户看一眼；代理一开始就在项目文件夹里', async (t) => {
  const { home, project, asked, targets, round } = await setup(t, async () => SHOT)
  const run = await round('a{color:blue}')
  assert.equal(asked.find((call) => call.method === 'workspace.open')?.params.cwd, project)
  const prompt = String(asked.find((call) => call.method === 'run.start')?.params.text)
  assert.match(prompt, /对应 <button>「保存」（组件 App，src\/App\.jsx:9）/)
  assert.match(prompt, /画布会照原样重拍一张/)
  assert.deepEqual(targets, [TARGET])
  assert.deepEqual([run.status, run.compareImageId, run.verificationWarning], ['needs_review', HASH, undefined])
  const meta = run.images![0].meta!
  assert.deepEqual([meta.tool, meta.url, meta.viewport, meta.page, meta.afterEdit, meta.sourceImageRef, meta.changedFiles], ['page_shot', TARGET.url, TARGET.viewport, { hash: HASH }, true, 'shot', ['app.css']])
  assert.equal((await readFile(join(home, 'agent', 'images', HASH))).toString('base64'), PNG)
})

test('重拍不出变化、拍不成，都照实说；没改文件或被停掉就不拍', async (t) => {
  let result: () => Promise<PageShot | null> = async () => null
  const { targets, round } = await setup(t, () => result())
  const same = await round('a{color:blue}')
  assert.deepEqual([same.status, same.images], ['unverified', undefined])
  assert.match(same.verificationWarning!, /重拍的页面和改前一模一样/)
  result = async () => { throw new Error('连不上 http://localhost:5173/，开发服务是不是还没起来？') }
  assert.match((await round('a{color:green}')).verificationWarning!, /没能重拍页面：连不上/)
  assert.equal(targets.length, 2)
  assert.equal((await round(null)).status, 'completed')
  assert.equal((await round('a{color:black}', 'cancelled')).status, 'cancelled')
  assert.equal(targets.length, 2)
})
