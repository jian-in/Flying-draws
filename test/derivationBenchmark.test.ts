import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fromBridge } from './helpers/fromBridge.ts'
import { blind, blindBroken, blindChains, dev, devBroken, devChains, score, type Step } from './fixtures/derivations.ts'
import { chains } from './fixtures/correctDerivations.ts'

const { verifyDerivation } = await fromBridge(() => import('../src/bridge/derivationCheck.ts'))
const check = (steps: readonly Step[]) => verifyDerivation(steps).status

test('考题集：改错的步骤大多抓得到，对的一步都不标红，错的也不判成对', () => {
  for (const [pairs, right, broken, least] of [[dev, devChains, devBroken, 65], [blind, blindChains, blindBroken, 70]] as const) {
    const { caught, alarms, fooled, missed } = score(check, pairs, right, broken)
    assert.deepEqual(alarms, [])
    assert.deepEqual(fooled, [])
    assert.ok(caught >= least, `只抓到 ${caught} 道，没抓到：\n${missed.join('\n')}`)
  }
})

test('两百多条全对的推导里没有误报：省略极限号、换元说明、约束条件、手写折行、同名字母', () => {
  const alarms = chains.flatMap((chain) => {
    const steps = chain.map(([latex, why]) => ({ latex, why }))
    return check(steps).flatMap((status, k) => (status === 'mismatch' ? [`第 ${k + 1} 步：${chain.map(([latex]) => latex).join('  ')}`] : []))
  })
  assert.deepEqual(alarms, [])
})
