import { isFormulaElement } from '../../../shared/mathFollowUp.ts'
import type { Api } from './types'

type CanvasFiles = ReturnType<Api['getFiles']>
type ImageRef = Parameters<typeof isFormulaElement>[0] & { fileId?: string | null }
const PNG_DATA_URL = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/i
const SVG_DATA_URL = 'data:image/svg+xml;base64,'

/** 保留原 PNG 像素。Excalidraw 在深色主题下给 SVG 用笔迹的滤镜。 */
export function mathPngAsSvg(dataURL: string): string | null {
  const png = PNG_DATA_URL.exec(dataURL)?.[1]
  if (!png || png.length < 32) return null
  // PNG 的签名和 IHDR 宽高都在开头，不需要解码整张旧图片。
  const header = atob(png.slice(0, 32))
  if (header.length < 24 || !header.startsWith('\x89PNG\r\n\x1a\n') || header.slice(12, 16) !== 'IHDR') return null
  const dimensions = new DataView(Uint8Array.from(header, (ch) => ch.charCodeAt(0)).buffer)
  const width = dimensions.getUint32(16)
  const height = dimensions.getUint32(20)
  if (!width || !height) return null
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><image width="${width}" height="${height}" href="data:image/png;base64,${png}"/></svg>`
  return SVG_DATA_URL + btoa(svg)
}

/** 在载入时转换旧公式文件，保留元素、fileId、尺寸及文件时间戳。 */
export function prepareFormulaFiles(elements: readonly ImageRef[], files: CanvasFiles): CanvasFiles {
  const formulaIds = new Set<string>()
  const otherImageIds = new Set<string>()
  for (const el of elements) {
    if (el.type !== 'image' || el.isDeleted || !el.fileId) continue
    const refs = isFormulaElement(el) ? formulaIds : otherImageIds
    refs.add(el.fileId)
  }
  let prepared = files
  for (const id of formulaIds) {
    const file = files[id]
    // 同一份文件如果也用于普通图片，保留普通图片的深色显示方式。
    if (file?.mimeType !== 'image/png' || otherImageIds.has(id)) continue
    const dataURL = mathPngAsSvg(file.dataURL)
    if (!dataURL) continue
    if (prepared === files) prepared = { ...files }
    prepared[id] = { ...file, mimeType: 'image/svg+xml', dataURL: dataURL as typeof file.dataURL }
  }
  return prepared
}
