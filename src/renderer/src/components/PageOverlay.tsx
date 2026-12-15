// 编程模式画在画布上面的标注，不进画板内容：圈到页面截图上的哪个元素、写在哪一行；选中截图时标出每块是哪个组件。
// 圈到了什么由主进程认，和发给代理的是同一份结果。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { describeElement, elementName, shortSource, type PageElement, type PageHit, type PageMark } from '../../../shared/codeMode'
import type { ImageSourceMeta } from '../../../shared/agent'
import { elementsVersion, userIsBusy } from '../canvas/scene'
import type { Api, SceneEl } from '../canvas/types'
import './PageOverlay.css'

export interface PageOverlayHandle {
  scheduleDraw(): void
}

const COLORS = ['#1971c2', '#2f9e44', '#e8590c', '#9c36b5', '#0c8599', '#c2255c']
const MAX_OUTLINES = 40
/** 缩得比这还小时字比图大，标注先收起来 */
const MIN_ZOOM = 0.4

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

export const PageOverlay = forwardRef<PageOverlayHandle, { api: Api | null; selected: string | null }>(function PageOverlay({ api, selected }, ref) {
  const [, setTick] = useState(0)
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

  if (!api || api.getAppState().zoom.value < MIN_ZOOM) return null
  const elements = api.getSceneElements()
  const s = api.getAppState()
  const zoom = s.zoom.value
  const left = (x: number) => (x + s.scrollX) * zoom
  const top = (y: number) => (y + s.scrollY) * zoom
  const image = selected ? elements.find((el) => el.id === selected) : undefined
  const page = image && !image.angle && !(image as { crop?: unknown }).crop ? pageOf(image) : null
  const scale = image && page ? image.width / page.meta.naturalWidth : 1
  const outlines = page ? outlinesOf(page.mark, page.meta) : []
  // 同一个组件一种颜色，按出现的先后轮着用
  const names = [...new Set(outlines.map((el) => el.component!))]
  const colorOf = (name: string) => COLORS[names.indexOf(name) % COLORS.length]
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
      {hits.map(({ image: on, by, box, elements: found }) => {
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
