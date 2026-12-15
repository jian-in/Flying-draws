import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { canvasPrompt } from '../src/main/agentPrompt.ts'
import { describeSceneData, elementFingerprints, planOps, rebaseOps, toProposalPlan, unrecordedShortIdConflictMessage, type DrawOp } from '../src/main/ops.ts'
import { buildGraph, FOLD_FORMULA_THRESHOLD, type SceneElement } from '../src/main/semantic.ts'
import { resolveImageOps } from '../src/main/imageOps.ts'
import { explainProblemGoal, isPlotElement, isProblemImage } from '../src/shared/mathFollowUp.ts'
import type { Api, SceneEl } from '../src/renderer/src/canvas/types.ts'
import './helpers/excalidrawStub.ts'

const { applyPlan } = await import('../src/renderer/src/canvas/applyPlan.ts')
const { resolveProposal } = await import('../src/renderer/src/canvas/proposal.ts')
const exampleJson = readFileSync(new URL('./fixtures/problem-frames.excalidraw', import.meta.url), 'utf8')
const example = JSON.parse(exampleJson) as { elements: SceneElement[] }
const frame = (id: string, x = 0, y = 0, width = 200, height = 100, name = id): SceneElement => (
  { id, type: 'frame', name, x, y, width, height }
)
const child = (frameId: string, x = 24, y = 24): SceneElement => (
  { id: `${frameId}-text`, type: 'text', text: '题目', frameId, x, y, width: 50, height: 25 }
)
const imageSource = {
  fileId: 'test-formula', mimeType: 'image/png', dataURL: 'data:image/png;base64,AAAA', w: 80, h: 30, math: '\\frac{1}{2}'
}

function plan(ops: DrawOp[], elements: SceneElement[] = []) {
  let seq = 0
  return planOps(ops, buildGraph(elements), () => `generated-${++seq}`, { elements })
}

function fakeCanvas(initial: SceneElement[] = []) {
  let elements = initial as SceneEl[]
  const hidden = new Map()
  const api = {
    getSceneElements: () => elements.filter((el) => !el.isDeleted),
    getSceneElementsIncludingDeleted: () => elements,
    getAppState: () => ({ selectedElementIds: {}, scrollX: 0, scrollY: 0, width: 1400, height: 850, zoom: { value: 1 } }),
    getFiles: () => ({}),
    addFiles: () => undefined,
    scrollToContent: () => undefined,
    updateScene: (args: { elements?: SceneEl[] }) => { if (args.elements) elements = [...args.elements] }
  } as unknown as Api
  const run = (draw: ReturnType<typeof plan>, proposal: string | null = null) =>
    applyPlan(api, draw, proposal, 'Codex', true, null, hidden, () => 'all', null, () => false)
  const find = (id: string) => elements.find((el) => el.id === id)!
  return { api, hidden, run, find, scene: () => elements }
}

test('add_frame 绝对坐标、按标题贴右、同批 id 换行，默认追加或放在板面下方', () => {
  const above = [
    frame('left', 40, 0, 200, 100, '例 12 ✓'),
    frame('tall', 700, 0, 200, 305),
    { ...child('outside', 620, 330), frameId: null, height: 100 }
  ]
  const { frames = [] } = plan([
    { op: 'add_frame', id: 'next', title: '例 13', after: '例 12 ✓', width: 200, height: 100 },
    { op: 'add_frame', id: 'lower', title: '例 14', after: 'next', side: 'below', width: 400, height: 100 },
    { op: 'add_frame', title: '例 15', width: 150, height: 100 },
    { op: 'add_frame', title: '手动定位', x: -150, y: -250 }
  ], above)
  assert.deepEqual(frames.map(({ x, y }) => [x, y]), [[320, 0], [320, 510], [800, 510], [-150, -250]])
  assert.deepEqual([frames[3].w, frames[3].h], [640, 320])
  const first = plan([{ op: 'add_frame', title: '第一题' }], [child('none', -20, 60)]).frames![0]
  assert.deepEqual([first.x, first.y], [-20, 165])
  assert.throws(() => plan([{ op: 'add_frame', title: '缺 y', x: 10 }]), /provided together/)
  assert.throws(() => plan([
    { op: 'add_frame', title: '太早', after: 'later' }, { op: 'add_frame', id: 'later', title: '后建' }
  ]), /earlier add_frame/)
})

