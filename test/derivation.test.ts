import { test } from 'node:test'
import assert from 'node:assert/strict'
import katex from 'katex'
import { expandDerivations, leftOfFirstEquals, whyToLatex, WHY_COLOR } from '../src/bridge/derivation.ts'

type Op = { op: string } & Record<string, unknown>

function expand(ops: Op[]): Op[] {
  const res = expandDerivations(ops)
  assert.ok(!('error' in res), 'error' in res ? res.error : '')
  return res.ops
}

// 和画布 mathImage.ts 用一样的 KaTeX 选项：展开出来的每一步都必须能排版
function assertTypesets(latex: string): void {
  assert.doesNotThrow(
    () => katex.renderToString(latex, { displayMode: true, throwOnError: true, output: 'html', strict: 'ignore', trust: false }),
    `KaTeX 排不出：${latex}`
  )
}

test('add_derivation 展开成一串 add_math：第一步用给定落点，后面逐步贴在上一步正下方', () => {
  const ops = expand([
    { op: 'add_node', id: 'q', label: '例 57' },
    {
      op: 'add_derivation',
      id: 'd',
      near: 'q',
      side: 'right',
      gap: 40,
      font_size: 22,
      color: '#1971c2',
      steps: [
        { latex: 'y\'+\\frac{y}{x}=x' },
        { latex: '\\left(xy\\right)\'=x^2', why: '两边同乘 $x$' },
        { latex: 'xy=\\frac{x^3}{3}+C', why: '两边积分' }
      ]
    },
    { op: 'add_text', text: '完' }
  ])
  assert.deepEqual(ops.map((o) => o.op), ['add_node', 'add_math', 'add_math', 'add_math', 'add_text'])
  const [first, second, third] = ops.slice(1, 4)
  assert.equal(first.id, 'd_1')
  assert.equal(first.near, 'q')
  assert.equal(first.side, 'right')
  assert.equal(first.gap, 40)
  assert.equal(second.id, 'd_2')
  assert.equal(second.near, 'd_1')
  assert.equal(second.side, 'below')
  assert.equal(second.gap, 10)
  assert.equal(third.near, 'd_2')
  for (const step of [first, second, third]) {
    assert.equal(step.font_size, 22)
    assert.equal(step.color, '#1971c2')
    assert.equal('steps' in step, false)
    assertTypesets(String(step.latex))
  }
  assert.equal(first.latex, 'y\'+\\frac{y}{x}=x', '第一步没写依据时不加注')
  assert.match(String(second.latex), new RegExp(`\\\\textcolor\\{${WHY_COLOR}\\}`))
  assert.match(String(second.latex), /两边同乘 \$x\$/)
})

test('以关系符开头的续行垫上第一步等号左边的 phantom，等号落在同一列', () => {
  const ops = expand([
    {
      op: 'add_derivation',
      x: 0,
      y: 0,
      steps: [
        { latex: '\\lim_{x\\to 0}\\frac{\\sin x}{x}=\\lim_{x\\to 0}\\frac{\\cos x}{1}' },
        { latex: '= \\cos 0', why: '洛必达法则' },
        { latex: '\\Rightarrow 1', why: '$\\cos 0 = 1$' },
        { latex: 'A = 1', why: '记作 A' }
      ]
    }
  ])
  assert.equal(ops[0].id, 'd1_1', '没给 id 时按 op 序号起名')
  assert.equal(ops[0].x, 0)
  assert.ok(String(ops[1].latex).startsWith('\\phantom{\\lim_{x\\to 0}\\frac{\\sin x}{x}}= \\cos 0'))
  assert.ok(String(ops[2].latex).startsWith('\\phantom{\\lim_{x\\to 0}\\frac{\\sin x}{x}}\\Rightarrow 1'))
  assert.ok(String(ops[3].latex).startsWith('A = 1'), '不以关系符开头的行不对齐')
  for (const op of ops) assertTypesets(String(op.latex))

  const off = expand([{ op: 'add_derivation', align: false, steps: [{ latex: 'a=b' }, { latex: '=c', why: '化简' }] }])
  assert.ok(String(off[1].latex).startsWith('=c'), 'align: false 时不垫 phantom')
})

test('找第一步顶层等号：跳过花括号和 \\left…\\right 里面的，遇到对齐环境就不对齐', () => {
  assert.equal(leftOfFirstEquals('\\sum_{n=1}^{\\infty} a_n = S'), '\\sum_{n=1}^{\\infty} a_n')
  assert.equal(leftOfFirstEquals('f\\left(x=1\\right) = 2'), 'f\\left(x=1\\right)')
  assert.equal(leftOfFirstEquals('\\{x\\} = 0'), '\\{x\\}')
  assert.equal(leftOfFirstEquals('= 3'), null, '等号左边是空的')
  assert.equal(leftOfFirstEquals('x + 1'), null, '没有等号')
  assert.equal(leftOfFirstEquals('\\begin{aligned} a &= b \\end{aligned}'), null)
  assert.equal(leftOfFirstEquals('a = b \\\\ c = d'), null)
  assert.equal(leftOfFirstEquals('a\\le b'), null, '\\le 不是等号')
})

