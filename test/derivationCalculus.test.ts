import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fromBridge } from './helpers/fromBridge.ts'

const { checkDerivation, compileFunction } = await fromBridge(() => import('../src/bridge/derivationCheck.ts'))

const pair = (left: string, right: string, why?: string) => checkDerivation([{ latex: left }, { latex: '=' + right, why }])
const line = (latex: string, why?: string) => checkDerivation([{ latex, why }])

test('极限、导数、积分、求和：对的步骤不标存疑', () => {
  const correct: [string, string, string?][] = [
    [String.raw`\lim_{x\to0}\frac{\sin x}{x}`, '1'],
    [String.raw`\lim_{x \to 0} \frac{1-\cos x}{x^2}`, String.raw`\frac{1}{2}`],
    [String.raw`\lim_{n\to\infty}\left(1+\frac{1}{n}\right)^n`, 'e'],
    [String.raw`\lim\limits_{x\to+\infty}\frac{3x^2+1}{x^2-x}`, '3'],
    [String.raw`\lim_{x\to0}(1+x)^{\frac{1}{x}}`, 'e'],
    [String.raw`\lim_{x\to0}\frac{\sin x}{x^2+x}`, String.raw`\lim_{x\to0}\frac{x}{x^2+x}`, '等价无穷小替换'],
    [String.raw`\lim_{x\to0}\frac{e^x-1}{x}`, String.raw`\lim_{x\to0}\frac{e^x}{1}`, '洛必达法则'],
    [String.raw`\frac{d}{dx}\left(x^3\right)`, '3x^2'],
    [String.raw`\frac{\mathrm{d}}{\mathrm{d}x}\sin x`, String.raw`\cos x`],
    [String.raw`\left(\ln x\right)'`, String.raw`\frac{1}{x}`],
    [String.raw`(x^3)''`, '6x'],
    [String.raw`\frac{d^2}{dx^2}\sin x`, String.raw`-\sin x`],
    [String.raw`\int_0^1 x\,dx`, String.raw`\frac{1}{2}`],
    [String.raw`\int_{0}^{\pi}\sin x\,\mathrm{d}x`, '2'],
    [String.raw`\int_0^x t\,dt`, String.raw`\frac{x^2}{2}`],
    [String.raw`\int 2x\,dx`, 'x^2+C'],
    [String.raw`\int \cos x \,dx`, String.raw`\sin x + C`],
    [String.raw`\int_0^1 x^2\,dx`, String.raw`\left.\frac{x^3}{3}\right|_0^1`],
    [String.raw`\int_0^{\pi}\sin x\,dx`, String.raw`-\cos x\Big|_0^{\pi}`],
    [String.raw`\sum_{k=1}^{n} k`, String.raw`\frac{n^2+n}{2}`],
    [String.raw`\sum_{k=1}^{3} k^2`, '14'],
    [String.raw`\prod_{k=1}^{4} k`, '4!']
  ]
  for (const [left, right, why] of correct) {
    assert.deepEqual([...pair(left, right, why).keys()], [], `${left} = ${right}`)
  }
})

test('极限、导数、积分、求和：错的步骤标出存疑', () => {
  const wrong: [string, string, string?][] = [
    [String.raw`\lim_{x\to0}\frac{\sin x}{x}`, '2'],
    [String.raw`\lim_{x\to0}\frac{1-\cos x}{x^2}`, '1'],
    [String.raw`\lim_{n\to\infty}\left(1+\frac{1}{n}\right)^n`, '1'],
    [String.raw`\lim_{x\to0}\frac{e^x-1}{x}`, String.raw`\lim_{x\to0}\frac{e^x}{2}`, '洛必达法则'],
    [String.raw`\frac{d}{dx}(x^3)`, '2x^2'],
    [String.raw`(\ln x)'`, 'x'],
    [String.raw`\frac{d^2}{dx^2}\sin x`, String.raw`\sin x`],
    [String.raw`\int_0^1 x\,dx`, '1'],
    [String.raw`\int \cos x\,dx`, String.raw`-\sin x + C`],
    [String.raw`\int_0^{\pi}\sin x\,dx`, String.raw`\cos x\Big|_0^{\pi}`],
    [String.raw`\sum_{k=1}^{n} k`, String.raw`\frac{n^2}{2}`],
    [String.raw`\sum_{k=1}^{3} k`, '7'],
    // 瑕积分、无穷限积分、收敛慢的极限，以及本身就是无穷大的
    [String.raw`\int_0^1 \frac{1}{\sqrt{x}}\,dx`, '5'],
    [String.raw`\int_0^{\infty} e^{-x}\,dx`, '5'],
    [String.raw`\lim_{x\to0^+} x\ln x`, '5'],
    [String.raw`\lim_{x\to0}\frac{1}{x}`, '5']
  ]
  for (const [left, right, why] of wrong) {
    assert.deepEqual([...pair(left, right, why).keys()], [1], `${left} = ${right}`)
  }
})

test('同一行里先代入上下限再化简，错在哪一段都能抓到', () => {
  assert.deepEqual([...line(String.raw`\int_0^1 x^2\,dx = \left.\frac{x^3}{3}\right|_0^1 = \frac{1}{3}`).keys()], [])
  assert.deepEqual([...line(String.raw`\int_0^1 x^2\,dx = \left.\frac{x^3}{3}\right|_0^1 = \frac{1}{2}`).keys()], [0])
})

test('读法不确定或算不准的不验', () => {
  const skipped: [string, string, string?][] = [
    // 省略了极限号的中间式
    [String.raw`\lim_{x\to0}\frac{\sin 2x}{x}`, String.raw`\frac{2x}{x}`],
    [String.raw`\frac{\sin x}{x}`, '1', '等价无穷小'],
    // 不知道 y、f 是什么
    [String.raw`\frac{dy}{dx}`, '2x'],
    [String.raw`f'(x)`, '3x^2'],
    // 极限不存在
    [String.raw`\lim_{x\to0}\sin\frac{1}{x}`, '5'],
    // 同一个字母既是极限变量又是自由变量
    [String.raw`\lim_{x\to0} x^2 + 2x`, '5']
  ]
  for (const [left, right, why] of skipped) {
    assert.deepEqual([...pair(left, right, why).keys()], [], `${left} = ${right}`)
  }
})

test('compileFunction 把单变量式子编译成函数', () => {
  const f = compileFunction(String.raw`y = \frac{1}{x-1}`)
  assert.ok(f)
  assert.equal(f(3), 0.5)
  assert.ok(Number.isNaN(f(1)))
  assert.equal(compileFunction(String.raw`f(x) = x^2`)?.(3), 9)
  assert.ok(Math.abs(compileFunction(String.raw`\int_0^x t\,dt`)!(2) - 2) < 1e-9)
  assert.equal(compileFunction('x + y'), null)
  assert.equal(compileFunction('x^2 = 4'), null)
})
