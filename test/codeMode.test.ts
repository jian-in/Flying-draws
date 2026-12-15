// 编程模式：项目扫描、元素对照、源码位置换算、开发服务网址识别、模式记录
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { boardModeOf, describeElement, elementName, elementsIn, shortSource, type PageElement } from '../src/shared/codeMode.ts'
import { boardSceneMeta, parseBoardMeta, updateBoardSceneTitle } from '../src/main/boards.ts'
import { findServerUrl } from '../src/main/devServer.ts'
import { locateElements } from '../src/main/pageElements.ts'
import { ProjectStore } from '../src/main/projectStore.ts'
import { buildProjectMap, importsOf, listProjectFiles, packageManager, projectMapPlan, projectPath, projectScripts, readProjectMap, roleOf, staticPageOf } from '../src/main/projectMap.ts'
import { canvasPrompt, CANVAS_MATH_RULE } from '../src/main/agentPrompt.ts'
import { buildGraph, summarize, type SceneElement } from '../src/main/semantic.ts'

const folder = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'fd-code-'))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}

const TABLE: PageElement[] = [
  { x: 0, y: 0, w: 900, h: 500, tag: 'main', component: 'App', source: 'src/App.jsx:15', root: true },
  { x: 730, y: 43, w: 76, h: 31, tag: 'button.add', text: '新建任务', component: 'App', source: 'src/App.jsx:18' },
  { x: 94, y: 158, w: 712, h: 81, tag: 'article.card', component: 'TaskCard', source: 'src/components/TaskCard.jsx:3', root: true },
  { x: 114, y: 176, w: 545, h: 24, tag: 'h2', text: '整理错题本', component: 'TaskCard', source: 'src/components/TaskCard.jsx:5' },
  { x: 724, y: 181, w: 62, h: 35, tag: 'button.done', text: '完成', component: 'TaskCard', source: 'src/components/TaskCard.jsx:9' }
]

test('圈住哪个元素：圈里有整个元素取最外层，圈得小或只点一下取最里层', () => {
  const texts = (region: Parameters<typeof elementsIn>[1]) => elementsIn(TABLE, region).map((el) => el.tag)
  assert.deepEqual(texts({ x: 714, y: 23, w: 107, h: 69 }), ['button.add'])
  assert.deepEqual(texts({ x: 80, y: 150, w: 740, h: 100 }), ['article.card'], '圈住整张卡片就说卡片，不逐个列里面的字')
  assert.deepEqual(texts({ x: 100, y: 174, w: 700, h: 44 }), ['h2', 'button.done'], '没圈全卡片，列圈到的几样')
  assert.deepEqual(texts({ x: 750, y: 195, w: 0, h: 0 }), ['button.done'], '箭头只点了一下')
  assert.deepEqual(texts({ x: 200, y: 420, w: 60, h: 40 }), ['main'], '圈在空白处是外面那层')
  assert.deepEqual(elementsIn(TABLE, { x: 2000, y: 2000, w: 10, h: 10 }), [])
  // 包一层一样大的壳：说里面带字的那个
  const shell: PageElement[] = [{ x: 0, y: 0, w: 80, h: 30, tag: 'div' }, { x: 0, y: 0, w: 80, h: 30, tag: 'button', text: '保存' }]
  assert.deepEqual(elementsIn(shell, { x: -5, y: -5, w: 95, h: 45 }).map((el) => el.text), ['保存'])
})

test('元素的两种说法：给用户的短名字，给代理的带出处', () => {
  assert.equal(elementName(TABLE[1]), '「新建任务」按钮')
  assert.equal(elementName(TABLE[2]), 'TaskCard 的区块')
  assert.equal(shortSource('src/components/TaskCard.jsx:9'), 'TaskCard.jsx:9')
  assert.equal(describeElement(TABLE[1]), '<button.add>「新建任务」（组件 App，src/App.jsx:18）')
  assert.equal(describeElement({ x: 0, y: 0, w: 1, h: 1, tag: 'img' }), '<img>')
})

