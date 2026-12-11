// 模考：从题册里挑几道讲过的题，把讲解全部遮住、计时，交卷后一起揭开，逐题自评，出一份报告。
// 遮法和自测相同（hidden.pinned），只改画面，不改画板文件。
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { CaptureUpdateAction } from '@excalidraw/excalidraw'
import type { Api, HiddenMap } from './canvas/types'
import { unmaskElements } from './canvas/scene'
import { selfTestSteps, type SelfTestElement } from './selfTest'
import type { Rating } from '../../shared/study.ts'

export interface MockExamCard {
  frameId: string
  ref: string
  title: string
  topics: string[]
}

export interface MockExamView {
  phase: 'running' | 'report'
  cards: MockExamCard[]
  current: number
  /** 每道题停留的秒数（不含正在做的这一段） */
  seconds: number[]
  ratings: (Rating | null)[]
  /** 正在做的这道题从什么时候开始计时 */
  since: number
}

export interface MockExamControl {
  view: MockExamView | null
  start(cards: MockExamCard[]): void
  goto(index: number): void
  submit(): void
  rate(index: number, rating: Rating): void
  close(): void
  /** 换画板、打开文件、重置画布时调用：只丢掉状态，场景由调用方自己还原 */
  reset(): void
}

export function useMockExam(opts: {
  api: Api | null
  hiddenRef: MutableRefObject<HiddenMap>
  reapply(): void
  showAllAuthors(): void
  focus(frameId: string): void
  notify(text: string): void
}): MockExamControl {
  const { api, hiddenRef, reapply, showAllAuthors, focus, notify } = opts
  const [view, setView] = useState<MockExamView | null>(null)
  const stateRef = useRef<MockExamView | null>(null)
  const publish = useCallback((next: MockExamView | null) => {
    stateRef.current = next
    setView(next)
  }, [])

  const pinned = useCallback((): Set<string> => {
    const hidden = hiddenRef.current
    if (!hidden.pinned) hidden.pinned = new Set()
    return hidden.pinned
  }, [hiddenRef])

  const start = useCallback((cards: MockExamCard[]) => {
    if (!api || !cards.length) return
    const elements = unmaskElements(api.getSceneElementsIncludingDeleted(), hiddenRef.current) as unknown as SelfTestElement[]
    const set = pinned()
    set.clear()
    const usable = cards.filter((card) => {
      const steps = selfTestSteps(elements, card.frameId)
      for (const step of steps) for (const id of step.ids) set.add(id)
      return steps.length > 0
    })
    if (!usable.length) {
      notify('选中的题里还没有讲解可以遮住，先让代理讲一遍')
      return
    }
    showAllAuthors()
    api.updateScene({ appState: { selectedElementIds: {}, selectedGroupIds: {} }, captureUpdate: CaptureUpdateAction.NEVER })
    publish({ phase: 'running', cards: usable, current: 0, seconds: usable.map(() => 0), ratings: usable.map(() => null), since: Date.now() })
    reapply()
    focus(usable[0].frameId)
  }, [api, hiddenRef, pinned, notify, showAllAuthors, publish, reapply, focus])

  // 把正在做的这一段时间记到当前这道题上
  const settle = (s: MockExamView, now: number): number[] => s.seconds.map((v, i) => (i === s.current ? v + (now - s.since) / 1000 : v))

  const goto = useCallback((index: number) => {
    const s = stateRef.current
    if (!s || s.phase !== 'running' || index < 0 || index >= s.cards.length || index === s.current) return
    const now = Date.now()
    publish({ ...s, seconds: settle(s, now), current: index, since: now })
    focus(s.cards[index].frameId)
  }, [publish, focus])

  const submit = useCallback(() => {
    const s = stateRef.current
    if (!s || s.phase !== 'running') return
    pinned().clear()
    publish({ ...s, phase: 'report', seconds: settle(s, Date.now()) })
    reapply()
  }, [pinned, publish, reapply])

  const rate = useCallback((index: number, rating: Rating) => {
    const s = stateRef.current
    if (!s || s.phase !== 'report') return
    publish({ ...s, ratings: s.ratings.map((r, i) => (i === index ? rating : r)) })
  }, [publish])

  const close = useCallback(() => {
    const s = stateRef.current
    if (!s) return
    if (s.phase === 'running') {
      pinned().clear()
      reapply()
    }
    publish(null)
  }, [pinned, publish, reapply])

  const reset = useCallback(() => {
    if (stateRef.current?.phase === 'running') hiddenRef.current.pinned?.clear()
    publish(null)
  }, [hiddenRef, publish])

  return { view, start, goto, submit, rate, close, reset }
}

/** 模考进行中每秒刷新一次的计时 */
export function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}
