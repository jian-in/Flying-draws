import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { PAPER_COLOR } from '../src/shared/paper.ts'
import {
  boardFilePath,
  caseOnlyRenameFile,
  emptyBoardScene,
  isValidBoardId,
  matchExistingBoardId,
  normalizeBoardId,
  normalizeBoardTitle,
  parseBoardMeta,
  pickFallbackBoard,
  resolveBoardRenameTitle,
  resolveRouteRenameTitle,
  retryOnBusy,
  sameBoardOnDisk,
  suggestBoardId,
  switchBoardWithRollback,
  updateBoardSceneTitle,
  validateBoardId
} from '../src/main/boards.ts'

test('validateBoardId 接受正常中英文编号，拒绝空串、空白与路径穿越', () => {
  assert.equal(validateBoardId('default'), 'default')
  assert.equal(validateBoardId('login-flow_2'), 'login-flow_2')
  assert.equal(validateBoardId('登录流程'), '登录流程')

  for (const bad of ['', '   ', '.', '..', '.hidden', 'a.', '../x', 'a/b', 'a\\b', 'a:b', 'a b', 'x'.repeat(65)]) {
    assert.equal(isValidBoardId(bad), false, `should reject ${JSON.stringify(bad)}`)
    assert.throws(() => validateBoardId(bad))
  }
})

test('normalizeBoardId 把中间空白折叠成连字符', () => {
  assert.equal(normalizeBoardId('  login   flow  '), 'login-flow')
  assert.equal(normalizeBoardId('登录 流程'), '登录-流程')
  assert.throws(() => normalizeBoardId('   '))
  assert.throws(() => normalizeBoardId('../escape'))
})

test('boardFilePath 始终落在 boardsDir 内部', () => {
  const dir = resolve('tmp-boards')
  assert.equal(boardFilePath(dir, 'default'), join(dir, 'default.excalidraw'))
  assert.throws(() => boardFilePath(dir, '../secret'))
})

test('emptyBoardScene 生成标准 Excalidraw 场景并保留可选标题', () => {
  const plain = emptyBoardScene()
  assert.equal(plain.type, 'excalidraw')
  assert.deepEqual(plain.elements, [])
  // 新建画板直接写纸色，并标上 exactBackground：背景色按原样恢复
  assert.deepEqual(plain.appState, { viewBackgroundColor: PAPER_COLOR })
  assert.deepEqual(plain.flyingdraws, { version: 1, exactBackground: true })

  const titled = emptyBoardScene({ title: '  登录流程  ' })
  assert.deepEqual(titled.flyingdraws, { version: 1, title: '登录流程', exactBackground: true })
})

test('parseBoardMeta 统计未删除元素、版本号和标题', () => {
  const json = JSON.stringify({
    elements: [{ id: '1', isDeleted: false }, { id: '2', isDeleted: true }, { id: '3' }],
    flyingdraws: { version: 7, title: '主流程' }
  })
  assert.deepEqual(parseBoardMeta('flow', json, '2026-11-15T12:00:00.000Z'), {
    board: 'flow',
    title: '主流程',
    mode: 'study',
    version: 7,
    elements: 2,
    updatedAt: '2026-11-15T12:00:00.000Z'
  })

  // 损坏 JSON 降级返回默认值，不抛异常
  assert.deepEqual(parseBoardMeta('broken', '{bad', '2026-11-15T12:00:00.000Z'), {
    board: 'broken',
    title: null,
    mode: 'study',
    version: 1,
    elements: 0,
    updatedAt: '2026-11-15T12:00:00.000Z'
  })
})

test('suggestBoardId 按序跳过已有编号', () => {
  assert.equal(suggestBoardId(['default']), 'board-1')
  assert.equal(suggestBoardId(['default', 'board-1', 'board-2']), 'board-3')
})

test('normalizeBoardTitle 裁剪空白并过滤空标题', () => {
  assert.equal(normalizeBoardTitle('  登录流程  '), '登录流程')
  assert.equal(normalizeBoardTitle('   '), null)
  assert.equal(normalizeBoardTitle(null), null)
  assert.equal(normalizeBoardTitle(123), null)
})

