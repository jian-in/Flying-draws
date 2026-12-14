import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { atomicWriteParts } from '../src/main/atomicWrite.ts'
import { BoardFiles } from '../src/main/boardFiles.ts'

const image = (fileId: string, extra: object = {}) => ({ type: 'image', fileId, ...extra })
const png = (id: string) => ({ id, mimeType: 'image/png', dataURL: `data:image/png;base64,${id}"中文\\`, created: 1 })

test('只认画面上用到的图片，手上没有的单独列出来', () => {
  const files = new BoardFiles({ a: png('a'), b: png('b') })
  const elements = [image('a'), image('a'), image('b', { isDeleted: true }), image('lost'), { type: 'text' }, { type: 'image', fileId: null }]
  assert.deepEqual(files.used(elements), { ids: ['a'], missing: ['lost'] })
  files.add({ lost: png('lost') })
  assert.deepEqual(files.used(elements), { ids: ['a', 'lost'], missing: [] })
})

test('同一个 id 再交一次不覆盖：页面换过包装的公式图还按文件里原来的存', () => {
  const files = new BoardFiles({ a: png('a') })
  files.add({ a: { mimeType: 'image/svg+xml', dataURL: 'data:image/svg+xml,x' } })
  assert.deepEqual(files.pick(['a']), { a: png('a') })
})

test('分段拼出来的文件和整份 JSON 一样，没有图片和图片很多时也是', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fd-board-files-'))
  try {
    const all = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f"${i}`, png(`图${i}`)]))
    const scene = { type: 'excalidraw', elements: [{ id: '元素' }], appState: {} }
    const meta = { version: 3, title: '带"引号"的标题', exactBackground: true }
    for (const ids of [[], ['f"3'], Object.keys(all)]) {
      const files = new BoardFiles(all)
      if (ids.length > 1) await files.prepare()
      const path = join(dir, 'board.excalidraw')
      await atomicWriteParts(path, files.compose(JSON.stringify(scene), ids, meta))
      const whole = { ...scene, files: Object.fromEntries(ids.map((id) => [id, all[id]])), flyingdraws: meta }
      assert.equal(readFileSync(path, 'utf8'), JSON.stringify(whole))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
