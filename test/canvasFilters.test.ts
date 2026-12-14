import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { resetExcalidrawStub } from './helpers/excalidrawStub.ts'
import type { Api, HiddenMap, SceneEl } from '../src/renderer/src/canvas/types.ts'

const {
  extractSeats,
  isDynamicSeats,
  seatsKeyOf,
  primaryAgentOf,
  matchesFilter,
  applyAuthorFilter,
  reconcileHiddenState
} = await import('../src/renderer/src/canvas/filters.ts')

function makeEl(id: string, extra: Record<string, unknown> = {}): SceneEl {
  return {
    id,
    type: 'rectangle',
    x: 0,
    y: 0,
    width: 100,
    height: 60,
    strokeColor: '#1971c2',
    opacity: 100,
    locked: false,
    version: 3,
    versionNonce: 10,
    isDeleted: false,
    ...extra
  } as unknown as SceneEl
}

function makeFakeApi(initial: SceneEl[]): {
  api: Api
  getElements: () => SceneEl[]
  updates: Array<{ elements?: readonly SceneEl[]; captureUpdate?: unknown }>
} {
  let elements = initial
  const updates: Array<{ elements?: readonly SceneEl[]; captureUpdate?: unknown }> = []
  const api = {
    getSceneElements: () => elements.filter((e) => !e.isDeleted),
    getSceneElementsIncludingDeleted: () => elements,
    getAppState: () => ({ selectedElementIds: {}, zoom: { value: 1 }, scrollX: 0, scrollY: 0, width: 1000, height: 800 }),
    getFiles: () => ({}),
    updateScene: (arg: { elements?: readonly SceneEl[]; captureUpdate?: unknown }) => {
      updates.push(arg)
      if (arg.elements) elements = [...arg.elements]
    }
  } as unknown as Api
  return { api, getElements: () => elements, updates }
}

beforeEach(() => {
  resetExcalidrawStub()
})

test('extractSeats / isDynamicSeats / seatsKeyOf / primaryAgentOf 准确提取席位与主代理', () => {
  const els = [
    makeEl('u1'),
    makeEl('m1', { customData: { flyingdraws: { author: 'agent', agent: 'GhostMarker', role: 'marker' } } }),
    makeEl('g1', { customData: { flyingdraws: { author: 'agent', agent: 'GhostMove', role: 'move-ghost' } } }),
    makeEl('d1', { isDeleted: true, customData: { flyingdraws: { author: 'agent', agent: 'DeletedSeat', seat: true } } }),
    makeEl('a1', { customData: { flyingdraws: { author: 'agent', agent: 'Fuxi', color: '#1971c2' } } }),
    makeEl('a1b', { customData: { flyingdraws: { author: 'agent', agent: 'Fuxi', seat: true, color: '#2b8a3e' } } }),
    makeEl('a2', { customData: { flyingdraws: { author: 'agent' } } })
  ]
  const info = extractSeats(els)
  assert.equal(info.hasAnonAgent, true)
  assert.deepEqual(info.seats, [{ name: 'Fuxi', color: '#2b8a3e', explicit: true }])
  assert.equal(isDynamicSeats(info), true)
  assert.equal(seatsKeyOf(info), 'Fuxi:#2b8a3e:1#1')

  assert.equal(
    isDynamicSeats({ seats: [{ name: 'Fuxi', color: '#1971c2', explicit: false }], hasAnonAgent: false }),
    false
  )
  assert.equal(primaryAgentOf(els, 'Codex'), 'Codex')
  assert.equal(primaryAgentOf([makeEl('u1'), makeEl('a1', { customData: { flyingdraws: { author: 'agent', agent: 'Fuxi' } } })], null), 'Fuxi')
})

