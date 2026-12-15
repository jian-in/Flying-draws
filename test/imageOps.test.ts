import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildGraph, summarize, type SceneElement } from '../src/main/semantic.ts'
import { collectShortIdRefs, OpsError, planOps, rebaseOps, type AddImageOp, type DrawOp, type ImageSource } from '../src/main/ops.ts'
import { MAX_IMAGE_DISPLAY, resolveImageOps, type MathRenderRequest, type MathRenderResult } from '../src/main/imageOps.ts'

// 1×1 透明 PNG
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const ids = () => {
  let n = 0
  return () => `new${++n}`
}

const noMath = async (): Promise<MathRenderResult[]> => {
  throw new Error('renderMath should not be called')
}

test('add_image 的 svg 换成带尺寸的 data URL，同样的内容 fileId 相同', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 120"><rect width="300" height="120"/></svg>'
  const [a, b] = await resolveImageOps([{ op: 'add_image', svg }, { op: 'add_image', svg, width: 150 }], noMath) as AddImageOp[]
  assert.equal(a.source?.mimeType, 'image/svg+xml')
  assert.ok(a.source?.dataURL.startsWith('data:image/svg+xml;base64,'))
  assert.deepEqual([a.source?.w, a.source?.h], [300, 120])
  assert.equal(a.source?.fileId, b.source?.fileId)
  assert.equal(a.svg, undefined, '原始 svg 不再往下传')
  assert.equal(b.width, 150, '显示宽高原样保留给 planOps')
})

test('代理手写的 SVG 没指定字体时补上楷体；自己写了字体的不动', async () => {
  const text = async (svg: string) => {
    const [image] = await resolveImageOps([{ op: 'add_image', svg }], noMath) as AddImageOp[]
    return Buffer.from(image.source!.dataURL.split(',')[1], 'base64').toString('utf8')
  }
  assert.match(await text('<svg viewBox="0 0 9 9"><text>极小值</text></svg>'), /^<svg font-family="&quot;LXGW WenKai&quot;, KaiTi,[^"]*serif" viewBox="0 0 9 9">/)
  const own = '<svg viewBox="0 0 9 9"><text font-family="Arial">极小值</text></svg>'
  assert.equal(await text(own), own)
})

test('add_image 的 data 按文件头认格式：data URL 和裸 base64 都行，最长边默认不超过上限', async () => {
  const [fromUrl, bare] = await resolveImageOps([
    { op: 'add_image', data: `data:image/png;base64,${PNG_1X1}` },
    { op: 'add_image', data: PNG_1X1, mime_type: 'image/jpeg' }
  ], noMath) as AddImageOp[]
  assert.equal(fromUrl.source?.mimeType, 'image/png')
  assert.equal(bare.source?.mimeType, 'image/png', '不信 agent 自己报的 mime_type')
  assert.deepEqual([bare.source?.w, bare.source?.h], [1, 1])

  const wide = `<svg width="${MAX_IMAGE_DISPLAY * 3}" height="${MAX_IMAGE_DISPLAY}"></svg>`
  const [big] = await resolveImageOps([{ op: 'add_image', svg: wide }], noMath) as AddImageOp[]
  assert.deepEqual([big.source?.w, big.source?.h], [MAX_IMAGE_DISPLAY, MAX_IMAGE_DISPLAY / 3])
})

test('add_image 数据有问题时报 OpsError', async () => {
  const bad: DrawOp[][] = [
    [{ op: 'add_image' }],
    [{ op: 'add_image', svg: '<svg/>', data: PNG_1X1 }],
    [{ op: 'add_image', svg: '<svg></svg>' }], // 没有宽高也没有 viewBox
    [{ op: 'add_image', svg: '<div>not svg</div>' }],
    [{ op: 'add_image', data: Buffer.from('hello world, not an image').toString('base64') }],
    [{ op: 'add_image', data: 'not base64!!' }]
  ]
  for (const ops of bad) {
    await assert.rejects(resolveImageOps(ops, noMath), OpsError, JSON.stringify(ops))
  }
})

