import { app, dialog, type BrowserWindow } from 'electron'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { AGENT_SEAT } from '../shared/agent'
import { AgentService } from './agent'
import { attachAgentIpc } from './agentIpcHandlers'
import type { IpcGuard } from './ipcGuard'

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

export function registerAgent(home: string, window: () => BrowserWindow | null, board: () => string, ipc: IpcGuard): AgentService {
  const filename = process.platform === 'win32' ? 'fuxi.exe' : 'fuxi'
  const service = new AgentService({
    home,
    executable: () => {
      const override = process.env['FLYINGDRAWS_FUXI_BIN']
      const candidates = override ? [override] : [join(process.resourcesPath, 'fuxi', filename), join(app.getAppPath(), 'resources', 'fuxi', filename)]
      const found = candidates.find(path => isExistingFile(path))
      if (!found) throw new Error('尚未找到内置 Fuxi 内核。请运行 npm run fetch:fuxi 自动获取预编译内核，然后重新连接。')
      return found
    },
    mcpServers: {
      flying_draws: {
        command: process.execPath,
        args: [join(app.getAppPath(), 'out', 'bridge', 'index.js')],
        // The bridge reports this seat from its first call, so the canvas never shows
        // the client's own name ("fuxi") beside the seat the prompt asks for.
        env: { ELECTRON_RUN_AS_NODE: '1', FLYINGDRAWS_HOME: home, FLYINGDRAWS_SEAT: AGENT_SEAT },
        timeout_secs: 60
      }
    },
    // 用户指定的 ACP 程序或改过的参数：在主进程弹原生对话框，列出实际要启动的程序和每个参数
    confirmAcpLaunch: async launch => {
      const target = window()
      const argLines = launch.args.length
        ? launch.args.map((arg, i) => `  ${i + 1}. ${arg}`).join('\n')
        : '  （无）'
      const options = {
        type: 'warning' as const,
        title: '确认启动 ACP 代理',
        message: `要启动这个本地程序作为「${launch.label}」吗？`,
        detail: [
          `程序：${launch.command}`,
          `参数（每行一个）：\n${argLines}`,
          '',
          '它会以你的账户权限在这台电脑上运行，能读写所选工作目录并调用画布工具。只启动你信任的程序。',
          '确认后会记住这组程序和参数；只改席位名或重新连接不会再问。'
        ].join('\n'),
        buttons: ['启动', '取消'],
        defaultId: 1,
        cancelId: 1,
        noLink: true
      }
      const result = target && !target.isDestroyed()
        ? await dialog.showMessageBox(target, options)
        : await dialog.showMessageBox(options)
      return result.response === 0
    }
  })

  attachAgentIpc({
    service,
    window,
    board,
    ipc,
    showOpenDialog: (target, options) => (target ? dialog.showOpenDialog(target, options) : dialog.showOpenDialog(options))
  })
  return service
}