test('matchesFilter: 支持 all / user / agent / other / seat:<name> 以及绑定文字继承容器作者', () => {
  const userBox = makeEl('u1')
  const userTxt = makeEl('u1_t', { type: 'text', containerId: 'u1' })
  const fuxiBox = makeEl('a1', { customData: { flyingdraws: { author: 'agent', agent: 'Fuxi', seat: true } } })
  const fuxiTxt = makeEl('a1_t', { type: 'text', containerId: 'a1' })
  const codexBox = makeEl('a2', { customData: { flyingdraws: { author: 'agent', agent: 'Codex', seat: true } } })
  const anonBox = makeEl('a3', { customData: { flyingdraws: { author: 'agent' } } })
  const byId = new Map([userBox, userTxt, fuxiBox, fuxiTxt, codexBox, anonBox].map((e) => [e.id, e]))

  assert.equal(matchesFilter(userBox, byId, 'all', 'Fuxi', false), true)
  assert.equal(matchesFilter(userTxt, byId, 'user', 'Fuxi', true), true)
  assert.equal(matchesFilter(fuxiTxt, byId, 'user', 'Fuxi', true), false)
  assert.equal(matchesFilter(fuxiTxt, byId, 'seat:Fuxi', 'Fuxi', true), true)
  assert.equal(matchesFilter(codexBox, byId, 'seat:Fuxi', 'Fuxi', true), false)
  assert.equal(matchesFilter(codexBox, byId, 'other', 'Fuxi', false), true)
  assert.equal(matchesFilter(fuxiBox, byId, 'agent', 'Fuxi', false), true)
  assert.equal(matchesFilter(fuxiBox, byId, 'agent', 'Fuxi', true), false)
  assert.equal(matchesFilter(anonBox, byId, 'agent', 'Fuxi', true), true)
})

test('applyAuthorFilter: 遮罩不匹配元素时保留 version 并用 CaptureUpdateAction.NEVER，且跳过已删除元素', () => {
  const u1 = makeEl('u1', { opacity: 80, locked: false, version: 5 })
  const a1 = makeEl('a1', { opacity: 100, locked: false, version: 7, customData: { flyingdraws: { author: 'agent', agent: 'Fuxi' } } })
  const del = makeEl('d1', { isDeleted: true, opacity: 100, locked: false, version: 9 })
  const { api, getElements, updates } = makeFakeApi([u1, a1, del])
  const hidden: HiddenMap = new Map()

  applyAuthorFilter(api, 'user', hidden, 'Fuxi', false)
  assert.equal(updates[0].captureUpdate, 'NEVER')
  assert.equal(hidden.size, 1)
  assert.deepEqual(hidden.get('a1'), { opacity: 100, locked: false, versionNonce: 10 })

  const after = getElements()
  assert.equal(after.find((e) => e.id === 'u1')?.opacity, 80)
  assert.equal(after.find((e) => e.id === 'a1')?.opacity, 0)
  assert.equal(after.find((e) => e.id === 'a1')?.locked, true)
  assert.equal(after.find((e) => e.id === 'a1')?.version, 7)
  assert.equal(after.find((e) => e.id === 'd1')?.opacity, 100)

  // 切回 all 时恢复原始 opacity 与 locked
  applyAuthorFilter(api, 'all', hidden, 'Fuxi', false)
  assert.equal(hidden.size, 0)
  assert.equal(getElements().find((e) => e.id === 'a1')?.opacity, 100)
  assert.equal(getElements().find((e) => e.id === 'a1')?.locked, false)
})

test('reconcileHiddenState: 修复 Undo/Redo 下 hiddenStateRef 与画布元素失步', () => {
  // 1) filter === 'all' 时清理残余 hidden
  const staleHidden: HiddenMap = new Map([['x', { opacity: 100, locked: false, versionNonce: 7 }]])
  assert.deepEqual(reconcileHiddenState([], null, staleHidden, 'all'), { changed: true, needsReapply: false })
  assert.equal(staleHidden.size, 0)

  // 2) Undo 删除了被隐藏的图元 -> 清理 hidden，无需重应用
  const hiddenDel: HiddenMap = new Map([['a1', { opacity: 100, locked: false, versionNonce: 7 }]])
  const resDel = reconcileHiddenState(
    [makeEl('u1'), makeEl('a1', { isDeleted: true, opacity: 0, locked: true })],
    null,
    hiddenDel,
    'user'
  )
  assert.deepEqual(resDel, { changed: true, needsReapply: false })
  assert.equal(hiddenDel.size, 0)

  // 3) Undo 把被隐藏图元恢复为可见（opacity: 100, locked: false）-> 删掉旧 hidden 记录并要求重应用
  const hiddenUnmasked: HiddenMap = new Map([['a1', { opacity: 100, locked: false, versionNonce: 7 }]])
  const resUnmasked = reconcileHiddenState(
    [
      makeEl('u1'),
      makeEl('a1', { opacity: 100, locked: false, customData: { flyingdraws: { author: 'agent', agent: 'Fuxi' } } })
    ],
    null,
    hiddenUnmasked,
    'user'
  )
  assert.deepEqual(resUnmasked, { changed: true, needsReapply: true })
  assert.equal(hiddenUnmasked.size, 0)

  // 4) Redo 把之前已删除的不匹配图元重新变为存活（isDeleted: true -> false）-> 要求重应用筛选
  const hiddenEmpty: HiddenMap = new Map()
  const prevEls = [makeEl('u1'), makeEl('a1', { isDeleted: true, customData: { flyingdraws: { author: 'agent', agent: 'Fuxi' } } })]
  const currEls = [makeEl('u1'), makeEl('a1', { isDeleted: false, opacity: 100, customData: { flyingdraws: { author: 'agent', agent: 'Fuxi' } } })]
  assert.deepEqual(reconcileHiddenState(currEls, prevEls, hiddenEmpty, 'user'), {
    changed: false,
    needsReapply: true
  })

  // 5) Redo 恢复的是匹配当前筛选的图元（user）-> 不触发重应用
  const prevMatch = [makeEl('u2', { isDeleted: true })]
  const currMatch = [makeEl('u2', { isDeleted: false })]
  assert.deepEqual(reconcileHiddenState(currMatch, prevMatch, hiddenEmpty, 'user'), {
    changed: false,
    needsReapply: false
  })
})

