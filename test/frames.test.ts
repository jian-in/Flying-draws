import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { canvasPrompt } from '../src/main/agentPrompt.ts'
import { describeSceneData, elementFingerprints, planOps, rebaseOps, toProposalPlan, unrecordedShortIdConflictMessage, type DrawOp } from '../src/main/ops.ts'
import { buildGraph, FOLD_FORMULA_THRESHOLD, type SceneElement } from '../src/main/semantic.ts'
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
  assert.deepEqual([draw.texts[0].y, draw.nodes[0].y, draw.images![0].y], [24, 63, 137])
  assert.deepEqual(draw.frameLayout?.affectedRefs, ['a', 'b', 'b-text', 'c', 'c-text', 'd', 'd-text'])
  await canvas.run(draw)
  assert.deepEqual([canvas.find('a').width, canvas.find('a').height], [458, 321])
  assert.deepEqual([canvas.find('b').x, canvas.find('b-text').x], [538, 562])
  assert.equal(canvas.find('b-text').updated, 101)
  assert.deepEqual([canvas.find('c').y, canvas.find('d').y, canvas.find('d-text').y], [401, 401, 425])
  assert.equal(canvas.find(draw.images![0].elementId).frameId, 'a')
  assert.equal(canvas.scene().find((el) => el.type === 'text' && el.containerId === draw.nodes[0].elementId)?.frameId, 'a')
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
  assert.equal(read.result.graph?.images.find((el) => el.id === 'I1')?.math, undefined)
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
      assert.equal(buildGraph(canvas.scene() as SceneElement[]).images[0].math, imageSource.math)
    }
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
