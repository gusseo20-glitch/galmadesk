import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url))

// Unit tests (`npm test`). They run in plain Node, NOT inside Electron: the bare specifier
// "electron" is aliased to a hand-written fake so that main-process modules can be imported.
// Unit tests sit next to their sources as *.test.ts(x). Playwright specs (tests/e2e/*.spec.ts)
// and the temporary .reference/ material are never picked up. The Android viewer's tests
// (mobile/src) run here too: they check its WebCrypto code against src/core.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@shared\//, replacement: `${r('./src/shared')}/` },
      { find: /^@core\//, replacement: `${r('./src/core')}/` },
      { find: /^electron$/, replacement: r('./test/mocks/electron.ts') }
    ]
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.ts', 'mobile/src/**/*.test.{ts,tsx}'],
    exclude: [...configDefaults.exclude, '.reference/**', 'tests/e2e/**', 'out/**', 'release/**', 'dist-server/**', 'artifacts/**'],
    restoreMocks: true,
    testTimeout: 10_000,
    coverage: { provider: 'v8', include: ['src/**/*.ts'], exclude: ['src/**/*.test.ts'] }
  }
})