test('applyAuthorFilter: 不匹配的题目卡片只上锁不隐藏，里面匹配的成员照常可见', () => {
  const frame = makeEl('fr', { type: 'frame', opacity: 100, locked: false, version: 4 })
  const userImg = makeEl('img', { type: 'image', frameId: 'fr' })
  const agentTxt = makeEl('t1', { type: 'text', frameId: 'fr', customData: { flyingdraws: { author: 'agent', agent: 'Fuxi' } } })
  const { api, getElements } = makeFakeApi([frame, userImg, agentTxt])
  const hidden: HiddenMap = new Map()

  applyAuthorFilter(api, 'agent', hidden, 'Fuxi', false)
  const fr = getElements().find((e) => e.id === 'fr')
  // 卡片透明度会乘到成员上，所以卡片保持原透明度，只上锁（全选、拖动都带不走它和里面被遮住的成员）
  assert.equal(fr?.opacity, 100)
  assert.equal(fr?.locked, true)
  assert.equal(fr?.version, 4)
  assert.deepEqual(hidden.get('fr'), { opacity: 100, locked: false, versionNonce: 10 })
  assert.equal(getElements().find((e) => e.id === 'img')?.opacity, 0)
  assert.equal(getElements().find((e) => e.id === 't1')?.opacity, 100)

  // 上锁但不透明的卡片不能被当成「遮罩被撤销」而从 hidden 里丢掉
  const recon = reconcileHiddenState(getElements(), getElements(), hidden, 'agent', 'Fuxi')
  assert.equal(recon.needsReapply, false)
  assert.equal(hidden.has('fr'), true)
  // 卡片被解锁（比如撤销）时才算失步
  const unlocked = getElements().map((e) => (e.id === 'fr' ? ({ ...e, locked: false } as SceneEl) : e))
  assert.equal(reconcileHiddenState(unlocked, getElements(), new Map(hidden), 'agent', 'Fuxi').needsReapply, true)

  applyAuthorFilter(api, 'all', hidden, 'Fuxi', false)
  assert.equal(getElements().find((e) => e.id === 'fr')?.locked, false)
  assert.equal(getElements().find((e) => e.id === 'img')?.opacity, 100)
})

test('applyAuthorFilter: 先全选再切筛选时，被遮住和上锁的元素移出选区', () => {
  const frame = makeEl('fr', { type: 'frame' })
  const userImg = makeEl('img', { type: 'image', frameId: 'fr' })
  const agentTxt = makeEl('t1', { type: 'text', customData: { flyingdraws: { author: 'agent', agent: 'Fuxi' } } })
  const { api, updates } = makeFakeApi([frame, userImg, agentTxt])
  const selectAll = { selectedElementIds: { fr: true, img: true, t1: true } }
  const withSelection = { ...api, getAppState: () => ({ ...api.getAppState(), ...selectAll }) } as unknown as Api
  const hidden: HiddenMap = new Map()

  applyAuthorFilter(withSelection, 'agent', hidden, 'Fuxi', false)
  const appState = (updates[0] as { appState?: { selectedElementIds: Record<string, true>; selectedGroupIds: Record<string, true> } }).appState
  assert.deepEqual(appState?.selectedElementIds, { t1: true })
  assert.deepEqual(appState?.selectedGroupIds, {})

  // 选区里没有要遮的元素时不动选区
  applyAuthorFilter(api, 'agent', new Map(), 'Fuxi', false)
  assert.equal('appState' in updates[1], false)
})

