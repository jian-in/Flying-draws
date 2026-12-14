// 自测模式：把一张题目卡片里代理写的讲解遮住，一步步揭开。
// 遮法和作者筛选相同：只改画面上的透明度和锁定，记在 hidden 里，存盘、截图和代理读画布时都按原样还原，画板文件不变。
import { useCallback, useRef, useState, type MutableRefObject } from 'react'
import { CaptureUpdateAction } from '@excalidraw/excalidraw'
import type { Api, HiddenMap, SceneEl } from './canvas/types'
import { showElements, unmaskElements } from './canvas/scene'
import { selfTestSteps, selfTestTitle, syncSelfTest, type SelfTestElement, type SelfTestStep } from './selfTest'

export interface SelfTestView {
  frameId: string
  title: string
  steps: SelfTestStep[]
  revealed: number
}

export interface SelfTestControl {
  view: SelfTestView | null
  /** 开始自测；卡片不在或里面没有讲解时返回 false，quiet 时不弹提示（连着复习时由调用方跳到下一张） */
  start(frameId: string, quiet?: boolean): boolean
  next(): void
  revealAll(): void
  remask(): void
  stop(): void
  /** 换画板、打开文件、重置画布时调用：只丢掉自测状态，场景由调用方自己还原 */
  reset(): void
  /** 画布元素变了以后调用：同步删掉的步骤和框的位置 */
  sync(): void
}

const digest = (s: SelfTestView | null): string =>
  s ? `${s.frameId}|${s.revealed}|${s.steps.map((st) => `${st.ids.join(',')}@${Math.round(st.box.x)},${Math.round(st.box.y)},${Math.round(st.box.w)},${Math.round(st.box.h)}`).join(';')}` : ''

export function useSelfTest(opts: {
  api: Api | null
  hiddenRef: MutableRefObject<HiddenMap>
  /** 按当前作者筛选和 pinned 重新遮一遍 */
  reapply(): void
  /** 作者筛选不是「全部」时切回「全部」，不然揭开的步骤仍被筛选遮着 */
  showAllAuthors(): void
  notify(text: string): void
}): SelfTestControl {
  const { api, hiddenRef, reapply, showAllAuthors, notify } = opts
  const [view, setView] = useState<SelfTestView | null>(null)
  const stateRef = useRef<SelfTestView | null>(null)
  const lastDigestRef = useRef('')

  const publish = useCallback((next: SelfTestView | null) => {
    stateRef.current = next
    const d = digest(next)
    if (d === lastDigestRef.current) return
    lastDigestRef.current = d
    setView(next)
  }, [])

  const pinned = useCallback((): Set<string> => {
    const hidden = hiddenRef.current
    if (!hidden.pinned) hidden.pinned = new Set()
    return hidden.pinned
  }, [hiddenRef])

  const pinRemaining = useCallback((s: SelfTestView) => {
    const set = pinned()
    set.clear()
    for (const step of s.steps.slice(s.revealed)) for (const id of step.ids) set.add(id)
  }, [pinned])

  const sceneNow = useCallback((): SelfTestElement[] => {
    if (!api) return []
    return unmaskElements(api.getSceneElementsIncludingDeleted(), hiddenRef.current) as unknown as SelfTestElement[]
  }, [api, hiddenRef])

  const start = useCallback((frameId: string, quiet = false): boolean => {
    if (!api) return false
    const elements = sceneNow()
    const steps = selfTestSteps(elements, frameId)
    if (!steps.length) {
      if (!quiet) notify('这张卡片里还没有讲解可以遮住，先让代理讲一遍')
      return false
    }
    showAllAuthors()
    // 取消选中：从题册跳过来时卡片是选中的，属性面板会挡在画布左边，也方便直接动笔
    api.updateScene({ appState: { selectedElementIds: {}, selectedGroupIds: {} }, captureUpdate: CaptureUpdateAction.NEVER })
    const next = { frameId, title: selfTestTitle(elements, frameId), steps, revealed: 0 }
    pinRemaining(next)
    publish(next)
    reapply()
    return true
  }, [api, sceneNow, notify, showAllAuthors, pinRemaining, publish, reapply])

  const remask = useCallback(() => {
    const s = stateRef.current
    if (!s) return
    start(s.frameId)
  }, [start])

  const next = useCallback(() => {
    const s = stateRef.current
    if (!api || !s || s.revealed >= s.steps.length) return
    const step = s.steps[s.revealed]
    const updated = { ...s, revealed: s.revealed + 1 }
    pinRemaining(updated)
    publish(updated)
    reapply()
    const ids = new Set(step.ids)
    showElements(api, api.getSceneElements().filter((el: SceneEl) => ids.has(el.id)), false)
  }, [api, pinRemaining, publish, reapply])

  const revealAll = useCallback(() => {
    const s = stateRef.current
    if (!s) return
    const updated = { ...s, revealed: s.steps.length }
    pinRemaining(updated)
    publish(updated)
    reapply()
  }, [pinRemaining, publish, reapply])

  const stop = useCallback(() => {
    if (!stateRef.current) return
    pinned().clear()
    publish(null)
    reapply()
  }, [pinned, publish, reapply])

  const reset = useCallback(() => {
    hiddenRef.current.pinned?.clear()
    publish(null)
  }, [hiddenRef, publish])

  const sync = useCallback(() => {
    const s = stateRef.current
    if (!api || !s) return
    const synced = syncSelfTest(api.getSceneElementsIncludingDeleted() as unknown as SelfTestElement[], s.frameId, s.steps, s.revealed)
    if (!synced || !synced.steps.length) {
      pinned().clear()
      publish(null)
      reapply()
      notify(synced ? '卡片里的讲解都被删掉了，自测已结束' : '题目卡片被删掉了，自测已结束')
      return
    }
    const updated = { ...s, ...synced }
    // 删掉的元素不再记在 pinned 里；没删的照旧遮着，不用重新遮一遍
    pinRemaining(updated)
    publish(updated)
  }, [api, pinned, pinRemaining, publish, reapply, notify])

  return { view, start, next, revealAll, remask, stop, reset, sync }
}
