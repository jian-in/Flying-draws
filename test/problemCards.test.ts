import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildGraph, summarize, type SceneElement } from '../src/main/semantic.ts'
import { readingOrder, ROW_BAND_PX } from '../src/shared/readingOrder.ts'
import {
  buildProblemQueue,
  clampQueueCount,
  frameNumbers,
  isAgentFormula,
  listProblemCards,
  pickNextProblemCard,
  PROBLEM_QUEUE_DEFAULT_COUNT,
  PROBLEM_QUEUE_MAX_COUNT,
  PROBLEM_QUEUE_MIN_COUNT,
  remainingUnexplainedCount,
  selectedFrameIdOf,
  type ProblemCardItem,
  type ProblemSceneElement
} from '../src/renderer/src/problemCards.ts'

function mkFrame(
  id: string,
  name: string | null,
  x: number,
  y: number,
  w = 500,
  h = 200,
  extra?: Partial<SceneElement>
): SceneElement {
  return { id, type: 'frame', name, x, y, width: w, height: h, ...extra }
}

function mkImg(id: string, frameId: string | null, x = 10, y = 10, extra?: Partial<SceneElement>): SceneElement {
  return { id, type: 'image', frameId, x, y, width: 200, height: 80, ...extra }
}

function mkAgentMath(id: string, frameId: string, math = 'x = 1', layer = 'final'): SceneElement {
  return mkImg(id, frameId, 10, 100, {
    customData: { flyingdraws: { author: 'agent', layer, math } }
  })
}

test('旧画板的批改标记保留错题统计，不当作解答，连讲仍会选到它', () => {
  const els = [mkFrame('f', '例 1', 0, 0), mkImg('p', 'f'),
    ...['\\text{? 看不清}', '\\checkmark', '\\checkmark\\ {\\small\\text{验算通过}}', '\\times\\ \\text{漏了系数}', '\\text{承上步}']
      .map((latex, i) => mkAgentMath('m' + i, 'f', latex))]
  const cards = listProblemCards(els)
  assert.equal(cards[0].wrongMarks, 1)
  assert.equal(cards[0].explained, false)
  assert.equal(buildProblemQueue(cards).length, 1)
  assert.equal(listProblemCards([...els, mkAgentMath('solution', 'f')])[0].explained, true)
})

function mkCard(id: string, ref: string, title: string, explained = false): ProblemCardItem {
  return { id, ref, title, name: title, topics: [], wrongMarks: 0, review: null, explained, imageCount: 1, formulaCount: explained ? 1 : 0, x: 0, y: 0, width: 400, height: 150 }
}

function parseSummarizeFrameRefs(summary: string): Map<string, string> {
  // 匹配形如：  F2「例 2」左上 (...)
  const out = new Map<string, string>()
  for (const line of summary.split('\n')) {
    const m = /^\s+(F\d+)「([^」]*)」左上/.exec(line)
    if (m) out.set(m[2], m[1])
  }
  return out
}

