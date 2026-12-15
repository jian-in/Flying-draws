import { execFile } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

// Valid 4x4 solid red PNG (IHDR + IDAT + IEND, verified CRC)
export const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADklEQVR4nGP4z8DAwMDAwAABfQK62l980QAAAABJRU5ErkJggg=='

const MOCK_CLI_PATH = fileURLToPath(import.meta.url)

/**
 * Creates temporary `.cmd` (Windows) or POSIX shell wrappers in `binDir` for all 4 ACP presets
 * (`agy.cmd`, `claude-agent-acp.cmd`, `codex-acp.cmd`, `opencode.cmd`), returning env overrides
 * (`FLYINGDRAWS_ACP_BIN` and prepended `PATH`).
 */
export function createMockAcpShims(binDir) {
  mkdirSync(binDir, { recursive: true })
  const isWin = process.platform === 'win32'
  const specs = [
    { preset: 'antigravity', file: isWin ? 'agy.cmd' : 'agy' },
    { preset: 'claude', file: isWin ? 'claude-agent-acp.cmd' : 'claude-agent-acp' },
    { preset: 'codex', file: isWin ? 'codex-acp.cmd' : 'codex-acp' },
    { preset: 'opencode', file: isWin ? 'opencode.cmd' : 'opencode' }
  ]
  const paths = {}
  for (const s of specs) {
    const p = join(binDir, s.file)
    if (isWin) {
      writeFileSync(p, `@echo off\r\n"${process.execPath}" "${MOCK_CLI_PATH}" --preset ${s.preset} %*\r\n`, 'utf8')
    } else {
      writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${MOCK_CLI_PATH}" --preset ${s.preset} "$@"\n`, 'utf8')
      chmodSync(p, 0o755)
    }
    paths[s.preset] = p
  }
  const delimiter = isWin ? ';' : ':'
  const curPath = process.env.PATH || process.env.Path || ''
  return {
    binDir,
    paths,
    env: {
      FLYINGDRAWS_ACP_BIN: paths.antigravity,
      PATH: `${binDir}${delimiter}${curPath}`
    }
  }
}

function parseArgs(argv) {
  let preset = 'antigravity'
  const passthrough = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--preset' && argv[i + 1]) {
      preset = argv[++i]
    } else {
      passthrough.push(argv[i])
    }
  }
  return { preset, passthrough }
}