test('卡片按批次堆放节点、文字和公式，实际扩框会推开右邻与整行下邻', async () => {
  const initial = [
    frame('a'), frame('b', 280), frame('c', 0, 180), frame('d', 280, 180),
    { ...child('b', 304, 24), updated: 101 }, child('c', 24, 204), child('d', 304, 204)
  ]
  const canvas = fakeCanvas(initial)
  const draw = plan([
    { op: 'add_text', frame: 'F1', text: '第一步' },
    { op: 'add_node', id: 'reason', frame: 'a', label: '条件' },
    { op: 'add_image', id: 'math', frame: 'F1', source: { ...imageSource, w: 410, h: 160 } }
  ], initial)
  assert.deepEqual([draw.texts[0].y, draw.nodes[0].y, draw.images![0].y], [24, 68, 142])
  assert.deepEqual(draw.frameLayout?.affectedRefs, ['a', 'b', 'b-text', 'c', 'c-text', 'd', 'd-text'])
  await canvas.run(draw)
  assert.deepEqual([canvas.find('a').width, canvas.find('a').height], [458, 326])
  assert.deepEqual([canvas.find('b').x, canvas.find('b-text').x], [538, 562])
  assert.equal(canvas.find('b-text').updated, 101)
  assert.deepEqual([canvas.find('c').y, canvas.find('d').y, canvas.find('d-text').y], [406, 406, 430])
  assert.equal(canvas.find(draw.images![0].elementId).frameId, 'a')
  assert.equal(canvas.scene().find((el) => el.type === 'text' && el.containerId === draw.nodes[0].elementId)?.frameId, 'a')
})

test('批注扩宽卡片时，只推开错行的右邻，题卡和原笔迹留在原处', async () => {
  const initial: SceneElement[] = [
    frame('paper', 100, 100, 300, 180), frame('neighbor', 480, 20, 200, 300), frame('next', 760, 20, 200, 300),
    { id: 'ink', type: 'freedraw', frameId: 'paper', x: 130, y: 145, width: 256, height: 60, points: [[0, 0], [256, 60]] },
    child('neighbor', 504, 60), child('next', 784, 60)
  ]
  const canvas = fakeCanvas(initial)
  const draw = plan([{ op: 'add_image', frame: 'id:paper', x: 410, y: 196, source: { ...imageSource, w: 220, h: 36 } }], initial)
  assert.ok(draw.frameLayout?.affectedRefs.includes('neighbor-text'))
  assert.ok(!draw.frameLayout?.affectedRefs.includes('ink'))
  await canvas.run(draw)
  assert.deepEqual([canvas.find('paper').x, canvas.find('paper').y, canvas.find('paper').width], [100, 100, 554])
  assert.deepEqual([canvas.find('ink').x, canvas.find('ink').y], [130, 145])
  assert.deepEqual([canvas.find('neighbor').x, canvas.find('neighbor').y, canvas.find('neighbor-text').x], [734, 20, 758])
  assert.deepEqual([canvas.find('next').x, canvas.find('next').y, canvas.find('next-text').x], [1014, 20, 1038])
})

test('讲题向下续写时，题面和原笔迹不动，整行下邻往下让位', async () => {
  const initial = [
    frame('problem', 100, 100, 300, 180), frame('below', 100, 360, 300, 180), frame('aside', 480, 360, 300, 180),
    child('problem', 124, 200), child('below', 124, 384), child('aside', 504, 384)
  ]
  const canvas = fakeCanvas(initial)
  const draw = plan([{ op: 'add_image', frame: 'id:problem', source: { ...imageSource, h: 150 } }], initial)
  assert.equal(draw.images![0].y, 239)
  await canvas.run(draw)
  assert.deepEqual([canvas.find('problem').x, canvas.find('problem').y, canvas.find('problem').height], [100, 100, 313])
  assert.equal(canvas.find('problem-text').y, 200)
  assert.deepEqual([canvas.find('below').y, canvas.find('aside').y, canvas.find('below-text').y], [493, 493, 517])
})