test('frameNumbers 与 listProblemCards 的 F 编号和 semantic.summarize 完全一致（含空框、已删、标记、提议、magicframe、同行带、负宽高）', () => {
  assert.equal(ROW_BAND_PX, 40)
  const elements: SceneElement[] = [
    // 普通矩形干扰
    { id: 'rect_1', type: 'rectangle', x: 50, y: 50, width: 120, height: 60 },
    // 已删除框架（不应编号）
    mkFrame('f_del', '已删题', 0, 0, 300, 150, { isDeleted: true }),
    // 提议标记框架（role=marker / move-ghost / compare-overlay，不应编号）
    mkFrame('f_mark', '标记框', 10, 10, 300, 150, { customData: { flyingdraws: { role: 'marker' } } }),
    mkFrame('f_ghost', '幽灵框', 20, 10, 300, 150, { customData: { flyingdraws: { role: 'move-ghost' } } }),
    mkFrame('f_cmp', '对照框', 30, 10, 300, 150, { customData: { flyingdraws: { role: 'compare-overlay' } } }),
    // 第二行右侧（输入顺序故意打乱）
    mkFrame('f_r2_c2', '例 5', 800, 400),
    mkImg('img_5', 'f_r2_c2'),
    // 第一行：y=100 和 y=118 落在同一 40px 行带（floor(100/40)=2, floor(118/40)=2），按 x 排序
    mkFrame('f_r1_c2_empty', '空白草稿框', 700, 100), // 无题图：在 summarize 占 F2，题册不列出，但后面不能重排
    mkFrame('f_r1_c3', '例 2', 1300, 118, 500, 200, { type: 'magicframe' }),
    mkImg('img_2', 'f_r1_c3'),
    mkFrame('f_r1_c1', '例 1', 100, 115),
    mkImg('img_1', 'f_r1_c1'),
    // 负宽高框架（左上角实际在 x=100, y=400，应排在 f_r2_c2 前面）
    mkFrame('f_r2_c1_neg', '例 4', 600, 600, -500, -200),
    mkImg('img_4', 'f_r2_c1_neg'),
    // 提议层普通框架（无 marker role，buildGraph 会纳入编号）
    mkFrame('f_r1_c4_prop', '例 3（提议）', 1900, 105, 400, 180, { customData: { flyingdraws: { author: 'agent', layer: 'proposal' } } }),
    mkImg('img_3', 'f_r1_c4_prop'),
    // 同坐标平局：保持输入顺序稳定
    mkFrame('f_tie_a', '平局 A', 100, 800),
    mkImg('img_ta', 'f_tie_a'),
    mkFrame('f_tie_b', '平局 B', 100, 800),
    mkImg('img_tb', 'f_tie_b')
  ]

  const graph = buildGraph(elements)
  const summary = summarize(graph, { board: 'math-test', version: 1 })
  const summaryByTitle = parseSummarizeFrameRefs(summary)
  const graphFrameByRef = new Map(graph.nodes.filter((n) => n.id.startsWith('F')).map((n) => [n.ref, n.id]))

  const sharedNums = frameNumbers(elements)
  assert.deepEqual([...sharedNums.entries()], [...graphFrameByRef.entries()])

  const cards = listProblemCards(elements)
  assert.deepEqual(
    cards.map((c) => [c.ref, c.title]),
    [
      ['F1', '例 1'],
      // F2 是空白草稿框，不出现在题册里，但例 2 必须仍叫 F3
      ['F3', '例 2'],
      ['F4', '例 3（提议）'],
      ['F5', '例 4'],
      ['F6', '例 5'],
      ['F7', '平局 A'],
      ['F8', '平局 B']
    ]
  )
  for (const card of cards) {
    assert.equal(card.ref, summaryByTitle.get(card.title), `题册 ${card.title} 的编号必须等于 summarize 输出`)
  }
  assert.equal(readingOrder({ x: 100, y: 115, w: 10, h: 10 }, { x: 700, y: 100, w: 10, h: 10 }) < 0, true)
})

test('listProblemCards 与 isAgentFormula：准确区分已讲、未讲、用户公式、未确认提议与纯公式框', () => {
  const elements: ProblemSceneElement[] = [
    // F1：有题图 + 代理已落盘公式 -> 已讲
    mkFrame('f1', '例 1', 100, 100),
    mkImg('i1', 'f1'),
    mkAgentMath('m1', 'f1', '\\lim_{x\\to 0} x = 0'),
    // F2：有题图 + 代理未确认提议公式（layer=proposal） -> 未讲
    mkFrame('f2', '例 2', 700, 100),
    mkImg('i2', 'f2'),
    mkAgentMath('m2_prop', 'f2', 'y = x^2', 'proposal'),
    // F3：有题图 + 非 agent 作者的公式（author=user） -> 未讲
    mkFrame('f3', '例 3', 1300, 100),
    mkImg('i3', 'f3'),
    mkImg('m3_user', 'f3', 10, 100, { customData: { flyingdraws: { author: 'user', math: 'a+b' } } }),
    // F4：有题图 + 已删除的代理公式 -> 未讲
    mkFrame('f4', '例 4', 1900, 100),
    mkImg('i4', 'f4'),
    { ...mkAgentMath('m4_del', 'f4', 'z=0'), isDeleted: true },
    // F5：只有代理公式、没有非公式题图 -> 不算题目卡片
    mkFrame('f5', '纯公式笔记', 100, 400),
    mkAgentMath('m5', 'f5', 'E=mc^2'),
    // F6：无标题题目卡片 -> 回退「未命名卡片」
    mkFrame('f6', '   ', 700, 400),
    mkImg('i6', 'f6'),
    // F7：有题图 + 空白 math 字符串 -> 未讲
    mkFrame('f7', '例 7', 1300, 400),
    mkImg('i7', 'f7'),
    mkAgentMath('m7_empty', 'f7', '   '),
    // F8：无 layer 字段的简洁代理公式对象 -> 已讲
    mkFrame('f8', '例 8', 1900, 400),
    mkImg('i8', 'f8'),
    mkImg('m8_plain', 'f8', 10, 100, { customData: { flyingdraws: { author: 'agent', math: '1+1=2' } } })
  ]

  assert.equal(isAgentFormula(elements[2]), true)
  assert.equal(isAgentFormula(elements[5]), false)
  assert.equal(isAgentFormula(elements[8]), false)

  const cards = listProblemCards(elements)
  assert.deepEqual(
    cards.map((c) => ({ ref: c.ref, title: c.title, explained: c.explained, formulaCount: c.formulaCount })),
    [
      { ref: 'F1', title: '例 1', explained: true, formulaCount: 1 },
      { ref: 'F2', title: '例 2', explained: false, formulaCount: 0 },
      { ref: 'F3', title: '例 3', explained: false, formulaCount: 0 },
      { ref: 'F4', title: '例 4', explained: false, formulaCount: 0 },
      { ref: 'F6', title: '未命名卡片', explained: false, formulaCount: 0 },
      { ref: 'F7', title: '例 7', explained: false, formulaCount: 0 },
      { ref: 'F8', title: '例 8', explained: true, formulaCount: 1 }
    ]
  )
})

