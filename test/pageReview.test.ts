// 给页面提意见：本机量（对比度、字号、点击区域……）、合并同类、改完逐条对照、代理交上来的意见对元素
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildGraph, summarize, type SceneElement } from '../src/main/semantic.ts'
import { planOps } from '../src/main/ops.ts'
import { colorName, contrastOf, groundOf, measurePage, type Pixels } from '../src/main/pageMeasure.ts'
import type { Look, RawPage } from '../src/main/pageElements.ts'
import type { PageElement, PageMark } from '../src/shared/codeMode.ts'
import { addOpinions, checkPicked, describeOpinion, elementAt, followUp, pickedGoal, reviewGoal, tasteOpinion, type Opinion } from '../src/shared/pageReview.ts'

type Rgb = [number, number, number]
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb

/** 一张纯色底的图，再在上面涂几块 */
function paint(width: number, height: number, base: string, blocks: { x: number; y: number; w: number; h: number; color: string | ((x: number, y: number) => Rgb) }[] = []): Pixels {
  const data = new Uint8Array(width * height * 4)
  const put = (x: number, y: number, [r, g, b]: Rgb) => data.set([b, g, r, 255], (y * width + x) * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) put(x, y, rgb(base))
  for (const { x: bx, y: by, w, h, color } of blocks) for (let y = by; y < by + h; y++) for (let x = bx; x < bx + w; x++) put(x, y, typeof color === 'string' ? rgb(color) : color(x - bx, y - by))
  return { width, height, data }
}

type Item = PageElement & { look?: Look }
const item = (x: number, y: number, w: number, h: number, more: Partial<Item>): Item => ({ x, y, w, h, tag: 'p', ...more })
const ink = (color: string, size = 14, alpha = 1): Pick<Look, 'ink' | 'size'> => ({ ink: [...rgb(color), alpha], size })
/** 没给 line 的，第一行字就当占满整个元素 */
function measure(items: Item[], pixels: Pixels, more: Partial<RawPage> = {}): { opinions: Opinion[]; elements: PageElement[] } {
  const elements = items.map(({ look: _look, ...el }) => ({ ...el }))
  const raw: RawPage = { title: '', url: '', viewport: { w: pixels.width, h: pixels.height }, ...more, elements: items.map(({ x, y, w, h, tag, look }) => ({ x, y, w, h, tag, ...(look ? { look: { ...(look.ink ? { line: { x, y, w, h } } : {}), ...look } } : {}) })) }
  return { opinions: measurePage(raw, elements, pixels), elements }
}

test('对比度按 WCAG 算，颜色说得出名字', () => {
  assert.equal(contrastOf([0, 0, 0], [255, 255, 255]), 21)
  assert.ok(Math.abs(contrastOf(rgb('#767676'), [255, 255, 255]) - 4.54) < 0.01)
  assert.deepEqual(['#ffffff', '#b9c7e8', '#2f6fed', '#b5bac4', '#222222', '#000000', '#e03131', '#0b7a3b', '#f4f5f7'].map((c) => colorName(rgb(c))), ['白', '浅蓝', '蓝', '浅灰', '深灰', '黑', '红', '深绿', '白'])
})

test('底色看截图上的真实像素：渐变和图片上的不判断', () => {
  const noisy = paint(200, 60, '#ffffff', [{ x: 0, y: 0, w: 200, h: 60, color: (x) => [x, 255 - x, (x * 7) % 256] }])
  assert.equal(groundOf(noisy, { x: 0, y: 0, w: 200, h: 60 }), null)
  // 字占了三成，底色照样认得出
  const text = paint(100, 20, '#b9c7e8', [{ x: 10, y: 4, w: 50, h: 12, color: '#ffffff' }])
  assert.deepEqual(groundOf(text, { x: 0, y: 0, w: 100, h: 20 }), rgb('#b9c7e8'))
  assert.equal(groundOf(text, { x: 500, y: 0, w: 10, h: 10 }), null)
})

