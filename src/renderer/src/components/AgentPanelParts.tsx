// 内置 Agent 面板的独立展示子组件：品牌图标、折叠思考过程、本轮文件差异、视觉核对卡、用量条与结果图懒加载卡。
import { useEffect, useRef, useState, type RefObject } from 'react'
import { BoundedImageCache, formatTokens, readableIpcError } from '../agentPanelHelpers'
import type { AcpPresetId, AgentResultImage, AgentRun, AgentTelemetry, RoundFileChange } from '../../../shared/agent'

export function AcpAgentMark({ preset }: { preset: AcpPresetId }) {
  if (preset === 'claude') {
    return (
      <svg className="fd-acp-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M12 2.8V21.2M4.1 7.4L19.9 16.6M19.9 7.4L4.1 16.6"
          stroke="currentColor"
          strokeWidth="2.3"
          strokeLinecap="round"
        />
        <circle cx="12" cy="12" r="2.6" fill="currentColor" />
      </svg>
    )
  }
  if (preset === 'codex') {
    return (
      <svg className="fd-acp-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M12 2.5L20.2 7.25V16.75L12 21.5L3.8 16.75V7.25L12 2.5Z"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path d="M9 9.5L12.5 12L9 14.5M13.2 14.5H16" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (preset === 'opencode') {
    return (
      <svg className="fd-acp-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M8.5 7L3.5 12L8.5 17M15.5 7L20.5 12L15.5 17" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M13.6 5.5L10.4 18.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" opacity="0.8" />
      </svg>
    )
  }
  if (preset === 'custom') {
    return (
      <svg className="fd-acp-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="7.5" stroke="currentColor" strokeWidth="1.8" />
        <circle cx="12" cy="12" r="2.8" fill="currentColor" />
      </svg>
    )
  }
  return (
    <svg className="fd-acp-mark" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9.25" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 2.5" opacity="0.55" />
      <path
        d="M12 3.2L14.15 9.85L20.8 12L14.15 14.15L12 20.8L9.85 14.15L3.2 12L9.85 9.85L12 3.2Z"
        fill="currentColor"
      />
    </svg>
  )
}

export function FuxiMark() {
  return (
    <svg className="fd-fuxi-mark" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <rect x="3" y="3" width="6" height="6" rx="1.4" stroke="currentColor" strokeWidth="1.6" />
      <rect x="11" y="11" width="6" height="6" rx="1.4" fill="currentColor" />
      <path d="M9 6H14V11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

const ICON_PATHS = {
  plus: 'M10 4.5V15.5M4.5 10H15.5',
  close: 'M5.5 5.5L14.5 14.5M14.5 5.5L5.5 14.5',
  back: 'M12 5L7 10L12 15',
  chevron: 'M6 12L10 8L14 12',
  sliders: 'M4 6.5H8M12 6.5H16M4 13.5H9M13 13.5H16M10 4.5V8.5M11 11.5V15.5',
  folder: 'M3.5 6C3.5 5.2 4 4.7 4.8 4.7H7.8L9.4 6.5H15.2C16 6.5 16.5 7 16.5 7.8V14C16.5 14.8 16 15.3 15.2 15.3H4.8C4 15.3 3.5 14.8 3.5 14V6Z',
  info: 'M10 9.2V13.6M10 6.4V6.5M10 17A7 7 0 1 0 10 3A7 7 0 0 0 10 17Z',
  board: 'M3.5 5.3C7.8 4.8 12.2 4.8 16.5 5.2C16.8 8.4 16.8 11.6 16.4 14.8C12.1 15.2 7.8 15.2 3.6 14.7C3.2 11.6 3.2 8.4 3.5 5.3Z',
  lasso: 'M4 7.5V4H7.5M12.5 4H16V7.5M16 12.5V16H12.5M7.5 16H4V12.5'
} as const

/** 面板里的小图标：圆头线条，颜色跟着文字走。 */
export function PanelIcon({ name }: { name: keyof typeof ICON_PATHS }) {
  return (
    <svg className={`fd-agent-glyph fd-agent-glyph-${name}`} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d={ICON_PATHS[name]} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** 空白页的手绘小图：圈出画布上的一块，箭头连到画好的结果。 */
export function EmptySketch() {
  return (
    <svg className="fd-agent-sketch" viewBox="0 0 236 92" fill="none" aria-hidden="true">
      <g stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M9 17C31 14.5 62 14 88 16.5C90 34 90.5 55 88 75.5C61 78 34 78 10 75C7.5 55 7 36 9 17Z" fill="var(--fd-surface)" />
        <path d="M20 30C29 29 38 29.5 47 29M20 39.5C26 39 31 39.5 37 39" opacity=".5" />
        <path d="M151 15.5C176 13 203 13.5 227 16C229.5 35 229 56 227 76C202 78.5 175 78 152 75.5C149.500 55 149 35 151 15.5Z" fill="var(--fd-surface)" />
        <path d="M163 29.500C171 28.500 180 28.500 188 29.200C189 34 188.800 39 188 43.500C180 44.200 171 44.200 163.300 43.300C162.300 39 162.300 34 163 29.500Z" fill="var(--fd-primary)" />
        <path d="M188.500 36.500C197 36.500 203 40 204.500 48M200.800 45.200L204.700 49L208 44.500" />
        <path d="M190 52.500C199 51.500 209 51.500 217.500 52.300C218.500 57 218.300 62 217.500 66.300C209 67 199 67 190.300 66.200C189.200 62 189.200 57 190 52.500Z" />
      </g>
      <path d="M73.500 44C63 39.500 46 42.500 43.500 53C41.500 63 55 69.500 67 67C79 64.500 83.500 53.500 74.500 46.500C71 43.800 65 42.800 60 43.500" stroke="var(--fd-accent)" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M99 52C110 42.500 126 40.500 139 45.500M132.500 38.500L140 46L130.500 50.500" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Folded reasoning: "思考中…" while it streams, "思考过程" afterwards; open on click. */
export function Thinking({ run }: { run: AgentRun }) {
  const live = run.status === 'running' && Boolean(run.thinkingDraft)
  const waiting = run.status === 'running' && !run.thinkingDraft && !run.draft && !run.reply && !run.tools.some(t => t.status === 'running')
  const text = live ? [run.thinking, run.thinkingDraft].filter(Boolean).join('\n\n') : run.thinking
  if (!text && !waiting) return null
  if (!text) return <div className="fd-agent-thinking fd-agent-thinking-idle"><span className="fd-agent-thinking-dot" />思考中…</div>
  return <details className="fd-agent-thinking">
    <summary>{live ? <><span className="fd-agent-thinking-dot" />思考中…</> : '思考过程'}<span className="fd-agent-step-count">{text.length.toLocaleString()} 字</span></summary>
    <pre>{text}</pre>
  </details>
}

const CHANGE_MARK: Record<RoundFileChange['status'], string> = { added: '新增', modified: '修改', deleted: '删除' }

const lineCount = (file: Pick<RoundFileChange, 'additions' | 'deletions'>): string =>
  file.additions === null || file.deletions === null ? '二进制' : `+${file.additions} −${file.deletions}`

/** 本轮改动：和本轮开始前的工作区快照比，不含开始前就有的未提交改动。点文件看差异。 */
export function RoundChangesView({ run }: { run: AgentRun }) {
  const changes = run.roundChanges
  if (!changes) {
    // 没有快照时只在确实改了文件的轮次说明一句，免得每轮都提示
    return run.roundChangesNote && run.status !== 'running' && run.changedFiles?.length ? <p className="fd-agent-small">{run.roundChangesNote}</p> : null
  }
  const reported = run.reportedWrites
  return <details className="fd-agent-tools fd-agent-changes">
    <summary>本轮改动{changes.total
      ? <><span className="fd-agent-step-note">{changes.total} 个文件</span><span className="fd-agent-step-count"><span className="fd-diff-add">+{changes.additions}</span> <span className="fd-diff-del">−{changes.deletions}</span></span></>
      : <span className="fd-agent-step-note">{reported ? '工具报告写入，快照未发现差异' : '快照未发现差异'}</span>}</summary>
    {reported ? <p className="fd-agent-small">工具报告写入 {reported.join('、')}。比对目录为 {changes.root}，被忽略的文件可能未计入。</p> : null}
    {changes.preexisting ? <p className="fd-agent-small">开始前工作区已有 {changes.preexisting} 个文件没提交的改动，没算在本轮里。</p> : null}
    {changes.mode === 'plain' ? <p className="fd-agent-small">工作目录不是 git 仓库，按普通文件夹比对；依赖、构建产物、虚拟环境等目录不计入。</p> : null}
    {changes.skippedLarge ? <p className="fd-agent-small">有 {changes.skippedLarge} 个超过 50 MB 的未跟踪文件没进快照，它们的变化这里看不到。</p> : null}
    {changes.pruned ? <p className="fd-agent-small">这一轮的差异已按保留策略清理（每个项目保留最近 50 轮），只剩文件列表。</p> : null}
    {changes.files.map(file => changes.pruned
      ? <p key={file.path} className="fd-agent-change-row"><span className={`fd-agent-change-${file.status}`}>{CHANGE_MARK[file.status]}</span> {file.path} <span className="fd-agent-small">{lineCount(file)}</span></p>
      : <FileDiff key={file.path} runId={run.id} file={file} />)}
    {changes.total > changes.files.length ? <p className="fd-agent-small">还有 {changes.total - changes.files.length} 个文件没列出。</p> : null}
  </details>
}

function FileDiff({ runId, file }: { runId: string; file: RoundFileChange }) {
  const [patch, setPatch] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reqSeqRef = useRef(0)

  useEffect(() => {
    reqSeqRef.current += 1
    setPatch(null)
    setLoading(false)
    setError(null)
    return () => {
      reqSeqRef.current += 1
    }
  }, [runId, file.path])

  const loadDiff = () => {
    if (loading || patch !== null) return
    const seq = ++reqSeqRef.current
    setLoading(true)
    setError(null)
    void window.flyingdraws.agent.roundDiff(runId, file.path).then(
      text => {
        if (reqSeqRef.current !== seq) return
        setPatch(text || '（没有文本差异）')
        setLoading(false)
      },
      err => {
        if (reqSeqRef.current !== seq) return
        setError(readableIpcError(err, '读取失败'))
        setLoading(false)
      }
    )
  }

  return <details onToggle={event => {
    if ((event.currentTarget as HTMLDetailsElement).open && patch === null && !loading) loadDiff()
  }}>
    <summary><span className={`fd-agent-change-${file.status}`}>{CHANGE_MARK[file.status]}</span> {file.path} <span className="fd-agent-small">{lineCount(file)}</span></summary>
    {loading ? <p className="fd-agent-small">读取中…</p> : null}
    {error ? <p className="fd-agent-error">差异读取失败：{error} <button type="button" className="fd-agent-link" disabled={loading} onClick={loadDiff}>重试</button></p> : null}
    {patch === null ? null : <pre className="fd-agent-diff">{patch.split('\n').map((line, index) => <span key={index} className={
      line.startsWith('+') && !line.startsWith('+++') ? 'fd-diff-add' : line.startsWith('-') && !line.startsWith('---') ? 'fd-diff-del' : line.startsWith('@@') ? 'fd-diff-hunk' : undefined
    }>{line}{'\n'}</span>)}</pre>}
  </details>
}

/** 视觉改动的核对：对照图已经在画布上和圈选原图并排，用户看一眼给结论。 */
export function ReviewBox({ run, disabled, onShow, onDecide }: {
  run: AgentRun
  disabled: boolean
  onShow(): void
  onDecide(verdict: 'approved' | 'rejected', note?: string): Promise<boolean>
}) {
  const [rejecting, setRejecting] = useState(false)
  const [note, setNote] = useState('')
  return <div className="fd-agent-review" role="group" aria-label="核对改动">
    <strong>看一眼对不对</strong>
    <p className="fd-agent-small">改后截图已放在圈选原图右边，虚线框是你圈的位置。{run.compareImageId ? '' : '本轮没有拍到改后截图。'}</p>
    {rejecting ? <>
      <textarea aria-label="哪里没改对" rows={2} placeholder="哪里不对？例如：血条压住了怪物眼睛（可不填）" value={note} onChange={e => setNote(e.target.value)} />
      <div>
        <button disabled={disabled} onClick={() => setRejecting(false)}>返回</button>
        <button className="fd-agent-primary" disabled={disabled} onClick={() => void onDecide('rejected', note)}>记下，下一轮接着改</button>
      </div>
    </> : <div>
      {run.compareImageId ? <button disabled={disabled} onClick={onShow}>在画布上看</button> : null}
      <button disabled={disabled} onClick={() => setRejecting(true)}>没改对…</button>
      <button className="fd-agent-primary" disabled={disabled} onClick={() => void onDecide('approved')}>改对了 ✓</button>
    </div>}
  </div>
}

export function TelemetryBar({ telemetry, busy }: { telemetry: AgentTelemetry; busy: boolean }) {
  const ctx = telemetry.contextTokens ?? 0
  const limit = telemetry.contextLimit ?? 0
  const hasLimit = limit > 0
  const rawPct = hasLimit ? (ctx / limit) * 100 : 0
  const pct = hasLimit ? Math.max(0, Math.round(rawPct)) : 0
  const fillPct = hasLimit ? Math.min(100, Math.max(0, rawPct)) : 0
  const level = pct >= 90 ? 'fd-agent-telemetry-danger' : pct >= 75 ? 'fd-agent-telemetry-warn' : ''
  const obs = telemetry.cacheObservations ?? 0
  const hit = telemetry.cacheHitRate
  const hasCache = typeof hit === 'number' && obs > 0
  const spent = telemetry.spentTokens ?? 0
  const reqs = telemetry.requestsUsed ?? 0

  return (
    <div className="fd-agent-telemetry" aria-label="上下文与用量">
      <span
        className={`fd-agent-telemetry-context${level ? ` ${level}` : ''}`}
        title={hasLimit ? `当前上下文 ${ctx.toLocaleString()} / ${limit.toLocaleString()} tokens` : ctx > 0 ? `当前上下文 ${ctx.toLocaleString()} tokens` : '尚未收到上下文统计'}
      >
        上下文
        {hasLimit ? <span className="fd-agent-telemetry-bar" aria-hidden="true"><span className="fd-agent-telemetry-fill" style={{ width: `${fillPct}%` }} /></span> : null}
        {hasLimit ? `${formatTokens(ctx)} / ${formatTokens(limit)}（${pct}%）` : ctx > 0 ? formatTokens(ctx) : '—'}
      </span>
      <span className="fd-agent-telemetry-items">
        <span title={hasCache ? `提示词缓存命中率（${reqs > 0 ? `已观测 ${obs} 次请求` : '本轮合计'}）` : busy ? '收到缓存数据后显示；外部代理在一轮结束时才上报' : '没有收到缓存数据'}>
          {hasCache ? `缓存 ${Math.round(hit * 100)}%` : busy ? '缓存 —' : '缓存未上报'}
        </span>
        {spent > 0 ? (
          <span title={reqs > 0 ? `本轮消耗 ${spent.toLocaleString()} tokens（${reqs} 次调用）` : `本轮消耗 ${spent.toLocaleString()} tokens`}>
            消耗 {formatTokens(spent)}
          </span>
        ) : null}
      </span>
    </div>
  )
}

export function ResultImage({
  image,
  panelOpen,
  scrollRootRef,
  imageCache,
  placed = false,
  disabled,
  onPreview,
  onInsert,
  onLoaded
}: {
  image: AgentResultImage
  panelOpen: boolean
  scrollRootRef: RefObject<HTMLDivElement | null>
  imageCache: BoundedImageCache
  placed?: boolean
  disabled: boolean
  onPreview(src: string, alt: string): void
  onInsert(dataURL: string): Promise<boolean>
  onLoaded?: () => void
}) {
  const figRef = useRef<HTMLElement>(null)
  const [visible, setVisible] = useState(false)
  const [dataURL, setDataURL] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [inserted, setInserted] = useState(false)
  useEffect(() => {
    if (!placed) setInserted(false)
  }, [placed])
  useEffect(() => {
    if (!panelOpen) {
      setVisible(false)
      return
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const node = figRef.current
    if (!node) return
    const observer = new IntersectionObserver(
      entries => {
        const hit = entries.some(entry => entry.isIntersecting)
        setVisible(hit)
      },
      { root: scrollRootRef.current ?? null, rootMargin: '200px 0px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [panelOpen, scrollRootRef])
  useEffect(() => {
    if (!panelOpen || !visible) {
      setDataURL(null)
      return
    }
    const cached = imageCache.get(image.id)
    if (cached) {
      setError(null)
      setDataURL(cached)
      return
    }
    let live = true
    setError(null)
    void window.flyingdraws.agent.image(image.id).then(
      data => {
        if (!live) return
        imageCache.set(image.id, data)
        setDataURL(data)
      },
      () => {
        if (live) setError('图片读取失败')
      }
    )
    return () => { live = false }
  }, [image.id, panelOpen, visible, imageCache])
  const captionParts = ['结果图片']
  if (image.meta?.naturalWidth && image.meta?.naturalHeight) captionParts.push(`${image.meta.naturalWidth}×${image.meta.naturalHeight}`)
  if (image.meta?.round) captionParts.push(`第 ${image.meta.round} 轮`)
  if (image.meta?.changedFiles?.length) captionParts.push(image.meta.changedFiles.slice(0, 2).join(', '))
  const onCanvas = placed || inserted
  const aspectRatio =
    image.meta?.naturalWidth && image.meta?.naturalHeight
      ? `${image.meta.naturalWidth} / ${image.meta.naturalHeight}`
      : undefined
  return <figure ref={figRef} className="fd-agent-result-image">
    <div className="fd-agent-result-media" style={aspectRatio ? { aspectRatio } : undefined}>
      {dataURL ? <img src={dataURL} alt={image.name} title="点击查看大图" onLoad={onLoaded} onClick={() => onPreview(dataURL, image.name)} /> : <span>{error || '读取结果图片…'}</span>}
    </div>
    <figcaption>
      <span title={image.meta?.url || image.meta?.sourcePath || image.name}>{captionParts.join(' · ')}</span>
      <button disabled={disabled || !dataURL} onClick={() => {
        if (!dataURL) return
        void onInsert(dataURL).then(ok => { if (ok) setInserted(true) })
      }}>{onCanvas ? '放到画布 ✓' : '放到画布 ↗'}</button>
    </figcaption>
  </figure>
}
