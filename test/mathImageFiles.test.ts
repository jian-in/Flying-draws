import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseImageHeaderSize } from '../src/main/imageSize.ts'
import { resolveImageOps } from '../src/main/imageOps.ts'
import { mathPngAsSvg, prepareFormulaFiles } from '../src/renderer/src/canvas/mathImageFiles.ts'
import type { Api } from '../src/renderer/src/canvas/types.ts'
import type { AddImageOp } from '../src/shared/canvasPlan.ts'

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

test('公式 SVG 携带逐字节相同的 PNG 和原有像素尺寸', () => {
  const svg = mathPngAsSvg(png)
  assert.ok(svg)
  assert.ok(svg.startsWith('data:image/svg+xml;base64,'))
  const markup = Buffer.from(svg.slice(svg.indexOf(',') + 1), 'base64').toString()
  assert.equal(markup, `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" viewBox="0 0 1 1"><image width="1" height="1" href="${png}"/></svg>`)
  assert.deepEqual(parseImageHeaderSize(svg), { w: 1, h: 1 })
  for (const invalid of ['data:image/png;base64,AAAA', png.slice(0, 50), svg, png + '" />']) {
    assert.equal(mathPngAsSvg(invalid), null)
  }
})

test('打开时只转换公式独占的 PNG，保留文件键、版本信息和非公式图，重开不重复包装', () => {
  const files = Object.fromEntries(['formula', 'ordinary', 'mixed', 'missing-ref'].map((id) => [
    id, { id, dataURL: png, mimeType: 'image/png', created: 12, lastRetrieved: 30, version: 5 }
  ])) as ReturnType<Api['getFiles']>
  const formula = { type: 'image', fileId: 'formula', version: 42, customData: { flyingdraws: { math: 'x^2' } } }
  const elements = [
    formula,
    { type: 'image', fileId: 'ordinary' },
    { ...formula, fileId: 'mixed' },
    { type: 'image', fileId: 'mixed' },
    { ...formula, fileId: 'missing-ref', isDeleted: true }
  ]
  const output = prepareFormulaFiles(elements, files)
  assert.equal(output.formula.mimeType, 'image/svg+xml')
  assert.equal(output.formula.dataURL, mathPngAsSvg(png))
  assert.deepEqual({ ...output.formula, mimeType: 'image/png', dataURL: png }, files.formula)
  assert.equal(files.formula.dataURL, png)
  assert.equal(formula.version, 42)
  for (const key of ['ordinary', 'mixed', 'missing-ref']) assert.equal(output[key], files[key])
  assert.equal(prepareFormulaFiles(elements, output), output)
})

test('守护进程接受公式渲染返回的 SVG，保留原 PNG 兼容入口', async () => {
  const svg = mathPngAsSvg(png)!
  const [svgOp, pngOp] = await resolveImageOps([
    { op: 'add_math', latex: 'x=1' }, { op: 'add_math', latex: 'x=2' }
  ], async () => [svg, png].map((dataURL) => ({ ok: true, dataURL, width: 20, height: 15 }))) as AddImageOp[]
  assert.equal(svgOp.source?.mimeType, 'image/svg+xml')
  assert.equal(svgOp.source?.dataURL, svg)
  assert.equal(svgOp.source?.math, 'x=1')
  assert.equal(pngOp.source?.mimeType, 'image/png')
  assert.equal(pngOp.source?.dataURL, png)
})