test('add_math 交给 renderMath 排版，带默认参数，结果换成记着 LaTeX 的 add_image', async () => {
  const seen: MathRenderRequest[] = []
  const render = async (items: MathRenderRequest[]): Promise<MathRenderResult[]> => {
    seen.push(...items)
    return items.map(() => ({ ok: true, dataURL: `data:image/png;base64,${PNG_1X1}`, width: 120, height: 40 }))
  }
  const out = await resolveImageOps([
    { op: 'add_node', id: 'a', label: '题目' },
    { op: 'add_math', id: 'f1', latex: ' \\frac{1}{2} ', near: 'a' },
    { op: 'add_math', latex: 'x^2', display: false, font_size: 28, color: '#E03131', x: 5, y: 6 }
  ], render)
  assert.deepEqual(seen, [
    { latex: '\\frac{1}{2}', display: true, fontSize: 24, color: '#1e1e1e' },
    { latex: 'x^2', display: false, fontSize: 28, color: '#e03131' }
  ])
  assert.equal(out[0].op, 'add_node')
  const f1 = out[1] as AddImageOp
  assert.equal(f1.op, 'add_image')
  assert.deepEqual([f1.id, f1.near, f1.source?.math, f1.source?.w, f1.source?.h], ['f1', 'a', '\\frac{1}{2}', 120, 40])
  const f2 = out[2] as AddImageOp
  assert.deepEqual([f2.x, f2.y, f2.source?.mimeType], [5, 6, 'image/png'])
})

test('add_math 的参数不对先报错，不去排版；KaTeX 报的错原样带回给 agent', async () => {
  for (const op of [
    { op: 'add_math', latex: '' },
    { op: 'add_math', latex: 'x', color: 'red' },
    { op: 'add_math', latex: 'x', font_size: 2 }
  ] as DrawOp[]) {
    await assert.rejects(resolveImageOps([op], noMath), OpsError)
  }
  const failing = async (items: MathRenderRequest[]): Promise<MathRenderResult[]> =>
    items.map(() => ({ ok: false, error: 'KaTeX could not parse the formula: Expected \'}\'' }))
  await assert.rejects(resolveImageOps([{ op: 'add_math', latex: '\\frac{1' }], failing), (err: unknown) => {
    assert.ok(err instanceof OpsError)
    assert.match(err.message, /^ops\[0\]: KaTeX could not parse/)
    return true
  })
})

const source = (w: number, h: number, math?: string): ImageSource => ({
  dataURL: `data:image/png;base64,${PNG_1X1}`, mimeType: 'image/png', fileId: `f${w}x${h}`, w, h, ...(math ? { math } : {})
})

test('planOps：图片可以给坐标，只给宽度时按比例算高度', () => {
  const plan = planOps([{ op: 'add_image', source: source(200, 50), x: 10, y: 20, width: 100 }], buildGraph([]), ids())
  assert.equal(plan.images?.length, 1)
  const [img] = plan.images!
  assert.deepEqual([img.x, img.y, img.w, img.h], [10, 20, 100, 25])
  assert.equal(img.key, null)
  assert.deepEqual(plan.existingRefs, [])
})

test('planOps：公式贴着已有节点往下排，后一步贴着前一步，左对齐', () => {
  const graph = buildGraph([{ id: 'ra', type: 'rectangle', x: 100, y: 100, width: 200, height: 60 }])
  const plan = planOps([
    { op: 'add_image', id: 's1', source: source(300, 40, 'a=b'), near: 'N1' },
    { op: 'add_image', id: 's2', source: source(260, 50, 'b=c'), near: 's1', gap: 10 }
  ], graph, ids())
  const [s1, s2] = plan.images!
  assert.deepEqual([s1.x, s1.y], [100, 100 + 60 + 24], '默认 side below、gap 24，左边对齐')
  assert.deepEqual([s2.x, s2.y], [100, s1.y + s1.h + 10])
  assert.deepEqual([s1.key, s1.math, s2.key], ['s1', 'a=b', 's2'])
  assert.deepEqual(plan.existingRefs, ['ra'], '引用了画布上的 N1，要过版本检查')
})

