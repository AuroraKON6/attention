import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const backend = process.env.LUMINA_BACKEND ?? 'http://127.0.0.1:8000'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: backend, changeOrigin: true, ws: true, rewrite: (p) => p.replace(/^\/api/, '') },
    },
  },
  build: {
    chunkSizeWarningLimit: 900,
    modulePreload: {
      resolveDependencies: (_filename, deps) => deps.filter((dep) => !/v3_studio/.test(dep)),
    },
  },
})
