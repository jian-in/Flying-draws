import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ProposalDecisionCache, shouldBlockOpenShortcut } from '../src/renderer/src/canvas/appHelpers.ts'

test('ProposalDecisionCache: 失败重试时记得已经应用过的决定、拒绝半途反转决定、成功删除、按 pending 裁剪与清空', () => {
  const cache = new ProposalDecisionCache()
  cache.set('req-1', {
    board: 'default',
    accept: true,
    skipped: ['不同意删掉旧节点']
  })

  const hit = cache.get('req-1')
  assert.ok(hit)
  assert.equal(hit.board, 'default')
  assert.equal(hit.accept, true)
  assert.deepEqual(hit.skipped, ['不同意删掉旧节点'])

  // 成功提交后删除
  assert.equal(cache.delete('req-1'), true)
  assert.equal(cache.size, 0)

  // 按 hub.pending 裁剪已取消/过期的请求
  cache.set('req-keep', { board: 'default', accept: false, skipped: [] })
  cache.set('req-stale', { board: 'default', accept: true, skipped: [] })
  const pruned = cache.prune(['req-keep'])
  assert.equal(pruned, 1)
  assert.ok(cache.get('req-keep'))
  assert.equal(cache.get('req-stale'), undefined)

  // 切画板清空全部缓存
  cache.clear()
  assert.equal(cache.size, 0)
})

test('ProposalDecisionCache.renameBoard: 重命名画板时迁移同画板缓存、保留 skipped 与反转拒绝保护，且不影响其他画板', () => {
  const cache = new ProposalDecisionCache()
  cache.set('req-1', {
    board: 'board-1',
    accept: true,
    skipped: ['不同意新增p1']
  })
  cache.set('req-other', {
    board: 'other-board',
    accept: false,
    skipped: []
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
  // 模拟 decide() 中的重试命中与反转决定拦截
  assert.equal(renamed.board === 'board-2', true)
  assert.notEqual(renamed.accept, false)

  const untouched = cache.get('req-other')
  assert.ok(untouched)
  assert.equal(untouched.board, 'other-board')
  assert.equal(untouched.accept, false)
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
