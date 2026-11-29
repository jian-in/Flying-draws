import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { rename as fsRename, writeFile as fsWriteFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { emptyBoardScene } from '../src/main/boards.ts'
import { PendingStore } from '../src/main/pending.ts'
import { RequestHub, type DrawRequest, type Handoff, type Submission } from '../src/main/requests.ts'

function makeEnv(ioOverrides: ConstructorParameters<typeof PendingStore>[0]['io'] = {}) {
  const home = mkdtempSync(join(tmpdir(), 'flyingdraws-pending-'))
  const boardsDir = join(home, 'boards')
  const pendingPath = join(home, 'pending.json')
  mkdirSync(boardsDir, { recursive: true })

  let currentBoardId = 'default'
  const sessions = new Map<string, { hub: RequestHub }>()
  const requestBoard = new Map<string, string>()

  const getHub = (boardId: string): RequestHub => {
    let s = sessions.get(boardId)
    if (!s) {
      const hub = new RequestHub()
      hub.onChange(() => store.persist())
      s = { hub }
      sessions.set(boardId, s)
    }
    return s.hub
  }

  const store = new PendingStore({
    pendingPath,
    boardsDir,
    getCurrentBoardId: () => currentBoardId,
    sessions,
    getHub,
    onRequestRestored: (reqId, boardId) => requestBoard.set(reqId, boardId),
    io: ioOverrides
  })

  return {
    home,
    boardsDir,
    pendingPath,
    sessions,
    requestBoard,
    getHub,
    store,
    setCurrentBoardId: (id: string) => {
      currentBoardId = id
    },
    cleanup: () => rmSync(home, { recursive: true, force: true })
  }
}

function sampleDrawReq(id: string, prompt = '请画图'): DrawRequest {
  return {
    id,
    kind: 'draw',
    proposalId: null,
    baseline: null,
    prompt,
    createdAt: '2026-11-16T10:00:00.000Z',
    status: 'waiting',
    submission: null
  }
}

function sampleProposalReq(id: string, proposalId: string): DrawRequest {
  return {
    id,
    kind: 'proposal',
    proposalId,
    baseline: null,
    prompt: '请确认修改',
    createdAt: '2026-11-16T10:00:00.000Z',
    status: 'waiting',
    submission: null
  }
}

function sampleSubmission(note: string, pngBase64: string | null = null): Submission {
  return {
    requestId: null,
    note,
    sceneJson: '{"elements":[]}',
    pngBase64,
    version: 2,
    at: '2026-11-16T10:01:00.000Z'
  }
}

function sampleHandoff(from: string, to: string | null, pngBase64: string | null = null): Handoff {
  return {
    from,
    to,
    note: '交给你了',
    sceneJson: '{"elements":[]}',
    pngBase64,
    version: 3,
    at: '2026-11-16T10:02:00.000Z'
  }
}

test('restore() 期间不触发中途覆盖写盘，且后续异步 persist()/flush() 保留未访问画板的待处理项', async () => {
  let writeCount = 0
  let renameCount = 0
  const env = makeEnv({
    writeFile: async (path, data, enc) => {
      writeCount += 1
      return fsWriteFile(path, data, enc)
    },
    rename: async (from, to) => {
      renameCount += 1
      return fsRename(from, to)
    }
  })

  try {
    writeFileSync(join(env.boardsDir, 'board-a.excalidraw'), JSON.stringify(emptyBoardScene()), 'utf8')
    writeFileSync(join(env.boardsDir, 'board-b.excalidraw'), JSON.stringify(emptyBoardScene()), 'utf8')
    const initial = {
      version: 2,
      boards: {
        'board-a': [sampleDrawReq('req_a1', '画板 A 请求')],
        'board-b': [sampleDrawReq('req_b1', '画板 B 请求')]
      },
      inbox: {
        'board-b': [sampleSubmission('B 的收件箱')]
      },
      handoffs: {
        'board-b': [sampleHandoff('前端', '后端')]
      }
    }
    writeFileSync(env.pendingPath, JSON.stringify(initial), 'utf8')

    env.store.restore()

    // restore() 过程不得因 hub.restore() 触发的 emit() 而中途写盘
    assert.equal(writeCount, 0)
    assert.equal(renameCount, 0)
    assert.equal(env.sessions.has('board-a'), true)
    assert.equal(env.sessions.has('board-b'), true)
    assert.equal(env.requestBoard.get('req_a1'), 'board-a')
    assert.equal(env.requestBoard.get('req_b1'), 'board-b')

    // 只操作 board-a（从未访问 board-b），异步 flush() 完成后 board-b 的数据仍完整保留
    const reqA2 = env.getHub('board-a').create('画板 A 新请求')
    await env.store.flush()
    assert.equal(writeCount, 1)
    assert.equal(renameCount, 1)

    const saved = JSON.parse(readFileSync(env.pendingPath, 'utf8')) as {
      boards: Record<string, DrawRequest[]>
      inbox?: Record<string, Submission[]>
      handoffs?: Record<string, Handoff[]>
    }
    assert.deepEqual(saved.boards['board-a'].map((r) => r.id), ['req_a1', reqA2.id])
    assert.deepEqual(saved.boards['board-b'].map((r) => r.id), ['req_b1'])
    assert.equal(saved.inbox?.['board-b']?.[0]?.note, 'B 的收件箱')
    assert.equal(saved.handoffs?.['board-b']?.[0]?.to, '后端')
  } finally {
    env.cleanup()
  }
})

test('persist() 写盘失败时不更新 lastPendingKey，相同状态重试时能重新落盘（含仅传 sync mock 的回退）', async () => {
  let failRename = true
  const env = makeEnv({
    renameSync: (from, to) => {
      if (failRename) throw new Error('simulated EACCES')
      return renameSync(from, to)
    }
  })

  try {
    const req = env.getHub('default').create('测试重试')
    await env.store.flush()
    assert.equal(existsSync(env.pendingPath), false)

    // 恢复写盘能力后以相同状态再次 persist()，必须成功落盘
    failRename = false
    await env.store.persist()

    assert.equal(existsSync(env.pendingPath), true)
    const saved = JSON.parse(readFileSync(env.pendingPath, 'utf8')) as { boards: Record<string, DrawRequest[]> }
    assert.deepEqual(saved.boards['default'].map((r) => r.id), [req.id])
  } finally {
    env.cleanup()
  }
})

test('restore() 遇到损坏或缺少 elements 的画板文件时保留 proposal 请求，正常画板上已删提议仍被清理', () => {
  const env = makeEnv()
  try {
    writeFileSync(join(env.boardsDir, 'corrupt.excalidraw'), '{not valid json', 'utf8')
    writeFileSync(join(env.boardsDir, 'malformed.excalidraw'), JSON.stringify({ version: 2 }), 'utf8')
    writeFileSync(join(env.boardsDir, 'clean.excalidraw'), JSON.stringify(emptyBoardScene()), 'utf8')

    writeFileSync(
      env.pendingPath,
      JSON.stringify({
        version: 2,
        boards: {
          corrupt: [sampleProposalReq('req_corrupt', 'prop_1')],
          malformed: [sampleProposalReq('req_malformed', 'prop_2')],
          clean: [sampleProposalReq('req_stale', 'prop_deleted')]
        }
      }),
      'utf8'
    )

    env.store.restore()

    assert.deepEqual(env.getHub('corrupt').waiting().map((r) => r.id), ['req_corrupt'])
    assert.deepEqual(env.getHub('malformed').waiting().map((r) => r.id), ['req_malformed'])
    assert.equal(env.sessions.has('clean'), false)
  } finally {
    env.cleanup()
  }
})

test('restore() 跳过不存在的非当前画板文件，并支持旧版 v1 requests 格式迁移', () => {
  const env = makeEnv()
  try {
    env.setCurrentBoardId('active-unsaved')
    writeFileSync(
      env.pendingPath,
      JSON.stringify({
        board: 'active-unsaved',
        requests: [sampleDrawReq('req_v1', '旧格式请求')]
      }),
      'utf8'
    )

    env.store.restore()
    assert.deepEqual(env.getHub('active-unsaved').waiting().map((r) => r.id), ['req_v1'])

    // 切换当前画板为 default 后再恢复一个不存在的 ghost 画板，ghost 应被跳过
    const env2 = makeEnv()
    try {
      writeFileSync(
        env2.pendingPath,
        JSON.stringify({
          version: 2,
          boards: {
            ghost: [sampleDrawReq('req_ghost')]
          }
        }),
        'utf8'
      )
      env2.store.restore()
      assert.equal(env2.sessions.has('ghost'), false)
    } finally {
      env2.cleanup()
    }
  } finally {
    env.cleanup()
  }
})

test('同一 tick 的多次变更单飞合并为一次异步落盘，且 flushSync() 的 syncEpoch 阻止旧异步写覆盖新状态', async () => {
  let asyncWrites = 0
  let releasePendingWrite!: () => void
  let pendingWriteEntered!: () => void
  const gate = new Promise<void>((resolve) => {
    releasePendingWrite = resolve
  })
  const entered = new Promise<void>((resolve) => {
    pendingWriteEntered = resolve
  })
  let blockFirstWrite = false

  const env = makeEnv({
    writeFile: async (path, data, enc) => {
      asyncWrites += 1
      if (blockFirstWrite && asyncWrites === 1) {
        pendingWriteEntered()
        await gate
      }
      return fsWriteFile(path, data, enc)
    }
  })

  try {
    // 1. 同一同步 turn 内连续 3 次变更，应合并为 1 次异步写盘
    const hub = env.getHub('default')
    hub.create('r1')
    hub.create('r2')
    const r3 = hub.create('r3')
    await env.store.flush()
    assert.equal(asyncWrites, 1)
    const afterBurst = JSON.parse(readFileSync(env.pendingPath, 'utf8')) as { boards: Record<string, DrawRequest[]> }
    assert.equal(afterBurst.boards.default.length, 3)

    // 2. 异步写盘在途暂停时触发 flushSync()，旧异步写恢复后不得覆盖同步写的新状态
    asyncWrites = 0
    blockFirstWrite = true
    hub.cancel(r3.id)
    const inFlight = env.store.flush()
    await entered

    const r4 = hub.create('sync-latest')
    env.store.flushSync()

    releasePendingWrite()
    await inFlight

    const finalSaved = JSON.parse(readFileSync(env.pendingPath, 'utf8')) as { boards: Record<string, DrawRequest[]> }
    assert.deepEqual(
      finalSaved.boards.default.map((r) => r.id),
      hub.waiting().map((r) => r.id)
    )
    assert.ok(finalSaved.boards.default.some((r) => r.id === r4.id))
  } finally {
    env.cleanup()
  }
})

test('inbox 与 handoffs 的 pngBase64 外置到 pending-blobs/，restore() 无损还原且消费后 GC 清理孤立 blob', async () => {
  const env = makeEnv()
  try {
    writeFileSync(join(env.boardsDir, 'default.excalidraw'), JSON.stringify(emptyBoardScene()), 'utf8')
    const hub = env.getHub('default')
    const png1 = 'BASE64_PNG_ONE_' + 'A'.repeat(200)
    const png2 = 'BASE64_PNG_TWO_' + 'B'.repeat(200)

    hub.submit(sampleSubmission('收件箱带图', png1))
    hub.passBaton(sampleHandoff('架构组', '接口组', png2))
    await env.store.flush()

    const rawJson = readFileSync(env.pendingPath, 'utf8')
    assert.equal(rawJson.includes(png1), false, 'pending.json 不应内联保存 pngBase64')
    assert.equal(rawJson.includes(png2), false, 'pending.json 不应内联保存 handoff pngBase64')

    const blobsDir = join(env.home, 'pending-blobs')
    const blobFiles = readdirSync(blobsDir).filter((f) => f.endsWith('.b64'))
    assert.equal(blobFiles.length, 2)

    // 重建环境恢复：pngBase64 必须无损还原，且不包含内部 pngBlob 属性
    const env2 = makeEnv()
    try {
      const store2 = new PendingStore({
        pendingPath: env.pendingPath,
        boardsDir: env.boardsDir,
        getCurrentBoardId: () => 'default',
        sessions: env2.sessions,
        getHub: env2.getHub
      })
      store2.restore()
      const restoredInbox = env2.getHub('default').queuedInbox()
      const restoredHandoffs = env2.getHub('default').queuedHandoffs()
      assert.equal(restoredInbox.length, 1)
      assert.equal(restoredInbox[0].pngBase64, png1)
      assert.equal('pngBlob' in restoredInbox[0], false)
      assert.equal(restoredHandoffs.length, 1)
      assert.equal(restoredHandoffs[0].pngBase64, png2)
      assert.equal('pngBlob' in restoredHandoffs[0], false)
    } finally {
      env2.cleanup()
    }

    // 消费掉 inbox 与 handoff 后再次 flush：孤立 blob 应被 GC 清理
    hub.takeInbox()
    hub.takeHandoffs('接口组')
    await env.store.flush()
    assert.deepEqual(readdirSync(blobsDir).filter((f) => f.endsWith('.b64')), [])

    // 若 blob 文件丢失，restore() 优雅降级为 pngBase64: null
    hub.submit(sampleSubmission('缺 blob 测试', png1))
    await env.store.flush()
    for (const f of readdirSync(blobsDir)) rmSync(join(blobsDir, f), { force: true })
    const env3 = makeEnv()
    try {
      const store3 = new PendingStore({
        pendingPath: env.pendingPath,
        boardsDir: env.boardsDir,
        getCurrentBoardId: () => 'default',
        sessions: env3.sessions,
        getHub: env3.getHub
      })
      store3.restore()
      assert.equal(env3.getHub('default').queuedInbox()[0].pngBase64, null)
    } finally {
      env3.cleanup()
    }

    // 若 blob 文件被截断为 0 字节，restore() 同样规范化为 pngBase64: null（不返回空串）
    const blobFilesEmpty = readdirSync(blobsDir).filter((f) => f.endsWith('.b64'))
    assert.equal(blobFilesEmpty.length, 0)
    hub.submit(sampleSubmission('零字节 blob 测试', png1))
    await env.store.flush()
    const [emptyBlobName] = readdirSync(blobsDir).filter((f) => f.endsWith('.b64'))
    assert.ok(emptyBlobName)
    writeFileSync(join(blobsDir, emptyBlobName), '', 'utf8')
    const env4 = makeEnv()
    try {
      const store4 = new PendingStore({
        pendingPath: env.pendingPath,
        boardsDir: env.boardsDir,
        getCurrentBoardId: () => 'default',
        sessions: env4.sessions,
        getHub: env4.getHub
      })
      store4.restore()
      assert.equal(env4.getHub('default').queuedInbox().at(-1)?.pngBase64, null)
    } finally {
      env4.cleanup()
    }
  } finally {
    env.cleanup()
  }
})
