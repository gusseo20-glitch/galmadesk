import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url))
// @core is node-only (main / server / tests); renderer and preload only get @shared.
const shared = { '@shared': r('./src/shared') }
const node = { ...shared, '@core': r('./src/core') }

export default defineConfig({
  // ---- main process: ESM (package.json has "type": "module"), Node target ----
  main: {
    resolve: { alias: node },
    build: {
      target: 'node24',
      sourcemap: true
      // externalizeDeps (default true): every package in package.json "dependencies" stays a
      // runtime import/require and is shipped in node_modules by electron-builder.
      // Project rule: "dependencies" = native addons ONLY (koffi, @jitsi/robotjs); pure-JS packages
      // live in "devDependencies" and are bundled here.
    }
  },
  // ---- preload: sandboxed => ONE CommonJS file, all deps bundled ----
  preload: {
    resolve: { alias: shared },
    build: {
      target: 'node24',
      sourcemap: true,
      externalizeDeps: false,
      rolldownOptions: {
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
          // never split: a sandboxed preload cannot require() sibling chunks
          codeSplitting: false
        }
      }
    }
  },
  // ---- renderer: plain Vite + React, one HTML entry per window role ----
  renderer: {
    resolve: { alias: shared },
    plugins: [react()],
    build: {
      target: 'chrome156',
      sourcemap: true,
      rolldownOptions: {
        input: {
          index: r('./src/renderer/index.html'),
          accept: r('./src/renderer/accept.html'),
          indicator: r('./src/renderer/indicator.html'),
          session: r('./src/renderer/session.html'),
          host: r('./src/renderer/host.html')
        }
      }
    }
  }
})
