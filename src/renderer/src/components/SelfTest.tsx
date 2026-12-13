// 自测模式的界面：画布上标出还没揭开的步骤在哪（虚线框，下一步可以直接点开），底部一条进度和操作。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { Api } from '../canvas/types'
import type { SelfTestView } from '../useSelfTest'
import { MAX_HINT_LEVEL, RATING_LABELS, RATINGS, titleWithoutTopics, type Rating } from '../../../shared/study.ts'
import './SelfTest.css'

export interface SelfTestOverlayHandle {
  scheduleDraw(): void
}

const SLOT_PAD = 4

/** 还没揭开的步骤各画一个虚线框。框本身不挡鼠标，只有「揭开」按钮能点。 */
export const SelfTestOverlay = forwardRef<SelfTestOverlayHandle, { api: Api | null; view: SelfTestView | null; onNext(): void }>(
  function SelfTestOverlay({ api, view, onNext }, ref) {
    const [, setTick] = useState(0)
    const rafRef = useRef<number | null>(null)
    const scheduleDraw = useCallback(() => {
      if (rafRef.current !== null) return
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        setTick((t) => t + 1)
      })
    }, [])
    useImperativeHandle(ref, () => ({ scheduleDraw }), [scheduleDraw])
    useEffect(() => () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current)
    }, [])

    if (!api || !view || view.revealed >= view.steps.length) return null
    const s = api.getAppState()
    const zoom = s.zoom.value
    const slots = view.steps.map((step, index) => ({ step, index })).slice(view.revealed)
    return (
      <div className="fd-selftest-layer" aria-hidden={false}>
        {slots.map(({ step, index }) => {
          const left = (step.box.x + s.scrollX) * zoom - SLOT_PAD
          const top = (step.box.y + s.scrollY) * zoom - SLOT_PAD
          const width = step.box.w * zoom + SLOT_PAD * 2
          const height = step.box.h * zoom + SLOT_PAD * 2
          if (left > s.width || top > s.height || left + width < 0 || top + height < 0) return null
          const isNext = index === view.revealed
          return (
            <div
              key={step.ids[0]}
              className={`fd-selftest-slot${isNext ? ' is-next' : ''}`}
              data-step={index + 1}
              style={{ left, top, width, height }}
            >
              {isNext ? (
                <button type="button" className="fd-selftest-peek" title="揭开这一步" onClick={onNext}>
                  揭开第 {index + 1} 步
                </button>
              ) : null}
            </div>
          )
        })}
      </div>
    )
  }
)

export function SelfTestBar(props: {
  view: SelfTestView | null
  onNext(): void
  onRevealAll(): void
  onRemask(): void
  onStop(): void
  /** 全部揭开后自评，记进复习排期 */
  onRate?(rating: Rating): void
  /** 卡住时要一级提示；hintLevel 是这一步已经要过几级 */
  onHint?(): void
  hintLevel?: number
  /** 今日复习还剩几道（不含这一道） */
  reviewLeft?: number
}) {
  const { view, onNext, onRevealAll, onRemask, onStop, onRate, onHint, hintLevel = 0, reviewLeft = 0 } = props
  if (!view) return null
  const total = view.steps.length
  const done = view.revealed >= total
  return (
    <div className="fd-selftest-bar" role="status" aria-live="polite">
      <span className="fd-selftest-label">
        自测「{titleWithoutTopics(view.title) || view.title}」
        <span className="fd-selftest-progress">{done ? `${total} 步已全部揭开` : `已揭开 ${view.revealed}/${total} 步`}</span>
        {reviewLeft ? <span className="fd-selftest-progress">今日复习还剩 {reviewLeft} 道</span> : null}
      </span>
      {done ? (
        <>
          {onRate ? (
            <span className="fd-selftest-rate" role="group" aria-label="这题做得怎么样">
              {RATINGS.map((rating) => (
                <button key={rating} type="button" data-rating={rating} onClick={() => onRate(rating)} title="记进这道题的复习排期">
                  {RATING_LABELS[rating]}
                </button>
              ))}
            </span>
          ) : null}
          <button type="button" onClick={onRemask} title="把这张卡片里的讲解重新遮住，再做一遍">重新遮住</button>
        </>
      ) : (
        <>
          <button type="button" className="fd-selftest-primary" onClick={onNext} title="先自己写出这一步，再揭开对照">
            揭开下一步
          </button>
          {onHint ? (
            <button
              type="button"
              className="fd-selftest-hint"
              disabled={hintLevel >= MAX_HINT_LEVEL}
              onClick={onHint}
              title="让代理在卡片右边写一条提示，不揭答案；一级比一级具体，会调用模型"
            >
              {hintLevel >= MAX_HINT_LEVEL ? '提示已用完' : `给点提示 ${hintLevel + 1}/${MAX_HINT_LEVEL}`}
            </button>
          ) : null}
          <button type="button" onClick={onRevealAll}>全部揭开</button>
        </>
      )}
      <button type="button" onClick={onStop} title="结束自测，讲解全部恢复显示">结束</button>
    </div>
  )
}
