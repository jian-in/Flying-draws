import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GRADE_GOAL_LEAD, gradeStepsDisplay, gradeStepsGoal, handwritingRows, handwritingTarget, inkBox, inkSelection, MARK_COLUMN_WIDTH,
  type InkCandidate
} from '../src/shared/handwriting.ts'
import { canvasPrompt } from '../src/main/agentPrompt.ts'
import type { SceneElement } from '../src/main/semantic.ts'

const row = (rows: ReturnType<typeof handwritingRows>) => rows.map((r) => [r.y, r.y + r.h, r.count])

test('分行：同一行里的分式（分子、分数线、分母、等号）算一行，隔开的下一行另算', () => {
  const rows = handwritingRows([
    { x: 10, y: 0, w: 30, h: 18 }, // 分子
    { x: 8, y: 22, w: 36, h: 2 }, // 分数线
    { x: 12, y: 28, w: 26, h: 18 }, // 分母
    { x: 50, y: 16, w: 14, h: 10 }, // 等号
    { x: 70, y: 12, w: 40, h: 20 }, // 右边
    { x: 10, y: 80, w: 60, h: 22 }, // 第二行
    { x: 80, y: 84, w: 30, h: 18 }
  ])
  assert.deepEqual(rows, [{ x: 8, y: 0, w: 102, h: 46, count: 5 }, { x: 10, y: 80, w: 100, h: 22, count: 2 }])
  assert.deepEqual(handwritingRows([]), [])
})

test('分行：单独写的分式靠分数线连成一行（复核 P2）', () => {
  const rows = handwritingRows([
    { x: 100, y: 100, w: 30, h: 14 }, // 分子
    { x: 96, y: 121, w: 40, h: 1 }, // 分数线
    { x: 102, y: 129, w: 28, h: 15 } // 分母
  ])
  assert.deepEqual(row(rows), [[100, 144, 3]])
})

test('分行：跨两行的积分号不会把两行连起来（复核 P2）', () => {
  const rows = handwritingRows([
    { x: 80, y: 98, w: 14, h: 60 }, // 积分号，中心在第一行
    { x: 100, y: 112, w: 40, h: 20 },
    { x: 150, y: 114, w: 30, h: 18 },
    { x: 100, y: 153, w: 40, h: 21 },
    { x: 150, y: 155, w: 30, h: 19 }
  ])
  assert.deepEqual(row(rows), [[112, 132, 3], [153, 174, 2]])
  assert.equal(rows[0].x, 80, '积分号算进第一行的横向范围')
})

test('分行：和底下隔着一点空的上标并回那一行；离得远的小字仍单独一行', () => {
  const rows = handwritingRows([
    { x: 100, y: 100, w: 20, h: 20 }, // x
    { x: 122, y: 88, w: 8, h: 8 }, // 上标 2，和 x 之间空 4px
    { x: 140, y: 100, w: 40, h: 20 },
    { x: 100, y: 200, w: 10, h: 8 } // 远处的小字
  ])
  assert.deepEqual(row(rows), [[88, 120, 3], [200, 208, 1]])
})

test('外框：freedraw 按点算，旋转过的绕中心转（复核 P2）', () => {
  const base = { id: 's', type: 'freedraw', x: 100, y: 100, width: 0, height: 80 }
  assert.deepEqual(inkBox({ ...base, points: [[0, 0], [0, 80]] }), { x: 100, y: 100, w: 0, h: 80 })
  // 竖着的一笔转 90° 后横过来：x 60–140、y 140
  const turned = inkBox({ ...base, angle: Math.PI / 2, points: [[0, 0], [0, 80]] })
  assert.deepEqual([turned.x, turned.y, turned.w, turned.h].map(Math.round), [60, 140, 80, 0])
  // 往左上画的一笔：points 带负坐标
  assert.deepEqual(inkBox({ ...base, x: 300, y: 260, points: [[0, 0], [-50, -30]] }), { x: 250, y: 230, w: 50, h: 30 })
  // 文字按四个角转
  const text = inkBox({ id: 't', type: 'text', x: 0, y: 0, width: 100, height: 20, angle: Math.PI / 2 })
  assert.deepEqual([text.x, text.y, text.w, text.h].map(Math.round), [40, -40, 20, 100])
})

const stroke = (id: string, x: number, y: number, extra: Partial<InkCandidate> = {}): InkCandidate =>
  ({ id, type: 'freedraw', x, y, width: 40, height: 20, points: [[0, 0], [40, 20]], frameId: null, ...extra })
const frame = (id: string, name: string, x: number, y: number, w: number, h: number): InkCandidate =>
  ({ id, type: 'frame', name, x, y, width: w, height: h })

