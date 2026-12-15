// 编程模式画在画布上面的标注，不进画板内容：圈到页面截图上的哪个元素、写在哪一行；选中截图时标出每块是哪个组件。
// 圈到了什么由主进程认，和发给代理的是同一份结果。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { describeElement, elementName, shortSource, type PageElement, type PageHit, type PageMark } from '../../../shared/codeMode'
import type { ImageSourceMeta } from '../../../shared/agent'
import { pointAt, reviewedShot, setOpinion, shownOpinions, usePointed } from '../canvas/pageShots'
import { elementsVersion, userIsBusy } from '../canvas/scene'
import type { Api, SceneEl } from '../canvas/types'
import './PageOverlay.css'

export interface PageOverlayHandle {
  scheduleDraw(): void
}

const COLORS = ['#1971c2', '#2f9e44', '#e8590c', '#9c36b5', '#0c8599', '#c2255c']
const MAX_OUTLINES = 40
/** 缩得比这还小时字比图大，标注先收起来；钉子小，晚一点再收 */
const MIN_ZOOM = 0.4
const MIN_PIN_ZOOM = 0.25
const PIN = 21

const pageOf = (el: SceneEl): { mark: PageMark; meta: ImageSourceMeta } | null => {
  const fd = el.customData?.flyingdraws as { page?: PageMark; imageMeta?: ImageSourceMeta } | undefined
  return el.type === 'image' && !el.isDeleted && fd?.page?.elements?.length && fd.imageMeta ? { mark: fd.page, meta: fd.imageMeta } : null
}

const tagText = ([first, ...rest]: PageElement[]): string =>
  `${elementName(first)}${rest.length ? ` 等 ${rest.length + 1} 处` : ''}${first.source ? ` · ${shortSource(first.source)}` : ''}`

/** 标注大概多宽：汉字约 13 像素，字母数字约 8 像素，加两边的留白 */
const widthOf = (text: string): number => [...text].reduce((sum, ch) => sum + (ch > '\u2e7f' ? 13 : 8), 22)

