// agent 发来的 add_image / add_math 先在这里变成「带尺寸的图片数据」，planOps 只管摆位置。
// add_math 的排版要用页面里的 KaTeX 和字体，由调用方注入 renderMath（主进程里是发给页面的 rpc）。
// 纯函数加一个注入的异步依赖，不依赖 Electron，单元测试直接跑。
import { createHash } from 'node:crypto'
import { parseImageBytesSize, parseSvgTextSize } from './imageSize.ts'
import { OpsError, type AddImageOp, type AddMathOp, type DrawOp, type ImageSource } from './ops.ts'
import { AGENT_FONT_SIZE, KAI_FONTS } from '../shared/agentText.ts'
import type { MathRenderer, MathRenderRequest, MathRenderResult } from '../shared/canvasPlan.ts'

export type { MathRenderer, MathRenderRequest, MathRenderResult }

export const MAX_IMAGE_BYTES = 3 * 1024 * 1024 // 单张图片解码后的大小上限
export const MAX_MATH_PER_CALL = 60
export const MAX_LATEX_LENGTH = 4000
export const MAX_IMAGE_DISPLAY = 1200 // 没给宽高时，画布上的默认尺寸最长边不超过这么多
export const DEFAULT_MATH_FONT_SIZE = AGENT_FONT_SIZE
export const DEFAULT_MATH_COLOR = '#1e1e1e'

const COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

const fileIdOf = (dataURL: string): string => createHash('sha1').update(dataURL).digest('hex')

// 按文件头认格式，不信 agent 自己说的 mime_type
function sniffMime(buf: Buffer): string | null {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6 && buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  const head = buf.subarray(0, 2048).toString('utf8').replace(/^﻿/, '').trimStart()
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg\b/i.test(head)) return 'image/svg+xml'
  return null
}

function fitDefault(size: { w: number; h: number }): { w: number; h: number } {
  const longest = Math.max(size.w, size.h)
  if (longest <= MAX_IMAGE_DISPLAY) return size
  const k = MAX_IMAGE_DISPLAY / longest
  return { w: Math.max(1, Math.round(size.w * k)), h: Math.max(1, Math.round(size.h * k)) }
}

function svgSource(svg: string, where: string): ImageSource {
  const bytes = Buffer.from(svg, 'utf8')
  if (bytes.length > MAX_IMAGE_BYTES) throw new OpsError(`${where}: the image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`)
  if (sniffMime(bytes) !== 'image/svg+xml') throw new OpsError(`${where}: "svg" must be SVG markup that starts with <svg`)
  const size = parseSvgTextSize(svg)
  if (!size) throw new OpsError(`${where}: the SVG needs width and height, or a viewBox, on its <svg> tag`)
  const dataURL = `data:image/svg+xml;base64,${bytes.toString('base64')}`
  return { dataURL, mimeType: 'image/svg+xml', fileId: fileIdOf(dataURL), ...fitDefault(size) }
}

function dataSource(raw: string, where: string): ImageSource {
  let payload = raw.trim()
  const comma = payload.indexOf(',')
  if (payload.startsWith('data:')) {
    if (comma < 0 || !/;base64$/i.test(payload.slice(0, comma))) throw new OpsError(`${where}: "data" must be base64 (a data URL needs ";base64,")`)
    payload = payload.slice(comma + 1)
  }
  payload = payload.replace(/\s+/g, '')
  if (!payload || !BASE64_RE.test(payload)) throw new OpsError(`${where}: "data" is not valid base64`)
  if (payload.length * 0.75 > MAX_IMAGE_BYTES + 4) throw new OpsError(`${where}: the image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`)
  const bytes = Buffer.from(payload, 'base64')
  const mimeType = sniffMime(bytes)
  if (!mimeType) throw new OpsError(`${where}: unsupported image format; use PNG, JPEG, WebP, GIF or SVG`)
  if (mimeType === 'image/svg+xml') return svgSource(bytes.toString('utf8'), where)
  const size = parseImageBytesSize(bytes)
  if (!size) throw new OpsError(`${where}: could not read the image size; the file may be damaged`)
  const dataURL = `data:${mimeType};base64,${bytes.toString('base64')}`
  return { dataURL, mimeType, fileId: fileIdOf(dataURL), ...fitDefault(size) }
}

/** 代理手写的 SVG 没指定字体时，中文会掉到浏览器默认的宋体：补上楷体 */
const withKai = (svg: string): string =>
  svg.includes('<text') && !/font-family/i.test(svg) ? svg.replace(/<svg\b/i, `<svg font-family="${KAI_FONTS.replaceAll('"', '&quot;')}, serif"`) : svg

