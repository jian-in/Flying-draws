// 代理写的字：中文楷体，数字和字母用公式的字体，和旁边的公式是一套。用户自己打的字不受影响。
import { FONT_FAMILY } from '@excalidraw/excalidraw'
import { AGENT_FONT_SIZE, KAI_FONTS } from '../../../shared/agentText'

// Excalidraw 按编号找字体名。4 号一直空着留给自定义字体，Obsidian 的 Excalidraw 插件也拿它当本地字体。
// 一种楷体都没装的机器，最后退回 Excalidraw 自带的手写体，和以前一样。
const AGENT_FONT_FAMILY = 4
const AGENT_FONTS = `KaTeX_Main, "Times New Roman", ${KAI_FONTS}, Xiaolai`
;(FONT_FAMILY as Record<string, number>)[AGENT_FONTS] = AGENT_FONT_FAMILY

/** 代理写的字统一带上这两项，给了字号就用给的 */
export const agentText = (fontSize: number = AGENT_FONT_SIZE): { fontSize: number; fontFamily: number } => ({ fontSize, fontFamily: AGENT_FONT_FAMILY })

/** 启动时调一次：楷体清单交给样式表，数字和字母的字体先载入，免得第一段字按后备字体量宽度 */
export function loadAgentFont(): void {
  document.documentElement.style.setProperty('--fd-kai', KAI_FONTS)
  void document.fonts.load(`${AGENT_FONT_SIZE}px KaTeX_Main`, 'x').catch(() => undefined)
}