test('规划后有人往卡片添加成员时，页面拒绝使用过期的位置写入', async () => {
  const draft = plan([{ op: 'add_image', frame: 'F1', source: imageSource }], [frame('a')])
  const canvas = fakeCanvas([frame('a'), child('a')])
  await assert.rejects(canvas.run(draft), /卡片的位置或成员刚被修改/)
  assert.equal(canvas.scene().length, 2)
})

test('移动和删除卡片覆盖原生成员与旧场景的绑定标签，改名写入 name', async () => {
  const initial: SceneElement[] = [
    frame('a'), { ...child('a', 10, 15), id: 'loose' },
    { id: 'box', type: 'rectangle', x: 35, y: 40, width: 80, height: 60, frameId: 'a' },
    { ...child('a', 40, 50), id: 'label', frameId: null, containerId: 'box', text: '绑定' }
  ]
  const canvas = fakeCanvas(initial)
  const draw = plan([{ op: 'move', id: 'F1', x: 150, y: 160 }, { op: 'update_frame', frame: 'a', title: '例 12 ✓' }], initial)
  assert.deepEqual(draw.moves[0].elementIds, ['a', 'loose', 'box', 'label'])
  await canvas.run(draw)
  const moved = canvas.find('a')
  assert.ok(moved.type === 'frame')
  assert.deepEqual([moved.x, moved.y, moved.name], [150, 160, '例 12 ✓'])
  assert.deepEqual([canvas.find('loose').x, canvas.find('label').x], [160, 190])
  const now = canvas.scene() as SceneElement[]
  const deletion = plan([{ op: 'delete_node', id: '例 12 ✓' }], now)
  assert.deepEqual(deletion.deletes, ['a', 'loose', 'box', 'label'])
  await canvas.run(deletion)
  assert.equal(canvas.scene().every((el) => el.isDeleted), true)
})

test('F 编号按阅读顺序单独编号，历史短号与标题都回到同一个底层框架', () => {
  const original = [frame('a', 40, 0, 200, 100, '例 12'), frame('b', 320, 0, 200, 100, '例 13')]
  const moved = [frame('new', -240, 0, 200, 100, '例 12'), { ...original[0], name: '例 12 ✓' }, original[1]]
  const base = buildGraph(original)
  const latest = buildGraph(moved)
  const ops: DrawOp[] = [
    { op: 'add_frame', id: 'next', title: '例 14', after: 'F1' },
    { op: 'add_node', id: 'step', frame: '例 12' },
    { op: 'add_text', frame: 'next', text: '同批' },
    { op: 'update_frame', frame: '例 12', title: '例 12 ✓' },
    { op: 'move', id: 'F2', dx: 12 }
  ]
  const rebased = rebaseOps(ops, base.nodes, latest)
  assert.deepEqual(rebased.gone, [])
  assert.deepEqual(rebased.ops, [
    { ...ops[0], after: 'F2' }, { ...ops[1], frame: 'F2' }, ops[2], { ...ops[3], frame: 'F2' }, { ...ops[4], id: 'F3' }
  ])
  assert.equal(plan(rebased.ops, moved).nodes[0].frameId, 'a')
  assert.match(unrecordedShortIdConflictMessage(ops, 4, 8, false)!, /no record of version 4/)
  assert.deepEqual(rebaseOps([{ op: 'add_text', text: '错卡', frame: 'F1' }], base.nodes, buildGraph([moved[0], original[1]])).gone, ['F1'])
  assert.notEqual(elementFingerprints(original).get('a'), elementFingerprints([...original, child('a')]).get('a'))
  assert.throws(() => plan([{ op: 'update_frame', frame: '例 12', title: '重复名' }], [original[0], moved[0]]), /more than one frame/)
})

