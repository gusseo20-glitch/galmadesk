import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url))

// Preview harness of the viewer window: the real SessionApp with a fake bridge and a fake
// ViewerConnection. Built by shots.mjs / verify-input.mjs into a directory outside the checkout.
export default defineConfig({
  root: r('.'),
  base: './',
  resolve: { alias: { '@shared': r('../../../src/shared') } },
  plugins: [react()],
  build: { target: 'chrome156', sourcemap: false, emptyOutDir: true, chunkSizeWarningLimit: 4000 },
  logLevel: 'warn'
})