test('看不清的按钮：说出颜色和数字，给出刚好够用的底色', () => {
  const pixels = paint(900, 500, '#f4f5f7', [{ x: 730, y: 43, w: 76, h: 31, color: '#b9c7e8' }])
  const { opinions: [one, ...rest], elements } = measure([item(730, 43, 76, 31, { tag: 'button.add', text: '新建任务', component: 'App', source: 'src/App.jsx:18', look: { ...ink('#ffffff', 13), tap: { w: 76, h: 31 } } })], pixels)
  assert.equal(rest.length, 0)
  assert.deepEqual([one.id, one.title, one.why], ['contrast|#ffffff|#b9c7e8', '「新建任务」按钮看不清', '白字配浅蓝底，对比度 1.6，至少要 4.5'])
  const suggested = /^把底色调到 (#[0-9a-f]{6})$/.exec(one.fix)![1]
  const reached = contrastOf(rgb(suggested), [255, 255, 255])
  assert.ok(reached >= 4.5 && reached < 5.2, `给的颜色刚好够用：${reached}`)
  assert.equal(colorName(rgb(suggested)), '蓝', `还是蓝的，没有压成灰：${suggested}`)
  assert.deepEqual([elements[0].contrast, elements[0].size], [1.6, 13])
})

test('不误报：够用的、大字放宽、停用的、底色太花的、透明字，都不说', () => {
  const pixels = paint(900, 500, '#ffffff', [{ x: 0, y: 300, w: 200, h: 60, color: (x) => [x, 255 - x, (x * 7) % 256] }])
  const quiet = measure([
    item(10, 10, 200, 20, { text: '正文', look: ink('#5f6675') }),
    item(10, 40, 200, 40, { text: '大标题', look: ink('#949494', 28) }),
    item(10, 90, 80, 30, { tag: 'button', text: '停用', look: { ...ink('#cccccc'), off: true, tap: { w: 10, h: 10 } } }),
    item(0, 300, 200, 60, { text: '压在图上的字', look: ink('#eeeeee') }),
    item(10, 130, 200, 20, { text: '渐变字', look: ink('#ffffff', 14, 0) }),
    item(10, 160, 14, 14, { text: '3', look: { size: 10 } }),
    item(10, 200, 90, 24, { tag: 'button', text: '刚好 24 高', look: { tap: { w: 90, h: 24 } } })
  ], pixels)
  assert.deepEqual(quiet.opinions.map((o) => o.title), [])
  assert.equal(quiet.elements[0].contrast, 5.7, '没问题的也记下数字，改完好对照')
})

test('同一个组件里的同类问题合成一条，碍事的排前面', () => {
  const dates = [1, 2, 3].map((i) => item(100, i * 90, 60, 17, { text: `第 ${i} 天截止`, component: 'TaskCard', source: 'src/TaskCard.jsx:6', look: ink('#b5bac4', 12) }))
  const { opinions } = measure([
    ...dates,
    item(800, 20, 16, 16, { tag: 'button.close', text: '×', look: { tap: { w: 16, h: 16 } } }),
    item(20, 400, 100, 12, { text: '版权所有', look: ink('#222222', 10) }),
    item(300, 400, 80, 80, { tag: 'img', look: { broken: true } }),
    item(500, 400, 80, 20, { tag: 'input', look: { bare: true } }),
    item(600, 400, 60, 20, { text: '很长的名字', look: { cut: 'x' } })
  ], paint(900, 500, '#ffffff'))
  assert.deepEqual(opinions.map((o) => o.kind), ['broken', 'contrast', 'cut', 'tap', 'small', 'bare'])
  const faint = opinions.find((o) => o.kind === 'contrast')!
  assert.deepEqual([faint.title, faint.boxes.length], ['「第 1 天截止」文字等 3 处看不清', 3])
  assert.match(faint.fix, /把字色调到 #[0-9a-f]{6}/)
})

test('同一种颜色合成一条，写明还出在哪些元素上；离 4.5 只差一点的不念叨', () => {
  const faint = (y: number, tag: string, text: string, component: string) => item(20, y, 120, 20, { tag, text, component, source: `src/${component}.jsx:3`, look: ink('#b5bac4', 14) })
  const { opinions } = measure([
    faint(20, 'span.no', '1.', 'Row'), faint(60, 'p.date', '今天截止', 'TaskCard'), faint(100, 'a.more', '查看全部', 'Footer'), faint(140, 'a.more', '再看看', 'Footer'),
    item(20, 200, 200, 20, { text: '对比度 4.2 的字', look: ink('#7c7c7c') })
  ], paint(900, 500, '#ffffff'))
  assert.deepEqual(opinions.map((o) => [o.title, o.boxes.length]), [['「今天截止」文字等 4 处看不清', 4]])
  assert.deepEqual(opinions[0].also, ['<a.more>（组件 Footer，src/Footer.jsx:3）', '<span.no>（组件 Row，src/Row.jsx:3）'])
  assert.match(describeOpinion(opinions[0]), /位置：<p\.date>「今天截止」（组件 TaskCard，.*），还有 <a\.more>（组件 Footer，src\/Footer\.jsx:3）、<span\.no>/)
})

test('一行小字装在大容器里：只框那行字；按钮照样框整个', () => {
  const { opinions } = measure([
    item(0, 0, 900, 100, { text: '角落里的淡字', look: { ...ink('#b5bac4'), line: { x: 10, y: 70, w: 80, h: 16 } } }),
    item(20, 200, 76, 31, { tag: 'button', text: '提交', look: { ...ink('#c9cdd4'), line: { x: 32, y: 207, w: 52, h: 18 } } })
  ], paint(900, 500, '#ffffff'))
  assert.deepEqual(opinions.map((o) => o.boxes[0]).sort((a, b) => a.y - b.y), [{ x: 10, y: 70, w: 80, h: 16 }, { x: 20, y: 200, w: 76, h: 31 }])
})

test('字号只在真的太小时才提：12px 的辅助小字改颜色就够，不劝人放大', () => {
  const faint = (size: number) => measure([item(20, 20, 120, 20, { text: '比昨天多 3 道', look: ink('#b4bbc7', size) })], paint(900, 500, '#ffffff')).opinions[0]
  assert.match(faint(12).fix, /^把字色调到 #[0-9a-f]{6}$/)
  assert.match(faint(10).why, /字也只有 10px$/)
  assert.match(faint(10).fix, /，字放大到 12px 以上$/)
})

test('手机宽度按手指的大小量；页面被撑宽时指出是谁', () => {
  const button = item(10, 10, 30, 30, { tag: 'button', text: '返回', look: { tap: { w: 30, h: 30 } } })
  assert.deepEqual(measure([button], paint(900, 300, '#ffffff')).opinions, [])
  const phone = measure([button, item(0, 100, 390, 40, { tag: 'table.wide' })], paint(390, 300, '#ffffff'), { wide: { by: 210, index: 1 } }).opinions
  assert.deepEqual(phone.map((o) => [o.kind, o.why]), [['wide', '宽出去 210px，撑宽它的是 表格 <table.wide>'], ['tap', '能点的地方只有 30×30，手指点至少要 40×40']])
})

const MARK: PageMark = {
  title: '任务',
  elements: [
    { x: 0, y: 0, w: 900, h: 500, tag: 'main', component: 'App', root: true },
    { x: 730, y: 43, w: 76, h: 31, tag: 'button.add', text: '新建任务', component: 'App', source: 'src/App.jsx:18', size: 13, contrast: 1.6 },
    { x: 94, y: 158, w: 712, h: 81, tag: 'article.card', component: 'TaskCard', root: true },
    { x: 724, y: 181, w: 62, h: 35, tag: 'button.done', text: '完成', component: 'TaskCard', size: 13, contrast: 4.5 }
  ]
}
const opinion = (more: Partial<Opinion>): Opinion => ({ id: 'contrast|App|button.add', kind: 'contrast', title: '「新建任务」按钮看不清', why: '白字配浅蓝底，对比度 1.6，至少要 4.5', fix: '把底色调到 #5f7ec7', boxes: [{ x: 730, y: 43, w: 76, h: 31 }], element: MARK.elements[1], ...more })

test('改完重拍逐条对照：好了、还在、找不到、要自己看', () => {
  const before = (o: Opinion): PageMark => ({ ...MARK, opinions: [{ ...o, picked: true }, opinion({ id: '没打勾的' })] })
  const check = (o: Opinion, after: Partial<PageMark>) => checkPicked(before(o), { ...MARK, ...after }).map(({ state, note }) => `${state} ${note}`)
  const better = MARK.elements.map((el) => el.tag === 'button.add' ? { ...el, contrast: 4.7, size: 16 } : el)
  assert.deepEqual(check(opinion({}), { elements: better }), ['fixed 对比度 1.6 → 4.7'])
  assert.deepEqual(check(opinion({}), { opinions: [opinion({ why: '对比度 2.1，至少要 4.5' })] }), ['still 对比度 2.1，至少要 4.5'])
  // 换了类名，问题还在：认得出是同一个，不说改好了
  const renamed = { ...MARK.elements[1], tag: 'button.primary' }
  assert.deepEqual(check(opinion({}), { elements: [renamed], opinions: [opinion({ id: 'contrast|App|button.primary', element: renamed, why: '还是 1.6' })] }), ['still 还是 1.6'])
  assert.deepEqual(check(opinion({}), { elements: [MARK.elements[0]] }), ['gone 新图上找不到它了，你看一眼'])
  assert.deepEqual(check(opinion({ kind: 'taste', id: 'taste|1' }), {}), ['look 量不出来，你看一眼'])
  assert.deepEqual(check(opinion({ kind: 'wide', id: 'wide||', element: undefined }), {}), ['fixed 不再横着滚'])
  // 三处改好了两处：说还剩几处
  const spots = [1, 2, 3].map((i) => ({ x: i * 50, y: 0, w: 16, h: 16 }))
  assert.deepEqual(check(opinion({ kind: 'tap', id: 'tap|App', boxes: spots }), { opinions: [opinion({ kind: 'tap', id: 'tap|App', boxes: spots.slice(2), why: '能点的地方只有 16×16' })] }), ['still 少了几处，还剩 1 处。能点的地方只有 16×16'])
  // 只知道是个 span：别的 span 有问题不能算到它头上，文字变了也不敢说改好了
  const span = (text: string, contrast: number): PageElement => ({ x: 10, y: 10, w: 80, h: 20, tag: 'span', text, contrast, size: 14 })
  const pale = opinion({ id: 'contrast|#b4b4b4|#ffffff', element: span('浅灰字', 2.1) })
  const other = opinion({ id: 'contrast|#ffc107|#ffffff', element: span('橙色字', 1.6) })
  assert.deepEqual(check(pale, { elements: [span('浅灰字', 4.9), span('橙色字', 1.6)], opinions: [other] }), ['fixed 对比度 2.1 → 4.9'])
  assert.deepEqual(check(pale, { elements: [span('换了说法', 4.9)] }), ['gone 新图上找不到它了，你看一眼'])
})

test('颜色换了还是差一点，照实说；底色花得量不出来时不说改好了', () => {
  const before: PageMark = { ...MARK, opinions: [opinion({ picked: true })] }
  const now = (more: Partial<PageElement>) => checkPicked(before, { ...MARK, elements: [{ ...MARK.elements[1], contrast: undefined, ...more }] })[0]
  assert.equal(now({ contrast: 4.1 }).note, '对比度 1.6 → 4.1，离 4.5 还差一点')
  assert.deepEqual([now({}).state, now({}).note], ['look', '这回量不出来，你看一眼'])
})

test('重拍的那张接着用：没改好的还勾着，没打勾的设计意见跟着元素走，元素没了就不提', () => {
  const taste = (title: string, element: PageElement, more: Partial<Opinion> = {}): Opinion => ({ ...tasteOpinion({ title, why: '…', fix: '…' }, element), by: 'AGY', ...more })
  const before: PageMark = { ...MARK, opinions: [
    opinion({ picked: true }), taste('「完成」太抢眼', MARK.elements[3]), taste('勾过的设计意见', MARK.elements[3], { picked: true }), taste('说的是拿掉的东西', { ...MARK.elements[3], tag: 'i.gone', text: '旧的' })
  ] }
  const moved = { ...MARK.elements[3], x: 600 }
  const after = followUp(before, { title: '任务', elements: [MARK.elements[1], moved], opinions: [opinion({ why: '对比度 2.1' })] })
  assert.deepEqual(after.opinions!.map((o) => [o.title, Boolean(o.picked), o.boxes[0].x]), [['「新建任务」按钮看不清', true, 730], ['「完成」太抢眼', false, 600]])
  assert.deepEqual(after.checks!.map((c) => c.state), ['still', 'look'])
})

test('代理再补一次：说过的同一条换成新的，打过的勾留着', () => {
  const given = (title: string, why: string) => tasteOpinion({ title, why, fix: '…' })
  const first = addOpinions({ ...MARK, opinions: [opinion({})] }, [given('甲', '旧的说法'), given('乙', '…')], 'AGY')
  first.opinions![1].picked = true
  const second = addOpinions(first, [given('甲', '新的说法')], 'Fuxi')
  assert.deepEqual(second.opinions!.map((o) => [o.title, o.by, o.why, Boolean(o.picked)]), [
    ['「新建任务」按钮看不清', undefined, '白字配浅蓝底，对比度 1.6，至少要 4.5', false], ['乙', 'AGY', '…', false], ['甲', 'Fuxi', '新的说法', true]
  ])
})

test('代理说的「哪个元素」：编号、文字、组件名、坐标都认，坐标差几个像素的认旁边那个', () => {
  const at = (text: string) => elementAt(text, MARK.elements)?.tag
  assert.deepEqual(['E2', '「新建任务」', '完成', '新建', 'TaskCard', '750, 60'].map(at), ['button.add', 'button.add', 'button.done', 'button.add', 'article.card', 'button.add'])
  assert.deepEqual(['E99', '不存在', '', '5000,5000'].map(at), [undefined, undefined, undefined, undefined])
  assert.deepEqual(['712,60', '750,85', '400,450'].map(at), ['button.add', 'button.add', 'main'], '点偏一点认旁边的按钮，四周什么都没有才算整块')
})

test('交给代理的话：只照打勾的改；补意见时不重复量过的', () => {
  assert.match(describeOpinion(opinion({})), /^「新建任务」按钮看不清：.*把底色调到 #5f7ec7。位置：<button\.add>「新建任务」（组件 App，src\/App\.jsx:18，字 13px，对比度 1\.6）$/)
  assert.match(pickedGoal(2), /只改这 2 条/)
  const ask = reviewGoal('img1', { w: 900, h: 500 }, { ...MARK, opinions: [opinion({})] })
  assert.match(ask, /不用再说：\n- 「新建任务」按钮看不清/)
  assert.match(ask, /image 填 "img1"/)
  assert.match(ask, /E2 <button\.add>「新建任务」 App \(730,43\) 76×31 字13/)
  const many = { ...MARK, elements: Array.from({ length: 900 }, (_, i) => ({ ...MARK.elements[1], text: `第 ${i} 个很长很长很长很长很长的按钮文字` })) }
  assert.ok(reviewGoal('img1', { w: 900, h: 500 }, many).length <= 15_000)
})

test('review_page：代理的意见对上元素；画板描述里只把打勾的交给代理', () => {
  const shot = (mark: PageMark): SceneElement => ({ id: 'shot', type: 'image', x: 0, y: 0, width: 900, height: 500, customData: { flyingdraws: { author: 'agent', page: mark } } })
  const plan = (op: unknown, mark = MARK) => { let n = 0; return planOps([op as never], buildGraph([shot(mark)]), () => `id${n++}`, { elements: [shot(mark)] }) }
  const { pageReviews } = plan({ op: 'review_page', image: 'shot', opinions: [{ at: 'E4', title: '「完成」抢了主按钮的风头', why: '三个都是实心蓝', fix: '改成描边' }, { title: '没有空状态', why: '一条都没有时是空白', fix: '加一句提示' }] })
  assert.equal(pageReviews?.[0].elementId, 'shot')
  assert.deepEqual(pageReviews![0].opinions.map((o) => [o.kind, o.title, o.element?.text, o.boxes.length]), [['taste', '「完成」抢了主按钮的风头', '完成', 1], ['taste', '没有空状态', undefined, 0]])
  assert.throws(() => plan({ op: 'review_page', image: 'shot', opinions: [{ at: 'E99', title: 'x', why: 'y', fix: 'z' }] }), /no element matches "E99"/)
  assert.throws(() => plan({ op: 'review_page', image: 'nope', opinions: [{ title: 'x', why: 'y', fix: 'z' }] }), /nope/)

  const text = (mark: Partial<PageMark>, more: SceneElement[] = []) => summarize(buildGraph([shot({ ...MARK, ...mark }), ...more]), { board: 'b', version: 1 })
  const some = [opinion({ picked: true }), opinion({ id: 'x', title: '没打勾的那条' })]
  assert.match(text({ opinions: some }), /用户打了勾要改：「新建任务」按钮看不清/)
  assert.match(text({ opinions: some }), /另有 1 条意见用户没打勾，不用改/)
  assert.doesNotMatch(text({ opinions: some }), /没打勾的那条/)
  const reshot: SceneElement = { ...shot(MARK), id: 'again', x: 1000, customData: { flyingdraws: { author: 'agent', page: MARK, imageMeta: { naturalWidth: 900, naturalHeight: 500, sourceImageRef: 'shot' } } } }
  assert.doesNotMatch(text({ opinions: some }, [reshot]), /打了勾/, '已经重拍过的，旧图上的勾不再交代')
})