test('只在超过阈值后折叠，整板、卡片和相交区域的全局短号一致', () => {
  const args = { format: 'graph', image: 'auto' } as const
  const read = (opts: Parameters<typeof describeSceneData>[2], scene: typeof example | string = exampleJson) =>
    describeSceneData(scene, 7, opts, 'png-test', 'math', 'Codex').result
  const whole = read({ ...args, detail: 'full' })
  const auto = read(args)
  const card = read({ ...args, frame: '例 12 ✓' })
  const region = read({ ...args, region: { x: 60, y: 28, w: 6, h: 1 } })
  assert.equal(whole.graph?.images.length, 30)
  assert.match(auto.summary, /已折叠 21 条公式/)
  assert.equal(auto.summary.split('\n')[0], whole.summary.split('\n')[0])
  assert.equal(auto.needs_image, false)
  assert.equal(auto.image_png_base64, null)
  assert.deepEqual(auto.graph?.images.map((img) => img.id), ['I13', 'I14', 'I15', 'I16', 'I17', 'I18', 'I28', 'I29', 'I30'])
  assert.deepEqual(auto.graph?.images, whole.graph?.images.filter((img) => auto.graph?.images.some(({ id }) => id === img.id)))
  assert.deepEqual(card.graph?.images, whole.graph?.images.slice(0, 6))
  assert.deepEqual(region.graph?.images, whole.graph?.images.slice(0, 1))
  assert.match(card.summary, /F1「例 12 ✓」/)
  assert.doesNotMatch(card.summary, /F2「|已折叠/)
  const clusterReads = [...auto.summary.matchAll(/canvas_read region=(\{[^}]+\})/g)]
  assert.deepEqual(clusterReads.flatMap((match) => read({ ...args, region: JSON.parse(match[1]) }).graph!.images.map((img) => img.id)),
    ['I25', 'I26', 'I27'])
  const small = { elements: example.elements.filter((el) => el.type === 'image').slice(0, FOLD_FORMULA_THRESHOLD) }
  assert.equal(read(args, small).summary, read({ ...args, detail: 'full' }, small).summary)
  assert.throws(() => read({ ...args, frame: 'F99' }), /找不到题目卡片/)
})

test('折叠保留提议公式、普通图、批注和非公式内容；面板有选区时展开', () => {
  const before = example.elements
  const pendingFormula: SceneElement = {
    ...before[0], id: 'pending', frameId: 'problem-12',
    customData: { flyingdraws: { author: 'agent', layer: 'proposal', math: 'proposed\\LaTeX' } }
  }
  const note: SceneElement = { ...child('problem-12', 80, 33), text: '圈选说明' }
  const photo: SceneElement = { ...before[0], id: 'photo', x: 2000, y: 1000, frameId: null, customData: null }
  const scene = { elements: [...before, pendingFormula, note, photo] }
  const read = describeSceneData(scene, 2, { format: 'graph', image: 'auto' }, 'png-test', 'math')
  assert.match(read.result.summary, /proposed\\LaTeX.*用户还没确认/)
  assert.match(read.result.summary, /圈选说明/)
  assert.match(read.result.summary, /公式原文已折叠/)
  assert.equal(read.result.graph?.images.find((el) => el.id === 'I1')?.latex, undefined)
  assert.equal(read.result.image_png_base64, 'png-test')
  const onlyFormula = describeSceneData(scene, 2, { format: 'summary', image: 'auto', frame: 'F2' }, 'png-test', 'math')
  assert.equal(onlyFormula.result.needs_image, false)
  const capture = { sceneJson: exampleJson, selectedIds: [], pngBase64: null }
  assert.match(canvasPrompt('继续讲题', 'math', capture), /已折叠 21 条公式/)
  const selected = canvasPrompt('讲这里', 'math', { ...capture, selectedIds: ['math-1'] })
  assert.doesNotMatch(selected, /已折叠/)
  assert.match(selected, /\\int_0\^1/)
})