function runMockServer() {
  const { preset, passthrough } = parseArgs(process.argv.slice(2))
  const logFile = process.env.MOCK_ACP_LOG_FILE || ''
  const stateFile = process.env.MOCK_ACP_STATE_FILE || ''
  const planVia = process.env.MOCK_ACP_PLAN_VIA || 'config' // 'config' | 'modes'

  const record = (event, data = {}) => {
    if (!logFile) return
    try {
      appendFileSync(logFile, JSON.stringify({ t: Date.now(), preset, event, ...data }) + '\n', 'utf8')
    } catch {}
  }

  const readState = () => {
    if (!stateFile || !existsSync(stateFile)) return {}
    try {
      return JSON.parse(readFileSync(stateFile, 'utf8'))
    } catch {
      return {}
    }
  }

  const writeState = patch => {
    if (!stateFile) return
    const next = { ...readState(), ...patch }
    writeFileSync(stateFile, JSON.stringify(next), 'utf8')
  }

  // Pre-init startup log line (tests AcpClient ignoring non-JSON lines before initialize)
  process.stdout.write(`[mock-acp] starting preset=${preset} args=${JSON.stringify(passthrough)}\n`)

  const send = obj => {
    process.stdout.write(JSON.stringify(obj) + '\n')
  }

  let mode = 'default'
  let thought = 'high'
  let model = `mock-${preset}-1`
  let sessionCwd = ''
  let seatName = ''
  let mcpBridge = null
  let permSeq = 0
  const pendingPerms = new Map()
  let activePrompt = null
  let ignoreCancel = false
  let failNextModeSwitch = false

  const buildConfigOptions = () => {
    const opts = [
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: thought,
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' }
        ]
      }
    ]
    if (planVia !== 'modes') {
      opts.push({
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: mode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' }
        ]
      })
    }
    return opts
  }

  const askPerm = (sid, toolCallId, title, rawInput, options, kind = 'execute') =>
    new Promise(resolvePerm => {
      const rpcId = `perm-${++permSeq}`
      pendingPerms.set(rpcId, resolvePerm)
      send({
        jsonrpc: '2.0',
        id: rpcId,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId, title, kind, rawInput },
          options
        }
      })
    })

  const runMcpDraw = (board, label, ops = [{ op: 'add_node', id: `acp_node_${Date.now()}`, label: label || `ACP(${seatName || preset})` }]) =>
    new Promise((resolveDraw, rejectDraw) => {
      if (!mcpBridge?.command) return rejectDraw(new Error('No flying_draws MCP server provided in session/new'))
      const childEnv = { ...process.env }
      for (const entry of mcpBridge.env || []) {
        childEnv[entry.name] = entry.value
      }
      const payload = JSON.stringify({ board: board || 'default', ops })
      const callArgs = [...(mcpBridge.args || []), 'call', 'canvas_draw', payload]
      execFile(mcpBridge.command, callArgs, { env: childEnv, windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
        if (err) rejectDraw(new Error(`${err.message}\n${stderr}`))
        else resolveDraw(stdout.trim())
      })
    })

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }

    // Response to our session/request_permission
    if (msg.id !== undefined && !msg.method) {
      const waiter = pendingPerms.get(msg.id)
      if (waiter) {
        pendingPerms.delete(msg.id)
        waiter(msg.result)
      }
      return
    }

    if (msg.method === 'initialize') {
      record('initialize', { params: msg.params })
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: `Mock ${preset} ACP`, version: '1.0.0' },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            sessionCapabilities: { resume: {}, load: {}, close: {} }
          }
        }
      })
      return
    }

    if (msg.method === 'session/new' || msg.method === 'session/resume' || msg.method === 'session/load') {
      const st = readState()
      if (msg.method === 'session/resume' && (process.env.MOCK_ACP_RESUME_ERROR === '1' || st.resumeErrorOnce)) {
        if (st.resumeErrorOnce) writeState({ resumeErrorOnce: false })
        record('session_resume_error')
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Mock session/resume failed' } })
        return
      }
      sessionCwd = msg.params?.cwd || ''
      const fdServer = (msg.params?.mcpServers || []).find(s => s.name === 'flying_draws') || msg.params?.mcpServers?.[0]
      if (fdServer) {
        mcpBridge = fdServer
        seatName = fdServer.env?.find(e => e.name === 'FLYINGDRAWS_SEAT')?.value || ''
      }
      const sid = msg.params?.sessionId || `acp-sess-${preset}-${seatName || 'anon'}`
      record(msg.method, { sid, seatName, cwd: sessionCwd })
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: sid,
          models: {
            currentModelId: model,
            availableModels: [
              { modelId: `mock-${preset}-1`, name: `Mock ${preset} V1` },
              { modelId: `mock-${preset}-2`, name: `Mock ${preset} V2` }
            ]
          },
          modes: {
            currentModeId: mode,
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'plan', name: 'Plan' }
            ]
          },
          configOptions: buildConfigOptions(),
          ...(preset === 'antigravity' ? { _meta: { antigravity: { tier: { name: 'Mock AI Pro' } } } } : {})
        }
      })
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 1200, size: 1048576 } }
      })
      return
    }

    if (msg.method === 'session/set_model') {
      model = msg.params?.modelId || model
      record('set_model', { model })
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
      return
    }

    if (msg.method === 'session/set_mode') {
      const targetMode = msg.params?.modeId || mode
      const st = readState()
      if (failNextModeSwitch || st.failModeSwitchOnce) {
        failNextModeSwitch = false
        if (st.failModeSwitchOnce) writeState({ failModeSwitchOnce: false })
        record('set_mode_failed', { targetMode })
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Mock set_mode failed' } })
        return
      }
      mode = targetMode
      record('set_mode', { mode })
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
      return
    }

    if (msg.method === 'session/set_config_option') {
      const { configId, value } = msg.params || {}
      const st = readState()
      if (configId === 'mode' && (failNextModeSwitch || st.failModeSwitchOnce)) {
        failNextModeSwitch = false
        if (st.failModeSwitchOnce) writeState({ failModeSwitchOnce: false })
        record('set_config_mode_failed', { value })
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Mock mode config switch failed' } })
        return
      }
      if (configId === 'thought_level') thought = value
      if (configId === 'mode') mode = value
      if (configId === 'model') model = value
      record('set_config_option', { configId, value })
      send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: buildConfigOptions() } })
      return
    }

    if (msg.method === 'session/close') {
      record('session_close', { sessionId: msg.params?.sessionId })
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
      return
    }

    if (msg.method === 'session/cancel') {
      record('session_cancel', { ignoreCancel })
      if (ignoreCancel) return
      if (activePrompt) {
        const p = activePrompt
        activePrompt = null
        send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'cancelled' } })
      }
      return
    }

    if (msg.method === 'session/prompt') {
      const sid = msg.params?.sessionId
      const blocks = msg.params?.prompt || []
      const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
      const hasImage = blocks.some(b => b.type === 'image')
      record('prompt', { sid, mode, thought, model, hasImage, textSlice: text.slice(0, 8000) })

      if (text.includes('EMIT_NULL_JSON')) {
        process.stdout.write('null\n')
        return
      }
      if (text.includes('UNEXPECTED_EXIT')) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '部分输出内容' } } }
        })
        setTimeout(() => process.exit(1), 80)
        return
      }
      if (text.includes('IGNORE_CANCEL')) {
        ignoreCancel = true
        activePrompt = { id: msg.id, sid }
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '不可取消任务进行中…' } } }
        })
        return
      }
      // 只认第一行：插话的提示里会引用上一轮的要求
      if (text.split('\n')[0].includes('WAIT_CANCEL')) {
        ignoreCancel = false
        activePrompt = { id: msg.id, sid }
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在等待取消信号…' } } }
        })
        return
      }

      ;(async () => {
        const thoughtText = text.includes('STREAM_THINK') ? '正在分析画布结构与工具需求…' : '正在思考处理步骤…'
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: thoughtText } } }
        })

        if (text.includes('NEED_PERM')) {
          const opts = [
            { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
            { optionId: 'allow_always', name: '始终允许', kind: 'allow_always' },
            { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' }
          ]
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { cmd: 'echo hi' } } }
          })
          const res1 = await askPerm(sid, 'tc1', 'run_command', { cmd: 'echo hi' }, opts)
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: res1?.outcome?.optionId?.startsWith('allow') ? 'completed' : 'failed', rawOutput: 'hi-1' } }
          })
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc2', title: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { cmd: 'echo hi' } } }
          })
          const res2 = await askPerm(sid, 'tc2', 'run_command', { cmd: 'echo hi' }, opts)
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc2', status: res2?.outcome?.optionId?.startsWith('allow') ? 'completed' : 'failed', rawOutput: 'hi-2' } }
          })
        }

        if (text.includes('PERM_ALWAYS_ONLY')) {
          const opts = [
            { optionId: 'allow_always', name: '始终允许', kind: 'allow_always' },
            { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' }
          ]
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_always', title: 'write_file', kind: 'edit', status: 'in_progress', rawInput: { path: 'demo.txt' } } }
          })
          const resA = await askPerm(sid, 'tc_always', 'write_file', { path: 'demo.txt' }, opts, 'edit')
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_always', status: resA?.outcome?.optionId?.startsWith('allow') ? 'completed' : 'failed', rawOutput: 'done' } }
          })
        }

        // PAGE_EDIT:旧=>新：改工作目录里的 src/app.css，给「改完自动重拍页面」用
        const swap = /PAGE_EDIT:(\S+?)=>(\S+)/.exec(text)
        if (swap && sessionCwd) {
          const target = join(sessionCwd, 'src', 'app.css')
          writeFileSync(target, readFileSync(target, 'utf8').replace(swap[1], swap[2]), 'utf8')
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_css', title: 'edit_file', kind: 'edit', status: 'completed', rawInput: { path: target } } }
          })
          // 顺带看到的不动手改，照提示钉一条意见在截图上
          const shot = /review_page 钉到这张截图上（image 填 "([^"]+)"）/.exec(text)?.[1]
          if (shot) {
            await runMcpDraw(/画板 ID[：:]\s*([^\s。]+)/.exec(text)?.[1], '', [{ op: 'review_page', image: shot, opinions: [
              { at: '完成', title: '「完成」和「新建任务」一样抢眼', why: '都是实心蓝，分不出主次', fix: '「完成」改成描边' }
            ] }])
          }
        }

        // 「照打勾的改」：照每条意见给的颜色和字号改示例项目（test/fixtures/code-demo）的样式
        if (/^照用户打了勾的 \d+ 条意见改这个页面/.test(text) && sessionCwd) {
          const target = join(sessionCwd, 'src', 'app.css')
          let css = readFileSync(target, 'utf8')
          for (const [, part, color] of text.matchAll(/用户打了勾要改：.*把(底|字)色调到 (#[0-9a-f]{6})/g)) {
            css = part === '底' ? css.replace(/(\.add \{ background: )#\w+/, `$1${color}`).replace(/(\.add \{.*font-size: )13px/, '$114px') : css.replace(/(\.card p \{ margin: 0; color: )#\w+/, `$1${color}`)
          }
          writeFileSync(target, css, 'utf8')
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_picked', title: 'edit_file', kind: 'edit', status: 'completed', rawInput: { path: target } } }
          })
        }

        // 「让代理补几条」：对着列出来的元素交两条意见
        const asked = /review_page 一次交上，image 填 "([^"]+)"/.exec(text)
        if (asked) {
          const done = /^(E\d+) <button\.done>/m.exec(text)?.[1]
          await runMcpDraw(/画板 ID[：:]\s*([^\s。]+)/.exec(text)?.[1], '', [{ op: 'review_page', image: asked[1], opinions: [
            { at: done, title: '三个「完成」比「新建任务」还抢眼', why: '最常点的是新建，一眼先看到的却是三个实心蓝按钮', fix: '「完成」改成描边，只留「新建任务」一个实心' },
            { title: '没有任务时是空白', why: '筛选后一条都没有，看着像坏了', fix: '空的时候写一句「这一类还没有任务」' }
          ] }])
        }

        if (text.includes('WORKSPACE_EDIT') && sessionCwd) {
          const target = join(sessionCwd, 'mock-edited.txt')
          const nextContent = existsSync(target)
            ? readFileSync(target, 'utf8') + 'updated line by mock acp\n'
            : 'line 1 original\nline 2 added by mock acp\n'
          writeFileSync(target, nextContent, 'utf8')
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_edit', title: 'edit_file', kind: 'edit', status: 'in_progress', rawInput: { path: 'mock-edited.txt' } } }
          })
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_edit', status: 'completed', rawOutput: 'edited mock-edited.txt' } }
          })
        }

        if (text.includes('MCP_DRAW')) {
          const boardMatch = text.match(/画板 ID[：:]\s*([^\s。]+)/)
          const boardId = boardMatch ? boardMatch[1] : 'default'
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_mcp', title: 'canvas_draw', kind: 'execute', status: 'in_progress', rawInput: { board: boardId } } }
          })
          try {
            const drawOut = await runMcpDraw(boardId, `ACP-${seatName || preset}`)
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_mcp', status: 'completed', rawOutput: drawOut } }
            })
          } catch (err) {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_mcp', status: 'failed', rawOutput: String(err.message) } }
            })
          }
        }

        if (text.includes('RESULT_IMAGE')) {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_img', title: 'capture_result', kind: 'execute', status: 'in_progress', rawInput: { viewport: '800x600' } } }
          })
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc_img',
                status: 'completed',
                rawOutput: JSON.stringify({ width: 4, height: 4, source_path: 'mock-result.png' }),
                content: [{ type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' }]
              }
            }
          })
        }

        if (text.includes('PLAN_FAIL_EXEC_MODE')) {
          failNextModeSwitch = true
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'plan',
                entries: [
                  { content: '分析当前画布', status: 'completed' },
                  { content: '切换模式并执行修改', status: 'pending' }
                ]
              }
            }
          })
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '计划已拟好（下次切模式将模拟失败）。' } } }
          })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { totalTokens: 150 } } })
          return
        }

        if (text.includes('PLAN_PRESENT')) {
          await askPerm(
            sid,
            'tc_plan_present',
            'ExitPlanMode',
            { plan: '1. 读取画布\n2. 通过 switch_mode 提交计划' },
            [
              { optionId: 'allow_once', name: '批准计划', kind: 'allow_once' },
              { optionId: 'reject_once', name: '继续规划', kind: 'reject_once' }
            ],
            'switch_mode'
          )
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled', usage: { totalTokens: 120 } } })
          return
        }

        if (text.includes('PLAN_FLOW')) {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'plan',
                entries: [
                  { content: '读取当前画布节点', status: 'completed' },
                  { content: '按用户需求补全改动', status: 'pending' }
                ]
              }
            }
          })
        }

        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `ACP回复：preset=${preset},seat=${seatName},mode=${mode},thought=${thought},model=${model},image=${hasImage}` }
            }
          }
        })
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 2400, size: 1048576 } }
        })
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { totalTokens: 320, inputTokens: 40, outputTokens: 20, cachedReadTokens: 195, cachedWriteTokens: 65 } } })
      })().catch(err => {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err?.message || err) } })
      })
    }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === MOCK_CLI_PATH) {
  runMockServer()
}
