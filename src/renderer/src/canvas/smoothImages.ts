// Excalidraw 把图片按当前缩放画进每个元素的缓存画布，用的是浏览器默认的 imageSmoothingQuality = 'low'：
// 只在相邻 4 个像素之间插值，图片缩到一半以下时会整行跳过像素，公式里 = − 这类 1～2 像素的细横线会直接消失，
// 截图里的细线和小字也一样。Excalidraw 自己从不设这个属性，这里把新拿到的 2D 上下文默认改成 'high'
// （缩小时走 mipmap），不改变它显式关掉插值的地方。
const PATCHED = Symbol.for('flyingdraws.smoothImageScaling')

export function preferSmoothImageScaling(): void {
  const proto = HTMLCanvasElement.prototype as HTMLCanvasElement & { [PATCHED]?: true }
  if (proto[PATCHED]) return
  const original = proto.getContext
  proto.getContext = function (this: HTMLCanvasElement, contextId: string, options?: unknown) {
    const ctx = (original as (id: string, opts?: unknown) => RenderingContext | null).call(this, contextId, options)
    if (contextId === '2d' && ctx && 'imageSmoothingQuality' in ctx) {
      ;(ctx as CanvasRenderingContext2D).imageSmoothingQuality = 'high'
    }
    return ctx
  } as typeof proto.getContext
  proto[PATCHED] = true
}