test('批改目标：只算用户自己画的笔迹，至少一笔；代理的东西和公式不算也不挡', () => {
  const scene = [
    frame('F', '例 3', 0, 0, 600, 400),
    stroke('s1', 100, 200, { frameId: 'F' }),
    stroke('s2', 100, 260, { frameId: 'F' }),
    { id: 't1', type: 'text', x: 100, y: 300, width: 80, height: 25, frameId: 'F' },
    { id: 'bound', type: 'text', x: 0, y: 0, width: 10, height: 10, containerId: 'box', frameId: 'F' },
    stroke('agent', 100, 100, { frameId: 'F', customData: { flyingdraws: { author: 'agent' } } }),
    { id: 'm', type: 'image', x: 0, y: 0, width: 10, height: 10, frameId: 'F', customData: { flyingdraws: { math: 'x' } } },
    stroke('gone', 100, 220, { isDeleted: true, frameId: 'F' })
  ]
  const t = handwritingTarget(scene, ['s1', 's2', 't1', 'bound', 'agent', 'm', 'gone'])
  assert.ok(t)
  assert.deepEqual(t.ids, ['s1', 's2', 't1'])
  assert.deepEqual([t.strokes, t.texts, t.frameId, t.title], [2, 1, 'F', '例 3'])
  assert.deepEqual(t.frameAt, { x: 0, y: 0 })
  assert.deepEqual(t.box, { x: 100, y: 200, w: 80, h: 125 })
  assert.deepEqual(inkSelection(scene, ['s1', 't1', 'm']), { strokes: 1, title: '例 3' })
  assert.equal(handwritingTarget(scene, ['t1']), null)
  assert.equal(handwritingTarget(scene, ['agent', 'm']), null)
  assert.equal(handwritingTarget(scene, []), null)
  assert.equal(inkSelection(scene, ['t1']), null)
})

test('批改目标：笔迹全在同一张卡片里才算这张卡片，夹了卡片外或别的卡片里的就不带卡片（复核 P2）', () => {
  const scene = [
    frame('F', '例 3', 0, 0, 600, 400), stroke('s1', 100, 200, { frameId: 'F' }),
    frame('G', '例 4', 800, 0, 600, 400), stroke('g1', 900, 100, { frameId: 'G' }),
    stroke('loose', 1500, 900)
  ]
  assert.equal(handwritingTarget(scene, ['s1'])?.frameId, 'F')
  assert.equal(handwritingTarget(scene, ['s1', 'loose'])?.frameId, null)
  assert.equal(handwritingTarget(scene, ['s1', 'g1'])?.frameId, null)
  assert.equal(handwritingTarget(scene, ['loose'])?.frameAt, null)
})

test('批改目标：伸出卡片边界的笔迹按卡片裁剪后的样子算（复核 P2）', () => {
  const scene = [frame('F', '例 3', 0, 0, 620, 400), { ...stroke('s1', 580, 100, { frameId: 'F' }), width: 80, points: [[0, 0], [80, 20]] }]
  const t = handwritingTarget(scene, ['s1'])!
  assert.deepEqual(t.box, { x: 580, y: 100, w: 40, h: 20 })
})

test('批改目标：批注列和改正写法避开已有的东西；卡片里只避卡片里的（复核 P2）', () => {
  const scene = [
    frame('F', '例 3', 0, 0, 1000, 600),
    stroke('s1', 100, 180, { frameId: 'F' }), // 笔迹右边到 140
    { ...stroke('s2', 200, 190, { frameId: 'F' }), width: 186, points: [[0, 0], [186, 20]] }, // 右边到 386
    { id: 'note', type: 'text', x: 435, y: 186, width: 120, height: 25, frameId: 'F' }, // 笔迹右边已有一段笔记
    { id: 'below', type: 'text', x: 100, y: 240, width: 300, height: 30, frameId: 'F' }, // 笔迹正下方已有内容
    { id: 'outside', type: 'text', x: 700, y: 180, width: 50, height: 30 } // 卡片外的不算
  ]
  const t = handwritingTarget(scene, ['s1', 's2'])!
  assert.equal(t.markX, 435 + 120 + 24, '批注列挪到那段笔记右边')
  assert.deepEqual(t.fixAt, { x: 100, y: 240 + 30 + 24 }, '改正写法挪到下方内容的下面')
  // 没有障碍时就贴着笔迹：右边 + 24，下边 + 40
  const plain = handwritingTarget([frame('F', '例 3', 0, 0, 1000, 600), stroke('s1', 100, 180, { frameId: 'F' })], ['s1'])!
  assert.equal(plain.markX, 164)
  assert.deepEqual(plain.fixAt, { x: 100, y: 240 })
  assert.ok(MARK_COLUMN_WIDTH >= 240)
})

