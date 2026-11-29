// Vite 的资源导入后缀：?raw 拿到文件原文，?inline 拿到 base64 data URL
declare module '*?raw' {
  const content: string
  export default content
}

declare module '*?inline' {
  const content: string
  export default content
}
