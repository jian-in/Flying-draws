// 读一张图片的宽高只要 data URL 的开头：PNG / GIF / WebP 在前几十个字节，SVG 在开头的标签里，
// JPEG 可能排在 64 KB 的 EXIF 后面。
export function imageHeaderChars(mediaType: string): number {
  const type = mediaType.toLowerCase()
  if (type.includes('image/svg+xml')) return 8192
  return type.includes('image/jpeg') || type.includes('image/jpg') ? 96_000 : 128
}

/** 只留读宽高用得上的开头。给语义层的画面不用带整张图，题图多的画板才不至于一发就是几十 MB */
export function imageHeader(dataURL: string): string {
  const comma = dataURL.indexOf(',')
  return comma < 0 ? dataURL : dataURL.slice(0, comma + 1 + imageHeaderChars(dataURL.slice(0, comma)))
}

/** 一组图片各自只留开头 */
export function imageHeaders<T extends { dataURL?: string }>(files: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(Object.entries(files).map(([id, file]) => [id, file.dataURL ? { ...file, dataURL: imageHeader(file.dataURL) } : file]))
}
