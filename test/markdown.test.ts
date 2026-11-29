import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseMarkdown } from '../src/shared/markdown.ts'

const para = (...children: unknown[]) => ({ kind: 'paragraph', children })
const sample = [
  '| 动作 | 对象 | 结果 |', '|---|---|---|',
  '| `canvas_read` | board=`协作测试`, as=`Fuxi` | **v28**，7 节点 / 6 连线 / 6 文字 / 39 笔手绘 |',
  '| `canvas_read`（本次复核） | 同上 | 仍 **v28**，元素构成与首次读一致 |',
  '', '两次读版本号一致（v28→v28），说明这一轮间隔内没有别的席位改动画板。', '', '## 工作区核对'
]

test('真实回复中的表格、行内代码、强调、段落和二级标题', () => {
  const [table, summary, heading] = parseMarkdown(sample.join('\r\n'))
  assert.equal(table.kind, 'table')
  assert.deepEqual(table.header, [['动作'], ['对象'], ['结果']])
  assert.equal(table.rows.length, 2)
  assert.deepEqual(table.rows[0][1], ['board=', { kind: 'code', text: '协作测试' }, ', as=', { kind: 'code', text: 'Fuxi' }])
  assert.deepEqual(table.rows[0][2][0], { kind: 'strong', children: ['v28'] })
  assert.deepEqual(summary, para(sample[5]))
  assert.deepEqual(heading, { kind: 'heading', level: 2, children: ['工作区核对'] })
})

test('标题六级、段落内换行、斜体、引用和分割线', () => {
  for (let i = 1; i <= 6; i++) assert.deepEqual(parseMarkdown('#'.repeat(i) + ' 标题'), [{ kind: 'heading', level: i, children: ['标题'] }])
  assert.deepEqual(parseMarkdown('正文\n换行\n\n> *引用*\n> 第二行\n---'), [
    para('正文\n换行'), { kind: 'quote', blocks: [para({ kind: 'em', children: ['引用'] }, '\n第二行')] }, { kind: 'rule' }
  ])
})

test('有序、无序列表支持不同起点、缩进和两层混排', () => {
  assert.deepEqual(parseMarkdown('3. 父项\n   - 子项\n   - 子项二\n4. 下一项'), [{
    kind: 'list', ordered: true, start: 3, items: [
      [para('父项'), { kind: 'list', ordered: false, start: 1, items: [[para('子项')], [para('子项二')]] }], [para('下一项')]
    ]
  }])
})

test('代码块保留空行、缩进、Markdown 符号，流式代码围栏可稍后闭合', () => {
  const content = '  if (x) {\n\n    **原样**\n  }'
  for (const ending of ['', '\n```']) {
    assert.deepEqual(parseMarkdown('```js\n' + content + ending), [{ kind: 'code', text: content }])
  }
})

test('表格对齐、代码中的竖线、转义竖线和流式缺列', () => {
  const [table] = parseMarkdown('一 | 二 | 三\n:---|:---:|---:\n`a|b` | x\\|y | **粗**\n|半行')
  assert.equal(table.kind, 'table')
  assert.deepEqual(table.align, ['left', 'center', 'right'])
  assert.deepEqual(table.rows[0][0], [{ kind: 'code', text: 'a|b' }])
  assert.deepEqual(table.rows[0][1], ['x|y'])
  assert.deepEqual(table.rows[1], [['半行'], [], []])
  for (const line of ['|一|二|', '|一|二|\n|---|']) assert.equal(parseMarkdown(line)[0].kind, 'paragraph')
})

test('HTML 始终是文本，只有绝对 HTTP(S) 链接能生成链接节点', () => {
  for (const value of ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '[x](javascript:alert(1))', '[x](data:text/html,test)', '[x](file:///tmp/test)', '[x](//example.org)', '[x](https://)']) {
    assert.deepEqual(parseMarkdown(value), [para(value)])
  }
  for (const url of ['http://example.org/', 'https://example.org/a(b)']) {
    assert.deepEqual(parseMarkdown('[**说明**](' + url + ')'), [para({ kind: 'link', href: url, children: [{ kind: 'strong', children: ['说明'] }] })])
  }
})

