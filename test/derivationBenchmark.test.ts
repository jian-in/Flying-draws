import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fromBridge } from './helpers/fromBridge.ts'
import { blind, blindBroken, blindChains, dev, devBroken, devChains, fresh, freshBroken, freshChains, score, type Step } from './fixtures/derivations.ts'
import { chains } from './fixtures/correctDerivations.ts'

const { verifyDerivation } = await fromBridge(() => import('../src/bridge/derivationCheck.ts'))
const check = (steps: readonly Step[]) => verifyDerivation(steps).status

test('考题集：改错的步骤大多抓得到，对的一步都不标红，错的也不判成对', () => {
  for (const [pairs, right, broken, least] of [[dev, devChains, devBroken, 65], [blind, blindChains, blindBroken, 70], [fresh, freshChains, freshBroken, 75]] as const) {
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

test('前面给过的矩阵和函数，后面用到时照样验，里面带字母也行', () => {
  const S = String.raw
  const given = (...lines: string[]) => check(lines.map((latex) => ({ latex })))
  const matrix = S`A=\begin{pmatrix}a&1\\1&a\end{pmatrix}`
  assert.deepEqual(given(matrix, S`|A|=a^2-1`, S`A^2=\begin{pmatrix}a^2+1&2a\\2a&a^2+1\end{pmatrix}`).slice(1), ['verified', 'verified'])
  assert.deepEqual(given(matrix, S`|A|=a^2+1`, S`A^2=\begin{pmatrix}a^2&1\\1&a^2\end{pmatrix}`).slice(1), ['mismatch', 'mismatch'])
  assert.deepEqual(given(S`f(x)=ax^2+bx`, S`f'(x)=2ax+b`, S`f(1)=a+b`, S`f(2x)=4ax^2+2bx`).slice(1), ['verified', 'verified', 'verified'])
  assert.deepEqual(given(S`f(x)=ax^2+bx`, S`f'(x)=ax+b`, S`f(1)=a-b`, S`f(2x)=2ax^2+2bx`).slice(1), ['mismatch', 'mismatch', 'mismatch'])
  // 同一个名字前后给的不一样，就都不信；f(x)=0 是求零点，不算重新给
  assert.deepEqual(given(S`f(x)=x^2`, S`f(x)=x^3`, S`f'(1)=5`), ['unchecked', 'unchecked', 'unchecked'])
  assert.deepEqual(given(S`f(x)=x^2-1`, S`f(x)=0`, S`f'(x)=2x`), ['unchecked', 'unchecked', 'verified'])
})

test('算得太久就不验，后面的步骤照常，不会抛错', () => {
  const S = String.raw
  const heavy = S`\int_0^{+\infty}dx\int_0^{+\infty}\lambda^2e^{-\lambda(x+y)}dy`
  const why = S`由 $\int_0^1x\,dx=\frac12$`
  const status = check([{ latex: heavy }, ...Array.from({ length: 8 }, () => ({ latex: `=${heavy}`, why })), { latex: S`\begin{vmatrix}1&2\\3&4\end{vmatrix}=5`, why }])
  assert.equal(status.at(-1), 'mismatch')
})

test('中间有验不了的步骤时，和更早的步骤比，并说明是哪一步', () => {
  const S = String.raw
  const { mismatches } = verifyDerivation([{ latex: S`\lim_{x\to0}\frac{1-\cos x}{x^2}` }, { latex: S`=\frac{\sin x}{2x}`, why: '洛必达' }, { latex: '=1', why: '重要极限' }])
  assert.deepEqual([...mismatches.keys()], [2])
  assert.equal(mismatches.get(2)?.since, 0)
})

test('概率里默认的 p+q=1 不算错；用了它也对不上的照样标', () => {
  const S = String.raw
  const last = (...lines: string[]) => check(lines.map((latex) => ({ latex }))).at(-1)
  assert.equal(last('p^2q+pq^2', '=pq'), 'unchecked')
  assert.equal(last('p^2q+pq^2', '=2pq'), 'mismatch')
  assert.equal(last('(p+q)^2+1', '=p^2+2pq+q^2+2'), 'mismatch')
  assert.equal(last(S`\sin A\cos B+\cos A\sin B+A+B+C`, S`=\sin C+A+B+C`), 'unchecked')
})
