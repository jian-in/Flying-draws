import { test } from 'node:test'
import assert from 'node:assert/strict'
import { explainProblemDisplay, explainProblemGoal, explainStepDisplay, explainStepGoal, isFormulaElement, problemTarget } from '../src/shared/mathFollowUp.ts'
import { QUIET_NOTICE_AFTER_SECONDS, quietNotice, runActivitySignature } from '../src/renderer/src/agentPanelHelpers.ts'
import type { AgentRun } from '../src/shared/agent.ts'

test('只有带 LaTeX 原文、没被删掉的图片才算公式', () => {
  assert.equal(isFormulaElement({ type: 'image', customData: { flyingdraws: { math: 'x^2' } } }), true)
  assert.equal(isFormulaElement({ type: 'image', isDeleted: true, customData: { flyingdraws: { math: 'x^2' } } }), false)
  assert.equal(isFormulaElement({ type: 'image', customData: { flyingdraws: { author: 'agent' } } }), false)
  assert.equal(isFormulaElement({ type: 'image' }), false)
  assert.equal(isFormulaElement({ type: 'rectangle', customData: { flyingdraws: { math: 'x' } } }), false)
})

test('追问这一步：目标要求用提议在旁边逐步补出过程，输入框的话当成问题', () => {
  const one = explainStepGoal('', 1)
  assert.match(one, /一步公式/)
  assert.match(one, /canvas_propose/)
  assert.match(one, /add_derivation/)
  assert.match(one, /why/)
  assert.match(one, /不要改动或删除画布上已有的内容/)
  assert.match(one, /用户没有补充问题/)
  const many = explainStepGoal('  为什么能用洛必达？ ', 3)
  assert.match(many, /3 步公式/)
  assert.match(many, /最后一条/)
  assert.match(many, /用户的问题：为什么能用洛必达？/)
  assert.equal(explainStepDisplay('', 1), '追问这一步')
  assert.equal(explainStepDisplay('为什么？', 2), '追问这几步：为什么？')
})

function run(partial: Partial<AgentRun> = {}): AgentRun {
  return { id: 'r1', mode: 'direct', status: 'running', goal: 'g', startedAt: '', reply: '', draft: '', tools: [], approvals: [], ...partial }
}

test('任何可见进展都会改变活动签名', () => {
  const base = runActivitySignature(run())
  assert.equal(runActivitySignature(undefined), '')
  assert.equal(runActivitySignature(run()), base, '没变化时签名不变')
  assert.notEqual(runActivitySignature(run({ draft: '正' })), base)
  assert.notEqual(runActivitySignature(run({ thinkingDraft: '想' })), base)
  assert.notEqual(runActivitySignature(run({ tools: [{ id: 't', name: 'canvas_read', input: '', status: 'running' }] })), base)
  const withTool = runActivitySignature(run({ tools: [{ id: 't', name: 'canvas_read', input: '', status: 'running' }] }))
  assert.notEqual(runActivitySignature(run({ tools: [{ id: 't', name: 'canvas_read', input: '', status: 'completed' }] })), withTool, '工具完成也算进展')
  assert.notEqual(runActivitySignature(run({ approvals: [{ requestId: 'a', name: 'x', description: '', answered: false }] })), base)
  assert.notEqual(runActivitySignature(run({ status: 'completed' })), base)
})

test('长时间没输出才提示；等用户审批时不提示；Antigravity 带上 429 的说明', () => {
  const opts = { waitingForUser: false, antigravity: false, brand: 'Codex' }
  assert.equal(quietNotice(QUIET_NOTICE_AFTER_SECONDS - 1, opts), null)
  assert.match(quietNotice(QUIET_NOTICE_AFTER_SECONDS, opts) ?? '', /^Codex 已经 45 秒没有输出/)
  assert.equal(quietNotice(300, { ...opts, waitingForUser: true }), null)
  // 有工具正在执行（跑命令、装依赖）时本来就可能很久，不提示；工具跑完后照常计时提示
  assert.equal(quietNotice(300, { ...opts, toolRunning: true }), null)
  assert.notEqual(quietNotice(300, { ...opts, toolRunning: false }), null)
  assert.match(quietNotice(150, opts) ?? '', /已经 2 分钟没有输出/)
  const agy = quietNotice(60, { waitingForUser: false, antigravity: true, brand: 'Antigravity' }) ?? ''
  assert.match(agy, /429/)
  assert.match(agy, /换一个模型/)
  assert.doesNotMatch(quietNotice(60, opts) ?? '', /429/)
})

