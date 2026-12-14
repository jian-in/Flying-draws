import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EXPECTED_TOOLS = [
  'canvas_open',
  'canvas_list',
  'canvas_rename',
  'canvas_delete',
  'canvas_read',
  'canvas_request',
  'canvas_wait',
  'canvas_pass',
  'canvas_propose',
  'canvas_draw'
] as const

function assertCodexCompatibleSchema(node: unknown, path: string): void {
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertCodexCompatibleSchema(item, `${path}[${index}]`))
    return
  }
  if (!node || typeof node !== 'object') return

  const record = node as Record<string, unknown>
  assert.equal(
    Array.isArray(record.items),
    false,
    `${path}.items must be a schema object, not a tuple array (rejected by OpenAI/Codex)`
  )
  assert.equal(
    Object.prototype.hasOwnProperty.call(record, 'additionalItems'),
    false,
    `${path}.additionalItems is unsupported by OpenAI/Codex JSON Schema`
  )
  if (record.type === 'array' && Object.prototype.hasOwnProperty.call(record, 'items')) {
    assert.ok(
      record.items && typeof record.items === 'object' && !Array.isArray(record.items),
      `${path}.items must be a plain schema object when type === "array"`
    )
  }

  for (const [key, value] of Object.entries(record)) {
    assertCodexCompatibleSchema(value, `${path}.${key}`)
  }
}

let tempRoot = ''
let bridgeEntry = ''

before(() => {
  // 编译到仓库里再跑：放在系统临时目录时，Node 会先沿上级目录找到用户主目录里装的别的版本的 zod
  mkdirSync(join(ROOT, 'out'), { recursive: true })
  tempRoot = mkdtempSync(join(ROOT, 'out', 'bridge-schema-'))
  const outDir = join(tempRoot, 'bridge-out')
  const tscBin = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
  execFileSync(process.execPath, [tscBin, '-p', join(ROOT, 'tsconfig.bridge.json'), '--outDir', outDir], {
    cwd: ROOT,
    stdio: 'pipe',
    windowsHide: true
  })
  bridgeEntry = join(outDir, 'index.js')
})

