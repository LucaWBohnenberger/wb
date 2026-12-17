import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'

const monacoEsm = fileURLToPath(new URL('./node_modules/monaco-editor/esm/vs/', import.meta.url))

export default defineConfig({
  base: '/',
  resolve: {
    // monaco-vim importa caminhos internos antigos ("monaco-editor/esm/vs/...")
    alias: [{ find: /^monaco-editor\/esm\/vs\/(.*?)(\.js)?$/, replacement: monacoEsm + '$1.js' }],
  },
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 8000, sourcemap: false },
  server: { proxy: { '/api': 'http://127.0.0.1:8765', '/ws': { target: 'ws://127.0.0.1:8765', ws: true }, '/docproxy': 'http://127.0.0.1:8765' } },
  worker: { format: 'es' },
})
