import { beforeEach, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { getExcalidrawStub, resetExcalidrawStub } from './helpers/excalidrawStub.ts'
import type { Api, HiddenMap, SceneEl } from '../src/renderer/src/canvas/types.ts'

const {
  elementsVersion,
  extractPlacedResults,
  unmaskElements,
  visibleArea,
  placementArea,
  packScene,
  elementBox,
  boxesOverlap,
  snapshot,
  userIsBusy,
  showElements
} = await import('../src/renderer/src/canvas/scene.ts')

function makeEl(id: string, extra: Record<string, unknown> = {}): SceneEl {
  return {
    id,
    type: 'rectangle',
    x: 0,
    y: 0,
    width: 100,
    height: 60,
    opacity: 100,
    locked: false,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    ...extra
  } as unknown as SceneEl
}

beforeEach(() => {
  resetExcalidrawStub()
})

test('elementsVersion / extractPlacedResults: 准确计算版本与按序提取结果图 ID', () => {
  const els = [
    makeEl('a', { version: 2 }),
    makeEl('b', { version: 5, isDeleted: true }),
    makeEl('img2', { type: 'image', version: 1, customData: { flyingdraws: { result: 'r-2' } } }),
    makeEl('img1', { type: 'image', version: 1, customData: { flyingdraws: { result: 'r-1' } } }),
    makeEl('imgDel', { type: 'image', isDeleted: true, version: 1, customData: { flyingdraws: { result: 'r-del' } } })
  ]
  assert.equal(elementsVersion(els), 2 + 5 + 1 + 1 + 1 + 5)
  assert.deepEqual(extractPlacedResults(els), ['r-1', 'r-2'])
})

test('unmaskElements: 还原存活隐藏元素的 opacity/locked，跳过 isDeleted 元素', () => {
  const hidden: HiddenMap = new Map([
    ['live', { opacity: 75, locked: false, versionNonce: 7 }],
    ['dead', { opacity: 90, locked: false, versionNonce: 7 }]
  ])
  const live = makeEl('live', { opacity: 0, locked: true, version: 4 })
  const dead = makeEl('dead', { isDeleted: true, opacity: 0, locked: true, version: 8 })
  const untouched = makeEl('other', { opacity: 100, locked: false, version: 2 })

  const out = unmaskElements([live, dead, untouched], hidden)
  assert.equal(out[0].opacity, 75)
  assert.equal(out[0].locked, false)
  assert.equal(out[0].version, 4)
  // 还原结果每次都一样：只读画布不会让主进程以为画面变了
  assert.equal(out[0].versionNonce, 7)
  assert.deepEqual(unmaskElements([live, dead, untouched], hidden), out)
  // 已删除元素必须跳过
  assert.equal(out[1], dead)
  assert.equal(out[1].opacity, 0)
  assert.equal(out[2], untouched)
})

test('visibleArea / elementBox / boxesOverlap: 处理负宽高、points 折线与视口边距', () => {
  assert.equal(visibleArea({ scrollX: 0, scrollY: 0, width: 40, height: 100, zoom: { value: 1 } }), null)
  assert.deepEqual(visibleArea({ scrollX: -100, scrollY: -50, width: 1048, height: 810, zoom: { value: 2 } }), {
    x: 100 + 24 / 2,
    y: 50 + 130 / 2,
    w: (1048 - 48) / 2,
    h: (810 - 210) / 2
  })

  assert.deepEqual(elementBox({ x: 100, y: 80, width: -40, height: -20 }), { x: 60, y: 60, w: 40, h: 20 })
  assert.deepEqual(
    elementBox({ x: 10, y: 20, width: 0, height: 0, points: [[0, 0], [-30, 50], [20, -10]] }),
    { x: -20, y: 10, w: 50, h: 60 }
  )

  assert.equal(boxesOverlap({ x: 0, y: 0, w: 10, h: 10 }, { x: 9, y: 9, w: 10, h: 10 }), true)
  assert.equal(boxesOverlap({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 }), false)
  assert.equal(boxesOverlap({ x: 0, y: 0, w: 10, h: 10 }, { x: 12, y: 0, w: 10, h: 10 }, 5), true)
})

test('placementArea: 新内容让开展开的小地图，右边和下边哪块大用哪块', () => {
  const state = (width: number, height: number, zoom = 1) => ({ scrollX: 0, scrollY: 0, width, height, zoom: { value: zoom } })
  const minimap = { x: 16, y: 104, w: 220, h: 160 }
  assert.deepEqual(placementArea(state(1280, 784), null), visibleArea(state(1280, 784)))
  // 宽画布放右边，窄画布（开着面板）放下边
  assert.deepEqual(placementArea(state(1280, 784), minimap), { x: 248, y: 130, w: 1008, h: 574 })
  assert.deepEqual(placementArea(state(880, 784), minimap), { x: 24, y: 276, w: 832, h: 428 })
  // 小地图在视野外（不会发生，防坐标算错）时不缩
  assert.deepEqual(placementArea(state(1280, 784), { x: -500, y: -500, w: 220, h: 160 }), visibleArea(state(1280, 784)))
})

test('packScene: 内容和整份导出一致，图片只带还没交过的', () => {
  getExcalidrawStub().serializeAsJSON = (_elements, appState) =>
    JSON.stringify({ type: 'excalidraw', version: 2, source: 'test', elements: [], appState, files: {} })
  const img = (id: string, fileId: string, extra = {}) => makeEl(id, { type: 'image', fileId, ...extra })
  const elements = [
    makeEl('line', { type: 'arrow', lastCommittedPoint: [1, 2] }), makeEl('gone', { isDeleted: true }),
    img('a', 'old'), img('b', 'new'), img('c', 'new'), img('d', 'deleted', { isDeleted: true }), img('e', 'no-data')
  ]
  const files = Object.fromEntries(['old', 'new', 'deleted', 'unused'].map((id) => [id, { id, dataURL: `data:${id}` }]))
  const pack = packScene(elements, { viewBackgroundColor: '#fff' } as never, files as never, new Set(['old']))
  assert.deepEqual(Object.keys(pack.files), ['new'])
  const scene = JSON.parse(pack.json) as Record<string, unknown> & { elements: SceneEl[] }
  assert.deepEqual(Object.keys(scene), ['type', 'version', 'source', 'elements', 'appState'])
  assert.deepEqual(scene.elements.map((el) => el.id), ['line', 'a', 'b', 'c', 'e'])
  assert.equal((scene.elements[0] as unknown as { lastCommittedPoint: null }).lastCommittedPoint, null)
  assert.deepEqual(Object.keys(packScene(elements, {} as never, files as never, new Set()).files), ['old', 'new'])
})

function mockFileReader(t: TestContext): void {
  const prevFileReader = (globalThis as { FileReader?: unknown }).FileReader
  class MockFileReader {
    result: string | null = null
    onload: (() => void) | null = null
    onerror: ((err: unknown) => void) | null = null
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((buf) => {
        this.result = `data:${blob.type};base64,${Buffer.from(buf).toString('base64')}`
        this.onload?.()
      })
    }
  }
  ;(globalThis as { FileReader: unknown }).FileReader = MockFileReader
  t.after(() => {
    ;(globalThis as { FileReader?: unknown }).FileReader = prevFileReader
  })
}