test('在页面截图上画圈和箭头，描述里写出对应的元素；手写字和普通截图不受影响', () => {
  const circle = (id: string, x: number, y: number, w: number, h: number): SceneElement => ({
    id, type: 'freedraw', x: x + w, y: y + h / 2, width: w, height: h,
    points: Array.from({ length: 25 }, (_, i) => [Math.cos((i / 24) * 2 * Math.PI) * (w / 2) - w / 2, Math.sin((i / 24) * 2 * Math.PI) * (h / 2)] as const)
  })
  const shot = (page: boolean): SceneElement => ({
    id: 'shot', type: 'image', x: 100, y: 50, width: 450, height: 250, fileId: 'f',
    customData: { flyingdraws: { author: 'agent', imageMeta: { naturalWidth: 900, naturalHeight: 500, url: 'http://localhost:5173/', viewport: { w: 900, h: 500 }, page: { hash: 'h' } }, ...(page ? { page: { title: '任务', elements: TABLE } } : {}) } }
  })
  const arrow: SceneElement = { id: 'a', type: 'arrow', x: 300, y: 400, width: 177, height: 250, points: [[0, 0], [177, -250]], endArrowhead: 'arrow' }
  const scene = [shot(true), circle('c', 457, 62, 54, 34), arrow]
  const graph = buildGraph(scene)
  assert.deepEqual(graph.images[0].annotations.map((ann) => ann.elements?.map((el) => el.text)), [['新建任务'], ['完成']])
  const text = summarize(graph, { board: 'b', version: 1 })
  assert.match(text, /手绘圈）圈选.*，对应 <button\.add>「新建任务」（组件 App，src\/App\.jsx:18）/)
  assert.doesNotMatch(summarize(buildGraph([shot(false), circle('c', 457, 62, 54, 34)]), { board: 'b', version: 1 }), /对应 </)

  const prompt = (mode?: 'code' | 'study') => canvasPrompt('调一下', 'b', { sceneJson: JSON.stringify({ elements: scene }), pngBase64: null, selectedIds: [] }, undefined, { mode })
  assert.match(prompt('code'), /画布会照原样重拍一张/)
  assert.match(prompt('code'), /src\/App\.jsx:18/)
  assert.ok(!prompt('code').includes(CANVAS_MATH_RULE), '编程模式不发讲题的公式规矩')
  assert.ok(prompt().includes(CANVAS_MATH_RULE) && prompt('study').includes(CANVAS_MATH_RULE))
})

test('项目地图上的文件节点，描述里带着文件路径', () => {
  const node: SceneElement = { id: 'n', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, customData: { flyingdraws: { author: 'agent', file: 'src/App.jsx' } } }
  assert.match(summarize(buildGraph([node]), { board: 'b', version: 1 }), /N1 （无文字）矩形，文件 src\/App\.jsx/)
})

test('按路径猜文件在前端里是什么', () => {
  const roles = Object.fromEntries([
    'index.html', 'src/main.tsx', 'src/App.vue', 'src/pages/Home.tsx', 'app/blog/page.tsx', 'app/layout.tsx', 'app/blog/layout.tsx', 'src/components/index.tsx',
    'src/components/Card.tsx', 'src/app.css', 'src/utils/date.ts', 'src/components/Card.test.tsx', 'tests/Page.tsx', 'vite.config.ts', 'README.md'
  ].map((file) => [file, roleOf(file)]))
  assert.deepEqual(roles, {
    'index.html': 'page', 'src/main.tsx': 'entry', 'src/App.vue': 'entry', 'src/pages/Home.tsx': 'page', 'app/blog/page.tsx': 'page', 'app/layout.tsx': 'entry', 'app/blog/layout.tsx': 'component',
    'src/components/index.tsx': 'component', 'src/components/Card.tsx': 'component', 'src/app.css': 'style', 'src/utils/date.ts': null, 'src/components/Card.test.tsx': null, 'tests/Page.tsx': null,
    'vite.config.ts': null, 'README.md': null
  })
})

