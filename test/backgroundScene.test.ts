import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

// 页面代码按打包器的写法省略扩展名，这里补上 .ts 才能直接在 Node 里跑
registerHooks({
  resolve(specifier, context, next) {
    return next(/^\.\.?\/.*\/(?:sanitizeScene|paper)$/.test(specifier) ? `${specifier}.ts` : specifier, context)
  }
})
const { backgroundApi } = await import('../src/renderer/src/canvas/backgroundScene.ts')

type Elements = ReturnType<ReturnType<typeof backgroundApi>['getSceneElements']>
const box = (id: string, extra: object = {}) => ({ id, type: 'rectangle', x: 0, y: 0, width: 10, height: 10, version: 1, isDeleted: false, ...extra })

test('后台画布和载入画板用同一套规则：老画板的纯白换成纸色，标记过的原样保留', () => {
  const open = (flyingdraws?: object) =>
    backgroundApi(JSON.stringify({ elements: [], appState: { viewBackgroundColor: '#ffffff' }, flyingdraws })).getAppState().viewBackgroundColor
  assert.equal(open(), '#fffbe6')
  assert.equal(open({ exactBackground: true }), '#ffffff')
})

test('后台画布剥掉可执行的嵌入内容，改动只留在内存里的这一份', () => {
  const api = backgroundApi(JSON.stringify({
    elements: [box('a', { customData: { generationData: { html: '<script>' }, keep: 1 } }), box('gone', { isDeleted: true })], files: { f1: { id: 'f1' } }
  }))
  assert.deepEqual(api.getSceneElements().map((el) => [el.id, el.customData]), [['a', { keep: 1 }]])
  api.addFiles([{ id: 'f2' }] as unknown as Parameters<typeof api.addFiles>[0])
  assert.deepEqual(Object.keys(api.getFiles()), ['f1', 'f2'])
  api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), box('b')] as unknown as Elements })
  assert.deepEqual(api.getSceneElements().map((el) => el.id), ['a', 'b'])
})
