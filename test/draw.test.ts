import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  collectShortIdRefs,
  createWriteSerializer,
  describeSceneData,
  unrecordedShortIdConflictMessage,
  type DrawOp
} from '../src/main/ops.ts'
import { buildGraph, type SceneElement } from '../src/main/semantic.ts'

test('createWriteSerializer：排队任务收到 AbortSignal 后立即拒绝且不再执行回调，后续任务不受影响', async () => {
  const serialize = createWriteSerializer().run
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })

  const order: string[] = []
  const first = serialize(async () => {
    order.push('first:start')
    await firstGate
    order.push('first:end')
    return 'one'
  })

  const ac = new AbortController()
  let secondInvoked = false
  const second = serialize(async () => {
    secondInvoked = true
    order.push('second')
    return 'two'
  }, ac.signal)

  const third = serialize(async () => {
    order.push('third')
    return 'three'
  })

  // 在 first 尚未完成前中止 second：second 应立刻以 AbortError 拒绝
  ac.abort()
  await assert.rejects(() => second, (err: Error) => err.name === 'AbortError')
  assert.equal(secondInvoked, false)

  // 放行 first：second 回调绝不可运行，third 正常执行
  releaseFirst()
  assert.equal(await first, 'one')
  assert.equal(await third, 'three')
  assert.equal(secondInvoked, false)
  assert.deepEqual(order, ['first:start', 'first:end', 'third'])

  // 预先已中止的 signal 直接拒绝，且失败任务不污染队列
  const preAborted = new AbortController()
  preAborted.abort()
  let preCalled = false
  await assert.rejects(
    () =>
      serialize(async () => {
        preCalled = true
        return 'nope'
      }, preAborted.signal),
    (err: Error) => err.name === 'AbortError'
  )
  assert.equal(preCalled, false)

  await assert.rejects(() => serialize(async () => { throw new Error('boom') }), /boom/)
  assert.equal(await serialize(async () => 'recovered'), 'recovered')
})

test('collectShortIdRefs 与 unrecordedShortIdConflictMessage：区分版本冲突与非法 ID', () => {
  const ops: DrawOp[] = [
    { op: 'add_node', id: 'N1', label: '覆盖同名新节点' },
    { op: 'add_edge', from: 'N1', to: 'N2' },
    { op: 'update_text', id: 'T3', text: '新字' },
    { op: 'delete_strokes', id: 'S1' },
    { op: 'trace_image', image: 'I2', space: { w: 100, h: 100 }, elements: [{ kind: 'box', x: 0, y: 0, w: 10, h: 10 }] },
    { op: 'move', id: 'stable_id_1', near: 'N4' }
  ]
  assert.deepEqual(collectShortIdRefs(ops).sort(), ['I2', 'N2', 'N4', 'S1', 'T3'])

  // 1. base_version !== ver 且无历史记录时，短 ID 引用返回 conflict 说明而非 invalid
  const msgWithBase = unrecordedShortIdConflictMessage(
    [{ op: 'delete_node', id: 'N2' }],
    1,
    5,
    false
  )
  assert.match(String(msgWithBase), /no record of version 1/)

  // 2. 未提供 base_version（NaN）且当前版本不为 NaN 时，返回需要 base_version 的 conflict 说明
  const msgNoBase = unrecordedShortIdConflictMessage(
    [{ op: 'update_text', id: 'T1', text: '改字' }],
    NaN,
    3,
    false
  )
  assert.match(String(msgNoBase), /base_version is required/)

  // 3. base_version === ver 时（如传了不存在的 'nope' 或 'N99'），不提前拦成 conflict，交给 planOps 报 invalid
  assert.equal(unrecordedShortIdConflictMessage([{ op: 'add_edge', from: 'nope', to: 'N1' }], 5, 5, false), null)
  assert.equal(unrecordedShortIdConflictMessage([{ op: 'delete_node', id: 'N99' }], 5, 5, false), null)

  // 4. 稳定 ID 的只读 trace_image 不受历史缺失阻断
  const stableTrace: DrawOp[] = [
    { op: 'trace_image', image: 'img_stable_ref', space: { w: 100, h: 100 }, elements: [{ kind: 'box', x: 0, y: 0, w: 10, h: 10 }] }
  ]
  assert.equal(unrecordedShortIdConflictMessage(stableTrace, 1, 5, false), null)
})

test('describeSceneData 复用已解析场景对象与预计算 graph，与字符串输入结果完全一致', () => {
  const elements: SceneElement[] = [
    { id: 'n1', type: 'rectangle', x: 0, y: 0, width: 100, height: 60 },
    { id: 'n1t', type: 'text', x: 10, y: 15, width: 80, height: 20, text: '起点', containerId: 'n1' }
  ]
  const sceneObj = { elements, files: null }
  const sceneJson = JSON.stringify(sceneObj)
  const graph = buildGraph(elements, null)

  const fromString = describeSceneData(sceneJson, 7, { format: 'graph', image: 'never' }, null, 'default', 'codex')
  const fromParsed = describeSceneData(sceneObj, 7, { format: 'graph', image: 'never' }, null, 'default', 'codex', graph)

  assert.deepEqual(fromParsed.result, fromString.result)
  assert.equal(fromParsed.graph, graph)
})