test('讲这道题：选中一张题图或一张放着题图的卡片才算，公式、函数图像和多选都不算', () => {
  const scene = [
    { id: 'F', type: 'frame', name: '例 3' },
    { id: 'q', type: 'image', frameId: 'F' },
    { id: 'm', type: 'image', frameId: 'F', customData: { flyingdraws: { math: 'x' } } },
    { id: 'loose', type: 'image' },
    { id: 'E', type: 'frame', name: '空卡片' },
    { id: 'onlyMath', type: 'frame', name: '例 4' },
    { id: 'm2', type: 'image', frameId: 'onlyMath', customData: { flyingdraws: { math: 'y' } } },
    { id: 'p', type: 'image', frameId: 'onlyMath', customData: { flyingdraws: { plot: true } } },
    { id: 'gone', type: 'image', isDeleted: true }
  ]
  assert.deepEqual(problemTarget(scene, ['q']), { imageId: 'q', frameId: 'F', title: '例 3', pickedImage: true })
  assert.deepEqual(problemTarget(scene, ['F']), { imageId: 'q', frameId: 'F', title: '例 3', pickedImage: false })
  assert.deepEqual(problemTarget(scene, ['loose']), { imageId: 'loose', frameId: null, title: null, pickedImage: true })
  assert.equal(problemTarget(scene, ['m']), null)
  assert.equal(problemTarget(scene, ['p']), null)
  assert.equal(problemTarget(scene, ['E']), null)
  assert.equal(problemTarget(scene, ['onlyMath']), null)
  assert.equal(problemTarget(scene, ['gone']), null)
  assert.equal(problemTarget(scene, ['q', 'loose']), null)
  assert.equal(problemTarget(scene, []), null)
})

test('讲这道题的目标：按卡片元素 ID 读、在卡片里一步步写、不碰题图', () => {
  const goal = explainProblemGoal({ frameRef: 'el_F', title: '例 3', note: '' })
  assert.match(goal, /题目卡片「例 3」（元素 ID el_F）/)
  assert.match(goal, /canvas_read（frame 填 "id:el_F"）/)
  assert.match(goal, /用这个 F 编号或 "id:el_F" 指代这张卡片/)
  assert.match(goal, /不要用标题/)
  assert.doesNotMatch(goal, /不止一张题图/)
  assert.match(goal, /add_derivation，一步只做一次变形/)
  assert.match(goal, /why/)
  assert.match(goal, /\\frac 上下分式/)
  assert.match(goal, /update_frame/)
  assert.match(goal, /1 到 3 个考点标签，每个以 # 开头/)
  assert.match(goal, /原来已有的 # 标签保留/)
  assert.match(goal, /不要移动、修改或删除题图/)
  assert.doesNotMatch(goal, /用户补充/)
  assert.match(explainProblemGoal({ frameRef: 'el_F', title: '例 3', note: '用洛必达' }), /用户补充：用洛必达/)
  const focused = explainProblemGoal({ frameRef: 'el_F', title: '例 3', note: '', focus: { id: 'img_2', x: 124.4, y: 415.6 } })
  assert.match(focused, /元素 ID 为 img_2、左上角在 \(124, 416\) 的那张，只讲这一道/)
  assert.doesNotMatch(goal, /不止一张题图/)
  assert.equal(explainProblemDisplay(''), '讲这道题')
  assert.equal(explainProblemDisplay(' 用洛必达 '), '讲这道题：用洛必达')
})