const r = String.raw
const tex = (value: string, display = false) => ({ kind: 'math', tex: value, display })
const mathBlock = (value: string) => ({ kind: 'math', tex: value })

test('行内公式：$…$、\\(…\\)、段内 $$…$$，公式里的 * | 不当作 Markdown', () => {
  assert.deepEqual(parseMarkdown('水平线的方程本身就是 $y = C$（$C$ 为常数）。'),
    [para('水平线的方程本身就是 ', tex('y = C'), '（', tex('C'), ' 为常数）。')])
  assert.deepEqual(parseMarkdown(r`当 $x \to \pm\infty$ 时，$\frac{x^2 + 6x - 2}{x + 3} \sim x$`),
    [para('当 ', tex(r`x \to \pm\infty`), ' 时，', tex(r`\frac{x^2 + 6x - 2}{x + 3} \sim x`))])
  assert.deepEqual(parseMarkdown('x*y 与 $a*b$ 和 $|x|$'), [para('x*y 与 ', tex('a*b'), ' 和 ', tex('|x|'))])
  assert.deepEqual(parseMarkdown(r`由 \(a_1\) 得 $$\int_0^1 f$$ 成立`), [para('由 ', tex('a_1'), ' 得 ', tex(r`\int_0^1 f`, true), ' 成立')])
  assert.deepEqual(parseMarkdown('**结论：$y = x + 4$**'), [para({ kind: 'strong', children: ['结论：', tex('y = x + 4')] })])
  assert.deepEqual(parseMarkdown('*含 $a*b$ 的斜体*'), [para({ kind: 'em', children: ['含 ', tex('a*b'), ' 的斜体'] })])
})

test('金额、转义的 $、代码里的 $ 和没闭合的 $ 都保持原文', () => {
  for (const value of ['价格 $5 和 $10', '折后$3，原价 $5', '只有一个 $x', '$ x$ 和 $x $', '$$']) {
    assert.deepEqual(parseMarkdown(value), [para(value)])
  }
  assert.deepEqual(parseMarkdown(r`\$5 到 \$10`), [para('$', '5 到 ', '$', '10')])
  assert.deepEqual(parseMarkdown('`echo $a $b` 与 $c$'), [para({ kind: 'code', text: 'echo $a $b' }, ' 与 ', tex('c'))])
  assert.deepEqual(parseMarkdown('*价格 $5*'), [para({ kind: 'em', children: ['价格 $5'] })])
})

test('独立公式块：$$ 或 \\[ 独占若干行，没闭合或夹空行时按普通文字', () => {
  assert.deepEqual(parseMarkdown(r`得
$$
\lim_{x \to +\infty} f(x) = C_1
$$
所以`), [para('得'), mathBlock(r`\lim_{x \to +\infty} f(x) = C_1`), para('所以')])
  assert.deepEqual(parseMarkdown(r`$$ y = \frac{\pi}{2} $$`), [mathBlock(r`y = \frac{\pi}{2}`)])
  assert.deepEqual(parseMarkdown('\\[\na \\\\\nb\n\\]'), [mathBlock('a \\\\\nb')])
  assert.deepEqual(parseMarkdown('$$a$$ 是常数'), [para(tex('a', true), ' 是常数')])
  assert.deepEqual(parseMarkdown('$$\nx^2'), [para('$$\nx^2')])
  assert.deepEqual(parseMarkdown('$$\nx\n\ny\n$$'), [para('$$\nx'), para('y\n$$')])
  assert.deepEqual(parseMarkdown('1. 斜渐近线：\n   $$\n   y = x + 4\n   $$'), [{
    kind: 'list', ordered: true, start: 1, items: [[para('斜渐近线：'), mathBlock('y = x + 4')]]
  }])
  assert.deepEqual(parseMarkdown('```\n$$\nx\n$$\n```'), [{ kind: 'code', text: '$$\nx\n$$' }])
})

test('表格单元格里公式的竖线不拆列，金额照常拆列', () => {
  const [table] = parseMarkdown('| 函数 | 价格 | 备注 |\n|---|---|---|\n| $f(x)=|x|$ | $5 | $10 |')
  assert.equal(table.kind, 'table')
  assert.deepEqual(table.rows[0], [[tex('f(x)=|x|')], ['$5'], ['$10']])
})
