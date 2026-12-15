import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// 桥接由 tsc 直编，源码里的 ./xxx.js 导入在测试里解析到对应的 .ts
const bridge = new URL('../src/bridge/', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      context.parentURL?.startsWith(bridge) && /^\.\/\w+\.js$/.test(specifier) ? new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href : specifier,
      context
    )
  }
})
const { expandGrade, decideGrades, gradeMarkLatex } = await import('../src/bridge/grade.ts')
const { expandDerivations } = await import('../src/bridge/derivation.ts')
hook.deregister()

test('批改覆盖常数单等号和整条等式链，符号条件不明时不给绿勾', () => {
  function mark(...lines: string[]) {
    const res = expandGrade({ x: 10, steps: lines.map((latex, y) => ({ latex, y, verdict: 'ok' })) }, 0)
    assert.ok(!('error' in res))
    return String(res.marks.at(-1)?.latex)
  }
  assert.match(mark('2+2=5'), /两边不等/)
  assert.match(mark('2+2=4'), /抽样相符/)
  assert.match(mark('\\sqrt{x^2}', '=x'), /取值条件/)
  assert.match(mark('\\sqrt{x^2}', '=|x|'), /抽样相符/)
  assert.doesNotMatch(mark('2+2=4=f(x)'), /验算通过|抽样相符/)
  assert.equal(mark('2x=4'), '\\checkmark')
})

const steps = [
  { latex: String.raw`\int_0^1 x e^x\,dx`, y: 200, verdict: 'ok' },
  { latex: String.raw`=\left. x e^x\right|_0^1 - \int_0^1 e^x\,dx`, y: 240, verdict: 'ok' },
  { latex: '= e - (e+1)', y: 280, verdict: 'ok' },
  { latex: '= -1', y: 320, verdict: 'ok' }
]

test('代理判对、验算验出两边不等：改判为错，后面跟着的算承上步', () => {
  const res = expandGrade({ op: 'grade_steps', steps, x: 579, frame: 'id:el_F' }, 0)
  assert.ok(!('error' in res))
  assert.deepEqual(res.marks.map((m) => m.latex), [
    '\\checkmark',
    '\\checkmark\\ {\\small\\text{抽样相符}}',
    '\\times\\ \\text{验算：两边不等}',
    '\\text{承上步}'
  ])
  assert.deepEqual(res.marks.map((m) => [m.x, m.y, m.frame, m.op]), [[579, 200, 'id:el_F', 'add_math'], [579, 240, 'id:el_F', 'add_math'], [579, 280, 'id:el_F', 'add_math'], [579, 320, 'id:el_F', 'add_math']])
  assert.equal(res.marks[2].color, '#e03131')
  assert.match(res.notes, /step 3 marked wrong by the numeric check: the left side is 1 but the right side is -1/)
  assert.match(res.notes, /step 2 ok \(checked numerically\)/)
  assert.match(res.notes, /The first wrong step is step 3/)
})

test('代理判错的理由保留；看不清的行不参与验算', () => {
  const res = expandGrade({ op: 'grade_steps', x: 10, steps: [
    { latex: '(x+1)^2', y: 0, verdict: 'ok' },
    { latex: '= x^2+1', y: 40, verdict: 'wrong', reason: '漏了 2x' },
    { latex: '?', y: 80, verdict: 'unclear' }
  ] }, 3)
  assert.ok(!('error' in res))
  assert.deepEqual(res.marks.map((m) => m.latex), ['\\checkmark', '\\times\\ \\text{漏了 2x}', '\\text{? 看不清}'])
  assert.match(res.notes, /step 2 wrong \(numeric check agrees/)
})

test('decideGrades 和批注写法', () => {
  assert.deepEqual(decideGrades([{ verdict: 'wrong', reason: 'x' }, { verdict: 'ok' }, { verdict: 'unclear' }], ['unchecked', 'verified', 'mismatch']).map((d) => d.verdict), ['wrong', 'follows', 'unclear'])
  assert.equal(gradeMarkLatex('wrong', 'a_b{c}', false), '\\times\\ \\text{a\\_b\\{c\\}}')
})

test('grade_steps 缺字段时整批不画；expandDerivations 把它换成批注并带回说明', () => {
  assert.match((expandGrade({ op: 'grade_steps', steps }, 2) as { error: string }).error, /ops\[2\]: grade_steps needs "x"/)
  assert.match((expandGrade({ op: 'grade_steps', x: 0, steps: [{ latex: 'x', y: 0, verdict: 'maybe' }] }, 0) as { error: string }).error, /verdict/)
  const res = expandDerivations([{ op: 'grade_steps', steps, x: 1 }, { op: 'add_text', text: '总结' }])
  assert.ok(!('error' in res))
  assert.deepEqual(res.ops.map((o) => o.op), ['add_math', 'add_math', 'add_math', 'add_math', 'add_text'])
  assert.match(res.notes[0], /^Graded: /)
})

test('隔着看不懂的步骤对不上：说明是和第几步不等；中间已经判错的话，这一步只算承上步', () => {
  const lines = [String.raw`\lim_{x\to0}\frac{1-\cos x}{x^2}`, String.raw`=\frac{\sin x}{x}`, '=1']
  const mark = (verdicts: string[]) => {
    const res = expandGrade({ x: 0, steps: lines.map((latex, y) => ({ latex, y, verdict: verdicts[y], ...(verdicts[y] === 'wrong' ? { reason: '漏了 2' } : {}) })) }, 0)
    assert.ok(!('error' in res))
    return res.marks.map((m) => String(m.latex))
  }
  assert.match(mark(['ok', 'ok', 'ok'])[2], /验算：和第 1 步不等/)
  assert.deepEqual(mark(['ok', 'wrong', 'ok']).slice(1), ['\\times\\ \\text{漏了 2}', '\\text{承上步}'])
})
