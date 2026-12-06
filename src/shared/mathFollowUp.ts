// 讲题时「追问这一步」：选中画布上的一条或几条公式，让代理在旁边把中间过程补出来。

/** add_math / add_derivation 画出的公式图片（customData.flyingdraws.math 存着 LaTeX 原文） */
export function isFormulaElement(el: { type: string; isDeleted?: boolean; customData?: Record<string, unknown> | null }): boolean {
  if (el.type !== 'image' || el.isDeleted) return false
  const fd = el.customData?.flyingdraws
  return Boolean(fd && typeof fd === 'object' && typeof (fd as { math?: unknown }).math === 'string')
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
