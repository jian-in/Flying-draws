import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkDerivation } from '../src/bridge/derivationCheck.ts'

const pair = (left: string, right: string, why?: string) => checkDerivation([{ latex: left }, { latex: '=' + right, why }])

const identities = [
  ['(x+1)^2', 'x^2+2x+1'],
  ['(a+b)(a-b)', 'a^2-b^2'],
  ['x^2+6x+9', '(x+3)^2'],
  [String.raw`\frac{x^2-1}{x-1}`, 'x+1'],
  [String.raw`\frac{1}{x}+\frac{1}{x+1}`, String.raw`\frac{2x+1}{x\cdot(x+1)}`],
  [String.raw`\frac{2x}{4x}`, String.raw`\frac{1}{2}`],
  [String.raw`\sin^2 x+\cos^2 x`, '1'],
  [String.raw`\sin 2x`, String.raw`2\sin x\cos x`],
  [String.raw`\cos(a-b)`, String.raw`\cos a\cos b+\sin a\sin b`],
  [String.raw`\sin(a+b)`, String.raw`\sin a\cos b+\cos a\sin b`],
  [String.raw`\ln(ab)`, String.raw`\ln a+\ln b`],
  [String.raw`\ln\left(\frac{a}{b}\right)`, String.raw`\ln a-\ln b`],
  ['e^{a+b}', 'e^a e^b'],
  [String.raw`\exp(2x)`, String.raw`(\exp x)^2`],
  [String.raw`\sqrt{x+1}-\sqrt{x}`, String.raw`\frac{1}{\sqrt{x+1}+\sqrt{x}}`],
  [String.raw`\sqrt{x^2}`, '|x|'],
  [String.raw`\sqrt[3]{x^3}`, 'x'],
  [String.raw`\tan x`, String.raw`\frac{\sin x}{\cos x}`],
  [String.raw`\cos(\arccos x)`, 'x'],
  [String.raw`\log_2(8x)`, String.raw`3+\log_{2}x`],
  [String.raw`\sec x\cos x`, '1'],
  [String.raw`\cot x`, String.raw`\frac{\cos x}{\sin x}`],
  [String.raw`\csc x\sin x`, '1'],
  [String.raw`\sin(\pi\div 2)`, '1'],
  [String.raw`2\times\left|x\right|`, String.raw`\sqrt{4x^2}`],
  [String.raw`\arctan x`, String.raw`\frac{\pi}{2}-\arctan\left(\frac{1}{x}\right)`]
]

test('常见恒等式没有误报，逐条改错右侧时能识别，避免测试只验到跳过', () => {
  for (const [left, right] of identities) {
    assert.equal(pair(left, right).size, 0, left + ' = ' + right)
    assert.ok(pair(left, '(' + right + ')+1').has(1), left + ' 的右侧加 1 后应当报出')
  }
})

test('可复现地报出丢系数、符号、指数、三角公式、对数公式和约分错误', () => {
  const wrong = [
    ['(x+1)^2', 'x^2+x+1'],
    ['(x-1)^2', 'x^2+2x+1'],
    ['x^2x^3', 'x^6'],
    [String.raw`\cos(2x)`, String.raw`\cos^2 x+\sin^2 x`],
    [String.raw`\ln(a+b)`, String.raw`\ln a+\ln b`],
    [String.raw`\frac{x^2-1}{x-1}`, 'x-1']
  ]
  for (const [left, right] of wrong) {
    const result = pair(left, right)
    const mismatch = result.get(1)
    assert.ok(mismatch && mismatch.left !== mismatch.right, left + ' = ' + right)
    assert.deepEqual(result, pair(left, right))
  }
  const numeric = pair('2+3', '6').get(1)
  assert.deepEqual(numeric, { values: {}, left: 5, right: 6 })
})

test('从上一步最后一段开始验等号续行，也检查行内相邻等式并跳过首行定义名', () => {
  assert.equal(checkDerivation([{ latex: 'y=(x+1)^2=x^2+2x+1' }, { latex: '=1+2x+x^2' }]).size, 0)
  assert.ok(checkDerivation([{ latex: 'I=(x+1)^2=x^2+x+1' }]).has(0))
  assert.equal(checkDerivation([{ latex: 'f(x)=x^2=x\\cdot x' }]).size, 0)
  const later = checkDerivation([{ latex: 'I=(x+1)^2=x^2+2x+1' }, { latex: '=x^2+2x+1=x^2+x+1' }])
  assert.deepEqual([...later.keys()], [1])
})

test('跳过关系、方程、定义、未知函数、换元、超出范围及无足够实数样本的表达式', () => {
  const unsupported = [
    [String.raw`\lim_{x\to0}\frac{\sin x}{x}`, '=2'],
    [String.raw`\int_0^1 x\mathrm{d}x`, '=2'],
    [String.raw`\sum_{n=1}^{10} n`, '=2'],
    [String.raw`\prod_{n=1}^{10} n`, '=2'],
    [String.raw`\frac{d}{dx}x^2`, '=2'],
    [String.raw`g'(x)`, '=2'],
    [String.raw`\infty + x`, '=2'],
    [String.raw`x\pm1`, '=2'],
    [String.raw`1+\cdots+x`, '=2'],
    [String.raw`\text{条件}x`, '=2'],
    [String.raw`\begin{aligned}x &= 1\end{aligned}`, '=2'],
    ['f(x)', '=2'],
    ['2x=4', 'x=2'],
    ['S_n=x+2', 'a_n=x+3'],
    ['x', String.raw`\Rightarrow x=x+1`],
    ['x', String.raw`\iff x=x+1`],
    ['x', String.raw`\le x=x+1`],
    ['x', String.raw`\ll x=x+1=x+2`],
    ['x', String.raw`x\not=x+1=x+2`],
    ['x', String.raw`x\approx x+1=x+2`],
    ['x', String.raw`x\to x+1=x+2`],
    ['x+1', '=y+2'],
    [String.raw`\sqrt{-1}`, '=1'],
    [String.raw`\log_0(2)`, '=1'],
    [String.raw`\frac{1}{x-x}`, '=1'],
    ['('.repeat(2_001), '=1']
  ]
  for (const [first, second] of unsupported) {
    assert.equal(checkDerivation([{ latex: first }, { latex: second }]).size, 0, first + ' ' + second)
  }
  assert.equal(pair('x^2', '4', '代入 $x=2$').size, 0)
  assert.equal(pair(String.raw`\frac{\sin x}{x}`, '1', '重要极限').size, 0)
  assert.equal(pair(String.raw`\sqrt{x^2}`, '-x', '当 x<0 时取相反数').size, 0)
  assert.equal(pair(String.raw`\sqrt{x^2}`, '-x').size, 0)
  assert.equal(pair(String.raw`\sqrt{(x-1)^2}`, 'x-1').size, 0)
  assert.equal(pair(String.raw`\log(e)`, '1').size, 0)
})
