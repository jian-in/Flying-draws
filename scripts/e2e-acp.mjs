import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  connectCdpPage,
  createIsolatedHome,
  delay,
  launchElectron,
  resolveDebugPort,
  snapshotUserHome,
  verifyUserHomeUntouched
} from './lib/e2e-harness.mjs'
import { createMockAcpShims, SAMPLE_PNG_BASE64 } from './lib/mock-acp-cli.mjs'

export async function runAcpE2e({ home, debugPort, onCheck } = {}) {
  const userHomeBefore = snapshotUserHome()
  const isolated = home
    ? { home, created: false, cleanup: async () => {} }
    : createIsolatedHome({ prefix: 'flyingdraws-e2e-acp' })
  const activeHome = isolated.home
  const port = debugPort ?? await resolveDebugPort()

  const binDir = join(activeHome, '_mock_acp_bin')
  const logFile = join(activeHome, '_mock_acp_log.jsonl')
  const stateFile = join(activeHome, '_mock_acp_state.json')
  mkdirSync(activeHome, { recursive: true })
  writeFileSync(logFile, '', 'utf8')
  writeFileSync(stateFile, '{}', 'utf8')
  const shims = createMockAcpShims(binDir)

  let failures = 0
  const results = []
  const recordCheck = (id, ok, label, detail = '') => {
    results.push({ id, ok, label, detail })
    if (onCheck) onCheck({ id, ok, label, detail })
    else console.log(`${ok ? '✔' : '✖'} [${id}] ${label}${detail ? ` — ${detail}` : ''}`)
    if (!ok) failures += 1
  }

  let electron = null
  let page = null

  const readMockLogs = () =>
    existsSync(logFile)
      ? readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
      : []

  try {
    electron = await launchElectron({
      home: activeHome,
      debugPort: port,
      hidden: true,
      extraEnv: {
        ...shims.env,
        MOCK_ACP_LOG_FILE: logFile,
        MOCK_ACP_STATE_FILE: stateFile
      }
    })
    page = await connectCdpPage(port, {
      timeoutMs: 20000,
      isDead: electron.isDead,
      getDiagnostics: electron.getDiagnostics
    })

    await page.until(() => page.js('Boolean(window.__flyingdrawsApi)'), '画布 API')

    const state = () => page.js('window.flyingdraws.agent.state()')
    const activeRun = async () => {
      const s = await state()
      return s.items.find(i => i.id === s.activeItemId)?.runs.at(-1) ?? null
    }
    const waitFinished = (afterId = null, timeout = 30000) =>
      page.until(async () => {
        const s = await state()
        const run = s.items.find(i => i.id === s.activeItemId)?.runs.at(-1)
        return !s.busy && run && run.id !== afterId && run.status !== 'running' ? run : null
      }, 'ACP 轮次结束', timeout)

    const setPlanFirst = async checked => {
      await page.until(() => page.js('Boolean(document.querySelector(".fd-agent-composer input[type=checkbox]:not(:disabled)"))'), '规划复选框')
      await page.js(`(() => { const e = document.querySelector(".fd-agent-composer input[type=checkbox]"); if (e.checked !== ${checked}) e.click(); })()`)
      await page.until(() => page.js(`document.querySelector(".fd-agent-composer input[type=checkbox]").checked === ${checked}`), '规划复选框同步')
    }

    const sendGoal = async text => {
      await page.until(() => page.js('Boolean(document.querySelector(".fd-agent-composer textarea:not(:disabled)"))'), 'ACP 输入框')
      await page.fillInput('.fd-agent-composer textarea', text)
    }

    // S1: Open panel, switch to ACP tab, auto-detect all 4 presets
    await page.click('内置 Agent')
    await page.until(() => page.js('Boolean(document.querySelector(".fd-engine-switch"))'), '引擎切换标签')
    await page.js(`(() => {
      const tab = [...document.querySelectorAll('.fd-engine-switch [role="tab"]')].find(b => b.textContent.includes('ACP'))
      if (!tab) throw new Error('找不到 ACP 标签')
      tab.click()
    })()`)
    await page.until(async () => {
      const s = await state()
      return s.engine === 'acp' && s.connection === 'ready'
    }, 'ACP 引擎就绪', 25000)

    const s1 = await state()
    const rosterStatus = await page.js(`
      [...document.querySelectorAll('.fd-acp-roster-btn')].map(b => ({
        preset: b.dataset.preset,
        detected: Boolean(b.querySelector('.fd-acp-roster-dot-ok')),
        selected: b.getAttribute('aria-selected') === 'true'
      }))
    `)
    const all4Detected = ['antigravity', 'claude', 'codex', 'opencode'].every(p => rosterStatus.find(r => r.preset === p)?.detected)
    recordCheck('ACP-DETECT', s1.engine === 'acp' && s1.connection === 'ready' && all4Detected && s1.acp?.tier === 'Mock AI Pro',
      'ACP 引擎连接成功并探测全部 4 个预设（含 tier 徽章）')

    // S2: Switch presets across claude -> codex -> opencode -> antigravity
    const presetTargets = [
      { id: 'claude', seat: 'Claude' },
      { id: 'codex', seat: 'Codex' },
      { id: 'opencode', seat: 'OpenCode' },
      { id: 'antigravity', seat: 'Antigravity' }
    ]
    let presetSwitchOk = true
    for (const target of presetTargets) {
      await page.clickSelector(`.fd-acp-roster-btn[data-preset="${target.id}"]`)
      await page.until(async () => {
        const s = await state()
        return s.connection === 'ready' && s.acp?.preset === target.id && s.seat === target.seat
      }, `切换预设 ${target.id}`, 20000)
      const domPreset = await page.js(`document.querySelector('aside.fd-agent')?.dataset.acpPreset`)
      if (domPreset !== target.id) presetSwitchOk = false
    }
    recordCheck('ACP-PRESETS', presetSwitchOk, '4 个 ACP 预设切换正常且席位名与 data-acp-preset 同步')

    // S3: Toggle thought_level pill & select model
    await page.until(() => page.js('Boolean(document.querySelector(".fd-acp-pills button.fd-acp-pill"))'), 'ACP 快捷选项')
    await page.js(`(() => {
      const b = [...document.querySelectorAll('.fd-acp-pills button.fd-acp-pill')].find(x => x.textContent.trim() === '极深')
      if (!b) throw new Error('找不到 极深 思考深度按钮')
      b.click()
    })()`)
    await page.until(() => page.js(`
      [...document.querySelectorAll('.fd-acp-pills button.fd-acp-pill')].find(x => x.textContent.trim() === '极深')?.getAttribute('aria-pressed') === 'true'
    `), '极深 选项激活')
    await page.selectValue('select[aria-label="当前模型"]', JSON.stringify(['acp', 'mock-antigravity-2']))
    await page.until(async () => (await state()).model === 'mock-antigravity-2', '切换 ACP 模型')
    const logsAfterOpt = readMockLogs()
    const pillRpcOk = logsAfterOpt.some(l => l.event === 'set_config_option' && l.configId === 'thought_level' && l.value === 'xhigh')
    const modelRpcOk = logsAfterOpt.some(l => l.event === 'set_model' && l.model === 'mock-antigravity-2')
    recordCheck('ACP-PILLS', pillRpcOk && modelRpcOk, '快捷选项药丸与模型下拉触发真实 ACP RPC')

    // S4: Streaming thought/text + NEED_PERM + 本任务内都允许 + 清空
    await setPlanFirst(false)
    await sendGoal('STREAM_THINK NEED_PERM 验证思考流和审批记忆')
    await page.click('开始执行')
    await page.until(() => page.js('Boolean(document.querySelector(".fd-agent-approval"))'), 'ACP 工具审批卡')
    await page.click('本任务内都允许')
    const runPerm = await waitFinished()
    const allowedText = await page.js(`document.querySelector('.fd-agent-allowed')?.textContent ?? ''`)
    const secondAutoApproved = runPerm.tools.filter(t => t.name === 'run_command').length >= 2 &&
      runPerm.approvals.filter(a => a.autoApproved).length >= 1 &&
      runPerm.approvals.filter(a => !a.autoApproved).length === 1
    const hasThoughtAndReply = Boolean(runPerm.thinking?.includes('正在分析画布结构与工具需求')) && Boolean(runPerm.reply?.includes('thought=xhigh'))
    await page.click('清空')
    await page.until(() => page.js('!document.querySelector(".fd-agent-allowed")'), '清空已记住规则')
    const usageText = await page.js(`document.querySelector('.fd-agent-telemetry')?.textContent ?? ''`)
    recordCheck('ACP-USAGE', usageText.includes('缓存 65%') && runPerm.usage?.cacheHitRate === 0.65,
      `ACP 上报的缓存命中率显示在用量条上（${usageText.replace(/\s+/g, ' ').trim()}）`)
    recordCheck('ACP-STREAM-PERM-RULE', runPerm.status === 'completed' && secondAutoApproved && hasThoughtAndReply && allowedText.includes('1'),
      'ACP 流式思考、单次允许记忆自动放行第二条相同调用及清空规则')

    // S5: allow_always-only permission card
    await sendGoal('PERM_ALWAYS_ONLY 测试仅始终允许选项')
    await page.click('开始执行')
    await page.until(() => page.js('Boolean(document.querySelector(".fd-agent-approval"))'), '始终允许审批卡')
    const permBtns = await page.js(`[...document.querySelectorAll('.fd-agent-approval button')].map(b => b.textContent.trim())`)
    const hasAlwaysOnlyUi = permBtns.some(t => t.startsWith('始终允许')) && !permBtns.some(t => t.startsWith('本次允许'))
    await page.click('始终允许')
    const runAlways = await waitFinished(runPerm.id)
    recordCheck('ACP-PERM-ALWAYS-ONLY', hasAlwaysOnlyUi && runAlways.status === 'completed', '仅含 allow_always 的权限请求渲染「始终允许」警告卡并正常完成')

    // S6: Workspace file edit -> RoundChangesView + FileDiff + ResultImage + Lightbox Escape (E2-10) + Place on Canvas
    await sendGoal('WORKSPACE_EDIT RESULT_IMAGE 修改文件并生成结果图')
    await page.click('开始执行')
    const runEditImg = await waitFinished(runAlways.id)
    await page.until(() => page.js('Boolean(document.querySelector("details.fd-agent-changes"))'), '本轮改动面板')
    await page.js(`document.querySelector("details.fd-agent-changes > summary").click()`)
    await page.until(() => page.js('Boolean(document.querySelector("details.fd-agent-changes details summary"))'), 'FileDiff 条目')
    await page.js(`document.querySelector("details.fd-agent-changes details > summary").click()`)
    await page.until(() => page.js('Boolean(document.querySelector("pre.fd-agent-diff .fd-diff-add"))'), 'FileDiff 展开并显示新增行')

    // Open ResultImage lightbox and test Escape close WITHOUT manually focusing lightbox (tests E2-10)
    await page.until(() => page.js('Boolean(document.querySelector(".fd-agent-result-image img"))'), '结果图片')
    await page.js(`document.querySelector(".fd-agent-result-image img").click()`)
    await page.until(() => page.js('Boolean(document.querySelector(".fd-agent-lightbox"))'), '大图预览打开')
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await delay(250)
    const lightboxClosedOnEsc = await page.js('!document.querySelector(".fd-agent-lightbox")')
    if (!lightboxClosedOnEsc) {
      await page.js('document.querySelector(".fd-agent-lightbox")?.click()')
    }
    await page.click('放到画布')
    await page.until(() => page.js('window.__flyingdrawsApi.getSceneElements().some(e => e.type === "image")'), '结果图片放到画布')
    recordCheck('ACP-DIFF-LIGHTBOX', runEditImg.status === 'completed' && lightboxClosedOnEsc,
      'Workspace 文件差异展示、结果图放画布与大图预览 Escape 关闭（E2-10）',
      lightboxClosedOnEsc ? '' : 'E2-10 未修：点击结果图后按 Escape 未自动关闭大图预览（未自动聚焦）')

    // S7: Plan flow -> Confirm and execute
    await setPlanFirst(true)
    await sendGoal('PLAN_FLOW 先拟计划再执行')
    await page.click('拟定计划')
    const runPlan = await waitFinished(runEditImg.id)
    const hasPlanBox = await page.js('Boolean(document.querySelector(".fd-agent-plan"))')
    await page.click('确认并执行')
    const runExec = await waitFinished(runPlan.id)
    recordCheck('ACP-PLAN-EXECUTE', runPlan.status === 'planned' && hasPlanBox && runExec.status === 'completed' && runExec.reply.includes('mode=default'),
      'ACP 先拟计划 -> 确认并执行，自动切回 default 模式完成执行')

    // S8: switch_mode presented plan (acpPresentedPlan)
    await setPlanFirst(true)
    await sendGoal('PLAN_PRESENT 通过 switch_mode 提交计划')
    await page.click('拟定计划')
    const runPlanPresent = await waitFinished(runExec.id)
    await page.click('确认并执行')
    const runExecPresent = await waitFinished(runPlanPresent.id)
    recordCheck('ACP-PLAN-PRESENT', runPlanPresent.status === 'planned' && runPlanPresent.plan?.includes('通过 switch_mode 提交计划') && runExecPresent.status === 'completed',
      'ACP switch_mode 提交计划自动收下并在确认后执行完成')

    // S9: MCP canvas_draw + Visual ReviewBox reject -> follow-up prompt includes note
    await setPlanFirst(false)
    await page.js(`(() => {
      const api = window.__flyingdrawsApi
      const all = api.getSceneElementsIncludingDeleted()
      const imgId = 'e2e_acp_src_img'
      const fileId = 'e2e_acp_src_file'
      const loopId = 'e2e_acp_src_loop'
      api.addFiles([{ id: fileId, dataURL: 'data:image/png;base64,${SAMPLE_PNG_BASE64}', mimeType: 'image/png', created: Date.now() }])
      const mk = (id, type, x, y, w, h, extra) => ({
        id, type, x, y, width: w, height: h, angle: 0, strokeColor: '#e03131', backgroundColor: 'transparent',
        fillStyle: 'solid', strokeWidth: 3, strokeStyle: 'solid', roughness: 1, opacity: 100, roundness: null,
        seed: 42, version: 1, versionNonce: 42, index: null, isDeleted: false, groupIds: [], frameId: null,
        boundElements: null, updated: Date.now(), link: null, locked: false, ...extra
      })
      const imgEl = mk(imgId, 'image', 80, 80, 120, 120, { strokeColor: 'transparent', strokeWidth: 1, status: 'saved', fileId, scale: [1, 1], crop: null })
      const loopEl = mk(loopId, 'freedraw', 100, 100, 40, 40, { points: [[0,0],[40,0],[40,40],[0,40],[0,0]], pressures: [0.5,0.5,0.5,0.5,0.5], simulatePressure: true, lastCommittedPoint: [0,0] })
      api.updateScene({ elements: [...all, imgEl, loopEl], appState: { selectedElementIds: { [imgId]: true, [loopId]: true } } })
    })()`)
    await sendGoal('MCP_DRAW RESULT_IMAGE 用 MCP 画节点并回传视觉对比图')
    await page.click('开始执行')
    const runVisual = await waitFinished(runExecPresent.id)
    const mcpNodeExists = await page.js(`
      window.__flyingdrawsApi.getSceneElements().some(e => e.type === 'text' && (e.text || '').includes('ACP-Antigravity'))
    `)
    await page.until(() => page.js('Boolean(document.querySelector(".fd-agent-review"))'), '视觉核对卡片')
    await page.click('没改对…')
    await page.fillInput('.fd-agent-review textarea', '颜色太暗需要调亮')
    await page.click('记下，下一轮接着改')
    await page.until(async () => (await activeRun())?.status === 'rejected', '核对记为 rejected')
    await sendGoal('根据核对意见调整')
    await page.click('开始执行')
    const runFollowUp = await waitFinished(runVisual.id)
    const reviewInPrompt = readMockLogs().some(l => l.event === 'prompt' && l.textSlice?.includes('颜色太暗需要调亮'))
    recordCheck('ACP-MCP-REVIEW', mcpNodeExists && runVisual.status === 'needs_review' && runFollowUp.status === 'completed' && reviewInPrompt,
      'ACP 通过 MCP 带席位作画、触发视觉核对驳回并在下一轮传入反馈',
      (mcpNodeExists && runVisual.status === 'needs_review' && runFollowUp.status === 'completed' && reviewInPrompt)
        ? ''
        : `mcpNode=${mcpNodeExists}, visual=${runVisual.status}, followUp=${runFollowUp.status}, reviewInPrompt=${reviewInPrompt}`)

    // S10: Cancel active ACP run
    await sendGoal('WAIT_CANCEL 验证停止中')
    await page.click('开始执行')
    await page.until(async () => (await state()).busy === true, '进入工作状态')
    await page.click('停止')
    const runCancelled = await waitFinished(runFollowUp.id)
    recordCheck('ACP-CANCEL', runCancelled.status === 'cancelled', 'ACP 运行中点击停止 cleanly 转为 cancelled')

    // S11: Interject while an ACP run is active
    await sendGoal('WAIT_CANCEL 等着被插话打断')
    await page.click('开始执行')
    await page.until(async () => (await state()).busy === true, '进入工作状态')
    const runInterrupted = await activeRun()
    await sendGoal('换个做法')
    await page.click('插话')
    const runRedirected = await page.until(async () => {
      const run = await activeRun()
      return !(await state()).busy && run?.goal === '换个做法' && run.status !== 'running' ? run : null
    }, '插话后的下一轮结束')
    const interruptedNow = (await state()).items.flatMap(item => item.runs).find(run => run.id === runInterrupted.id)
    const redirectedPrompt = readMockLogs().findLast(l => l.event === 'prompt')?.textSlice ?? ''
    recordCheck('ACP-INTERJECT',
      interruptedNow?.status === 'cancelled' && runRedirected.status === 'completed' &&
        redirectedPrompt.startsWith('换个做法') && redirectedPrompt.includes('WAIT_CANCEL 等着被插话打断'),
      'ACP 运行中插话：停下当前一轮，带着原来的要求发出新话',
      `interrupted=${interruptedNow?.status}, redirected=${runRedirected.status}`)

    return { failures, results }
  } finally {
    if (electron) await electron.stop(page).catch(() => {})
    else page?.close()
    await isolated.cleanup().catch(() => {})
    verifyUserHomeUntouched(userHomeBefore)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = await runAcpE2e()
  console.log(`\nACP E2E 完成：${res.results.filter(r => r.ok).length}/${res.results.length} 通过`)
  process.exit(res.failures ? 1 : 0)
}