test('提议卡片的原生成员关系可随预览拖动，接受保留 LaTeX，拒绝删除全部新增内容', async () => {
  for (const accept of [true, false]) {
    const draft = plan([
      { op: 'add_frame', id: 'problem', title: '例 12', width: 100, height: 50 },
      { op: 'add_image', frame: 'problem', source: imageSource }
    ])
    const { plan: preview, pending } = toProposalPlan(draft, { box: () => null, name: () => '' }, () => '')
    const canvas = fakeCanvas()
    await canvas.run(preview, 'test-proposal')
    const id = draft.frames![0].elementId
    const imageId = draft.images![0].elementId
    const card = canvas.find(id)
    assert.equal(card.type, 'frame')
    assert.equal(card.opacity, 55)
    assert.deepEqual([card.width, card.height, canvas.find(imageId).frameId], [128, 78, id])
    // 模拟 Excalidraw 原生拖动 frame 时一起平移的成员。
    canvas.api.updateScene({ elements: canvas.scene().map((el) =>
      el.id === id || el.frameId === id ? { ...el, x: el.x + 90, y: el.y + 50 } : el
    ) })
    resolveProposal(canvas.api, 'test-proposal', accept, pending, canvas.hidden)
    assert.equal(canvas.find(id).isDeleted, !accept)
    assert.equal(canvas.find(imageId).isDeleted, !accept)
    if (accept) {
      assert.equal(canvas.find(id).opacity, 100)
      assert.equal(canvas.find(imageId).x - canvas.find(id).x, 24)
      assert.equal(buildGraph(canvas.scene() as SceneElement[]).images[0].latex, imageSource.math)
    }
  }
})

test('函数图像的标记一路带到画布元素，提议接受后还在；普通图片没有标记', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="300"></svg>'
  const ops = await resolveImageOps([
    { op: 'add_frame', id: 'problem', title: '例 12' },
    { op: 'add_image', frame: 'problem', svg },
    { op: 'add_image', frame: 'problem', svg, plot: true }
  ], async () => [])
  for (const proposal of [null, 'test-proposal']) {
    const draft = plan(ops)
    const [problem, plot] = draft.images!.map((img) => img.elementId)
    const canvas = fakeCanvas()
    if (proposal) {
      const { plan: preview, pending } = toProposalPlan(draft, { box: () => null, name: () => '' }, () => '')
      await canvas.run(preview, proposal)
      resolveProposal(canvas.api, proposal, true, pending, canvas.hidden)
    } else {
      await canvas.run(draft)
    }
    assert.deepEqual([isPlotElement(canvas.find(plot)), isProblemImage(canvas.find(plot))], [true, false])
    assert.deepEqual([isPlotElement(canvas.find(problem)), isProblemImage(canvas.find(problem))], [false, true])
  }
})

test('提议填入已有卡片：接受才挂入和扩框，拒绝不移动原板元素', async () => {
  for (const accept of [true, false]) {
    const initial = [frame('a'), frame('b', 280), child('b', 304, 24)]
    const canvas = fakeCanvas(initial)
    const draft = plan([{ op: 'add_image', frame: 'F1', source: { ...imageSource, w: 330 } }], initial)
    const imageId = draft.images![0].elementId
    const { plan: preview, pending } = toProposalPlan(draft, { box: () => null, name: () => '' }, () => '')
    await canvas.run(preview, 'test-proposal')
    assert.equal(canvas.find('a').width, 200)
    assert.equal(canvas.find('b').x, 280)
    assert.equal(buildGraph(canvas.scene() as SceneElement[]).images[0].frameId, 'F1')
    resolveProposal(canvas.api, 'test-proposal', accept, pending, canvas.hidden)
    assert.equal(canvas.find(imageId).isDeleted, !accept)
    assert.equal(canvas.find('a').width, accept ? 378 : 200)
    assert.equal(canvas.find('b-text').x, accept ? 482 : 304)
    if (accept) assert.equal(canvas.find(imageId).frameId, 'a')
  }
})

