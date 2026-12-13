// 题册目录侧栏面板：按与 canvas_read 一致的 F 编号列出题目卡片，支持节流刷新、点击跳转选中与连着讲操作。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { CaptureUpdateAction } from '@excalidraw/excalidraw'
import { userIsBusy } from '../canvas/scene'
import type { Api, SceneEl } from '../canvas/types'
import {
  clampQueueCount,
  listProblemCards,
  PROBLEM_QUEUE_DEFAULT_COUNT,
  PROBLEM_QUEUE_MAX_COUNT,
  PROBLEM_QUEUE_MIN_COUNT,
  remainingUnexplainedCount,
  selectedFrameIdOf,
  type ProblemCardItem,
  type ProblemSceneElement
} from '../problemCards'
import type { ProblemQueueSnapshot } from '../problemQueue'
import type { SelfTestView } from '../useSelfTest'
import type { MockExamCard, MockExamView } from '../useMockExam'
import { dueLabel, isDue, isReadyForReview, sampleExam } from '../../../shared/study.ts'
import './ProblemIndex.css'

const REFRESH_IDLE_MS = 180
const REFRESH_BUSY_MS = 450
const COUNT_STORAGE_KEY = 'fd:problem-queue-count'
const EXAM_COUNT_KEY = 'fd:mock-exam-count'
const EXAM_MAX = 20

type CardFilter = { kind: 'all' } | { kind: 'due' } | { kind: 'wrong' } | { kind: 'topic'; topic: string }

/** 错题：批改里有判错的批注，或自评过「不会」 */
const isWrong = (c: ProblemCardItem): boolean => c.wrongMarks > 0 || (c.review?.lapses ?? 0) > 0

export interface ProblemIndexHandle {
  scheduleRefresh(): void
}

function readSavedCount(): number {
  try {
    const raw = window.localStorage.getItem(COUNT_STORAGE_KEY)
    return raw ? clampQueueCount(raw) : PROBLEM_QUEUE_DEFAULT_COUNT
  } catch {
    return PROBLEM_QUEUE_DEFAULT_COUNT
  }
}

function cardsDigest(cards: readonly ProblemCardItem[]): string {
  return cards.map((c) => `${c.id}\t${c.ref}\t${c.title}\t${c.explained ? 1 : 0}\t${c.imageCount}\t${c.formulaCount}\t${c.wrongMarks}\t${c.review?.due ?? ''}\t${c.review?.lapses ?? ''}`).join('\n')
}

function BookIcon() {
  return (
    <svg className="fd-pidx-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 2.75h8.25a1.5 1.5 0 0 1 1.5 1.5v9H4.5a1.5 1.5 0 0 0-1.5 1V2.75Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M5.5 5.6h5M5.5 8.2h3.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M3 12.25a1.5 1.5 0 0 1 1.5-1.5h8.25" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  )
}

export const ProblemIndex = forwardRef<
  ProblemIndexHandle,
  {
    open: boolean
    board: string
    api: Api | null
    queue: ProblemQueueSnapshot
    onStartQueue(count: number): void
    onStopQueue(): void
    onDismissNotice(): void
    onClose(): void
    selfTest: SelfTestView | null
    onStartSelfTest(frameId: string): void
    onStopSelfTest(): void
    /** 今日复习：按到期先后依次自测这些卡片 */
    onStartReview(frameIds: string[]): void
    exam: MockExamView | null
    onStartExam(cards: MockExamCard[]): void
  }
