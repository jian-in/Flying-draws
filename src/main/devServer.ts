// 替用户跑项目自己的开发命令（npm run dev 这类），从输出里认出网址。只在用户点了启动之后才跑。
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import type { DevServerState } from '../shared/codeMode.ts'

const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+[^\s'"<>)]*/i
const NO_URL_NOTICE_MS = 60_000
const OUTPUT_KEEP = 8_000

/** 从命令输出里找本机网址；终端颜色码先去掉，0.0.0.0 换成打得开的地址 */
export function findServerUrl(output: string): string | null {
  const plain = plainText(output)
  const hit = URL_RE.exec(plain)?.[0]
  return hit ? hit.replace(/0\.0\.0\.0|\[::\]/, 'localhost').replace(/[.,;]+$/, '') : null
}

// eslint-disable-next-line no-control-regex
const plainText = (text: string): string => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')

const STOPPED: DevServerState = { status: 'stopped', command: '', url: '', message: null }

export class DevServer {
  state: DevServerState = STOPPED
  private child: ChildProcess | null = null
  private output = ''
  private timer: NodeJS.Timeout | null = null
  private readonly onChange: (state: DevServerState) => void

  constructor(onChange: (state: DevServerState) => void) {
    this.onChange = onChange
  }

  private set(next: Partial<DevServerState>): void {
    this.state = { ...this.state, ...next }
    this.onChange(this.state)
  }

  start(dir: string, command: string): void {
    if (this.child) throw new Error('开发服务已经在跑了')
    const env: NodeJS.ProcessEnv = { ...process.env, BROWSER: 'none', FORCE_COLOR: '0' }
    // 应用自己的开关不带给用户的项目
    for (const key of Object.keys(env)) if (/^(ELECTRON_|FLYINGDRAWS_|NODE_ENV$)/.test(key)) delete env[key]
    this.output = ''
    this.set({ status: 'starting', command, url: '', message: null })
    const child = spawn(command, { cwd: dir, env, shell: true, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    this.child = child
    const read = (chunk: Buffer) => {
      if (this.child !== child) return
      this.output = (this.output + chunk.toString('utf8')).slice(-OUTPUT_KEEP)
      if (this.state.url) return
      const url = findServerUrl(this.output)
      if (url) this.set({ status: 'running', url, message: null })
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.once('error', (error) => this.ended(child, `没能启动：${error.message}`))
    child.once('exit', (code) => {
      const tail = plainText(this.output).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-3).join('\n')
      this.ended(child, `命令结束了${code ? `（退出码 ${code}）` : ''}${tail ? `：\n${tail}` : ''}`)
    })
    this.timer = setTimeout(() => {
      if (this.child === child && !this.state.url) this.set({ status: 'running', message: '命令在跑，但没从输出里认出网址。看到网址的话，填到上面打开。' })
    }, NO_URL_NOTICE_MS)
  }

  private ended(child: ChildProcess, message: string): void {
    if (this.child !== child) return
    this.child = null
    if (this.timer) clearTimeout(this.timer)
    this.set({ status: 'failed', url: '', message })
  }

  /** 连同它拉起的子进程一起停掉 */
  async stop(): Promise<void> {
    const child = this.child
    this.child = null
    if (this.timer) clearTimeout(this.timer)
    this.set(STOPPED)
    if (!child?.pid || child.exitCode !== null) return
    const gone = new Promise<void>((done) => child.once('exit', () => done()))
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined)
    else {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
    }
    await Promise.race([gone, new Promise((done) => setTimeout(done, 3_000))])
  }
}
