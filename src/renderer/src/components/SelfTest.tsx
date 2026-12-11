// 自测模式的界面：画布上标出还没揭开的步骤在哪（虚线框，下一步可以直接点开），顶部一条进度和操作。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { Api } from '../canvas/types'
import type { SelfTestView } from '../useSelfTest'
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
}) {
  const { view, onNext, onRevealAll, onRemask, onStop } = props
  if (!view) return null
  const total = view.steps.length
  const done = view.revealed >= total
  return (
    <div className="fd-selftest-bar" role="status" aria-live="polite">
      <span className="fd-selftest-label">
        自测「{view.title}」
        <span className="fd-selftest-progress">{done ? `${total} 步已全部揭开` : `已揭开 ${view.revealed}/${total} 步`}</span>
      </span>
      {done ? (
        <button type="button" onClick={onRemask} title="把这张卡片里的讲解重新遮住，再做一遍">重新遮住</button>
      ) : (
        <>
          <button type="button" className="fd-selftest-primary" onClick={onNext} title="先自己写出这一步，再揭开对照">
            揭开下一步
          </button>
          <button type="button" onClick={onRevealAll}>全部揭开</button>
        </>
      )}
      <button type="button" onClick={onStop} title="结束自测，讲解全部恢复显示">结束</button>
    </div>
  )
}