test('planOps：没给位置的图片跟在已有内容下面依次往下排', () => {
  const graph = buildGraph([{ id: 'ra', type: 'rectangle', x: 0, y: 0, width: 100, height: 60 }])
  const plan = planOps([
    { op: 'add_image', source: source(80, 30) },
    { op: 'add_image', source: source(80, 30) }
  ], graph, ids())
  const [a, b] = plan.images!
  assert.ok(a.y > 60, '在已有节点下面')
  assert.equal(a.x, b.x)
  assert.ok(b.y >= a.y + a.h, '第二张在第一张下面')
})

test('planOps：图片指令自相矛盾时报错', () => {
  const graph = buildGraph([{ id: 'ra', type: 'rectangle', x: 0, y: 0, width: 100, height: 60 }])
  const cases: DrawOp[][] = [
    [{ op: 'add_image', svg: '<svg/>' }], // 还没解析成 source
    [{ op: 'add_math', latex: 'x' }], // 还没排版
    [{ op: 'add_image', source: source(10, 10), near: 'N1', x: 1, y: 2 }],
    [{ op: 'add_image', source: source(10, 10), side: 'below' }],
    [{ op: 'add_image', id: 'I3', source: source(10, 10) }],
    [{ op: 'add_image', id: 'a', source: source(10, 10) }, { op: 'add_image', id: 'a', source: source(10, 10) }],
    [{ op: 'add_image', source: source(10, 10), near: 'later' }, { op: 'add_image', id: 'later', source: source(10, 10) }],
    [{ op: 'add_image', source: source(10, 10), width: 2 }],
    [{ op: 'delete_node', id: 'N1' }, { op: 'add_image', source: source(10, 10), near: 'N1' }]
  ]
  for (const ops of cases) assert.throws(() => planOps(ops, graph, ids()), OpsError, JSON.stringify(ops))
})

test('图片的 near 也会换算旧编号、计入短编号引用', () => {
  const graph = buildGraph([
    { id: 'ra', type: 'rectangle', x: 0, y: 0, width: 100, height: 60 },
    { id: 'rb', type: 'rectangle', x: 300, y: 0, width: 100, height: 60 }
  ])
  // agent 读的那个版本里 N1 是 rb，现在 rb 是 N2
  const rebased = rebaseOps([{ op: 'add_math', id: 'f', latex: 'x', near: 'N1' }, { op: 'add_math', latex: 'y', near: 'f' }], [{ id: 'N1', ref: 'rb' }], graph)
  assert.deepEqual(rebased.ops.map((op) => (op as { near?: string }).near), ['N2', 'f'])
  assert.deepEqual(collectShortIdRefs([{ op: 'add_image', near: 'I2' }, { op: 'add_math', latex: 'x', near: 'step' }]), ['I2'])
})

test('读画布时公式图片给出 LaTeX 原文，全是公式时不要求附图', () => {
  const formula: SceneElement = {
    id: 'img1', type: 'image', x: 0, y: 0, width: 120, height: 40, fileId: 'f1',
    customData: { flyingdraws: { author: 'agent', agent: 'Codex', math: '\\frac{1}{2}' } }
  }
  const graph = buildGraph([formula])
  assert.equal(graph.images[0].latex, '\\frac{1}{2}')
  assert.equal(graph.needsImage, false)
  const text = summarize(graph, { board: 'b', version: 1 })
  assert.match(text, /都是公式/)
  assert.match(text, /I1 .*公式 \$\\frac\{1\}\{2\}\$/)

  const photo: SceneElement = { id: 'img2', type: 'image', x: 0, y: 100, width: 100, height: 100, fileId: 'f2' }
  assert.equal(buildGraph([formula, photo]).needsImage, true, '普通图片仍然要看图')
})
