import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { getExcalidrawStub, resetExcalidrawStub } from './helpers/excalidrawStub.ts'
import type { DrawPlan } from '../src/shared/canvasPlan.ts'
import type { Api, AuthorFilter, HiddenMap, SceneEl } from '../src/renderer/src/canvas/types.ts'

const { applyChanges, resnapArrowsToElements, applyPlan } = await import('../src/renderer/src/canvas/applyPlan.ts')

function makeBox(id: string, extra: Record<string, unknown> = {}): SceneEl {
  return {
    id,
    type: 'rectangle',
    x: 100,
    y: 100,
    width: 120,
    height: 60,
    strokeColor: '#1e1e1e',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeStyle: 'solid',
    opacity: 100,
    locked: false,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    boundElements: null,
    ...extra
  } as unknown as SceneEl
}

function makeText(id: string, containerId: string | null, text: string, extra: Record<string, unknown> = {}): SceneEl {
  return {
    id,
    type: 'text',
    containerId,
    x: 120,
    y: 120,
    width: 80,
    height: 25,
    text,
    originalText: text,
    fontSize: 20,
    fontFamily: 1,
    strokeColor: '#1e1e1e',
    opacity: 100,
    locked: false,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    ...extra
  } as unknown as SceneEl
}

function emptyPlan(overrides: Partial<DrawPlan> = {}): DrawPlan {
  return {
    nodes: [],
    edges: [],
    texts: [],
    updates: [],
    textEdits: [],
    styles: [],
    deletes: [],
    moves: [],
    markers: [],
    targetGroups: [],
    existingRefs: [],
    modifiedRefs: [],
    ...overrides
  }
}

beforeEach(() => {
  resetExcalidrawStub()
})

test('applyChanges: 样式修改居中缩放并同步绑定文字颜色', () => {
  const box = makeBox('n1', { x: 100, y: 100, width: 120, height: 60, boundElements: [{ id: 't1', type: 'text' }] })
  const txt = makeText('t1', 'n1', '旧标签')
  const out = applyChanges([box, txt], {
    updates: [],
    textEdits: [],
    styles: [{ elementId: 'n1', color: '#e03131', fill: '#ffe3e3', shape: 'ellipse', w: 200, h: 100 }],
    deletes: []
  })
  const nextBox = out.find((e) => e.id === 'n1')!
  const nextTxt = out.find((e) => e.id === 't1')!
  assert.equal(nextBox.type, 'ellipse')
  assert.equal(nextBox.strokeColor, '#e03131')
  assert.equal(nextBox.backgroundColor, '#ffe3e3')
  assert.equal(nextBox.fillStyle, 'solid')
  // 中心 (160, 130) 不变 -> x=60, y=80
  assert.equal(nextBox.x, 60)
  assert.equal(nextBox.y, 80)
  assert.equal(nextBox.width, 200)
  assert.equal(nextBox.height, 100)
  assert.equal(nextTxt.strokeColor, '#e03131')
})

test('applyChanges (E2-11): updates 更新容器与箭头标签时保留 old.fontFamily 和 old.fontSize（含 sl_m 测量）', () => {
  const seenSkeletons: Record<string, unknown>[] = []
  const stub = getExcalidrawStub()
  const origConvert = stub.convertToExcalidrawElements
  stub.convertToExcalidrawElements = (skeletons, opts) => {
    seenSkeletons.push(...skeletons)
    return origConvert(skeletons, opts)
  }

  const box = makeBox('n1', { boundElements: [{ id: 't_old', type: 'text' }] })
  const boxText = makeText('t_old', 'n1', '旧节点', { fontSize: 28, fontFamily: 3 })
  const arrow = makeBox('e1', {
    type: 'arrow',
    x: 220,
    y: 130,
    width: 100,
    height: 0,
    points: [[0, 0], [100, 0]],
    boundElements: [{ id: 'te_old', type: 'text' }]
  })
  const arrowText = makeText('te_old', 'e1', '旧连线', { fontSize: 16, fontFamily: 5 })

  const out = applyChanges([box, boxText, arrow, arrowText], {
    updates: [
      { elementId: 'n1', textId: 't_new', label: '更长的新节点标签' },
      { elementId: 'e1', textId: 'te_new', label: '新连线标签' }
    ],
    textEdits: [],
    styles: [],
    deletes: []
  })

  const measureSkeleton = seenSkeletons.find((s) => s.id === 'sl_m')
  assert.ok(measureSkeleton, '应调用 sl_m 测量文字宽度')
  assert.equal(measureSkeleton.fontFamily, 3)
  assert.equal(measureSkeleton.fontSize, 28)

  const newBoxText = out.find((e) => e.id === 't_new') as SceneEl & { fontFamily?: number; fontSize?: number }
  const newArrowText = out.find((e) => e.id === 'te_new') as SceneEl & { fontFamily?: number; fontSize?: number }
  assert.equal(newBoxText.fontFamily, 3)
  assert.equal(newBoxText.fontSize, 28)
  assert.equal(newArrowText.fontFamily, 5)
  assert.equal(newArrowText.fontSize, 16)
})

