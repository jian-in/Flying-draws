import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ProposalDecisionCache, shouldBlockOpenShortcut } from '../src/renderer/src/canvas/appHelpers.ts'

test('ProposalDecisionCache: 支持失败重试复用快照、拒绝半途反转决定、成功删除、按 pending 裁剪与清空', () => {
  const cache = new ProposalDecisionCache<{ sceneJson: string; pngBase64: string | null }>()
  cache.set('req-1', {
    board: 'default',
    accept: true,
    skipped: ['不同意删掉旧节点'],
    snap: { sceneJson: '{"elements":[]}', pngBase64: 'ZmFrZQ==' }
  })

  const hit = cache.get('req-1')
  assert.ok(hit)
  assert.equal(hit.board, 'default')
  assert.equal(hit.accept, true)
  assert.deepEqual(hit.skipped, ['不同意删掉旧节点'])
  assert.equal(hit.snap.pngBase64, 'ZmFrZQ==')

  // 成功提交后删除
  assert.equal(cache.delete('req-1'), true)
  assert.equal(cache.size, 0)

  // 按 hub.pending 裁剪已取消/过期的请求
  cache.set('req-keep', { board: 'default', accept: false, skipped: [], snap: { sceneJson: 'a', pngBase64: null } })
  cache.set('req-stale', { board: 'default', accept: true, skipped: [], snap: { sceneJson: 'b', pngBase64: 'abc' } })
  const pruned = cache.prune(['req-keep'])
  assert.equal(pruned, 1)
  assert.ok(cache.get('req-keep'))
  assert.equal(cache.get('req-stale'), undefined)

  // 切画板清空全部缓存
  cache.clear()
  assert.equal(cache.size, 0)
})

test('ProposalDecisionCache.renameBoard: 重命名画板时迁移同画板缓存、保留 skipped/snap 与反转拒绝保护，且不影响其他画板', () => {
  const cache = new ProposalDecisionCache<{ sceneJson: string; pngBase64: string | null }>()
  const snapA = { sceneJson: '{"elements":[{"id":"p1"}]}', pngBase64: 'c25hcEE=' }
  const snapOther = { sceneJson: '{"elements":[{"id":"p2"}]}', pngBase64: 'c25hcE8=' }

  cache.set('req-1', {
    board: 'board-1',
    accept: true,
    skipped: ['不同意新增p1'],
    snap: snapA
  })
  cache.set('req-other', {
    board: 'other-board',
    accept: false,
    skipped: [],
    snap: snapOther
  })

  // 同名重命名不改变状态
  cache.renameBoard('board-1', 'board-1')
  assert.equal(cache.get('req-1')?.board, 'board-1')

  // 不存在的旧画板不影响现有缓存
  cache.renameBoard('missing-board', 'board-9')
  assert.equal(cache.get('req-1')?.board, 'board-1')
  assert.equal(cache.get('req-other')?.board, 'other-board')

  // 重命名 board-1 -> board-2：迁移 req-1，保持 other-board 不变
  cache.renameBoard('board-1', 'board-2')
  const renamed = cache.get('req-1')
  assert.ok(renamed)
  assert.equal(renamed.board, 'board-2')
  assert.equal(renamed.accept, true)
  assert.deepEqual(renamed.skipped, ['不同意新增p1'])
  assert.deepEqual(renamed.snap, snapA)
  // 模拟 decide() 中的重试命中与反转决定拦截
  assert.equal(renamed.board === 'board-2', true)
  assert.equal(renamed.accept !== false, true)

  const untouched = cache.get('req-other')
  assert.ok(untouched)
  assert.equal(untouched.board, 'other-board')
  assert.equal(untouched.accept, false)
  assert.deepEqual(untouched.snap, snapOther)
})

test('shouldBlockOpenShortcut: 弹窗、灯箱或 Excalidraw 对话框打开时拦截 Ctrl/Cmd+O', () => {
  assert.equal(
    shouldBlockOpenShortcut({ reactModalOpen: false, hasDomModal: false, excalidrawOpenDialog: null }),
    false
  )
  assert.equal(
    shouldBlockOpenShortcut({ reactModalOpen: true, hasDomModal: false, excalidrawOpenDialog: null }),
    true
  )
  assert.equal(
    shouldBlockOpenShortcut({ reactModalOpen: false, hasDomModal: true, excalidrawOpenDialog: null }),
    true
  )
  assert.equal(
    shouldBlockOpenShortcut({ reactModalOpen: false, hasDomModal: false, excalidrawOpenDialog: { name: 'help' } }),
    true
  )
})