test('snapshot: selectionOnly 自动带上绑定端点与压在底下的底图，并支持 PNG 自适应重试', async (t) => {
  mockFileReader(t)
  const stub = getExcalidrawStub()
  const exportSizes: number[] = []
  let exportAttempt = 0
  stub.exportToBlob = async (opts) => {
    exportSizes.push(Number(opts?.maxWidthOrHeight))
    exportAttempt += 1
    // 第一次返回超过 900KB 触发自适应降档，第二次返回小图
    const size = exportAttempt === 1 ? 1_200_000 : 128
    return new Blob([new Uint8Array(size).fill(65)], { type: 'image/png' })
  }

  const nodeA = makeEl('nA', { x: 1500, y: 1500, width: 100, height: 60 })
  const imgBg = makeEl('imgBg', { type: 'image', x: 0, y: 0, width: 300, height: 200 })
  const loop = makeEl('loop1', { x: 40, y: 40, width: 60, height: 60 })
  const label = makeEl('loop1_t', { type: 'text', containerId: 'loop1', x: 50, y: 50, width: 40, height: 20 })
  const arrow = makeEl('arr1', {
    type: 'arrow',
    x: 100,
    y: 70,
    width: 1400,
    height: 1430,
    startBinding: { elementId: 'loop1' },
    endBinding: { elementId: 'nA' }
  })
  const unrelated = makeEl('other', { x: 2900, y: 2900, width: 50, height: 50 })

  const api = {
    getSceneElements: () => [nodeA, imgBg, loop, label, arrow, unrelated],
    getSceneElementsIncludingDeleted: () => [nodeA, imgBg, loop, label, arrow, unrelated],
    getAppState: () => ({
      selectedElementIds: { loop1: true, arr1: true },
      scrollX: 0,
      scrollY: 0,
      width: 1200,
      height: 800,
      zoom: { value: 1 }
    }),
    getFiles: () => ({})
  } as unknown as Api

  const snap = await snapshot(api, true, undefined, true)
  assert.deepEqual(snap.selectedIds, ['loop1', 'arr1'])
  const parsed = JSON.parse(snap.sceneJson) as { elements: SceneEl[] }
  const ids = parsed.elements.map((e) => e.id).sort()
  // 包含选中的 loop1/arr1、绑定文字 loop1_t、箭头端点 nA、重叠底图 imgBg，不含 unrelated
  assert.deepEqual(ids, ['arr1', 'imgBg', 'loop1', 'loop1_t', 'nA'])
  assert.equal(exportSizes.length, 2)
  assert.ok(exportSizes[1] < exportSizes[0])
  assert.ok(snap.pngBase64 && snap.pngBase64.length > 0)

  // onlyIds 指定图片本身时，不额外拉入无关元素
  const onlySnap = await snapshot(api, false, undefined, true, new Set(['nA']))
  const onlyIds = (JSON.parse(onlySnap.sceneJson) as { elements: SceneEl[] }).elements.map((e) => e.id)
  assert.deepEqual(onlyIds, ['nA'])
  assert.equal(onlySnap.pngBase64, null)
})

