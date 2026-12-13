// 讲题时「追问这一步」：选中画布上的一条或几条公式，让代理在旁边把中间过程补出来。
// 「讲这道题」：选中一张题图或题目卡片，让代理在卡片里一步步写解答。
import { FRAME_REF_PREFIX } from './canvasPlan.ts'

/** add_math / add_derivation 画出的公式图片（customData.flyingdraws.math 存着 LaTeX 原文） */
export function isFormulaElement(el: { type: string; isDeleted?: boolean; customData?: Record<string, unknown> | null }): boolean {
  if (el.type !== 'image' || el.isDeleted) return false
  const fd = el.customData?.flyingdraws
  return Boolean(fd && typeof fd === 'object' && typeof (fd as { math?: unknown }).math === 'string')
}

/** 新批注带 grade 标记，旧文件只识别当时的批注格式，不把普通乘式算成判错。 */
export function isGradeMark(el: { customData?: Record<string, unknown> | null }): boolean {
  const fd = el.customData?.flyingdraws as { grade?: boolean; math?: string } | undefined
  if (fd?.grade) return true
  const latex = typeof fd?.math === 'string' ? fd.math.trim() : ''
  return /^(?:\\checkmark(?:\\ \{\\small\\text\{(?:验算通过|抽样相符)\}\})?|\\times\\ \\text\{.*\}|\\text\{(?:承上步|\? 看不清|需看取值条件)\})$/.test(latex)
}

/** add_plot 画出的函数图像（customData.flyingdraws.plot） */
export function isPlotElement(el: { type: string; isDeleted?: boolean; customData?: Record<string, unknown> | null }): boolean {
  if (el.type !== 'image' || el.isDeleted) return false
  const fd = el.customData?.flyingdraws
  return Boolean(fd && typeof fd === 'object' && (fd as { plot?: unknown }).plot === true)
}

/** 题图：公式和函数图像以外的图片。公式和函数图像是代理写的讲解。 */
export function isProblemImage(el: { type: string; isDeleted?: boolean; customData?: Record<string, unknown> | null }): boolean {
  return el.type === 'image' && !el.isDeleted && !isFormulaElement(el) && !isPlotElement(el)
}

type ProblemCandidate = { id: string; type: string; isDeleted?: boolean; frameId?: string | null; name?: string | null; customData?: Record<string, unknown> | null }

/** 「讲这道题」要讲的那道题：选中一张题图（不是公式或函数图像），或选中一张里面有题图的卡片。别的选法不算。 */
export function problemTarget(
  elements: readonly ProblemCandidate[],
  pickedIds: readonly string[]
): { imageId: string; frameId: string | null; title: string | null; pickedImage: boolean } | null {
  if (pickedIds.length !== 1) return null
  const live = elements.filter((el) => !el.isDeleted)
  const picked = live.find((el) => el.id === pickedIds[0])
  if (!picked) return null
  const frameOf = (id: string | null | undefined) => (id ? live.find((el) => el.id === id && (el.type === 'frame' || el.type === 'magicframe')) : undefined)
  if (isProblemImage(picked)) {
    const frame = frameOf(picked.frameId)
    return { imageId: picked.id, frameId: frame?.id ?? null, title: frame ? String(frame.name ?? '') : null, pickedImage: true }
  }
  if (picked.type === 'frame' || picked.type === 'magicframe') {
    const image = live.find((el) => el.frameId === picked.id && isProblemImage(el))
    return image ? { imageId: image.id, frameId: picked.id, title: String(picked.name ?? ''), pickedImage: false } : null
  }
  return null
}

export function explainProblemDisplay(note: string): string {
  const q = note.trim()
  return q ? `讲这道题：${q}` : '讲这道题'
}

/**
 * 「讲这道题」交给代理的目标：题图已在一张卡片里，代理在卡片里、题图下方一步步写解答。
 * 卡片用「id:<元素 ID>」指认：标题可能重名，元素 ID 也可能恰好长得像别的卡片的 F 编号，加前缀后只按元素 ID 找。
 * focus：卡片里有不止一张题图、用户点的是其中一张时，给出那张图的元素 ID 和左上角坐标（canvas_read 列图片时也按左上角坐标）。
 */