test('applyChanges: textEdits 保留 fontSize / fontFamily 并更新宽高', () => {
  const txt = makeText('t1', null, '短', { fontSize: 24, fontFamily: 2, width: 30, height: 30 })
  const out = applyChanges([txt], {
    updates: [],
    textEdits: [{ elementId: 't1', text: '一段更长的独立文本' }],
    styles: [],
    deletes: []
  })
  const next = out.find((e) => e.id === 't1') as SceneEl & { text?: string; fontFamily?: number; fontSize?: number }
  assert.equal(next.text, '一段更长的独立文本')
  assert.equal(next.fontFamily, 2)
  assert.equal(next.fontSize, 24)
  assert.ok(next.width > 30)
})

test('applyChanges: moves 联动平移绑定文字、支持 toTopLeft，成员缺失则整条跳过', () => {
  const box = makeBox('n1', { x: 100, y: 100, boundElements: [{ id: 't1', type: 'text' }] })
  const txt = makeText('t1', 'n1', '标签', { x: 120, y: 120 })
  const box2 = makeBox('n2', { x: 300, y: 300 })

  const out = applyChanges([box, txt, box2], {
    updates: [],
    textEdits: [],
    styles: [],
    deletes: [],
    moves: [
      {
        id: 'N1',
        kind: 'node',
        targetKey: 'n1',
        elementIds: ['n1'],
        dx: 50,
        dy: 30,
        fromBbox: { x: 100, y: 100, w: 120, h: 60 },
        toBbox: { x: 200, y: 180, w: 120, h: 60 },
        toTopLeft: { x: 200, y: 180 }
      },
      {
        id: 'S_broken',
        kind: 'strokes',
        targetKey: 'n2',
        elementIds: ['n2', 'missing_stroke'],
        dx: 40,
        dy: 40,
        fromBbox: { x: 300, y: 300, w: 120, h: 60 },
        toBbox: { x: 340, y: 340, w: 120, h: 60 }
      }
    ]
  })

  assert.equal(out.find((e) => e.id === 'n1')?.x, 200)
  assert.equal(out.find((e) => e.id === 'n1')?.y, 180)
  assert.equal(out.find((e) => e.id === 't1')?.x, 220)
  assert.equal(out.find((e) => e.id === 't1')?.y, 200)
  // 缺失成员导致整条平移跳过
  assert.equal(out.find((e) => e.id === 'n2')?.x, 300)
})

test('applyChanges: 删除节点时级联删绑定文字与 agent 连线，用户连线仅解绑', () => {
  const n1 = makeBox('n1', { boundElements: [{ id: 't1', type: 'text' }, { id: 'a_agent', type: 'arrow' }, { id: 'a_user', type: 'arrow' }] })
  const n2 = makeBox('n2', { x: 400, boundElements: [{ id: 'a_agent', type: 'arrow' }, { id: 'a_user', type: 'arrow' }] })
  const t1 = makeText('t1', 'n1', '标题')
  const aAgent = makeBox('a_agent', {
    type: 'arrow',
    startBinding: { elementId: 'n1' },
    endBinding: { elementId: 'n2' },
    customData: { flyingdraws: { author: 'agent' } }
  })
  const aUser = makeBox('a_user', {
    type: 'arrow',
    startBinding: { elementId: 'n1' },
    endBinding: { elementId: 'n2' }
  })

  const out = applyChanges([n1, n2, t1, aAgent, aUser], {
    updates: [],
    textEdits: [],
    styles: [],
    deletes: ['n1']
  })
  assert.equal(out.find((e) => e.id === 'n1')?.isDeleted, true)
  assert.equal(out.find((e) => e.id === 't1')?.isDeleted, true)
  assert.equal(out.find((e) => e.id === 'a_agent')?.isDeleted, true)
  const keptUserArrow = out.find((e) => e.id === 'a_user') as SceneEl & { startBinding: unknown; endBinding: unknown }
  assert.equal(keptUserArrow.isDeleted, false)
  assert.equal(keptUserArrow.startBinding, null)
  assert.deepEqual(keptUserArrow.endBinding, { elementId: 'n2' })
})

