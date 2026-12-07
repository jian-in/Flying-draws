import assert from 'node:assert/strict'
import { test } from 'node:test'
import { FRAME_GAP, FRAME_PAD } from '../src/shared/canvasPlan.ts'
import type { SceneEl } from '../src/renderer/src/canvas/types.ts'
import './helpers/excalidrawStub.ts'

const { annotationsOn, frameSizeFor, makeFrameElement, planNewFrames, uniqueFrameTitle, wrapInFrame } = await import('../src/renderer/src/canvas/frameInsert.ts')

const el = (fields: Record<string, unknown>) => ({ isDeleted: false, angle: 0, ...fields }) as unknown as SceneEl
const frame = (id: string, x: number, y: number, name = id, w = 640, h = 320) => el({ id, type: 'frame', name, x, y, width: w, height: h })

test('makeFrameElement 带 children 转换，坐标为 0 时也按给定几何写回', () => {
  const f = makeFrameElement('fr1', '例 1', { x: 0, y: 0, w: 500, h: 300 }) as unknown as Record<string, unknown>
  assert.equal(f.type, 'frame')
  assert.equal(f.name, '例 1')
  assert.deepEqual([f.x, f.y, f.width, f.height], [0, 0, 500, 300])
})

test('planNewFrames：空画板从内容下方开始，往右排，每行 4 张后换行并与行首左对齐', () => {
  const boxes = planNewFrames([el({ id: 't', type: 'text', x: 100, y: 100, width: 300, height: 40 })], Array.from({ length: 6 }, () => ({ w: 500, h: 300 })))
  assert.equal(boxes[0].x, 100)
  assert.equal(boxes[0].y, 140 + FRAME_GAP)
  for (let i = 1; i < 4; i += 1) {
    assert.equal(boxes[i].y, boxes[0].y)
    assert.equal(boxes[i].x, boxes[i - 1].x + 500 + FRAME_GAP)
  }
  assert.equal(boxes[4].x, boxes[0].x)
  assert.equal(boxes[4].y, boxes[0].y + 300 + FRAME_GAP)
  assert.equal(boxes[5].y, boxes[4].y)
})

test('planNewFrames：接在已有卡片后面，本行已有的张数也算进每行 4 张', () => {
  const existing = [frame('a', 100, 100), frame('b', 820, 100), frame('c', 1540, 100)]
  const [d, e] = planNewFrames(existing, [{ w: 500, h: 300 }, { w: 500, h: 300 }])
  assert.deepEqual([d.x, d.y], [1540 + 640 + FRAME_GAP, 100])
  assert.equal(e.x, 100)
  assert.equal(e.y, 100 + 320 + FRAME_GAP)
})

test('planNewFrames：不压到已有内容', () => {
  const existing = [frame('a', 100, 100), el({ id: 'img', type: 'image', x: 800, y: 120, width: 200, height: 100 })]
  const [box] = planNewFrames(existing, [{ w: 500, h: 300 }])
  assert.ok(box.x >= 1000 + FRAME_GAP, `x=${box.x}`)
})

test('frameSizeFor：成员竖排加四周留白', () => {
  assert.deepEqual(frameSizeFor([{ w: 400, h: 100 }, { w: 480, h: 60 }], 16), { w: 480 + FRAME_PAD * 2, h: 176 + FRAME_PAD * 2 })
})

test('uniqueFrameTitle 撞名时加序号', () => {
  const scene = [frame('a', 0, 0, '例 1'), frame('b', 700, 0, '例 1（2）')]
  assert.equal(uniqueFrameTitle(scene, '例 2'), '例 2')
  assert.equal(uniqueFrameTitle(scene, '例 1'), '例 1（3）')
})