test('applyAuthorFilter: pinned 里的元素（自测时还没揭开的讲解）在「全部」筛选下也遮住，和作者筛选叠加', () => {
  const agent = { customData: { flyingdraws: { author: 'agent', agent: 'Fuxi' } } }
  const u1 = makeEl('u1')
  const a1 = makeEl('a1', { ...agent, version: 7 })
  const a2 = makeEl('a2', agent)
  const { api, getElements } = makeFakeApi([u1, a1, a2])
  const hidden: HiddenMap = Object.assign(new Map(), { pinned: new Set(['a1']) })

  applyAuthorFilter(api, 'all', hidden, 'Fuxi', false)
  const byId = (id: string) => getElements().find((e) => e.id === id)
  assert.deepEqual([...hidden.keys()], ['a1'])
  assert.equal(byId('a1')?.opacity, 0)
  assert.equal(byId('a1')?.locked, true)
  assert.equal(byId('a1')?.version, 7)
  assert.equal(byId('a2')?.opacity, 100)

  // 叠加「只看我画的」：a2 被筛选遮住，a1 仍按 pinned 遮着
  applyAuthorFilter(api, 'user', hidden, 'Fuxi', false)
  assert.deepEqual([...hidden.keys()].sort(), ['a1', 'a2'])
  // 只看代理画的：a2 露出来，用户画的 u1 被筛选遮住，a1 仍按 pinned 遮着
  applyAuthorFilter(api, 'agent', hidden, 'Fuxi', false)
  assert.deepEqual([...hidden.keys()].sort(), ['a1', 'u1'])
  assert.equal(byId('a2')?.opacity, 100)

  // 每次应用都会 clear() 遮罩记录，但不会清掉 pinned；揭开（从 pinned 拿掉）后重新应用就恢复原样
  assert.equal(hidden.pinned?.size, 1)
  hidden.pinned?.delete('a1')
  applyAuthorFilter(api, 'all', hidden, 'Fuxi', false)
  assert.equal(hidden.size, 0)
  assert.equal(byId('a1')?.opacity, 100)
  assert.equal(byId('a1')?.locked, false)
})

test('reconcileHiddenState / masking: 有 pinned 时「全部」筛选也不清遮罩记录，撤销恢复的 pinned 元素要重新遮', async () => {
  const { masking } = await import('../src/renderer/src/canvas/filters.ts')
  const agent = { customData: { flyingdraws: { author: 'agent', agent: 'Fuxi' } } }
  const hidden: HiddenMap = Object.assign(new Map([['a1', { opacity: 100, locked: false, versionNonce: 7 }]]), { pinned: new Set(['a1', 'a2']) })
  assert.equal(masking('all', hidden), true)
  assert.equal(masking('all', new Map()), false)
  assert.equal(masking('user', new Map()), true)

  // 遮着的 a1 原样还在：什么都不用做
  const masked = [makeEl('a1', { ...agent, opacity: 0, locked: true })]
  assert.deepEqual(reconcileHiddenState(masked, null, hidden, 'all'), { changed: false, needsReapply: false })
  assert.equal(hidden.size, 1)

  // 撤销把删掉的 pinned 元素 a2 恢复回来：要求重新遮
  const prev = [makeEl('a2', { ...agent, isDeleted: true })]
  const curr = [makeEl('a1', { ...agent, opacity: 0, locked: true }), makeEl('a2', { ...agent, isDeleted: false })]
  assert.deepEqual(reconcileHiddenState(curr, prev, hidden, 'all'), { changed: false, needsReapply: true })

  // pinned 空了以后回到原来的行为：「全部」筛选清掉残留记录
  hidden.pinned?.clear()
  assert.deepEqual(reconcileHiddenState(masked, null, hidden, 'all'), { changed: true, needsReapply: false })
  assert.equal(hidden.size, 0)
})