test('认出谁引用了谁：相对路径、别名、子目录里的前端、HTML 和样式', () => {
  const known = new Set(['src/App.tsx', 'src/components/Card.tsx', 'src/components/index.ts', 'src/app.css', 'src/theme.css', 'apps/web/src/ui/Button.tsx', 'src/lib/a.ts', 'main.js', 'style.css'])
  assert.deepEqual(importsOf('src/App.tsx', `import React from 'react'\nimport { Card } from './components'\nimport './app.css?inline'\nconst X = lazy(() => import("@/components/Card"))\nexport * from './lib/a.js'`, known),
    ['src/components/index.ts', 'src/app.css', 'src/lib/a.ts', 'src/components/Card.tsx'])
  assert.deepEqual(importsOf('apps/web/src/pages/Home.tsx', `import { Button } from '@/ui/Button'`, known), ['apps/web/src/ui/Button.tsx'])
  assert.deepEqual(importsOf('index.html', `<link rel="stylesheet" href="style.css"><script type="module" src="/src/App.tsx"></script><script src="main.js"></script><script src="https://cdn.example.com/x.js"></script>`, known), ['style.css', 'src/App.tsx', 'main.js'])
  assert.deepEqual(importsOf('src/app.css', `@import './theme.css'; @import url("https://x.test/a.css");`, known), ['src/theme.css'])
})