/** 组件轮廓：铺满整页的外壳、和外层重合的不画 */
function outlinesOf(mark: PageMark, meta: ImageSourceMeta): PageElement[] {
  const whole = meta.naturalWidth * meta.naturalHeight
  const seen = new Set<string>()
  return mark.elements.filter((el) => {
    if (!el.root || !el.component || el.w * el.h > whole * 0.85) return false
    const key = [el.x, el.y, el.w, el.h].join()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, MAX_OUTLINES)
}

/** 滚轮落在钉子上时交还给画布，不然停在上面就缩放不了 */
const passWheel = (e: React.WheelEvent) => {
  document.querySelector('.fd-canvas canvas.interactive')?.dispatchEvent(new WheelEvent('wheel', e.nativeEvent))
}

export const PageOverlay = forwardRef<PageOverlayHandle, {
  api: Api | null
  selected: string | null
  /** 左边正列着意见：在那张截图上钉编号 */
  reviewing: boolean
}>(function PageOverlay({ api, selected, reviewing }, ref) {
  const [, setTick] = useState(0)
  const pointed = usePointed()
  const rafRef = useRef<number | null>(null)
  const [hits, setHits] = useState<PageHit[]>([])
  const askedRef = useRef(-1)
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

  // 画面变了就重新认一遍；正画着的那一笔还没成形，等松笔再认
  useEffect(() => {
    if (!api || userIsBusy(api)) return
    const live = api.getSceneElements()
    const version = elementsVersion(live)
    if (version === askedRef.current) return
    askedRef.current = version
    if (!live.some(pageOf)) return setHits([])
    void window.flyingdraws.page.hits(live).then((next) => { if (askedRef.current === version) setHits(next) }).catch(() => undefined)
  })

  if (!api || api.getAppState().zoom.value < MIN_PIN_ZOOM) return null
  const elements = api.getSceneElements()
  const s = api.getAppState()
  const zoom = s.zoom.value
  const left = (x: number) => (x + s.scrollX) * zoom
  const top = (y: number) => (y + s.scrollY) * zoom
  const image = selected ? elements.find((el) => el.id === selected) : undefined
  const roomy = zoom >= MIN_ZOOM
  const page = roomy && image && !image.angle && !(image as { crop?: unknown }).crop ? pageOf(image) : null
  const scale = image && page ? image.width / page.meta.naturalWidth : 1
  const outlines = page ? outlinesOf(page.mark, page.meta) : []
  // 同一个组件一种颜色，按出现的先后轮着用
  const names = [...new Set(outlines.map((el) => el.component!))]
  const colorOf = (name: string) => COLORS[names.indexOf(name) % COLORS.length]

  const shot = reviewing ? reviewedShot(elements, selected) : null
  const board = shot ? elements.find((el) => el.id === shot.id) : undefined
  const upright = board && !board.angle && !(board as { crop?: unknown }).crop
  const ratio = board && shot ? board.width / shot.meta.naturalWidth : 1
  const place = ({ x, y, w, h }: { x: number; y: number; w: number; h: number }) =>
    ({ left: left(board!.x + x * ratio), top: top(board!.y + y * ratio), width: w * ratio * zoom, height: h * ratio * zoom })
  const opinions = shot && upright ? shownOpinions(shot.page) : []
  const pins: { id: string; n: number; picked: boolean; title: string; left: number; top: number }[] = []
  opinions.forEach((o, i) => {
    if (!o.boxes.length) return
    const at = place(o.boxes[0])
    // 站在元素左边，不盖住它；贴着图片左边没地方时才压进来。同一个地方有两条就往下排
    const pin = {
      id: o.id, n: i + 1, picked: Boolean(o.picked), title: `${o.title}\n${o.why}\n${o.fix}`,
      left: Math.max(at.left - PIN - 3, left(board!.x) + 2), top: Math.max(at.top + Math.min(at.height, 26) / 2 - PIN / 2, top(board!.y) + 2)
    }
    while (pins.some((other) => Math.abs(other.left - pin.left) < PIN && Math.abs(other.top - pin.top) < PIN)) pin.top += PIN + 1
    pins.push(pin)
  })
  // 拿着画笔时钉子不挡着
  const clickable = s.activeTool.type === 'selection'
  return (
    <div className="fd-page-layer" aria-hidden="true">
      {image ? outlines.map((el, i) => (
        <div
          key={i} className="fd-page-outline"
          style={{ left: left(image.x + el.x * scale), top: top(image.y + el.y * scale), width: el.w * scale * zoom, height: el.h * scale * zoom, borderColor: colorOf(el.component!) }}
        >
          <span style={{ background: colorOf(el.component!) }}>{el.component}</span>
        </div>
      )) : null}
      {opinions.find((o) => o.id === pointed)?.boxes.map((box, i) => <div key={`at${i}`} className="fd-page-at" style={place(box)} />)}
      {pins.map(({ id, n, picked, title, ...at }) => (
        <button
          key={id} type="button" tabIndex={-1} className={`fd-page-pin${picked ? ' is-picked' : ''}`} title={`${title}\n${picked ? '点一下取消' : '点一下打勾'}`}
          style={{ ...at, pointerEvents: clickable ? 'auto' : 'none' }} onWheel={passWheel}
          onMouseEnter={() => pointAt(id)} onMouseLeave={() => pointAt(null)} onClick={() => setOpinion(api, shot!.id, id, { picked: !picked })}
        >{picked ? '✓' : n}</button>
      ))}
      {(roomy ? hits : []).map(({ image: on, by, box, elements: found }) => {
        const x = left(box.x + box.w) + 8
        const y = top(box.y) - 4
        if (x < 0 || y < -30 || left(box.x) > s.width || y > s.height) return null
        // 右边放不下就放到圈的下面
        const room = s.width - widthOf(tagText(found)) - 8
        const at = x <= room ? { x, y } : { x: Math.max(8, Math.min(left(box.x), room)), y: top(box.y + box.h) + 6 }
        return <span key={`${on}-${by}`} className="fd-page-tag" title={found.map(describeElement).join('\n')} style={{ left: at.x, top: at.y }}>{tagText(found)}</span>
      })}
    </div>
  )
})