test('已有卡片的提议落点被拖动后，接受时整张卡与公式一起对齐新落点', async () => {
  const initial = [frame('a'), child('a')]
  const canvas = fakeCanvas(initial)
  const draft = plan([{ op: 'move', id: 'F1', x: 500, y: 300 }, { op: 'add_image', frame: 'F1', source: imageSource }], initial)
  let seq = 0
  const { plan: preview, pending } = toProposalPlan(draft, {
    box: (ref) => initial.find((el) => el.id === ref) === initial[0] ? { x: 0, y: 0, w: 200, h: 100 } : null,
    name: () => '卡片「a」'
  }, () => `preview-${++seq}`)
  await canvas.run(preview, 'test-proposal')
  assert.deepEqual([canvas.find('a').x, canvas.find('a-text').x], [0, 24])
  const ghostId = preview.moveGhosts![0].ghostId
  canvas.api.updateScene({ elements: canvas.scene().map((el) => el.id === ghostId ? { ...el, x: 550, y: 280 } : el) })
  resolveProposal(canvas.api, 'test-proposal', true, pending, canvas.hidden)
  assert.deepEqual([canvas.find('a').x, canvas.find('a').y], [550, 280])
  assert.deepEqual([canvas.find('a-text').x, canvas.find('a-text').y], [574, 304])
  const placed = canvas.find(draft.images![0].elementId)
  assert.deepEqual([placed.frameId, placed.x, placed.y], ['a', 574, 343])
})

test('首行计数把题目卡片和普通节点分开说', () => {
  const res = describeSceneData(exampleJson, 7, { format: 'summary', image: 'never', detail: 'full' }, 'png-test', 'math', 'Codex').result as { summary: string }
  const header = res.summary.split('\n')[0]
  assert.match(header, /：0 个节点，4 张题目卡片，0 条连线/)
})

test('卡片可以按元素 id 指认：标题撞上别的卡片的 F 编号也不会读错、写错（审查 P1）', () => {
  // 左卡没有标题，整板编号是 F1；右卡的标题恰好写成「F1」
  const scene = [frame('left', 0, 0, 200, 100, ''), child('left'), frame('right', 400, 0, 200, 100, 'F1'), child('right', 424, 24)]
  const byTitle = describeSceneData(JSON.stringify({ elements: scene }), 2, { format: 'summary', image: 'never', frame: 'F1' }, 'png-test', 'math').result as { summary: string }
  const byRef = describeSceneData(JSON.stringify({ elements: scene }), 2, { format: 'summary', image: 'never', frame: 'right' }, 'png-test', 'math').result as { summary: string }
  assert.notEqual(byRef.summary, byTitle.summary)
  const placed = plan([{ op: 'add_text', text: '解：', frame: 'right' }], scene)
  assert.equal(placed.texts[0].frameId, 'right')
})

test('题目卡片里、PDF 截出的题图上的圈画是讲题批注，不触发网页改稿的截图对照要求', () => {
  const box = (id: string, x: number, y: number): SceneElement => ({ id, type: 'rectangle', x, y, width: 80, height: 40 })
  const prompt = (elements: SceneElement[]) => canvasPrompt('讲这道题', 'math', { sceneJson: JSON.stringify({ elements }), selectedIds: [], pngBase64: null })
  const inCard = [frame('card', 0, 0, 500, 300), { id: 'q', type: 'image', frameId: 'card', x: 24, y: 24, width: 400, height: 200 } as SceneElement, box('mark', 60, 60)]
  assert.doesNotMatch(prompt(inCard), /页面截图上圈出的视觉改动/)
  const fromPdf = [{ id: 'q', type: 'image', x: 0, y: 0, width: 400, height: 200, customData: { flyingdraws: { imageMeta: { sourcePath: 'E:/书/题册.pdf#page=3' } } } } as SceneElement, box('mark', 40, 40)]
  assert.doesNotMatch(prompt(fromPdf), /页面截图上圈出的视觉改动/)
  // 普通截图上的圈画仍按网页改稿处理
  const loose = [{ id: 'shot', type: 'image', x: 0, y: 0, width: 400, height: 200 } as SceneElement, box('mark', 40, 40)]
  assert.match(prompt(loose), /页面截图上圈出的视觉改动/)
  // 带页面地址的网页截图放进普通卡片，仍要求按原地址和视口截对照图（复核新发现 P2）
  const webMeta = { flyingdraws: { imageMeta: { url: 'http://localhost:5173/login', viewport: { w: 1280, h: 800 } } } }
  const webInCard = [frame('card', 0, 0, 500, 300), { id: 'shot', type: 'image', frameId: 'card', x: 24, y: 24, width: 400, height: 200, customData: webMeta } as SceneElement, box('mark', 60, 60)]
  assert.match(prompt(webInCard), /改前截图的页面地址：http:\/\/localhost:5173\/login，视口 1280×800/)
})

