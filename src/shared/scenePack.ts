/**
 * 页面交给主进程存盘的画面。图片放上画布后不会再变，却占了画板文件的九成以上，
 * 所以只带主进程还没有的；主进程用手上的补齐后，写出来的仍是带全部图片的 .excalidraw。
 */
export interface ScenePack {
  /** .excalidraw 内容，不含 files 和 flyingdraws */
  json: string
  /** 画面用到、主进程还没有的图片 */
  files: Record<string, { mimeType?: string; dataURL?: string }>
  /** 页面手上的图片都在 files 里了：再缺也只能缺着，不用重要 */
  complete?: boolean
}
