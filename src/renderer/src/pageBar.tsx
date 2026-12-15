// 页面窗口顶上那一条：网址、前进后退、看不同宽度、拍到画布。下面的真页面由主进程贴在这条下方（main/pageWindow.ts）。
import { StrictMode, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { PageState } from '../../shared/codeMode'
import { readableIpcError } from './agentPanelHelpers'
import './styles.css'
import './pageBar.css'

const WIDTHS: [string, number | null, string][] = [['电脑', null, '跟着窗口宽度走'], ['平板', 768, '768 像素宽'], ['手机', 390, '390 像素宽']]
const CLOSED: PageState = { open: false, url: '', title: '', loading: false, error: null, width: null, canGoBack: false, canGoForward: false }

function PageBar() {
  const [state, setState] = useState<PageState>(CLOSED)
  const [address, setAddress] = useState('')
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null)
  const [shooting, setShooting] = useState(false)
  const typing = useRef(false)
  const page = window.flyingdraws.page

  useEffect(() => {
    const apply = (next: PageState) => {
      setState(next)
      if (!typing.current) setAddress(decodeUrl(next.url))
      document.title = next.title ? `${next.title} - 页面` : '页面'
    }
    void page.state().then(apply)
    return page.onState(apply)
  }, [page])
  useEffect(() => {
    if (!note) return
    const timer = setTimeout(() => setNote(null), note.bad ? 7000 : 2000)
    return () => clearTimeout(timer)
  }, [note])

  const run = async (work: () => Promise<unknown>, done?: string) => {
    try {
      await work()
      if (done) setNote({ text: done, bad: false })
    } catch (error) {
      setNote({ text: readableIpcError(error), bad: true })
    }
  }
  const shoot = async (full: boolean) => {
    setShooting(true)
    await run(() => page.shoot(full), '已放到画布')
    setShooting(false)
  }

  return (
    <>
      <div className="fd-pagebar">
        <button type="button" aria-label="后退" title="后退" disabled={!state.canGoBack} onClick={() => void page.nav('back')}>←</button>
        <button type="button" aria-label="前进" title="前进" disabled={!state.canGoForward} onClick={() => void page.nav('forward')}>→</button>
        <button type="button" aria-label="刷新" title="刷新" className={state.loading ? 'is-loading' : undefined} onClick={() => void page.nav('reload')}>⟳</button>
        <form onSubmit={(e) => { e.preventDefault(); typing.current = false; (document.activeElement as HTMLElement | null)?.blur(); void run(() => page.open(address)) }}>
          <input
            aria-label="页面网址" spellCheck={false} value={address}
            onFocus={(e) => { typing.current = true; e.target.select() }}
            onBlur={() => { typing.current = false }}
            onChange={(e) => setAddress(e.target.value)}
          />
          {note ? <span className={note.bad ? 'fd-pagebar-note is-bad' : 'fd-pagebar-note'} role="status" title={note.text}>{note.text}</span> : null}
        </form>
        <div className="fd-pagebar-widths" role="group" aria-label="页面宽度">
          {WIDTHS.map(([label, width, title]) => (
            <button key={label} type="button" title={title} aria-pressed={state.width === width} onClick={() => void page.width(width)}>{label}</button>
          ))}
        </div>
        <button type="button" className="fd-pagebar-text" title="从头到尾拍成一张长图" disabled={shooting || Boolean(state.error)} onClick={() => void shoot(true)}>拍整页</button>
        <button type="button" className="fd-pagebar-shoot" title="把现在看到的这一屏放到画布上，再圈画要改的地方" disabled={shooting || Boolean(state.error)} onClick={() => void shoot(false)}>{shooting ? '正在拍…' : '拍到画布'}</button>
      </div>
      {state.error ? (
        <div className="fd-pagebar-error" role="alert">
          <p>{state.error}</p>
          <button type="button" onClick={() => void run(() => page.open(state.url))}>再试一次</button>
        </div>
      ) : null}
    </>
  )
}

function decodeUrl(url: string): string {
  try {
    return decodeURI(url)
  } catch {
    return url
  }
}

createRoot(document.getElementById('root')!).render(<StrictMode><PageBar /></StrictMode>)