test('元素 ID 恰好长得像 F 编号时，重定基后的 F 编号仍指向原卡片（复核 P1）', () => {
  // 左卡元素 ID 是「F2」、阅读编号 F1；右卡元素 ID 是「right」、阅读编号 F2
  const scene = [frame('F2', 0, 0, 200, 100, '例 1'), child('F2'), frame('right', 400, 0, 200, 100, '例 2'), child('right', 424, 24)]
  const later = [...scene, { id: 'note', type: 'text', text: '别处一行字', x: 0, y: 600, width: 80, height: 25 } as SceneElement]
  const ops: DrawOp[] = [
    { op: 'update_frame', frame: 'right', title: '例 2 ✓' },
    { op: 'add_text', text: '解：', frame: 'right' }
  ]
  const rebased = rebaseOps(ops, buildGraph(scene).nodes, buildGraph(later))
  assert.deepEqual(rebased.gone, [])
  const draw = plan(rebased.ops, later)
  assert.deepEqual(draw.frameEdits, [{ elementId: 'right', title: '例 2 ✓' }])
  assert.equal(draw.texts[0].frameId, 'right')
  // 代理直接用读到的 F 编号也一样
  assert.equal(plan([{ op: 'add_text', text: '解：', frame: 'F2' }], scene).texts[0].frameId, 'right')
  // 不是 F 编号形状的 key 仍先按元素 ID 找
  assert.equal(plan([{ op: 'add_text', text: '解：', frame: 'F2x' }], [frame('F2x', 0, 0), frame('b', 400, 0, 200, 100, 'F2x')]).texts[0].frameId, 'F2x')

  // 「讲这道题」选左卡：用 id:<元素 ID> 指认，读、写、重定基都落在左卡（复核新发现 P1）
  const goal = explainProblemGoal({ frameRef: 'F2', title: '例 1', note: '' })
  assert.match(goal, /frame 填 "id:F2"/)
  const readLeft = describeSceneData(JSON.stringify({ elements: scene }), 2, { format: 'summary', image: 'never', frame: 'id:F2' }, 'png-test', 'math').result as { summary: string }
  const readF1 = describeSceneData(JSON.stringify({ elements: scene }), 2, { format: 'summary', image: 'never', frame: 'F1' }, 'png-test', 'math').result as { summary: string }
  assert.equal(readLeft.summary, readF1.summary)
  const leftOps: DrawOp[] = [
    { op: 'update_frame', frame: 'id:F2', title: '例 1 ✓' },
    { op: 'add_text', text: '解：', frame: 'id:F2' }
  ]
  const leftDraw = plan(leftOps, scene)
  assert.deepEqual(leftDraw.frameEdits, [{ elementId: 'F2', title: '例 1 ✓' }])
  assert.equal(leftDraw.texts[0].frameId, 'F2')
  const leftRebased = rebaseOps(leftOps, buildGraph(scene).nodes, buildGraph(later))
  assert.deepEqual(leftRebased.gone, [])
  assert.equal(plan(leftRebased.ops, later).texts[0].frameId, 'F2')
  assert.throws(() => plan([{ op: 'add_text', text: '解：', frame: 'id:nope' }], scene), /unknown frame/)
})