function imageSource(op: AddImageOp, where: string): ImageSource {
  const given = [op.svg, op.data].filter((v) => v !== undefined && v !== null)
  if (given.length !== 1) throw new OpsError(`${where}: add_image needs exactly one of "svg", "data" or "path"`)
  if (op.svg !== undefined && op.svg !== null) {
    if (typeof op.svg !== 'string' || !op.svg.trim()) throw new OpsError(`${where}: "svg" must be SVG markup`)
    return svgSource(withKai(op.svg.trim()), where)
  }
  if (typeof op.data !== 'string') throw new OpsError(`${where}: "data" must be a base64 string`)
  return dataSource(op.data, where)
}

function mathRequest(op: AddMathOp, where: string): MathRenderRequest {
  const latex = typeof op.latex === 'string' ? op.latex.trim() : ''
  if (!latex) throw new OpsError(`${where}: add_math needs "latex"`)
  if (latex.length > MAX_LATEX_LENGTH) throw new OpsError(`${where}: "latex" is longer than ${MAX_LATEX_LENGTH} characters; split it into several add_math`)
  if (op.display !== undefined && typeof op.display !== 'boolean') throw new OpsError(`${where}: "display" must be true or false`)
  const fontSize = op.font_size ?? DEFAULT_MATH_FONT_SIZE
  if (typeof fontSize !== 'number' || !Number.isFinite(fontSize) || fontSize < 8 || fontSize > 120) {
    throw new OpsError(`${where}: "font_size" must be a number between 8 and 120`)
  }
  const color = op.color ?? DEFAULT_MATH_COLOR
  if (typeof color !== 'string' || !COLOR_RE.test(color)) throw new OpsError(`${where}: "color" must be a hex color like "#1e1e1e"`)
  return { latex, display: op.display ?? true, fontSize, color: color.toLowerCase() }
}

/**
 * 把 add_image 的 svg / data 换成 source，把排版后的 add_math 换成带 source 的 add_image。
 * 其他指令原样返回。数据有问题时抛 OpsError，调用方按「指令无效」回给 agent。
 */
export async function resolveImageOps(ops: readonly DrawOp[], renderMath: MathRenderer): Promise<DrawOp[]> {
  const out: DrawOp[] = [...ops]
  const mathAt: number[] = []
  const requests: MathRenderRequest[] = []
  ops.forEach((op, i) => {
    if (!op || typeof op !== 'object') return
    const where = `ops[${i}]`
    if (op.op === 'add_image') {
      const { svg: _svg, data: _data, mime_type: _mime, plot, ...rest } = op
      out[i] = { ...rest, source: { ...imageSource(op, where), ...(plot === true ? { plot } : {}) } }
    } else if (op.op === 'add_math') {
      requests.push(mathRequest(op, where))
      mathAt.push(i)
    }
  })
  if (!requests.length) return out
  if (requests.length > MAX_MATH_PER_CALL) throw new OpsError(`one call can typeset at most ${MAX_MATH_PER_CALL} formulas; split the ops into several calls`)
  const results = await renderMath(requests)
  if (!Array.isArray(results) || results.length !== requests.length) throw new Error('the canvas did not typeset every formula')
  results.forEach((res, k) => {
    const i = mathAt[k]
    const where = `ops[${i}]`
    if (!res || res.ok !== true) throw new OpsError(`${where}: ${res && res.ok === false ? res.error : 'the formula could not be typeset'}`)
    const { width, height, dataURL } = res
    const mimeType = typeof dataURL === 'string' ? /^data:(image\/(?:png|svg\+xml));base64,/.exec(dataURL)?.[1] : undefined
    if (!mimeType) throw new Error(`${where}: the canvas returned an invalid formula image`)
    if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) throw new Error(`${where}: the canvas returned an invalid formula size`)
    const op = ops[i] as AddMathOp
    out[i] = {
      op: 'add_image',
      ...(op.id !== undefined ? { id: op.id } : {}),
      ...(op.x !== undefined ? { x: op.x } : {}),
      ...(op.y !== undefined ? { y: op.y } : {}),
      ...(op.near !== undefined ? { near: op.near } : {}),
      ...(op.side !== undefined ? { side: op.side } : {}),
      ...(op.gap !== undefined ? { gap: op.gap } : {}),
      source: { dataURL, mimeType, fileId: fileIdOf(dataURL), w: width, h: height, math: requests[k].latex, ...(op.grade ? { grade: true as const } : {}) }
    }
  })
  return out
}