test('wrapInFrame：原地框住成员，卡片插在成员前面，绑定文字跟着容器', () => {
  const scene = [
    el({ id: 'other', type: 'rectangle', x: 0, y: 0, width: 10, height: 10 }),
    el({ id: 'img', type: 'image', x: 200, y: 100, width: 480, height: 160 }),
    el({ id: 'box', type: 'rectangle', x: 200, y: 300, width: 100, height: 40 }),
    el({ id: 'label', type: 'text', x: 210, y: 310, width: 50, height: 20, containerId: 'box' })
  ]
  const out = wrapInFrame(scene, ['img', 'box'], 'fr', '新题') as unknown as Record<string, unknown>[]
  assert.deepEqual(out.map((e) => e.id), ['other', 'fr', 'img', 'box', 'label'])
  const f = out[1]
  assert.deepEqual([f.x, f.y, f.width, f.height], [200 - FRAME_PAD, 100 - FRAME_PAD, 480 + FRAME_PAD * 2, 240 + FRAME_PAD * 2])
  assert.deepEqual(out.map((e) => e.frameId ?? null), [null, null, 'fr', 'fr', 'fr'])
})

test('planNewFrames：换行时落进别的行也重新计数，任何一行都不超过 4 张（审查 P2 复现）', () => {
  const row2 = [820, 1540, 2260, 2980].map((x, i) => frame(`b${i}`, x, 400, `b${i}`, 640, 220))
  const row1 = [100, 820, 1540, 2260].map((x, i) => frame(`a${i}`, x, 100, `a${i}`, 640, 220))
  const placed = planNewFrames([...row2, ...row1], Array.from({ length: 4 }, () => ({ w: 640, h: 220 })))
  const all = [...row1, ...row2].map((f) => ({ y: (f as unknown as { y: number }).y })).concat(placed)
  const rows = new Map<number, number>()
  for (const box of all) {
    const key = [...rows.keys()].find((y) => Math.abs(y - box.y) <= 40) ?? box.y
    rows.set(key, (rows.get(key) ?? 0) + 1)
  }
  assert.ok([...rows.values()].every((count) => count <= 4), JSON.stringify([...rows]))
})

test('wrapInFrame：旋转过的题图按实际占地框住，不裁掉', () => {
  const scene = [el({ id: 'img', type: 'image', x: 100, y: 100, width: 200, height: 100, angle: Math.PI / 2 })]
  const [f] = wrapInFrame(scene, ['img'], 'fr', '新题') as unknown as Record<string, number>[]
  // 旋转 90° 后实际占地 100×200，中心不变 (200, 150)
  assert.deepEqual([f.x, f.y, f.width, f.height].map(Math.round), [150 - FRAME_PAD, 50 - FRAME_PAD, 100 + FRAME_PAD * 2, 200 + FRAME_PAD * 2])
})

test('annotationsOn：只收完整压在题图上的游离元素', () => {
  const scene = [
    el({ id: 'img', type: 'image', x: 0, y: 0, width: 400, height: 200 }),
    el({ id: 'circle', type: 'ellipse', x: 50, y: 50, width: 80, height: 40 }),
    el({ id: 'half', type: 'rectangle', x: 350, y: 50, width: 100, height: 40 }),
    el({ id: 'boxed', type: 'text', x: 60, y: 60, width: 20, height: 10, containerId: 'circle' }),
    el({ id: 'inOther', type: 'text', x: 10, y: 10, width: 20, height: 10, frameId: 'F' }),
    el({ id: 'gone', type: 'text', x: 10, y: 10, width: 20, height: 10, isDeleted: true })
  ]
  assert.deepEqual(annotationsOn(scene, 'img'), ['circle'])
})

test('annotationsOn：被题图盖住的底层元素不收，旋转题图外框空角里的元素也不收', () => {
  const stacked = [
    el({ id: 'under', type: 'image', x: 50, y: 50, width: 100, height: 50 }),
    el({ id: 'img', type: 'image', x: 0, y: 0, width: 400, height: 200 }),
    el({ id: 'mark', type: 'ellipse', x: 60, y: 60, width: 40, height: 20 })
  ]
  assert.deepEqual(annotationsOn(stacked, 'img'), ['mark'])

  // 400×100 的题图顺时针转 45°：中心 (200, 50)，长边从左上斜到右下，外框右上角是空的
  const rotated = [
    el({ id: 'img', type: 'image', x: 0, y: 0, width: 400, height: 100, angle: Math.PI / 4 }),
    el({ id: 'corner', type: 'rectangle', x: 340, y: -110, width: 20, height: 20 }),
    el({ id: 'center', type: 'rectangle', x: 190, y: 40, width: 20, height: 20 })
  ]
  assert.deepEqual(annotationsOn(rotated, 'img'), ['center'])
})
