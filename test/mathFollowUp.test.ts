import { test } from 'node:test'
import assert from 'node:assert/strict'
import { explainStepDisplay, explainStepGoal, isFormulaElement } from '../src/shared/mathFollowUp.ts'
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
  assert.match(quietNotice(150, opts) ?? '', /已经 2 分钟没有输出/)
  const agy = quietNotice(60, { waitingForUser: false, antigravity: true, brand: 'Antigravity' }) ?? ''
  assert.match(agy, /429/)
  assert.match(agy, /换一个模型/)
  assert.doesNotMatch(quietNotice(60, opts) ?? '', /429/)
})