test('卡片里的小流程图：direction right 横排、连线两端留出箭头长度，N1 下方的内容不被挤走', () => {
  const scene = [frame('card', 0, 0, 800, 400), child('card')]
  const flowOps: DrawOp[] = [
    { op: 'add_node', id: 'N1', label: '读题', frame: 'card' },
    { op: 'add_node', id: 'N2', label: '列方程', frame: 'card' },
    { op: 'add_node', id: 'N3', label: '求解', frame: 'card' },
    { op: 'add_edge', from: 'N1', to: 'N2' },
    { op: 'add_edge', from: 'N2', to: 'N3' },
    { op: 'add_text', text: '先找已知量', near: 'N1', frame: 'card' }
  ]
  let seq = 0
  const right = planOps(flowOps, buildGraph(scene), () => `r-${++seq}`, { direction: 'right', elements: scene })
  const [n1, n2, n3] = ['N1', 'N2', 'N3'].map((key) => right.nodes.find((n) => n.key === key)!)
  const centerY = (n: { y: number; h: number }) => n.y + n.h / 2
  assert.equal(centerY(n2), centerY(n1))
  assert.equal(centerY(n3), centerY(n1))
  assert.equal(n2.x - (n1.x + n1.w), 60)
  assert.equal(n3.x - (n2.x + n2.w), 60)
  assert.equal(n1.y, 24 + 25 + 14) // 第一个节点照旧从已有内容下方开始
  const caption = right.texts.find((t) => t.text === '先找已知量')!
  assert.equal(caption.x, n1.x)
  assert.ok(caption.y >= n1.y + n1.h && caption.y < n1.y + n1.h + 30, `caption at (${caption.x}, ${caption.y})`)

  // 没给 direction：照旧从上往下堆，但连着线的节点之间留 60，并且中线对齐
  const down = plan(flowOps.slice(0, 5), scene)
  const [d1, d2, d3] = ['N1', 'N2', 'N3'].map((key) => down.nodes.find((n) => n.key === key)!)
  assert.equal(d2.y - (d1.y + d1.h), 60)
  assert.equal(d3.y - (d2.y + d2.h), 60)
  assert.equal(d2.x + d2.w / 2, d1.x + d1.w / 2)

  // 没连线时保持原来的紧凑堆叠、左对齐
  const plain = plan(flowOps.slice(0, 3), scene)
  const [p1, p2] = ['N1', 'N2'].map((key) => plain.nodes.find((n) => n.key === key)!)
  assert.equal(p2.y - (p1.y + p1.h), 14)
  assert.equal(p2.x, p1.x)
})

test('卡片里横排时，节点下方的说明不打断这一行；堆进卡片的文字会让后面的节点另起一行', () => {
  const scene = [frame('card', 0, 0, 800, 400)]
  let seq = 0
  const run = (ops: DrawOp[]) => planOps(ops, buildGraph(scene), () => `c-${++seq}`, { direction: 'right', elements: scene })
  const captioned = run([
    { op: 'add_node', id: 'A', label: '设未知数', frame: 'card' },
    { op: 'add_text', text: '设所求为 x，这一句说明比节点宽得多', near: 'A', frame: 'card' },
    { op: 'add_node', id: 'B', label: '代入', frame: 'card' },
    { op: 'add_edge', from: 'A', to: 'B' }
  ])
  const a = captioned.nodes.find((n) => n.key === 'A')!
  const b = captioned.nodes.find((n) => n.key === 'B')!
  const note = captioned.texts[0]
  assert.equal(b.y + b.h / 2, a.y + a.h / 2)
  assert.ok(b.x >= a.x + a.w + 60)
  assert.ok(b.y + b.h <= note.y || b.x >= note.x + 1, 'B 不压在说明上')

  const broken = run([
    { op: 'add_node', id: 'A', label: '第一步', frame: 'card' },
    { op: 'add_text', text: '小结', frame: 'card' },
    { op: 'add_node', id: 'B', label: '第二步', frame: 'card' }
  ])
  const a2 = broken.nodes.find((n) => n.key === 'A')!
  const b2 = broken.nodes.find((n) => n.key === 'B')!
  const summary = broken.texts[0]
  assert.equal(b2.x, a2.x)
  assert.ok(b2.y > summary.y)
})

test('旋转 90° 的题图包进卡片后，默认落点的第一行解答排在题图实际底边下方（复核 P2）', () => {
  // 200×100 的题图在 (100, 100) 转 90°：实际占地 x 150–250、y 50–250，卡片四周留 FRAME_PAD
  const scene = [
    frame('card', 126, 26, 148, 248, '新题'),
    { id: 'q', type: 'image', frameId: 'card', x: 100, y: 100, width: 200, height: 100, angle: Math.PI / 2 } as SceneElement
  ]
  const draw = plan([{ op: 'add_text', text: '思路：先换元', frame: 'card' }], scene)
  assert.equal(draw.texts[0].frameId, 'card')
  assert.ok(draw.texts[0].y >= 250, `first line starts at y=${draw.texts[0].y}`)
})
