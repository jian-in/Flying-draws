import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planOps, rebaseOps, toProposalPlan, unrecordedShortIdConflictMessage, type DrawOp } from '../src/main/ops.ts'
import { buildGraph, type SceneElement } from '../src/main/semantic.ts'
import type { Api, SceneEl } from '../src/renderer/src/canvas/types.ts'
import './helpers/excalidrawStub.ts'

const { applyPlan } = await import('../src/renderer/src/canvas/applyPlan.ts')
const { resolveProposal } = await import('../src/renderer/src/canvas/proposal.ts')

const image = (id: string, y = 0, customData?: SceneElement['customData']): SceneElement =>
  ({ id, type: 'image', x: 0, y, width: 200, height: 70, fileId: id, customData })

function plan(elements: SceneElement[], ops: DrawOp[]) {
  let id = 0
  return planOps(ops, buildGraph(elements), () => 'created-' + ++id, { elements })
}

test('delete_image 能按 I 编号删公式图，并按稳定 ID 删普通图片', () => {
  const elements = [
    image('formula', 0, { flyingdraws: { math: 'x^2' } }),
    image('photo', 200),
    { id: 'note', type: 'text', x: 300, y: 200, width: 100, height: 25, text: '保留' }
  ]
  const result = plan(elements, [{ op: 'delete_image', id: 'I1' }, { op: 'delete_image', id: 'photo' }])
  assert.deepEqual(result.deletes, ['formula', 'photo'])
  assert.deepEqual(result.modifiedRefs, ['formula', 'photo'])
  assert.deepEqual(result.targetGroups, [['formula'], ['photo']])
  assert.throws(() => plan(elements, [{ op: 'delete_image', id: 'note' }]), /unknown image "note"/)
})

test('delete_image 拒绝删未答复提议中的图片', () => {
  const elements = [image('pending', 0, { flyingdraws: { layer: 'proposal', proposal: 'draft' } })]
  for (const id of ['I1', 'pending']) {
    assert.throws(() => plan(elements, [{ op: 'delete_image', id }]), /proposal the user has not answered/)
  }
})

test('delete_image 把旧 I 编号映射到换号后的同一张图', () => {
  const previous = [image('first'), image('target', 200)]
  const current = [image('inserted', -200), ...previous]
  const rebased = rebaseOps([{ op: 'delete_image', id: 'I2' }], buildGraph(previous).images, buildGraph(current))
  assert.deepEqual(rebased, { ops: [{ op: 'delete_image', id: 'I3' }], gone: [] })
  assert.deepEqual(plan(current, rebased.ops).deletes, ['target'])
})

test('delete_image 缺少旧版本记录时拒绝按短号删除', () => {
  const ops: DrawOp[] = [{ op: 'delete_image', id: 'I2' }]
  assert.match(unrecordedShortIdConflictMessage(ops, 1, 3, false) ?? '', /no record of version 1/)
  assert.match(unrecordedShortIdConflictMessage(ops, NaN, 3, false) ?? '', /base_version is required/)
  assert.equal(unrecordedShortIdConflictMessage(ops, 1, 3, true), null)
})

test('delete_image 提议显示删除标记，接受删除，拒绝保留原图', async () => {
  const initial = [image('formula', 0, { flyingdraws: { math: 'x^2' } }), image('keep', 200)]
  const draft = plan(initial, [{ op: 'delete_image', id: 'I1' }])
  let id = 0
  const { plan: preview, pending } = toProposalPlan(draft, {
    box: (ref) => ref === 'formula' ? { x: 0, y: 0, w: 200, h: 70 } : null,
    name: () => '图片 I1'
  }, () => 'marker-' + ++id)
  assert.deepEqual(preview.deletes, [])
  assert.deepEqual(preview.markers.map(({ tone, targets, summary }) => ({ tone, targets, summary })), [
    { tone: 'delete', targets: ['formula'], summary: '删除图片 I1' }
  ])
  assert.deepEqual(pending?.deletes, ['formula'])

  for (const accept of [false, true]) {
    let elements = structuredClone(initial) as unknown as SceneEl[]
    const api = {
      getSceneElements: () => elements.filter((el) => !el.isDeleted),
      getSceneElementsIncludingDeleted: () => elements,
      getAppState: () => ({ selectedElementIds: {}, scrollX: 0, scrollY: 0, zoom: { value: 1 }, width: 1200, height: 800 }),
      getFiles: () => ({}),
      scrollToContent: () => undefined,
      updateScene: ({ elements: next }: { elements?: SceneEl[] }) => { if (next) elements = next }
    } as unknown as Api
    const hidden = new Map()
    const find = (ref: string) => elements.find((el) => el.id === ref)
    await applyPlan(api, preview, 'proposal-1', 'Codex', true, null, hidden, () => 'all', null, () => false)
    assert.ok(find('formula') && !find('formula')?.isDeleted)
    assert.ok(find(preview.markers[0].frameId) && !find(preview.markers[0].frameId)?.isDeleted)
    resolveProposal(api, 'proposal-1', accept, pending, hidden)
    assert.equal(Boolean(find('formula')?.isDeleted), accept)
    assert.ok(!find('keep')?.isDeleted)
    assert.equal(find(preview.markers[0].frameId)?.isDeleted, true)
  }
})