test('applyChanges & resnapArrowsToElements: 区分 reroute、用户折点、肘形线与 dropInterior', () => {
  const n1 = makeBox('n1', { x: 0, y: 0, width: 100, height: 60 })
  const n2 = makeBox('n2', { x: 300, y: 0, width: 100, height: 60 })
  const agentArrow = makeBox('a_agent', {
    type: 'arrow',
    x: 108,
    y: 30,
    width: 184,
    height: 40,
    points: [[0, 0], [90, 40], [184, 0]],
    roundness: { type: 2 },
    startBinding: { elementId: 'n1' },
    endBinding: { elementId: 'n2' },
    customData: { flyingdraws: { author: 'agent' } }
  })
  const userArrow = makeBox('a_user', {
    type: 'arrow',
    x: 108,
    y: 30,
    width: 184,
    height: 50,
    points: [[0, 0], [90, -50], [184, 0]],
    startBinding: { elementId: 'n1' },
    endBinding: { elementId: 'n2' }
  })
  const elbowArrow = makeBox('a_elbow', {
    type: 'arrow',
    x: 108,
    y: 30,
    width: 184,
    height: 0,
    points: [[0, 0], [92, 0], [92, 20], [184, 20]],
    elbowed: true,
    fixedSegments: [{ index: 1 }],
    startBinding: { elementId: 'n1' },
    endBinding: { elementId: 'n2' }
  })

  const out = applyChanges([n1, n2, agentArrow, userArrow, elbowArrow], {
    updates: [],
    textEdits: [],
    styles: [],
    deletes: [],
    moves: [
      {
        id: 'N2',
        kind: 'node',
        targetKey: 'n2',
        elementIds: ['n2'],
        dx: 0,
        dy: 100,
        fromBbox: { x: 300, y: 0, w: 100, h: 60 },
        toBbox: { x: 300, y: 100, w: 100, h: 60 }
      }
    ]
  })
  const nextAgent = out.find((e) => e.id === 'a_agent') as SceneEl & { points: number[][]; roundness: unknown }
  const nextUser = out.find((e) => e.id === 'a_user') as SceneEl & { points: number[][] }
  const nextElbow = out.find((e) => e.id === 'a_elbow') as SceneEl & { fixedSegments: unknown }
  // agent 过期绕障拐点被清除，roundness 置 null；用户手画拐点保留；肘形箭头清 fixedSegments
  assert.equal(nextAgent.points.length, 2)
  assert.equal(nextAgent.roundness, null)
  assert.equal(nextUser.points.length, 3)
  assert.equal(nextElbow.fixedSegments, null)

  // resnapArrowsToElements dropInteriorFor 清掉指定箭头中间拐点
  const resnapped = resnapArrowsToElements([n1, n2, userArrow], ['a_user'], new Set(['a_user']))
  const droppedUser = resnapped.find((e) => e.id === 'a_user') as SceneEl & { points: number[][]; roundness: unknown }
  assert.equal(droppedUser.points.length, 2)
  assert.equal(droppedUser.roundness, null)
})

