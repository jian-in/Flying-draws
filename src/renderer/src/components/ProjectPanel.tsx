// 编程模式的左侧面板：选项目文件夹、起开发服务、开页面拍页面、画项目地图、翻目录。样子沿用题册（ProblemIndex.css）。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { DevServerState, PageState, PageTarget, ProjectInfo } from '../../../shared/codeMode'
import { readableIpcError } from '../agentPanelHelpers'
import { fitInView, hasProjectMap, projectMapOn, reviewedShot, spotForMap, type ReviewedShot } from '../canvas/pageShots'
import type { Api, SceneEl } from '../canvas/types'
import { PageReview } from './PageReview'
import './ProblemIndex.css'
import './ProjectPanel.css'

export interface ProjectPanelHandle {
  scheduleRefresh(): void
}

interface Folder { name: string; path: string; folders: Folder[]; files: string[]; count: number }

function treeOf(files: readonly string[]): Folder {
  const root: Folder = { name: '', path: '', folders: [], files: [], count: files.length }
  const byPath = new Map([['', root]])
  const folderAt = (path: string): Folder => {
    const known = byPath.get(path)
    if (known) return known
    const cut = path.lastIndexOf('/')
    const folder: Folder = { name: path.slice(cut + 1), path, folders: [], files: [], count: 0 }
    byPath.set(path, folder)
    folderAt(cut < 0 ? '' : path.slice(0, cut)).folders.push(folder)
    return folder
  }
  for (const file of files) {
    const cut = file.lastIndexOf('/')
    folderAt(cut < 0 ? '' : file.slice(0, cut)).files.push(file)
    for (let at = cut; at > 0; at = file.lastIndexOf('/', at - 1)) folderAt(file.slice(0, at)).count += 1
  }
  return root
}

const fileOf = (el: SceneEl): string | undefined => (el.isDeleted ? undefined : (el.customData?.flyingdraws as { file?: string } | undefined)?.file)
const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
const MAX_MATCHES = 80

