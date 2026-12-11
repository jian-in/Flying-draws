import { FRAME_REF_PREFIX } from './canvasPlan.ts'
import type { Bbox } from './geometry.ts'

export interface CanvasReadScope {
  frame?: string
  region?: Bbox
}

type FrameRef = { id: string; ref?: string; label?: string | null }

// F 编号优先于同名元素 ID，id: 前缀明确要求按元素 ID 查找。
export function frameMatches<T extends FrameRef>(frames: readonly T[], key: string): T[] {
  if (key.startsWith(FRAME_REF_PREFIX)) {
    const ref = key.slice(FRAME_REF_PREFIX.length).trim()
    return frames.filter((frame) => frame.ref === ref).slice(0, 1)
  }
  const byId = () => frames.find((frame) => frame.id === key)
  const byRef = () => frames.find((frame) => frame.ref === key)
  const hit = /^F\d+$/.test(key) ? (byId() ?? byRef()) : (byRef() ?? byId())
  return hit ? [hit] : frames.filter((frame) => frame.label === key)
}

export function readFrame<T extends FrameRef>(frames: readonly T[], key: string): T {
  const matches = frameMatches(frames, key.trim())
  if (matches.length !== 1) {
    throw new Error(matches.length ? `有多张题目卡片标题为「${key}」，请用 F 编号。` : `找不到题目卡片「${key}」。`)
  }
  return matches[0]
}