test('snapshot: 按卡片读取时 PNG 只用该卡成员，序列化与编号仍用整板', async (t) => {
  mockFileReader(t)
  const elements = [
    makeEl('F2', { type: 'frame', name: '左卡', width: 300, height: 200 }),
    makeEl('right', { type: 'frame', name: '右卡', x: 400, width: 300, height: 200 }),
    makeEl('ink', { type: 'freedraw', frameId: 'F2', opacity: 0, locked: true }),
    makeEl('arrow', { type: 'arrow', frameId: 'F2', endBinding: { elementId: 'right-note' } }),
    makeEl('arrow-label', { type: 'text', containerId: 'arrow' }),
    makeEl('right-note', { frameId: 'right', x: 420, opacity: 0, locked: true }),
    makeEl('loose', { x: 30, y: 30 })
  ]
  const hidden: HiddenMap = new Map([
    ['ink', { opacity: 80, locked: false, versionNonce: 7 }], ['right-note', { opacity: 90, locked: false, versionNonce: 7 }]
  ])
  const api = {
    getSceneElements: () => elements,
    getAppState: () => ({ selectedElementIds: {}, width: 1200, height: 800, exportEmbedScene: true }),
    getFiles: () => ({})
  } as unknown as Api
  const exports: { elements: SceneEl[]; exportingFrame?: SceneEl; embed?: boolean }[] = []
  getExcalidrawStub().exportToBlob = async (opts) => {
    exports.push({
      elements: opts?.elements as SceneEl[],
      exportingFrame: opts?.exportingFrame as SceneEl | undefined,
      embed: (opts?.appState as { exportEmbedScene: boolean }).exportEmbedScene
    })
    return new Blob(['png'], { type: 'image/png' })
  }

  const left = await snapshot(api, true, hidden, false, undefined, { frame: 'id:F2' })
  const fullScene = JSON.parse(left.sceneJson) as { elements: SceneEl[] }
  assert.deepEqual(fullScene.elements.map(el => el.id), elements.map(el => el.id))
  assert.equal(fullScene.elements[2].frameId, 'F2')
  assert.deepEqual(exports[0].elements.map(el => el.id), ['F2', 'ink', 'arrow', 'arrow-label'])
  assert.equal(exports[0].elements[1].opacity, 80)
  assert.equal(exports[0].elements[1].locked, false)
  assert.equal(exports[0].exportingFrame?.id, 'F2')
  assert.equal(exports[0].embed, false)
  assert.ok(left.pngBase64)
  assert.equal(elements[2].opacity, 0)

  await snapshot(api, true, hidden, false, undefined, { frame: 'F2' })
  assert.deepEqual(exports[1].elements.map(el => el.id), ['right', 'right-note'])
  const crop = { x: 220, y: 40, w: 240, h: 120 }
  await snapshot(api, true, hidden, false, undefined, { region: crop })
  assert.deepEqual(elementBox(exports[2].exportingFrame!), crop)
  assert.equal(exports[2].embed, false)
  await snapshot(api, true, hidden, false, undefined, { frame: '左卡', region: crop })
  assert.deepEqual(elementBox(exports[3].exportingFrame!), { ...crop, w: 80 })
  assert.deepEqual(exports[3].elements.map(el => el.id), ['F2', 'ink', 'arrow', 'arrow-label'])

  const outside = await snapshot(api, true, hidden, false, undefined, { frame: '左卡', region: { ...crop, x: 400 } })
  assert.equal(outside.pngBase64, null)
  await assert.rejects(snapshot(api, true, hidden, false, undefined, { frame: 'id:missing' }), /找不到题目卡片/)
  await snapshot(api, true, hidden)
  assert.deepEqual(exports[4].elements.map(el => el.id), elements.map(el => el.id))
  assert.equal(exports[4].exportingFrame, undefined)
  assert.equal(exports[4].embed, true)
})

