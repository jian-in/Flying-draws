import { register } from 'node:module'

const REGISTERED_KEY = Symbol.for('flyingdraws.excalidrawStub.registered')
const STUB_KEY = Symbol.for('flyingdraws.excalidrawStub')

export interface ExcalidrawStubApi {
  CaptureUpdateAction: {
    IMMEDIATELY: string
    NEVER: string
    EVENTUALLY: string
  }
  newElementWith: (el: Record<string, unknown>, updates: Record<string, unknown>) => Record<string, unknown>
  convertToExcalidrawElements: (
    skeletons: readonly Record<string, unknown>[],
    opts?: { regenerateIds?: boolean }
  ) => Record<string, unknown>[]
  exportToBlob: (opts?: Record<string, unknown>) => Promise<Blob>
  serializeAsJSON: (
    elements: readonly unknown[],
    appState: unknown,
    files: unknown,
    type: string
  ) => string
}

function defaultNewElementWith(
  el: Record<string, unknown>,
  updates: Record<string, unknown>
): Record<string, unknown> {
  const prevVersion = typeof el.version === 'number' ? el.version : 1
  const prevNonce = typeof el.versionNonce === 'number' ? el.versionNonce : 1
  return {
    ...el,
    ...updates,
    version: prevVersion + 1,
    versionNonce: prevNonce + 1
  }
}

function defaultConvertToExcalidrawElements(
  skeletons: readonly Record<string, unknown>[],
  opts?: { regenerateIds?: boolean }
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  let seq = 1
  for (const sk of skeletons) {
    // 和真实 Excalidraw 一样：frame 骨架必须带 children 数组，否则 convertToExcalidrawElements 遍历时抛错
    if ((sk.type === 'frame' || sk.type === 'magicframe') && !Array.isArray(sk.children)) {
      throw new TypeError("Cannot read properties of undefined (reading 'forEach')")
    }
    const id =
      opts?.regenerateIds === false && typeof sk.id === 'string' && sk.id
        ? sk.id
        : `gen_${seq++}`
    if (sk.type === 'text') {
      const text = String(sk.text ?? '')
      const fontSize = typeof sk.fontSize === 'number' ? sk.fontSize : 20
      const fontFamily = typeof sk.fontFamily === 'number' ? sk.fontFamily : 1
      const lines = text.split('\n')
      const maxLen = Math.max(1, ...lines.map((l) => l.length))
      const width = typeof sk.width === 'number' ? sk.width : Math.max(20, Math.round(maxLen * fontSize * 0.6))
      const height = typeof sk.height === 'number' ? sk.height : Math.round(lines.length * fontSize * 1.25)
      out.push({
        id,
        type: 'text',
        x: typeof sk.x === 'number' ? sk.x : 0,
        y: typeof sk.y === 'number' ? sk.y : 0,
        width,
        height,
        text,
        originalText: text,
        fontSize,
        fontFamily,
        strokeColor: typeof sk.strokeColor === 'string' ? sk.strokeColor : '#1e1e1e',
        backgroundColor: 'transparent',
        opacity: 100,
        version: 1,
        versionNonce: 1,
        isDeleted: false,
        containerId: null,
        boundElements: null
      })
      continue
    }

    const label = sk.label as { text?: string; fontSize?: number; fontFamily?: number; strokeColor?: string } | undefined
    const labelId = label?.text ? `${id}_lbl` : null
    const baseW = typeof sk.width === 'number' ? sk.width : 120
    const baseH = typeof sk.height === 'number' ? sk.height : 60
    let elH = baseH
    let textEl: Record<string, unknown> | null = null
    if (label?.text) {
      const fontSize = typeof label.fontSize === 'number' ? label.fontSize : 20
      const fontFamily = typeof label.fontFamily === 'number' ? label.fontFamily : 1
      const textStr = String(label.text)
      const charsPerLine = Math.max(4, Math.floor(Math.max(40, baseW - 20) / (fontSize * 0.6)))
      const lineCount = Math.max(
        textStr.split('\n').length,
        Math.ceil(textStr.length / charsPerLine)
      )
      const textW = Math.min(baseW - 10, Math.max(20, Math.round(textStr.length * fontSize * 0.6)))
      const textH = Math.round(lineCount * fontSize * 1.25)
      if (sk.type !== 'arrow' && sk.type !== 'line') {
        elH = Math.max(baseH, textH + 20)
      }
      const x = typeof sk.x === 'number' ? sk.x : 0
      const y = typeof sk.y === 'number' ? sk.y : 0
      textEl = {
        id: labelId,
        type: 'text',
        x: x + baseW / 2 - textW / 2,
        y: y + elH / 2 - textH / 2,
        width: textW,
        height: textH,
        text: textStr,
        originalText: textStr,
        fontSize,
        fontFamily,
        strokeColor:
          typeof label.strokeColor === 'string'
            ? label.strokeColor
            : typeof sk.strokeColor === 'string'
              ? sk.strokeColor
              : '#1e1e1e',
        backgroundColor: 'transparent',
        opacity: 100,
        version: 1,
        versionNonce: 1,
        isDeleted: false,
        containerId: id,
        boundElements: null
      }
    }

    out.push({
      ...sk,
      id,
      x: typeof sk.x === 'number' ? sk.x : 0,
      y: typeof sk.y === 'number' ? sk.y : 0,
      width: baseW,
      height: elH,
      strokeColor: typeof sk.strokeColor === 'string' ? sk.strokeColor : '#1e1e1e',
      backgroundColor: typeof sk.backgroundColor === 'string' ? sk.backgroundColor : 'transparent',
      fillStyle: typeof sk.fillStyle === 'string' ? sk.fillStyle : 'solid',
      strokeStyle: typeof sk.strokeStyle === 'string' ? sk.strokeStyle : 'solid',
      opacity: typeof sk.opacity === 'number' ? sk.opacity : 100,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      boundElements: labelId ? [{ id: labelId, type: 'text' }] : (sk.boundElements ?? null)
    })
    if (textEl) out.push(textEl)
  }
  return out
}

