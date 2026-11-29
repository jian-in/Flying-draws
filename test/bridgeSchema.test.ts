import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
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
  tempRoot = mkdtempSync(join(tmpdir(), 'flyingdraws-bridge-schema-'))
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
      FLYINGDRAWS_HOME: homeDir,
      NODE_PATH: join(ROOT, 'node_modules')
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
})
