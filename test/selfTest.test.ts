import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selfTestSteps, selfTestTitle, syncSelfTest, type SelfTestElement } from '../src/renderer/src/selfTest.ts'

const agent = (extra: Record<string, unknown> = {}) => ({ customData: { flyingdraws: { author: 'agent', agent: 'Fuxi', ...extra } } })

function el(id: string, type: string, x: number, y: number, extra: Record<string, unknown> = {}): SelfTestElement {
  return { id, type, x, y, width: 200, height: 40, frameId: 'F', ...extra } as SelfTestElement
}

// 一张讲过的题目卡片：题图、思路、三步推导（第三步和一个 ✓ 在同一行）、结论，外加用户自己的手写
function card(): SelfTestElement[] {
  return [
    { id: 'F', type: 'frame', x: 0, y: 0, width: 800, height: 600, name: ' 例 3 ' } as SelfTestElement,
    el('problem', 'image', 20, 20, { height: 120, customData: { flyingdraws: { imageMeta: { page: 4 } } } }),
    el('agentPicture', 'image', 300, 20, agent()),
    el('conclusion', 'text', 20, 400, agent()),
    el('step2', 'image', 20, 260, agent({ math: '=x^2+2x+1' })),
    el('idea', 'text', 20, 160, agent()),
    el('step1', 'image', 20, 210, agent({ math: 'y=(x+1)^2' })),
    el('mark', 'image', 400, 312, agent({ math: '\\checkmark' })),
    el('step3', 'image', 20, 310, agent({ math: '=1+2x+x^2' })),
    el('ink', 'freedraw', 450, 200, { points: [[0, 0], [30, 10]] }),
    el('box', 'rectangle', 20, 460, agent()),
    el('boxText', 'text', 30, 470, { containerId: 'box' }),
    el('proposal', 'image', 20, 520, agent({ math: 'z', layer: 'proposal' })),
    el('marker', 'rectangle', 20, 560, agent({ role: 'marker' })),
    el('elsewhere', 'image', 20, 210, { ...agent({ math: 'q' }), frameId: 'G' }),
    el('gone', 'image', 20, 230, { ...agent({ math: 'r' }), isDeleted: true })
  ]
}

test('selfTestSteps: 只遮卡片里代理落下的讲解（代理放的普通图片不遮），按阅读顺序排，绑定文字跟着容器', () => {
  const steps = selfTestSteps(card(), 'F')
  assert.deepEqual(steps.map((s) => s.ids), [
    ['idea'],
    ['step1'],
    ['step2'],
    ['step3'],
    ['mark'],
    ['conclusion'],
    ['box', 'boxText']
  ])
  // 框是整步（容器加绑定文字）的外接框
  assert.deepEqual(steps[6].box, { x: 20, y: 460, w: 210, h: 50 })
})

test('selfTestSteps: add_plot 画的函数图像是讲解，按位置和推导一起遮', () => {
  const withPlot = [...card(), el('plot', 'image', 20, 235, agent({ plot: true }))]
  assert.deepEqual(selfTestSteps(withPlot, 'F').map((s) => s.ids[0]), ['idea', 'step1', 'plot', 'step2', 'step3', 'mark', 'conclusion', 'box'])
  const proposed = [...card(), el('plot', 'image', 20, 235, agent({ plot: true, layer: 'proposal' }))]
  assert.equal(selfTestSteps(proposed, 'F').some((s) => s.ids.includes('plot')), false)
})

test('selfTestSteps: 卡片不存在、不是卡片或没有讲解时返回空', () => {
  assert.deepEqual(selfTestSteps(card(), 'nope'), [])
  assert.deepEqual(selfTestSteps(card(), 'problem'), [])
  const unexplained = card().filter((e) => !(e.customData?.flyingdraws as { author?: string } | undefined)?.author)
  assert.deepEqual(selfTestSteps(unexplained, 'F'), [])
})

test('selfTestTitle: 去掉首尾空白，没有标题时叫「未命名卡片」', () => {
  assert.equal(selfTestTitle(card(), 'F'), '例 3')
  assert.equal(selfTestTitle([{ id: 'F', type: 'frame', x: 0, y: 0, width: 1, height: 1, name: '  ' }], 'F'), '未命名卡片')
})

test('syncSelfTest: 删掉的元素和整步从进度里拿掉，已揭开步数按剩下的重算，框跟着元素走', () => {
  const steps = selfTestSteps(card(), 'F')
  const after = card().map((e) => {
    if (e.id === 'idea') return { ...e, isDeleted: true }
    if (e.id === 'boxText') return { ...e, isDeleted: true }
    if (e.id === 'step3') return { ...e, x: 120 }
    return e
  })
  const synced = syncSelfTest(after, 'F', steps, 2)
  assert.ok(synced)
  assert.deepEqual(synced.steps.map((s) => s.ids), [['step1'], ['step2'], ['step3'], ['mark'], ['conclusion'], ['box']])
  assert.equal(synced.revealed, 1)
  assert.equal(synced.steps[2].box.x, 120)
  assert.equal(syncSelfTest(card().filter((e) => e.id !== 'F'), 'F', steps, 2), null)
})