test('地图从入口往下走，隔着转手文件也连得上；画不下的记个数', () => {
  const components = Array.from({ length: 15 }, (_, i) => `src/components/C${i}.tsx`)
  const files = ['index.html', 'src/main.tsx', 'src/App.tsx', 'src/components/index.ts', 'src/app.css', ...components]
  const imports = new Map([
    ['index.html', ['src/main.tsx']], ['src/main.tsx', ['src/App.tsx', 'src/app.css']], ['src/App.tsx', ['src/components/index.ts']], ['src/components/index.ts', components]
  ])
  const map = buildProjectMap(files, imports)
  assert.deepEqual(map.nodes.slice(0, 4).map((n) => n.file), ['index.html', 'src/main.tsx', 'src/App.tsx', 'src/app.css'])
  assert.equal(map.nodes.filter((n) => n.role === 'component').length, 12)
  assert.equal(map.rest, 3)
  assert.ok(map.edges.some((e) => e.from === 'src/App.tsx' && e.to === 'src/components/C0.tsx'), 'index.ts 只是转手导出，线连到后面的组件')
  // 排成一张卡片：节点都在卡片里、互不重叠，线连着节点
  let n = 0
  const plan = projectMapPlan(map, 'demo', { x: 100, y: 200 }, () => `id${n++}`)
  const [frame] = plan.frames!
  assert.deepEqual([frame.title, frame.map, frame.x, frame.y], ['项目地图 · demo', true, 100, 200])
  for (const a of plan.nodes) {
    assert.ok(a.x >= frame.x && a.y >= frame.y && a.x + a.w <= frame.x + frame.w && a.y + a.h <= frame.y + frame.h, a.file!)
    for (const b of plan.nodes) if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.file} 压着 ${b.file}`)
  }
  assert.ok(plan.texts.some((t) => t.text.includes('还有 3 个')))
  // 线从左边进框，不压着同一列的别的框
  const fan = plan.edges.filter((e) => e.points.length === 4)
  assert.ok(fan.length >= 10)
  for (const e of fan) {
    const target = plan.nodes.find((node) => node.elementId === e.toElementId)!
    const [px, py] = e.points[2]
    assert.ok(e.x + px < target.x && Math.abs(e.y + py - (target.y + target.h / 2)) < 1)
    assert.ok(!plan.nodes.some((node) => node.x < e.x + px && node.x + node.w > e.x + px && node.y < e.y + py && node.y + node.h > e.y + py), '拐点不落在框里')
  }
})

test('后端的 index.ts 不算界面入口；几个前端并存时先画牵连最广的', () => {
  const files = ['src/server/index.ts', 'src/server/db.ts', 'tools/index.html', 'web/index.html', 'web/src/main.ts', 'web/src/App.vue', 'web/src/views/Home.vue']
  const map = buildProjectMap(files, new Map([
    ['src/server/index.ts', ['src/server/db.ts']], ['web/index.html', ['web/src/main.ts']], ['web/src/main.ts', ['web/src/App.vue']], ['web/src/App.vue', ['web/src/views/Home.vue']]
  ]))
  assert.deepEqual(map.nodes.map((node) => node.file), ['web/index.html', 'web/src/main.ts', 'web/src/App.vue', 'web/src/views/Home.vue', 'tools/index.html'])
})

test('同名文件带上文件夹；不是前端项目就画最外层的文件夹', () => {
  let n = 0
  const id = () => `id${n++}`
  const same = buildProjectMap(['app/page.tsx', 'app/about/page.tsx'], new Map())
  assert.deepEqual(projectMapPlan(same, 'x', { x: 0, y: 0 }, id).nodes.map((node) => node.label), ['app/page.tsx', 'about/page.tsx'])
  const plain = buildProjectMap(['README.md', 'lib/a.py', 'lib/b.py', 'docs/x.md'], new Map())
  assert.deepEqual(projectMapPlan(plain, 'x', { x: 0, y: 0 }, id).nodes.map((node) => node.label), ['lib（2 个文件）', 'docs（1 个文件）', 'README.md'])
})

test('扫真的文件夹：git 仓库听 .gitignore 的，普通文件夹跳过依赖目录', async () => {
  const dir = folder({
    'package.json': JSON.stringify({ scripts: { build: 'vite build', preview: 'vite preview', dev: 'vite', 'dev:api': 'node api.js', 'dev-x && calc': 'x' } }),
    'index.html': '<script type="module" src="/src/main.jsx"></script>', 'src/main.jsx': `import App from './App.jsx'`, 'src/App.jsx': `import './app.css'`, 'src/app.css': '', 'node_modules/x/index.jsx': '', 'ignored.jsx': ''
  })
  try {
    assert.deepEqual((await listProjectFiles(dir)).files, ['ignored.jsx', 'index.html', 'package.json', 'src/app.css', 'src/App.jsx', 'src/main.jsx'])
    writeFileSync(join(dir, '.gitignore'), 'node_modules\nignored.jsx\n')
    execFileSync('git', ['init', '-q'], { cwd: dir })
    const { files } = await listProjectFiles(dir)
    assert.ok(!files.includes('ignored.jsx') && files.includes('src/App.jsx'))
    const map = await readProjectMap(dir, files)
    assert.deepEqual(map.nodes.map((node) => node.file), ['index.html', 'src/main.jsx', 'src/App.jsx', 'src/app.css'])
    assert.deepEqual(map.edges.map((e) => `${e.from}>${e.to}`), ['index.html>src/main.jsx', 'src/main.jsx>src/App.jsx', 'src/App.jsx>src/app.css'])
    assert.deepEqual((await projectScripts(dir)).map((s) => s.name), ['dev', 'preview', 'dev:api'])
    assert.equal(packageManager(['pnpm-lock.yaml']), 'pnpm')
    assert.equal(packageManager(files), 'npm')
    assert.equal(staticPageOf(files), 'index.html')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('页面给的源码位置换成项目里的相对路径', () => {
  const dir = process.platform === 'win32' ? 'C:\\work\\shop' : '/work/shop'
  const files = new Set(['src/App.jsx', 'apps/web/src/Home.tsx', 'src/我的.jsx'])
  const abs = join(dir, 'src', 'App.jsx')
  const at = (raw: string) => projectPath(raw, dir, files)
  assert.equal(at('http://localhost:5173/src/App.jsx?t=123'), 'src/App.jsx')
  assert.equal(at('http://localhost:5173/src/%E6%88%91%E7%9A%84.jsx'), 'src/我的.jsx')
  assert.equal(at('http://localhost:5173/src/Home.tsx'), 'apps/web/src/Home.tsx', '前端在子目录里')
  assert.equal(at(abs), 'src/App.jsx')
  assert.equal(at(pathToFileURL(abs).href), 'src/App.jsx')
  assert.equal(at('webpack-internal:///(app-pages-browser)/./src/App.jsx'), 'src/App.jsx')
  assert.equal(at('turbopack:///[project]/src/App.jsx'), 'src/App.jsx')
  assert.equal(at('http://localhost:5173/node_modules/.vite/deps/react.js'), null)
  assert.equal(at(join(dir, '..', 'other', 'x.js')), null, '项目外面的不算')
  assert.equal(at('http://localhost:5173/src/Nope.jsx'), null)
})

test('React 19 的位置用 source map 换回原文件的行号，坐标按截图缩放', async () => {
  // 转换后的第 2 行第 1 列对应原文件第 7 行
  const map = { version: 3, sources: ['App.jsx'], names: [], mappings: ';AAMA' }
  const code = `a\nb\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`
  const seen: string[] = []
  const [button, plain, gone] = await locateElements([
    // 元素写在第三方组件里：往上找到项目里用它的地方
    { x: 10, y: 20, w: 30, h: 40, tag: 'button', text: '好', places: [
      { component: 'ButtonBase', root: true, frame: { url: 'http://localhost:5173/.cache/deps/ui.js', line: 1, col: 1 } },
      { component: 'App', root: true, frame: { url: 'http://localhost:5173/src/App.jsx', line: 2, col: 1 } }
    ] },
    { x: 0, y: 0, w: 5, h: 5, tag: 'div', places: [{ path: '/src/App.jsx', line: 3 }] },
    { x: 0, y: 0, w: 5, h: 5, tag: 'div', places: [{ component: 'Gone', frame: { url: 'http://localhost:5173/src/Gone.jsx', line: 2, col: 1 } }] }
  ], { dir: tmpdir(), files: new Set(['src/App.jsx']), scale: 1.5, fetchText: async (url) => { seen.push(url); if (url.includes('Gone')) throw new Error('404'); return code } })
  assert.deepEqual(button, { x: 15, y: 30, w: 45, h: 60, tag: 'button', text: '好', component: 'App', source: 'src/App.jsx:7', root: true })
  assert.equal(plain.source, 'src/App.jsx:3')
  assert.deepEqual([gone.source, gone.component], [undefined, 'Gone'])
  assert.equal(seen.length, 3, '同一个脚本只取一次')
})

test('从开发服务的输出里认网址', () => {
  assert.equal(findServerUrl('  \x1b[32m➜\x1b[39m  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m'), 'http://localhost:5173/')
  assert.equal(findServerUrl('ready - started server on 0.0.0.0:3000, url: http://localhost:3000'), 'http://localhost:3000')
  assert.equal(findServerUrl('listening on http://0.0.0.0:8080.'), 'http://localhost:8080')
  assert.equal(findServerUrl('see https://vite.dev/guide for help'), null)
})

test('模式记在画板文件里：默认学习不写，改名不丢', () => {
  assert.deepEqual([boardModeOf('code'), boardModeOf('study'), boardModeOf(undefined), boardModeOf('x')], ['code', 'study', 'study', 'study'])
  assert.deepEqual(boardSceneMeta(3, '名', 'code'), { version: 3, title: '名', mode: 'code', exactBackground: true })
  assert.ok(!('mode' in boardSceneMeta(3, '名')))
  const json = JSON.stringify({ elements: [], flyingdraws: boardSceneMeta(3, '名', 'code') })
  assert.equal(parseBoardMeta('b', json, '').mode, 'code')
  assert.equal(parseBoardMeta('b', updateBoardSceneTitle(json, '新名'), '').mode, 'code')
  assert.equal(parseBoardMeta('b', JSON.stringify({ elements: [] }), '').mode, 'study')
})

test('项目文件夹记在本机：改名跟着走，删板清掉，文件坏了当没选过', () => {
  const dir = folder({})
  try {
    const path = join(dir, 'sub', 'projects.json')
    const store = new ProjectStore(path)
    store.set('甲', { dir: 'E:/a', url: 'http://localhost:5173/' })
    store.set('乙', { dir: 'E:/b' })
    store.rename('甲', '丙')
    store.remove('乙')
    assert.deepEqual(new ProjectStore(path).all(), [['丙', { dir: 'E:/a', url: 'http://localhost:5173/' }]])
    writeFileSync(path, '{oops')
    assert.deepEqual(new ProjectStore(path).all(), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
