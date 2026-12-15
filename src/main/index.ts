import { app, BrowserWindow, dialog } from 'electron'
import { createDaemonLifecycle, startDaemon } from './daemon'
import { daemonInfoPath, TEST_INSTANCE } from './paths'
import { agent, quitting, setQuitting } from './context'
import { flushPendingSync, restorePending } from './boardState'
import { serialized } from './draw'
import { tray, createTray, bringToFront, createWindow, closeLibraryWindow } from './window'
import { routes } from './routes'
import './ipcHandlers'
import { closeCodeMode } from './codeIpc'

// ---------- 启动 ----------

// 同一时间只允许一个实例，第二次启动时把已有窗口带到前面
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  const daemon = createDaemonLifecycle()

  app.on('second-instance', () => {
    const show = () => {
      if (!quitting && !daemon.isQuitting()) bringToFront()
    }
    if (app.isReady()) show()
    else void app.whenReady().then(show).catch(() => undefined)
  })

  app.whenReady().then(async () => {
    if (daemon.isQuitting()) return
    restorePending()
    createWindow()
    createTray()
    await daemon.start(() => startDaemon(daemonInfoPath, routes))
  }).catch(async (error) => {
    console.error('[flyingdraws] startup failed:', error)
    setQuitting(true)
    await daemon.closeOnQuit()?.catch(() => undefined)
    if (!TEST_INSTANCE) {
      const detail = error instanceof Error ? error.stack || error.message : String(error)
      dialog.showErrorBox('Flying draws 启动失败', detail)
    }
    app.exit(1)
  })

  app.on('activate', () => {
    if (!app.isReady() || quitting || daemon.isQuitting()) return
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })

  app.on('window-all-closed', () => {
    // 常驻时窗口只是藏起来；万一页面进程崩了窗口没了，托盘还在，点它会重新打开
    if (process.platform !== 'darwin' && (quitting || !tray)) app.quit()
  })

  app.on('before-quit', () => {
    setQuitting(true)
    daemon.markQuitting()
    closeLibraryWindow()
    flushPendingSync()
  })

  let engineClosing = false
  let engineClosed = false
  app.on('before-quit', (event) => {
    if (engineClosed) return
    event.preventDefault()
    if (engineClosing) return
    engineClosing = true
    // 替用户起的开发服务也一起停掉，不留在后台占着端口
    void Promise.all([agent.close(), closeCodeMode()]).catch(error => console.error('[flyingdraws] agent shutdown failed:', error)).finally(() => {
      engineClosed = true
      app.quit()
    })
  })

  let flushed = false
  app.on('will-quit', (event) => {
    if (flushed) return
    event.preventDefault()
    // 关窗时页面补存的最后几笔还在排队写盘：等它落盘再退出。写盘卡住时最多等 3 秒，不让应用退不掉
    const writes = Promise.race([
      serialized(async () => undefined),
      new Promise((resolve) => setTimeout(resolve, 3_000))
    ])
    void Promise.allSettled([daemon.closeOnQuit(), writes]).then(() => {
      flushed = true
      app.quit()
    })
  })
}