function createDefaultStub(): ExcalidrawStubApi {
  return {
    CaptureUpdateAction: {
      IMMEDIATELY: 'IMMEDIATELY',
      NEVER: 'NEVER',
      EVENTUALLY: 'EVENTUALLY'
    },
    newElementWith: defaultNewElementWith,
    convertToExcalidrawElements: defaultConvertToExcalidrawElements,
    exportToBlob: async (opts) => new Blob([new Uint8Array(16)], { type: String(opts?.mimeType ?? 'image/png') }),
    serializeAsJSON: (elements, appState, files, type) =>
      JSON.stringify({ type: 'excalidraw', version: 2, source: type, elements, appState, files })
  }
}

const g = globalThis as unknown as Record<symbol, unknown>
if (!g[STUB_KEY]) {
  g[STUB_KEY] = createDefaultStub()
}

const LOADER_SOURCE = `
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@excalidraw/excalidraw') {
    return { shortCircuit: true, url: 'excalidraw-stub://index' }
  }
  if (
    (specifier.startsWith('./') || specifier.startsWith('../')) &&
    !/\\.[a-z0-9]+$/i.test(specifier) &&
    context.parentURL?.startsWith('file://') &&
    context.parentURL.includes('/src/')
  ) {
    const tsUrl = new URL(specifier + '.ts', context.parentURL)
    if (existsSync(fileURLToPath(tsUrl))) {
      return { shortCircuit: true, url: tsUrl.href }
    }
  }
  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  if (url === 'excalidraw-stub://index') {
    return {
      shortCircuit: true,
      format: 'module',
      source: \`
        const stub = () => globalThis[Symbol.for('flyingdraws.excalidrawStub')];
        export const CaptureUpdateAction = new Proxy({}, {
          get(_t, prop) { return stub().CaptureUpdateAction[prop]; }
        });
        export const newElementWith = (...args) => stub().newElementWith(...args);
        export const convertToExcalidrawElements = (...args) => stub().convertToExcalidrawElements(...args);
        export const exportToBlob = (...args) => stub().exportToBlob(...args);
        export const serializeAsJSON = (...args) => stub().serializeAsJSON(...args);
        export const Excalidraw = () => null;
        export const FONT_FAMILY = { Excalifont: 5 };
      \`
    }
  }
  return nextLoad(url, context)
}
`

if (!g[REGISTERED_KEY]) {
  register(`data:text/javascript,${encodeURIComponent(LOADER_SOURCE)}`)
  g[REGISTERED_KEY] = true
}

export function getExcalidrawStub(): ExcalidrawStubApi {
  return g[STUB_KEY] as ExcalidrawStubApi
}

export function resetExcalidrawStub(): ExcalidrawStubApi {
  const fresh = createDefaultStub()
  g[STUB_KEY] = fresh
  return fresh
}
