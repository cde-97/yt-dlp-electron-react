import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  // 打包后用 Electron loadFile() 加载，需要相对路径，否则 file:// 下资源 404 导致白屏。
  base: './',
})
