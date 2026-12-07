import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { canvasPrompt } from '../src/main/agentPrompt.ts'
import { describeSceneData } from '../src/main/opsRebase.ts'
import type { SceneElement } from '../src/main/semantic.ts'

const exampleJson = readFileSync(new URL('./fixtures/problem-frames.excalidraw', import.meta.url), 'utf8')
const example = JSON.parse(exampleJson) as { elements: SceneElement[] }

const baseOptions = { format: 'graph', image: 'auto' } as const
const describe = (opts: Partial<Parameters<typeof describeSceneData>[2]> = {}, scene: { elements: SceneElement[] } = example) =>
  describeSceneData(scene, 4, { ...baseOptions, ...opts }, 'png', 'math').result

test('图结构和摘要共用去除推导排版外壳后的公式及依据', () => {
  const raw = String.raw`\phantom{\frac{a}{b}}=\frac{1}{2}\qquad\textcolor{#868e96}{\small\text{（代入 $x=0$）}}`
  const formula = {
    ...example.elements[0],
    frameId: undefined,
    customData: { flyingdraws: { math: raw } }
  }
  const scene = { elements: [formula] }
  const result = describe({}, scene)
  const img = result.graph?.images[0]
  assert.equal(img?.latex, '=\\frac{1}{2}')
  assert.equal(img?.why, '代入 $x=0$')
  assert.match(result.summary, /公式 \$=\\frac\{1\}\{2\}\$，依据「代入 \$x=0\$」/)
  assert.doesNotMatch(JSON.stringify(result), /phantom|textcolor|868e96/)
  assert.equal(formula.customData.flyingdraws.math, raw)

  const hidden = describe({ acpPreset: 'antigravity' }, scene)
  assert.equal(hidden.graph?.images.length, 0)
  assert.doesNotMatch(hidden.summary, /代入|frac/)
})

test('Antigravity 默认只读目录，指定 frame 或 full 保留全部请求的 LaTeX', () => {
  const compact = describe({ acpPreset: 'antigravity' })
  assert.match(compact.summary, /已折叠 30 条公式/)
  assert.match(compact.summary, /F1「例 12 ✓」.*6 条公式/)
  assert.equal(compact.graph?.images.length, 0)
  assert.equal(compact.image_png_base64, null)
  assert.doesNotMatch(compact.summary, /公式 \$/)
  const frame = describe({ acpPreset: 'antigravity', frame: 'F1' })
  assert.deepEqual(frame.graph?.images.map(({ id }) => id), ['I1', 'I2', 'I3', 'I4', 'I5', 'I6'])
  assert.match(frame.summary, /可能限流/)
  const full = describe({ acpPreset: 'antigravity', detail: 'full' })
  assert.equal(full.graph?.images.length, 30)
  assert.match(full.summary, /本次按要求展开了 30 条公式/)
  for (const acpPreset of ['claude', 'codex', 'opencode', 'custom', undefined] as const) {
    assert.equal(describe({ acpPreset }).graph?.images.length, 9)
  }
})

test('Antigravity 面板只展开选中的公式，最多三条且合计至多 900 个字符', () => {
  const capture = { sceneJson: exampleJson, selectedIds: ['math-1', 'math-8', 'math-19', 'math-27'], pngBase64: null }
  const prompt = canvasPrompt('讲解', 'math', capture, undefined, { engine: 'acp', acpPreset: 'antigravity', seat: '改过名字的席位' })
  assert.deepEqual([...prompt.matchAll(/^  (I\d+) .*公式 \$/gm)].map((match) => match[1]), ['I1', 'I8', 'I19'])
  assert.match(prompt, /已折叠 27 条公式/)
  assert.doesNotMatch(canvasPrompt('讲解', 'math', { ...capture, selectedIds: [] }, undefined,
    { engine: 'acp', acpPreset: 'antigravity' }), /公式 \$/)
  const other = canvasPrompt('讲解', 'math', capture, undefined, { engine: 'acp', acpPreset: 'codex', seat: 'Antigravity' })
  assert.equal([...other.matchAll(/公式 \$/g)].length, 30)

  const scene = {
    elements: example.elements.slice(0, 3).map((image, i) => ({
      ...image, frameId: undefined, customData: { flyingdraws: { math: 'x'.repeat([840, 70, 50][i]) } }
    }))
  }
  const budgeted = describe({ acpPreset: 'antigravity', selectedIds: ['math-1', 'math-2', 'math-3'] }, scene)
  assert.deepEqual(budgeted.graph?.images.map(({ id, latex }) => [id, latex?.length]), [['I1', 840], ['I3', 50]])
})
