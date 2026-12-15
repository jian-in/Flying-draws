// 编程模式的项目扫描：列出项目文件，挑出入口、页面、组件和样式，按谁用到谁连起来，排成一张地图。
// 全在本机算，不调用模型。
import { execFile } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import dagre from '@dagrejs/dagre'
import { containerHeightFor, containerWidthFor, exitPoint } from '../shared/geometry.ts'
import type { DrawPlan, PlannedNode } from '../shared/canvasPlan.ts'
import type { ProjectScript } from '../shared/codeMode.ts'
import { estimateTextWidth } from './ops.ts'

const MAX_FILES = 5000
const MAX_READ = 600
const MAX_READ_BYTES = 512 * 1024
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'target', '__pycache__', 'venv'])

/** 项目里的文件，相对路径、正斜杠。git 仓库按 .gitignore 列，普通文件夹跳过依赖和产物目录。 */
export async function listProjectFiles(dir: string): Promise<{ files: string[]; truncated: boolean }> {
  const listed = await new Promise<string[] | null>((done) => {
    execFile('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: dir, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout) =>
      done(error ? null : stdout.split('\0').filter(Boolean))
    )
  })
  let files = listed?.length ? listed : null
  if (files) {
    // 已经删掉、还没提交的文件 git 仍会列出来
    const removed = new Set(await new Promise<string[]>((done) => {
      execFile('git', ['ls-files', '-d', '-z'], { cwd: dir, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (_error, stdout) => done((stdout ?? '').split('\0')))
    }))
    files = [...new Set(files)].filter((file) => !removed.has(file))
  } else {
    files = []
    const queue = ['']
    while (queue.length && files.length <= MAX_FILES) {
      const at = queue.shift()!
      const entries = await readdir(join(dir, at), { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        const path = at ? `${at}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          // 点开头的多半是工具的缓存和设置
          if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) queue.push(path)
        } else if (entry.isFile()) files.push(path)
      }
    }
  }
  files.sort((a, b) => a.localeCompare(b))
  return { files: files.slice(0, MAX_FILES), truncated: files.length > MAX_FILES }
}

export type FileRole = 'entry' | 'page' | 'component' | 'style'
type MapRole = FileRole | 'folder'

const VIEW_EXT = /\.(jsx|tsx|vue|svelte|astro)$/i
const CODE_EXT = /\.(jsx?|tsx?|mjs|cjs|vue|svelte|astro|html?)$/i
const STYLE_EXT = /\.(css|scss|sass|less|styl)$/i
const NOT_SOURCE = /(^|\/)(tests?|__tests__|__mocks__|e2e|cypress|stories|fixtures|public|static|assets\/vendor|docs?)\/|\.(test|spec|stories|d|config|min)\.[a-z]+$/i

/** 看路径猜它在前端里是什么；不是界面文件（工具函数、配置、测试）返回 null */
export function roleOf(file: string): FileRole | null {
  if (NOT_SOURCE.test(file)) return null
  const name = basename(file)
  if (STYLE_EXT.test(file)) return 'style'
  if (/^(main|index|app|_app|root|layout|entry[-.]client)\.(jsx?|tsx?|vue|svelte|mjs)$/i.test(name) && !/(^|\/)(components?|pages|views|routes|screens|hooks|utils|lib|store|api|server)\//i.test(file)) {
    // Next 的 app 目录里每层都能有 layout，只有最外层的算入口
    return /^layout\./i.test(name) && !/^(src\/)?app\/layout\./i.test(file) ? 'component' : 'entry'
  }
  if (/\.html?$/i.test(file)) return 'page'
  if (!VIEW_EXT.test(file)) return null
  if (/(^|\/)(pages|views|routes|screens)\//i.test(file) || /(^|\/)(page|\+page)\.[a-z]+$/i.test(file) || /(page|view|screen)\.[a-z]+$/i.test(name)) return 'page'
  return 'component'
}

const SPEC_RES = [
  /(?:import|export)\s+(?:[\w*{}\s,$]+\s+from\s+)?['"]([^'"\n]+)['"]/g,
  /(?:import|require)\(\s*['"]([^'"\n]+)['"]\s*\)/g,
  /@import\s+(?:url\()?['"]([^'"\n]+)['"]/g,
  /<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"'\n]+)["']/gi
]
const RESOLVE_TAILS = ['', '.tsx', '.ts', '.jsx', '.js', '.mjs', '.vue', '.svelte', '.astro', '.css', '.scss', '.less', '/index.tsx', '/index.ts', '/index.jsx', '/index.js', '/index.vue']

/** 一个文件引用了项目里的哪些文件。第三方包和找不到的都不算 */
export function importsOf(file: string, code: string, known: ReadonlySet<string>): string[] {
  const here = posix.dirname(file)
  const found = new Set<string>()
  for (const re of SPEC_RES) {
    for (const [, raw] of code.matchAll(re)) {
      const spec = raw.replace(/[?#].*$/, '')
      const bases = spec.startsWith('.') ? [posix.join(here, spec)]
        : /^[@~]\//.test(spec) ? [`src/${spec.slice(2)}`, spec.slice(2), `app/${spec.slice(2)}`]
          : spec.startsWith('/') ? [spec.slice(1), posix.join(here, spec.slice(1))]
            // HTML 里的 src="main.js" 就是同目录的文件
            : /\.html?$/i.test(file) && !/^[a-z]+:/i.test(spec) ? [posix.join(here, spec)] : []
      // 别名相对的是前端自己的根：单仓多项目时在 apps/web 这类子目录里
      const roots = spec.startsWith('.') ? [''] : ['', ...here.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/') + '/')]
      const hit = roots.flatMap((root) => bases.flatMap((base) => RESOLVE_TAILS.map((tail) => posix.normalize(root + base + tail))))
        // ./Button.js 写的是编译后的后缀，源文件是 .ts / .tsx
        .concat(bases.filter((base) => /\.jsx?$/.test(base)).flatMap((base) => [base.replace(/\.jsx?$/, '.ts'), base.replace(/\.jsx?$/, '.tsx')]))
        .find((path) => known.has(path))
      if (hit && hit !== file) found.add(hit)
    }
  }
  return [...found]
}

export interface ProjectMap {
  nodes: { file: string; role: MapRole; label?: string }[]
  edges: { from: string; to: string }[]
  /** 没画上去的界面文件有几个 */
  rest: number
}

const CAPS: Record<FileRole, number> = { entry: 3, page: 8, component: 12, style: 3 }

/** 从入口往下走，先碰到的先收；每类都有上限，地图才看得清 */
export function buildProjectMap(files: readonly string[], imports: ReadonlyMap<string, readonly string[]>): ProjectMap {
  const roles = new Map<string, FileRole>()
  for (const file of files) {
    const role = roleOf(file)
    if (role) roles.set(file, role)
  }
  // 顺着引用能走到多少界面文件
  const reach = (start: string): number => {
    const seen = new Set([start])
    const queue = [start]
    let count = 0
    while (queue.length) for (const next of imports.get(queue.shift()!) ?? []) {
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(next)
      if (roles.has(next)) count += 1
    }
    return count
  }
  // main.ts、index.js 这类要真的通向界面才算入口，不然多半是后端或工具的
  const reached = new Map([...roles].filter(([, role]) => role === 'entry' || role === 'page').map(([file]) => [file, reach(file)]))
  for (const [file, role] of [...roles]) if (role === 'entry' && !VIEW_EXT.test(file) && !reached.get(file)) roles.delete(file)
  const usedBy = new Map<string, number>()
  for (const targets of imports.values()) for (const to of targets) usedBy.set(to, (usedBy.get(to) ?? 0) + 1)
  // 没人引用的是起点；一个仓库里有好几个前端时，先画牵连最广的
  const starts = [...reached.keys()].filter((file) => roles.has(file)).sort((a, b) =>
    (usedBy.has(a) ? 1 : 0) - (usedBy.has(b) ? 1 : 0) || reached.get(b)! - reached.get(a)! || a.split('/').length - b.split('/').length || a.localeCompare(b))
  const order: string[] = []
  const seen = new Set<string>()
  // 工具文件不上图，但顺着它能走到的界面文件算数
  const walk = (queue: string[]) => {
    for (const file of queue) seen.add(file)
    while (queue.length) {
      const file = queue.shift()!
      if (roles.has(file)) order.push(file)
      for (const next of imports.get(file) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next) }
    }
  }
  for (const start of starts) if (!seen.has(start)) walk([start])
  // 没人引用的组件（按约定自动加载的那种）排在最后，常用的在前
  for (const [file] of [...roles].filter(([file]) => !seen.has(file)).sort(([a], [b]) => (usedBy.get(b) ?? 0) - (usedBy.get(a) ?? 0) || a.localeCompare(b))) order.push(file)

  const taken: Record<FileRole, number> = { entry: 0, page: 0, component: 0, style: 0 }
  const nodes = order.flatMap((file) => {
    const role = roles.get(file)!
    return taken[role]++ < CAPS[role] ? [{ file, role }] : []
  })
  if (!nodes.length) return folderMap(files)
  const shown = new Set(nodes.map((node) => node.file))
  const edges: ProjectMap['edges'] = []
  for (const { file } of nodes) {
    // 中间隔着没上图的文件（比如 index.ts 转手导出）时，连到它后面的界面文件上
    const reached = new Set<string>()
    const queue = [...(imports.get(file) ?? [])]
    const passed = new Set([file, ...queue])
    while (queue.length) {
      const next = queue.shift()!
      if (shown.has(next)) { reached.add(next); continue }
      if (roles.has(next)) continue
      for (const deeper of imports.get(next) ?? []) if (!passed.has(deeper)) { passed.add(deeper); queue.push(deeper) }
    }
    for (const to of reached) edges.push({ from: file, to })
  }
  return { nodes, edges, rest: roles.size - nodes.length }
}

/** 不是前端项目：画最外层的文件夹和各有多少文件 */
function folderMap(files: readonly string[]): ProjectMap {
  const counts = new Map<string, number>()
  for (const file of files) if (file.includes('/')) counts.set(file.slice(0, file.indexOf('/')), (counts.get(file.slice(0, file.indexOf('/'))) ?? 0) + 1)
  const folders = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12)
  const loose = files.filter((file) => !file.includes('/')).slice(0, 8)
  return {
    nodes: [...folders.map(([name, count]) => ({ file: `${name}/`, role: 'folder' as const, label: `${name}（${count} 个文件）` })), ...loose.map((file) => ({ file, role: 'entry' as const }))],
    edges: [], rest: 0
  }
}

/** 读一遍界面文件和它们引用到的代码，算出地图 */
export async function readProjectMap(dir: string, files: readonly string[]): Promise<ProjectMap> {
  const known = new Set(files)
  const imports = new Map<string, string[]>()
  let queue = files.filter((file) => roleOf(file) && (CODE_EXT.test(file) || STYLE_EXT.test(file)))
  while (queue.length && imports.size < MAX_READ) {
    const batch = queue.slice(0, MAX_READ - imports.size)
    const found = await Promise.all(batch.map(async (file): Promise<[string, string[]]> => {
      const path = join(dir, file)
      const size = await stat(path).then((info) => info.size, () => Infinity)
      return [file, size > MAX_READ_BYTES ? [] : importsOf(file, await readFile(path, 'utf8').catch(() => ''), known)]
    }))
    for (const [file, targets] of found) imports.set(file, targets)
    queue = [...new Set(found.flatMap(([, targets]) => targets))].filter((file) => !imports.has(file) && CODE_EXT.test(file))
  }
  return buildProjectMap(files, imports)
}

const FILLS: Record<MapRole, string> = { entry: '#fff3bf', page: '#d0ebff', component: '#d3f9d8', style: '#e5dbff', folder: '#f1f3f5' }
export const MAP_TITLE = '项目地图'
const PAD = 40
const LEGEND = '入口（黄） 页面（蓝） 组件（绿） 样式（紫）'

/** 排成一张卡片：谁用到谁，从左往右。at 是卡片左上角 */
export function projectMapPlan(map: ProjectMap, name: string, at: { x: number; y: number }, newId: () => string): DrawPlan {
  const frameId = newId()
  const g = new dagre.graphlib.Graph()
  g.setGraph({ rankdir: 'LR', nodesep: 26, ranksep: 110 })
  g.setDefaultEdgeLabel(() => ({}))
  // 同名文件（好几个 index.tsx、page.tsx）带上所在文件夹才分得清
  const names = new Map<string, number>()
  for (const { file } of map.nodes) names.set(basename(file), (names.get(basename(file)) ?? 0) + 1)
  const labels = new Map(map.nodes.map(({ file, label }) => [file, label ?? (names.get(basename(file))! > 1 && file.includes('/') ? file.split('/').slice(-2).join('/') : basename(file))]))
  for (const { file } of map.nodes) {
    g.setNode(file, { width: containerWidthFor('rectangle', estimateTextWidth(labels.get(file)!)), height: containerHeightFor('rectangle', 30) })
  }
  for (const { from, to } of map.edges) g.setEdge(from, to)
  dagre.layout(g)
  // 同一列左边对齐：线都从左边进框，就不会压着旁边的框
  const lefts = new Map<number, number>()
  for (const { file } of map.nodes) {
    const { x, width, rank = 0 } = g.node(file)
    lefts.set(rank, Math.min(lefts.get(rank) ?? Infinity, x - width / 2))
  }
  const boxes = new Map(map.nodes.map(({ file }) => {
    const { y, width, height, rank = 0 } = g.node(file)
    return [file, { x: at.x + PAD + lefts.get(rank)!, y: at.y + PAD + 60 + y - height / 2, w: width, h: height }]
  }))
  const legend = map.nodes.some((node) => node.role === 'folder') ? '最外层的文件夹（灰）和文件（黄）' : LEGEND
  const right = Math.max(at.x + estimateTextWidth(legend) + PAD, ...[...boxes.values()].map((b) => b.x + b.w))
  const bottom = Math.max(at.y + PAD + 60, ...[...boxes.values()].map((b) => b.y + b.h))
  const nodes = map.nodes.map(({ file, role }): PlannedNode => ({
    key: file, elementId: newId(), frameId, shape: 'rectangle', label: labels.get(file)!, ...boxes.get(file)!, fill: FILLS[role], file
  }))
  const idOf = new Map(nodes.map((node) => [node.key, node.elementId]))
  const center = (b: { x: number; y: number; w: number; h: number }): [number, number] => [b.x + b.w / 2, b.y + b.h / 2]
  const edges = map.edges.map(({ from, to }) => {
    const a = boxes.get(from)!
    const b = boxes.get(to)!
    const line = { elementId: newId(), frameId, fromElementId: idOf.get(from)!, toElementId: idOf.get(to)!, label: null }
    const gap = b.x - a.x - a.w
    if (gap < 70) {
      // 互相引用绕回来的，或者就挨着：直接连
      const [x, y] = exitPoint({ ...a, shape: 'rectangle' }, ...center(b), 8)
      const [ex, ey] = exitPoint({ ...b, shape: 'rectangle' }, ...center(a), 8)
      return { ...line, x, y, points: [[0, 0], [ex - x, ey - y]] as [number, number][] }
    }
    const x = a.x + a.w + 8
    const y = center(a)[1]
    const dy = center(b)[1] - y
    return { ...line, sharp: true as const, x, y, points: (Math.abs(dy) < 2 ? [[0, 0], [gap - 16, dy]] : [[0, 0], [22, 0], [gap - 46, dy], [gap - 16, dy]]) as [number, number][] }
  })
  const texts = [{ elementId: newId(), frameId, text: legend, x: at.x + PAD, y: at.y + PAD - 10 }]
  if (map.rest) texts.push({ elementId: newId(), frameId, text: `还有 ${map.rest} 个界面文件没画出来，在左边目录里找`, x: at.x + PAD, y: bottom + 24 })
  return {
    frames: [{ key: null, elementId: frameId, title: `${MAP_TITLE} · ${name}`, map: true, x: at.x, y: at.y, w: right - at.x + PAD, h: bottom - at.y + PAD + (map.rest ? 54 : 0) }],
    nodes, edges, texts, updates: [], textEdits: [], styles: [], deletes: [], moves: [], markers: [], targetGroups: [], existingRefs: [], modifiedRefs: []
  }
}

/** package.json 里能起页面的命令，常用的排前面 */
export async function projectScripts(dir: string): Promise<ProjectScript[]> {
  let scripts: Record<string, unknown> = {}
  try {
    scripts = (JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }).scripts ?? {}
  } catch {
    return []
  }
  const rank = (name: string) => {
    const at = ['dev', 'start', 'serve', 'preview'].indexOf(name)
    return at >= 0 ? at : /^dev[:-]/.test(name) ? 4 : /^(start|serve)[:-]/.test(name) ? 5 : -1
  }
  return Object.entries(scripts)
    // 名字会拼进命令行，怪名字不要
    .flatMap(([name, command]) => typeof command === 'string' && /^[\w:.-]+$/.test(name) && rank(name) >= 0 ? [{ name, command }] : [])
    .sort((a, b) => rank(a.name) - rank(b.name))
    .slice(0, 5)
}

/** 锁文件是谁的就用谁跑 */
export function packageManager(files: readonly string[]): 'npm' | 'pnpm' | 'yarn' | 'bun' {
  const has = (name: string) => files.includes(name)
  return has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm'
}

/** 没有开发命令时能直接打开的网页 */
export const staticPageOf = (files: readonly string[]): string | null =>
  ['index.html', 'public/index.html', 'src/index.html'].find((file) => files.includes(file)) ?? files.find((file) => /^[^/]+\.html?$/i.test(file)) ?? null

/**
 * 页面里记下的源码位置（开发服务器的网址、绝对路径、打包工具的虚拟路径）换成项目里的相对路径。
 * 对不上项目文件的（第三方包、生成的代码）返回 null。
 */
export function projectPath(raw: string, dir: string, files: ReadonlySet<string>): string | null {
  let path = raw.replace(/[?#].*$/, '')
  try {
    path = decodeURI(path)
  } catch {
    // 路径里本来就有百分号，照原样用
  }
  if (/node_modules|\/\.vite\//.test(path)) return null
  if (path.startsWith('file:')) {
    try {
      path = fileURLToPath(path)
    } catch {
      return null
    }
  }
  path = path.replace(/^https?:\/\/[^/]+/, '').replace(/^\/@fs\//, '').replace(/^(?:webpack-internal|webpack|turbopack):\/\/[^/]*\/(?:\([^)]*\)\/)?/, '').replace(/^\[project\]\//, '').replace(/^\.\//, '')
  if (/^[a-z]:[\\/]/i.test(path) || (path.startsWith('/') && resolve(path).startsWith(resolve(dir) + sep))) {
    const inside = relative(resolve(dir), resolve(path)).split(sep).join('/')
    return inside.startsWith('..') || /^[a-z]:/i.test(inside) ? null : inside
  }
  path = posix.normalize(path.replaceAll('\\', '/').replace(/^\/+/, ''))
  if (files.has(path)) return path
  // 前端在子目录里时，开发服务器给的是相对那个子目录的路径
  const tails = [...files].filter((file) => file.endsWith('/' + path))
  return tails.length === 1 ? tails[0] : null
}

export const projectName = (dir: string): string => basename(dir) || dirname(dir)