export const ProjectPanel = forwardRef<ProjectPanelHandle, {
  open: boolean
  board: string
  api: Api | null
  /** 选中的是画布拍的页面时，照着它能重拍 */
  selectedShot: PageTarget | null
  onReshoot(shot?: string): Promise<void>
  /** 选中的图片；意见列的是它，没选就列最近拍的那张 */
  selected: string | null
  /** 把打了勾的意见交给内置代理去改，或者让它补几条 */
  onReview(shot: string, want: 'fix' | 'ask'): Promise<void>
  onFocus(elementId: string): void
  onClose(): void
  notify(text: string): void
}>(function ProjectPanel({ open, board, api, selectedShot, onReshoot, selected, onReview, onFocus, onClose, notify }, ref) {
  const [info, setInfo] = useState<ProjectInfo | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [server, setServer] = useState<DevServerState | null>(null)
  const [page, setPage] = useState<PageState | null>(null)
  const [script, setScript] = useState('')
  const [address, setAddress] = useState('')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [drawn, setDrawn] = useState<{ map: boolean; files: ReadonlyMap<string, string> }>({ map: false, files: new Map() })
  const [shot, setShot] = useState<ReviewedShot | null>(null)
  const boardRef = useRef(board)
  boardRef.current = board
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  // 从这里启动的开发服务，认出网址后顺手把页面打开
  const openWhenReady = useRef(false)
  const { project, page: pageApi } = window.flyingdraws

  const show = useCallback((next: ProjectInfo | null) => {
    setInfo(next)
    setServer(next?.server ?? null)
    setScript((current) => (next?.scripts.some((item) => item.name === current) ? current : next?.scripts[0]?.name ?? ''))
    setAddress(next?.server.url || next?.url || '')
    const tops = next ? treeOf(next.files).folders : []
    setExpanded(new Set(tops.filter((folder) => tops.length === 1 || (/^(src|app|pages)$/.test(folder.name) && folder.count <= 60)).map((folder) => folder.path)))
  }, [])
  const load = useCallback(async () => {
    const asked = boardRef.current
    try {
      const next = await project.info()
      if (asked !== boardRef.current) return
      setProblem(null)
      show(next)
    } catch (error) {
      if (asked !== boardRef.current) return
      show(null)
      setProblem(readableIpcError(error))
    }
  }, [project, show])
  useEffect(() => {
    openWhenReady.current = false
    setQuery('')
    if (open) void load()
  }, [open, board, load])
  useEffect(() => project.onChanged(() => void load()), [project, load])
  useEffect(() => {
    void pageApi.state().then(setPage)
    return pageApi.onState(setPage)
  }, [pageApi])

  const act = async (label: string, work: () => Promise<unknown>) => {
    setBusy(label)
    setProblem(null)
    try {
      await work()
    } catch (error) {
      setProblem(readableIpcError(error))
    } finally {
      setBusy(null)
    }
  }
  const openPage = (url: string) => act('open', async () => setAddress(await pageApi.open(url)))
  const openPageRef = useRef(openPage)
  openPageRef.current = openPage
  useEffect(() => project.onServer((next) => {
    setServer(next)
    if (next.url) setAddress(next.url)
    if (next.url && openWhenReady.current) {
      openWhenReady.current = false
      void openPageRef.current(next.url)
    }
  }), [project])

  const drawMap = async () => {
    if (!api) return
    const { at, clearOld } = spotForMap(api)
    await project.drawMap(at)
    clearOld()
    const map = projectMapOn(api.getSceneElements())
    if (map) fitInView(api, [map])
  }
  const choose = () => act('choose', async () => {
    const next = await project.choose()
    if (!next) return
    show(next)
    // 刚选好就把结构画出来，不用再点一次
    if (api && !hasProjectMap(api.getSceneElements())) await drawMap()
  })

  // 画布上有没有地图、哪些文件在画布上：跟着画布变，隔一会儿看一次
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const digestRef = useRef('')
  const refresh = useCallback(() => {
    if (!api) return
    const elements = api.getSceneElements()
    const files = new Map(elements.flatMap((el) => { const file = fileOf(el); return file ? [[file, el.id] as const] : [] }))
    const map = hasProjectMap(elements)
    const reviewed = reviewedShot(elements, selectedRef.current)
    setShot((old) => (old?.id === reviewed?.id && old?.page === reviewed?.page ? old : reviewed))
    const digest = `${map}|${[...files].join()}`
    if (digest === digestRef.current) return
    digestRef.current = digest
    setDrawn({ map, files })
  }, [api])
  const scheduleRefresh = useCallback(() => {
    if (!open || timerRef.current !== null) return
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      refresh()
    }, 120)
  }, [open, refresh])
  useImperativeHandle(ref, () => ({ scheduleRefresh }), [scheduleRefresh])
  useEffect(() => {
    if (open) refresh()
    return () => { if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null } }
  }, [open, board, selected, refresh])

  const tree = useMemo(() => treeOf(info?.files ?? []), [info])
  const matches = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return words.length ? (info?.files ?? []).filter((file) => words.every((word) => file.toLowerCase().includes(word))) : null
  }, [info, query])

  if (!open) return null

  const fileRow = (file: string, depth: number, label = baseName(file)) => {
    const node = drawn.files.get(file)
    return (
      <button
        key={file} type="button" className={`fd-proj-row fd-proj-file${node ? ' is-drawn' : ''}`} style={{ paddingLeft: 10 + depth * 14 }}
        title={node ? `${file}\n在画布上，点一下过去看` : `${file}\n点一下放到画布上`} disabled={busy !== null}
        onClick={() => node ? onFocus(node) : void act('file', () => project.addFile(file))}
      >
        <span className="fd-proj-mark" aria-hidden="true">{node ? '●' : ''}</span>
        <span className="fd-proj-name">{label}</span>
      </button>
    )
  }
  const folderRows = (folder: Folder, depth: number): React.ReactNode => [
    ...folder.folders.map((sub) => {
      const on = expanded.has(sub.path)
      return (
        <div key={sub.path} role="group">
          <button
            type="button" className="fd-proj-row" aria-expanded={on} style={{ paddingLeft: 10 + depth * 14 }}
            onClick={() => setExpanded((prev) => { const next = new Set(prev); if (!next.delete(sub.path)) next.add(sub.path); return next })}
          >
            <span className="fd-proj-mark" aria-hidden="true">{on ? '▾' : '▸'}</span>
            <span className="fd-proj-name">{sub.name}</span>
            <span className="fd-proj-count">{sub.count}</span>
          </button>
          {on ? folderRows(sub, depth + 1) : null}
        </div>
      )
    }),
    ...folder.files.map((file) => fileRow(file, depth))
  ]

  const running = server?.status === 'running' || server?.status === 'starting'
  const chosen = info?.scripts.find((item) => item.name === script)
  return (
    <aside className="fd-pidx fd-proj" aria-label="项目">
      <header className="fd-pidx-head">
        <div className="fd-pidx-title-wrap">
          <FolderIcon />
          <h2>项目</h2>
          {info ? <span className="fd-proj-title" title={info.dir}>{info.name}</span> : null}
        </div>
        <button type="button" className="fd-pidx-close" onClick={onClose} title="收起项目面板" aria-label="收起项目面板">×</button>
      </header>

      {problem ? <p className="fd-proj-problem" role="alert">{problem}</p> : null}

      {!info ? (
        <section className="fd-proj-section fd-proj-start">
          <p>先选一个项目文件夹。它的结构会画到画布上，接着打开页面、拍下来，在上面圈出要改的地方。</p>
          <button type="button" className="fd-pidx-start" disabled={busy !== null} onClick={() => void choose()}>{busy === 'choose' ? '正在看项目…' : '选项目文件夹'}</button>
        </section>
      ) : (
        <>
          <section className="fd-proj-section" aria-label="页面">
            <h3>页面</h3>
            {running ? (
              <div className="fd-proj-line">
                <span className={`fd-proj-dot${server?.url ? ' is-on' : ''}`} aria-hidden="true" />
                <span className="fd-proj-grow" role="status">{server?.status === 'starting' ? `正在启动 ${server.command}…` : `${server?.command} 在跑`}</span>
                <button type="button" className="fd-pidx-selftest-btn" onClick={() => { openWhenReady.current = false; void act('stop', () => project.stop()) }}>停掉</button>
              </div>
            ) : info.scripts.length ? (
              <div className="fd-proj-line">
                {info.scripts.length > 1 ? (
                  <select aria-label="启动命令" className="fd-proj-grow" value={script} onChange={(e) => setScript(e.target.value)}>
                    {info.scripts.map((item) => <option key={item.name} value={item.name}>{item.command}</option>)}
                  </select>
                ) : <code className="fd-proj-grow">{chosen?.command}</code>}
                <button
                  type="button" className="fd-pidx-selftest-btn fd-proj-run" disabled={busy !== null || !chosen}
                  title={`在项目文件夹里跑 ${chosen?.command ?? ''}（${chosen?.detail ?? ''}），起来后自动打开页面`}
                  onClick={() => { openWhenReady.current = true; void act('start', () => project.start(script)) }}
                >启动</button>
              </div>
            ) : (
              <p className="fd-pidx-hint">{info.staticPage ? `没有开发命令，网址留空会直接打开 ${info.staticPage}。` : '没找到开发命令，自己把页面跑起来后填网址。'}</p>
            )}
            {server?.message ? <p className={server.status === 'failed' ? 'fd-proj-problem' : 'fd-pidx-hint'}>{server.message}</p> : null}
            <form className="fd-proj-line" onSubmit={(e) => { e.preventDefault(); void openPage(address) }}>
              <input aria-label="页面网址" className="fd-proj-grow" spellCheck={false} placeholder={info.staticPage && !info.scripts.length ? info.staticPage : 'localhost:5173'} value={address} onChange={(e) => setAddress(e.target.value)} />
              <button type="submit" className="fd-pidx-selftest-btn" disabled={busy !== null}>{busy === 'open' ? '打开中…' : '打开'}</button>
            </form>
            {page?.open && !page.error ? (
              <div className="fd-proj-line">
                <button type="button" className="fd-pidx-start fd-proj-grow" disabled={busy !== null} title="把页面窗口里现在这一屏放到画布上，再圈画要改的地方" onClick={() => void act('shoot', () => pageApi.shoot(false))}>{busy === 'shoot' ? '正在拍…' : '拍到画布'}</button>
                <button type="button" className="fd-pidx-selftest-btn" disabled={busy !== null} title="从头到尾拍成一张长图" onClick={() => void act('shoot', () => pageApi.shoot(true))}>拍整页</button>
              </div>
            ) : page?.error && !problem ? <p className="fd-proj-problem">{page.error}</p> : null}
            {selectedShot ? (
              <div className="fd-proj-line">
                <span className="fd-proj-grow fd-pidx-hint">选中了一张页面截图</span>
                <button type="button" className="fd-pidx-selftest-btn" disabled={busy !== null} title="照原来的网址和大小再拍一张，排在它右边，看改了什么" onClick={() => void act('reshoot', () => onReshoot())}>{busy === 'reshoot' ? '重拍中…' : '重拍对照'}</button>
              </div>
            ) : null}
          </section>

          {api && shot ? (
            <PageReview
              key={shot.id} api={api} shot={shot} busy={busy}
              onFix={() => void act('fix', () => onReview(shot.id, 'fix'))} onAsk={() => void act('ask', () => onReview(shot.id, 'ask'))}
              onReshoot={() => void act('reshoot', () => onReshoot(shot.id))}
            />
          ) : null}

          <section className="fd-proj-section" aria-label="项目地图">
            <button type="button" className="fd-pidx-selftest-btn" disabled={busy !== null || !api} title="入口、页面、组件和样式，谁用到谁；在本机算，不调用模型" onClick={() => void act('map', async () => { await load(); await drawMap(); notify('项目地图画好了') })}>
              {busy === 'map' ? '正在画…' : drawn.map ? '重画项目地图' : '把项目地图画到画布'}
            </button>
          </section>

          <section className="fd-proj-files" aria-label="目录">
            <div className="fd-proj-line">
              <input type="search" aria-label="找文件" className="fd-proj-grow" placeholder={`找文件（共 ${info.files.length}${info.truncated ? ' 多' : ''} 个）`} value={query} onChange={(e) => setQuery(e.target.value)} />
              <button type="button" className="fd-pidx-selftest-btn" disabled={busy !== null} title={info.dir} onClick={() => void choose()}>换文件夹</button>
            </div>
            <div className="fd-proj-tree">
              {matches ? (
                matches.length ? <>
                  {matches.slice(0, MAX_MATCHES).map((file) => fileRow(file, 0, file))}
                  {matches.length > MAX_MATCHES ? <p className="fd-pidx-hint">还有 {matches.length - MAX_MATCHES} 个，再多打几个字</p> : null}
                </> : <p className="fd-pidx-hint">没有名字对得上的文件</p>
              ) : folderRows(tree, 0)}
            </div>
          </section>
        </>
      )}
    </aside>
  )
})

function FolderIcon() {
  return (
    <svg className="fd-pidx-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M1.75 12.5v-9h4.3l1.4 1.75h6.8v7.25Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M1.75 7.4h12.5" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  )
}