test('批改目标：截图范围只含要批改的笔迹（复核 P2）', () => {
  const scene = [
    frame('F', '例 3', 0, 0, 600, 400),
    { id: 'q', type: 'image', x: 24, y: 24, width: 400, height: 120, frameId: 'F' },
    stroke('s1', 100, 200, { frameId: 'F' }), stroke('s2', 160, 200, { frameId: 'F' }), stroke('s3', 220, 200, { frameId: 'F' }),
    { id: 'agentText', type: 'text', x: 100, y: 300, width: 80, height: 25, frameId: 'F', customData: { flyingdraws: { author: 'agent' } } },
    { id: 'myNote', type: 'text', x: 300, y: 300, width: 80, height: 25, frameId: 'F' }
  ]
  // 卡片里：整张卡片，去掉没选中的手写笔画（文字留着，可能是题目条件）
  const a = handwritingTarget(scene, ['s1', 's3'])!
  assert.deepEqual(new Set(a.contextIds), new Set(['F', 'q', 's1', 's3', 'agentText', 'myNote']))
  const b = handwritingTarget(scene, ['s1', 's2'])!
  assert.ok(b.contextIds.includes('s2') && !b.contextIds.includes('s3'), '选的笔画不同，截图也不同')
  // 不在卡片里：笔迹和压在底下的题图；公式、远处的图片和别的选中元素都不带
  const loose = [
    { id: 'shot', type: 'image', x: 0, y: 0, width: 400, height: 300 },
    { id: 'far', type: 'image', x: 2000, y: 0, width: 100, height: 100 },
    { id: 'm', type: 'image', x: 50, y: 50, width: 60, height: 20, customData: { flyingdraws: { math: 'x' } } },
    stroke('w1', 100, 200), stroke('w2', 150, 200)
  ]
  assert.deepEqual(new Set(handwritingTarget(loose, ['w1', 'w2', 'far'])!.contextIds), new Set(['w1', 'w2', 'shot']))
})

test('批改目标文字：给出分行坐标、算好的批注列和改正位置，读画布不再要图', () => {
  const t = {
    frameId: 'el_F', title: '例 3', frameAt: { x: 12.4, y: 30.6 }, strokes: 14, texts: 0,
    rows: [{ x: 100, y: 200, w: 180, h: 30, count: 6 }, { x: 100, y: 260, w: 220, h: 34.4, count: 8 }],
    box: { x: 100, y: 200, w: 220, h: 94.4 }, markX: 579, fixAt: { x: 100, y: 334.4 }
  }
  const goal = gradeStepsGoal(t, '')
  assert.ok(goal.startsWith(GRADE_GOAL_LEAD))
  assert.match(goal, /选中了其中 14 笔手写，写在题目卡片「例 3」（元素 ID el_F）里/)
  assert.match(goal, /大致分成 2 行/)
  assert.match(goal, /第 1 行：左 100、上 200、右 280、下 230/)
  assert.match(goal, /第 2 行：左 100、上 260、右 320、下 294/)
  assert.match(goal, /canvas_read（frame 填 "id:el_F"，image 填 "never"）/)
  assert.doesNotMatch(goal, /"always"/)
  assert.match(goal, /截图时卡片左上角在 \(12, 31\)/)
  assert.match(goal, /grade_steps 一次交上所有步骤（x 填 579，frame 填 "id:el_F"）/)
  assert.match(goal, /本地验算/)
  assert.match(goal, /#2f9e44/)
  assert.match(goal, /#e03131/)
  assert.match(goal, /承上步/)
  assert.doesNotMatch(goal, /\\checkmark/)
  assert.match(goal, /从 \(100, 334\) 起用 add_derivation/)
  assert.match(goal, /不要移动、修改或删除用户的笔迹/)
  assert.doesNotMatch(goal, /用户补充/)
  const loose = gradeStepsGoal({ ...t, frameId: null, title: null, frameAt: null, strokes: 3, texts: 1, rows: t.rows.slice(0, 1) }, ' 我用的是换元法 ')
  assert.match(loose, /选中了其中 3 笔手写和 1 段文字（截图见附图，只含要批改的笔迹和压在底下的图片）/)
  assert.match(loose, /region 填 \{"x": 80, "y": 180, "w": 260, "h": 134\}/)
  assert.doesNotMatch(loose, /frame "/)
  assert.doesNotMatch(loose, /frame 填/)
  assert.doesNotMatch(loose, /卡片左上角/)
  assert.match(loose, /用户补充：我用的是换元法/)
  assert.equal(gradeStepsDisplay(''), '批改这几步')
  assert.equal(gradeStepsDisplay(' 换元 '), '批改这几步：换元')
})

test('批改时压在图片上的笔迹不触发网页改稿的截图对照要求（复核 P2）', () => {
  const elements = [
    { id: 'shot', type: 'image', x: 0, y: 0, width: 400, height: 200 } as SceneElement,
    { id: 'mark', type: 'rectangle', x: 40, y: 40, width: 80, height: 40 } as SceneElement
  ]
  const capture = { sceneJson: JSON.stringify({ elements }), selectedIds: [], pngBase64: null }
  assert.match(canvasPrompt('把这里改一下', 'math', capture), /页面截图上圈出的视觉改动/)
  assert.doesNotMatch(canvasPrompt(`${GRADE_GOAL_LEAD}，选中了其中 2 笔手写`, 'math', capture), /页面截图上圈出的视觉改动/)
})