test('依据文字：$…$ 里当公式，其余转义；$ 不成对时整句当文字', () => {
  assert.equal(whyToLatex('约分'), `\\qquad\\textcolor{${WHY_COLOR}}{\\small\\text{（约分）}}`)
  assert.match(whyToLatex('代入 $x=0$'), /\\text\{（代入 \$x=0\$）\}/)
  assert.match(whyToLatex('50% 的 a_b {c} #1 & ~^\\'), /50\\% 的 a\\_b \\\{c\\\} \\#1 \\& \\textasciitilde\{\}\\textasciicircum\{\}\\textbackslash\{\}/)
  assert.match(whyToLatex('花了 $5'), /花了 \\\$5/)
  for (const why of ['约分', '代入 $x=0$', '50% 的 a_b {c} #1 & ~^\\', '花了 $5', '由 $\\frac{1}{2}$ 得']) {
    assertTypesets(`x=1${whyToLatex(why)}`)
  }
})

test('第二步起必须写依据；步数、依据长度和 id 冲突都在展开前挡住', () => {
  const missing = expandDerivations([{ op: 'add_derivation', steps: [{ latex: 'a=b' }, { latex: '=c' }] }])
  assert.ok('error' in missing)
  assert.match(missing.error, /ops\[0\]\.steps\[1\]: every step after the first needs "why"/)

  const blankWhy = expandDerivations([{ op: 'add_derivation', steps: [{ latex: 'a=b' }, { latex: '=c', why: '   ' }] }])
  assert.ok('error' in blankWhy)

  const tooLong = expandDerivations([{ op: 'add_derivation', steps: [{ latex: 'a' }, { latex: 'b', why: '长'.repeat(61) }] }])
  assert.ok('error' in tooLong && /longer than 60/.test(tooLong.error))

  const tooMany = expandDerivations([{ op: 'add_derivation', steps: Array.from({ length: 41 }, (_, k) => ({ latex: `x_${k}`, why: '下一步' })) }])
  assert.ok('error' in tooMany && /at most 40 steps/.test(tooMany.error))

  const empty = expandDerivations([{ op: 'add_derivation', steps: [] }])
  assert.ok('error' in empty)

  const clash = expandDerivations([
    { op: 'add_math', id: 'd_2', latex: 'z' },
    { op: 'add_derivation', id: 'd', steps: [{ latex: 'a' }, { latex: 'b', why: '化简' }] }
  ])
  assert.ok('error' in clash && /id "d_2" is already used/.test(clash.error))
})

test('其余字段（如题目卡片 frame）每一步都带上；没有 add_derivation 时原样返回', () => {
  const ops = expand([{ op: 'add_derivation', frame: 'F2', near: 'I3', steps: [{ latex: 'a' }, { latex: 'b', why: '化简', id: 'last' }] }])
  assert.equal(ops[0].frame, 'F2')
  assert.equal(ops[1].frame, 'F2')
  assert.equal(ops[1].id, 'last')
  assert.equal(ops[1].near, 'd1_1')

  const plain: Op[] = [{ op: 'add_node', label: 'x' }, { op: 'move', node: 'N1', dx: 10 }]
  assert.deepEqual(expand(plain), plain)
})

test('读画布时能把推导链每一步还原成公式本体和依据（和桥接写出的格式保持一致）', async () => {
  const { readableFormula } = await import('../src/shared/formulaText.ts')
  const whys = ['约分', '代入 $x=0$', '50% 的 a_b {c} #1 & ~^\\', '花了 $5', '由 $\\frac{1}{2}$ 得', '\\{x\\}']
  for (const why of whys) {
    const [step] = expand([{ op: 'add_derivation', steps: [{ latex: 'a=b', why }] }])
    assert.deepEqual(readableFormula(String(step.latex)), { latex: 'a=b', why }, `依据「${why}」没能原样读回`)
  }
  const ops = expand([
    { op: 'add_derivation', steps: [{ latex: '\\lim_{x\\to 0}\\frac{\\sin x}{x}=L' }, { latex: '= 1', why: '重要极限' }] }
  ])
  assert.deepEqual(readableFormula(String(ops[1].latex)), { latex: '= 1', why: '重要极限' })
  assert.deepEqual(readableFormula('\\frac{1}{2}'), { latex: '\\frac{1}{2}' }, '普通公式原样返回')
  assert.deepEqual(readableFormula('\\phantom{x}'), { latex: '\\phantom{x}' }, '整条只有 phantom 时不剥')
  assert.deepEqual(
    readableFormula('x\\qquad\\textcolor{#868e96}{\\small\\text{（a）}} + y\\qquad\\textcolor{#868e96}{\\small\\text{（b）}}'),
    { latex: 'x\\qquad\\textcolor{#868e96}{\\small\\text{（a）}} + y', why: 'b' }
  )
})

test('canvas_read 的文字描述里，推导步骤只给公式本体，依据单独列出', async () => {
  const { buildGraph, summarize } = await import('../src/main/semantic.ts')
  const steps = expand([
    { op: 'add_derivation', steps: [{ latex: 'f(x)=x^2-1' }, { latex: '=(x-1)(x+1)', why: '平方差公式' }] }
  ])
  const elements = steps.map((step, k) => ({
    id: `m${k}`,
    type: 'image',
    x: 100,
    y: 100 + k * 50,
    width: 300,
    height: 34,
    customData: { flyingdraws: { author: 'agent', agent: 'Tester', layer: 'final', math: String(step.latex) } }
  }))
  const text = summarize(buildGraph(elements), { board: 'b', version: 1 })
  assert.match(text, /公式 \$f\(x\)=x\^2-1\$【agent 画的】/)
  assert.match(text, /公式 \$=\(x-1\)\(x\+1\)\$，依据「平方差公式」【agent 画的】/)
  assert.doesNotMatch(text, /phantom|textcolor/)
})