test('updateBoardSceneTitle 更新并可清空画板标题且保留版本号与元素', () => {
  const initial = JSON.stringify({
    type: 'excalidraw',
    elements: [{ id: 'e1' }],
    flyingdraws: { version: 5, title: '旧标题', custom: 'keep' }
  })
  const renamed = JSON.parse(updateBoardSceneTitle(initial, '  新标题  ')) as {
    elements: unknown[]
    flyingdraws: Record<string, unknown>
  }
  assert.equal(renamed.elements.length, 1)
  assert.deepEqual(renamed.flyingdraws, { version: 5, custom: 'keep', title: '新标题' })

  const cleared = JSON.parse(updateBoardSceneTitle(JSON.stringify(renamed), null)) as {
    flyingdraws: Record<string, unknown>
  }
  assert.deepEqual(cleared.flyingdraws, { version: 5, custom: 'keep' })
})

test('pickFallbackBoard 优先回退到 default，否则选第一块剩余画板', () => {
  assert.equal(pickFallbackBoard([{ board: 'a' }, { board: 'default' }]), 'default')
  assert.equal(pickFallbackBoard([{ board: 'a' }, { board: 'b' }]), 'a')
  assert.equal(pickFallbackBoard([]), null)
})

test('拒绝 Windows 保留设备名（含带后缀的变体），并在大小写不敏感磁盘上对齐已有画板名', () => {
  for (const reserved of ['con', 'CON', 'prn', 'aux', 'nul', 'com1', 'LPT9', 'nul.test', 'con.v1', 'COM1.txt', 'lpt9.backup', 'PRN.a.b']) {
    assert.equal(isValidBoardId(reserved), false, `should reject ${reserved}`)
    assert.throws(() => validateBoardId(reserved))
  }
  for (const allowed of ['config', 'console.v1', 'null', 'com10']) {
    assert.equal(isValidBoardId(allowed), true, `should allow ${allowed}`)
  }
  if (process.platform === 'win32' || process.platform === 'darwin') {
    assert.equal(sameBoardOnDisk('Default', 'default'), true)
    assert.equal(matchExistingBoardId('Default', ['default', 'login']), 'default')
  }
})

test('resolveRouteRenameTitle 与 resolveBoardRenameTitle 在省略 title 时保留已有标题，仅在显式传 null/空串时清空', () => {
  assert.equal(resolveRouteRenameTitle('new-id', undefined), undefined)
  assert.equal(resolveRouteRenameTitle('  My Board  ', undefined), 'My Board')
  assert.equal(resolveRouteRenameTitle('new-id', null), null)
  assert.equal(resolveRouteRenameTitle('new-id', ''), '')
  assert.equal(resolveRouteRenameTitle('new-id', '  新标题  '), '  新标题  ')

  const withTitle = JSON.stringify({ flyingdraws: { version: 2, title: '原标题' } })
  assert.equal(resolveBoardRenameTitle(withTitle, undefined), '原标题')
  assert.equal(resolveBoardRenameTitle(withTitle, null), null)
  assert.equal(resolveBoardRenameTitle(withTitle, '   '), null)
  assert.equal(resolveBoardRenameTitle(withTitle, '  新标题  '), '新标题')
  assert.equal(resolveBoardRenameTitle('{broken', undefined), null)
})

test('switchBoardWithRollback 在 loadTarget 或 syncRenderer 失败时回滚状态与目标文件', async () => {
  const events: string[] = []
  await assert.rejects(
    () =>
      switchBoardWithRollback({
        loadTarget: async () => {
          events.push('loadTarget')
          throw new Error('corrupt json')
        },
        commitState: () => events.push('commitState'),
        syncRenderer: async () => {
          events.push('syncRenderer')
        },
        rollbackState: () => events.push('rollbackState'),
        rollbackTarget: async () => {
          events.push('rollbackTarget')
        },
        refreshUi: () => events.push('refreshUi')
      }),
    /corrupt json/
  )
  assert.deepEqual(events, ['loadTarget', 'rollbackTarget'])

  const events2: string[] = []
  await assert.rejects(
    () =>
      switchBoardWithRollback({
        loadTarget: async () => {
          events2.push('loadTarget')
          return { board: 'b2' }
        },
        commitState: () => events2.push('commitState'),
        syncRenderer: async () => {
          events2.push('syncRenderer')
          throw new Error('rpc loadScene timeout')
        },
        rollbackState: () => events2.push('rollbackState'),
        rollbackTarget: async () => {
          events2.push('rollbackTarget')
        },
        refreshUi: () => events2.push('refreshUi')
      }),
    /rpc loadScene timeout/
  )
  assert.deepEqual(events2, ['loadTarget', 'commitState', 'syncRenderer', 'rollbackState', 'rollbackTarget', 'refreshUi'])

  const ok = await switchBoardWithRollback({
    loadTarget: async () => ({ board: 'b3' }),
    commitState: () => {},
    syncRenderer: async () => {},
    rollbackState: () => {
      throw new Error('should not rollback')
    },
    rollbackTarget: async () => {
      throw new Error('should not rollback')
    },
    refreshUi: () => {
      throw new Error('should not refreshUi')
    }
  })
  assert.deepEqual(ok, { board: 'b3' })
})

