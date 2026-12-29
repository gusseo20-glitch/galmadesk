/**
 * Web bundle of the Android viewer. It is a plain static site: the Android shell serves it to its
 * WebView from the APK's assets, and the end-to-end tests serve it over HTTP on 127.0.0.1.
 *
 *   npx vite build --config mobile/vite.config.ts                 -> mobile/dist
 *   npx vite build --config mobile/vite.config.ts --outDir <dir>  -> a private build
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url))
const version = (JSON.parse(readFileSync(r('../package.json'), 'utf8')) as { version: string }).version

export default defineConfig({
  root: r('.'),
  // relative URLs: the same files work from http://localhost/ in the app and from any test server
  base: './',
  resolve: { alias: { '@shared': r('../src/shared') } },
  plugins: [react()],
  define: { __GALMADESK_VERSION__: JSON.stringify(version) },
  build: {
    // WebCrypto Ed25519 needs Chromium 137; nothing older can run the app anyway
    target: 'chrome137',
    outDir: r('./dist'),
    emptyOutDir: true,
    sourcemap: false
  }
})