test('listProblemCards：函数图像不算题图，只有图像和公式的卡片不进题册', () => {
  const plot = (id: string, frameId: string) => mkImg(id, frameId, 10, 200, { customData: { flyingdraws: { author: 'agent', layer: 'final', plot: true } } })
  const cards = listProblemCards([
    mkFrame('f1', '例 1', 0, 0), mkImg('i1', 'f1'), mkAgentMath('m1', 'f1'), plot('p1', 'f1'),
    mkFrame('f2', '图像笔记', 600, 0), mkAgentMath('m2', 'f2'), plot('p2', 'f2')
  ])
  assert.deepEqual(cards.map((c) => [c.ref, c.imageCount, c.formulaCount]), [['F1', 1, 1]])
})

test('selectedFrameIdOf：支持直接选卡片、选同卡片成员，跨卡片或框外元素返回 null', () => {
  const elements: ProblemSceneElement[] = [
    mkFrame('f1', '例 1', 0, 0),
    mkImg('i1', 'f1'),
    mkImg('i2', 'f1'),
    mkFrame('f2', '例 2', 600, 0),
    mkImg('i3', 'f2'),
    mkImg('loose', null)
  ]
  assert.equal(selectedFrameIdOf(elements, []), null)
  assert.equal(selectedFrameIdOf(elements, ['f1']), 'f1')
  assert.equal(selectedFrameIdOf(elements, ['i1']), 'f1')
  assert.equal(selectedFrameIdOf(elements, ['i1', 'i2']), 'f1')
  assert.equal(selectedFrameIdOf(elements, ['i1', 'i3']), null)
  assert.equal(selectedFrameIdOf(elements, ['loose']), null)
})

test('clampQueueCount / pickNextProblemCard / buildProblemQueue：跳过已讲、从选中处开始、到末尾停不回绕', () => {
  assert.equal(clampQueueCount(undefined), PROBLEM_QUEUE_DEFAULT_COUNT)
  assert.equal(clampQueueCount(0), PROBLEM_QUEUE_MIN_COUNT)
  assert.equal(clampQueueCount(-5), PROBLEM_QUEUE_MIN_COUNT)
  assert.equal(clampQueueCount(99), PROBLEM_QUEUE_MAX_COUNT)
  assert.equal(clampQueueCount('6'), 6)
  assert.equal(clampQueueCount('abc'), PROBLEM_QUEUE_DEFAULT_COUNT)

  const cards: ProblemCardItem[] = [
    mkCard('f1', 'F1', '例 1', true),
    mkCard('f2', 'F2', '例 2', false),
    mkCard('f3', 'F3', '例 3', true),
    mkCard('f4', 'F4', '例 4', false),
    mkCard('f5', 'F5', '例 5', false),
    mkCard('f6', 'F6', '例 6', false)
  ]

  // 未选中：从第一张未讲（例 2）开始，跳过已讲（例 3），默认取 3 道
  assert.equal(pickNextProblemCard(cards)?.id, 'f2')
  assert.deepEqual(
    buildProblemQueue(cards).map((t) => t.frameId),
    ['f2', 'f4', 'f5']
  )

  // 选中已讲卡片 例 3：跳过它从 例 4 往后排，到末尾停
  assert.equal(pickNextProblemCard(cards, { selectedFrameId: 'f3' })?.id, 'f4')
  assert.deepEqual(
    buildProblemQueue(cards, { selectedFrameId: 'f3', count: 5 }).map((t) => t.frameId),
    ['f4', 'f5', 'f6']
  )

  // 选中未讲卡片 例 5：只剩 2 道，不回绕到 例 2
  assert.equal(remainingUnexplainedCount(cards, 'f5'), 2)
  assert.deepEqual(
    buildProblemQueue(cards, { selectedFrameId: 'f5', count: 10 }).map((t) => t.frameId),
    ['f5', 'f6']
  )

  // afterFrameId 到末尾返回 null
  assert.equal(pickNextProblemCard(cards, { afterFrameId: 'f6' }), null)
  // 选中不存在的卡片 ID：回退从头找
  assert.equal(pickNextProblemCard(cards, { selectedFrameId: 'unknown' })?.id, 'f2')
})