test('caseOnlyRenameFile 与 retryOnBusy：重试瞬态锁错误、失败回滚并保留备份', async () => {
  const noSleep = async () => {}

  // 1. 非瞬态错误不重试
  let nonBusyTries = 0
  await assert.rejects(
    () =>
      retryOnBusy(
        async () => {
          nonBusyTries += 1
          throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        },
        6,
        0,
        noSleep
      ),
    /missing/
  )
  assert.equal(nonBusyTries, 1)

  // 2. rename 遇到 EPERM/EBUSY 后重试成功
  const files = new Map<string, string>([['foo.excalidraw', '{"v":1}']])
  let renameAttempts = 0
  await caseOnlyRenameFile(
    'foo.excalidraw',
    'Foo.excalidraw',
    async (tmp) => {
      files.set(tmp, '{"v":2}')
    },
    {
      unlink: async (p) => {
        files.delete(p)
      },
      rename: async (from, to) => {
        renameAttempts += 1
        if (renameAttempts < 3) throw Object.assign(new Error('locked'), { code: renameAttempts === 1 ? 'EPERM' : 'EBUSY' })
        const data = files.get(from)
        if (!data) throw new Error('missing tmp')
        files.delete(from)
        files.set(to, data)
      },
      sleep: noSleep
    }
  )
  assert.equal(renameAttempts, 3)
  assert.equal(files.get('Foo.excalidraw'), '{"v":2}')
  assert.equal(files.has('foo.excalidraw'), false)

  // 3. unlink 失败时清理 caseTmp 并保留原文件
  const files2 = new Map<string, string>([['foo.excalidraw', '{"v":1}']])
  await assert.rejects(
    () =>
      caseOnlyRenameFile(
        'foo.excalidraw',
        'Foo.excalidraw',
        async (tmp) => {
          files2.set(tmp, '{"v":2}')
        },
        {
          unlink: async (p) => {
            if (p === 'foo.excalidraw') throw Object.assign(new Error('busy'), { code: 'EACCES' })
            files2.delete(p)
          },
          rename: async () => {},
          sleep: noSleep
        }
      ),
    /busy/
  )
  assert.deepEqual([...files2.keys()], ['foo.excalidraw'])

  // 4. unlink 成功后 rename 耗尽重试，回滚 caseTmp -> fromPath 保住画板文件
  const files3 = new Map<string, string>([['foo.excalidraw', '{"v":1}']])
  await assert.rejects(
    () =>
      caseOnlyRenameFile(
        'foo.excalidraw',
        'Foo.excalidraw',
        async (tmp) => {
          files3.set(tmp, '{"v":2}')
        },
        {
          unlink: async (p) => {
            files3.delete(p)
          },
          rename: async (from, to) => {
            if (to === 'Foo.excalidraw') throw Object.assign(new Error('av lock'), { code: 'EBUSY' })
            const data = files3.get(from)
            if (!data) throw new Error('missing')
            files3.delete(from)
            files3.set(to, data)
          },
          sleep: noSleep
        }
      ),
    /av lock/
  )
  assert.deepEqual([...files3.entries()], [['foo.excalidraw', '{"v":2}']])

  // 5. 若回滚也失败，保留 caseTmp 并在报错中提示路径
  const files4 = new Map<string, string>([['foo.excalidraw', '{"v":1}']])
  await assert.rejects(
    () =>
      caseOnlyRenameFile(
        'foo.excalidraw',
        'Foo.excalidraw',
        async (tmp) => {
          files4.set(tmp, '{"v":2}')
        },
        {
          unlink: async (p) => {
            files4.delete(p)
          },
          rename: async () => {
            throw Object.assign(new Error('disk error'), { code: 'EPERM' })
          },
          sleep: noSleep
        }
      ),
    /临时备份保留在：Foo\.excalidraw\.case\.\d+\.tmp/
  )
  assert.equal(files4.size, 1)
  assert.match([...files4.keys()][0], /^Foo\.excalidraw\.case\.\d+\.tmp$/)
})
