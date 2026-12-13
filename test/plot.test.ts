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
const { expandPlot } = await import('../src/bridge/plot.ts')
const { expandDerivations } = await import('../src/bridge/derivation.ts')
hook.deregister()

test('add_plot 换成带坐标轴的 SVG 图片，落点参数原样带过去', () => {
  const res = expandPlot({ op: 'add_plot', functions: [{ latex: 'y=x^2', label: 'y=x²' }], x_range: [-2, 2], frame: 'F1', near: 'd1_3', side: 'right' }, 0)
  assert.ok(!('error' in res))
  assert.equal(res.image.op, 'add_image')
  assert.equal(res.image.frame, 'F1')
  assert.equal(res.image.near, 'd1_3')
  assert.equal(res.image.side, 'right')
  assert.equal(res.image.width, 420)
  assert.equal(res.image.plot, true, '带上标记，画布才分得清它和题图')
  const svg = String(res.image.svg)
  assert.match(svg, /^<svg [^>]*viewBox="0 0 420 300"/)
  assert.match(svg, /<path d="M[^"]+" fill="none" stroke="#1971c2"/)
  assert.match(svg, />y=x²</)
  assert.doesNotMatch(svg, /stroke-dasharray/)
})

test('add_plot 在竖直渐近线处断开并画虚线，y 范围不被尖峰撑大', () => {
  const res = expandPlot({ op: 'add_plot', functions: [{ latex: String.raw`\frac{1}{x-1}` }], x_range: [-3, 3] }, 2)
  assert.ok(!('error' in res))
  const svg = String(res.image.svg)
  assert.match(svg, /stroke-dasharray/)
  const curve = /<path d="([^"]+)" fill="none"/.exec(svg)![1]
  assert.equal(curve.match(/M/g)?.length, 2)
  assert.match(res.notes.join(' '), /breaks near x = 1\b/)
  const shown = /y shown from (\S+) to (\S+)/.exec(res.notes[0])!
  assert.ok(Number(shown[2].replace('−', '-')) < 60, res.notes[0])
})

test('add_plot 画不了的式子和范围直接报错', () => {
  assert.match((expandPlot({ op: 'add_plot', functions: [{ latex: 'x+y' }], x_range: [0, 1] }, 1) as { error: string }).error, /ops\[1\]\.functions\[0\]: cannot plot/)
  assert.match((expandPlot({ op: 'add_plot', functions: [{ latex: 'x' }], x_range: [1, 1] }, 0) as { error: string }).error, /x_range/)
  assert.match((expandPlot({ op: 'add_plot', functions: [{ latex: String.raw`\ln x` }], x_range: [-3, -1] }, 0) as { error: string }).error, /no.*real values|none of the functions/)
})

test('expandDerivations 把 add_plot 换掉并带回说明，其它 op 顺序不变', () => {
  const res = expandDerivations([
    { op: 'add_text', text: '图像' },
    { op: 'add_plot', functions: [{ latex: String.raw`\sin x` }], x_range: [0, 6.28] }
  ])
  assert.ok(!('error' in res))
  assert.deepEqual(res.ops.map((o) => o.op), ['add_text', 'add_image'])
  assert.equal(res.notes.length, 1)
  assert.match(res.notes[0], /^Plot ops\[1\]: y shown from/)
})
