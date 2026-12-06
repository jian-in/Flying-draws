// Vite 静态资源 URL 导入声明（pdfjs-dist 离线 worker）
declare module 'pdfjs-dist/build/pdf.worker.min.mjs?url' {
  const url: string
  export default url
}