export function explainProblemGoal(p: { frameRef: string; title: string; note: string; focus?: { id: string; x: number; y: number } | null }): string {
  const q = p.note.trim()
  const key = `${FRAME_REF_PREFIX}${p.frameRef}`
  return [
    `用户在画布上选中了题目卡片「${p.title}」（元素 ID ${p.frameRef}），卡片里是题目截图（见下方画布上下文和附图），请把这道题完整讲一遍。`,
    p.focus ? `这张卡片里有不止一张题图，用户要讲的是元素 ID 为 ${p.focus.id}、左上角在 (${Math.round(p.focus.x)}, ${Math.round(p.focus.y)}) 的那张，只讲这一道（坐标相同时用 canvas_read 的 format "graph" 按 ref 对上元素 ID）。` : '',
    q ? `用户补充：${q}` : '',
    `1. 先用 canvas_read（frame 填 "${key}"）取当前 base_version 和这张卡片的 F 编号，看清题图里的题号、题干、条件和选项。` +
      `之后用这个 F 编号或 "${key}" 指代这张卡片，不要用标题（标题可能重名），也不要去掉 "${FRAME_REF_PREFIX}" 前缀直接写元素 ID。`,
    '2. 题图里有题号时，用 update_frame 把卡片标题改成题号，例如「例 12」。',
    '3. 用 canvas_draw 在这张卡片里、题图下方作答，新增内容都带 frame 指向这张卡片：先用 add_text 写一句思路（考点、方法）；' +
      '推导用 add_derivation，一步只做一次变形，代入、约分、通分、抵消、用公式或定理各占一步，不合并、不跳步，第二步起每步用 why 写依据；' +
      '分式写成 \\frac 上下分式，不要用「/」；分情况讨论时每种情况一条推导链，前面用 add_text 标明是哪种情况；' +
      '选择题说明选哪一项、其余为什么排除；最后用 add_text 写结论。',
    '4. 讲完用 update_frame 在标题末尾加「 ✓」，再加 1 到 3 个考点标签，每个以 # 开头、之间用空格隔开，用考研数学的常见叫法，' +
      '例如「例 12 ✓ #等价无穷小 #洛必达法则」。标题里原来已有的 # 标签保留，不要重复。',
    '不要移动、修改或删除题图和其他卡片，也不要写到这张卡片外面。完成后用两三句话说清这道题的关键一步。'
  ].filter(Boolean).join('\n')
}

/** 面板上显示的那一句（任务记录里看到的也是它） */
export function explainStepDisplay(question: string, count: number): string {
  const what = count > 1 ? '追问这几步' : '追问这一步'
  const q = question.trim()
  return q ? `${what}：${q}` : what
}

/** 交给代理的目标。选中的公式（LaTeX 和稳定 ID）随画布上下文一起发过去。 */
export function explainStepGoal(question: string, count: number): string {
  const q = question.trim()
  const which = count > 1 ? `这 ${count} 步` : '这一步'
  return [
    `用户在画布上选中了推导里的${count > 1 ? ` ${count} 步公式` : '一步公式'}（LaTeX 和稳定 ID 见下方画布上下文），想弄明白${which}是怎么来的。`,
    q ? `用户的问题：${q}` : '用户没有补充问题：讲清楚从上一步到这一步做了什么、为什么可以这样做。',
    '先用 canvas_read 取当前 base_version，并找到选中的公式和它上面的一步。',
    `然后调用 canvas_propose，在选中的${count > 1 ? '最后一条' : ''}公式右侧（near 它的编号，side "right"）用 add_derivation 补出中间过程：` +
      '从上一步写起，一步只做一次变形（代入、约分、化简、用了哪个公式或定理各占一步），第二步起每步用 why 写依据，最后一行和选中这一步的结果一致。',
    '不要改动或删除画布上已有的内容。question 写「这样拆开清楚吗？」。提交后用一两句话说清关键在哪一步，不用等用户回答。'
  ].join('\n')
}
