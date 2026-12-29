import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url))

// Private preview build of the M6 screens (Home, Settings, accept dialog, indicator) with a fake
// bridge. Never part of the application: the output goes to the directory given by PREVIEW_OUT.
export default defineConfig({
  root: r('.'),
  base: './',
  cacheDir: process.env['PREVIEW_CACHE'] ?? r('../../../node_modules/.vite-preview-shell'),
  resolve: { alias: { '@shared': r('../../../src/shared') } },
  plugins: [react()],
  logLevel: 'warn',
  build: {
    target: 'chrome156',
    outDir: process.env['PREVIEW_OUT'] ?? r('../../../artifacts/preview/shell/dist'),
    emptyOutDir: true,
    sourcemap: false,
    minify: false,
    chunkSizeWarningLimit: 4000
  }
})