test('userIsBusy: 检测绘制、拖拽、缩放、文字编辑、指针按下与裁剪状态', () => {
  const makeStateApi = (appState: Record<string, unknown>) => ({ getAppState: () => appState }) as unknown as Api
  assert.equal(userIsBusy(makeStateApi({ cursorButton: 'up' })), false)
  for (const flag of [
    { newElement: {} },
    { multiElement: {} },
    { editingTextElement: {} },
    { resizingElement: {} },
    { selectionElement: {} },
    { selectedElementsAreBeingDragged: true },
    { isResizing: true },
    { isRotating: true },
    { cursorButton: 'down' },
    { croppingElementId: 'img-1' }
  ]) {
    assert.equal(userIsBusy(makeStateApi(flag)), true)
  }
})

test('showElements: 已经在视野内不跳动；视野外时按 belowBanner 决定 updateScene 或 scrollToContent', () => {
  const scrollCalls: unknown[] = []
  const sceneUpdates: unknown[] = []
  const makeApi = (scrollX = 0, scrollY = 0) =>
    ({
      getAppState: () => ({ scrollX, scrollY, width: 1000, height: 800, zoom: { value: 1 } }),
      scrollToContent: (...args: unknown[]) => scrollCalls.push(args),
      updateScene: (arg: unknown) => sceneUpdates.push(arg)
    }) as unknown as Api

  // 在可见区内（y=250 >= BANNER_HEIGHT+20=210）：不滚动
  showElements(makeApi(), [makeEl('v1', { x: 100, y: 250, width: 100, height: 60 })], true)
  assert.equal(scrollCalls.length, 0)
  assert.equal(sceneUpdates.length, 0)

  // 被顶部横幅挡住（y=150 < 210）：belowBanner=true 时用 updateScene 挪到横幅下方
  showElements(makeApi(), [makeEl('v2', { x: 100, y: 150, width: 100, height: 60 })], true)
  assert.equal(sceneUpdates.length, 1)
  assert.equal(scrollCalls.length, 0)

  // 视野外且 belowBanner=false：走 scrollToContent
  showElements(makeApi(), [makeEl('v3', { x: 2000, y: 2000, width: 100, height: 60 })], false)
  assert.equal(scrollCalls.length, 1)
})
