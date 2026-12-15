// 代理写在画布上的字用什么字体、多大。主进程按这里的字号留空，页面按它画，两边必须一致。

/** 代理写的文字、节点标签和公式的默认字号 */
export const AGENT_FONT_SIZE = 24

/** 中文用楷体：装了霞鹜文楷就优先用它（笔画匀，小字也清楚），没有就用系统自带的楷体 */
export const KAI_FONTS = '"LXGW WenKai", KaiTi, STKaiti, "Kaiti SC", BiauKai'