>(function ProblemIndex(
  { open, board, api, queue, onStartQueue, onStopQueue, onDismissNotice, onClose, selfTest, onStartSelfTest, onStopSelfTest, onStartReview, exam, onStartExam },
  ref
) {
  const [cards, setCards] = useState<ProblemCardItem[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [count, setCount] = useState<number>(readSavedCount)
  const [filter, setFilter] = useState<CardFilter>({ kind: 'all' })
  const [examCount, setExamCount] = useState<number>(() => {
    try {
      const n = Number(window.localStorage.getItem(EXAM_COUNT_KEY))
      return n >= 1 && n <= EXAM_MAX ? Math.round(n) : 5
    } catch {
      return 5
    }
  })
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastDigestRef = useRef<string>('')
  const lastSelectedRef = useRef<string | null>(null)
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const updateCount = (next: number) => {
    const clamped = clampQueueCount(next)
    setCount(clamped)
    try { window.localStorage.setItem(COUNT_STORAGE_KEY, String(clamped)) } catch {}
  }

  const refreshNow = useCallback(() => {
    if (!open || !api) return
    const elements = api.getSceneElements() as readonly SceneEl[]
    const nextCards = listProblemCards(elements as unknown as readonly ProblemSceneElement[])
    const nextDigest = cardsDigest(nextCards)
    if (nextDigest !== lastDigestRef.current) {
      lastDigestRef.current = nextDigest
      setCards(nextCards)
    }
    const chosen = api.getAppState().selectedElementIds
    const pickedIds = Object.keys(chosen).filter((id) => chosen[id])
    const nextSelected = selectedFrameIdOf(elements as unknown as readonly ProblemSceneElement[], pickedIds)
    if (nextSelected !== lastSelectedRef.current) {
      lastSelectedRef.current = nextSelected
      setSelectedId(nextSelected)
    }
  }, [open, api])

  const scheduleRefresh = useCallback(() => {
    if (!open || !api) return
    if (timerRef.current !== null) return
    const delayMs = userIsBusy(api) ? REFRESH_BUSY_MS : REFRESH_IDLE_MS
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      refreshNow()
    }, delayMs)
  }, [open, api, refreshNow])

  useImperativeHandle(ref, () => ({ scheduleRefresh }), [scheduleRefresh])

  useEffect(() => {
    if (!open) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      return
    }
    // 打开面板或切换画板时立即同步一次
    lastDigestRef.current = ''
    lastSelectedRef.current = null
    refreshNow()
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [open, board, api, refreshNow])

  // 连讲切到新卡片时，立即同步选中态并把目录里对应的行滚进可视区域
  useEffect(() => {
    if (!open || !queue.currentFrameId) return
    refreshNow()
    const btn = rowRefs.current.get(queue.currentFrameId)
    btn?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [open, queue.currentFrameId, refreshNow])

  const [, tick] = useState(0)
  const now = Date.now()
  // 保持题册打开时，到期即更新，跨日也刷新「今日复习」。
  useEffect(() => {
    if (!open) return
    const next = cards.reduce((t, c) =>
      c.explained && c.review && c.review.due > now ? Math.min(t, c.review.due) : t, now + 60_000)
    const timer = setTimeout(() => tick(n => n + 1), Math.max(0, next - Date.now()))
    return () => clearTimeout(timer)
  }, [open, cards, now])

  if (!open) return null

  const jumpToCard = (card: ProblemCardItem) => {
    if (!api) return
    const elements = api.getSceneElements()
    const frame = elements.find((el) => !el.isDeleted && el.id === card.id)
    if (!frame) {
      refreshNow()
      return
    }
    api.updateScene({
      appState: { selectedElementIds: { [frame.id]: true } },
      captureUpdate: CaptureUpdateAction.NEVER
    })
    api.scrollToContent([frame], { fitToViewport: true, viewportZoomFactor: 0.82, animate: true })
    lastSelectedRef.current = frame.id
    setSelectedId(frame.id)
  }

  const explainedTotal = cards.filter((c) => c.explained).length
  const dueCards = cards.filter((c) => c.explained && isDue(c.review, now)).sort((a, b) => (a.review?.due ?? 0) - (b.review?.due ?? 0))
  const readyCards = dueCards.filter(c => isReadyForReview(c.review, now))
  const minutesLeft = Math.ceil(((dueCards[0]?.review?.due ?? now) - now) / 60_000)
  const wrongTotal = cards.filter(isWrong).length
  const topicCounts = new Map<string, number>()
  for (const c of cards) for (const t of c.topics) topicCounts.set(t, (topicCounts.get(t) ?? 0) + 1)
  const topics = [...topicCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
  const activeFilter: CardFilter = filter.kind === 'topic' && !topicCounts.has(filter.topic) ? { kind: 'all' } : filter
  const visible = cards.filter((c) =>
    activeFilter.kind === 'due' ? c.explained && isDue(c.review, now)
      : activeFilter.kind === 'wrong' ? isWrong(c)
        : activeFilter.kind === 'topic' ? c.topics.includes(activeFilter.topic)
          : true)
  const examPool = visible.filter((c) => c.explained)
  const examPlanned = Math.min(examCount, examPool.length)
  const examRunning = exam?.phase === 'running'
  const busy = Boolean(selfTest || examRunning)
  const startExam = () => {
    // 从当前筛选出的已讲题里随机抽，按 F 编号顺序做
    const picked = sampleExam(examPool, examPlanned)
    onStartExam(picked.map((c) => ({ frameId: c.id, ref: c.ref, title: c.name, topics: c.topics })))
  }
  const chip = (key: string, label: string, n: number, on: boolean, pick: CardFilter) => (
    <button key={key} type="button" className={`fd-pidx-chip${on ? ' is-on' : ''}`} aria-pressed={on} onClick={() => setFilter(on ? { kind: 'all' } : pick)}>
      {label} <span>{n}</span>
    </button>
  )
  const selectedCard = selectedId ? cards.find((c) => c.id === selectedId) ?? null : null
  const remain = remainingUnexplainedCount(cards, selectedCard?.id ?? null)
  const plannedCount = Math.min(count, remain)
  const startHint = !cards.length
    ? null
    : remain === 0
      ? selectedCard
        ? `从「${selectedCard.ref}」往后都已讲过`
        : '当前画板题目已全部讲完'
      : selectedCard
        ? `从 ${selectedCard.ref} 起，后续 ${remain} 道未讲`
        : `从首张未讲题起，共 ${remain} 道未讲`

  return (
    <aside className="fd-pidx" aria-label="题册目录">
      <header className="fd-pidx-head">
        <div className="fd-pidx-title-wrap">
          <BookIcon />
          <h2>题册</h2>
          <span className="fd-pidx-count" title="已讲 / 总题目卡片数">
            {explainedTotal}/{cards.length}
          </span>
        </div>
        <button
          type="button"
          className="fd-pidx-close"
          onClick={onClose}
          title="收起题册"
          aria-label="收起题册"
        >
          ×
        </button>
      </header>

      <section className="fd-pidx-queue" aria-label="连着讲">
        {queue.active ? (
          <div className="fd-pidx-running-box" role="status" aria-live="polite">
            <div className="fd-pidx-running-head">
              <span className="fd-pidx-pulse" aria-hidden="true" />
              <span className="fd-pidx-running-label">
                {queue.progressText ?? `连讲 ${queue.currentIndex}/${queue.total}`}
              </span>
            </div>
            <div className="fd-pidx-progress-track" aria-hidden="true">
              <div
                className="fd-pidx-progress-fill"
                style={{ width: `${queue.total > 0 ? Math.max(8, Math.round((queue.completedCount / queue.total) * 100)) : 0}%` }}
              />
            </div>
            <div className="fd-pidx-running-foot">
              <span className="fd-pidx-meta">
                {queue.waitingApproval
                  ? '等待你在右侧审批操作…'
                  : `已完成 ${queue.completedCount}/${queue.total} 道`}
              </span>
              <button
                type="button"
                className="fd-pidx-stop"
                title="停止连讲并中止当前正在讲解的这一题"
                onClick={onStopQueue}
              >
                停止连讲
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="fd-pidx-controls">
              <span className="fd-pidx-label">连续题数</span>
              <div className="fd-pidx-stepper" role="group" aria-label="连讲题数">
                <button
                  type="button"
                  aria-label="减少题数"
                  disabled={count <= PROBLEM_QUEUE_MIN_COUNT}
                  onClick={() => updateCount(count - 1)}
                >
                  −
                </button>
                <input
                  type="number"
                  aria-label="连讲题数"
                  min={PROBLEM_QUEUE_MIN_COUNT}
                  max={PROBLEM_QUEUE_MAX_COUNT}
                  value={count}
                  onChange={(e) => {
                    if (e.target.value === '') return
                    updateCount(Number(e.target.value))
                  }}
                />
                <button
                  type="button"
                  aria-label="增加题数"
                  disabled={count >= PROBLEM_QUEUE_MAX_COUNT}
                  onClick={() => updateCount(count + 1)}
                >
                  +
                </button>
              </div>
            </div>
            <button
              type="button"
              className="fd-pidx-start"
              disabled={cards.length === 0 || (queue.agentBusy && !queue.active)}
              onClick={() => onStartQueue(count)}
              title={
                !queue.vision && queue.connection === 'ready' && !queue.setupNeeded
                  ? '当前模型不支持看图，点击查看说明'
                  : `从当前选中卡片起逐张讲解最多 ${count} 道未讲题目`
              }
            >
              {remain > 0 && plannedCount < count
                ? `接着讲没讲过的 ${plannedCount} 道`
                : `接着讲没讲过的 ${count} 道`}
            </button>
            {startHint ? <p className="fd-pidx-hint">{startHint}</p> : null}
            {!queue.vision && queue.connection === 'ready' && !queue.setupNeeded ? (
              <p className="fd-pidx-hint fd-pidx-hint-warn">当前模型未开启「支持看图」，连讲需要视觉能力。</p>
            ) : null}
          </>
        )}

        {queue.notice && !queue.active ? (
          <div
            className={`fd-pidx-notice ${queue.notice.kind === 'done' ? 'fd-pidx-notice-done' : 'fd-pidx-notice-stopped'}`}
            role={queue.notice.kind === 'done' ? 'status' : 'alert'}
          >
            <span>{queue.notice.text}</span>
            <button
              type="button"
              className="fd-pidx-notice-close"
              aria-label="收起提示"
              onClick={onDismissNotice}
            >
              ×
            </button>
          </div>
        ) : null}
      </section>

      {cards.length > 0 ? (
        <section className="fd-pidx-selftest" aria-label="自测">
          {selfTest ? (
            <>
              <span className="fd-pidx-selftest-text">
                正在自测「{selfTest.title}」，已揭开 {Math.min(selfTest.revealed, selfTest.steps.length)}/{selfTest.steps.length} 步
              </span>
              <button type="button" className="fd-pidx-selftest-btn" onClick={onStopSelfTest} title="结束自测，讲解全部恢复显示">
                结束自测
              </button>
            </>
          ) : examRunning ? (
            <p className="fd-pidx-hint">模考进行中，交卷或放弃后才能单独自测。</p>
          ) : selectedCard?.explained ? (
            <button
              type="button"
              className="fd-pidx-selftest-btn fd-pidx-selftest-go"
              onClick={() => onStartSelfTest(selectedCard.id)}
              title="遮住这道题里代理写的讲解，自己先做，再一步步揭开对照"
            >
              遮住解答自测 {selectedCard.ref}
            </button>
          ) : (
            <p className="fd-pidx-hint">选中一道已讲的题，可以遮住解答自己先做，再一步步揭开对照。</p>
          )}
        </section>
      ) : null}

      {cards.length > 0 ? (
        <section className="fd-pidx-study" aria-label="复习和模考">
          <div className="fd-pidx-chips" role="group" aria-label="筛选题目">
            {chip('all', '全部', cards.length, activeFilter.kind === 'all', { kind: 'all' })}
            {chip('due', '今日复习', dueCards.length, activeFilter.kind === 'due', { kind: 'due' })}
            {chip('wrong', '错题', wrongTotal, activeFilter.kind === 'wrong', { kind: 'wrong' })}
            {topics.map(([topic, n]) => chip(`t:${topic}`, `#${topic}`, n, activeFilter.kind === 'topic' && activeFilter.topic === topic, { kind: 'topic', topic }))}
          </div>
          <div className="fd-pidx-study-actions">
            <button
              type="button"
              className="fd-pidx-selftest-btn fd-pidx-review-go"
              disabled={!readyCards.length || busy}
              onClick={() => onStartReview(readyCards.map((c) => c.id))}
              title="按到期先后一道道自测，做完自评，排下次复习"
            >
              {readyCards.length ? `开始今日复习（${readyCards.length} 道）` : dueCards.length ? `${minutesLeft} 分钟后复习 · 可点题提前自测` : '今天没有要复习的题'}
            </button>
            <div className="fd-pidx-exam">
              <label>
                模考
                <input
                  type="number"
                  aria-label="模考题数"
                  min={1}
                  max={EXAM_MAX}
                  value={examCount}
                  onChange={(e) => {
                    const n = Math.min(EXAM_MAX, Math.max(1, Math.round(Number(e.target.value) || 1)))
                    setExamCount(n)
                    try { window.localStorage.setItem(EXAM_COUNT_KEY, String(n)) } catch {}
                  }}
                />
                道
              </label>
              <button
                type="button"
                className="fd-pidx-selftest-btn fd-pidx-exam-go"
                disabled={!examPlanned || busy}
                onClick={startExam}
                title="从下面筛选出的已讲题里随机抽题，遮住全部讲解并计时，交卷后逐题自评"
              >
                开始模考{examPlanned ? `（${examPlanned} 道）` : ''}
              </button>
            </div>
          </div>
        </section>
      ) : null}

      <div className="fd-pidx-list" role="list" aria-label="题目卡片列表">
        {cards.length === 0 ? (
          <div className="fd-pidx-empty">
            <p className="fd-pidx-empty-title">当前画板还没有题目卡片</p>
            <p className="fd-pidx-empty-desc">
              拖入 PDF 或从顶部「⋯ → 导入 PDF…」自动切题；也可以把题图放进 Excalidraw 框架中。
            </p>
          </div>
        ) : (
          visible.length === 0 ? <p className="fd-pidx-hint fd-pidx-filter-empty">没有符合这个筛选的题。</p> : visible.map((card) => {
            const isRunning = queue.active && queue.currentFrameId === card.id
            const isSelected = selectedId === card.id
            const stateClass = isRunning ? ' is-running' : card.explained ? ' is-explained' : ''
            const selClass = isSelected ? ' is-selected' : ''
            return (
              <button
                key={card.id}
                ref={(node) => {
                  if (node) rowRefs.current.set(card.id, node)
                  else rowRefs.current.delete(card.id)
                }}
                type="button"
                role="listitem"
                data-frame-id={card.id}
                data-frame-ref={card.ref}
                className={`fd-pidx-row${stateClass}${selClass}`}
                aria-current={isRunning ? 'step' : isSelected ? 'true' : undefined}
                title={`${card.ref}「${card.title}」· ${card.imageCount} 张题图，${card.formulaCount} 条代理公式${card.review ? `，下次复习：${dueLabel(card.review, now)}` : ''}`}
                onClick={() => jumpToCard(card)}
              >
                <span className="fd-pidx-mark" aria-hidden="true">
                  {isRunning ? '●' : card.explained ? '✓' : ''}
                </span>
                <span className="fd-pidx-ref">{card.ref}</span>
                <span className="fd-pidx-name">
                  {card.name}
                  {card.topics.map((t) => <span key={t} className="fd-pidx-topic">#{t}</span>)}
                </span>
                {isWrong(card) ? <span className="fd-pidx-flag is-wrong" title={card.wrongMarks ? `批改里有 ${card.wrongMarks} 处判错` : '自评过「不会」'}>错题</span> : null}
                {card.explained && isDue(card.review, now) ? <span className="fd-pidx-flag is-due">待复习</span> : null}
                <span className={`fd-pidx-badge${isRunning ? ' is-running' : card.explained ? ' is-explained' : ''}`}>
                  {isRunning ? '讲解中' : card.explained ? '已讲' : '未讲'}
                </span>
              </button>
            )
          })
        )}
      </div>
    </aside>
  )
})