test('applyPlan: userIsBusy 中止/签名冲突校验/missing ref 校验，以及 proposal/final/filter 落盘', async () => {
  let busy = true
  let elements: SceneEl[] = [makeBox('n1', { x: 10, y: 10, version: 1 })]
  const hidden: HiddenMap = new Map()
  let currentFilter: AuthorFilter = 'user'
  const api = {
    getSceneElements: () => elements.filter((e) => !e.isDeleted),
    getSceneElementsIncludingDeleted: () => elements,
    getAppState: () => ({
      cursorButton: busy ? 'down' : 'up',
      selectedElementIds: {},
      scrollX: 0,
      scrollY: 0,
      width: 1200,
      height: 800,
      zoom: { value: 1 }
    }),
    getFiles: () => ({}),
    updateScene: (arg: { elements?: readonly SceneEl[] }) => {
      if (arg.elements) elements = [...arg.elements]
    },
    scrollToContent: () => undefined
  } as unknown as Api

  // 1) 等待期间画板切换（isStale = true）立即报错
  await assert.rejects(
    () =>
      applyPlan(
        api,
        emptyPlan({ modifiedRefs: ['n1'] }),
        null,
        'Fuxi',
        true,
        '#1971c2',
        hidden,
        () => currentFilter,
        'Fuxi',
        () => true
      ),
    /active board or scene changed/
  )

  // 2) 等待期间元素被用户改了版本 -> 拒绝执行
  busy = true
  setTimeout(() => {
    elements = [makeBox('n1', { x: 50, y: 10, version: 2 })]
    busy = false
  }, 30)
  await assert.rejects(
    () =>
      applyPlan(
        api,
        emptyPlan({ modifiedRefs: ['n1'] }),
        null,
        'Fuxi',
        true,
        '#1971c2',
        hidden,
        () => currentFilter,
        'Fuxi',
        () => false
      ),
    /was just changed by the user/
  )

  // 3) missing existingRefs
  busy = false
  await assert.rejects(
    () =>
      applyPlan(
        api,
        emptyPlan({ existingRefs: ['missing-id'] }),
        null,
        'Fuxi',
        true,
        '#1971c2',
        hidden,
        () => currentFilter,
        'Fuxi',
        () => false
      ),
    /was just deleted by the user/
  )

  // 4) proposal 模式下生成虚线半透明元素 + marker + moveGhost，且按 filter='user' 遮罩新 agent 元素
  const plan = emptyPlan({
    nodes: [{ key: 'N2', elementId: 'n2', shape: 'rectangle', label: '新节点', x: 200, y: 100, w: 140, h: 60 }],
    markers: [{ frameId: 'mk1', noteId: 'mkn1', x: 10, y: 10, w: 120, h: 60, tone: 'change', note: '说明', targets: ['n1'], summary: '改' }],
    moveGhosts: [{ ghostId: 'gh1', frameId: 'mk1', targetKey: 'n1', elementIds: ['n1'], x: 80, y: 80, w: 120, h: 60, dx: 30, dy: 70, label: '移到这里', summary: '移动' }]
  })
  await applyPlan(
    api,
    plan,
    'prop-1',
    'Fuxi',
    true,
    '#1971c2',
    hidden,
    () => currentFilter,
    'Fuxi',
    () => false
  )
  const n2 = elements.find((e) => e.id === 'n2')!
  assert.equal(n2.customData?.flyingdraws?.layer, 'proposal')
  assert.equal(n2.customData?.flyingdraws?.proposal, 'prop-1')
  // filter='user' 时，hidden 应记录新画的 agent 元素原始 opacity=55 并将其在场景上遮罩为 0
  assert.equal(n2.opacity, 0)
  assert.equal(hidden.get('n2')?.opacity, 55)
  assert.ok(elements.some((e) => e.id === 'mk1' && e.customData?.flyingdraws?.role === 'marker'))
  assert.ok(elements.some((e) => e.id === 'gh1' && e.customData?.flyingdraws?.role === 'move-ghost'))
})

test('代理写的字统一用楷体和默认字号，给了字号按给的；改别人写的字不换字体', async () => {
  let elements: SceneEl[] = [makeBox('blank'), makeBox('n1', { boundElements: [{ id: 't1', type: 'text' }] }), makeText('t1', 'n1', '我自己写的', { fontSize: 28, fontFamily: 5 })]
  const api = {
    getSceneElements: () => elements.filter((e) => !e.isDeleted),
    getSceneElementsIncludingDeleted: () => elements,
    getAppState: () => ({ cursorButton: 'up', selectedElementIds: {}, scrollX: 0, scrollY: 0, width: 1200, height: 800, zoom: { value: 1 } }),
    getFiles: () => ({}),
    updateScene: (arg: { elements?: readonly SceneEl[] }) => { if (arg.elements) elements = [...arg.elements] },
    scrollToContent: () => undefined
  } as unknown as Api
  const plan = emptyPlan({
    nodes: [
      { key: 'a', elementId: 'a', shape: 'rectangle', label: '求导', x: 0, y: 300, w: 140, h: 60 },
      { key: 'b', elementId: 'b', shape: 'rectangle', label: '小字', x: 300, y: 300, w: 140, h: 60, fontSize: 14, traced: true }
    ],
    edges: [{ elementId: 'e', fromElementId: 'a', toElementId: 'b', x: 140, y: 330, points: [[0, 0], [160, 0]], label: '令导数为零' }],
    texts: [{ elementId: 'note', text: '先看定义域', x: 0, y: 400 }],
    updates: [
      { elementId: 'blank', textId: 'blank_t', label: '补上标签' },
      { elementId: 'n1', textId: 'n1_t', label: '改过的字' }
    ]
  })
  await applyPlan(api, plan, null, 'Fuxi', true, '#1971c2', new Map(), () => 'all', 'Fuxi', () => false)
  const font = (text: string) => {
    const el = elements.find((e) => e.type === 'text' && !e.isDeleted && (e as { text?: string }).text === text) as { fontFamily?: number; fontSize?: number } | undefined
    return [el?.fontFamily, el?.fontSize]
  }
  assert.deepEqual(['求导', '令导数为零', '先看定义域', '补上标签'].map(font), [[4, 24], [4, 24], [4, 24], [4, 24]])
  assert.deepEqual(font('小字'), [4, 14])
  assert.deepEqual(font('改过的字'), [5, 28])
})
