import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { resetExcalidrawStub } from './helpers/excalidrawStub.ts'
import type { PendingChanges } from '../src/main/ops.ts'
import type { Api, HiddenMap, SceneEl } from '../src/renderer/src/canvas/types.ts'

const { GHOST_NUDGE_THRESHOLD, nudgeWords, resolveProposal } = await import('../src/renderer/src/canvas/proposal.ts')

function makeEl(id: string, extra: Record<string, unknown> = {}): SceneEl {
  return {
    id,
    type: 'rectangle',
    x: 100,
    y: 100,
    width: 120,
    height: 60,
    strokeColor: '#1971c2',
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

function makeFakeApi(initial: SceneEl[]): { api: Api; getElements: () => SceneEl[] } {
  let elements = initial
  const api = {
    getSceneElements: () => elements.filter((e) => !e.isDeleted),
    getSceneElementsIncludingDeleted: () => elements,
    getAppState: () => ({ selectedElementIds: {} }),
    getFiles: () => ({}),
    updateScene: (arg: { elements?: readonly SceneEl[] }) => {
      if (arg.elements) elements = [...arg.elements]
    }
  } as unknown as Api
  return { api, getElements: () => elements }
}

beforeEach(() => {
  resetExcalidrawStub()
})

test('nudgeWords: 准确给出单向与斜向微调方位描述', () => {
  assert.equal(nudgeWords(40, 3), '右')
  assert.equal(nudgeWords(-40, 3), '左')
  assert.equal(nudgeWords(3, 40), '下')
  assert.equal(nudgeWords(3, -40), '上')
  assert.equal(nudgeWords(30, 30), '右下')
  assert.equal(nudgeWords(-30, -30), '左上')
})

test('resolveProposal (accept=true): 处理局部否决、落点微调阈值、箭头重贴、辅助框删除与提议转正', () => {
  const n1 = makeEl('n1', { x: 50, y: 50, width: 100, height: 60 })
  const n2 = makeEl('n2', { x: 50, y: 200, width: 100, height: 60 })
  const n3 = makeEl('n3', { x: 400, y: 50, width: 100, height: 60 })
  const mkMove1 = makeEl('mk1', { customData: { flyingdraws: { author: 'agent', layer: 'proposal', proposal: 'p1', role: 'marker' } } })
  // mk2 被用户删掉 -> 不同意 n2 移动
  const mkMove2Deleted = makeEl('mk2', { isDeleted: true, customData: { flyingdraws: { author: 'agent', layer: 'proposal', proposal: 'p1', role: 'marker' } } })
  // gh1 被用户微调超过 24px (dx=+40, dy=0)
  const gh1 = makeEl('gh1', { x: 240, y: 50, width: 100, height: 60, customData: { flyingdraws: { author: 'agent', layer: 'proposal', proposal: 'p1', role: 'move-ghost', moveOf: 'mk1' } } })
  const gh2 = makeEl('gh2', { x: 200, y: 200, width: 100, height: 60, customData: { flyingdraws: { author: 'agent', layer: 'proposal', proposal: 'p1', role: 'move-ghost', moveOf: 'mk2' } } })
  // 提议新画的一条带有过期绕障拐点的箭头连着 n1 -> n3
  const propArrow = makeEl('pa1', {
    type: 'arrow',
    x: 150,
    y: 80,
    width: 250,
    height: 30,
    points: [[0, 0], [125, -30], [250, 0]],
    roundness: { type: 2 },
    startBinding: { elementId: 'n1' },
    endBinding: { elementId: 'n3' },
    customData: { flyingdraws: { author: 'agent', agent: 'Fuxi', seat: true, color: '#1971c2', layer: 'proposal', proposal: 'p1' } }
  })
  // 被遮罩的提议节点（模拟筛选中接受提议）
  const propBox = makeEl('pn_new', {
    opacity: 0,
    locked: true,
    strokeStyle: 'dashed',
    customData: { flyingdraws: { author: 'agent', agent: 'Fuxi', seat: true, color: '#1971c2', layer: 'proposal', proposal: 'p1' } }
  })

  const hidden: HiddenMap = new Map([['pn_new', { opacity: 55, locked: false }]])
  const { api, getElements } = makeFakeApi([n1, n2, n3, mkMove1, mkMove2Deleted, gh1, gh2, propArrow, propBox])

  const pending: PendingChanges = {
    updates: [],
    textEdits: [],
    styles: [],
    deletes: [],
    moves: [
      { id: 'N1', kind: 'node', targetKey: 'n1', elementIds: ['n1'], dx: 150, dy: 0, fromBbox: { x: 50, y: 50, w: 100, h: 60 }, toBbox: { x: 200, y: 50, w: 100, h: 60 } },
      { id: 'N2', kind: 'node', targetKey: 'n2', elementIds: ['n2'], dx: 150, dy: 0, fromBbox: { x: 50, y: 200, w: 100, h: 60 }, toBbox: { x: 200, y: 200, w: 100, h: 60 } }
    ],
    markers: [
      { frameId: 'mk1', noteId: 'mkn1', x: 50, y: 50, w: 100, h: 60, tone: 'change', note: '移', targets: ['n1'], summary: '移动「N1」' },
      { frameId: 'mk2', noteId: 'mkn2', x: 50, y: 200, w: 100, h: 60, tone: 'change', note: '移', targets: ['n2'], summary: '移动「N2」' }
    ],
    moveGhosts: [
      { ghostId: 'gh1', frameId: 'mk1', targetKey: 'n1', elementIds: ['n1'], x: 200, y: 50, w: 100, h: 60, dx: 150, dy: 0, label: '移到这里', summary: '移动「N1」' },
      { ghostId: 'gh2', frameId: 'mk2', targetKey: 'n2', elementIds: ['n2'], x: 200, y: 200, w: 100, h: 60, dx: 150, dy: 0, label: '移到这里', summary: '移动「N2」' }
    ]
  }

  assert.equal(GHOST_NUDGE_THRESHOLD, 24)
  const skipped = resolveProposal(api, 'p1', true, pending, hidden)
  assert.deepEqual(skipped, [
    '不同意移动「N2」',
    '接受移动「N1」，但把落点又往右微调了（40, 0）'
  ])

  const finalEls = getElements()
  // n1 移到用户拖后的落点 (240, 50)，n2 保持原地 (50, 200)
  assert.equal(finalEls.find((e) => e.id === 'n1')?.x, 240)
  assert.equal(finalEls.find((e) => e.id === 'n2')?.x, 50)
  // mk1/gh1/gh2 一律删掉
  assert.equal(finalEls.find((e) => e.id === 'mk1')?.isDeleted, true)
  assert.equal(finalEls.find((e) => e.id === 'gh1')?.isDeleted, true)
  assert.equal(finalEls.find((e) => e.id === 'gh2')?.isDeleted, true)
  // propBox 转正为 layer='final', opacity=100, strokeStyle='solid', 且从 hidden 中移除
  const settledBox = finalEls.find((e) => e.id === 'pn_new')!
  assert.equal(settledBox.opacity, 100)
  assert.equal(settledBox.strokeStyle, 'solid')
  assert.equal(settledBox.customData?.flyingdraws?.layer, 'final')
  assert.equal(hidden.has('pn_new'), false)
  // 微调过端点 n1 的提议箭头丢掉过期中间拐点并重贴到新轮廓
  const settledArrow = finalEls.find((e) => e.id === 'pa1') as SceneEl & { points: number[][]; roundness: unknown }
  assert.equal(settledArrow.points.length, 2)
  assert.equal(settledArrow.roundness, null)
})

test('resolveProposal (accept=true, 无 moveGhosts / ghostId 被删 / 小于阈值微调): 兼容旧提议并正确拒绝被删落点框', () => {
  const n1 = makeEl('n1', { x: 10, y: 10, width: 100, height: 60 })
  const n2 = makeEl('n2', { x: 10, y: 120, width: 100, height: 60 })
  const mk1 = makeEl('mk1', { customData: { flyingdraws: { author: 'agent', layer: 'proposal', proposal: 'p2', role: 'marker' } } })
  const mk2 = makeEl('mk2', { customData: { flyingdraws: { author: 'agent', layer: 'proposal', proposal: 'p2', role: 'marker' } } })
  // gh1 微调了 (5, 0) < 24px，执行但不进 skipped；gh2 被删掉，进 skipped
  const gh1 = makeEl('gh1', { x: 115, y: 10, width: 100, height: 60, customData: { flyingdraws: { author: 'agent', layer: 'proposal', proposal: 'p2', role: 'move-ghost', moveOf: 'mk1' } } })

  const { api, getElements } = makeFakeApi([n1, n2, mk1, mk2, gh1])
  const skipped = resolveProposal(
    api,
    'p2',
    true,
    {
      updates: [],
      textEdits: [],
      styles: [],
      deletes: [],
      moves: [],
      markers: [
        { frameId: 'mk1', noteId: 'n_mk1', x: 10, y: 10, w: 100, h: 60, tone: 'change', note: '移', targets: ['n1'], summary: '移动「N1」' },
        { frameId: 'mk2', noteId: 'n_mk2', x: 10, y: 120, w: 100, h: 60, tone: 'change', note: '移', targets: ['n2'], summary: '移动「N2」' }
      ],
      moveGhosts: [
        { ghostId: 'gh1', frameId: 'mk1', targetKey: 'n1', elementIds: ['n1'], x: 110, y: 10, w: 100, h: 60, dx: 100, dy: 0, label: '移', summary: '移动「N1」' },
        { ghostId: 'gh2_missing', frameId: 'mk2', targetKey: 'n2', elementIds: ['n2'], x: 110, y: 120, w: 100, h: 60, dx: 100, dy: 0, label: '移', summary: '移动「N2」' }
      ]
    },
    new Map()
  )
  assert.deepEqual(skipped, ['不同意移动「N2」'])
  assert.equal(getElements().find((e) => e.id === 'n1')?.x, 115)
  assert.equal(getElements().find((e) => e.id === 'n2')?.x, 10)
})

test('resolveProposal (accept=false): 删除全部提议元素与辅助框，并清理悬空绑定', () => {
  const userBox = makeEl('u1', {
    boundElements: [{ id: 'prop_arrow', type: 'arrow' }]
  })
  const propBox = makeEl('p_box', {
    customData: { flyingdraws: { author: 'agent', layer: 'proposal', proposal: 'p3' } }
  })
  const propArrow = makeEl('prop_arrow', {
    type: 'arrow',
    startBinding: { elementId: 'u1' },
    endBinding: { elementId: 'p_box' },
    customData: { flyingdraws: { author: 'agent', layer: 'proposal', proposal: 'p3' } }
  })
  const userArrowDangling = makeEl('u_arrow', {
    type: 'arrow',
    startBinding: { elementId: 'u1' },
    endBinding: { elementId: 'p_box' }
  })
  const mk = makeEl('mk', { customData: { flyingdraws: { author: 'agent', layer: 'proposal', proposal: 'p3', role: 'marker' } } })

  const hidden: HiddenMap = new Map([['p_box', { opacity: 55, locked: false }]])
  const { api, getElements } = makeFakeApi([userBox, propBox, propArrow, userArrowDangling, mk])

  const skipped = resolveProposal(api, 'p3', false, null, hidden)
  assert.deepEqual(skipped, [])
  assert.equal(hidden.size, 0)

  const after = getElements()
  assert.equal(after.find((e) => e.id === 'p_box')?.isDeleted, true)
  assert.equal(after.find((e) => e.id === 'prop_arrow')?.isDeleted, true)
  assert.equal(after.find((e) => e.id === 'mk')?.isDeleted, true)
  // 悬空 boundElements 与 endBinding 已被清理
  assert.deepEqual(after.find((e) => e.id === 'u1')?.boundElements, [])
  const keptArrow = after.find((e) => e.id === 'u_arrow') as SceneEl & { startBinding: unknown; endBinding: unknown }
  assert.equal(keptArrow.isDeleted, false)
  assert.deepEqual(keptArrow.startBinding, { elementId: 'u1' })
  assert.equal(keptArrow.endBinding, null)
})