after(() => {
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('MCP bridge exposes all 10 tools with Codex/OpenAI-compatible inputSchemas and enforces 2-number trace points', async (t) => {
  const homeDir = join(tempRoot, 'home')
  mkdirSync(homeDir, { recursive: true })

  const daemonHits: { url: string; body: Record<string, unknown> }[] = []
  const daemonServer = http.createServer((req, res) => {
    if (req.headers['x-flyingdraws-token'] !== 'schema-test-token') {
      res.writeHead(401)
      res.end('{}')
      return
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, pid: process.pid }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
      daemonHits.push({ url: req.url ?? '', body })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/propose') {
        res.end(
          JSON.stringify({
            status: 'proposed',
            request_id: 'req-schema-1',
            version: 2,
            summary: 'ok',
            changed: { proposed: 0 }
          })
        )
        return
      }
      res.end(
        JSON.stringify({
          status: 'drawn',
          version: 3,
          added: { nodes: 0, edges: 0, texts: 0, lines: 1 },
          summary: 'ok'
        })
      )
    })
  })

  await new Promise<void>((resolveListen) => daemonServer.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise<void>((resolveClose) => daemonServer.close(() => resolveClose())))
  const address = daemonServer.address()
  assert.ok(address && typeof address === 'object')
  writeFileSync(
    join(homeDir, 'daemon.json'),
    JSON.stringify({ port: address.port, token: 'schema-test-token' }),
    'utf8'
  )

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bridgeEntry, '--mcp'],
    env: {
      FLYINGDRAWS_HOME: homeDir
    },
    stderr: 'pipe'
  })
  const client = new Client({ name: 'bridge-schema-test', version: '0.1.0' })
  t.after(async () => {
    await client.close().catch(() => undefined)
    await transport.close().catch(() => undefined)
  })

  await client.connect(transport)
  const listed = await client.listTools()
  const toolNames = listed.tools.map((tool) => tool.name).sort()
  assert.deepEqual(toolNames, [...EXPECTED_TOOLS].sort())

  for (const tool of listed.tools) {
    assertCodexCompatibleSchema(tool.inputSchema, `${tool.name}.inputSchema`)
  }

  // 这些说明随每次模型请求一起发出。canvas_propose 只列操作名，不再抄一遍 canvas_draw 的参数；
  // 真要加内容可以调上限，但别让整份参数又出现两次。
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
  const toolOf = (name: string) => listed.tools.find((tool) => tool.name === name)!
  assert.ok(size(toolOf('canvas_propose')) < 4_000, `canvas_propose 的说明有 ${size(toolOf('canvas_propose'))} 字节`)
  assert.ok(size(listed.tools) < 38_000, `全部画布工具的说明有 ${size(listed.tools)} 字节`)
  type OpsSchema = { items: { oneOf: { properties: { op: { const: string } } }[]; properties: { op: { enum: string[] } } } }
  const opsOf = (name: string) => (toolOf(name).inputSchema.properties as Record<string, unknown>).ops as OpsSchema
  assert.deepEqual(
    [...opsOf('canvas_propose').items.properties.op.enum].sort(),
    opsOf('canvas_draw').items.oneOf.map((op) => op.properties.op.const).sort(),
    'canvas_propose 列出的操作必须和 canvas_draw 一致'
  )
  assert.match(toolOf('canvas_propose').description ?? '', /canvas_draw schema/)

  // Verify trace_image line points still enforce exact 2-number [x, y] arrays at runtime.
  const makeTraceArgs = (points: unknown[], withQuestion: boolean) => ({
    ...(withQuestion ? { question: 'confirm trace' } : {}),
    ops: [
      {
        op: 'trace_image',
        image: 'I1',
        space: { w: 100, h: 100 },
        elements: [{ kind: 'line', points }]
      }
    ]
  })

  const validDraw = await client.callTool({
    name: 'canvas_draw',
    arguments: makeTraceArgs(
      [
        [10, 20],
        [30, 40]
      ],
      false
    )
  })
  assert.notEqual(validDraw.isError, true, 'valid 2-number trace points must succeed in canvas_draw')

  const validPropose = await client.callTool({
    name: 'canvas_propose',
    arguments: makeTraceArgs(
      [
        [10, 20],
        [30, 40]
      ],
      true
    )
  })
  assert.notEqual(validPropose.isError, true, 'valid 2-number trace points must succeed in canvas_propose')
  const drawOrProposeHits = () =>
    daemonHits.filter((hit) => hit.url === '/draw' || hit.url === '/propose')

  assert.deepEqual(
    drawOrProposeHits().map((hit) => hit.url),
    ['/draw', '/propose']
  )

  const hitsBeforeInvalid = drawOrProposeHits().length
  for (const toolName of ['canvas_draw', 'canvas_propose'] as const) {
    for (const badPoints of [
      [[1], [3, 4]],
      [[1, 2, 3], [4, 5]]
    ]) {
      let rejected = false
      try {
        const res = await client.callTool({
          name: toolName,
          arguments: makeTraceArgs(badPoints, toolName === 'canvas_propose')
        })
        if (res.isError) rejected = true
      } catch {
        rejected = true
      }
      assert.equal(
        rejected,
        true,
        `${toolName} must reject invalid trace points ${JSON.stringify(badPoints)}`
      )
    }
  }
  assert.equal(
    drawOrProposeHits().length,
    hitsBeforeInvalid,
    'invalid trace points must be rejected before reaching daemon'
  )

  const hitsBeforeInvalidAddText = drawOrProposeHits().length
  for (const toolName of ['canvas_draw', 'canvas_propose'] as const) {
    for (const badAddText of [
      { op: 'add_text', text: '   ' },
      { op: 'add_text', text: 'hi', x: 10 },
      { op: 'add_text', text: 'hi', y: 20 }
    ]) {
      let rejected = false
      try {
        const res = await client.callTool({
          name: toolName,
          arguments: {
            ...(toolName === 'canvas_propose' ? { question: 'confirm add_text' } : {}),
            ops: [badAddText]
          }
        })
        if (res.isError) rejected = true
      } catch {
        rejected = true
      }
      assert.equal(
        rejected,
        true,
        `${toolName} must reject invalid add_text op ${JSON.stringify(badAddText)}`
      )
    }
  }
  assert.equal(
    drawOrProposeHits().length,
    hitsBeforeInvalidAddText,
    'invalid add_text ops must be rejected before reaching daemon'
  )

  const validAddTextDraw = await client.callTool({
    name: 'canvas_draw',
    arguments: { ops: [{ op: 'add_text', text: 'hi', x: 10, y: 20 }] }
  })
  assert.notEqual(validAddTextDraw.isError, true, 'valid paired add_text must succeed in canvas_draw')
  const validAddTextPropose = await client.callTool({
    name: 'canvas_propose',
    arguments: { question: 'confirm add_text', ops: [{ op: 'add_text', text: 'hi', x: 10, y: 20 }] }
  })
  assert.notEqual(validAddTextPropose.isError, true, 'valid paired add_text must succeed in canvas_propose')
  assert.equal(drawOrProposeHits().length, hitsBeforeInvalidAddText + 2)

  // add_image / add_math：来源和落点参数在桥接这边先校验，path 读成 base64 再发给画布
  const hitsBeforeImages = drawOrProposeHits().length
  for (const badImage of [
    { op: 'add_image' },
    { op: 'add_image', svg: '<svg width="1" height="1"/>', data: 'AAAA' },
    { op: 'add_image', svg: '<svg width="1" height="1"/>', near: 'N1', x: 1, y: 2 },
    { op: 'add_math', latex: 'x', x: 10 },
    { op: 'add_math', latex: 'x', side: 'below' },
    { op: 'add_math', latex: '   ' }
  ]) {
    let rejected = false
    try {
      const res = await client.callTool({ name: 'canvas_draw', arguments: { ops: [badImage] } })
      if (res.isError) rejected = true
    } catch {
      rejected = true
    }
    assert.equal(rejected, true, `canvas_draw must reject ${JSON.stringify(badImage)}`)
  }
  // 提议的参数说明是精简的，写错时要说清楚哪一项不对、这个操作有哪些字段
  const vague = await client.callTool({
    name: 'canvas_propose',
    arguments: { question: '这样可以吗？', ops: [{ op: 'add_node', id: 'a' }, { op: 'add_edge', from: 'a' }] }
  })
  assert.equal(vague.isError, true)
  const explained = JSON.stringify(vague.content)
  for (const part of ['ops[1].to', 'add_edge {from*, to*, label}', 'canvas_draw schema']) assert.ok(explained.includes(part), `${part}: ${explained}`)
  assert.ok(!explained.includes('add_node {'), '只解释写错的操作')
  const missing = await client.callTool({ name: 'canvas_draw', arguments: { ops: [{ op: 'add_image', path: join(tempRoot, 'missing.png') }] } })
  assert.equal(missing.isError, true, 'a missing image file is reported, not sent')
  assert.equal(drawOrProposeHits().length, hitsBeforeImages, 'invalid image ops must be rejected before reaching daemon')

  const pngPath = join(tempRoot, 'formula.png')
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
  writeFileSync(pngPath, pngBytes)
  const fromPath = await client.callTool({
    name: 'canvas_draw',
    arguments: { ops: [{ op: 'add_image', id: 'pic', path: pngPath, near: 'N1' }, { op: 'add_math', latex: '\\frac{1}{2}', near: 'pic' }] }
  })
  assert.notEqual(fromPath.isError, true, 'add_image with a readable path and add_math reach the canvas')
  const sentOps = drawOrProposeHits().at(-1)?.body.ops as Record<string, unknown>[]
  assert.equal(sentOps[0].path, undefined, 'the path itself is not sent to the canvas')
  assert.equal(sentOps[0].data, pngBytes.toString('base64'))
  assert.deepEqual(sentOps[1], { op: 'add_math', latex: '\\frac{1}{2}', near: 'pic' })

  // add_derivation：桥接展开成一串 add_math 再发给画布；第二步起缺依据的整批挡住
  const hitsBeforeDerivation = drawOrProposeHits().length
  const noWhy = await client.callTool({
    name: 'canvas_draw',
    arguments: { ops: [{ op: 'add_derivation', steps: [{ latex: 'a=b' }, { latex: '=c' }] }] }
  })
  assert.equal(noWhy.isError, true, 'a later step without "why" is rejected')
  assert.equal(drawOrProposeHits().length, hitsBeforeDerivation, 'a rejected derivation never reaches the daemon')
  for (const tool of ['canvas_draw', 'canvas_propose'] as const) {
    const derived = await client.callTool({
      name: tool,
      arguments: {
        ...(tool === 'canvas_propose' ? { question: '这样推对吗？' } : {}),
        ops: [{ op: 'add_derivation', id: 'd', near: 'N1', side: 'right', steps: [{ latex: 'a=b+b' }, { latex: '=2b', why: '合并同类项' }] }]
      }
    })
    assert.notEqual(derived.isError, true, `${tool} accepts add_derivation`)
    const derivedOps = drawOrProposeHits().at(-1)?.body.ops as Record<string, unknown>[]
    assert.deepEqual(derivedOps.map((op) => [op.op, op.id, op.near, op.side]), [
      ['add_math', 'd_1', 'N1', 'right'],
      ['add_math', 'd_2', 'd_1', 'below']
    ])
    assert.match(String(derivedOps[1].latex), /^\\phantom\{a\}=2b\\qquad\\textcolor\{#868e96\}\{\\small\\text\{（合并同类项）\}\}$/)
  }

  const readScope = { frame: 'F1', region: { x: -12, y: 25, w: 200, h: 60 }, detail: 'full' }
  const scopedRead = await client.callTool({ name: 'canvas_read', arguments: readScope })
  assert.notEqual(scopedRead.isError, true)
  const readBody = daemonHits.filter(({ url }) => url === '/read').at(-1)?.body
  assert.deepEqual({ frame: readBody?.frame, region: readBody?.region, detail: readBody?.detail }, readScope)
  const readCount = daemonHits.filter(({ url }) => url === '/read').length
  const invalidScope = await client.callTool({ name: 'canvas_read', arguments: { region: { x: 0, y: 0, w: 0, h: 60 } } })
  assert.equal(invalidScope.isError, true)
  assert.equal(daemonHits.filter(({ url }) => url === '/read').length, readCount)

  for (const tool of ['canvas_draw', 'canvas_propose'] as const) {
    const ops = [
      { op: 'add_frame', id: 'problem12', title: '例 12', after: 'F1', side: 'below' },
      { op: 'add_math', frame: 'problem12', latex: 'x^2' },
      { op: 'add_image', frame: 'problem12', svg: '<svg width="1" height="1"/>' },
      { op: 'add_node', id: 'condition', frame: 'problem12' },
      { op: 'add_text', frame: 'problem12', text: '目标' },
      { op: 'update_frame', frame: 'F1', title: '例 11 ✓' }
    ]
    const question = tool === 'canvas_propose' ? { question: '这样分题可以吗？' } : {}
    const response = await client.callTool({ name: tool, arguments: { ...question, base_version: 1, ops } })
    assert.notEqual(response.isError, true)
    assert.deepEqual(drawOrProposeHits().at(-1)?.body.ops, ops)
    const framedDerivation = await client.callTool({
      name: tool, arguments: {
        ...question,
        ops: [
          { op: 'add_frame', id: 'card', title: '推导' },
          { op: 'add_derivation', frame: 'card', steps: [{ latex: 'a=b' }, { latex: '=c', why: '代入' }] }
        ]
      }
    })
    assert.notEqual(framedDerivation.isError, true)
    const transmitted = drawOrProposeHits().at(-1)?.body.ops as Record<string, unknown>[]
    assert.deepEqual(transmitted.slice(1).map(({ op, frame }) => [op, frame]), [['add_math', 'card'], ['add_math', 'card']])
  }

  // delete_image 在画图和提议中都接受图片短号和稳定 ID，空 ID 不发给守护进程。
  for (const tool of ['canvas_draw', 'canvas_propose'] as const) {
    const question = tool === 'canvas_propose' ? { question: '删除画错的两步？' } : {}
    const ops = [{ op: 'delete_image', id: 'I2' }, { op: 'delete_image', id: 'sl_image_ref' }]
    const deletion = await client.callTool({ name: tool, arguments: { ...question, base_version: 3, ops } })
    assert.notEqual(deletion.isError, true, `${tool} accepts delete_image`)
    assert.deepEqual(drawOrProposeHits().at(-1)?.body.ops, ops)
    const hitsBefore = drawOrProposeHits().length
    const empty = await client.callTool({ name: tool, arguments: { ...question, base_version: 3, ops: [{ op: 'delete_image', id: ' ' }] } })
    assert.equal(empty.isError, true)
    assert.equal(drawOrProposeHits().length, hitsBefore)
  }
})
